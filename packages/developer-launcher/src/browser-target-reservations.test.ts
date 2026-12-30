import { vi } from "vitest";
import { makeOAuthResourceTokenAuthorizer } from "sheet-auth/oauth-resource-authorization";
import {
  PreviewSessionControllerHttpRoutes,
  authenticatePreviewWorkload,
} from "./preview-session-http";

import { makeHttpPreviewSessionAuthority } from "sheet-auth/preview-session";
import { Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Deferred, Effect, Fiber, Layer, type Scope, FileSystem, Path } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { SqlClient } from "effect/unstable/sql";
import { makePreviewSessionController, previewSessionLeaseMs } from "./preview-sessions";
import { makeDevelopmentTargetRegistry } from "./preview-targets";
import { makeBrowserReservationRoutes, ReservationDenied } from "./browser-target-reservations";

const account = "synthetic@example.test";
const role = "sheet-workflows-runner";
const sheet = {
  target: "logical",
  resourceId: "sheet_a",
  kind: "spreadsheet" as const,
  permissionChecks: { read: true, write: true },
  verifiedAt: 1,
  credentialIdentity: account,
};
const first = {
  workId: "screenshot:27326d65-56cf-419e-8f8c-5e0802e8ec0c",
  admissionAttemptId: "27326d65-56cf-419e-8f8c-5e0802e8ec0d",
};
const next = { ...first, admissionAttemptId: "27326d65-56cf-419e-8f8c-5e0802e8ec0e" };
const read = (attempt: typeof first) => ({
  ...attempt,
  consumer: "browser-navigation",
  mode: "read",
  kind: "spreadsheet",
  resourceId: sheet.resourceId,
});
const setup = (now: () => number, client = "client", targets = ["logical"]) =>
  Effect.gen(function* () {
    const api = yield* makePreviewSessionController(now);
    const registry = yield* makeDevelopmentTargetRegistry(account);
    yield* registry.registerVerified(sheet);
    yield* registry.registerVerified({ ...sheet, target: "foreign", resourceId: "sheet_b" });
    const created = yield* api.create({
      owner: "ordinary",
      checkout: "/synthetic",
      requestedRevision: "revision",
      manifests: { [role]: "sha256:runner" },
      targets,
    });
    const { id, generation } = created.session;
    const issue = yield* api.authorizeCredentialIssue(id, generation, role);
    yield* api.registerCredentialIdentity({
      id,
      generation,
      role,
      oauthClientId: client,
      reservationId: issue.reservationId,
      credentialName: "ordinary",
      serviceAccount: client === "client" ? "local/runner" : "local/" + client,
      credentialFile: "/synthetic/" + client,
    });
    yield* api.activate(id, generation, created.supervisorIdentity, "revision");
    return created;
  });
