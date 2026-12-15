import { workflowCommandInsertSql } from "./zero/transaction";
import * as PgClient from "@effect/sql-pg/PgClient";
import { randomUUID } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import path from "node:path";
import {
  Cause,
  Option,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schedule,
  Schema,
  Scope,
  Stream,
} from "effect";
import { describe, expect, it } from "@effect/vitest";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { Workflow, WorkflowEngine } from "effect/unstable/workflow";
import { TestClock } from "effect/testing";
import {
  dispatchWorkflowCommandBatch,
  WorkflowCommandExecutor,
  type WorkflowCommandExecutorService,
} from "./dispatcher";
import { workflowRuntimeCommandExecutorLayer, workflowRuntimeLayer } from "./runtime";
import {
  WorkflowCancellationDeadlineExpired,
  initializeWorkflowStoreTables,
  makeWorkflowStore,
  workflowTableNames,
  workflowTableNamesForOptions,
  WorkflowStore,
  type WorkflowCommand,
  type WorkflowRun,
  type WorkflowStoreOptions,
  type WorkflowStoreService,
} from "./store";

const TestWorkflow = Workflow.make({
  name: "host016.cancellation-ack.v1",
  payload: Schema.Struct({ value: Schema.String }),
  idempotencyKey: ({ value }) => value,
});

const drainMillis = 5 * 60_000;
const finalizationMillis = 5 * 60_000;
const finalDeadlineAfterAcceptance = drainMillis + finalizationMillis;
const claimLeaseMillis = 5 * 60_000;
const postgresFixtureEnabled =
  process.env.TIA253_PG_ROLE_BINDING_FIXTURE_ENABLED === "true" &&
  process.env.TIA253_PG_PORT !== undefined &&
  process.env.TIA253_PG_SCRATCH !== undefined &&
  process.env.TIA253_PG_CERT !== undefined;

type RunStatus = WorkflowRun["status"];

interface CommandRow {
  readonly commandId: string;
  readonly runId: string;
  readonly kind: "cancel";
  status: "pending" | "delivering" | "delivered" | "failed";
  attempts: number;
  readonly maxAttempts: number;
  leaseOwner: string | null;
  leaseToken: number;
  leaseUntil: number | null;
  updatedAt: number;
  readonly availableAt: number;
}

interface LifecycleSqlState {
  readonly acceptedAt: number;
  readonly deadline: number;
  readonly command: CommandRow;
  run: WorkflowRun;
  readonly queries: Array<{
    readonly sql: string;
    readonly params: ReadonlyArray<unknown>;
    readonly at: number;
  }>;
  claimQueries: number;
  claimReturns: number;
  runReadQueries: number;
  runRowsReturned: number;
  lateLeaseChecks: number;
  leaseIdentityPredicateChecks: number;
  staleLeaseChecks: number;
  postDeadlineWrites: number;
  lastClaimSql: string | undefined;
}

const rowForRun = (run: WorkflowRun) => ({
  runId: run.runId,
  workflowName: run.workflowName,
  definitionVersion: run.definitionVersion,
  executionId: run.executionId,
  status: run.status,
  result: run.result,
  error: run.error,
  completedAt: null,
  createdAt: run.createdAt,
  updatedAt: run.updatedAt,
});

const normalizeSql = (sql: string) => sql.toLowerCase().replaceAll('"', "").replaceAll("`", "");

const isClaimQuery = (sql: string) => normalizeSql(sql).includes("with claimable");

const isCurrentCancellationAcknowledgementQuery = (sql: string) => {
  const normalized = normalizeSql(sql);
  return (
    normalized.includes("select") &&
    normalized.includes("workflow_run") &&
    normalized.includes("workflow_command") &&
    normalized.includes("lease_token")
  );
};

const isTerminalRunExcludedByClaimSql = (sql: string, state: LifecycleSqlState) =>
  normalizeSql(sql).includes("claimable_run.status not in") &&
  ["succeeded", "failed", "cancelled"].includes(state.run.status);

const commandIsDue = (state: LifecycleSqlState, now: number) =>
  (state.command.status === "pending" && state.command.availableAt <= now) ||
  (state.command.status === "delivering" &&
    state.command.leaseUntil !== null &&
    state.command.leaseUntil <= now);

const lateClaimIsEligible = (sql: string, state: LifecycleSqlState, now: number) => {
  const hasPriorAttemptGuard = /command\.attempts\s*=\s*0/i.test(sql);
  const hasPreDeadlineAcceptanceGuard = /command\.updated_at\s*<\s*claimable_run\.created_at/i.test(
    sql,
  );
  return (
    hasPriorAttemptGuard &&
    hasPreDeadlineAcceptanceGuard &&
    state.command.updatedAt < state.deadline &&
    state.command.attempts === 0 &&
    now >= state.deadline
  );
};

