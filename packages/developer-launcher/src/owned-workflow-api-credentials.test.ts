import { Cause, Deferred, Effect, Fiber, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, it } from "@effect/vitest";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import {
  workflowExecutionEvidenceBinding,
  workflowExecutionGroupIdentity,
} from "./owned-workflow-execution";
import {
  RepositoryOwnedWorkflowProviderPlanSchema,
  type RepositoryOwnedWorkflowProviderPlan,
} from "./owned-workflow-provider-plan";
import { digestIdentity } from "./preview-sessions";
import type { PreviewWorkflowApiAuthorityPayload } from "./preview-workflow-api-authority";
import { previewWorkflowApiDatabaseEndpointIdentity } from "./preview-workflow-api-supervisor";
import { resolveApiCredentials } from "./owned-workflow-api-credentials";
const postgresEndpoint = "postgres://workflow.dev.tiara-stack.moe/tiara";
const workflowApiEndpoint = "https://workflow-api.dev.tiara-stack.moe";
const sha256 = (character: string) => `sha256:${character.repeat(64)}`;

const authorityPayload = (): PreviewWorkflowApiAuthorityPayload => {
  const databaseEndpointIdentity = previewWorkflowApiDatabaseEndpointIdentity(postgresEndpoint);
  if (databaseEndpointIdentity === undefined) throw new Error("fixture endpoint is invalid");
  const issuedAt = 1000;
  return {
    schemaVersion: 1,
    issuedAt,
    expiresAt: issuedAt + 60_000,
    gatewayDomain: "dev.example.test",
    workflowExecution: {
      workflowApiEndpoint,
      databaseEndpoint: postgresEndpoint,
      databaseEndpointIdentity,
      stateIdentity: "workflow-state-dev",
      deployedManifestDigest: sha256("8"),
      schemaArtifactDigest: sha256("9"),
      workflowContractCatalogDigest: sha256("a"),
      authIssuer: "https://auth.dev.tiara-stack.moe",
      credentialEnvironmentBindings: [
        {
          environmentKey: "POSTGRES_URL",
          referenceName: "workflow-database",
          environmentName: "TIARA_PREVIEW_WORKFLOW_API_POSTGRES_URL",
        },
        {
          environmentKey: "SHEET_AUTH_OAUTH_CLIENT_ID",
          referenceName: "internal-oauth-client",
          environmentName: "TIARA_PREVIEW_WORKFLOW_API_OAUTH_CLIENT_ID",
        },
        {
          environmentKey: "SHEET_AUTH_OAUTH_CLIENT_SECRET",
          referenceName: "internal-oauth-client",
          environmentName: "TIARA_PREVIEW_WORKFLOW_API_OAUTH_CLIENT_SECRET",
        },
        {
          environmentKey: "SHEET_AUTH_TRUSTED_DELEGATION_CLIENT_IDS",
          referenceName: "workload-identity",
          environmentName: "TIARA_PREVIEW_WORKFLOW_API_DELEGATION_CLIENT_IDS",
        },
        {
          environmentKey: "SHEET_BOT_GATEWAY_OAUTH_CLIENT_ID",
          referenceName: "workload-identity",
          environmentName: "TIARA_PREVIEW_WORKFLOW_API_BOT_CLIENT_ID",
        },
      ],
    },
    runtimeArtifactAttestations: { schemaVersion: 1, packages: {} },
  };
};