const open = (
  id: string,
  now: () => number,
  issuer?: string,
  clientId = "client",
  secret?: string,
) =>
  Effect.gen(function* () {
    const binding = { sessionId: id, generation: 1, role };
    const token = {
      previewSession: binding,
      clientId,
      accountId: undefined,
      actorClientId: undefined,
      sub: undefined,
      actorSub: undefined,
      exp: undefined,
      scopes: new Set<string>(),
    };
    const routes = yield* makeBrowserReservationRoutes(
      {
        requireAuthorizedHeaders: (h) =>
          h.authorization === "Bearer synthetic" ? Effect.succeed(token) : Effect.fail("missing"),
        requireAuthorizedHeadersForTargetWork: (h, w, a) =>
          h.authorization === "Bearer synthetic" &&
          (w === first.workId || (issuer !== undefined && w.startsWith("bot-delivery:"))) &&
          [first.admissionAttemptId, next.admissionAttemptId, first.workId.slice(11)].includes(a)
            ? Effect.succeed(token)
            : Effect.fail("missing"),
      },
      account,
      now,
      issuer === undefined ? undefined : { credentialIdentity: issuer },
      secret === undefined ? undefined : Redacted.make(secret),
    );
    const handler = yield* HttpRouter.toHttpEffect(
      routes.pipe(Layer.provide(HttpRouter.layer)),
    ).pipe(Effect.provideService(Layer.CurrentMemoMap, yield* Layer.makeMemoMap));
    const send = (op: string, body: unknown) =>
      Effect.gen(function* () {
        const request = new Request(
          "https://controller.invalid/_internal/preview/v1/target/work/" + op,
          {
            method: "POST",
            headers: { authorization: "Bearer synthetic", "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        const response = yield* handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
        );
        const text = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
        if (response.status === 202 && !issuer) expect(text).toBe('{"target":"logical"}');
        return response.status;
      });
    const api = yield* makePreviewSessionController(now);
    return {
      handler,
      send,
      api,
      token,
      count: () => api.status(id).pipe(Effect.map((s) => s.unsettled)),
    };
  });
const connect = <A, E>(
  filename: string,
  effect: Effect.Effect<A, E, SqlClient.SqlClient | Scope.Scope>,
) => Effect.scoped(effect.pipe(Effect.provide(SqliteClient.layer({ filename }))));
it.effect(
  "serializes duplicate admissions and drains only the exact ended reservation after reopen",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filename = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "test.sqlite");
      const now = () => 1000;
      const created = yield* connect(filename, setup(now));
      const id = created.session.id;
      yield* connect(
        filename,
        Effect.gen(function* () {
          const f = yield* open(id, now);
          for (const resourceId of ["logical", "sheet_b", "unknown"])
            expect(yield* f.send("admit", { ...read(first), resourceId })).toBe(503);
          f.token.clientId = "other";
          expect(yield* f.send("admit", read(first))).toBe(503);
          f.token.clientId = "client";
          const sql = yield* SqlClient.SqlClient;
          expect(yield* sql.withTransaction(f.send("admit", read(first)))).toBe(503);
          expect(yield* f.count()).toBe(0);
          const results = yield* Effect.all(
            [f.send("admit", read(first)), f.send("admit", read(first))],
            { concurrency: 2 },
          );
          expect(results.sort((a, b) => a - b)).toEqual([202, 503]);
          expect(yield* f.count()).toBe(1);
          expect(yield* Effect.isFailure(f.api.settle(id, 1))).toBe(true);
          expect(yield* f.send("settle", first)).toBe(200);
          expect(yield* f.send("settle", first)).toBe(200);
          expect(yield* f.count()).toBe(0);
          expect(yield* f.send("admit", read(first))).toBe(503);
          expect(yield* f.send("admit", read(next))).toBe(202);
          expect(yield* f.send("quarantine", first)).toBe(503);
          yield* f.api.stop(id, created.ownerIdentity);
        }),
      );
      yield* connect(
        filename,
        Effect.gen(function* () {
          const f = yield* open(id, now);
          expect(yield* f.count()).toBe(1);
          expect(
            yield* Effect.isFailure(
              f.api.authorizeCredentialRemoval({
                id,
                generation: 1,
                role,
                oauthClientId: "client",
                serviceAccount: "local/runner",
              }),
            ),
          ).toBe(true);
          expect(yield* f.send("settle", first)).toBe(503);
          expect(yield* f.send("settle", next)).toBe(200);
          expect(yield* f.count()).toBe(0);
          expect(yield* f.send("admit", read(next))).toBe(503);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("holds quarantine through expiry and refuses stale identities", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      let time = 1000;
      const now = () => time;
      const {
        session: { id },
      } = yield* setup(now);
      const f = yield* open(id, now);
      f.token.previewSession.generation = 2;
      expect(yield* f.send("admit", read(first))).toBe(503);
      f.token.previewSession.generation = 1;
      expect(yield* f.send("admit", read(first))).toBe(202);
      f.token.clientId = "wrong";
      expect(yield* f.send("settle", first)).toBe(503);
      f.token.clientId = "client";
      expect(yield* f.send("quarantine", first)).toBe(200);
      expect(yield* f.send("admit", read(next))).toBe(503);
      time += previewSessionLeaseMs;
      expect(yield* f.send("settle", first)).toBe(503);
      expect(yield* f.count()).toBe(1);
    }),
  ),
);

it.effect("allows independent reads but rejects new reservations at the deadline", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      let time = 1000;
      const now = () => time;
      const {
        session: { id },
      } = yield* setup(now);
      const f = yield* open(id, now);
      expect(yield* f.send("admit", read(first))).toBe(202);
      expect(
        yield* f.send("admit", read({ ...next, workId: "screenshot:" + next.admissionAttemptId })),
      ).toBe(202);
      expect(yield* f.count()).toBe(2);
      time += previewSessionLeaseMs;
      expect(
        yield* f.send(
          "admit",
          read({
            ...first,
            workId: "screenshot:" + first.admissionAttemptId,
            admissionAttemptId: first.workId.slice(11),
          }),
        ),
      ).toBe(503);
      expect(yield* f.count()).toBe(2);
    }),
  ),
);

for (const legacy of ["isolated", "partial"])
  it.effect("rejects unsupported store: " + legacy, () =>
    connect(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = () => 1000;
        const {
          session: { id },
        } = yield* setup(now);
        if (legacy === "isolated")
          yield* sql`CREATE TABLE preview_isolated_domain(singleton INTEGER PRIMARY KEY)`;
        else yield* sql`CREATE TABLE preview_target_reservations(work_id TEXT PRIMARY KEY)`;
        expect(yield* Effect.flip(open(id, now))).toBeInstanceOf(ReservationDenied);
      }),
    ),
  );