const claimIsEligible = (sql: string, state: LifecycleSqlState, now: number) =>
  (!isTerminalRunExcludedByClaimSql(sql, state) ||
    (state.command.attempts === 0 &&
      state.command.updatedAt < state.deadline &&
      state.run.updatedAt.getTime() <= state.deadline &&
      sql.includes("claimable_run.completed_at <="))) &&
  /clock_timestamp\(\)\s*<\s*claimable_run\.created_at/i.test(sql) &&
  commandIsDue(state, now) &&
  (now < state.deadline || lateClaimIsEligible(sql, state, now));

const claimRow = (state: LifecycleSqlState, now: number) => {
  state.command.status = "delivering";
  state.command.attempts += 1;
  state.command.leaseOwner = "host016-test-dispatcher";
  state.command.leaseToken += 1;
  state.command.leaseUntil = now + claimLeaseMillis;
  state.command.updatedAt = now;
  state.claimReturns += 1;
  return {
    commandId: state.command.commandId,
    runId: state.command.runId,
    workflowName: state.run.workflowName,
    definitionVersion: state.run.definitionVersion,
    executionId: state.run.executionId,
    kind: "cancel",
    payload: { acceptedAtEpochMs: state.acceptedAt },
    status: "delivering",
    attempts: state.command.attempts,
    maxAttempts: state.command.maxAttempts,
    leaseOwner: state.command.leaseOwner,
    leaseToken: state.command.leaseToken,
    acceptedAtEpochMs: state.acceptedAt,
  };
};

const rowsForClaimQuery = (sql: string, state: LifecycleSqlState, now: number) => {
  state.claimQueries += 1;
  state.lastClaimSql = sql;
  return claimIsEligible(sql, state, now) ? [claimRow(state, now)] : [];
};

const rowsForCurrentLeaseRead = (
  sql: string,
  params: ReadonlyArray<unknown>,
  state: LifecycleSqlState,
) => {
  const normalized = normalizeSql(sql);
  state.runReadQueries += 1;
  state.lateLeaseChecks += 1;
  const hasExactLeasePredicates =
    normalized.includes("cancellation.command_id =") &&
    normalized.includes("cancellation.lease_owner =") &&
    normalized.includes("cancellation.lease_token =");
  if (hasExactLeasePredicates) state.leaseIdentityPredicateChecks += 1;
  const matchesCurrentClaim =
    hasExactLeasePredicates &&
    state.command.status === "delivering" &&
    params.includes(state.command.commandId) &&
    params.includes(state.command.leaseOwner) &&
    params.includes(state.command.leaseToken);
  if (!matchesCurrentClaim) {
    state.staleLeaseChecks += 1;
    return [];
  }
  state.runRowsReturned += 1;
  return [rowForRun(state.run)];
};

const rowsForRunRead = (state: LifecycleSqlState) => {
  state.runReadQueries += 1;
  state.runRowsReturned += 1;
  return [rowForRun(state.run)];
};

const executeLifecycleQuery = (
  sql: string,
  params: ReadonlyArray<unknown>,
  state: LifecycleSqlState,
  now: number,
) => {
  const normalized = normalizeSql(sql);
  state.queries.push({ sql, params, at: now });
  if (isClaimQuery(sql)) return rowsForClaimQuery(sql, state, now);
  if (isCurrentCancellationAcknowledgementQuery(sql))
    return rowsForCurrentLeaseRead(sql, params, state);
  if (normalized.includes("select") && normalized.includes("workflow_run"))
    return rowsForRunRead(state);
  if (normalized.includes("update")) {
    if (now >= state.deadline) state.postDeadlineWrites += 1;
    return [];
  }
  return [];
};

const makeLifecycleSqlClient = (state: LifecycleSqlState) =>
  Effect.gen(function* () {
    const execute: Connection["execute"] = (sql, params) =>
      Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
        Effect.map((now) => executeLifecycleQuery(sql, params, state, now)),
      );

    const connection: Connection = {
      execute,
      executeRaw: (sql, params) => execute(sql, params, undefined).pipe(Effect.as([])),
      executeUnprepared: execute,
      executeValues: () => Effect.succeed([]),
      executeStream: () => Stream.empty,
    };

    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));

    return sql;
  });

const makePrivatePostgresSqlClient = (input: {
  readonly socketDirectory: string;
  readonly port: number;
  readonly applicationName: string;
}) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.buildWithMemoMap(
      PgClient.layer({
        host: input.socketDirectory,
        port: input.port,
        database: "postgres",
        username: "fixture_admin",
        ssl: false,
        applicationName: input.applicationName,
        maxConnections: 1,
      }),
      Layer.makeMemoMapUnsafe(),
      scope,
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    return sql;
  });

type PrivatePostgresClaimFixture = {
  readonly port: number;
  readonly options: WorkflowStoreOptions;
  readonly tables: ReturnType<typeof workflowTableNamesForOptions>;
  readonly adminSql: SqlClient.SqlClient;
  readonly claimSqlA: SqlClient.SqlClient;
  readonly claimSqlB: SqlClient.SqlClient;
  readonly lockerSql: SqlClient.SqlClient;
  readonly inspectSql: SqlClient.SqlClient;
};

