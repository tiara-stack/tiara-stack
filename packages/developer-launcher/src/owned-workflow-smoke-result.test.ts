import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, SqlError, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { observePlannedSmoke, observeSmokeResult } from "./owned-workflow-smoke-result";

// Synthetic top-level run serialized with the private verifier and Effect exit codec.
const wire = {
  binding: {
    schemaVersion: 1,
    sessionId: "session",
    generation: 1,
    attemptId: "attempt",
    sourceRevision: "revision",
    workId: "owned-smoke:059340b2a3e3abe1342ba0754498a5494bb825e0f5d1725dc618e61b20be083d",
    runId: "059340b2a3e3abe1342ba0754498a5494bb825e0f5d1725dc618e61b20be083d",
    executionId: "22c27284446c856cea4745a892376840",
    workflowName: "smoke.echo",
    definitionVersion: "smoke.echo/v2",
    payloadDigest: "e15fc6f1813336488926ab756c026a00c7c5fd9a43b1e1764da621677742e779",
    storeIdentityDigest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  },
  request:
    '{"message":"k3d-smoke","runId":"059340b2a3e3abe1342ba0754498a5494bb825e0f5d1725dc618e61b20be083d","owner":"session","sourceRevision":"revision","sessionId":"session","generation":1,"attemptId":"attempt","storeIdentityDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","targetIds":["smoke.echo"]}',
  terminal:
    '{"_tag":"Success","value":{"_tag":"Complete","exit":{"_tag":"Success","value":{"message":"k3d-smoke","runId":"059340b2a3e3abe1342ba0754498a5494bb825e0f5d1725dc618e61b20be083d","executionId":"22c27284446c856cea4745a892376840"}}}}',
  observedAt: 100,
} as const;
const receipt = {
  schemaVersion: 1,
  binding: wire.binding,
  terminalStatus: "succeeded",
  observedAt: 100,
  resultDigest: "bbcfab2a19426879b531d502bc1bdd53429d73729cec59c133d19293a5a8c68d",
} as const;
const expected = {
  sessionId: "session",
  attemptId: "attempt",
  sourceRevision: "revision",
  generation: 1,
  clusterStore: "w" + "1".repeat(24) + "_cluster",
  shard: "dispatch:1",
  executionDatabaseIdentity: "sha256:" + "b".repeat(64),
  storeIdentityDigest: wire.binding.storeIdentityDigest,
};
const message = {
  id: "9007199254740993",
  rowid: 1,
  request_id: "9007199254740993",
  reply_id: null,
  last_reply_id: "9223372036854775807",
  message_id: `Workflow/smoke.echo/${wire.binding.executionId}/run/`,
  entity_type: "Workflow/smoke.echo",
  entity_id: wire.binding.executionId,
  shard_id: "dispatch:1",
  tag: "run",
  kind: 0,
  processed: 1,
  deliver_at: null,
  payload: wire.request,
};
const reply = {
  id: message.last_reply_id,
  rowid: 2,
  request_id: message.id,
  kind: 0,
  sequence: null,
  acked: 0,
  payload: wire.terminal,
};
type Row = Record<string, string | number | null>;
const relation = (name: string, rows: Row[], columns: string[]) =>
  name +
  "(" +
  columns.join(",") +
  ") AS (" +
  (rows.length
    ? "VALUES " + rows.map(() => "(" + columns.map(() => "?").join(",") + ")").join(",")
    : "SELECT " + columns.map(() => "NULL").join(",") + " WHERE 0") +
  ")";
