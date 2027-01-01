import { expect, it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Cause, Effect, FileSystem, Layer, Path, Redacted, Fiber, Deferred } from "effect";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/unstable/sql";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { ownedInertSmokeTargetId } from "sheet-workflow-contracts";
import { targetRegistrationClient, targetRegistrationRoutes } from "./target-registration";
import { makeDevelopmentTargetRegistry } from "./preview-targets";

const config = {
  administrationToken: Redacted.make("synthetic-admin"),
  googleIdentity: "google-test",
  botIdentity: "bot-test",
};
const controllerUrl = "https://controller.invalid";
const url = controllerUrl + "/_internal/preview/v1/target/register";
const sheet = {
  target: "alias",
  kind: "spreadsheet" as const,
  resourceId: "sheet-1",
  credentialIdentity: config.googleIdentity,
  permissionChecks: { read: true, write: true },
  verifiedAt: 123,
};
const guild = {
  ...sheet,
  target: "guild",
  kind: "guild" as const,
  resourceId: "22",
  credentialIdentity: config.botIdentity,
};
const fixture = Effect.gen(function* () {
  const routes = yield* targetRegistrationRoutes(config);
  const handler = yield* HttpRouter.toHttpEffect(routes.pipe(Layer.provide(HttpRouter.layer)));
  const execute = (req: Request) =>
    handler.pipe(
      Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
      Effect.map(HttpServerResponse.toWeb),
      Effect.scoped,
      Effect.orDie,
    );
  let lost = false;
  let calls = 0;
  const httpClient = HttpClient.make((req) =>
    Effect.gen(function* () {
      calls++;
      expect(req.url).toBe(url);
      expect(req.method).toBe("POST");
      const response = yield* execute(yield* HttpClientRequest.toWeb(req));
      if (lost) return yield* Effect.die("private-response");
      return HttpClientResponse.fromWeb(req, response);
    }).pipe(Effect.orDie),
  );
  const register = targetRegistrationClient({ ...config, controllerUrl, httpClient });
  const raw = (authorization: string, body: string) =>
    execute(
      new Request(url, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body,
      }),
    );
  return {
    register,
    raw,
    calls: () => calls,
    lose: (value: boolean) => {
      lost = value;
    },
  };
});
it.effect("authenticates before decoding and refuses substitutions", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    for (const token of ["", "Bearer workload", "Bearer authority"])
      expect((yield* f.raw(token, "invalid")).status).toBe(401);
    for (const patch of [
      { extra: true },
      { kind: "other" },
      { credentialIdentity: undefined },
      { permissionChecks: { read: true, write: true, extra: true } },
    ]) {
      expect(
        (yield* f.raw("Bearer synthetic-admin", JSON.stringify({ ...sheet, ...patch }))).status,
      ).toBe(400);
    }
    for (const proof of [
      { ...sheet, credentialIdentity: "foreign" },
      { ...guild, credentialIdentity: "foreign" },
      { ...sheet, permissionChecks: { read: true, write: false } },
      { ...guild, target: ownedInertSmokeTargetId },
    ]) {
      expect(yield* Effect.isFailure(f.register(proof))).toBe(true);
    }
    const sql = yield* SqlClient.SqlClient;
    expect(yield* sql.withTransaction(Effect.isFailure(f.register(sheet)))).toBe(true);
    expect(yield* sql`SELECT target FROM main.preview_verified_targets`).toEqual([]);
    expect(
      yield* Effect.isFailure(
        targetRegistrationRoutes({ ...config, administrationToken: Redacted.make(" ") }),
      ),
    ).toBe(true);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
it.effect("acknowledges durable registration only and permits exact retry after reply loss", () =>
  Effect.gen(function* () {
    const filename = (yield* Path.Path).join(
      yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped(),
      "targets.sqlite",
    );
    const layer = () => SqliteClient.layer({ filename });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture;
        f.lose(true);
        const failure = yield* Effect.flip(f.register(sheet));
        expect(JSON.stringify(failure)).not.toContain("private-response");
        expect(f.calls()).toBe(1);
        f.lose(false);
        yield* f.register(sheet);
        yield* f.register(guild);
        expect(yield* Effect.isFailure(f.register({ ...sheet, target: "different" }))).toBe(true);
        expect(yield* Effect.isFailure(f.register({ ...guild, resourceId: "33" }))).toBe(true);
        const ack = yield* f.raw("Bearer synthetic-admin", JSON.stringify(guild));
        expect(yield* Effect.promise(() => ack.json())).toEqual({ registered: true });
      }).pipe(Effect.provide(layer())),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* makeDevelopmentTargetRegistry(config.googleIdentity);
        for (const target of [sheet, guild])
          expect(yield* registry.findVerifiedTarget(target)).toBe(target.target);
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT name FROM sqlite_schema WHERE name LIKE 'preview_session%' OR name LIKE 'preview_trigger%' OR name LIKE 'preview_target_reservation%'`,
        ).toEqual([]);
      }).pipe(Effect.provide(layer())),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("rejects ambiguous acknowledgements and bounds stalled responses", () =>
  Effect.gen(function* () {
    const entered = yield* Deferred.make<void>();
    const client = (response: Response) =>
      targetRegistrationClient({
        ...config,
        controllerUrl,
        httpClient: HttpClient.make((req) =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.as(HttpClientResponse.fromWeb(req, response)),
          ),
        ),
      });
    const fiber = yield* Effect.forkChild(client(new Response(new ReadableStream()))(sheet));
    yield* Deferred.await(entered);
    yield* TestClock.adjust("6 seconds");
    expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
    for (const response of [
      Response.json({ registered: false }),
      Response.json({ registered: true, extra: true }),
      Response.json({ registered: true }, { status: 202 }),
    ])
      expect(yield* Effect.isFailure(client(response)(sheet))).toBe(true);
  }),
);

it.effect("keeps transport uncertainty and cancellation distinct from rejection", () =>
  Effect.gen(function* () {
    const client = (status: number) =>
      targetRegistrationClient({
        ...config,
        controllerUrl,
        httpClient: HttpClient.make((req) =>
          Effect.succeed(HttpClientResponse.fromWeb(req, new Response(null, { status }))),
        ),
      });
    expect((yield* Effect.flip(client(503)(sheet))).reason).toBe("controller-request-failed");
    expect((yield* Effect.flip(client(403)(sheet))).reason).toBe("controller-request-denied");
    const interrupted = targetRegistrationClient({
      ...config,
      controllerUrl,
      httpClient: HttpClient.make(() => Effect.interrupt),
    });
    const exit = yield* Effect.exit(interrupted(sheet));
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  }),
);

for (const [key, duplicate] of [
  ['"resourceId":', '"resourceId":"foreign","resourceId":'],
  ['"credentialIdentity":', '"credentialIdentity":"foreign","credentialIdentity":'],
  ['"write":', '"write":false,"write":'],
  ['"read":', String.raw`"r\u0065ad":false,"read":`],
  ['"target":', '"target":"alias","target":'],
] as const)
  it.effect("rejects duplicate evidence " + key, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const raw = JSON.stringify(sheet).replace(key, duplicate);
      expect((yield* f.raw("Bearer workload", raw)).status).toBe(401);
      const response = yield* f.raw("Bearer synthetic-admin", raw);
      const sql = yield* SqlClient.SqlClient;
      expect({
        status: response.status,
        rows: yield* sql`SELECT target FROM main.preview_verified_targets`,
      }).toEqual({ status: 400, rows: [] });
      expect(yield* sql`SELECT identity FROM main.preview_target_credential_identity`).toEqual([]);
      yield* f.register(sheet);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );

for (const key of ["registered", String.raw`regist\u0065red`])
  it.effect("rejects duplicate acknowledgement " + key, () =>
    Effect.gen(function* () {
      let calls = 0;
      const register = targetRegistrationClient({
        ...config,
        controllerUrl,
        httpClient: HttpClient.make((req) =>
          Effect.sync(() => {
            calls++;
            const body = '{"' + key + '":false,"registered":true}';
            return HttpClientResponse.fromWeb(
              req,
              new Response(body, { headers: { "content-type": "application/json" } }),
            );
          }),
        ),
      });
      const result = yield* Effect.exit(register(sheet));
      expect(calls).toBe(1);
      if (result._tag === "Success") return yield* Effect.die("ambiguous success");
      expect(result.cause.reasons).toMatchObject([
        { _tag: "Fail", error: { reason: "invalid-controller-response" } },
      ]);
      expect(Cause.pretty(result.cause)).not.toMatch(/synthetic-admin|registered|sheet-1/);
    }),
  );

for (const proof of [sheet, guild])
  it.effect(
    "preserves newer " + proof.kind + " verification across a lost reply and delayed retry",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const filename = (yield* Path.Path).join(
          yield* fs.makeTempDirectoryScoped(),
          "retry.sqlite",
        );
        const layer = () => SqliteClient.layer({ filename });
        const newer = { ...proof, verifiedAt: proof.verifiedAt + 1 };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const original = yield* fixture;
            original.lose(true);
            expect((yield* Effect.flip(original.register(proof))).reason).toBe(
              "controller-request-failed",
            );
            expect(original.calls()).toBe(1);
            original.lose(false);
            const sql = yield* SqlClient.SqlClient;
            yield* Effect.scoped(
              Effect.gen(function* () {
                expect(yield* SqlClient.SqlClient).not.toBe(sql);
                const peer = yield* fixture.pipe(
                  Effect.provideService(Layer.CurrentMemoMap, yield* Layer.makeMemoMap),
                );
                yield* peer.register(newer);
                yield* peer.register(newer);
              }).pipe(Effect.provide(layer())),
            );
            yield* original.register(proof);
            expect(original.calls()).toBe(2);
          }).pipe(Effect.provide(layer())),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const registry = yield* makeDevelopmentTargetRegistry(config.googleIdentity);
            expect(yield* registry.findVerifiedTarget(proof)).toBe(proof.target);
            const sql = yield* SqlClient.SqlClient;
            expect(
              yield* sql`SELECT verified_at FROM main.preview_verified_targets WHERE target=${proof.target}`,
            ).toEqual([{ verified_at: newer.verifiedAt }]);
          }).pipe(Effect.provide(layer())),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

it.effect("keeps the latest valid verification across competing refreshes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const refresh = (verifiedAt: number) => f.register({ ...sheet, verifiedAt });
    yield* refresh(100);
    yield* Effect.all([refresh(300), refresh(200)], { concurrency: 2 });
    for (const patch of [
      { credentialIdentity: "other" },
      { resourceId: "other" },
      { permissionChecks: { read: false, write: true } },
    ]) {
      const error = yield* Effect.flip(f.register({ ...sheet, ...patch, verifiedAt: 400 }));
      expect(error.reason).toBe("controller-request-denied");
    }
    const sql = yield* SqlClient.SqlClient;
    const registry = yield* makeDevelopmentTargetRegistry(config.googleIdentity);
    const rollback = sql.withTransaction(
      registry
        .registerVerified({ ...sheet, verifiedAt: 500 })
        .pipe(Effect.andThen(Effect.fail("rollback"))),
    );
    expect(yield* Effect.flip(rollback)).toBe("rollback");
    expect(yield* sql`SELECT verified_at FROM main.preview_verified_targets`).toEqual([
      { verified_at: 300 },
    ]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