const isPrivateRealDirectory = (metadata: Stats | undefined) =>
  metadata !== undefined &&
  metadata.isDirectory() &&
  !metadata.isSymbolicLink() &&
  (metadata.mode & 0o077) === 0;

const privatePostgresScratchSocket = () => {
  const scratch = process.env.TIA253_PG_SCRATCH;
  if (scratch === undefined) throw new Error("Private PostgreSQL scratch directory is required");
  const scratchDirectory = path.resolve(scratch);
  if (!isPrivateRealDirectory(lstatSync(scratchDirectory)))
    throw new Error("Private PostgreSQL claim fixture requires a private scratch directory");
  const socketDirectory = path.join(scratchDirectory, "socket");
  const socketMetadata = lstatSync(socketDirectory);
  if (
    socketMetadata === undefined ||
    !socketMetadata.isDirectory() ||
    socketMetadata.isSymbolicLink()
  )
    throw new Error("Private PostgreSQL claim fixture requires its scratch Unix socket directory");
  return socketDirectory;
};

const privatePostgresPort = () => {
  const configuredPort = process.env.TIA253_PG_PORT;
  if (configuredPort === undefined) throw new Error("Private PostgreSQL fixture port is required");
  const port = Number(configuredPort);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
    throw new Error("Private PostgreSQL fixture port is invalid");
  return port;
};

const privatePostgresClaimFixtureConnection = () => ({
  socketDirectory: privatePostgresScratchSocket(),
  port: privatePostgresPort(),
});

const makePrivatePostgresClaimFixture = () =>
  Effect.gen(function* () {
    const { socketDirectory, port } = privatePostgresClaimFixtureConnection();
    const schemaName = `tia253_f083_${randomUUID().replaceAll("-", "")}`;
    const options: WorkflowStoreOptions = {
      tablePrefix: schemaName,
      claimLease: Duration.minutes(5),
    };
    const tables = workflowTableNamesForOptions(options);
    const makeSql = (applicationName: string) =>
      makePrivatePostgresSqlClient({ socketDirectory, port, applicationName });
    const setSearchPath = (sql: SqlClient.SqlClient) =>
      sql`SET search_path TO ${sql(schemaName)}, public`;
    const adminSql = yield* makeSql("tia253-f083-schema");
    yield* adminSql`CREATE SCHEMA ${adminSql(schemaName)}`;
    yield* Effect.addFinalizer(() =>
      adminSql`DROP SCHEMA IF EXISTS ${adminSql(schemaName)} CASCADE`.pipe(
        Effect.asVoid,
        Effect.orDie,
      ),
    );
    yield* setSearchPath(adminSql);
    yield* initializeWorkflowStoreTables(options).pipe(
      Effect.provideService(SqlClient.SqlClient, adminSql),
    );
    const claimSqlA = yield* makeSql("tia253-f083-claim-a");
    const claimSqlB = yield* makeSql("tia253-f083-claim-b");
    const lockerSql = yield* makeSql("tia253-f083-row-lock");
    const inspectSql = yield* makeSql("tia253-f083-lease-readback");
    yield* setSearchPath(claimSqlA);
    yield* setSearchPath(claimSqlB);
    yield* setSearchPath(lockerSql);
    yield* setSearchPath(inspectSql);
    return { port, options, tables, adminSql, claimSqlA, claimSqlB, lockerSql, inspectSql };
  });

const privatePostgresBackendIdentity = (sql: SqlClient.SqlClient) =>
  sql`SELECT pg_backend_pid() AS backend_pid,
      inet_server_addr() AS server_address,
      current_setting('port') AS port`;

const assertPrivatePostgresClaimConnectionsAreIndependent = (
  fixture: PrivatePostgresClaimFixture,
  port: number,
) =>
  Effect.gen(function* () {
    const facts = yield* Effect.all(
      [
        fixture.adminSql,
        fixture.claimSqlA,
        fixture.claimSqlB,
        fixture.lockerSql,
        fixture.inspectSql,
      ].map(privatePostgresBackendIdentity),
      { concurrency: 1 },
    );
    expect(new Set(facts.map((rows) => String(rows[0]?.backend_pid))).size).toBe(5);
    expect(
      facts.every(
        (rows) => rows[0]?.server_address === null && String(rows[0]?.port) === String(port),
      ),
    ).toBe(true);
  });