const fixture = Effect.fnUntraced(function* (
  messages: Row[] = [message],
  replies: Row[] = [reply],
  fault?: "sql" | "stall",
  prefix = expected.clusterStore,
) {
  const db = yield* SqlClient.SqlClient;
  const commands: string[] = [];
  const execute: Connection["execute"] = (text, args) => {
    commands.push(text);
    if (fault === "stall") return Effect.never;
    if (fault === "sql")
      return Effect.fail(
        new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: "private" }) }),
      );
    const keys = Object.keys(message),
      fields = Object.keys(reply);
    const cte =
      "WITH " +
      relation(prefix + "_messages", messages, keys) +
      "," +
      relation(prefix + "_replies", replies, fields) +
      ", ";
    return db.unsafe(cte + text.replace(/^WITH /, ""), [
      ...messages.flatMap((row) => keys.map((k) => row[k])),
      ...replies.flatMap((row) => fields.map((k) => row[k])),
      ...args,
    ]);
  };
  const connection: Connection = {
    execute,
    executeRaw: (q, p) => execute(q, p, undefined),
    executeUnprepared: execute,
    executeValues: () => Effect.die("unexpected"),
    executeStream: () => Stream.empty,
  };
  const sql = yield* SqlClient.make({
    acquirer: Effect.succeed(connection),
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));
  const snapshot = { identity: expected, sql };
  let calls = 0;
  // Byte-exact verifier double. No production dependency on sheet-workflows.
  const prepared = {
    binding: wire.binding,
    readback: (input: unknown) => {
      calls++;
      return JSON.stringify(input) === JSON.stringify(wire)
        ? Effect.succeed(receipt)
        : Effect.fail("private");
    },
  };
  const input = { snapshot, expected, expectedBinding: wire.binding, prepared, now: () => 100 };
  return { input, commands, calls: () => calls, read: observeSmokeResult(input) };
});
const memory = SqliteClient.layer({ filename: ":memory:" });
it.effect("links the exact stored bytes and preserves large IDs", () =>
  Effect.gen(function* () {
    const f = yield* fixture(
      [
        message,
        { ...message, id: "5", request_id: "5", message_id: "unrelated", entity_id: "other" },
      ],
      [reply, { ...reply, id: "6", request_id: "5" }],
    );
    expect(yield* f.read).toEqual({ resultDigest: receipt.resultDigest, observedAt: 100 });
    expect(f.commands).toHaveLength(1);
    expect(f.commands[0]).not.toMatch(/FOR SHARE|UPDATE|INSERT|DELETE/);
    expect(f.calls()).toBe(1);
  }).pipe(Effect.provide(memory)),
);
it.effect("holds absent, ambiguous and malformed request and reply histories", () =>
  Effect.gen(function* () {
    const reject = Effect.fnUntraced(function* (m: Row[], r: Row[]) {
      const f = yield* fixture(m, r);
      expect(yield* Effect.isFailure(f.read)).toBe(true);
      expect(f.calls()).toBe(0);
    });
    yield* reject([], [reply]);
    yield* reject([message], []);
    yield* reject([message, { ...message, id: "7", request_id: "7", message_id: null }], [reply]);
    yield* reject([message], [reply, { ...reply, id: "8", kind: null }]);
    for (const patch of [
      { kind: null },
      { kind: 1 },
      { tag: "activity" },
      { shard_id: "dispatch:2" },
      { entity_type: "other" },
      { entity_id: "other" },
      { message_id: "other" },
      { processed: 0 },
      { deliver_at: 101 },
      { rowid: 0 },
      { request_id: "3" },
      { last_reply_id: "9223372036854775806" },
      { reply_id: "7" },
      { payload: "x".repeat(65537) },
    ])
      yield* reject([{ ...message, ...patch }], [reply]);
    for (const patch of [
      { kind: null },
      { kind: 1 },
      { sequence: 0 },
      { acked: 1 },
      { request_id: "9007199254740992" },
      { rowid: 0 },
      { payload: "" },
    ])
      yield* reject([message], [{ ...reply, ...patch }]);
    for (const id of ["0", "01", "-1", "9223372036854775808"])
      yield* reject([{ ...message, id, request_id: id }], [{ ...reply, request_id: id }]);
  }).pipe(Effect.provide(memory)),
);
it.effect("rejects scope drift, legacy bytes and mismatched verifier evidence", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const { input } = f;
    for (const patch of [
      { storeIdentityDigest: "f".repeat(64) },
      { attemptId: "next" },
      { generation: 2 },
      { clusterStore: "w" + "2".repeat(24) + "_cluster" },
      { executionDatabaseIdentity: "sha256:" + "c".repeat(64) },
    ]) {
      const snapshot = { ...input.snapshot, identity: { ...expected, ...patch } };
      expect(yield* Effect.isFailure(observeSmokeResult({ ...input, snapshot }))).toBe(true);
    }
    expect(
      yield* Effect.isFailure(
        observeSmokeResult({
          ...input,
          expectedBinding: { ...wire.binding, payloadDigest: "c".repeat(64) },
        }),
      ),
    ).toBe(true);
    expect(f.commands).toHaveLength(0);
    for (const [m, r] of [
      [{ ...message, payload: '{"message":"k3d-smoke"}' }, reply],
      [{ ...message, payload: wire.request.replace("a".repeat(64), "b".repeat(64)) }, reply],
      [message, { ...reply, payload: "private" }],
    ] as const) {
      const changed = yield* fixture([m], [r]);
      expect(JSON.stringify(yield* Effect.flip(changed.read))).not.toContain("private");
      expect(changed.calls()).toBe(1);
    }
    for (const value of [
      { ...receipt, observedAt: 101 },
      { ...receipt, binding: { ...wire.binding, attemptId: "other" } },
    ]) {
      const prepared = { ...input.prepared, readback: () => Effect.succeed(value) };
      expect(yield* Effect.isFailure(observeSmokeResult({ ...input, prepared }))).toBe(true);
    }
    for (const end of [99, 5100]) {
      const clock = [100, end];
      expect(
        yield* Effect.isFailure(observeSmokeResult({ ...input, now: () => clock.shift() ?? 0 })),
      ).toBe(true);
    }
  }).pipe(Effect.provide(memory)),
);
it.effect("bounds reads, sanitizes failures and preserves interruption", () =>
  Effect.gen(function* () {
    const fail = yield* fixture([], [], "sql");
    expect(JSON.stringify(yield* Effect.flip(fail.read))).not.toContain("private");
    const stalled = yield* fixture([], [], "stall");
    const timed = yield* Effect.forkChild(stalled.read);
    yield* TestClock.adjust(5000);
    expect((yield* Fiber.await(timed))._tag).toBe("Failure");
    const waiting = yield* Effect.forkChild(stalled.read);
    yield* TestClock.adjust(1);
    yield* Fiber.interrupt(waiting);
    const exit = yield* Fiber.await(waiting);
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  }).pipe(Effect.provide(memory)),
);
// Synthetic plan and independently generated #967 known vector.
const fixturePlan = {
  config: {
    authorityId: "workflow-postgres-authority-test",
    serverEndpoint: "postgres://workflow.tiara-stack-dev.svc.cluster.local:5432/workflow_control",
    controlDatabase: "workflow_control",
  },
  plan: {
    attempt: {
      sessionId: "session-workflow-postgres-test",
      generation: 4,
      attemptId: "attempt-workflow-postgres-test",
      sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      checkout: "/tmp/tiara-workflow-postgres-test",
    },
    resourceBindings: [
      { resource: "workflow-execution", providerResourceId: "execution-resource-test" },
    ],
    providerAuthorityId: "workflow-postgres-authority-test",
    executionDatabaseIdentity:
      "sha256:56abf950f6a803aeff347453ea99952097f932c9eeed073c6a323369efbff449",
    workflowStateBinding: {
      sessionId: "session-workflow-postgres-test",
      generation: 4,
      sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      artifactsDigest: "b958497e57dce9a70f84548c972042f1fe43bd9b624c11d07bd0b146281d9754",
      groupDigest: "17fd6264f99bcdfe65dae8fd108db2d0f1cd9129bcce48b664e43b8abc0202fb",
      ownershipRecordIds: {
        database: "p257d9ee5866e9c87c10ce3c4d224c126_db",
        applicationStore: "w19cf05cd85cf6f372474fbc5_application",
        commandStore: "w19cf05cd85cf6f372474fbc5_command",
        runStore: "w19cf05cd85cf6f372474fbc5_run",
        clusterStore: "w19cf05cd85cf6f372474fbc5_cluster",
      },
    },
    workflowRuntime: {
      sessionId: "session-workflow-postgres-test",
      generation: 4,
      sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      role: "ordinary-runner",
      apiEndpoint: "https://workflow-api.dev.tiara-stack.moe",
      workflowGroupTarget:
        "workflow-execution:17fd6264f99bcdfe65dae8fd108db2d0f1cd9129bcce48b664e43b8abc0202fb",
      apiArtifactDigest: "sha256:7777777777777777777777777777777777777777777777777777777777777777",
      deployedManifestDigest:
        "sha256:8888888888888888888888888888888888888888888888888888888888888888",
      schemaArtifactDigest:
        "sha256:9999999999999999999999999999999999999999999999999999999999999999",
      workflowContractCatalogDigest:
        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      runnerAudience: "sheet-workflows",
      databaseCredentialSecretName: "wfpg-9aae987732ea5972191b321d",
      runtimeBindings: {
        schemaVersion: 1,
        statePlanePolicy: "owned-admission",
        sessionId: "session-workflow-postgres-test",
        generation: 4,
        attemptId: "attempt-workflow-postgres-test",
        owner: "session-workflow-postgres-test",
        sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        workflowClusterStorePrefix: "w19cf05cd85cf6f372474fbc5_cluster",
        controllerUrl: "",
        triggers: [],
        smokeEnabled: true,
        smokeTargets: [],
        ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "smoke.echo" },
      },
    },
    runnerImageDigest: "sha256:5555555555555555555555555555555555555555555555555555555555555555",
    sourceSnapshotDigest: "6666666666666666666666666666666666666666666666666666666666666666",
  },
} as const;
const accepted = {
  schemaVersion: 1,
  sessionId: "session-workflow-postgres-test",
  generation: 4,
  attemptId: "attempt-workflow-postgres-test",
  sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  workId: "owned-smoke:0c4902aebde84a944434ea38b1e4a9b6c7213c4daad0685d501539a9bfa32f0c",
  runId: "0c4902aebde84a944434ea38b1e4a9b6c7213c4daad0685d501539a9bfa32f0c",
  executionId: "67bc87b782812a5b26d1126dcb53ae84",
  workflowName: "smoke.echo",
  definitionVersion: "smoke.echo/v2",
  payloadDigest: "1bb45c6d2e2a095a077226faed2bff7862c10994514df84b3f04f2f8937c3f70",
  storeIdentityDigest: "0015fd38274d29b3ec1fa4843adb6ec7fe37cd8a74835bdcebd4054333122b5c",
} as const;
const encoded =
  '{"message":"k3d-smoke","runId":"0c4902aebde84a944434ea38b1e4a9b6c7213c4daad0685d501539a9bfa32f0c","owner":"session-workflow-postgres-test","sourceRevision":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","sessionId":"session-workflow-postgres-test","generation":4,"attemptId":"attempt-workflow-postgres-test","storeIdentityDigest":"0015fd38274d29b3ec1fa4843adb6ec7fe37cd8a74835bdcebd4054333122b5c","targetIds":["smoke.echo"]}';