const authorityId = "workflow-postgres-authority-test";
const sourceRevision = "sha256:" + "a".repeat(64);
const attempt = {
  sessionId: "session-workflow-postgres-test",
  generation: 4,
  attemptId: "attempt-workflow-postgres-test",
  sourceRevision,
  checkout: "/tmp/tiara-workflow-postgres-test",
} as const;
const providerResourceId = "execution-resource-test";
const expectedIdentity = {
  serverIdentity: "sha256:4adb945a61697985ff9e7b902588a19e6149420a1797cf30bbedf9ce37a833c7",
  database: "p257d9ee5866e9c87c10ce3c4d224c126_db",
  app: "p257d9ee5866e9c87c10ce3c4d224c126",
  apiRole: "p257d9ee5866e9c87c10ce3c4d224c126_api",
  runnerRole: "p257d9ee5866e9c87c10ce3c4d224c126_runner",
  migrationRole: "p257d9ee5866e9c87c10ce3c4d224c126_migrate",
  applicationStore: "w19cf05cd85cf6f372474fbc5_application",
  commandStore: "w19cf05cd85cf6f372474fbc5_command",
  runStore: "w19cf05cd85cf6f372474fbc5_run",
  clusterStore: "w19cf05cd85cf6f372474fbc5_cluster",
  groupDigest: "17fd6264f99bcdfe65dae8fd108db2d0f1cd9129bcce48b664e43b8abc0202fb",
  executionDatabaseIdentity:
    "sha256:56abf950f6a803aeff347453ea99952097f932c9eeed073c6a323369efbff449",
  ownerMarker:
    '{"session":"session-workflow-postgres-test","owner":"sha256:56abf950f6a803aeff347453ea99952097f932c9eeed073c6a323369efbff449","app":"p257d9ee5866e9c87c10ce3c4d224c126","server":"workflow-postgres-authority-test"}',
};
const database = expectedIdentity.database;
const group = workflowExecutionGroupIdentity({
  sessionId: attempt.sessionId,
  ownerToken: "fixture-owner-token",
  generation: attempt.generation,
  database,
  apiEndpoint: "https://workflow-api.dev.tiara-stack.moe",
  observationEndpoint: "https://workflow-observe.dev.tiara-stack.moe",
  artifacts: {
    api: "1".repeat(64),
    runner: "2".repeat(64),
    contracts: "3".repeat(64),
    deployment: "4".repeat(64),
    workflowVersion: "1",
    actionVersions: { "checkins.open": "1" },
  },
  workloadOAuthClientIds: { ordinary: "fixture-client" },
});
const workflowStateBinding = workflowExecutionEvidenceBinding(group, sourceRevision);
const resourceBindings = [{ resource: "workflow-execution", providerResourceId }] as const;
const runtimeBindings = Schema.decodeUnknownSync(OwnedPreviewRuntimeBindingsSchema)({
  schemaVersion: 1,
  statePlanePolicy: "owned-admission",
  sessionId: attempt.sessionId,
  generation: attempt.generation,
  owner: attempt.sessionId,
  attemptId: attempt.attemptId,
  sourceRevision,
  workflowClusterStorePrefix: workflowStateBinding.ownershipRecordIds.clusterStore,
  controllerUrl: "",
  triggers: [],
  smokeEnabled: false,
  smokeTargets: [],
});
const plan: RepositoryOwnedWorkflowProviderPlan = {
  attempt,
  resourceBindings,
  providerAuthorityId: authorityId,
  executionDatabaseIdentity: expectedIdentity.executionDatabaseIdentity,
  workflowStateBinding,
  workflowRuntime: {
    sessionId: attempt.sessionId,
    generation: attempt.generation,
    sourceRevision,
    role: "ordinary-runner",
    apiEndpoint: "https://workflow-api.dev.tiara-stack.moe",
    workflowGroupTarget: `workflow-execution:${workflowStateBinding.groupDigest}`,
    apiArtifactDigest: "sha256:" + "7".repeat(64),
    deployedManifestDigest: "sha256:" + "8".repeat(64),
    schemaArtifactDigest: "sha256:" + "9".repeat(64),
    workflowContractCatalogDigest: "sha256:" + "a".repeat(64),
    runnerAudience: "sheet-workflows",
    databaseCredentialSecretName: "wfpg-9aae987732ea5972191b321d",
    runtimeBindings,
  },
  runnerImageDigest: "sha256:" + "5".repeat(64),
  sourceSnapshotDigest: "6".repeat(64),
};
const ownerIdentity = "private-owner";
const ownerIdentityDigest = digestIdentity(ownerIdentity);
const owner = "fixture-owner";
const assignment = {
  sessionId: attempt.sessionId,
  generation: 4,
  role: "sheet-workflows-api",
  credentialName: "workload-identity",
  serviceAccount: "fixture/api",
  oauthClientId: "workload-client",
};
const session = {
  id: attempt.sessionId,
  generation: 4,
  owner,
  checkout: attempt.checkout,
  phase: "active",
  requestedRevision: sourceRevision,
  activeRevision: sourceRevision,
  endedAt: null,
  unsettled: 0,
  lastRenewedAt: 1000,
  leaseDeadline: 20000,
  resources: {},
  manifests: { "sheet-workflows-api": sha256("7"), "deployed-manifest": sha256("8") },
};
const references = Object.fromEntries(
  ["internal-oauth-client", "workload-identity", "workflow-database"].map((name) => [
    name,
    "secret://tiara-stack-dev/sheet-workflows-api/" + name,
  ]),
);
const planDigest = digestIdentity(
  JSON.stringify(Schema.decodeUnknownSync(RepositoryOwnedWorkflowProviderPlanSchema)(plan)),
);
const expected = {
  authority: authorityPayload(),
  session,
  assignment,
  ownerIdentityDigest,
  attempt,
  state: "starting",
  plan,
  planDigest,
  revision: 1,
  resourceBindings,
  eligible: true,
  validUntil: 18000,
};
const makeGrant = () => ({
  assignment: { ...assignment },
  attempt: { ...attempt },
  owner,
  ownerIdentityDigest,
  planDigest,
  clientReference: references["internal-oauth-client"],
  workloadReference: references["workload-identity"],
  databaseReference: references["workflow-database"],
  authIssuer: "https://auth.dev.tiara-stack.moe",
  grantId: "private-grant",
  version: 4,
  issuedAt: 1100,
  expiresAt: 16000,
  credentials: {
    authIssuer: "https://auth.dev.tiara-stack.moe",
    oauthClientId: "workload-client",
    oauthClientSecret: Redacted.make("private-value"),
    trustedDelegationClientIds: ["workload-client"],
    botGatewayServiceId: "bot",
    botGatewayOAuthClientId: "bot-client",
    autoCheckinServiceId: "checkin",
    autoCheckinOAuthClientId: "checkin-client",
  },
});
type Dependencies = Parameters<typeof resolveApiCredentials>[1];
const fixture = () => {
  const events: string[] = [];
  const input = structuredClone({
    expected,
    ownerIdentity,
    checkout: attempt.checkout,
    references,
  });
  const state = { time: 2000, observation: structuredClone(expected), grant: makeGrant() };
  const deps: Dependencies = {
    now: () => state.time,
    inspect: () =>
      Effect.sync(() => {
        events.push("inspect");
        return state.observation;
      }),
    read: (scope) =>
      Effect.sync(() => {
        events.push("read");
        expect(scope.ownerIdentityDigest === ownerIdentityDigest).toBe(true);
        Object.assign(scope.assignment, { oauthClientId: "mutated" });
        return state.grant;
      }),
    readCurrent: () =>
      Effect.sync(() => {
        events.push("current");
        return state.grant;
      }),
  };
  return {
    events,
    state,
    input,
    deps,
    resolve: (patch: Dependencies = deps) => resolveApiCredentials(input, patch),
  };
};
it.effect("resolves a pinned role and rechecks immediately before use", () =>
  Effect.gen(function* () {
    const f = fixture();
    const operation = f.resolve();
    f.input.expected.session.owner = "changed";
    f.input.references["workflow-database"] = "changed";
    const resolved = yield* operation;
    expect(f.events).toEqual(["inspect", "read", "inspect", "current", "inspect", "current"]);
    expect(JSON.stringify(resolved)).not.toContain("private-value");
    expect(
      Redacted.value(Redacted.value(resolved.credentials).oauthClientSecret) === "private-value",
    ).toBe(true);
    yield* resolved.assertUsable();
    expect(f.events.slice(6)).toEqual(["inspect", "current", "inspect", "current"]);
  }),
);
it.effect("refuses drift before material access", () =>
  Effect.gen(function* () {
    for (const patch of [
      { ownerIdentity: "other" },
      { checkout: "/other" },
      ...Object.keys(references).map((key) => ({ references: { ...references, [key]: "wrong" } })),
    ]) {
      const f = fixture();
      Object.assign(f.input, patch);
      expect(yield* Effect.isFailure(f.resolve())).toBe(true);
      expect(f.events).toEqual([]);
    }
    for (const patch of [
      { eligible: false },
      { state: "ended" },
      { validUntil: 2000 },
      { revision: 2 },
      { planDigest: "1".repeat(64) },
      { resourceBindings: [] },
      { assignment: { ...assignment, role: "sheet-workflows-runner" } },
      { assignment: { ...assignment, oauthClientId: "other" } },
      { session: { ...session, owner: "other" } },
      { session: { ...session, leaseDeadline: 2000 } },
      { session: { ...session, manifests: {} } },
      { plan: { ...plan, sourceSnapshotDigest: "e".repeat(64) } },
      { authority: { ...expected.authority, expiresAt: 2000 } },
      ...Object.keys(attempt).map((key) => ({ attempt: { ...attempt, [key]: "different" } })),
    ]) {
      const f = fixture();
      Object.assign(f.state.observation, patch);
      expect(yield* Effect.isFailure(f.resolve())).toBe(true);
      expect(f.events).toEqual(["inspect"]);
    }
    const f = fixture();
    expect(yield* Effect.isFailure(f.resolve({ now: f.deps.now }))).toBe(true);
  }),
);
it.effect("refuses coherent invalid scope or authority before material", () =>
  Effect.gen(function* () {
    for (const patch of [
      { eligible: false },
      { state: "ended" },
      { validUntil: 2000 },
      { planDigest: "0".repeat(64) },
      { resourceBindings: [] },
      { assignment: { ...assignment, role: "sheet-workflows-runner" } },
      { session: { ...session, activeRevision: "stale" } },
      { session: { ...session, manifests: {} } },
      {
        authority: {
          ...expected.authority,
          workflowExecution: {
            ...expected.authority.workflowExecution,
            authIssuer: "http://invalid",
          },
        },
      },
    ]) {
      const f = fixture();
      Object.assign(f.state.observation, patch);
      Object.assign(f.input.expected, patch);
      expect(yield* Effect.isFailure(f.resolve())).toBe(true);
      expect(f.events.includes("read")).toBe(false);
    }
  }),
);
it.effect("rejects substituted grant or credential fields after staging", () =>
  Effect.gen(function* () {
    for (const patch of [
      { version: 5 },
      { grantId: "other" },
      { owner: "other" },
      { issuedAt: 1200 },
      { expiresAt: 17000 },
      { workloadReference: "other" },
      { clientReference: "other" },
      { databaseReference: "other" },
      { assignment: { ...assignment, role: "sheet-workflows-runner" } },
    ]) {
      const f = fixture();
      const result = yield* f.resolve();
      Object.assign(f.state.grant, patch);
      expect(yield* Effect.isFailure(result.assertUsable())).toBe(true);
    }
    for (const patch of [
      { oauthClientId: "other" },
      { authIssuer: "https://other.invalid" },
      { oauthClientSecret: Redacted.make("rotated") },
      { trustedDelegationClientIds: ["other"] },
    ]) {
      const f = fixture();
      const result = yield* f.resolve();
      Object.assign(f.state.grant.credentials, patch);
      expect(yield* Effect.isFailure(result.assertUsable())).toBe(true);
    }
  }),
);
it.effect("rejects workload client collisions and revocation during waits", () =>
  Effect.gen(function* () {
    for (const key of ["botGatewayOAuthClientId", "autoCheckinOAuthClientId"]) {
      const f = fixture();
      Object.assign(f.state.grant.credentials, { [key]: assignment.oauthClientId });
      expect(yield* Effect.isFailure(f.resolve())).toBe(true);
    }
    for (const change of ["expiry", "owner", "plan", "revoked"]) {
      const f = fixture();
      const result = yield* f.resolve();
      if (change === "expiry") f.state.time = 16000;
      if (change === "owner") f.state.observation.session.owner = "other";
      if (change === "plan") f.state.observation.planDigest = "1".repeat(64);
      if (change === "revoked") f.state.observation.eligible = false;
      expect(yield* Effect.isFailure(result.assertUsable())).toBe(true);
    }
  }),
);
it.effect("sanitizes failed or interrupted reads and bounds stalled authority", () =>
  Effect.gen(function* () {
    const f = fixture();
    for (const key of ["inspect", "read", "readCurrent"]) {
      const error = yield* Effect.flip(
        f.resolve({
          ...f.deps,
          [key]: () => Effect.fail(new Error("private-value private-owner private-grant")),
        }),
      );
      expect(Cause.pretty(Cause.fail(error))).not.toContain("private-");
      const exit = yield* Effect.exit(f.resolve({ ...f.deps, [key]: () => Effect.interrupt }));
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      const fiber = yield* Effect.forkChild(f.resolve({ ...f.deps, [key]: () => Effect.never }));
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
    }
  }),
);