it.effect("rolls back attempt history and the reservation if the final lease check fails", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const {
        session: { id },
      } = yield* setup(() => 1000);
      let samples = 0;
      const f = yield* open(id, () => (++samples >= 3 ? 1000 + previewSessionLeaseMs : 1000));
      samples = 0;
      expect(yield* f.send("admit", read(first))).toBe(503);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT work_id FROM preview_target_reservations`).toEqual([]);
      expect(yield* sql`SELECT work_id FROM preview_target_reservation_attempts`).toEqual([]);
      expect(yield* f.count()).toBe(0);
    }),
  ),
);

for (const fault of ["weak", "column", "predicate", "type", "history", "reservation"])
  it.effect("rejects incompatible reservation schema: " + fault, () =>
    connect(
      ":memory:",
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const now = () => 1000;
        const {
          session: { id },
        } = yield* setup(now);
        const f = yield* open(id, now);
        yield* sql`DROP INDEX preview_browser_attempt_v1`;
        if (fault === "history") {
          yield* sql`ALTER TABLE preview_target_reservation_attempts RENAME TO previous_attempts`;
          yield* sql`CREATE TABLE preview_target_reservation_attempts(work_id TEXT NOT NULL, admission_attempt_id TEXT NOT NULL)`;
        }
        if (fault === "reservation") {
          yield* sql`ALTER TABLE preview_target_reservations RENAME TO previous_reservations`;
          yield* sql`CREATE TABLE preview_target_reservations AS SELECT * FROM previous_reservations WHERE 0`;
        }
        switch (fault) {
          case "weak":
            yield* sql`CREATE INDEX preview_browser_attempt_v1 ON preview_target_reservation_attempts(admission_attempt_id) WHERE work_id LIKE 'preview-external-target:%'`;
            break;
          case "column":
            yield* sql`CREATE UNIQUE INDEX preview_browser_attempt_v1 ON preview_target_reservation_attempts(work_id) WHERE work_id LIKE 'preview-external-target:%'`;
            break;
          case "predicate":
            yield* sql`CREATE UNIQUE INDEX preview_browser_attempt_v1 ON preview_target_reservation_attempts(admission_attempt_id) WHERE work_id LIKE 'other:%'`;
            break;
          case "type":
            yield* sql`CREATE TABLE preview_browser_attempt_v1(id TEXT)`;
            break;
          default:
            yield* sql`CREATE UNIQUE INDEX preview_browser_attempt_v1 ON preview_target_reservation_attempts(admission_attempt_id) WHERE work_id LIKE 'preview-external-target:%'`;
        }
        const rejected = yield* Effect.isFailure(
          makeBrowserReservationRoutes(
            { requireAuthorizedHeaders: () => Effect.fail("unused") },
            account,
            now,
          ),
        );
        const status = yield* f.send("admit", read(first));
        expect({ rejected, status, count: yield* f.count() }).toEqual({
          rejected: true,
          status: 503,
          count: 0,
        });
      }),
    ),
  );

it.effect("checks current history before any cached transition", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const now = () => 1000;
      const {
        session: { id },
      } = yield* setup(now);
      const f = yield* open(id, now);
      expect(yield* f.send("admit", read(first))).toBe(202);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP INDEX preview_browser_attempt_v1`;
      yield* sql`ALTER TABLE preview_target_reservation_attempts RENAME TO preserved_attempts`;
      yield* sql`CREATE TABLE preview_target_reservation_attempts (
 work_id TEXT NOT NULL, admission_attempt_id TEXT NOT NULL, PRIMARY KEY(work_id,admission_attempt_id))`;
      yield* sql`CREATE UNIQUE INDEX preview_browser_attempt_v1 ON preview_target_reservation_attempts(admission_attempt_id) WHERE work_id LIKE 'preview-external-target:%'`;
      expect(yield* f.send("settle", first)).toBe(503);
      expect(yield* f.send("quarantine", first)).toBe(503);
      expect(yield* f.count()).toBe(1);
      expect(yield* sql`SELECT work_id FROM preserved_attempts`).toHaveLength(1);
    }),
  ),
);