const assertPostgresClaimsSkipTheHeldCommand = (input: {
  readonly fixture: PrivatePostgresClaimFixture;
  readonly storeA: WorkflowStoreService;
  readonly storeB: WorkflowStoreService;
  readonly commandId: string;
}) =>
  Effect.gen(function* () {
    const { fixture, storeA, storeB, commandId } = input;
    const blockedClaims = yield* fixture.lockerSql
      .withTransaction(
        Effect.gen(function* () {
          const lockedRows = yield* fixture.lockerSql`SELECT command_id
            FROM ${fixture.lockerSql(fixture.tables.command)}
            WHERE command_id=${commandId}
            FOR UPDATE`;
          expect(lockedRows).toHaveLength(1);
          return yield* Effect.all([storeA.claim(1, "claim-a"), storeB.claim(1, "claim-b")], {
            concurrency: 2,
          });
        }),
      )
      .pipe(Effect.timeout(Duration.seconds(10)));
    expect(blockedClaims.flat()).toEqual([]);
    const unclaimed =
      yield* fixture.inspectSql`SELECT status, attempts, lease_owner, lease_token, lease_until
      FROM ${fixture.inspectSql(fixture.tables.command)} WHERE command_id=${commandId}`;
    expect(unclaimed).toEqual([
      { status: "pending", attempts: 0, lease_owner: null, lease_token: 0, lease_until: null },
    ]);
  });

const assertOnePostgresClaimHasADurableLease = (input: {
  readonly fixture: PrivatePostgresClaimFixture;
  readonly storeA: WorkflowStoreService;
  readonly storeB: WorkflowStoreService;
  readonly runId: string;
  readonly commandId: string;
}) =>
  Effect.gen(function* () {
    const { fixture, storeA, storeB, runId, commandId } = input;
    const competingClaims = yield* Effect.all(
      [storeA.claim(1, "claim-a"), storeB.claim(1, "claim-b")],
      { concurrency: 2 },
    );
    const claims = competingClaims.flat();
    expect(claims).toHaveLength(1);
    const claimed = claims[0];
    if (claimed === undefined) return yield* Effect.die("Expected exactly one PostgreSQL claim");
    expect(claimed).toMatchObject({
      commandId,
      runId,
      status: "delivering",
      attempts: 1,
      leaseToken: 1,
    });
    expect(["claim-a", "claim-b"]).toContain(claimed.leaseOwner);
    const durableLease = yield* fixture.inspectSql`SELECT status, attempts,
        lease_owner AS "leaseOwner", lease_token AS "leaseToken", lease_until AS "leaseUntil"
      FROM ${fixture.inspectSql(fixture.tables.command)} WHERE command_id=${commandId}`;
    expect(durableLease).toHaveLength(1);
    expect(durableLease[0]).toMatchObject({
      status: "delivering",
      attempts: 1,
      leaseOwner: claimed.leaseOwner,
      leaseToken: claimed.leaseToken,
    });
    const leaseUntil = durableLease[0]?.leaseUntil;
    expect(leaseUntil).toBeInstanceOf(Date);
    if (!(leaseUntil instanceof Date)) return yield* Effect.die("Durable lease expiry is missing");
    expect(leaseUntil.getTime()).toBeGreaterThan(Date.now());
    yield* checkLeaseSerialization(fixture, storeA, storeB, claimed);
  });

// The outer transaction retains the locks of the store's nested savepoint.
// A competing SKIP LOCKED claim must miss even when the lease is due.
const checkLeaseSerialization = (
  fixture: PrivatePostgresClaimFixture,
  storeA: WorkflowStoreService,
  storeB: WorkflowStoreService,
  first: WorkflowCommand,
) =>
  Effect.gen(function* () {
    const { inspectSql: sql, claimSqlA } = fixture;
    const table = sql(fixture.tables.command);
    const expire = (id: string) =>
      sql`UPDATE ${table} SET lease_until=clock_timestamp()-interval '1 second' WHERE command_id=${id}`;
    const reclaim = (owner: string) =>
      Effect.gen(function* () {
        const rows = yield* storeB.claim(1, owner);
        expect(rows).toHaveLength(1);
        const row = rows[0];
        if (!row) return yield* Effect.die("missing claim");
        return row;
      });
    yield* expire(first.commandId);
    yield* claimSqlA.withTransaction(
      Effect.gen(function* () {
        expect(yield* storeA.markAcceptedStart(first)).toBe(true);
        expect(yield* storeB.claim(1, "racing-start")).toEqual([]);
      }),
    );
    const second = yield* reclaim("successor");
    expect(second.leaseToken).toBe(first.leaseToken + 1);
    let refused = 0;
    expect(
      yield* storeA.markAcceptedStart(
        first,
        Effect.sync(() => {
          refused++;
        }),
      ),
    ).toBe(false);
    expect(refused).toBe(0);
    expect(yield* storeB.markAcceptedStart(second)).toBe(true);
    expect(yield* storeB.markCommandDelivered(second)).toBe(true);
    yield* storeA.enqueueCommand({
      runId: first.runId,
      commandId: "cancel:" + first.runId,
      kind: "cancel",
      payload: null,
    });
    const cancel = yield* reclaim("cancel-one");
    yield* expire(cancel.commandId);
    const next = yield* reclaim("cancel-two");
    const deadline = Date.now() + 30000;
    expect(yield* storeA.markRunBeforeDeadline(cancel, "cancelled", deadline)).toBe(false);
    expect((yield* storeA.getRun(first.runId))?.status).toBe("running");
    yield* expire(next.commandId);
    yield* claimSqlA.withTransaction(
      Effect.gen(function* () {
        expect(yield* storeA.markRunBeforeDeadline(next, "cancelled", deadline)).toBe(true);
        expect(yield* storeB.claim(1, "racing-cancel")).toEqual([]);
      }),
    );
    expect((yield* storeB.getRun(first.runId))?.status).toBe("cancelled");
  });