it.effect("samples exact deadlines after material, current grant and journal waits", () =>
  Effect.gen(function* () {
    for (const boundary of ["read", "current", "last"]) {
      const f = fixture();
      let checks = 0;
      const result = yield* Effect.flip(
        f.resolve({
          ...f.deps,
          inspect: () =>
            Effect.sync(() => {
              if (++checks === 3 && boundary === "last") f.state.time = 16000;
              return f.state.observation;
            }),
          read: () =>
            Effect.sync(() => {
              if (boundary === "read") f.state.time = 16000;
              return f.state.grant;
            }),
          readCurrent: () =>
            Effect.sync(() => {
              if (boundary === "current") f.state.time = 16000;
              return f.state.grant;
            }),
        }),
      );
      expect(result._tag).toBe("OwnedApiCredentialUnproved");
    }
    const f = fixture();
    const resolved = yield* f.resolve();
    f.state.time = 15999;
    yield* resolved.assertUsable();
    f.state.time = 16000;
    expect(yield* Effect.isFailure(resolved.assertUsable())).toBe(true);
  }),
);
it.effect("refuses a missing or replaced active grant during resolution", () =>
  Effect.gen(function* () {
    for (const replacement of [
      undefined,
      { ...makeGrant(), version: 5 },
      {
        ...makeGrant(),
        credentials: { ...makeGrant().credentials, oauthClientSecret: Redacted.make("different") },
      },
    ]) {
      const f = fixture();
      expect(
        yield* Effect.isFailure(
          f.resolve({ ...f.deps, readCurrent: () => Effect.succeed(replacement) }),
        ),
      ).toBe(true);
    }
  }),
);