const planned = Effect.fnUntraced(function* (fault?: "sql" | "stall") {
  const { config, plan } = fixturePlan;
  const clusterStore = plan.workflowStateBinding.ownershipRecordIds.clusterStore;
  const terminal = reply.payload
    .replace(wire.binding.runId, accepted.runId)
    .replace(wire.binding.executionId, accepted.executionId);
  const f = yield* fixture(
    [
      {
        ...message,
        entity_id: accepted.executionId,
        message_id: `Workflow/smoke.echo/${accepted.executionId}/run/`,
        payload: encoded,
      },
    ],
    [{ ...reply, payload: terminal }],
    fault,
    clusterStore,
  );
  const { sessionId, generation, attemptId, sourceRevision, storeIdentityDigest } = accepted;
  const identity = {
    sessionId,
    generation,
    attemptId,
    sourceRevision,
    storeIdentityDigest,
    clusterStore,
    executionDatabaseIdentity: plan.executionDatabaseIdentity,
    shard: "dispatch:1",
  };
  const authority = {
    configuration: config,
    plan,
    attempt: { ...plan.attempt },
    resources: structuredClone(plan.resourceBindings),
    databaseOid: "42",
    shard: identity.shard,
    accepted,
  };
  const snapshot = { identity, sql: f.input.snapshot.sql, databaseOid: "42" };
  const input: Parameters<typeof observePlannedSmoke>[0] = {
    authority,
    snapshot,
    now: () => 100,
    prepare: (request) => {
      expect(request).toEqual({
        sessionId,
        generation,
        attemptId,
        sourceRevision,
        storeIdentityDigest,
        owner: sessionId,
        targetIds: ["smoke.echo"],
      });
      return Effect.succeed({
        binding: accepted,
        readback: (observed) => {
          expect(observed.request === encoded && observed.terminal === terminal).toBe(true);
          return Effect.succeed({ ...receipt, binding: accepted, resultDigest: "c".repeat(64) });
        },
      });
    },
  };
  return { input, commands: f.commands };
});
it.effect("derives exact inert plan scope before observing the accepted work", () =>
  Effect.gen(function* () {
    const { input, commands } = yield* planned();
    expect(yield* observePlannedSmoke(input)).toEqual({
      observedAt: 100,
      resultDigest: "c".repeat(64),
    });
    expect(commands).toHaveLength(1);
  }).pipe(Effect.provide(memory)),
);