it.effect("preserves the exact quarantine across same-file reopen", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "held.sqlite");
    const now = () => 1000;
    const {
      session: { id },
    } = yield* connect(filename, setup(now));
    yield* connect(
      filename,
      Effect.gen(function* () {
        const f = yield* open(id, now);
        expect(yield* f.send("admit", read(first))).toBe(202);
        expect(yield* f.send("quarantine", first)).toBe(200);
      }),
    );
    yield* connect(
      filename,
      Effect.gen(function* () {
        const f = yield* open(id, now);
        expect(yield* f.send("quarantine", first)).toBe(200);
        expect(yield* f.send("settle", first)).toBe(503);
        expect(yield* f.send("admit", read(next))).toBe(503);
        expect(yield* Effect.isFailure(f.api.settle(id, 1))).toBe(true);
        expect(yield* f.count()).toBe(1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const guild = {
  ...sheet,
  kind: "guild" as const,
  resourceId: "22",
  target: "guild-a",
  credentialIdentity: "approved-bot",
};
const delivery = { ...first, workId: "bot-delivery:stable" };
const other = { ...next, workId: "bot-delivery:other" };
const write = (attempt: typeof first, resourceId = "22") => ({
  ...attempt,
  resourceId,
  consumer: "bot-delivery",
  kind: "guild",
  mode: "write",
});
const writers = (now: () => number) =>
  Effect.gen(function* () {
    const registry = yield* makeDevelopmentTargetRegistry(account);
    yield* registry.registerVerified(guild);
    yield* registry.registerVerified({ ...guild, target: "guild-b", resourceId: "33" });
    yield* registry.registerVerified({ ...guild, target: "unapproved", resourceId: "44" });
    yield* registry.registerVerified({
      ...guild,
      target: "foreign-issuer",
      resourceId: "55",
      credentialIdentity: "other-bot",
    });
    const targets = ["guild-a", "guild-b", "foreign-issuer", "logical"];
    const a = yield* setup(now, "client", targets);
    const b = yield* setup(now, "second", targets);
    return { a, b };
  });
it.effect(
  "excludes concurrent guild writers, admits disjoint targets and retains settled keys",
  () =>
    connect(
      ":memory:",
      Effect.gen(function* () {
        const now = () => 1000;
        const { a, b } = yield* writers(now);
        const f = yield* open(a.session.id, now, guild.credentialIdentity);
        const second = () => {
          f.token.previewSession.sessionId = b.session.id;
          f.token.clientId = "second";
        };
        expect(yield* f.send("admit", write(delivery, "guild-a"))).toBe(400);
        for (const resource of ["44", "55", "66"])
          expect(yield* f.send("admit", write(delivery, resource))).toBe(503);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql.withTransaction(f.send("admit", write(delivery)))).toBe(503);
        const results = yield* Effect.all(
          [f.send("admit", write(delivery)), f.send("admit", write(delivery))],
          { concurrency: 2 },
        );
        expect(results.sort((x, y) => x - y)).toEqual([202, 503]);
        expect(yield* f.count()).toBe(1);
        second();
        expect(yield* f.send("admit", write(other))).toBe(503);
        expect(yield* f.send("settle", delivery)).toBe(503);
        expect(yield* f.send("admit", write(other, "33"))).toBe(202);
        expect(yield* f.send("settle", other)).toBe(200);
        f.token.previewSession.sessionId = a.session.id;
        f.token.clientId = "client";
        expect(yield* f.send("release-rejected", delivery)).toBe(503);
        expect(yield* f.send("settle", delivery)).toBe(200);
        expect(yield* f.send("settle", delivery)).toBe(200);
        expect(yield* f.count()).toBe(0);
        second();
        const fresh = { ...delivery, admissionAttemptId: first.workId.slice(11) };
        expect(yield* f.send("admit", write(fresh))).toBe(503);
        expect(yield* f.send("admit", write({ ...fresh, workId: "bot-delivery:fresh" }))).toBe(202);
        expect(yield* f.send("quarantine", delivery)).toBe(503);
        expect((yield* f.api.status(b.session.id)).unsettled).toBe(1);
      }),
    ),
);

it.effect("keeps guild quarantine across stop, expiry and reopen without release evidence", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "guild.sqlite");
    let time = 1000;
    const now = () => time;
    const { a, b } = yield* connect(filename, writers(now));
    const id = a.session.id;
    yield* connect(
      filename,
      Effect.gen(function* () {
        const f = yield* open(id, now, guild.credentialIdentity);
        expect(yield* f.send("admit", write(delivery))).toBe(202);
        expect(yield* f.send("quarantine", delivery)).toBe(200);
        yield* f.api.stop(id, a.ownerIdentity);
      }),
    );
    yield* connect(
      filename,
      Effect.gen(function* () {
        const f = yield* open(id, now, guild.credentialIdentity);
        expect(yield* f.send("settle", delivery)).toBe(503);
        expect(yield* f.send("release-rejected", delivery)).toBe(503);
        expect(yield* Effect.isFailure(f.api.settle(id, 1))).toBe(true);
        expect(
          yield* Effect.isFailure(
            f.api.authorizeCredentialRemoval({
              id,
              generation: 1,
              role,
              oauthClientId: "client",
              serviceAccount: "local/runner",
            }),
          ),
        ).toBe(true);
        f.token.previewSession.sessionId = b.session.id;
        f.token.clientId = "second";
        expect(yield* f.send("admit", write(other))).toBe(503);
        time += previewSessionLeaseMs;
        expect(yield* f.count()).toBe(1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("rolls back guild history on final expiry", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const { a } = yield* writers(() => 1000);
      let samples = 0;
      const f = yield* open(
        a.session.id,
        () => (++samples >= 3 ? 1000 + previewSessionLeaseMs : 1000),
        guild.credentialIdentity,
      );
      samples = 0;
      expect(yield* f.send("admit", write(delivery))).toBe(503);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT work_id FROM preview_target_reservation_attempts`).toEqual([]);
      expect(yield* f.count()).toBe(0);
      expect(yield* sql`SELECT work_id FROM preview_target_reservations`).toEqual([]);
    }),
  ),
);

it.effect("allows only exact settlement to drain an ended guild writer", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const { a } = yield* writers(() => 1000);
      const f = yield* open(a.session.id, () => 1000, guild.credentialIdentity);
      expect(yield* f.send("admit", write(delivery))).toBe(202);
      yield* f.api.stop(a.session.id, a.ownerIdentity);
      expect(yield* f.send("release-rejected", delivery)).toBe(503);
      expect(yield* f.count()).toBe(1);
      expect(yield* f.send("settle", delivery)).toBe(200);
      expect(yield* f.count()).toBe(0);
    }),
  ),
);

const contender = (id: string, client: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout=0`;
    const router = yield* open(id, () => 1000, guild.credentialIdentity, client);
    return {
      ...router,
      sql,
      history: () =>
        sql`SELECT admission_attempt_id FROM preview_target_reservation_attempts ORDER BY admission_attempt_id`.pipe(
          Effect.map((rows) => rows.map((r) => r.admission_attempt_id)),
        ),
    };
  });
type Contender = Effect.Success<ReturnType<typeof contender>>;
const distinct = { workId: "bot-delivery:disjoint", admissionAttemptId: first.workId.slice(11) };
const compete = (left: Contender, right: Contender) =>
  Effect.gen(function* () {
    expect(left.sql).not.toBe(right.sql);
    const start = yield* Deferred.make<void>();
    const ready = yield* Deferred.make<void>();
    const rival = yield* Effect.forkChild(
      Effect.gen(function* () {
        yield* Deferred.succeed(ready, undefined);
        yield* Deferred.await(start);
        return yield* right.send("admit", write(other));
      }),
    );
    yield* Deferred.await(ready);
    yield* Deferred.succeed(start, undefined);
    const status = yield* left.send("admit", write(delivery));
    const peer = yield* Fiber.join(rival);
    expect([status, peer].sort((a, b) => a - b)).toEqual([202, 503]);
    const a = { ...left, work: delivery };
    const b = { ...right, work: other };
    return status === 202 ? ([a, b] as const) : ([b, a] as const);
  });

it.effect("excludes guild writers across independent connections to one file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "writers.sqlite");
    const { a, b } = yield* connect(
      filename,
      writers(() => 1000),
    );
    const held = yield* connect(
      filename,
      Effect.gen(function* () {
        const left = yield* contender(a.session.id, "client");
        return yield* connect(
          filename,
          Effect.gen(function* () {
            const right = yield* contender(b.session.id, "second");
            // A real heartbeat takes the file writer lock without creating a
            // reservation. The peer must fail promptly and leave no history.
            yield* left.sql.withTransaction(
              Effect.gen(function* () {
                yield* left.api.heartbeat(a.session.id, a.supervisorIdentity, 1);
                expect(yield* right.send("admit", write(other))).toBe(503);
              }),
            );
            expect(yield* right.history()).toEqual([]);
            expect(yield* right.count()).toBe(0);
            const [winner, loser] = yield* compete(left, right);
            expect(yield* winner.count()).toBe(1);
            expect(yield* loser.count()).toBe(0);
            // All writer transactions have completed. The losing handle can write
            // elsewhere, but must still observe this committed reservation.
            expect(yield* loser.send("admit", write(loser.work))).toBe(503);
            expect(yield* loser.history()).toEqual([winner.work.admissionAttemptId]);
            expect(yield* loser.send("admit", write(distinct, "33"))).toBe(202);
            expect(yield* loser.send("settle", distinct)).toBe(200);
            expect(yield* loser.send("settle", winner.work)).toBe(503);
            expect(yield* winner.send("settle", winner.work)).toBe(200);
            expect(yield* winner.send("settle", winner.work)).toBe(200);
            expect(yield* winner.count()).toBe(0);
            expect(
              yield* loser.send(
                "admit",
                write({ ...winner.work, admissionAttemptId: loser.work.admissionAttemptId }),
              ),
            ).toBe(503);
            expect(yield* loser.send("admit", write(loser.work))).toBe(202);
            expect(yield* winner.send("settle", winner.work)).toBe(200);
            expect(yield* loser.count()).toBe(1);
            expect(yield* loser.send("quarantine", loser.work)).toBe(200);
            const owner = loser.work === delivery ? a : b;
            yield* loser.api.stop(owner.session.id, owner.ownerIdentity);
            return { id: owner.session.id, client: loser.token.clientId, work: loser.work };
          }),
        );
      }),
    );
    yield* connect(
      filename,
      Effect.gen(function* () {
        const owner = yield* contender(held.id, held.client);
        expect(yield* owner.send("release-rejected", held.work)).toBe(503);
        expect(yield* owner.send("settle", held.work)).toBe(503);
        expect(yield* owner.count()).toBe(1);
        expect(yield* owner.history()).toHaveLength(3);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const authorityFixture = (id: string, now: () => number, issuer?: string) =>
  Effect.gen(function* () {
    const f = yield* open(id, now, issuer, "client", "private-authority");
    const execute = (req: Request) =>
      f.handler.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
        Effect.map(HttpServerResponse.toWeb),
        Effect.scoped,
        Effect.orDie,
      );
    const httpClient = HttpClient.make((req) =>
      Effect.gen(function* () {
        const response = yield* execute(yield* HttpClientRequest.toWeb(req));
        return HttpClientResponse.fromWeb(req, response);
      }).pipe(Effect.orDie),
    );
    const client = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://controller.invalid",
      authorityToken: Redacted.make("private-authority"),
      httpClient,
    });
    const direct = client.authorizeExternalTargetWorkTransition;
    const accepted = client.authorizeAcceptedWorkTransition;
    if (!direct || !accepted) return yield* Effect.die("missing client");
    const identity = { binding: { ...f.token.previewSession }, clientId: f.token.clientId };
    const check = (work: typeof first, principal = identity) =>
      Effect.promise(async () =>
        Promise.all([
          direct({ ...principal, ...work }),
          accepted({ ...principal, ...work, kind: "external-target" }),
        ]),
      );
    return { ...f, identity, check, execute };
  });
for (const kind of ["guild", "browser"])
  it.live("checks exact committed " + kind + " authority on both HTTP paths", () =>
    connect(
      ":memory:",
      Effect.gen(function* () {
        const now = () => 1000;
        const created = kind === "guild" ? (yield* writers(now)).a : yield* setup(now);
        const id = created.session.id;
        const f = yield* authorityFixture(
          id,
          now,
          kind === "guild" ? guild.credentialIdentity : undefined,
        );
        const work = kind === "guild" ? delivery : first;
        expect(yield* f.check(work)).toEqual([false, false]);
        expect(yield* f.send("admit", kind === "guild" ? write(work) : read(work))).toBe(202);
        expect(yield* f.check(work)).toEqual([true, true]);
        const sql = yield* SqlClient.SqlClient;
        const raw = { ...work, ...f.identity };
        const outer = yield* sql.withTransaction(
          f.execute(
            new Request(
              "https://controller.invalid/_internal/preview/v1/target/work/authorize-transition",
              {
                method: "POST",
                headers: {
                  authorization: "Bearer private-authority",
                  "content-type": "application/json",
                },
                body: JSON.stringify(raw),
              },
            ),
          ),
        );
        expect(yield* Effect.promise(() => outer.json())).toEqual({ authorized: false });
        for (const patch of [{ sessionId: "foreign" }, { generation: 2 }, { role: "sheet-web" }]) {
          expect(
            yield* f.check(work, { ...f.identity, binding: { ...f.identity.binding, ...patch } }),
          ).toEqual([false, false]);
        }
        expect(yield* f.check(work, { ...f.identity, clientId: "other" })).toEqual([false, false]);
        expect(yield* f.check({ ...work, admissionAttemptId: next.admissionAttemptId })).toEqual([
          false,
          false,
        ]);
        expect(yield* f.count()).toBe(1);
        yield* f.api.stop(id, created.ownerIdentity);
        expect(yield* f.check(work)).toEqual([true, true]);
        expect(yield* f.send("settle", work)).toBe(200);
        expect(yield* f.check(work)).toEqual([true, true]);
        expect(yield* f.send("settle", work)).toBe(200);
        expect(yield* f.count()).toBe(0);
      }),
    ),
  );
it.live("does not transfer a prior authority decision to a replacement", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      let time = 1000;
      const now = () => time;
      const {
        session: { id },
      } = yield* setup(now);
      const f = yield* authorityFixture(id, now);
      expect(yield* f.send("admit", read(first))).toBe(202);
      expect(yield* f.check(first)).toEqual([true, true]);
      expect(yield* f.send("settle", first)).toBe(200);
      expect(yield* f.send("admit", read(next))).toBe(202);
      expect(yield* f.check(first)).toEqual([false, false]);
      expect(yield* f.send("settle", first)).toBe(503);
      time += previewSessionLeaseMs;
      expect(yield* f.check(next)).toEqual([false, false]);
      expect(yield* f.count()).toBe(1);
      expect(yield* f.check(next)).toEqual([true, true]);
      expect(yield* f.send("quarantine", next)).toBe(200);
      expect(yield* f.check(next)).toEqual([true, true]);
      expect(yield* f.send("settle", next)).toBe(503);
      expect(yield* f.count()).toBe(1);
    }),
  ),
);

it.live("refuses untrusted authority headers and non-target work without echoing credentials", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const now = () => 1000;
      const {
        session: { id },
      } = yield* setup(now);
      expect(yield* Effect.isFailure(open(id, now, undefined, "client", "  "))).toBe(true);
      const f = yield* authorityFixture(id, now);
      expect(yield* f.send("admit", read(first))).toBe(202);
      const body = { ...first, ...f.identity, kind: "external-target" };
      const post = (data: unknown, authorization = "Bearer private-authority") =>
        Effect.gen(function* () {
          const response = yield* f.execute(
            new Request(
              "https://controller.invalid/_internal/preview/v1/accepted-work/authorize-transition",
              {
                method: "POST",
                headers: { authorization, "content-type": "application/json" },
                body: JSON.stringify(data),
              },
            ),
          );
          expect(yield* Effect.promise(() => response.text())).not.toContain("private-authority");
          return response.status;
        });
      for (const auth of ["", "Bearer ", "Bearer synthetic", "Bearer wrong"])
        expect(yield* post(body, auth)).toBe(401);
      for (const patch of [
        { kind: "trigger" },
        { kind: "smoke" },
        { kind: "job" },
        { admissionAttemptId: undefined },
        { extra: true },
        { binding: { ...f.identity.binding, other: true } },
      ])
        expect(yield* post({ ...body, ...patch })).toBe(400);
      expect(yield* f.count()).toBe(1);
    }),
  ),
);

it.live("rejects a changed issuer and stale generation after actual resume", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      let time = 1000;
      const now = () => time;
      const { a } = yield* writers(now);
      const f = yield* authorityFixture(a.session.id, now, guild.credentialIdentity);
      expect(yield* f.send("admit", write(delivery))).toBe(202);
      const otherIssuer = yield* authorityFixture(a.session.id, now, "foreign");
      expect(yield* otherIssuer.check(delivery)).toEqual([false, false]);
      expect(yield* f.check(delivery)).toEqual([true, true]);
      time += 31000;
      const resumed = yield* f.api.resume(a.session.id, a.ownerIdentity);
      expect(resumed.session.generation).toBe(2);
      expect(yield* f.check(delivery)).toEqual([false, false]);
      expect(yield* f.send("settle", delivery)).toBe(503);
      expect(yield* f.count()).toBe(1);
    }),
  ),
);

