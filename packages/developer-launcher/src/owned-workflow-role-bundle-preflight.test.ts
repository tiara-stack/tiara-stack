import type { Connection } from "effect/unstable/sql/SqlConnection";
import { provisionBundleSource } from "./owned-workflow-role-bundle";
import { prepareAbsentProvisioningCredentials as provision } from "./owned-workflow-postgres-recovery";
import { makePreviewSessionController } from "./preview-sessions";
import { NodeServices } from "@effect/platform-node";
import { createHash } from "node:crypto";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Schema, Redacted } from "effect";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlClient, SqlError, Statement } from "effect/unstable/sql";
import { Reactivity } from "effect/unstable/reactivity";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import {
  workflowExecutionEvidenceBinding,
  workflowExecutionGroupIdentity,
} from "./owned-workflow-execution";
import {
  RepositoryOwnedWorkflowProviderPlanSchema,
  type RepositoryOwnedWorkflowProviderPlan,
} from "./owned-workflow-provider-plan";
import {
  makePreviewAllocationController,
  previewCapacityDimensionsByGroup,
} from "./preview-allocations";
import {
  ownedWorkflowPostgresCredentialPreparationId,
  OwnedWorkflowPostgresCredentialGrantBindingSchema,
} from "./owned-workflow-postgres-credential-binding";
import {
  bundlePath,
  readOwnedWorkflowPostgresInfisicalRoleBundlePreparation as prepare,
} from "./owned-workflow-role-bundle-preflight";
const authorityId = "workflow-postgres-authority-test";
const serverEndpoint =
  "postgres://workflow.tiara-stack-dev.svc.cluster.local:5432/workflow_control";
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
const config = { authorityId, serverEndpoint, controlDatabase: "workflow_control" };
const db = SqliteClient.layer({ filename: ":memory:" });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const trusted = {
  issuerId: "infisical-universal-auth-v1:" + "1".repeat(64),
  store: {
    apiOrigin: "https://infisical.theerapakg.moe",
    projectId: "55408658-aa53-475f-9ac6-e1bfa9e207fe",
    environmentSlug: "dev",
    secretPathPrefix: "/tiara-stack/owned-workflow-postgres",
    machineIdentityId: "fixture",
  },
};
const demands = [...previewCapacityDimensionsByGroup["workflow-execution"]]
  .sort()
  .map((dimension) => ({ dimension, amount: 1, provider: "test", identity: "fixture" }));
