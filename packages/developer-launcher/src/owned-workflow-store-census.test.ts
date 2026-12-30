import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement, SqlError } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import {
  workflowExecutionEvidenceBinding,
  workflowExecutionGroupIdentity,
} from "./owned-workflow-execution";
import type { RepositoryOwnedWorkflowProviderPlan } from "./owned-workflow-provider-plan";
import { inspectWorkflowStore, workflowStoreSettled } from "./owned-workflow-store-census";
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
const connection = {
  database,
  role: expectedIdentity.apiRole,
  login: expectedIdentity.apiRole,
  schema: "workflow_state",
  database_oid: "42",
  owner: expectedIdentity.migrationRole,
  marker: expectedIdentity.ownerMarker,
  isolation: "repeatable read",
  readonly: "on",
};
const runName = expectedIdentity.runStore + "_workflow_run";
const commandName = expectedIdentity.commandStore + "_workflow_command";
const relation = (name: string) => ({
  name,
  owner: expectedIdentity.migrationRole,
  schema_owner: expectedIdentity.migrationRole,
  marker: expectedIdentity.ownerMarker,
  kind: "r",
  persistence: "p",
  partitioned: false,
  rls: false,
  visible: true,
  readable: true,
  inherited: false,
});
type Rows = readonly Record<string, unknown>[];
const harness = (otherDefect?: Error) => {
  const events: string[] = [];
  const params: Array<readonly unknown[]> = [];
  const rows: Rows[] = [
    [],
    [],
    [connection],
    [relation(commandName), relation(runName)],
    [],
    [],
    [],
  ];
  const state = { fault: -1, hang: -1, now: 30000 };
  const execute: Connection["execute"] = (query, parameters) =>
    Effect.suspend(() => {
      const n = events.length;
      events.push(query);
      params.push(parameters);
      if (state.hang === n) return Effect.never;
      if (state.fault === n) {
        const error = new SqlError.SqlError({
          reason: new SqlError.UnknownError({ cause: new Error("private-catalog-value") }),
        });
        if (otherDefect)
          return Effect.failCause(Cause.combine(Cause.die(error), Cause.die(otherDefect)));
        return Effect.fail(error);
      }
      return Effect.succeed(rows[n] ?? []);
    });
  const conn: Connection = {
    execute,
    executeRaw: (q, p) => execute(q, p, undefined),
    executeUnprepared: execute,
    executeValues: () => Effect.die("unexpected"),
    executeStream: () => Stream.empty,
  };
  const release = (name: string) =>
    Effect.sync(() => {
      events.push(name);
    });
  const client = SqlClient.make({
    acquirer: Effect.die("outside transaction"),
    transactionAcquirer: Effect.acquireRelease(Effect.succeed(conn), () => release("returned")),
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));
  const input: Parameters<typeof inspectWorkflowStore>[0] = {
    configuration: config,
    plan,
    databaseOid: "42",
    now: () => state.now,
    connect: (id) => {
      expect(id).toMatchObject(expectedIdentity);
      return Effect.acquireRelease(client, () => release("closed"));
    },
  };
  return { input, events, rows, params, state };
};
const run = (status: string, count = 1, delayed = 0) => ({ status, count, delayed, invalid: 0 });
const command = (status: string, count = 1, delayed = 0, leases = 0) => ({
  ...run(status, count, delayed),
  leases,
});
it.effect("reads one scoped repeatable read snapshot with one scheduling cutoff", () =>
  Effect.gen(function* () {
    const f = harness();
    f.rows[4] = [
      run("pending", 3, 2),
      run("running", 2),
      run("succeeded"),
      run("failed"),
      run("cancelled"),
    ];
    f.rows[5] = [
      command("pending", 2, 1),
      command("delivering", 4, 0, 3),
      command("failed"),
      command("cancelled"),
      command("delivered"),
    ];
    const result = yield* inspectWorkflowStore(f.input);
    expect(result).toEqual({
      databaseOid: "42",
      executionDatabaseIdentity: expectedIdentity.executionDatabaseIdentity,
      groupDigest: expectedIdentity.groupDigest,
      runStore: expectedIdentity.runStore,
      commandStore: expectedIdentity.commandStore,
      observedAt: 30000,
      runStatuses: { pending: 3, running: 2, succeeded: 1, failed: 1, cancelled: 1 },
      commandStatuses: { pending: 2, delivering: 4, failed: 1, cancelled: 1, delivered: 1 },
      delayedRuns: 2,
      delayedCommands: 1,
      activeCommandLeases: 3,
      unresolvedRunCount: 5,
      unresolvedCommandCount: 7,
      readOnlySnapshot: true,
      providerCessationProven: false,
    });
    expect(f.events).toEqual([
      "BEGIN",
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY",
      expect.stringContaining("current_database()"),
      expect.stringContaining("pg_catalog.pg_class"),
      expect.stringContaining('FROM workflow_state."' + runName + '"'),
      expect.stringContaining('FROM workflow_state."' + commandName + '"'),
      "COMMIT",
      "returned",
      "closed",
    ]);
    expect(f.params.slice(3, 6)).toEqual([[runName, commandName], [30000], [30000, 30000]]);
    expect(f.events[4]).toContain("run_after >");
    expect(f.events[5]).toContain("available_at >");
    expect(f.events[5]).toContain("lease_until >");
  }),
);
it.effect("distinguishes empty and terminal stores from unresolved work", () =>
  Effect.gen(function* () {
    for (const [runs, commands, settled] of [
      [[], [], true],
      [
        [run("failed"), run("cancelled"), run("succeeded")],
        [command("cancelled"), command("delivered")],
        true,
      ],
      [[run("running")], [], false],
      [[run("pending")], [], false],
      [[], [command("failed")], false],
      [[], [command("delivering")], false],
      [[], [command("pending")], false],
    ] as const) {
      const f = harness();
      f.rows[4] = runs;
      f.rows[5] = commands;
      expect(yield* workflowStoreSettled(f.input)).toBe(settled);
    }
  }),
);
const refuse = (index: number, rows: Rows) =>
  Effect.gen(function* () {
    const f = harness();
    f.rows[index] = rows;
    expect(yield* Effect.isFailure(workflowStoreSettled(f.input))).toBe(true);
    expect(f.events.slice(-3)).toEqual(["ROLLBACK", "returned", "closed"]);
  });