const assertStopOutsideTransaction = (
  fixture: PrivatePostgresClaimFixture,
  store: WorkflowStoreService,
  other: WorkflowStoreService,
) =>
  Effect.gen(function* () {
    const sql = fixture.inspectSql;
    const run = sql(fixture.tables.run),
      command = sql(fixture.tables.command);
    const id = "late-" + randomUUID();
    yield* store.enqueue({
      runId: id,
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: id,
      idempotencyKey: id,
      visibilityKey: id,
      payload: { value: id },
    });
    yield* sql`UPDATE ${run} SET created_at=date_trunc('milliseconds',now()-interval '11 minutes') WHERE run_id=${id}`;
    const [start] = yield* store.claim(1, "original");
    if (!start) return yield* Effect.die("expected original start");
    expect(yield* store.beginClaimedStart(start)).toBe(true);
    yield* sql`INSERT INTO ${command} (command_id,run_id,kind,payload,status,attempts,available_at,lease_token,created_at,updated_at)
 SELECT ${"cancel:" + id},run_id,'cancel','null'::jsonb,'pending',0,created_at,0,created_at,created_at FROM ${run} WHERE run_id=${id}`;
    const entered = yield* Deferred.make<void>(),
      release = yield* Deferred.make<void>(),
      done = yield* Deferred.make<void>();
    let calls = 0;
    const interrupt = Effect.uninterruptible(
      Effect.gen(function* () {
        calls++;
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        yield* Deferred.succeed(done, undefined);
      }),
    );
    const op = yield* Effect.forkChild(store.markAcceptedStart(start, interrupt));
    try {
      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"));
      // Check all three locks, then reuse the same one-connection pool as the caller.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          expect(
            yield* sql`SELECT run_id FROM ${run} WHERE run_id=${id} FOR UPDATE NOWAIT`,
          ).toHaveLength(1);
          expect(
            yield* sql`SELECT command_id FROM ${command} WHERE run_id=${id} FOR UPDATE NOWAIT`,
          ).toHaveLength(2);
        }),
      );
      expect((yield* store.getRun(id).pipe(Effect.timeout("1 second")))?.status).toBe("pending");
      if (!other.recoverLateStart) return yield* Effect.die("missing recovery");
      yield* other.recoverLateStart(() => interrupt);
      expect(calls).toBe(1);
      expect(yield* Deferred.isDone(done)).toBe(false);
      expect(yield* Fiber.join(op).pipe(Effect.timeout("7 seconds"))).toBe(false);
      expect(yield* Deferred.isDone(done)).toBe(false);
      yield* other.recoverLateStart(() => interrupt);
      expect(calls).toBe(1);
    } finally {
      yield* Deferred.succeed(release, undefined);
    }
    expect(yield* Fiber.join(op)).toBe(false);
    yield* Deferred.await(done);
    expect(calls).toBe(1);
  });

const makeState = (acceptedAt: number, runStatus: RunStatus): LifecycleSqlState => ({
  acceptedAt,
  deadline: acceptedAt + finalDeadlineAfterAcceptance,
  command: {
    commandId: "cancel:run-host016",
    runId: "run-host016",
    kind: "cancel",
    status: "pending",
    attempts: 0,
    maxAttempts: 3,
    leaseOwner: null,
    leaseToken: 0,
    leaseUntil: null,
    updatedAt: acceptedAt,
    availableAt: acceptedAt,
  },
  run: {
    runId: "run-host016",
    workflowName: TestWorkflow.name,
    definitionVersion: "1",
    executionId: "execution-host016",
    status: runStatus,
    result: null,
    error: null,
    createdAt: new Date(acceptedAt),
    updatedAt: new Date(acceptedAt + finalDeadlineAfterAcceptance - 1),
  },
  queries: [],
  claimQueries: 0,
  claimReturns: 0,
  runReadQueries: 0,
  runRowsReturned: 0,
  lateLeaseChecks: 0,
  leaseIdentityPredicateChecks: 0,
  staleLeaseChecks: 0,
  postDeadlineWrites: 0,
  lastClaimSql: undefined,
});