it.effect("denies independent attempt, store and snapshot drift before preparation", () =>
  Effect.gen(function* () {
    const { input, commands } = yield* planned();
    const a = input.authority;
    const { plan } = a;
    const runtime = plan.workflowRuntime;
    const nested = runtime.runtimeBindings;
    let calls = 0;
    const reject = Effect.fnUntraced(function* (patch: Partial<typeof a>) {
      const error = yield* Effect.flip(
        observePlannedSmoke({
          ...input,
          authority: { ...a, ...patch },
          prepare: (req) => {
            calls++;
            return input.prepare(req);
          },
        }),
      );
      expect(error._tag).toBe("SmokeResultUnverified");
    });
    for (const change of [
      { sessionId: "other" },
      { attemptId: "next" },
      { generation: 5 },
      { checkout: "/other" },
      { sourceRevision: "next" },
    ])
      yield* reject({ attempt: { ...a.attempt, ...change } });
    yield* reject({ resources: [{ resource: "workflow-execution", providerResourceId: "other" }] });
    yield* reject({ configuration: { ...a.configuration, authorityId: "other" } });
    yield* reject({ databaseOid: "43" });
    yield* reject({ shard: "dispatch:2" });
    yield* reject({ accepted: { ...accepted, storeIdentityDigest: "f".repeat(64) } });
    yield* reject({ plan: { ...plan, executionDatabaseIdentity: "sha256:" + "0".repeat(64) } });
    yield* reject({
      plan: {
        ...plan,
        workflowRuntime: { ...runtime, workflowGroupTarget: "workflow-execution:other" },
      },
    });
    for (const change of [
      { owner: "other" },
      { smokeEnabled: false },
      { workflowClusterStorePrefix: "other" },
      { smokeTargets: ["external"] },
      { triggers: [{ name: "autoCheckin" as const, targets: ["other"] as const }] },
    ]) {
      yield* reject({
        plan: {
          ...plan,
          workflowRuntime: { ...runtime, runtimeBindings: { ...nested, ...change } },
        },
      });
    }
    const { ownedInertSmokeTarget, ...disabled } = nested;
    expect(ownedInertSmokeTarget?.target).toBe("smoke.echo");
    yield* reject({
      plan: { ...plan, workflowRuntime: { ...runtime, runtimeBindings: disabled } },
    });
    expect(calls).toBe(0);
    expect(commands).toHaveLength(0);
  }).pipe(Effect.provide(memory)),
);