it.effect("refuses wrong control scope, shadowing and partial visibility", () =>
  Effect.gen(function* () {
    for (const key of Object.keys(connection))
      yield* refuse(2, [{ ...connection, [key]: "other" }]);
    yield* refuse(2, []);
    yield* refuse(2, [connection, connection]);
    yield* refuse(3, [relation(runName)]);
    yield* refuse(3, [relation(runName), relation(runName)]);
    for (const patch of [
      { owner: "other" },
      { schema_owner: "other" },
      { marker: "other" },
      { name: "other" },
      { visible: false },
      { readable: false },
      { rls: true },
      { partitioned: true },
      { inherited: true },
      { kind: "v" },
      { persistence: "t" },
    ])
      yield* refuse(3, [relation(runName), { ...relation(commandName), ...patch }]);
    const f = harness();
    expect(yield* Effect.isFailure(inspectWorkflowStore({ ...f.input, databaseOid: "0" }))).toBe(
      true,
    );
    expect(
      yield* Effect.isFailure(
        inspectWorkflowStore({ ...f.input, plan: { ...plan, executionDatabaseIdentity: "other" } }),
      ),
    ).toBe(true);
    expect(f.events).toEqual([]);
  }),
);
it.effect("rejects unknown, duplicate and contradictory status groups", () =>
  Effect.gen(function* () {
    for (const item of [
      run("unknown"),
      run("pending", 0),
      run("pending", 1, 2),
      run("running", 1, 1),
      run("failed", -1),
      { ...run("cancelled"), invalid: 1 },
    ])
      yield* refuse(4, [item]);
    yield* refuse(4, [run("pending"), run("pending")]);
    for (const item of [
      command("running"),
      command("delivering", 1, 0, 2),
      command("failed", 1, 0, 1),
      command("delivered", 1, 1),
      { ...command("delivering"), invalid: 1 },
    ])
      yield* refuse(5, [item]);
    yield* refuse(5, [command("pending"), command("pending")]);
  }),
);
it.effect("sanitizes SQL failures and releases on interruption and timeout", () =>
  Effect.gen(function* () {
    for (const fault of [1, 2, 3, 4, 5]) {
      const f = harness();
      f.state.fault = fault;
      const error = yield* Effect.flip(inspectWorkflowStore(f.input));
      expect(Cause.pretty(Cause.fail(error))).not.toContain("private-catalog-value");
      expect(f.events.slice(-3)).toEqual(["ROLLBACK", "returned", "closed"]);
    }
    for (const interrupt of [true, false]) {
      const f = harness();
      f.state.hang = 5;
      const fiber = yield* Effect.forkChild(inspectWorkflowStore(f.input));
      yield* TestClock.adjust("1 second");
      if (interrupt) yield* Fiber.interrupt(fiber);
      else yield* TestClock.adjust("4 seconds");
      const exit = yield* Fiber.await(fiber);
      expect(exit._tag === "Failure").toBe(true);
      if (exit._tag === "Failure") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(interrupt);
      expect(f.events.slice(-3)).toEqual(["ROLLBACK", "returned", "closed"]);
    }
  }),
);
it.effect("refuses stale evidence after release, clock rollback and ambient transactions", () =>
  Effect.gen(function* () {
    for (const time of [29999, 45001, NaN]) {
      const f = harness();
      const now = () => (f.events.includes("closed") ? time : 30000);
      expect(yield* Effect.isFailure(inspectWorkflowStore({ ...f.input, now }))).toBe(true);
      expect(f.events.at(-1)).toBe("closed");
    }
    const f = harness();
    const sql = yield* f.input.connect({
      ...expectedIdentity,
      ...attempt,
      authorityId,
      providerResourceId,
      resource: "workflow-execution",
      schemaVersion: 1,
    });
    const result = yield* Effect.isFailure(
      sql.withTransaction(inspectWorkflowStore({ ...f.input, connect: () => Effect.succeed(sql) })),
    );
    expect(result).toBe(true);
    expect(f.events).toEqual(["BEGIN", "ROLLBACK", "returned"]);
  }),
);