const makeRuntimeDispatcher = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const store = yield* makeWorkflowStore().pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const storeLayer = WorkflowStore.testLayer(store);
    const calls = { interrupt: 0, poll: 0 };
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () =>
        Effect.sync(() => {
          calls.interrupt++;
        }).pipe(Effect.andThen(Effect.die("post-deadline cancellation must not interrupt"))),
      poll: () =>
        Effect.sync(() => {
          calls.poll++;
        }).pipe(Effect.andThen(Effect.die("late acknowledgement must not poll a terminal child"))),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const executor = yield* Effect.gen(function* () {
      return yield* WorkflowCommandExecutor;
    }).pipe(Effect.provide(runtimeLayer));

    const dispatch = (execute: WorkflowCommandExecutorService["execute"] = executor.execute) =>
      dispatchWorkflowCommandBatch({
        workerId: "host016-test-dispatcher",
        batchSize: 1,
        concurrency: 1,
      }).pipe(
        Effect.provide(Layer.merge(storeLayer, WorkflowCommandExecutor.testLayer({ execute }))),
      );

    return { store, executor, dispatch, calls };
  });

const lateCommandGate =
  (
    entered: Deferred.Deferred<WorkflowCommand>,
    release: Deferred.Deferred<void>,
    execute: WorkflowCommandExecutorService["execute"],
  ): WorkflowCommandExecutorService["execute"] =>
  (command) =>
    Deferred.succeed(entered, command).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.andThen(execute(command)),
    );