const profile = {
  profile: "owned-workflow-ordinary-v1",
  selectedRoles: ["sheet-workflows-api", "sheet-workflows-runner"],
  ownedGroups: ["workflow-execution"],
  resources: ["workflow-execution"],
  demands,
};
const capacityReservationRowsDigest = digest(
  JSON.stringify(demands.map((row) => ({ ...row, releasedAt: null }))),
);
const reservationScopeDigest = digest(
  JSON.stringify({
    schemaVersion: 1,
    sessionId: attempt.sessionId,
    profile: profile.profile,
    selectedRoles: profile.selectedRoles,
    ownedGroups: profile.ownedGroups,
    demands,
    resources: profile.resources,
    capacityReservationRowsDigest,
  }),
);
const stored = Schema.decodeUnknownSync(RepositoryOwnedWorkflowProviderPlanSchema)(plan);
const serialized = JSON.stringify(resourceBindings);
const planDigest = digest(JSON.stringify(stored));
const binding = Schema.decodeUnknownSync(OwnedWorkflowPostgresCredentialGrantBindingSchema)({
  ...expectedIdentity,
  ...attempt,
  authorityId,
  resource: "workflow-execution",
  providerResourceId,
  issuerId: trusted.issuerId,
  credentialSetId: "fixture-set",
  issuedAt: 10000,
  expiresAt: 20000,
});
const pin = { binding, planDigest, resourceBindingsDigest: digest(serialized) };
const preparation = {
  ...pin,
  schemaVersion: 1,
  preparedAt: 11000,
  preparationId: ownedWorkflowPostgresCredentialPreparationId(pin),
};
const journal = {
  attempt,
  state: "starting",
  validUntil: 30000,
  resourceBindings: serialized,
  plan: stored,
  revision: 1,
  digest: planDigest,
  recordedAt: 9000,
  preparation: null,
  oidBinding: null,
  capacityReservationRowsDigest,
  reservationScopeDigest,
};
const fixture = Effect.gen(function* () {
  const controller = yield* makePreviewAllocationController(
    {
      planProfile: () => Effect.die("no adapter fallback"),
      validateProfileAllocation: () => Effect.void,
      allocationOwnership: () => ({ id: providerResourceId }),
      allocate: () => Effect.succeed(providerResourceId),
      proveCleanup: () => Effect.die("no cleanup"),
      deleteOwned: () => Effect.die("no deletion"),
    },
    () => 12000,
  );
  const measurements = demands.map((d) => ({
    ...d,
    total: 5,
    inUse: 0,
    observedAt: 11000,
    grantsVerified: true,
  }));
  const install = (value: typeof profile) =>
    controller.importBaseline({ measurements, profiles: [value] });
  yield* install(profile);
  const reserve = (sessionId: string = attempt.sessionId) =>
    controller.reserveAndAllocate({
      sessionId,
      demands,
      resources: profile.resources,
    });
  const input = {
    configuration: config,
    attempt,
    expectedAuthority: trusted,
    expectedDemands: demands,
    now: () => 12000,
    inspectJournal: () => Effect.succeed(structuredClone(journal)),
    inspectAuthority: () => Effect.succeed(structuredClone(trusted)),
  };
  return { reserve, install, input };
});
it.effect("requires a real reservation and reconstructs the same secret-free bundle", () =>
  Effect.gen(function* () {
    const { input, reserve } = yield* fixture;
    expect(yield* Effect.isFailure(prepare(input))).toBe(true);
    yield* reserve();
    const first = yield* prepare(input);
    expect(first.preparationId).toBe(
      "94bd78d893bc07df44f651d06d5a93a3b849d7f34bdd2a5c96167f9888aeac7c",
    );
    expect(first).toEqual({
      schemaVersion: 2,
      preparationId: first.preparationId,
      bundleSourceSetId: first.preparationId,
      issuerId: trusted.issuerId,
      planRevision: 1,
      planDigest,
      resourceBindingsDigest: pin.resourceBindingsDigest,
      capacityReservationRowsDigest,
      reservationScopeDigest,
      planRecordedAt: 9000,
      maximumCredentialLifetimeMs: 86400000,
      secretName: "ROLE_CREDENTIAL_SET",
      store: {
        apiOrigin: trusted.store.apiOrigin,
        projectId: trusted.store.projectId,
        environmentSlug: "dev",
        secretPathPrefix: trusted.store.secretPathPrefix,
      },
      identity: {
        ...expectedIdentity,
        ...attempt,
        authorityId,
        providerResourceId,
        resource: "workflow-execution",
        schemaVersion: 1,
      },
      secretPath:
        "/tiara-stack/owned-workflow-postgres/workflow-postgres-authority-test/execution-resource-test/attempt-workflow-postgres-test",
      databaseOid: null,
      writePolicy: "create-only",
      retryPolicy: "identical-bundle-only",
    });
    expect(JSON.stringify(first)).not.toMatch(
      /machineIdentityId|credentialFile|connectionUrl|passwordVerifier|ownerToken/,
    );
    const pinned = { ...input, inspectJournal: () => Effect.succeed({ ...journal, preparation }) };
    expect(yield* prepare(pinned)).toEqual({ ...first, pinnedCredentialSetId: "fixture-set" });
    expect(yield* prepare(input)).toEqual(first);
    const sql = yield* SqlClient.SqlClient;
    expect(yield* Effect.isFailure(sql.withTransaction(prepare(input)))).toBe(true);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("denies profile substitution and independently pinned demand drift", () =>
  Effect.gen(function* () {
    const { input, reserve, install } = yield* fixture;
    yield* reserve();
    for (const patch of [{ amount: 2 }, { provider: "other" }, { identity: "other" }]) {
      const changed = demands.map((d) => ({ ...d, ...patch }));
      expect(yield* Effect.isFailure(prepare({ ...input, expectedDemands: changed }))).toBe(true);
      yield* install({ ...profile, demands: changed });
      expect(yield* Effect.isFailure(prepare({ ...input, expectedDemands: changed }))).toBe(true);
      yield* install(profile);
    }
    yield* install({ ...profile, selectedRoles: ["sheet-workflows-api"] });
    expect(yield* Effect.isFailure(prepare(input))).toBe(true);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("refuses drift on the independent final read and expiry at equality", () =>
  Effect.gen(function* () {
    const { input, reserve } = yield* fixture;
    yield* reserve();
    for (const patch of [
      { state: "ready" },
      { validUntil: 12000 },
      { attempt: { ...attempt, generation: 5 } },
      { plan: { ...plan, sourceSnapshotDigest: "b".repeat(64) } },
      { digest: "other" },
      { revision: 2 },
      { recordedAt: 9001 },
      { resourceBindings: " " + serialized },
      { resourceBindings: JSON.stringify([...resourceBindings, ...resourceBindings]) },
      { capacityReservationRowsDigest: "other" },
      { reservationScopeDigest: "other" },
      { oidBinding: "1" },
      { preparation },
      { preparation: { ...preparation, preparationId: "0".repeat(64) } },
    ]) {
      let reads = 0;
      const err = yield* Effect.flip(
        prepare({
          ...input,
          inspectJournal: () =>
            Effect.sync(() => (++reads === 1 ? journal : { ...journal, ...patch })),
        }),
      );
      expect(err.reason).toBe("role-bundle-preflight-unproved");
      expect(reads).toBe(2);
    }
    let now = 12000;
    const expiring = {
      ...input,
      inspectJournal: () => Effect.succeed({ ...journal, preparation }),
      now: () => {
        const result = now;
        now = 20000;
        return result;
      },
    };
    expect(yield* Effect.isFailure(prepare(expiring))).toBe(true);
    let calls = 0;
    expect(
      yield* Effect.isFailure(
        prepare({
          ...input,
          inspectAuthority: () =>
            Effect.sync(() =>
              ++calls === 1
                ? trusted
                : { ...trusted, issuerId: "infisical-universal-auth-v1:" + "2".repeat(64) },
            ),
        }),
      ),
    ).toBe(true);
    const err = yield* Effect.flip(
      prepare({ ...input, inspectJournal: () => Effect.fail(new Error("synthetic-failure")) }),
    );
    expect(JSON.stringify(err)).not.toContain("synthetic-failure");
    const exit = yield* Effect.exit(prepare({ ...input, inspectJournal: () => Effect.interrupt }));
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

const interceptRows = (
  sql: SqlClient.SqlClient,
  query: string,
  patch: () => Record<string, unknown>,
) =>
  new Proxy(sql, {
    apply(target, receiver, args) {
      const stmt = Reflect.apply(target, receiver, args);
      return stmt.compile()[0].includes(query)
        ? stmt.pipe(
            Effect.map((rows: readonly Record<string, unknown>[]) => {
              const changes = patch();
              return rows.map((row) => ({ ...row, ...changes }));
            }),
          )
        : stmt;
    },
  });

it.effect("rejects allocation owner rotation between individually valid observations", () =>
  Effect.gen(function* () {
    const { input, reserve } = yield* fixture;
    yield* reserve();
    const sql = yield* SqlClient.SqlClient;
    const owner = "synthetic-replacement";
    const replacement = { owner_token: owner, owner_digest: digest(owner) };
    const observe = (replaceFrom: number) =>
      Effect.gen(function* () {
        let reads = 0;
        const altered = interceptRows(sql, "FROM preview_allocation_ledger", () =>
          ++reads >= replaceFrom ? replacement : {},
        );
        const result = yield* Effect.result(
          prepare(input).pipe(Effect.provideService(SqlClient.SqlClient, altered)),
        );
        expect(reads).toBe(2);
        return result;
      });
    const stable = yield* observe(1);
    expect(stable._tag).toBe("Success");
    const rotated = yield* observe(2);
    expect(rotated._tag).toBe("Failure");
    if (rotated._tag === "Failure")
      expect(rotated.failure.reason).toBe("role-bundle-preflight-unproved");
    const original = yield* prepare(input);
    if (stable._tag === "Success") expect(original).toEqual(stable.success);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("rejects inconsistent SQLite readbacks without changing ledger rows", () =>
  Effect.gen(function* () {
    const { input, reserve } = yield* fixture;
    yield* reserve();
    const sql = yield* SqlClient.SqlClient;
    for (const [query, patch] of [
      ["FROM preview_capacity_reservations", { releasedAt: 1 }],
      ["FROM preview_capacity_reservations", { amount: 0 }],
      ["FROM preview_capacity_reservations", { provider: "foreign" }],
      ["FROM preview_allocation_ledger", { state: "allocating" }],
      ["FROM preview_allocation_ledger", { failure: "unknown" }],
      ["FROM preview_allocation_ledger", { provider_resource_id: "wrong" }],
      ["FROM preview_allocation_ledger", { owner_digest: "wrong" }],
      ["FROM preview_allocation_ledger", { dispatch: "cancelled" }],
      ["FROM preview_profile_demand_plans", { owned_groups: '["other"]' }],
      ["FROM preview_profile_demand_plans", { resources: '["other"]' }],
    ] as const) {
      const altered = interceptRows(sql, query, () => patch);
      expect(
        yield* Effect.isFailure(
          prepare(input).pipe(Effect.provideService(SqlClient.SqlClient, altered)),
        ),
        query,
      ).toBe(true);
    }
    yield* prepare(input);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);
it.effect("keeps opaque resource IDs in one stable path segment", () =>
  Effect.gen(function* () {
    const prefix = trusted.store.secretPathPrefix;
    const input = {
      authorityId,
      attemptId: attempt.attemptId,
      providerResourceId: "owned-workflow:../id",
    };
    const path = yield* bundlePath(input, prefix);
    expect(path).toBe(
      [prefix, authorityId, "resource-" + digest(input.providerResourceId), attempt.attemptId].join(
        "/",
      ),
    );
    expect(yield* bundlePath({ ...input }, prefix)).toBe(path);
    for (const patch of [
      { authorityId: ".." },
      { attemptId: "a/b" },
      { providerResourceId: "" },
      { providerResourceId: "a".repeat(1025) },
    ])
      expect(yield* Effect.isFailure(bundlePath({ ...input, ...patch }, prefix))).toBe(true);
  }),
);

it.effect("rejects missing, extra or duplicate capacity and cleanup evidence", () =>
  Effect.gen(function* () {
    const { input, reserve } = yield* fixture;
    yield* reserve();
    const sql = yield* SqlClient.SqlClient;
    for (const fault of ["missing", "duplicate", "extra", "cleanup", "absent-profile"]) {
      const altered = new Proxy(sql, {
        apply(target, receiver, args) {
          const stmt = Reflect.apply(target, receiver, args);
          const query = stmt.compile()[0];
          if (fault === "cleanup" && query.includes("FROM preview_cleanup_state"))
            return Effect.succeed([{}]);
          if (fault === "absent-profile" && query.includes("FROM preview_profile_demand_plans"))
            return Effect.succeed([]);
          if (!query.includes("FROM preview_capacity_reservations")) return stmt;
          return stmt.pipe(
            Effect.map((rows: readonly Record<string, unknown>[]) => {
              if (fault === "missing") return rows.slice(1);
              if (fault === "duplicate") return [...rows.slice(1), rows[1]];
              if (fault === "extra") return [...rows, { ...rows[0], dimension: "extra" }];
              return rows;
            }),
          );
        },
      });
      expect(
        yield* Effect.isFailure(
          prepare(input).pipe(Effect.provideService(SqlClient.SqlClient, altered)),
        ),
        fault,
      ).toBe(true);
    }
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("does not let journal evidence override a stopped or expired local session", () =>
  Effect.gen(function* () {
    const sessions = yield* makePreviewSessionController(() => 12000);
    const { session, ownerIdentity } = yield* sessions.create({
      owner: "fixture",
      checkout: attempt.checkout,
      manifests: {},
      requestedRevision: sourceRevision,
    });
    const { input, reserve } = yield* fixture;
    yield* reserve(session.id);
    const bound = { ...attempt, sessionId: session.id, generation: session.generation };
    const prefix = [
      authorityId,
      expectedIdentity.serverIdentity,
      session.id,
      session.generation,
      attempt.attemptId,
    ];
    const name = "p" + digest(JSON.stringify([...prefix, providerResourceId])).slice(0, 32) + "_db";
    const evidence = workflowExecutionEvidenceBinding(
      workflowExecutionGroupIdentity({
        ...group,
        sessionId: session.id,
        generation: session.generation,
        database: name,
      }),
      sourceRevision,
    );
    const ids = evidence.ownershipRecordIds;
    const current = {
      ...plan,
      attempt: bound,
      workflowStateBinding: evidence,
      executionDatabaseIdentity:
        "sha256:" +
        digest(
          JSON.stringify([
            ...prefix,
            sourceRevision,
            attempt.checkout,
            providerResourceId,
            evidence.groupDigest,
            evidence.artifactsDigest,
            ids.database,
            ids.applicationStore,
            ids.commandStore,
            ids.runStore,
            ids.clusterStore,
          ]),
        ),
      workflowRuntime: {
        ...plan.workflowRuntime,
        sessionId: session.id,
        generation: session.generation,
        workflowGroupTarget: "workflow-execution:" + evidence.groupDigest,
        databaseCredentialSecretName: "wfpg-" + digest(name).slice(0, 24),
        runtimeBindings: {
          ...runtimeBindings,
          sessionId: session.id,
          owner: session.id,
          generation: session.generation,
          workflowClusterStorePrefix: ids.clusterStore,
        },
      },
    };
    const record = {
      ...journal,
      attempt: bound,
      validUntil: session.leaseDeadline + 1000,
      plan: current,
      digest: digest(JSON.stringify(current)),
      reservationScopeDigest: digest(
        JSON.stringify({
          schemaVersion: 1,
          sessionId: session.id,
          profile: profile.profile,
          selectedRoles: profile.selectedRoles,
          ownedGroups: profile.ownedGroups,
          demands,
          resources: profile.resources,
          capacityReservationRowsDigest,
        }),
      ),
    };
    const request = { ...input, attempt: bound, inspectJournal: () => Effect.succeed(record) };
    yield* prepare(request);
    expect(yield* Effect.isFailure(prepare({ ...request, now: () => session.leaseDeadline }))).toBe(
      true,
    );
    yield* sessions.stop(session.id, ownerIdentity);
    expect(yield* Effect.isFailure(prepare(request))).toBe(true);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

const syntheticRole = (role: string) => ({
  connectionUrl: serverEndpoint
    .replace("://", "://" + role + ":fixture-only@")
    .replace("/workflow_control", "/" + database + "?sslmode=verify-full"),
  passwordVerifier:
    "SCRAM-SHA-256$4096:" + Buffer.from(role).toString("base64") + "$c3RvcmVk:c2VydmVy",
});
const roles = {
  api: syntheticRole(expectedIdentity.apiRole),
  runner: syntheticRole(expectedIdentity.runnerRole),
  migration: syntheticRole(expectedIdentity.migrationRole),
};
const sourceSet = "94bd78d893bc07df44f651d06d5a93a3b849d7f34bdd2a5c96167f9888aeac7c";
const payload = {
  schemaVersion: 1,
  binding: { ...binding, credentialSetId: sourceSet },
  credentials: roles,
};
const secret = {
  secretKey: "ROLE_CREDENTIAL_SET",
  type: "shared",
  workspace: trusted.store.projectId,
  environment: "dev",
  id: "synthetic-id",
  version: 7,
  secretPath:
    "/tiara-stack/owned-workflow-postgres/workflow-postgres-authority-test/execution-resource-test/attempt-workflow-postgres-test",
  secretValue: JSON.stringify(payload),
};
const reply = (patch: Record<string, unknown> = {}) =>
  Effect.succeed(Redacted.make(JSON.stringify({ secret: { ...secret, ...patch } })));
type Recording = Parameters<typeof provision>[2];
type Candidate = Parameters<Recording["recordIfCurrent"]>[0]["candidate"];
const bundleFixture = Effect.gen(function* () {
  const { input, reserve } = yield* fixture;
  yield* reserve();
  const sql = yield* SqlClient.SqlClient;
  const state = { now: 12000, writes: 0, pin: null as Candidate | null };
  const now = () => state.now;
  const inspect = prepare({
    ...input,
    now,
    inspectJournal: () => Effect.sync(() => ({ ...journal, preparation: state.pin })),
  }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
  const source = (read: Effect.Effect<Redacted.Redacted<string>, Error>) =>
    provisionBundleSource(trusted.issuerId, inspect, read, now);
  const run = (read: Effect.Effect<Redacted.Redacted<string>, Error>) =>
    provision(config, plan, {
      now,
      source: source(read),
      inspect: () =>
        Effect.sync(() => ({
          attempt,
          state: "starting",
          resourceBindings: serialized,
          plan: stored,
          revision: 1,
          digest: planDigest,
          recordedAt: 9000,
          preparation: state.pin,
          oidBinding: null,
        })),
      recordIfCurrent: ({ candidate }) =>
        Effect.sync(() => {
          state.writes++;
          state.pin ??= structuredClone(candidate);
          return structuredClone(state.pin);
        }),
    });
  return { state, source, run, inspect };
});
it.effect("records the version pin and accepts only exact unbound retries", () =>
  Effect.gen(function* () {
    const { state, run, source, inspect } = yield* bundleFixture;
    const first = yield* run(reply());
    expect(first.requiresOidBinding).toBe(true);
    for (const role of ["api", "runner", "migration"] as const) {
      for (const field of ["connectionUrl", "passwordVerifier"] as const)
        expect(Redacted.value(first.credentials[role][field]) === roles[role][field]).toBe(true);
    }
    expect(JSON.stringify(first)).not.toContain("fixture-only");
    const expected =
      "infisical-v1:" +
      digest(
        JSON.stringify([
          trusted.issuerId,
          trusted.store.projectId,
          "dev",
          secret.secretPath,
          "synthetic-id",
          7,
          sourceSet,
        ]),
      );
    const { identity } = yield* inspect;
    const retry = { stage: "provision", identity } as const;
    expect(yield* Effect.isFailure(source(reply()).credentialsFor(retry))).toBe(true);
    expect(
      yield* Effect.isFailure(
        source(reply()).credentialsFor({ ...retry, credentialSetId: "other" }),
      ),
    ).toBe(true);
    expect(state.pin?.binding.credentialSetId).toBe(expected);
    expect(yield* Effect.isFailure(run(reply({ version: 8 })))).toBe(true);
    expect(yield* Effect.isFailure(run(reply({ id: "different" })))).toBe(true);
    expect(state.writes).toBe(1);
    yield* run(reply());
    expect(state.writes).toBe(2);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("denies malformed or misbound responses before recording", () =>
  Effect.gen(function* () {
    const { state, run } = yield* bundleFixture;
    for (const patch of [
      { workspace: "other" },
      { environment: "other" },
      { secretKey: "other" },
      { type: "personal" },
      { type: undefined },
      { secretPath: "/wrong" },
      { id: " " },
      { version: 0 },
      { version: 1.5 },
      { secretValue: "{" },
      { secretValue: secret.secretValue.replace("{", '{"schemaVersion":1,') },
      { secretValue: JSON.stringify({ ...payload, credentials: { ...roles, runner: roles.api } }) },
    ]) {
      expect(yield* Effect.isFailure(run(reply(patch))), Object.keys(patch)[0]).toBe(true);
    }
    for (const patch of [
      { issuerId: "other" },
      { credentialSetId: "other" },
      { authorityId: "other" },
      { attemptId: "other" },
      { sessionId: "other" },
      { generation: 5 },
      { serverIdentity: "sha256:" + "1".repeat(64) },
      { providerResourceId: "other" },
      { resource: "other" },
      { apiRole: "other" },
      { database: "other" },
      { ownerMarker: "other" },
      { databaseOid: "1" },
      { issuedAt: 13001 },
      { issuedAt: 0 },
      { expiresAt: 12000 },
      { expiresAt: 86410001 },
      { expiresAt: 10000 },
    ]) {
      const secretValue = JSON.stringify({ ...payload, binding: { ...payload.binding, ...patch } });
      expect(yield* Effect.isFailure(run(reply({ secretValue }))), Object.keys(patch)[0]).toBe(
        true,
      );
    }
    expect(state.writes).toBe(0);
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("rechecks eligibility after a delayed response and preserves interruption", () =>
  Effect.gen(function* () {
    const { source, state, inspect } = yield* bundleFixture;
    const { identity } = yield* inspect;
    const request = { stage: "provision", identity } as const;
    for (const patch of [
      { stage: "runtime" },
      { databaseOid: "1" },
      { credentialSetId: "not-pinned" },
      { identity: { ...identity, attemptId: "other" } },
    ]) {
      expect(
        yield* Effect.isFailure(source(reply()).credentialsFor(Object.assign({}, request, patch))),
      ).toBe(true);
    }
    const failure = yield* Effect.flip(
      source(Effect.fail(new Error("fixture-only"))).credentialsFor(request),
    );
    expect(JSON.stringify(failure)).not.toContain("fixture-only");
    const exit = yield* Effect.exit(source(Effect.interrupt).credentialsFor(request));
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    const duplicate = JSON.stringify({ secret }).replace("{", '{"secret":null,');
    const malformed = yield* Effect.flip(
      source(Effect.succeed(Redacted.make(duplicate))).credentialsFor(request),
    );
    expect(JSON.stringify(malformed)).not.toContain("fixture-only");
    const extended = JSON.stringify({
      ...payload,
      binding: { ...payload.binding, expiresAt: 40000 },
    });
    const late = reply({ secretValue: extended }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          state.now = 30000;
        }),
      ),
    );
    expect(yield* Effect.isFailure(source(late).credentialsFor(request))).toBe(true);
    for (const time of [20000, 30000, NaN]) {
      state.now = 12000;
      const delayed = reply().pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            state.now = time;
          }),
        ),
      );
      expect(yield* Effect.isFailure(source(delayed).credentialsFor(request))).toBe(true);
    }
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

// Keep the real connection and transaction wrapper. Lose only the selected
// finalizer acknowledgement after SQLite has completed the statement.
const finalizationFixture = (at: number, action: string, independent?: Error) =>
  Effect.gen(function* () {
    const { input, reserve } = yield* fixture;
    yield* reserve();
    const dbClient = yield* SqlClient.SqlClient;
    const events: string[] = [];
    let observation = 0;
    const failure = new SqlError.SqlError({
      reason: new SqlError.UnknownError({ cause: new Error("private-preflight-driver") }),
    });
    const sql = yield* SqlClient.make({
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
      acquirer: Effect.die("outside transaction"),
      transactionAcquirer: dbClient.reserve.pipe(
        Effect.map(
          (conn: Connection): Connection => ({
            ...conn,
            executeUnprepared: (query, params, transform) =>
              conn.executeUnprepared(query, params, transform).pipe(
                Effect.tap(() =>
                  Effect.suspend(() => {
                    events.push(query);
                    if (query === "BEGIN") observation++;
                    if (observation !== at || query !== action) return Effect.void;
                    if (independent)
                      return Effect.failCause(
                        Cause.combine(Cause.die(failure), Cause.die(independent)),
                      );
                    return Effect.fail(failure);
                  }),
                ),
              ),
          }),
        ),
        Effect.tap(() =>
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              events.push("returned");
            }),
          ),
        ),
      ),
    }).pipe(Effect.provide(Reactivity.layer));
    const observed = interceptRows(sql, "FROM preview_allocation_ledger", () =>
      observation === at && action === "ROLLBACK" ? { state: "invalid" } : {},
    );
    return {
      events,
      inspect: prepare(input).pipe(Effect.provideService(SqlClient.SqlClient, observed)),
      input,
    };
  });
for (const action of ["COMMIT", "ROLLBACK"])
  for (const at of [1, 2])
    it.effect("sanitizes role preflight " + action + " at observation " + at, () =>
      Effect.gen(function* () {
        const f = yield* finalizationFixture(at, action);
        const exit = yield* Effect.exit(f.inspect);
        expect(f.events).toEqual([
          ...Array(at - 1)
            .fill(["BEGIN", "COMMIT", "returned"])
            .flat(),
          "BEGIN",
          action,
          "returned",
        ]);
        if (exit._tag === "Success") return yield* Effect.die("unproved preparation");
        expect(Cause.pretty(exit.cause)).not.toContain("private-preflight-driver");
        expect(JSON.stringify(exit.cause)).not.toMatch(
          /private-preflight-driver|preview_allocation_ledger/,
        );
        expect(exit.cause.reasons).toMatchObject([
          {
            _tag: "Fail",
            error: { _tag: "RoleBundlePreflightError", reason: "role-bundle-preflight-unproved" },
          },
        ]);
        expect(yield* prepare(f.input)).toBeDefined();
      }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
    );

it.effect("withholds the bundle on a failed post-read commit", () =>
  Effect.gen(function* () {
    const f = yield* finalizationFixture(4, "COMMIT");
    const { identity } = yield* prepare(f.input);
    let reads = 0;
    const source = provisionBundleSource(
      trusted.issuerId,
      f.inspect,
      reply().pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            reads++;
          }),
        ),
      ),
      () => 12000,
    );
    const result = yield* Effect.exit(source.credentialsFor({ stage: "provision", identity }));
    expect(reads).toBe(1);
    expect(f.events).toEqual(Array(4).fill(["BEGIN", "COMMIT", "returned"]).flat());
    if (result._tag === "Success") return yield* Effect.die("credentials returned");
    expect(result.cause.reasons).toMatchObject([
      { _tag: "Fail", error: { _tag: "RoleBundleUnproved" } },
    ]);
    expect(Cause.pretty(result.cause)).not.toContain("private-preflight-driver");
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);

it.effect("preserves independent preflight defects when finalization fails", () =>
  Effect.gen(function* () {
    const independent = new Error("unrelated fixture defect");
    const f = yield* finalizationFixture(1, "COMMIT", independent);
    const exit = yield* Effect.exit(f.inspect);
    if (exit._tag === "Success") return yield* Effect.die("unexpected preparation");
    expect(exit.cause.reasons.some((r) => Cause.isDieReason(r) && r.defect === independent)).toBe(
      true,
    );
    expect(exit.cause.reasons.filter(Cause.isFailReason)).toHaveLength(1);
    expect(JSON.stringify(exit.cause)).not.toContain("private-preflight-driver");
  }).pipe(Effect.provide(db), Effect.provide(NodeServices.layer)),
);
