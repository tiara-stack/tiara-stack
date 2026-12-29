import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/unstable/http";
import { SqlClient } from "effect/unstable/sql";
import {
  makeRunnerSourceController,
  PreviewSessionError,
  previewSupervisorLeaseMs,
  previewSessionLeaseMs,
} from "./preview-sessions";
import {
  runnerSourceClient,
  runnerSourceRoutes,
  type PreviewWorkloadAuthenticatedIdentity,
} from "./preview-session-http";

const db = SqliteClient.layer({ filename: ":memory:" });
const role = "sheet-workflows-runner";
const body = {
  revision: "old",
  previousRevision: null,
  runnerArtifactDigest: "sha256:" + "a".repeat(64),
  deployedManifestDigest: "sha256:" + "b".repeat(64),
};
const creation = {
  owner: "developer",
  checkout: "/synthetic",
  requestedRevision: "old",
  manifests: {
    [role]: body.runnerArtifactDigest,
    "deployed-manifest": body.deployedManifestDigest,
  },
};
const fixture = Effect.gen(function* () {
  const clock = { now: 100000 };
  const { api, authorizeRunnerSourceActivation: authorize } = yield* makeRunnerSourceController(
    () => clock.now,
  );
  const { session, supervisorIdentity, ownerIdentity } = yield* api.create(creation);
  const { id, generation } = session;
  const identity: PreviewWorkloadAuthenticatedIdentity = {
    sessionId: id,
    generation,
    role,
    oauthClientId: "registered",
  };
  const reservation = yield* api.authorizeCredentialIssue(id, generation, role);
  yield* api.registerCredentialIdentity({
    id,
    generation,
    role,
    reservationId: reservation.reservationId,
    credentialName: "workload-identity",
    serviceAccount: "tiara-stack-dev/preview-runner",
    oauthClientId: "registered",
    credentialFile: "/synthetic/token",
  });
  const activate = (revision: string) => api.activate(id, generation, supervisorIdentity, revision);
  const request = (revision: string) =>
    api.requestRevision(id, generation, supervisorIdentity, revision);
  return {
    clock,
    api,
    authorize,
    identity,
    id,
    ownerIdentity,
    activate,
    request,
    input: { ...body, ...identity, role } as const,
  };
});
const url = "https://synthetic.invalid";
const path = "/_internal/preview/v1/workload/runner-source/authorize";
const token = Redacted.make("synthetic-workload");
it.effect("checks authenticated source transitions over the opt-in client and handler", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let identity = f.identity;
    const routes = runnerSourceRoutes(f.authorize, (headers) =>
      headers.authorization === "Bearer synthetic-workload"
        ? Effect.succeed(identity)
        : Effect.fail(new PreviewSessionError({ reason: "denied" })),
    );
    const handler = yield* HttpRouter.toHttpEffect(routes.pipe(Layer.provide(HttpRouter.layer)));
    const send = (req: Request) =>
      handler.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
      );
    const httpClient = HttpClient.make((request) =>
      Effect.gen(function* () {
        expect(request.method).toBe("POST");
        expect(request.url).toBe(url + path);
        const response = yield* send(yield* HttpClientRequest.toWeb(request));
        return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response));
      }).pipe(Effect.scoped, Effect.orDie),
    );
    const client = runnerSourceClient({
      controllerUrl: url,
      httpClient,
      workloadToken: token,
      sessionId: f.id,
      generation: 1,
    });
    expect(yield* Effect.isFailure(client(body))).toBe(true);
    yield* f.activate("old");
    const first = yield* client(body);
    expect(first).toEqual({
      runnerArtifactDigest: body.runnerArtifactDigest,
      deployedManifestDigest: body.deployedManifestDigest,
      requestedRevision: "old",
      role,
      sessionId: f.id,
      generation: 1,
      phase: "active",
      previousRevision: "old",
    });
    expect(yield* client({ ...body, previousRevision: "old" })).toEqual(first);
    const before = yield* f.api.status(f.id);
    for (const patch of [
      { role: "sheet-workflows-api" as const },
      { generation: 2 },
      { sessionId: "other" },
      { oauthClientId: "wrong" },
    ]) {
      identity = { ...f.identity, ...patch };
      expect((yield* Effect.flip(client(body))).reason).toBe("controller-request-denied");
    }
    identity = f.identity;
    for (const patch of [
      { revision: "other" },
      { previousRevision: "other" },
      { deployedManifestDigest: body.runnerArtifactDigest },
      { runnerArtifactDigest: body.deployedManifestDigest },
    ]) {
      expect(yield* Effect.isFailure(client({ ...body, ...patch }))).toBe(true);
    }
    const raw = (value: unknown, authorization: string) =>
      send(
        new Request(url + path, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: JSON.stringify(value),
        }),
      );
    expect((yield* raw(body, "")).status).toBe(401);
    expect(
      (yield* raw({ ...body, oauthClientId: "spoof" }, "Bearer synthetic-workload")).status,
    ).toBe(400);
    expect(
      (yield* raw({ ...body, runnerArtifactDigest: "invalid" }, "Bearer synthetic-workload"))
        .status,
    ).toBe(400);
    expect(yield* f.api.status(f.id)).toEqual(before);
    yield* f.request("new");
    const next = { ...body, revision: "new", previousRevision: "old" };
    expect(yield* client(next)).toMatchObject({
      requestedRevision: "new",
      previousRevision: "old",
      phase: "starting",
    });
    for (const previousRevision of [null, "new", "unknown"])
      expect(yield* Effect.isFailure(client({ ...next, previousRevision }))).toBe(true);
    expect(yield* Effect.isFailure(client(body))).toBe(true);
    yield* f.activate("new");
    expect(yield* Effect.isFailure(client(next))).toBe(true);
    expect((yield* client({ ...next, previousRevision: "new" })).phase).toBe("active");
    yield* f.api.stop(f.id, f.ownerIdentity);
    expect(yield* Effect.isFailure(client({ ...next, previousRevision: null }))).toBe(true);
  }).pipe(Effect.provide(db)),
);