for (const action of ["COMMIT", "ROLLBACK"])
  for (const caller of ["inspect", "settled"])
    it.effect("sanitizes finalization " + action + " for " + caller, () =>
      Effect.gen(function* () {
        const f = harness();
        f.state.fault = 6;
        if (action === "ROLLBACK") f.rows[5] = [command("invalid")];
        const exit = yield* Effect.exit(
          caller === "inspect"
            ? inspectWorkflowStore(f.input).pipe(Effect.asVoid)
            : workflowStoreSettled(f.input).pipe(Effect.asVoid),
        );
        expect(f.events).toHaveLength(9);
        expect(f.events.slice(6)).toEqual([action, "returned", "closed"]);
        if (exit._tag === "Success") return yield* Effect.die("unexpected settlement");
        expect(Cause.pretty(exit.cause)).not.toContain("private-catalog-value");
        expect(JSON.stringify(exit.cause)).not.toMatch(
          /private-catalog-value|workflow_state|pg_catalog/,
        );
        expect(exit.cause.reasons).toHaveLength(1);
        expect(exit.cause.reasons[0]).toMatchObject({
          _tag: "Fail",
          error: { _tag: "WorkflowStoreCensusUnproved" },
        });
      }),
    );

it.effect("keeps unrelated defects alongside sanitized transaction failures", () =>
  Effect.gen(function* () {
    const sentinel = new Error("fixture defect");
    const f = harness(sentinel);
    f.state.fault = 6;
    const exit = yield* Effect.exit(inspectWorkflowStore(f.input));
    if (exit._tag === "Success") return yield* Effect.die("unexpected census");
    expect(exit.cause.reasons.some((r) => Cause.isDieReason(r) && r.defect === sentinel)).toBe(
      true,
    );
    expect(Cause.pretty(exit.cause)).not.toContain("private-catalog-value");
    expect(exit.cause.reasons.filter(Cause.isFailReason)).toHaveLength(1);
    expect(f.events.slice(-3)).toEqual(["COMMIT", "returned", "closed"]);
  }),
);

for (const cancel of [true, false])
  it.effect("failed rollback after " + (cancel ? "cancellation" : "timeout"), () =>
    Effect.gen(function* () {
      const f = harness();
      f.state.hang = 5;
      f.state.fault = 6;
      const fiber = yield* Effect.forkChild(workflowStoreSettled(f.input));
      yield* TestClock.adjust("1 second");
      if (cancel) yield* Fiber.interrupt(fiber);
      else yield* TestClock.adjust("4 seconds");
      const exit = yield* Fiber.await(fiber);
      if (exit._tag === "Success") return yield* Effect.die("unexpected settlement");
      expect(f.events.slice(-3)).toEqual(["ROLLBACK", "returned", "closed"]);
      expect(Cause.pretty(exit.cause)).not.toContain("private-catalog-value");
      expect(Cause.hasInterrupts(exit.cause)).toBe(cancel);
    }),
  );