it.live("denies both lookup paths after reservation schema drift", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const now = () => 1000;
      const {
        session: { id },
      } = yield* setup(now);
      const f = yield* authorityFixture(id, now);
      expect(yield* f.send("admit", read(first))).toBe(202);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP INDEX preview_browser_attempt_v1`;
      expect(yield* f.check(first)).toEqual([false, false]);
      expect(yield* f.send("settle", first)).toBe(503);
      expect(yield* f.count()).toBe(1);
    }),
  ),
);

const verify = vi.hoisted(() => vi.fn());
const verifierModule = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  return createRequire(import.meta.resolve("sheet-auth/oauth-resource-authorization")).resolve(
    "@better-auth/oauth-provider/resource-client",
  );
});
vi.mock(verifierModule, () => ({
  oauthProviderResourceClient: () => ({ getActions: () => ({ verifyAccessToken: verify }) }),
}));

const preferred = "/_internal/preview/v1/accepted-work/authorize-transition";
const oauthFixture = Effect.gen(function* () {
  const now = () => 1000;
  const { a } = yield* writers(now);
  const id = a.session.id;
  const api = yield* makePreviewSessionController(now);
  const authorityToken = Redacted.make("private-authority");
  const issuer = "https://auth.invalid";
  const binding = { sessionId: id, generation: 1, role };
  vi.stubGlobal("fetch", async () => Response.json({ issuer }));
  verify.mockResolvedValue({
    iss: issuer,
    aud: "preview",
    azp: "client",
    scope: "workflow.enqueue",
    exp: Math.floor(Date.now() / 1000) + 300,
    tiara_preview_session: binding,
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      vi.unstubAllGlobals();
      verify.mockReset();
    }),
  );
  const requests: string[] = [];
  const bodies: unknown[] = [];
  let unavailable = false;
  let afterLookup: () => Effect.Effect<void> = () => Effect.void;
  let transport: (req: Request) => Effect.Effect<Response> = () => Effect.die("router not ready");
  const httpClient = HttpClient.make((req) =>
    Effect.gen(function* () {
      const request = yield* HttpClientRequest.toWeb(req);
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === preferred) {
        bodies.push(yield* Effect.promise(() => request.clone().json()));
        if (unavailable)
          return HttpClientResponse.fromWeb(req, new Response(null, { status: 503 }));
      }
      const response = yield* transport(request);
      if (path === preferred) {
        const action = afterLookup;
        afterLookup = () => Effect.void;
        if (
          Schema.is(Schema.Struct({ authorized: Schema.Literal(true) }))(
            yield* Effect.promise(() => response.clone().json()),
          )
        )
          yield* action();
      }
      return HttpClientResponse.fromWeb(req, response);
    }).pipe(Effect.orDie),
  );
  const previewSessionAuthority = makeHttpPreviewSessionAuthority({
    controllerUrl: "https://controller.invalid",
    authorityToken,
    httpClient,
  });
  const oauth = yield* makeOAuthResourceTokenAuthorizer({
    issuer,
    audience: "preview",
    requiredScopes: ["workflow.enqueue"],
    requirePreviewSession: true,
    previewSessionAuthority,
  });
  const ordinary = PreviewSessionControllerHttpRoutes(api, {
    authorityToken,
    administrationToken: Redacted.make("admin"),
    authenticateWorkload: authenticatePreviewWorkload(oauth),
  });
  const targets = yield* makeBrowserReservationRoutes(
    oauth,
    account,
    now,
    { credentialIdentity: guild.credentialIdentity },
    authorityToken,
  );
  const handler = yield* HttpRouter.toHttpEffect(
    Layer.merge(ordinary, targets).pipe(Layer.provide(HttpRouter.layer)),
  );
  transport = (req) =>
    handler.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
      Effect.map(HttpServerResponse.toWeb),
      Effect.scoped,
      Effect.orDie,
    );
  const send = (op: string, body: unknown) =>
    transport(
      new Request("https://controller.invalid/_internal/preview/v1/target/work/" + op, {
        method: "POST",
        headers: { authorization: "Bearer synthetic", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    ).pipe(Effect.map((r) => r.status));
  return {
    send,
    requests,
    bodies,
    binding,
    onAuthorized: (action: () => Effect.Effect<void>) => {
      afterLookup = action;
    },
    failPreferred: (value: boolean) => {
      unavailable = value;
    },
    stop: () => api.stop(id, a.ownerIdentity),
    count: () => api.status(id).pipe(Effect.map((s) => s.unsettled)),
  };
});

it.live("composes OAuth with exact target authorization after live admission ends", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const f = yield* oauthFixture;
      expect(yield* f.send("admit", write(delivery))).toBe(202);
      expect(yield* f.send("admit", write(other, "33"))).toBe(202);
      yield* f.stop();
      expect(yield* f.send("admit", write(distinct))).toBe(401);
      expect(f.requests.at(-1)).toBe("/_internal/preview/v1/authorize");
      f.requests.length = 0;
      f.failPreferred(true);
      expect(yield* f.send("settle", delivery)).toBe(401);
      expect(f.requests).toEqual([preferred]);
      expect(yield* f.count()).toBe(2);
      f.failPreferred(false);
      expect(
        yield* f.send("settle", { ...delivery, admissionAttemptId: next.admissionAttemptId }),
      ).toBe(401);
      expect(yield* f.send("settle", delivery)).toBe(200);
      expect(yield* f.send("settle", delivery)).toBe(200);
      expect(f.bodies.at(-1)).toEqual({
        ...delivery,
        binding: f.binding,
        clientId: "client",
        kind: "external-target",
      });
      expect(yield* f.send("release-rejected", other)).toBe(503);
      expect(yield* f.send("quarantine", other)).toBe(200);
      expect(yield* f.send("settle", other)).toBe(503);
      expect(yield* f.count()).toBe(1);
      expect(f.requests).toEqual(Array(7).fill(preferred));
      expect(verify).toHaveBeenCalledTimes(1);
    }),
  ),
);

it.live("rechecks browser ownership when an authorized reply races a successor", () =>
  connect(
    ":memory:",
    Effect.gen(function* () {
      const f = yield* oauthFixture;
      expect(yield* f.send("admit", read(first))).toBe(202);
      f.onAuthorized(() =>
        Effect.gen(function* () {
          expect(yield* f.send("settle", first)).toBe(200);
          expect(yield* f.send("admit", read(next))).toBe(202);
        }),
      );
      expect(yield* f.send("quarantine", first)).toBe(503);
      expect(yield* f.count()).toBe(1);
      expect(yield* f.send("settle", first)).toBe(401);
      yield* f.stop();
      expect(yield* f.send("settle", next)).toBe(200);
      expect(yield* f.send("settle", next)).toBe(200);
      expect(yield* f.count()).toBe(0);
      expect(verify).toHaveBeenCalledTimes(1);
    }),
  ),
);