describe("durable cancellation late acknowledgement", () => {
  it.effect("serializes concurrent cancellation claimers to one durable lease token", () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const state = makeState(acceptedAt, "running");
      const sql = yield* makeLifecycleSqlClient(state);
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );

      const claims = yield* Effect.all(
        [store.claim(1, "dispatcher-a"), store.claim(1, "dispatcher-b")],
        { concurrency: 2 },
      );

      expect(claims.flatMap((batch) => batch)).toHaveLength(1);
      expect(state.claimQueries).toBe(2);
      expect(state.claimReturns).toBe(1);
      expect(state.command.leaseToken).toBe(1);
      expect(state.lastClaimSql?.toLowerCase()).toContain("for update of command skip locked");
    }),
  );

  it.live.skipIf(!postgresFixtureEnabled)(
    "claims one command exactly once under row-lock contention with independent PostgreSQL sessions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makePrivatePostgresClaimFixture();
          yield* assertPrivatePostgresClaimConnectionsAreIndependent(fixture, fixture.port);
          const storeA = yield* makeWorkflowStore(fixture.options).pipe(
            Effect.provideService(SqlClient.SqlClient, fixture.claimSqlA),
          );
          const storeB = yield* makeWorkflowStore(fixture.options).pipe(
            Effect.provideService(SqlClient.SqlClient, fixture.claimSqlB),
          );
          const runId = `f083-${randomUUID()}`;
          const enqueued = yield* storeA.enqueue({
            runId,
            workflowName: TestWorkflow.name,
            definitionVersion: "1",
            executionId: `execution-${runId}`,
            idempotencyKey: `idempotency-${runId}`,
            visibilityKey: `private-${runId}`,
            payload: { value: "private PostgreSQL claim fixture" },
          });
          const commandId = `start:${enqueued.runId}`;
          yield* assertPostgresClaimsSkipTheHeldCommand({
            fixture,
            storeA,
            storeB,
            commandId,
          });
          yield* assertOnePostgresClaimHasADurableLease({
            fixture,
            storeA,
            storeB,
            runId: enqueued.runId,
            commandId,
          });
          yield* assertStopOutsideTransaction(fixture, storeA, storeB);
          yield* assertZeroCancellationWait(fixture, storeA, "expired");
          yield* assertZeroCancellationWait(fixture, storeA, "open");
        }),
      ),
    15_000,
  );

  it.effect("does not re-open a late read after a nonterminal pre-deadline claim", () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const state = makeState(acceptedAt, "running");
      const sql = yield* makeLifecycleSqlClient(state);
      const { dispatch, executor } = yield* makeRuntimeDispatcher(sql);
      const entered = yield* Deferred.make<WorkflowCommand>();
      const release = yield* Deferred.make<void>();

      yield* TestClock.adjust(Duration.millis(finalDeadlineAfterAcceptance - 1_000));
      const first = yield* Effect.forkChild(
        dispatch(lateCommandGate(entered, release, executor.execute)),
      );
      const claimed = yield* Deferred.await(entered);
      expect(claimed.attempts).toBe(1);
      expect(state.command.updatedAt).toBeLessThan(state.deadline);

      yield* TestClock.adjust(Duration.millis(1_001));
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(first)).toBe(1);

      const readsAfterFirstLateExecution = state.runReadQueries;
      expect(readsAfterFirstLateExecution).toBe(1);
      expect(state.command.status).toBe("delivering");
      expect(state.postDeadlineWrites).toBe(0);

      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      expect(state.command.leaseUntil).not.toBeNull();
      yield* TestClock.adjust(Duration.millis((state.command.leaseUntil ?? now) - now));

      expect(yield* dispatch()).toBe(0);
      expect(state.claimReturns).toBe(1);
      expect(state.runReadQueries).toBe(readsAfterFirstLateExecution);
      expect(state.command.attempts).toBe(1);
      expect(state.postDeadlineWrites).toBe(0);
    }),
  );

  it.effect("rejects a stale pre-deadline lease when current claim generation is checked", () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const state = makeState(acceptedAt, "running");
      const sql = yield* makeLifecycleSqlClient(state);
      const { dispatch, executor } = yield* makeRuntimeDispatcher(sql);
      const enteredOld = yield* Deferred.make<WorkflowCommand>();
      const releaseOld = yield* Deferred.make<void>();
      const enteredCurrent = yield* Deferred.make<WorkflowCommand>();
      const releaseCurrent = yield* Deferred.make<void>();

      yield* TestClock.adjust(Duration.millis(4 * 60_000 + 59_000));
      const oldFiber = yield* Effect.forkChild(
        dispatch(lateCommandGate(enteredOld, releaseOld, executor.execute)),
      );
      const oldClaim = yield* Deferred.await(enteredOld);
      expect(oldClaim.leaseToken).toBe(1);

      yield* TestClock.adjust(Duration.minutes(5));
      const currentFiber = yield* Effect.forkChild(
        dispatch(lateCommandGate(enteredCurrent, releaseCurrent, executor.execute)),
      );
      const currentClaim = yield* Deferred.await(enteredCurrent);
      expect(currentClaim.leaseToken).toBe(2);

      yield* TestClock.adjust(Duration.millis(1_001));
      yield* Deferred.succeed(releaseOld, undefined);
      yield* Deferred.succeed(releaseCurrent, undefined);
      yield* Effect.all([Fiber.join(oldFiber), Fiber.join(currentFiber)], { concurrency: 2 });

      expect(state.lateLeaseChecks).toBe(2);
      expect(state.leaseIdentityPredicateChecks).toBe(2);
      expect(state.staleLeaseChecks).toBe(1);
      expect(state.runRowsReturned).toBe(1);
      expect(state.postDeadlineWrites).toBe(0);

      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      expect(state.command.leaseUntil).not.toBeNull();
      yield* TestClock.adjust(Duration.millis((state.command.leaseUntil ?? now) - now));
      expect(yield* dispatch()).toBe(0);
      expect(state.claimReturns).toBe(2);
      expect(state.runRowsReturned).toBe(1);
    }),
  );

  it.effect("keeps a successful exact terminal acknowledgement read-only and non-reclaimable", () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const state = makeState(acceptedAt, "running");
      const sql = yield* makeLifecycleSqlClient(state);
      const { dispatch, executor, calls } = yield* makeRuntimeDispatcher(sql);
      const observed = yield* Deferred.make<Exit.Exit<void, unknown>>();
      const entered = yield* Deferred.make<WorkflowCommand>();
      const release = yield* Deferred.make<void>();

      yield* TestClock.adjust(Duration.millis(finalDeadlineAfterAcceptance - 1_000));
      const fiber = yield* Effect.forkChild(
        dispatch(
          lateCommandGate(entered, release, (c) =>
            executor.execute(c).pipe(Effect.onExit((exit) => Deferred.succeed(observed, exit))),
          ),
        ),
      );
      yield* Deferred.await(entered);
      state.run = {
        ...state.run,
        status: "succeeded",
        updatedAt: new Date(state.deadline - 1),
      };

      yield* TestClock.adjust(Duration.millis(1_001));
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(fiber)).toBe(1);
      expect(Exit.isSuccess(yield* Deferred.await(observed))).toBe(true);
      expect(calls).toEqual({ poll: 0, interrupt: 0 });
      expect(state.runRowsReturned).toBe(1);
      expect(state.postDeadlineWrites).toBe(0);

      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      expect(state.command.leaseUntil).not.toBeNull();
      yield* TestClock.adjust(Duration.millis((state.command.leaseUntil ?? now) - now));
      expect(yield* dispatch()).toBe(0);
      expect(state.claimReturns).toBe(1);
      expect(state.runReadQueries).toBe(1);
    }),
  );

  it.effect("allows one late check for a never-claimed command and no restart reissue", () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const state = makeState(acceptedAt, "running");
      const sql = yield* makeLifecycleSqlClient(state);
      const { dispatch, executor: initialExecutor, calls } = yield* makeRuntimeDispatcher(sql);
      const observed = yield* Deferred.make<Exit.Exit<void, unknown>>();
      yield* TestClock.adjust(Duration.millis(finalDeadlineAfterAcceptance + 1));
      expect(
        yield* dispatch((c) =>
          initialExecutor
            .execute(c)
            .pipe(Effect.onExit((exit) => Deferred.succeed(observed, exit))),
        ),
      ).toBe(1);
      const result = yield* Deferred.await(observed);
      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        const error = Option.getOrThrow(Cause.findErrorOption(result.cause));
        expect(error).toBeInstanceOf(WorkflowCancellationDeadlineExpired);
        expect(error).toMatchObject({ runId: state.command.runId });
      }
      expect(calls).toEqual({ interrupt: 0, poll: 0 });
      expect(state.claimReturns).toBe(1);
      expect(state.runReadQueries).toBe(1);
      expect(state.postDeadlineWrites).toBe(0);

      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      expect(state.command.leaseUntil).not.toBeNull();
      yield* TestClock.adjust(Duration.millis((state.command.leaseUntil ?? now) - now));

      const restartedStore = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const storeLayer = WorkflowStore.testLayer(restartedStore);
      const actualRuntimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
        Layer.provide(
          Layer.mock(WorkflowEngine.WorkflowEngine)({
            interrupt: () => Effect.die("late acknowledgement must not interrupt"),
            poll: () => Effect.die("late acknowledgement must not poll"),
          }),
        ),
        Layer.provide(storeLayer),
      );
      const executor = yield* Effect.gen(function* () {
        return yield* WorkflowCommandExecutor;
      }).pipe(Effect.provide(actualRuntimeLayer));
      const secondDispatch = dispatchWorkflowCommandBatch({
        workerId: "host016-test-dispatcher",
        batchSize: 1,
        concurrency: 1,
      }).pipe(
        Effect.provide(
          Layer.merge(storeLayer, WorkflowCommandExecutor.testLayer({ execute: executor.execute })),
        ),
      );
      expect(yield* secondDispatch).toBe(0);
      expect(state.claimReturns).toBe(1);
      expect(state.runReadQueries).toBe(1);
    }),
  );
});