it.effect("rejects a verifier echo from a different binding and a stale preparation", () =>
  Effect.gen(function* () {
    const { input, commands } = yield* planned();
    const changed = { ...accepted, payloadDigest: "e".repeat(64) };
    expect(
      yield* Effect.isFailure(
        observePlannedSmoke({ ...input, authority: { ...input.authority, accepted: changed } }),
      ),
    ).toBe(true);
    expect(
      yield* Effect.isFailure(
        observePlannedSmoke({
          ...input,
          prepare: (req) =>
            input.prepare(req).pipe(Effect.map((p) => ({ ...p, binding: changed }))),
        }),
      ),
    ).toBe(true);
    const times = [100, 5100];
    expect(
      yield* Effect.isFailure(observePlannedSmoke({ ...input, now: () => times.shift() ?? 5100 })),
    ).toBe(true);
    expect(commands).toHaveLength(0);
  }).pipe(Effect.provide(memory)),
);

it.effect(
  "pins inputs across preparation and refuses late or interrupted verification without replay",
  () =>
    Effect.gen(function* () {
      const { input, commands } = yield* planned();
      const authority = structuredClone(input.authority);
      const identity = { ...input.snapshot.identity };
      const result = yield* observePlannedSmoke({
        ...input,
        authority,
        snapshot: { ...input.snapshot, identity },
        prepare: (req) => {
          Object.assign(authority.accepted, { attemptId: "other" });
          identity.shard = "dispatch:9";
          return input.prepare(req);
        },
      });
      expect(result.observedAt).toBe(100);
      let calls = 0;
      const suspended = observePlannedSmoke({
        ...input,
        prepare: (req) =>
          input.prepare(req).pipe(
            Effect.map((p) => ({
              ...p,
              readback: () => {
                calls++;
                return Effect.never;
              },
            })),
          ),
      });
      const fiber = yield* Effect.forkChild(suspended);
      yield* TestClock.adjust(5000);
      expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
      expect(calls).toBe(1);
      expect(commands).toHaveLength(2);
      const stalled = yield* planned("stall");
      const pending = yield* Effect.forkChild(observePlannedSmoke(stalled.input));
      yield* TestClock.adjust(1);
      yield* Fiber.interrupt(pending);
      const exit = yield* Fiber.await(pending);
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(stalled.commands).toHaveLength(1);
    }).pipe(Effect.provide(memory)),
);