it.effect("preserves class reader receivers during resolution and pre-use checks", () =>
  Effect.gen(function* () {
    const f = fixture();
    class Reader {
      #fixture = f;
      now() {
        return this.#fixture.state.time;
      }
      inspect() {
        return Effect.succeed(this.#fixture.state.observation);
      }
      read() {
        return Effect.succeed(this.#fixture.state.grant);
      }
      readCurrent() {
        return Effect.succeed(this.#fixture.state.grant);
      }
    }
    const reader = new Reader();
    const operation = f.resolve(reader);
    Object.assign(reader, {
      now: () => 0,
      inspect: () => Effect.die("substituted"),
      read: () => Effect.die("substituted"),
      readCurrent: () => Effect.die("substituted"),
    });
    const resolved = yield* operation;
    yield* resolved.assertUsable();
    f.state.grant.version++;
    expect(yield* Effect.isFailure(resolved.assertUsable())).toBe(true);
  }),
);

for (const key of ["inspect", "read", "readCurrent"]) {
  it.effect("sanitizes a synchronous throw from " + key, () =>
    Effect.gen(function* () {
      const f = fixture();
      const failure = yield* Effect.flip(
        f.resolve({
          ...f.deps,
          [key]: () => {
            throw new Error("synthetic-private-marker");
          },
        }),
      );
      expect(failure._tag).toBe("OwnedApiCredentialUnproved");
      expect(Cause.pretty(Cause.fail(failure))).not.toContain("synthetic-private-marker");
    }),
  );
}

const throwingReader = (): never => {
  throw new Error("synthetic-private-marker");
};
it.effect("refuses absent, noncallable and throwing accessors before any reads", () =>
  Effect.gen(function* () {
    for (const key of ["now", "inspect", "read", "readCurrent"]) {
      for (const descriptor of [{ value: undefined }, { value: 42 }, { get: throwingReader }]) {
        const f = fixture();
        Object.defineProperty(f.deps, key, descriptor);
        const error = yield* Effect.flip(f.resolve());
        expect(error._tag).toBe("OwnedApiCredentialUnproved");
        expect(Cause.pretty(Cause.fail(error))).not.toContain("synthetic-private-marker");
        expect(f.events).toEqual([]);
      }
    }
  }),
);
it.effect("sanitizes synchronous failures during assertUsable without retrying", () =>
  Effect.gen(function* () {
    for (const key of ["now", "inspect", "readCurrent"]) {
      const f = fixture();
      let armed = false,
        calls = 0;
      const check = () => {
        if (armed) {
          calls++;
          throwingReader();
        }
      };
      const resolved = yield* f.resolve({
        ...f.deps,
        now: () => {
          if (key === "now") check();
          return f.state.time;
        },
        inspect: () => {
          if (key === "inspect") check();
          f.events.push("inspect");
          return Effect.succeed(f.state.observation);
        },
        readCurrent: () => {
          if (key === "readCurrent") check();
          f.events.push("current");
          return Effect.succeed(f.state.grant);
        },
      });
      armed = true;
      const before = f.events.length;
      const error = yield* Effect.flip(resolved.assertUsable());
      expect(error._tag).toBe("OwnedApiCredentialUnproved");
      expect(Cause.pretty(Cause.fail(error))).not.toContain("synthetic-private-marker");
      expect(calls).toBe(1);
      expect(f.events.slice(before)).toEqual(key === "inspect" ? [] : ["inspect"]);
    }
  }),
);
it.effect("keeps original callbacks during a wait and honors live grant rotation", () =>
  Effect.gen(function* () {
    const f = fixture();
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const deps = {
      ...f.deps,
      inspect: () =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(f.state.observation),
        ),
    };
    const fiber = yield* Effect.forkChild(f.resolve(deps));
    yield* Deferred.await(entered);
    Object.assign(deps, {
      now: throwingReader,
      inspect: throwingReader,
      read: throwingReader,
      readCurrent: throwingReader,
    });
    yield* Deferred.succeed(resume, undefined);
    const resolved = yield* Fiber.join(fiber);
    yield* resolved.assertUsable();
    f.state.grant.version++;
    expect(yield* Effect.isFailure(resolved.assertUsable())).toBe(true);
    expect(f.events).toEqual(["read", "current", "current", "current", "current", "current"]);
  }),
);
it.effect("preserves interrupted and defective effects returned by the current reader", () =>
  Effect.gen(function* () {
    for (const outcome of [Effect.interrupt, Effect.die("test-defect")]) {
      const f = fixture();
      let armed = false;
      const resolved = yield* f.resolve({
        ...f.deps,
        readCurrent: () => (armed ? outcome : Effect.succeed(f.state.grant)),
      });
      armed = true;
      const exit = yield* Effect.exit(resolved.assertUsable());
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(outcome === Effect.interrupt);
        expect(Cause.hasDies(exit.cause)).toBe(outcome !== Effect.interrupt);
      }
    }
  }),
);

for (const phase of ["resolution", "pre-use"])
  it.effect("checks rotation during final inspection at " + phase, () =>
    Effect.gen(function* () {
      for (const rotate of [false, true]) {
        const f = fixture();
        const entered = yield* Deferred.make<void>();
        const resume = yield* Deferred.make<void>();
        let checks = 0;
        const operation = f.resolve({
          ...f.deps,
          inspect: () =>
            Effect.gen(function* () {
              f.events.push("inspect");
              if (++checks === (phase === "resolution" ? 3 : 5)) {
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(resume);
              }
              return f.state.observation;
            }),
        });
        const check =
          phase === "resolution"
            ? operation.pipe(Effect.asVoid)
            : (yield* operation).assertUsable();
        const fiber = yield* Effect.forkChild(check);
        yield* Deferred.await(entered);
        expect(f.events.slice(-3)).toEqual(["inspect", "current", "inspect"]);
        if (rotate) f.state.grant.version++;
        yield* Deferred.succeed(resume, undefined);
        const exit = yield* Fiber.await(fiber);
        expect(exit._tag).toBe(rotate ? "Failure" : "Success");
        if (exit._tag === "Failure") {
          expect(exit.cause.reasons).toMatchObject([
            { _tag: "Fail", error: { _tag: "OwnedApiCredentialUnproved" } },
          ]);
          expect(Cause.pretty(exit.cause)).not.toContain("private-");
        }
      }
    }),
  );

it.effect("checks journal drift across the first current read and expiry across the last", () =>
  Effect.gen(function* () {
    for (const phase of ["journal", "expiry", "interrupt", "timeout"]) {
      const f = fixture();
      let reads = 0;
      const operation = f.resolve({
        ...f.deps,
        readCurrent: () =>
          Effect.gen(function* () {
            reads++;
            if (phase === "journal") f.state.observation.eligible = false;
            if (reads === 2) {
              if (phase === "interrupt") return yield* Effect.interrupt;
              if (phase === "timeout") return yield* Effect.never;
              f.state.time = 16000;
            }
            return f.state.grant;
          }),
      });
      const fiber = yield* Effect.forkChild(operation);
      if (phase === "timeout") yield* TestClock.adjust("5 seconds");
      const exit = yield* Fiber.await(fiber);
      expect(reads).toBe(phase === "journal" ? 1 : 2);
      if (exit._tag === "Success") return yield* Effect.die("unexpected authorization");
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(phase === "interrupt");
      expect(Cause.pretty(exit.cause)).not.toContain("private-");
    }
  }),
);