it.effect("rejects stale source identity after resume and reconciles expiry", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.activate("old");
    f.clock.now += previewSupervisorLeaseMs;
    const rotated = yield* f.api.resume(f.id, f.ownerIdentity);
    yield* f.api.activate(f.id, 2, rotated.supervisorIdentity, "old");
    expect(yield* Effect.isFailure(f.authorize(f.input))).toBe(true);
    expect(yield* Effect.isFailure(f.authorize({ ...f.input, generation: 2 }))).toBe(true);
    f.clock.now += previewSessionLeaseMs;
    expect(yield* Effect.isFailure(f.authorize({ ...f.input, generation: 2 }))).toBe(true);
    const sql = yield* SqlClient.SqlClient;
    expect(yield* sql`SELECT phase FROM preview_sessions WHERE id=${f.id}`).toEqual([
      { phase: "expired" },
    ]);
  }).pipe(Effect.provide(db)),
);

it.effect("holds declared intent and ledger-only conflicts without writes", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const declared = yield* f.api.create({
      ...creation,
      targets: ["sheet"],
      triggers: [{ name: "autoCheckin", targets: ["sheet"] }],
    });
    expect(
      yield* Effect.isFailure(f.authorize({ ...f.input, sessionId: declared.session.id })),
    ).toBe(true);
    yield* f.activate("old");
    const sql = yield* SqlClient.SqlClient;
    const intercepted = new Proxy(sql, {
      apply(target, receiver, args) {
        const statement = Reflect.apply(target, receiver, args);
        return statement.compile()[0].includes("preview_owned_workflow_ledger_only_preparations")
          ? Effect.succeed([{}])
          : statement;
      },
    });
    const other = yield* makeRunnerSourceController(() => f.clock.now).pipe(
      Effect.provideService(SqlClient.SqlClient, intercepted),
    );
    const failure = yield* Effect.flip(other.authorizeRunnerSourceActivation(f.input));
    expect(failure).toMatchObject({ reason: "ledger-only-session-transition-refused" });
    expect((yield* f.api.status(f.id)).phase).toBe("active");
  }).pipe(Effect.provide(db)),
);

it.effect("bounds source requests and rejects substituted replies without token disclosure", () =>
  Effect.gen(function* () {
    const client = (httpClient: HttpClient.HttpClient) =>
      runnerSourceClient({
        controllerUrl: url,
        sessionId: "session",
        generation: 1,
        workloadToken: token,
        httpClient,
      })(body);
    const stalled = yield* Effect.forkChild(
      Effect.flip(client(HttpClient.make(() => Effect.never))),
    );
    yield* TestClock.adjust("5 seconds");
    const error = yield* Fiber.join(stalled);
    expect(error.reason).toBe("controller-request-failed");
    expect(JSON.stringify(error)).not.toContain("synthetic-workload");
    const exit = yield* Effect.exit(client(HttpClient.make(() => Effect.interrupt)));
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    const invalid = yield* Effect.flip(
      client(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                runnerArtifactDigest: body.runnerArtifactDigest,
                deployedManifestDigest: body.deployedManifestDigest,
                requestedRevision: "old",
                role,
                sessionId: "other",
                generation: 1,
                phase: "active",
                previousRevision: "old",
              }),
            ),
          ),
        ),
      ),
    );
    expect(invalid.reason).toBe("invalid-controller-response");
  }),
);

it.effect("never authorizes from an outer transaction or at the registered lease deadline", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.activate("old");
    const sql = yield* SqlClient.SqlClient;
    expect(yield* Effect.flip(sql.withTransaction(f.authorize(f.input)))).toMatchObject({
      reason: "runner-source-transaction-uncommitted",
    });
    f.clock.now += previewSessionLeaseMs - 1;
    expect((yield* f.authorize(f.input)).phase).toBe("active");
    f.clock.now++;
    expect(yield* Effect.isFailure(f.authorize(f.input))).toBe(true);
    expect(yield* sql`SELECT phase,unsettled FROM preview_sessions WHERE id=${f.id}`).toEqual([
      { phase: "expired", unsettled: 0 },
    ]);
  }).pipe(Effect.provide(db)),
);