const assertZeroCancellationWait = (
  fixture: PrivatePostgresClaimFixture,
  store: WorkflowStoreService,
  window: "expired" | "open",
) =>
  Effect.gen(function* () {
    const { lockerSql: locker, inspectSql: inspect, claimSqlB: writer, tables } = fixture;
    const id = randomUUID();
    yield* store.enqueue({
      runId: id,
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: id,
      idempotencyKey: id,
      visibilityKey: id,
      payload: null,
    });
    const pid = (yield* privatePostgresBackendIdentity(writer))[0]?.backend_pid;
    const blocker = (yield* privatePostgresBackendIdentity(locker))[0]?.backend_pid;
    const start = yield* Deferred.make<void>();
    const waiter = yield* Deferred.await(start).pipe(
      Effect.andThen(
        writer.unsafe(
          workflowCommandInsertSql(workflowTableNames(fixture.options.tablePrefix), true),
          ["cancel:" + id, "cancel", "null", null, 600000, id, id],
        ),
      ),
      Effect.forkChild,
    );
    yield* locker.withTransaction(
      Effect.gen(function* () {
        yield* locker`SELECT run_id FROM ${locker(tables.run)} WHERE run_id=${id} FOR UPDATE`;
        yield* Deferred.succeed(start, undefined);
        yield* inspect`SELECT ${blocker}::int=ANY(pg_blocking_pids(${pid}::int)) AS blocked`.pipe(
          Effect.repeat({
            until: (rows) => rows[0]?.blocked === true,
            schedule: Schedule.spaced("10 millis"),
          }),
          Effect.timeout("2 seconds"),
        );
        // After the PID check, this database instant is an upper bound on
        // any pre-lock sample. Keep PostgreSQL precision across the round trip.
        const [sample] = yield* locker`SELECT clock_timestamp()::text AS stamp,
          created_at+interval '10 minutes'>clock_timestamp() AS open
          FROM ${locker(tables.run)} WHERE run_id=${id}`;
        expect(sample?.open).toBe(true);
        const offset = window === "expired" ? 10 : 9;
        yield* locker`UPDATE ${locker(tables.run)}
          SET created_at=clock_timestamp()-${offset}*interval '1 minute' WHERE run_id=${id}`;
        const [bounds] = yield* locker`SELECT
          ${sample?.stamp}::timestamptz < created_at+interval '10 minutes' AS before_cutoff,
          clock_timestamp() > created_at+interval '10 minutes' AS expired
          FROM ${locker(tables.run)} WHERE run_id=${id}`;
        expect(bounds).toEqual({ before_cutoff: true, expired: window === "expired" });
      }),
    );
    const inserted = window === "open";
    expect(yield* Fiber.join(waiter)).toEqual([{ run_exists: true, inserted }]);
    const commands = yield* inspect`SELECT command_id,kind FROM ${inspect(tables.command)}
      WHERE run_id=${id} ORDER BY kind`;
    const startRow = { command_id: "start:" + id, kind: "start" };
    expect(commands).toEqual(
      inserted ? [{ command_id: "cancel:" + id, kind: "cancel" }, startRow] : [startRow],
    );
  });
