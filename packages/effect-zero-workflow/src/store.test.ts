import { Workflow, WorkflowEngine } from "effect/unstable/workflow";
import { dispatchWorkflowCommandBatch } from "./dispatcher";
import { workflowRuntimeLayer, workflowRuntimeCommandExecutorLayer } from "./runtime";
import * as PgClient from "@effect/sql-pg/PgClient";
import { PGlite } from "@electric-sql/pglite";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
  Stream,
} from "effect";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { TestClock } from "effect/testing";
import { describe, expect, it, layer } from "@effect/vitest";
import {
  enqueueWorkflowInTransaction,
  isTerminalWorkflowRunStatus,
  isWorkflowCommandLeaseCurrent,
  initializeWorkflowStoreTables,
  makeWorkflowStore,
  WorkflowStore,
  workflowRunCursorFrom,
  workflowTableNames,
  workflowTableNamesForOptions,
  type EnqueueWorkflowCommand,
  type EnqueuedWorkflow,
  type EnqueueWorkflow,
  type WorkflowCommand,
  type WorkflowEnqueueTransaction,
  type WorkflowReconciliationCancellation,
  type WorkflowReconciliationSnapshot,
  type WorkflowRun,
  type WorkflowRunCursor,
} from "./store";

const input: EnqueueWorkflow = {
  runId: "invocation-1",
  workflowName: "example",
  definitionVersion: "v1",
  executionId: "execution-1",
  idempotencyKey: "key-1",
  visibilityKey: "workspace-1",
  payload: { value: 1 },
};

const cancelLease = (acceptedAtEpochMs: number): WorkflowCommand => ({
  commandId: "cancel:run-1",
  runId: "run-1",
  workflowName: "example.v1",
  definitionVersion: "1",
  executionId: "execution-1",
  kind: "cancel",
  status: "delivering",
  payload: null,
  attempts: 1,
  maxAttempts: 1,
  leaseOwner: "worker-1",
  leaseToken: 1,
  acceptedAtEpochMs,
});
const lockRow = (query: string) =>
  isRunLockQuery(query) ||
  (query.trimStart().startsWith("SELECT command_id") && query.includes("FOR UPDATE"));

const reconciliationRun: WorkflowRun = {
  runId: "run-1",
  workflowName: "example",
  definitionVersion: "v1",
  executionId: "execution-1",
  status: "running",
  result: null,
  error: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

const reconciliationSnapshot = (
  run: WorkflowRun,
  cancellation?: WorkflowReconciliationCancellation,
): WorkflowReconciliationSnapshot => {
  if (Predicate.isUndefined(run.createdAt))
    throw new Error("Test reconciliation run needs createdAt");
  return { run: { ...run, createdAt: run.createdAt }, cancellation };
};

const requireWorkflowStoreFixtureValue = <A>(value: A | undefined, reason: string) =>
  value === undefined ? Effect.die(reason) : Effect.succeed(value);

const recordingSqlClient = () => {
  const queries: Array<string> = [];
  const sql = Object.assign(
    ((strings: TemplateStringsArray | string, ...values: ReadonlyArray<unknown>) => {
      if (typeof strings === "string") {
        return strings;
      }

      const query = strings.reduce(
        (current, chunk, index) =>
          `${current}${chunk}${index < values.length ? String(values[index]) : ""}`,
        "",
      );
      if (query.includes("SELECT")) {
        queries.push(query);
        return Effect.succeed([]);
      }
      return query;
    }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as SqlClient.SqlClient /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
    { in: (values: ReadonlyArray<unknown>) => `(${values.join(",")})` },
  );
  return { queries, sql };
};

const makeTestSqlClient = (
  rowsForQuery: (query: string) => ReadonlyArray<Record<string, unknown>>,
) =>
  Effect.gen(function* () {
    const queries: Array<string> = [];
    const execute: Connection["execute"] = (query) =>
      Effect.sync(() => {
        queries.push(query);
        return rowsForQuery(query);
      });
    const connection: Connection = {
      execute,
      executeRaw: (query, parameters) => execute(query, parameters, undefined),
      executeUnprepared: execute,
      executeValues: () => Effect.succeed([]),
      executeStream: () => Stream.empty,
    };
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    return { queries, sql };
  });

const makeEffectfulTestSqlClient = (
  executeQuery: (query: string) => Effect.Effect<ReadonlyArray<Record<string, unknown>>>,
) =>
  Effect.gen(function* () {
    const queries: Array<string> = [];
    const execute: Connection["execute"] = (query) => {
      queries.push(query);
      return executeQuery(query);
    };
    const connection: Connection = {
      execute,
      executeRaw: (query, parameters) => execute(query, parameters, undefined),
      executeUnprepared: execute,
      executeValues: () => Effect.succeed([]),
      executeStream: () => Stream.empty,
    };
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    return { queries, sql };
  });

const acquirePGliteSqlClient = () =>
  Effect.gen(function* () {
    const database = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create("memory://")),
      (client) => Effect.promise(() => client.close()),
    );
    const execute: Connection["execute"] = (query, parameters, transformRows) =>
      Effect.promise(async () => {
        const result = await database.query<Record<string, unknown>>(query, Array.from(parameters));
        return transformRows === undefined ? result.rows : transformRows(result.rows);
      });
    const connection: Connection = {
      execute,
      executeRaw: (query, parameters) =>
        Effect.promise(() => database.query(query, Array.from(parameters))),
      executeUnprepared: execute,
      executeValues: (query, parameters) =>
        Effect.promise(async () => {
          const result = await database.query<Record<string, unknown>>(
            query,
            Array.from(parameters),
          );
          return result.rows.map((row) => Object.values(row));
        }),
      executeStream: () => Stream.empty,
    };
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: PgClient.makeCompiler(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    return { database, sql };
  });

const isRunLockQuery = (query: string) => {
  const normalized = query.toLowerCase().replaceAll(String.fromCharCode(34), "");
  return (
    normalized.includes("select run_id from workflow_run") && normalized.includes("for update")
  );
};

describe("workflow enqueue transaction", () => {
  it.effect("returns at the caller deadline when transaction acquisition is uninterruptible", () =>
    Effect.gen(function* () {
      const cleaned = yield* Deferred.make<void>();
      const acquisitionStarted = yield* Deferred.make<void>();
      const releaseAcquisition = yield* Deferred.make<void>();
      const queries: Array<string> = [];
      let blockAcquisition = false;
      const execute: Connection["execute"] = (query) =>
        Effect.sync(() => {
          queries.push(query);
          return lockRow(query) || (query.includes("UPDATE") && query.includes("workflow_run"))
            ? [{ run_id: "run-1" }]
            : [];
        });
      const connection: Connection = {
        execute,
        executeRaw: (query, parameters) => execute(query, parameters, undefined),
        executeUnprepared: execute,
        executeValues: () => Effect.succeed([]),
        executeStream: () => Stream.empty,
      };
      const sql = yield* SqlClient.make({
        acquirer: Effect.suspend(() =>
          blockAcquisition
            ? Effect.addFinalizer(() => Deferred.succeed(cleaned, undefined)).pipe(
                Effect.andThen(Deferred.succeed(acquisitionStarted, undefined)),
                Effect.andThen(Effect.uninterruptible(Deferred.await(releaseAcquisition))),
                Effect.as(connection),
              )
            : Effect.succeed(connection),
        ),
        compiler: Statement.makeCompilerSqlite(),
        spanAttributes: [],
      }).pipe(Effect.provide(Reactivity.layer));
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const deadline = now + Duration.toMillis(Duration.seconds(1));
      expect(
        yield* store.markRunBeforeDeadline(cancelLease(now), "succeeded", deadline, undefined),
      ).toBe(true);
      queries.length = 0;
      blockAcquisition = true;

      const operation = yield* store
        .markRunBeforeDeadline(cancelLease(now), "succeeded", deadline, undefined)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(acquisitionStarted);
      yield* TestClock.adjust(Duration.seconds(1));
      expect(yield* Fiber.join(operation)).toBe(false);

      // The caller has returned. Let the uninterruptible pool wait finish and
      // verify that the detached transaction never reaches its mutation.
      yield* Deferred.succeed(releaseAcquisition, undefined);
      yield* Deferred.await(cleaned);
      expect(
        queries.some((query) => query.includes("UPDATE") && query.includes("workflow_run")),
      ).toBe(false);
    }),
  );

  it("normalizes and validates workflow table prefixes", () => {
    expect(workflowTableNames()).toEqual({
      command: "workflow_command",
      run: "workflow_run",
    });
    expect(workflowTableNames("sheet_db")).toEqual({
      command: "sheet_db_workflow_command",
      run: "sheet_db_workflow_run",
    });
    expect(workflowTableNames("sheet_db___")).toEqual(workflowTableNames("sheet_db"));
    expect(() => workflowTableNames("sheet-db")).toThrow();
    expect(() => workflowTableNames("a".repeat(47))).toThrow();
    expect(
      `${workflowTableNamesForOptions({ runTablePrefix: "a".repeat(46) }).run}_uq`,
    ).toHaveLength(62);
  });

  it.effect("initializes only the exact owned run and command tables", () =>
    Effect.gen(function* () {
      const options = {
        commandTablePrefix: "wf_owned_command",
        runTablePrefix: "wf_owned_run",
      };
      const tables = workflowTableNamesForOptions(options);
      const columns = [
        ...[
          "run_id",
          "workflow_name",
          "contract_identity",
          "contract_wire_version",
          "canonical_input_hash",
          "definition_version",
          "execution_id",
          "idempotency_key",
          "visibility_key",
          "principal",
          "actor_provenance",
          "input",
          "status",
          "result",
          "error",
          "max_attempts",
          "run_after",
          "started_at",
          "completed_at",
          "created_at",
          "updated_at",
        ].map((column_name) => ({ table_name: tables.run, column_name })),
        ...[
          "command_id",
          "run_id",
          "kind",
          "payload",
          "status",
          "attempts",
          "available_at",
          "lease_owner",
          "lease_token",
          "lease_until",
          "delivered_at",
          "last_error",
          "created_at",
          "updated_at",
        ].map((column_name) => ({ table_name: tables.command, column_name })),
      ];
      const client = yield* makeTestSqlClient((query) => {
        if (query.includes("to_regclass('workflow_store_migrations')"))
          return [{ table_name: null }];
        if (query.includes("FROM pg_class AS index_relation"))
          return [
            {
              relationKind: "i",
              accessMethod: "btree",
              indexedTableOid: "1",
              selectedTableOid: "1",
              isUnique: true,
              isImmediate: true,
              isValid: true,
              isReady: true,
              hasNoPredicate: true,
              hasNoExpressions: true,
              keyCount: 2,
              attributeCount: 2,
              // PostgreSQL's name[] comes back as a raw array literal from pg;
              // text[] is parsed into string[] by the driver.
              keyColumns: query.includes("column_attribute.attname::text")
                ? ["workflow_name", "idempotency_key"]
                : "{workflow_name,idempotency_key}",
            },
          ];
        if (query.includes("AS usable")) return [{ usable: true }];
        if (query.includes("FROM pg_index i")) return [];
        if (query.includes("to_regclass")) return [{ run_table: null, command_table: null }];
        if (query.includes("FROM workflow_store_migrations")) return [];
        if (query.includes("information_schema.columns")) return columns;
        return [];
      });
      yield* initializeWorkflowStoreTables(options).pipe(
        Effect.provideService(SqlClient.SqlClient, client.sql),
      );
      expect(client.queries.some((query) => query.includes(tables.run))).toBe(true);
      expect(client.queries.some((query) => query.includes(tables.command))).toBe(true);
      expect(client.queries.some((query) => query.includes("column_attribute.attname::text"))).toBe(
        true,
      );
      expect(client.queries.some((query) => query.includes("PUBLICATION"))).toBe(false);
      expect(client.queries.some((query) => query.includes("CREATE DATABASE"))).toBe(false);
    }),
  );

  it.effect(
    "binds idempotency to the selected run table despite a legacy sibling index",
    () =>
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* Effect.promise(() =>
          database.exec(`
          CREATE SCHEMA workflow_idempotency_scope;
          SET search_path TO workflow_idempotency_scope, public;
          CREATE TABLE legacy_workflow_run_sibling (
            workflow_name text NOT NULL,
            idempotency_key text NOT NULL
          );
          CREATE UNIQUE INDEX workflow_run_workflow_idempotency_idx
            ON legacy_workflow_run_sibling (workflow_name, idempotency_key);
        `),
        );

        const options = { commandTablePrefix: "tenant_commands", runTablePrefix: "tenant_runs" };
        const tables = workflowTableNamesForOptions(options);
        const indexName = `${tables.run}_uq`;
        yield* initializeWorkflowStoreTables(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* Effect.promise(() => database.exec(`DROP INDEX ${indexName}`));
        yield* initializeWorkflowStoreTables(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* initializeWorkflowStoreTables(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );

        const selectedIndexes = yield* Effect.promise(() =>
          database.query<Record<string, unknown>>(
            `SELECT table_relation.relname AS table_name,
              index_relation.relname AS index_name,
              workflow_index.indisunique AS is_unique,
              workflow_index.indisvalid AS is_valid,
              workflow_index.indisready AS is_ready,
              array_agg(attribute.attname ORDER BY index_key.ordinality) AS key_columns
            FROM pg_class AS index_relation
            JOIN pg_index AS workflow_index ON workflow_index.indexrelid=index_relation.oid
            JOIN pg_class AS table_relation ON table_relation.oid=workflow_index.indrelid
            JOIN LATERAL unnest(workflow_index.indkey) WITH ORDINALITY AS index_key(attnum, ordinality)
              ON index_key.ordinality <= workflow_index.indnkeyatts
            JOIN pg_attribute AS attribute
              ON attribute.attrelid=table_relation.oid AND attribute.attnum=index_key.attnum
            WHERE index_relation.relnamespace=current_schema()::regnamespace
              AND index_relation.relname=$1
            GROUP BY table_relation.relname, index_relation.relname,
              workflow_index.indisunique, workflow_index.indisvalid, workflow_index.indisready`,
            [indexName],
          ),
        );
        expect(selectedIndexes.rows).toHaveLength(1);
        expect(selectedIndexes.rows[0]).toMatchObject({
          table_name: tables.run,
          index_name: indexName,
          is_unique: true,
          is_valid: true,
          is_ready: true,
          key_columns: ["workflow_name", "idempotency_key"],
        });
        const legacySiblingIndex = yield* Effect.promise(() =>
          database.query<Record<string, unknown>>(
            `SELECT tablename FROM pg_indexes
            WHERE schemaname=current_schema()
              AND indexname='workflow_run_workflow_idempotency_idx'`,
          ),
        );
        expect(legacySiblingIndex.rows[0]?.tablename).toBe("legacy_workflow_run_sibling");

        const store = yield* makeWorkflowStore(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const first = yield* store.enqueue(input);
        const replay = yield* store.enqueue(input);
        expect(replay).toEqual(first);
        const rows = yield* Effect.promise(() =>
          database.query<Record<string, unknown>>(
            `SELECT count(*)::integer AS count FROM ${tables.run}
            WHERE workflow_name=$1 AND idempotency_key=$2`,
            [input.workflowName, input.idempotencyKey],
          ),
        );
        expect(rows.rows[0]?.count).toBe(1);

        yield* Effect.promise(() =>
          database.exec(`
          CREATE SCHEMA workflow_legacy_scope;
          SET search_path TO workflow_legacy_scope, public;
        `),
        );
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* Effect.promise(() =>
          database.exec(
            "ALTER INDEX workflow_run_uq RENAME TO workflow_run_workflow_idempotency_idx",
          ),
        );
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const legacyIndexState = yield* Effect.promise(() =>
          database.query<Record<string, unknown>>(
            `SELECT to_regclass('workflow_run_workflow_idempotency_idx')::text AS legacy_index,
              to_regclass('workflow_run_uq')::text AS generated_index`,
          ),
        );
        expect(legacyIndexState.rows[0]?.legacy_index).toBe(
          "workflow_run_workflow_idempotency_idx",
        );
        expect(legacyIndexState.rows[0]?.generated_index).toBeNull();
      }),
    15_000,
  );

  it.effect(
    "fails closed on a generated index-name collision and duplicate legacy keys",
    () =>
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* Effect.promise(() =>
          database.exec(`
          CREATE SCHEMA workflow_index_collision;
          SET search_path TO workflow_index_collision, public;
          CREATE TABLE sibling_workflow_run (
            workflow_name text NOT NULL,
            idempotency_key text NOT NULL
          );
          CREATE UNIQUE INDEX tenant_runs_workflow_run_uq
            ON sibling_workflow_run (workflow_name, idempotency_key);
        `),
        );
        const collidingOptions = {
          commandTablePrefix: "tenant_commands",
          runTablePrefix: "tenant_runs",
        };
        const collision = yield* Effect.exit(
          initializeWorkflowStoreTables(collidingOptions).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          ),
        );
        expect(Exit.isFailure(collision)).toBe(true);
        const collisionState = yield* Effect.promise(() =>
          database.query<Record<string, unknown>>(
            `SELECT to_regclass('tenant_runs_workflow_run')::text AS selected_run,
              to_regclass('tenant_runs_workflow_run_uq')::text AS colliding_index`,
          ),
        );
        expect(collisionState.rows[0]?.selected_run).toBeNull();
        expect(collisionState.rows[0]?.colliding_index).toBe("tenant_runs_workflow_run_uq");

        const duplicateDatabase = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, duplicateDatabase.sql),
        );
        const defaultIndexName = `${workflowTableNames().run}_uq`;
        yield* Effect.promise(() =>
          duplicateDatabase.database.exec(`DROP INDEX ${defaultIndexName}`),
        );
        yield* Effect.promise(() =>
          duplicateDatabase.database.query(
            `INSERT INTO workflow_run (
              run_id, workflow_name, definition_version, execution_id, idempotency_key,
              visibility_key, input, status, max_attempts, run_after, created_at, updated_at
            ) VALUES
              ('duplicate-a', 'example', 'v1', 'execution-a', 'duplicate-key', 'workspace',
               '{}'::jsonb, 'pending', 10, clock_timestamp(), clock_timestamp(), clock_timestamp()),
              ('duplicate-b', 'example', 'v1', 'execution-b', 'duplicate-key', 'workspace',
               '{}'::jsonb, 'pending', 10, clock_timestamp(), clock_timestamp(), clock_timestamp())`,
          ),
        );
        const duplicateInitialization = yield* Effect.exit(
          initializeWorkflowStoreTables().pipe(
            Effect.provideService(SqlClient.SqlClient, duplicateDatabase.sql),
          ),
        );
        expect(Exit.isFailure(duplicateInitialization)).toBe(true);
        const preserved = yield* Effect.promise(() =>
          duplicateDatabase.database.query<Record<string, unknown>>(
            `SELECT count(*)::integer AS count FROM workflow_run WHERE idempotency_key='duplicate-key'`,
          ),
        );
        expect(preserved.rows[0]?.count).toBe(2);
      }),
    15_000,
  );

  it.live(
    "reads only an exact owner-bound durable enqueue for await replay",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { database, sql } = yield* acquirePGliteSqlClient();
          yield* initializeWorkflowStoreTables().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const store = yield* makeWorkflowStore().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const exactPayload = {
            invocationId: "owned-checkin-run",
            input: {
              workspaceId: "workspace-1",
              conversationName: "main",
              hour: 3,
              admittedTarget: {
                spreadsheetId: "sheet-1",
                source: {
                  kind: "legacy",
                  binding: {
                    status: "bound",
                    expectedTitle: "Main",
                    spreadsheetId: "sheet-1",
                    sheetId: 1,
                  },
                },
              },
            },
            principal: { kind: "service", serviceId: "auto-checkin", oauthClientId: "runner-a" },
          } as const;
          const exactInput: EnqueueWorkflow = {
            runId: "owned-checkin-run",
            workflowName: "checkins.open",
            definitionVersion: "v1",
            executionId: "owned-checkin-execution",
            idempotencyKey: "owned-checkin-execution",
            visibilityKey: "owner-key-a",
            principal: { kind: "service", serviceId: "auto-checkin", oauthClientId: "runner-a" },
            payload: exactPayload,
            maxAttempts: 7,
          };
          const accepted = yield* store.enqueue(exactInput);
          const scheduled = {
            ...exactInput,
            runAfter: new Date("2026-01-02T00:00:00Z"),
            runId: "scheduled",
            executionId: "scheduled",
            idempotencyKey: "scheduled",
          };
          yield* store.enqueue(scheduled);
          expect(yield* store.getRunForEnqueueReplay(scheduled)).toBeDefined();
          expect(
            yield* store.getRunForEnqueueReplay({ ...scheduled, runAfter: undefined }),
          ).toBeDefined();
          const changedSchedule = { ...exactInput, runAfter: new Date(0) };
          expect(yield* store.getRunForEnqueueReplay(changedSchedule)).toBeUndefined();
          expect(Exit.isFailure(yield* Effect.exit(store.enqueue(changedSchedule)))).toBe(true);
          const exact = yield* store.getRunForEnqueueReplay(exactInput);
          expect(exact).toMatchObject({
            runId: exactInput.runId,
            workflowName: exactInput.workflowName,
            definitionVersion: exactInput.definitionVersion,
            executionId: exactInput.executionId,
            createdAt: accepted.createdAt,
          });
          expect(exact).not.toHaveProperty("payload");
          expect(exact).not.toHaveProperty("principal");

          const mismatchedEnqueues: ReadonlyArray<EnqueueWorkflow> = [
            { ...exactInput, runId: "another-run" },
            { ...exactInput, workflowName: "foreign.workflow" },
            { ...exactInput, definitionVersion: "v2" },
            { ...exactInput, executionId: "another-execution" },
            { ...exactInput, idempotencyKey: "another-key" },
            { ...exactInput, visibilityKey: "owner-key-b" },
            {
              ...exactInput,
              principal: { kind: "service", serviceId: "other-service", oauthClientId: "runner-b" },
            },
            {
              ...exactInput,
              payload: {
                ...exactPayload,
                input: {
                  ...exactPayload.input,
                  admittedTarget: {
                    spreadsheetId: "sheet-2",
                    source: exactPayload.input.admittedTarget.source,
                  },
                },
              },
            },
            { ...exactInput, maxAttempts: 8 },
          ];
          for (const mismatch of mismatchedEnqueues)
            expect(yield* store.getRunForEnqueueReplay(mismatch)).toBeUndefined();

          const tables = workflowTableNames();
          yield* Effect.promise(() =>
            database.query(`UPDATE ${tables.command} SET payload=$1::jsonb WHERE command_id=$2`, [
              JSON.stringify({ admittedTarget: "different" }),
              `start:${exactInput.runId}`,
            ]),
          );
          expect(yield* store.getRunForEnqueueReplay(exactInput)).toBeUndefined();
        }),
      ),
    15_000,
  );

  it.effect(
    "pages reconciliation runs with the exact PostgreSQL timestamp and stable run id tie-breaker",
    () =>
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const runIds = ["run-a", "run-b", "run-c"];
        for (const runId of runIds) {
          yield* store.enqueue({ ...input, runId, executionId: runId, idempotencyKey: runId });
        }
        yield* Effect.promise(() =>
          database.query(
            `UPDATE workflow_run SET status='running', updated_at = CASE run_id
              WHEN 'run-a' THEN '2026-11-30 12:00:00.000101+00'::timestamptz
              WHEN 'run-b' THEN '2026-11-30 12:00:00.000456+00'::timestamptz
              WHEN 'run-c' THEN '2026-11-30 12:00:00.000456+00'::timestamptz
            END
            WHERE run_id IN ('run-a', 'run-b', 'run-c')`,
          ),
        );

        const legacyCursor: WorkflowRunCursor = {
          runId: "run-a",
          updatedAt: new Date("2026-11-30T12:00:00.000Z"),
        };
        expect(legacyCursor.updatedAt).toBeInstanceOf(Date);

        const seen: Array<WorkflowRun> = [];
        let cursor: WorkflowRunCursor | undefined;
        for (let pageNumber = 0; pageNumber < 4; pageNumber++) {
          const page = yield* store.listRuns("running", 1, cursor);
          const run = page[0];
          if (Predicate.isUndefined(run)) break;
          seen.push(run);
          cursor = workflowRunCursorFrom(run);
        }
        expect(seen.map((run) => run.runId)).toEqual(runIds);
        expect(new Set(seen.map((run) => run.updatedAt.getTime())).size).toBe(1);
        expect(seen.map((run) => workflowRunCursorFrom(run).updatedAtExact)).toEqual([
          "2026-11-30 12:00:00.000101",
          "2026-11-30 12:00:00.000456",
          "2026-11-30 12:00:00.000456",
        ]);
        expect(yield* store.listRuns("running", 1, cursor)).toEqual([]);
      }),
  );

  it("recognizes terminal workflow run statuses", () => {
    expect(isTerminalWorkflowRunStatus("pending")).toBe(false);
    expect(isTerminalWorkflowRunStatus("running")).toBe(false);
    expect(isTerminalWorkflowRunStatus("succeeded")).toBe(true);
    expect(isTerminalWorkflowRunStatus("failed")).toBe(true);
    expect(isTerminalWorkflowRunStatus("cancelled")).toBe(true);
  });

  it.effect("keeps an accepted run nonterminal when its cancel command permanently fails", () =>
    Effect.gen(function* () {
      const command: WorkflowCommand = {
        commandId: "cancel:run-1",
        runId: "run-1",
        workflowName: "example.v1",
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "cancel",
        payload: { acceptedAtEpochMs: 1_767_225_600_000 },
        status: "delivering",
        attempts: 3,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 1,
      };
      const recorder = yield* makeTestSqlClient((query) =>
        query.includes("UPDATE") && query.includes("workflow_command")
          ? [{ command_id: command.commandId }]
          : [],
      );
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      expect(yield* store.failCommand(command, { message: "termination not proved" })).toBe(true);
      expect(
        recorder.queries.filter(
          (query) => query.includes("UPDATE") && query.includes("workflow_command"),
        ),
      ).toHaveLength(1);
      expect(
        recorder.queries.some(
          (query) => query.includes("UPDATE") && query.includes("workflow_run"),
        ),
      ).toBe(false);
    }),
  );

  it.effect(
    "keeps failed event and resume commands nonterminal while a cancellation is active",
    () =>
      Effect.gen(function* () {
        for (const kind of ["event", "resume"] as const) {
          let runUpdates = 0;
          const command: WorkflowCommand = {
            commandId: `${kind}:run-1`,
            runId: "run-1",
            workflowName: "example.v1",
            definitionVersion: "1",
            executionId: "execution-1",
            kind,
            payload: null,
            status: "delivering",
            attempts: 3,
            maxAttempts: 3,
            leaseOwner: "worker-1",
            leaseToken: 1,
          };
          const recorder = yield* makeTestSqlClient((query) => {
            if (query.includes("UPDATE") && query.includes("workflow_command"))
              return [{ command_id: command.commandId }];
            if (isRunLockQuery(query)) return [{ run_id: command.runId }];
            if (query.includes("SELECT command_id") && query.includes("cancel"))
              return [{ command_id: "cancel:run-1" }];
            if (query.includes("UPDATE") && query.includes("workflow_run")) {
              runUpdates += 1;
              return [{ run_id: command.runId }];
            }
            return [];
          });
          const store = yield* makeWorkflowStore().pipe(
            Effect.provideService(SqlClient.SqlClient, recorder.sql),
          );

          expect(yield* store.failCommand(command, { message: `${kind} failed` })).toBe(true);
          expect(runUpdates).toBe(0);
          expect(recorder.queries.some((query) => isRunLockQuery(query))).toBe(true);
          expect(recorder.queries.some((query) => query.includes("kind='cancel'"))).toBe(true);
        }
      }),
  );

  it.effect("still terminalizes failed event and resume commands when no cancellation exists", () =>
    Effect.gen(function* () {
      for (const kind of ["event", "resume"] as const) {
        let runUpdates = 0;
        const command: WorkflowCommand = {
          commandId: `${kind}:run-1`,
          runId: "run-1",
          workflowName: "example.v1",
          definitionVersion: "1",
          executionId: "execution-1",
          kind,
          payload: null,
          status: "delivering",
          attempts: 3,
          maxAttempts: 3,
          leaseOwner: "worker-1",
          leaseToken: 1,
        };
        const recorder = yield* makeTestSqlClient((query) => {
          if (query.includes("UPDATE") && query.includes("workflow_command"))
            return [{ command_id: command.commandId }];
          if (isRunLockQuery(query)) return [{ run_id: command.runId }];
          if (query.includes("SELECT command_id") && query.includes("cancel")) return [];
          if (query.includes("UPDATE") && query.includes("workflow_run")) {
            runUpdates += 1;
            return [{ run_id: command.runId }];
          }
          return [];
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );

        expect(yield* store.failCommand(command, { message: `${kind} failed` })).toBe(true);
        expect(runUpdates).toBe(1);
        expect(recorder.queries.some((query) => isRunLockQuery(query))).toBe(true);
      }
    }),
  );

  it.effect("keeps every non-cancelled durable cancellation intent as a start-claim fence", () =>
    Effect.gen(function* () {
      const recorder = yield* makeTestSqlClient(() => []);
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      expect(yield* store.hasCancellationRequest("run-1")).toBe(false);
      const claim = yield* store.claim(10, "worker-1");

      expect(claim).toEqual([]);
      expect(
        recorder.queries.some((query) => query.includes("cancellation.status <> 'cancelled'")),
      ).toBe(true);
      expect(recorder.queries.some((query) => query.includes("kind='cancel'"))).toBe(true);
      const claimQuery = recorder.queries.find((query) => query.includes("WITH claimable"));
      expect(claimQuery).toContain("claimable_run.created_at");
      expect(claimQuery).toContain("command.updated_at <");
      expect(claimQuery).toMatch(/command\.attempts\s*=\s*0/);
      expect(claimQuery).toContain("claimable_run.completed_at IS NOT NULL");
      expect(claimQuery).toContain("claimable_run.completed_at <= claimable_run.created_at");
      expect(claimQuery).toContain("clock_timestamp() <");
      expect(claimQuery).toContain("INTERVAL '1 millisecond'");
      expect(claimQuery).toContain('AS "acceptedAtEpochMs"');
    }),
  );

  it.effect(
    "serializes cancellation enqueue on the accepted run and refuses it after the fence",
    () =>
      Effect.gen(function* () {
        const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const cancellation: EnqueueWorkflowCommand = {
          commandId: "cancel:run-1",
          runId: "run-1",
          kind: "cancel",
          payload: { acceptedAtEpochMs },
        };
        const beforeDeadline = yield* makeTestSqlClient((query) => {
          if (isRunLockQuery(query)) return [{ run_id: "run-1" }];
          if (
            query
              .toLowerCase()
              .replaceAll(String.fromCharCode(34), "")
              .includes("select run_id from workflow_run") &&
            query.toLowerCase().includes("clock_timestamp() <= created_at")
          )
            return [{ run_id: "run-1" }];
          if (query.includes("INSERT") && query.includes("workflow_command"))
            return [{ command_id: cancellation.commandId }];
          return [];
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, beforeDeadline.sql),
        );
        yield* store.enqueueCommand(cancellation);
        const lockIndex = beforeDeadline.queries.findIndex((query) => isRunLockQuery(query));
        const insertIndex = beforeDeadline.queries.findIndex(
          (query) => query.includes("INSERT") && query.includes("workflow_command"),
        );
        expect(lockIndex).toBeGreaterThanOrEqual(0);
        expect(insertIndex).toBeGreaterThan(lockIndex);
        expect(beforeDeadline.queries[lockIndex]).toContain("clock_timestamp() <= created_at");
        const postLockCheckIndex = beforeDeadline.queries.findIndex(
          (query, index) =>
            index > lockIndex &&
            !query.toLowerCase().includes("for update") &&
            query
              .toLowerCase()
              .replaceAll(String.fromCharCode(34), "")
              .includes("select run_id from workflow_run") &&
            query.toLowerCase().includes("clock_timestamp() <= created_at"),
        );
        expect(postLockCheckIndex).toBeGreaterThan(lockIndex);
        expect(insertIndex).toBeGreaterThan(postLockCheckIndex);
        expect(beforeDeadline.queries[insertIndex]).toContain(
          "admission.admitted_at <= created_at",
        );
        expect(beforeDeadline.queries[insertIndex]?.match(/clock_timestamp\(\)/g)).toHaveLength(1);

        let lateInsertAttempts = 0;
        let runLockAttempts = 0;
        let replay = false;
        const afterDeadline = yield* makeTestSqlClient((query) => {
          if (replay && query.includes("payloadMatches"))
            return [{ runId: cancellation.runId, kind: "cancel", payloadMatches: true }];
          if (isRunLockQuery(query)) {
            runLockAttempts++;
            return [{ run_id: "run-1" }];
          }
          if (
            query
              .toLowerCase()
              .replaceAll(String.fromCharCode(34), "")
              .includes("select run_id from workflow_run") &&
            query.toLowerCase().includes("clock_timestamp() <= created_at")
          )
            return [];
          if (query.includes("INSERT") && query.includes("workflow_command")) {
            lateInsertAttempts++;
            return [{ command_id: cancellation.commandId }];
          }
          return [];
        });
        const lateStore = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, afterDeadline.sql),
        );
        const late = yield* Effect.exit(lateStore.enqueueCommand(cancellation));
        expect(Exit.isFailure(late)).toBe(true);
        expect(runLockAttempts).toBe(1);
        expect(lateInsertAttempts).toBe(0);
        replay = true;
        yield* lateStore.enqueueCommand(cancellation);
        expect(lateInsertAttempts).toBe(0);
      }),
  );

  it.effect("does not open recurring engine-poll work after a cancellation deadline", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const deadline = now - Duration.toMillis(Duration.seconds(1));
      const run = {
        ...reconciliationRun,
        createdAt: new Date(deadline - Duration.toMillis(Duration.minutes(10))),
      };
      const recorder = yield* makeTestSqlClient((query) =>
        query.includes("SELECT") && query.includes("workflow_run")
          ? [
              {
                runId: run.runId,
                workflowName: run.workflowName,
                definitionVersion: run.definitionVersion,
                executionId: run.executionId,
                status: run.status,
                result: null,
                error: null,
                createdAt: run.createdAt,
                updatedAt: run.updatedAt,
                cancellationDeadline: new Date(deadline),
              },
            ]
          : [],
      );
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      const runs = yield* store.listRuns("running", 10);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.runId).toBe(run.runId);
      expect(runs[0]?.cancellationDeadline?.getTime()).toBe(deadline);
      const query = recorder.queries.find((statement) => statement.includes("workflow_run"));
      expect(query).toContain("cancellationDeadline");
      expect(query).not.toContain("AND NOT EXISTS");
      expect(query).not.toContain("clock_timestamp() >= run.created_at");
    }),
  );

  it.effect("suppresses only a matching start command that has never been claimed", () =>
    Effect.gen(function* () {
      const recorder = yield* makeTestSqlClient((query) => {
        if (lockRow(query)) return [{ run_id: "run-1" }];
        if (query.includes("UPDATE") && query.includes("workflow_command"))
          return [{ command_id: "start:run-1" }];
        if (query.includes("UPDATE") && query.includes("workflow_run"))
          return [{ run_id: "run-1" }];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      expect(
        yield* store.suppressUnclaimedStart({
          command: cancelLease(Date.UTC(2026, 0, 1)),
          runId: "run-1",
          workflowName: "example.v1",
          definitionVersion: "1",
          executionId: "execution-1",
          acceptedAtEpochMs: Date.UTC(2026, 0, 1),
          deadlineEpochMs: Date.UTC(2026, 0, 1, 0, 10),
        }),
      ).toBe(true);
      const update = recorder.queries.find(
        (query) => query.trimStart().startsWith("UPDATE") && query.includes("workflow_command"),
      );
      const runUpdate = recorder.queries.find(
        (query) => query.trimStart().startsWith("UPDATE ") && query.includes("workflow_run"),
      );
      expect(update).toContain("status='pending' AND attempts=0");
      expect(update).toContain("run.workflow_name=");
      expect(update).toContain("run.created_at=");
      expect(runUpdate).toContain("SET status='cancelled'");
      expect(runUpdate).toContain("created_at=");
      expect(runUpdate).toContain("workflow_name=");
      expect(runUpdate).toContain("definition_version=");
      expect(runUpdate).toContain("execution_id=");
      expect(runUpdate).toContain("clock_timestamp() <");
      expect(
        recorder.queries.some((query) => query.includes("set_config('statement_timeout'")),
      ).toBe(true);
    }),
  );

  it.effect(
    "does not commit start suppression unless the exact run can be terminalized atomically",
    () =>
      Effect.gen(function* () {
        const recorder = yield* makeTestSqlClient((query) =>
          lockRow(query) || (query.includes("UPDATE") && query.includes("workflow_command"))
            ? [{ command_id: "start:run-1" }]
            : [],
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );

        const suppressed = yield* store.suppressUnclaimedStart({
          command: cancelLease(Date.UTC(2026, 0, 1)),
          runId: "run-1",
          workflowName: "example.v1",
          definitionVersion: "1",
          executionId: "execution-1",
          acceptedAtEpochMs: Date.UTC(2026, 0, 1),
          deadlineEpochMs: Date.UTC(2026, 0, 1, 0, 10),
        });

        expect(suppressed).toBe(false);
        expect(
          recorder.queries.some(
            (query) => query.trimStart().startsWith("UPDATE") && query.includes("workflow_command"),
          ),
        ).toBe(true);
        expect(
          recorder.queries.some(
            (query) => query.includes("UPDATE") && query.includes("workflow_run"),
          ),
        ).toBe(true);
        const transactionStatements = recorder.queries.filter((query) =>
          /^(BEGIN|COMMIT|ROLLBACK)$/i.test(query.trim()),
        );
        expect(transactionStatements).toEqual(["BEGIN", "ROLLBACK"]);
        const beginIndex = recorder.queries.indexOf("BEGIN");
        const rollbackIndex = recorder.queries.indexOf("ROLLBACK");
        expect(beginIndex).toBeGreaterThanOrEqual(0);
        expect(rollbackIndex).toBeGreaterThan(beginIndex);
        expect(
          recorder.queries.findIndex(
            (query) => query.trimStart().startsWith("UPDATE") && query.includes("workflow_command"),
          ),
        ).toBeGreaterThan(beginIndex);
        expect(
          recorder.queries.findIndex(
            (query) => query.includes("UPDATE") && query.includes("workflow_run"),
          ),
        ).toBeLessThan(rollbackIndex);
      }),
  );

  it.effect("records claimed-start suppression proof only for the exact first lease", () =>
    Effect.gen(function* () {
      const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const command: WorkflowCommand = {
        commandId: "start:run-1",
        runId: "run-1",
        workflowName: "example.v1",
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "start",
        payload: { value: "accepted" },
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 7,
        acceptedAtEpochMs,
      };
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: "run-1" }];
        if (query.includes("UPDATE") && query.includes("workflow_run"))
          return [{ run_id: "run-1" }];
        if (query.includes("SELECT") && query.includes("kind='cancel'"))
          return [{ command_id: "cancel:run-1" }];
        if (query.includes("UPDATE") && query.includes("workflow_command"))
          return [{ command_id: "start:run-1" }];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      expect(yield* store.suppressClaimedStart(command)).toBe(true);
      const runTerminalization = recorder.queries.find(
        (query) =>
          query.includes("UPDATE") &&
          query.includes("workflow_run") &&
          query.includes("status='cancelled'"),
      );
      const startSuppression = recorder.queries.find(
        (query) =>
          query.includes("UPDATE") &&
          query.includes("workflow_command") &&
          query.includes("status='cancelled'"),
      );
      expect(runTerminalization).toContain("created_at=");
      expect(runTerminalization).toContain("status='pending'");
      expect(runTerminalization).toContain("clock_timestamp() <=");
      expect(startSuppression).toContain("attempts=1");
      expect(startSuppression).toContain("lease_owner=");
      expect(startSuppression).toContain("lease_token=");
      expect(startSuppression).toContain("cancellation.status <> 'cancelled'");
    }),
  );

  it.effect("serializes the claimed engine-call boundary with cancellation enqueue", () =>
    Effect.gen(function* () {
      const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      let cancellationPending = false;
      const command: WorkflowCommand = {
        commandId: "start:run-1",
        runId: "run-1",
        workflowName: "example.v1",
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "start",
        payload: { value: "accepted" },
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 7,
        acceptedAtEpochMs,
      };
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: "run-1" }];
        if (query.includes("SET last_error=")) return [{ command_id: "start:run-1" }];
        if (
          query.includes("SELECT") &&
          query.includes("workflow_command") &&
          query.includes("kind='start'")
        )
          return [{ command_id: "start:run-1" }];
        if (query.includes("SELECT") && query.includes("kind='cancel'")) {
          return cancellationPending ? [{ command_id: "cancel:run-1" }] : [];
        }
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      expect(yield* store.beginClaimedStart(command)).toBe(true);
      cancellationPending = true;
      expect(yield* store.beginClaimedStart(command)).toBe(false);
      const claimedCheck = recorder.queries.find(
        (query) => query.includes("SELECT") && query.includes("kind='start'"),
      );
      expect(claimedCheck).toMatch(/attempts\s*=/);
      expect(claimedCheck).toContain("lease_owner");
      expect(claimedCheck).toContain("lease_token");
      expect(
        recorder.queries.some((query) => isRunLockQuery(query) && query.includes("created_at")),
      ).toBe(true);
    }),
  );

  it.effect("keeps late accepted-start writes behind the original cancellation deadline", () =>
    Effect.gen(function* () {
      const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      let runStatusWrites = 0;
      let expired = false;
      const recorder = yield* makeTestSqlClient((query) => {
        if (query.includes("stop-pending"))
          return [
            {
              command_id: "start:run-1",
              workflow_name: "example.v1",
              execution_id: "execution-1",
              definition_version: "1",
            },
          ];
        if (query.includes("AS expired")) return [{ command_id: "cancel:run-1", expired }];
        if (lockRow(query)) return [{ run_id: "run-1" }];
        if (query.includes("UPDATE") && query.includes("workflow_run")) {
          if (/set\s+status\s*=\s*'running'/i.test(query)) runStatusWrites += 1;
          return [{ run_id: "run-1" }];
        }
        // The accepted-start UPDATE has a cancellation subquery. Match the
        // UPDATE first so its RETURNING row is not mistaken for that read.
        if (query.includes("SELECT") && query.includes("kind='cancel'"))
          return [{ command_id: "cancel:run-1" }];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );
      const command: WorkflowCommand = {
        commandId: "start:run-1",
        runId: "run-1",
        workflowName: "example.v1",
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "start",
        payload: { value: "accepted" },
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 7,
        acceptedAtEpochMs,
      };

      expect(yield* store.markAcceptedStart(command)).toBe(true);
      expect(runStatusWrites).toBe(1);
      const acceptedUpdate = recorder.queries.find(
        (query) => query.includes("UPDATE") && /set\s+status\s*=\s*'running'/i.test(query),
      );
      expect(acceptedUpdate).toContain("start_command.lease_owner=");
      expect(acceptedUpdate).toContain("start_command.lease_token=");
      expect(acceptedUpdate).toContain("clock_timestamp() <=");

      yield* TestClock.adjust(Duration.minutes(10));
      expect(yield* store.markAcceptedStart(command)).toBe(true);
      yield* TestClock.adjust(Duration.millis(1));
      expired = true;
      let refusals = 0;
      const acceptedAfterFence = yield* store.markAcceptedStart(
        command,
        Effect.sync(() => {
          refusals++;
        }),
      );
      expect(refusals).toBe(1);
      expect(acceptedAfterFence).toBe(false);
      expect(runStatusWrites).toBe(2);
    }),
  );

  it.effect("returns the immutable run acceptance with each claimed command", () =>
    Effect.gen(function* () {
      const acceptedAtEpochMs = Date.UTC(2026, 0, 1);
      const recorder = yield* makeTestSqlClient((query) =>
        query.includes("WITH claimable")
          ? [
              {
                commandId: "cancel:run-1",
                runId: "run-1",
                workflowName: "example.v1",
                definitionVersion: "v1",
                executionId: "execution-1",
                kind: "cancel",
                payload: null,
                status: "delivering",
                attempts: 1,
                maxAttempts: 3,
                leaseOwner: "worker-1",
                leaseToken: 1,
                acceptedAtEpochMs,
              },
            ]
          : [],
      );
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      const [claimed] = yield* store.claim(1, "worker-1");

      expect(claimed?.acceptedAtEpochMs).toBe(acceptedAtEpochMs);
    }),
  );

  it.effect(
    "bounds terminal run persistence with both a statement timeout and an absolute SQL deadline",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const deadline = now + Duration.toMillis(Duration.seconds(30));
        const recorder = yield* makeTestSqlClient((query) =>
          lockRow(query) || (query.includes("UPDATE") && query.includes("workflow_run"))
            ? [{ run_id: "run-1" }]
            : [],
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );

        const result = yield* store.markRunBeforeDeadline(cancelLease(now), "cancelled", deadline);
        expect(result).toBe(true);
        expect(
          recorder.queries.some((query) => query.includes("set_config('statement_timeout'")),
        ).toBe(true);
        const update = recorder.queries.find(
          (query) => query.trimStart().startsWith("UPDATE") && query.includes("workflow_run"),
        );
        expect(update).toContain("clock_timestamp() <=");
        expect(update).toContain("RETURNING run_id");
      }),
  );

  it.effect(
    "guards normal reconciliation writes with exact identity and current cancellation state",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const operationDeadline = now + Duration.toMillis(Duration.seconds(30));
        const recorder = yield* makeTestSqlClient((query) =>
          isRunLockQuery(query) || (query.includes("UPDATE") && query.includes("workflow_run"))
            ? [{ run_id: "run-1" }]
            : [],
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );

        expect(
          yield* store.markRunFromReconciliation(
            reconciliationSnapshot(reconciliationRun),
            "succeeded",
            operationDeadline,
            { result: { ok: true } },
          ),
        ).toBe(true);
        const update = recorder.queries.find(
          (query) => /^\s*UPDATE\s/iu.test(query) && query.includes("workflow_run"),
        );
        expect(update).toContain("clock_timestamp() <=");
        expect(update).toContain("workflow_name");
        expect(update).toContain("NOT EXISTS");
        expect(update).not.toMatch(/\bNOW\(\)/iu);
      }),
  );

  it.effect("refreshes the cancellation and lease identity after a stale run-list snapshot", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const run = { ...reconciliationRun, createdAt: new Date(now) };
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: "run-1" }];
        if (query.includes("SELECT") && query.includes("workflow_run"))
          return [
            {
              runId: run.runId,
              workflowName: run.workflowName,
              definitionVersion: run.definitionVersion,
              executionId: run.executionId,
              status: "running",
              result: null,
              error: null,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              cancellationDeadline: null,
            },
          ];
        if (query.includes("SELECT") && query.includes("workflow_command"))
          return [
            {
              commandId: "cancel:run-1",
              attempts: 2,
              leaseOwner: "worker-2",
              leaseToken: 3,
              payloadJson: JSON.stringify({ acceptedAtEpochMs: now }),
              legacyNullPayload: false,
            },
          ];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );
      const snapshot = yield* store.getRunForReconciliation(
        run,
        now + Duration.toMillis(Duration.seconds(5)),
      );

      expect(snapshot?.run).toMatchObject({
        runId: run.runId,
        workflowName: run.workflowName,
        definitionVersion: run.definitionVersion,
        executionId: run.executionId,
        createdAt: run.createdAt,
      });
      expect(snapshot?.run.cancellationDeadline?.getTime()).toBe(
        now + Duration.toMillis(Duration.minutes(10)),
      );
      expect(snapshot?.cancellation).toEqual({
        commandId: "cancel:run-1",
        attempts: 2,
        leaseOwner: "worker-2",
        leaseToken: 3,
        acceptedAtEpochMs: now,
        payloadJson: JSON.stringify({ acceptedAtEpochMs: now }),
        legacyNullPayload: false,
      });
      const lockIndex = recorder.queries.findIndex((query) => isRunLockQuery(query));
      const runReadIndex = recorder.queries.findIndex(
        (query, index) =>
          index > lockIndex && query.includes("SELECT") && query.includes("workflow_run"),
      );
      const cancellationReadIndex = recorder.queries.findIndex(
        (query, index) =>
          index > runReadIndex && query.includes("SELECT") && query.includes("workflow_command"),
      );
      expect(lockIndex).toBeGreaterThanOrEqual(0);
      expect(runReadIndex).toBeGreaterThan(lockIndex);
      expect(cancellationReadIndex).toBeGreaterThan(runReadIndex);
    }),
  );

  it.effect("reconstructs accepted time for legacy SQL and JSON null-payload cancellations", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const run = { ...reconciliationRun, createdAt: new Date(now) };
      const deadline = now + Duration.toMillis(Duration.seconds(30));

      for (const payloadJson of [null, "null"] as const) {
        const cancellationRow = {
          commandId: "cancel:run-1",
          attempts: 2,
          leaseOwner: "worker-2",
          leaseToken: 3,
          payloadJson,
          legacyNullPayload: true,
        };
        const recorder = yield* makeTestSqlClient((query) => {
          if (isRunLockQuery(query)) return [{ run_id: run.runId }];
          if (query.includes("UPDATE") && query.includes("workflow_run"))
            return [{ run_id: run.runId }];
          if (query.includes("SELECT") && query.includes("workflow_run"))
            return [
              {
                runId: run.runId,
                workflowName: run.workflowName,
                definitionVersion: run.definitionVersion,
                executionId: run.executionId,
                status: "running",
                result: null,
                error: null,
                createdAt: run.createdAt,
                updatedAt: run.updatedAt,
                cancellationDeadline: null,
              },
            ];
          if (query.includes("SELECT") && query.includes("workflow_command"))
            return [cancellationRow];
          return [];
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );
        const snapshot = yield* store.getRunForReconciliation(run, deadline);
        if (snapshot === undefined) return yield* Effect.die("Expected exact legacy snapshot");

        expect(snapshot.cancellation).toEqual({
          commandId: cancellationRow.commandId,
          attempts: cancellationRow.attempts,
          leaseOwner: cancellationRow.leaseOwner,
          leaseToken: cancellationRow.leaseToken,
          acceptedAtEpochMs: now,
          payloadJson,
          legacyNullPayload: true,
        });
        expect(
          yield* store.markRunFromReconciliation(snapshot, "succeeded", deadline, {
            result: { ok: true },
          }),
        ).toBe(true);
        const runUpdate = recorder.queries.find(
          (query) => query.trimStart().startsWith("UPDATE ") && query.includes("workflow_run"),
        );
        expect(runUpdate).toContain(
          payloadJson === null ? "cancellation.payload IS NULL" : "cancellation.payload::text=",
        );
        expect(runUpdate).toContain("created_at");
        expect(runUpdate).toContain("clock_timestamp() <=");
      }
    }),
  );

  it.effect("keeps malformed durable cancellation metadata invalid", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const run = { ...reconciliationRun, createdAt: new Date(now) };
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: run.runId }];
        if (query.includes("SELECT") && query.includes("workflow_run"))
          return [
            {
              runId: run.runId,
              workflowName: run.workflowName,
              definitionVersion: run.definitionVersion,
              executionId: run.executionId,
              status: "running",
              result: null,
              error: null,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              cancellationDeadline: null,
            },
          ];
        if (query.includes("SELECT") && query.includes("workflow_command"))
          return [
            {
              commandId: "cancel:run-1",
              attempts: 1.5,
              leaseOwner: "worker-1",
              leaseToken: 1,
              payloadJson: JSON.stringify({ reason: "operator request" }),
              legacyNullPayload: false,
            },
          ];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      expect(
        yield* store.getRunForReconciliation(run, now + Duration.toMillis(Duration.seconds(5))),
      ).toBeUndefined();
    }),
  );

  it.live(
    "roundtrips public cancellation JSON and reconciles from durable run acceptance time",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { database, sql } = yield* acquirePGliteSqlClient();
          yield* initializeWorkflowStoreTables().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const store = yield* makeWorkflowStore().pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const tables = workflowTableNames();
          const deadline = Date.now() + Duration.toMillis(Duration.seconds(30));
          const insertRun = (runId: string) =>
            Effect.gen(function* () {
              yield* store.enqueue({ ...input, runId, executionId: runId, idempotencyKey: runId });
              const run = yield* requireWorkflowStoreFixtureValue(
                yield* store.getRun(runId),
                "PGlite fixture workflow run was not readable",
              );
              const createdAt = yield* requireWorkflowStoreFixtureValue(
                run.createdAt,
                "PGlite fixture workflow run creation time was not readable",
              );
              return { run, createdAt };
            });
          const insertCancellation = (runId: string, payloadJson: string) =>
            Effect.promise(() =>
              database.query(
                `INSERT INTO ${tables.command} (
                command_id, run_id, kind, payload, status, attempts, available_at,
                lease_token, created_at, updated_at
              ) VALUES ($1, $2, 'cancel', $3::jsonb, 'pending', 0,
                clock_timestamp(), 0, clock_timestamp(), clock_timestamp())`,
                [`cancel:${runId}`, runId, payloadJson],
              ),
            );

          const publicCancellationRun = yield* insertRun("run-cancellation-public-payload");
          const startClaim = yield* requireWorkflowStoreFixtureValue(
            (yield* store.claim(1, "start-worker"))[0],
            "Expected claimed workflow start",
          );
          expect(startClaim.kind).toBe("start");
          expect(startClaim.acceptedAtEpochMs).toBe(publicCancellationRun.createdAt.getTime());
          expect(yield* store.beginClaimedStart(startClaim)).toBe(true);
          expect(yield* store.markAcceptedStart(startClaim)).toBe(true);
          expect(yield* store.markCommandDelivered(startClaim)).toBe(true);

          const callerPayload = {
            reason: "operator request",
            acceptedAtEpochMs:
              publicCancellationRun.createdAt.getTime() + Duration.toMillis(Duration.minutes(1)),
          };
          yield* store.enqueueCommand({
            commandId: `cancel:${publicCancellationRun.run.runId}`,
            runId: publicCancellationRun.run.runId,
            kind: "cancel",
            payload: callerPayload,
          });
          const cancellationClaim = yield* requireWorkflowStoreFixtureValue(
            (yield* store.claim(1, "cancel-worker"))[0],
            "Expected claimed public cancellation",
          );
          expect(cancellationClaim.kind).toBe("cancel");
          expect(cancellationClaim.payload).toEqual(callerPayload);
          expect(cancellationClaim.acceptedAtEpochMs).toBe(
            publicCancellationRun.createdAt.getTime(),
          );

          const runningPublicRun = yield* requireWorkflowStoreFixtureValue(
            yield* store.getRun(publicCancellationRun.run.runId),
            "Expected accepted public workflow run",
          );
          const publicSnapshot = yield* requireWorkflowStoreFixtureValue(
            yield* store.getRunForReconciliation(runningPublicRun, deadline),
            "Expected public cancellation reconciliation snapshot",
          );
          const publicCancellation = yield* requireWorkflowStoreFixtureValue(
            publicSnapshot.cancellation,
            "Expected public cancellation reconciliation row",
          );
          expect(publicCancellation).toMatchObject({
            commandId: cancellationClaim.commandId,
            acceptedAtEpochMs: publicCancellationRun.createdAt.getTime(),
            legacyNullPayload: false,
          });
          const publicPayloadText = yield* Effect.promise(() =>
            database.query<{ payload_text: string }>(
              `SELECT payload::text AS payload_text
              FROM ${tables.command} WHERE command_id=$1`,
              [cancellationClaim.commandId],
            ),
          );
          expect(publicCancellation.payloadJson).toBe(publicPayloadText.rows[0]?.payload_text);
          const currentPublicSnapshot = yield* store.getRunForReconciliation(
            runningPublicRun,
            deadline,
          );
          expect(currentPublicSnapshot?.run.status).toBe(runningPublicRun.status);
          expect(currentPublicSnapshot?.cancellation).toEqual(publicSnapshot.cancellation);
          expect(
            yield* store.markRunFromReconciliation(
              publicSnapshot,
              "cancelled",
              deadline,
              undefined,
            ),
          ).toBe(true);
          expect((yield* store.getRun(publicCancellationRun.run.runId))?.status).toBe("cancelled");
          expect(yield* store.hasCancellationRequest(publicCancellationRun.run.runId)).toBe(true);

          const absent = yield* insertRun("run-cancellation-absent");
          const absentSnapshot = yield* store.getRunForReconciliation(absent.run, deadline);
          expect(absentSnapshot).toBeDefined();
          expect(absentSnapshot?.cancellation).toBeUndefined();

          const legacyEnvelope = yield* insertRun("run-cancellation-legacy-envelope");
          const legacyEnvelopePayload = {
            acceptedAtEpochMs: legacyEnvelope.createdAt.getTime(),
          };
          yield* insertCancellation(
            legacyEnvelope.run.runId,
            JSON.stringify(legacyEnvelopePayload),
          );
          const legacyEnvelopeSnapshot = yield* store.getRunForReconciliation(
            legacyEnvelope.run,
            deadline,
          );
          expect(legacyEnvelopeSnapshot?.cancellation).toMatchObject({
            commandId: "cancel:" + legacyEnvelope.run.runId,
            acceptedAtEpochMs: legacyEnvelope.createdAt.getTime(),
            legacyNullPayload: false,
          });
          expect(legacyEnvelopeSnapshot?.cancellation?.payloadJson).toContain("acceptedAtEpochMs");

          const jsonNull = yield* insertRun("run-cancellation-json-null");
          yield* insertCancellation(jsonNull.run.runId, "null");
          const jsonNullSnapshot = yield* store.getRunForReconciliation(jsonNull.run, deadline);
          expect(jsonNullSnapshot?.cancellation).toMatchObject({
            commandId: "cancel:" + jsonNull.run.runId,
            acceptedAtEpochMs: jsonNull.createdAt.getTime(),
            payloadJson: "null",
            legacyNullPayload: true,
          });
        }),
      ),
  );

  it.effect("rejects a legacy cancellation encoding change after reconciliation observation", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const run = { ...reconciliationRun, createdAt: new Date(now) };
      let legacyNullPayload = true;
      let payloadJson: string | null = "null";
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: run.runId }];
        if (query.includes("SELECT") && query.includes("workflow_run"))
          return [
            {
              runId: run.runId,
              workflowName: run.workflowName,
              definitionVersion: run.definitionVersion,
              executionId: run.executionId,
              status: "running",
              result: null,
              error: null,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              cancellationDeadline: null,
            },
          ];
        if (query.includes("SELECT") && query.includes("workflow_command"))
          return [
            {
              commandId: "cancel:run-1",
              attempts: 1,
              leaseOwner: "worker-1",
              leaseToken: 1,
              payloadJson,
              legacyNullPayload,
            },
          ];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );
      const deadline = now + Duration.toMillis(Duration.seconds(30));
      const snapshot = yield* store.getRunForReconciliation(run, deadline);
      if (snapshot === undefined) return yield* Effect.die("Expected exact legacy snapshot");

      legacyNullPayload = false;
      payloadJson = JSON.stringify({ reason: "replacement payload" });
      expect(
        yield* store.markRunFromReconciliation(snapshot, "succeeded", deadline, {
          result: { ok: true },
        }),
      ).toBe(false);
      expect(
        recorder.queries.some(
          (query) => query.trimStart().startsWith("UPDATE ") && query.includes("workflow_run"),
        ),
      ).toBe(false);
    }),
  );

  it.effect("rejects a cancellation that appears after an absent reconciliation snapshot", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const run = { ...reconciliationRun, createdAt: new Date(now) };
      let cancellationReads = 0;
      const cancellationRow = {
        commandId: "cancel:run-1",
        attempts: 1,
        leaseOwner: "worker-1",
        leaseToken: 1,
        payloadJson: JSON.stringify({ reason: "operator request" }),
        legacyNullPayload: false,
      };
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: run.runId }];
        if (query.includes("SELECT") && query.includes("workflow_run"))
          return [
            {
              runId: run.runId,
              workflowName: run.workflowName,
              definitionVersion: run.definitionVersion,
              executionId: run.executionId,
              status: "running",
              result: null,
              error: null,
              createdAt: run.createdAt,
              updatedAt: run.updatedAt,
              cancellationDeadline: null,
            },
          ];
        if (query.includes("SELECT") && query.includes("workflow_command")) {
          cancellationReads++;
          return cancellationReads === 1 ? [] : [cancellationRow];
        }
        if (query.includes("UPDATE") && query.includes("workflow_run"))
          return [{ run_id: run.runId }];
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );
      const deadline = now + Duration.toMillis(Duration.seconds(30));
      const snapshot = yield* store.getRunForReconciliation(run, deadline);
      if (snapshot === undefined)
        return yield* Effect.die("Expected an absent cancellation snapshot");
      expect(snapshot.cancellation).toBeUndefined();
      expect(
        yield* store.markRunFromReconciliation(snapshot, "succeeded", deadline, {
          result: { ok: true },
        }),
      ).toBe(false);
      expect(cancellationReads).toBe(2);
      expect(
        recorder.queries.some(
          (query) => query.trimStart().startsWith("UPDATE ") && query.includes("workflow_run"),
        ),
      ).toBe(false);
    }),
  );

  it.effect(
    "fails closed when any present cancellation identity field changes after observation",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const run = { ...reconciliationRun, createdAt: new Date(now) };
        const original = {
          commandId: "cancel:run-1",
          attempts: 1,
          leaseOwner: "worker-1",
          leaseToken: 1,
          payloadJson: JSON.stringify({ reason: "operator request" }),
          legacyNullPayload: false,
        };
        const changedIdentities = [
          { commandId: "cancel:other-run" },
          { attempts: 2 },
          { leaseOwner: "worker-2" },
          { leaseToken: 2 },
          { payloadJson: JSON.stringify({ reason: "replacement payload" }) },
          {
            payloadJson: "null",
            legacyNullPayload: true,
          },
        ];

        for (const change of changedIdentities) {
          let cancellationReads = 0;
          const current = { ...original, ...change };
          const recorder = yield* makeTestSqlClient((query) => {
            if (isRunLockQuery(query)) return [{ run_id: run.runId }];
            if (query.includes("SELECT") && query.includes("workflow_run"))
              return [
                {
                  runId: run.runId,
                  workflowName: run.workflowName,
                  definitionVersion: run.definitionVersion,
                  executionId: run.executionId,
                  status: "running",
                  result: null,
                  error: null,
                  createdAt: run.createdAt,
                  updatedAt: run.updatedAt,
                  cancellationDeadline: null,
                },
              ];
            if (query.includes("SELECT") && query.includes("workflow_command")) {
              cancellationReads++;
              return [cancellationReads === 1 ? original : current];
            }
            if (query.includes("UPDATE") && query.includes("workflow_run"))
              return [{ run_id: run.runId }];
            return [];
          });
          const store = yield* makeWorkflowStore().pipe(
            Effect.provideService(SqlClient.SqlClient, recorder.sql),
          );
          const deadline = now + Duration.toMillis(Duration.seconds(30));
          const snapshot = yield* store.getRunForReconciliation(run, deadline);
          if (snapshot === undefined)
            return yield* Effect.die("Expected a present cancellation snapshot");
          expect(
            yield* store.markRunFromReconciliation(snapshot, "succeeded", deadline, {
              result: { ok: true },
            }),
          ).toBe(false);
          expect(
            recorder.queries.some(
              (query) => query.trimStart().startsWith("UPDATE ") && query.includes("workflow_run"),
            ),
          ).toBe(false);
        }
      }),
  );

  it.effect(
    "persists a completion only when the snapshot matches the current cancellation identity",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const deadline = now + Duration.toMillis(Duration.seconds(30));
        const run = { ...reconciliationRun, createdAt: new Date(now) };
        const observedCancellation: WorkflowReconciliationCancellation = {
          commandId: "cancel:run-1",
          attempts: 1,
          leaseOwner: "worker-1",
          leaseToken: 1,
          acceptedAtEpochMs: now,
          payloadJson: JSON.stringify({ reason: "operator request" }),
          legacyNullPayload: false,
        };
        const recorder = yield* makeTestSqlClient((query) => {
          if (isRunLockQuery(query)) return [{ run_id: "run-1" }];
          if (query.includes("SELECT") && query.includes("workflow_command"))
            return [
              {
                commandId: "cancel:run-1",
                attempts: 1,
                leaseOwner: "worker-1",
                leaseToken: 1,
                payloadJson: JSON.stringify({ reason: "operator request" }),
                legacyNullPayload: false,
              },
            ];
          if (query.includes("UPDATE") && query.includes("workflow_run"))
            return [{ run_id: "run-1" }];
          return [];
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );

        expect(
          yield* store.markRunFromReconciliation(
            reconciliationSnapshot(run, observedCancellation),
            "succeeded",
            deadline,
            undefined,
          ),
        ).toBe(true);

        const reconciliationUpdate = recorder.queries.find(
          (query) => query.trimStart().startsWith("UPDATE ") && query.includes("workflow_run"),
        );
        expect(reconciliationUpdate).toContain("cancellation.payload::text=");
        expect(reconciliationUpdate).not.toContain("payload ->> 'acceptedAtEpochMs'");

        expect(
          recorder.queries.some((query) => query.includes("set_config('statement_timeout'")),
        ).toBe(true);
        const lockIndex = recorder.queries.findIndex((query) => isRunLockQuery(query));
        const cancellationIndex = recorder.queries.findIndex(
          (query, index) =>
            index > lockIndex && query.includes("SELECT") && query.includes("workflow_command"),
        );
        const updateIndex = recorder.queries.findIndex(
          (query) => /^\s*UPDATE\s/iu.test(query) && query.includes("workflow_run"),
        );
        expect(lockIndex).toBeGreaterThanOrEqual(0);
        expect(cancellationIndex).toBeGreaterThan(lockIndex);
        expect(updateIndex).toBeGreaterThan(cancellationIndex);
        const update = recorder.queries[updateIndex];
        expect(update).toContain("clock_timestamp()");
        expect(update).toContain("created_at");
        expect(update).toContain("command_id");
        expect(update).toContain("attempts");
        expect(update).toContain("lease_owner");
        expect(update).toContain("lease_token");
        expect(update).not.toMatch(/\bNOW\(\)/iu);
      }),
  );

  it.effect("does not persist from an observation with a replaced cancellation lease", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const run = { ...reconciliationRun, createdAt: new Date(now) };
      const observedCancellation: WorkflowReconciliationCancellation = {
        commandId: "cancel:run-1",
        attempts: 1,
        leaseOwner: "worker-1",
        leaseToken: 1,
        acceptedAtEpochMs: now,
        payloadJson: JSON.stringify({ reason: "operator request" }),
        legacyNullPayload: false,
      };
      let updates = 0;
      const recorder = yield* makeTestSqlClient((query) => {
        if (isRunLockQuery(query)) return [{ run_id: "run-1" }];
        if (query.includes("SELECT") && query.includes("workflow_command"))
          return [
            {
              commandId: "cancel:run-1",
              attempts: 2,
              leaseOwner: "worker-2",
              leaseToken: 2,
              payloadJson: JSON.stringify({ reason: "operator request" }),
              legacyNullPayload: false,
            },
          ];
        if (/^\s*UPDATE\s/iu.test(query) && query.includes("workflow_run")) {
          updates += 1;
          return [{ run_id: "run-1" }];
        }
        return [];
      });
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      const persisted = yield* store.markRunFromReconciliation(
        reconciliationSnapshot(run, observedCancellation),
        "succeeded",
        now + Duration.toMillis(Duration.seconds(30)),
        { result: { ok: true } },
      );

      expect(persisted).toBe(false);
      expect(updates).toBe(0);
    }),
  );

  it.effect(
    "bounds reconciliation persistence when its snapshot has no cancellation deadline",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const deadline = now + Duration.toMillis(Duration.seconds(5));
        const run = { ...reconciliationRun, createdAt: new Date(now) };
        const operationStarted = yield* Deferred.make<void>();
        const releaseOperation = yield* Deferred.make<void>();
        let completedRunUpdateCount = 0;
        const recorder = yield* makeEffectfulTestSqlClient((query) => {
          if (isRunLockQuery(query)) {
            return Deferred.succeed(operationStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseOperation)),
              Effect.as([{ run_id: "run-1" }]),
            );
          }
          if (/^\s*SELECT\s/iu.test(query) && query.includes("workflow_command"))
            return Effect.succeed([]);
          if (query.includes("UPDATE") && query.includes("workflow_run")) {
            completedRunUpdateCount += 1;
            return Effect.succeed([{ run_id: "run-1" }]);
          }
          return Effect.succeed([]);
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );
        const pending = yield* Effect.timeoutOption(
          store.markRunFromReconciliation(
            reconciliationSnapshot(run),
            "succeeded",
            deadline,
            undefined,
          ),
          Duration.seconds(7),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        yield* Deferred.await(operationStarted);
        yield* TestClock.adjust(Duration.seconds(7));
        const result = yield* Fiber.join(pending);
        yield* Deferred.succeed(releaseOperation, undefined);
        yield* Effect.yieldNow;

        expect(result).toEqual(Option.some(false));
        expect(completedRunUpdateCount).toBe(0);
        expect(
          recorder.queries.some((query) => query.includes("set_config('statement_timeout'")),
        ).toBe(true);
      }),
  );

  it.effect(
    "persists a cancellation-free reconciliation snapshot when the run lock releases before its deadline",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const deadline = now + Duration.toMillis(Duration.seconds(5));
        const run = { ...reconciliationRun, createdAt: new Date(now) };
        const snapshot = reconciliationSnapshot(run);
        expect(snapshot.cancellation).toBeUndefined();
        const lockStarted = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        let cancellationReadCount = 0;
        let completedRunUpdateCount = 0;
        const recorder = yield* makeEffectfulTestSqlClient((query) => {
          if (isRunLockQuery(query)) {
            return Deferred.succeed(lockStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseLock)),
              Effect.as([{ run_id: "run-1" }]),
            );
          }
          if (/^\s*SELECT\s/iu.test(query) && query.includes("workflow_command")) {
            cancellationReadCount += 1;
            return Effect.succeed([]);
          }
          if (/^\s*UPDATE\s/iu.test(query) && query.includes("workflow_run")) {
            completedRunUpdateCount += 1;
            return Effect.succeed([{ run_id: "run-1" }]);
          }
          return Effect.succeed([]);
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );
        const pending = yield* store
          .markRunFromReconciliation(snapshot, "succeeded", deadline, undefined)
          .pipe(Effect.forkChild({ startImmediately: true }));

        const result = yield* Effect.ensuring(
          Effect.gen(function* () {
            yield* Deferred.await(lockStarted);
            yield* TestClock.adjust(Duration.seconds(1));
            yield* Deferred.succeed(releaseLock, undefined);
            return yield* Fiber.join(pending);
          }),
          Deferred.succeed(releaseLock, undefined),
        );

        expect(result).toBe(true);
        expect(cancellationReadCount).toBe(1);
        expect(completedRunUpdateCount).toBe(1);
      }),
  );

  for (const waited of [999, 1000, 1001])
    it.effect(`checks cancellation deadline after lock wait ${waited}`, () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const deadline = now + Duration.toMillis(Duration.seconds(1));
        const run = { ...reconciliationRun, createdAt: new Date(deadline - 600000) };
        const cancellation: WorkflowReconciliationCancellation = {
          commandId: "cancel:run-1",
          attempts: 1,
          leaseOwner: "worker-1",
          leaseToken: 1,
          acceptedAtEpochMs: now - 599000,
          payloadJson: JSON.stringify({ reason: "operator request" }),
          legacyNullPayload: false,
        };
        const lockStarted = yield* Deferred.make<void>();
        const releaseLock = yield* Deferred.make<void>();
        let runUpdates = 0;
        let reads = 0;
        const recorder = yield* makeEffectfulTestSqlClient((query) => {
          if (/^\s*UPDATE\s/iu.test(query) && query.includes("workflow_run")) {
            runUpdates += 1;
            return Effect.succeed([{ run_id: "run-1" }]);
          }
          if (isRunLockQuery(query)) {
            return Deferred.succeed(lockStarted, undefined).pipe(
              Effect.andThen(Effect.uninterruptible(Deferred.await(releaseLock))),
              Effect.as([{ run_id: "run-1" }]),
            );
          }
          if (query.includes("workflow_command")) {
            reads++;
            return Effect.succeed([cancellation]);
          }
          if (query.includes("SELECT") && query.includes("workflow_run")) {
            return Effect.clockWith((clock) =>
              clock.currentTimeMillis.pipe(
                Effect.map((currentTime) => (currentTime <= deadline ? [{ run_id: "run-1" }] : [])),
              ),
            );
          }
          return Effect.succeed([]);
        });
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );
        const pending = yield* Effect.forkChild(
          store.markRunFromReconciliation(
            reconciliationSnapshot(run, cancellation),
            "succeeded",
            now + 5000,
          ),
        );
        try {
          yield* Deferred.await(lockStarted);
          yield* TestClock.adjust(Duration.millis(waited));
          yield* Deferred.succeed(releaseLock, undefined);
          expect(yield* Fiber.join(pending)).toBe(waited < 1000);
          expect(reads).toBe(1);
          expect(runUpdates).toBe(waited < 1000 ? 1 : 0);
        } finally {
          yield* Deferred.succeed(releaseLock, undefined);
        }
      }),
    );

  layer(Layer.empty)("owner-scoped observation ordering", (layerIt) => {
    layerIt.effect("uses a descending cursor", () =>
      Effect.gen(function* () {
        const recorder = recordingSqlClient();
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, recorder.sql),
        );

        yield* store.listRunsForOwner("workspace-1", "example", ["pending"], 20, {
          createdAt: new Date("2026-01-02T00:00:00.000Z"),
          runId: "invocation-1",
        });

        const query = recorder.queries.at(-1);
        expect(query).toContain("AND (created_at, run_id) <");
        expect(query).toContain("ORDER BY created_at DESC, run_id DESC");
      }),
    );
  });

  it.effect("returns the persisted acceptance time when a workflow is accepted", () =>
    Effect.gen(function* () {
      const createdAt = new Date("2026-11-12T20:00:00.000Z");
      const rowsForAcceptanceQuery = (query: string) => {
        if (
          query.includes("INSERT") &&
          query.includes("workflow_run") &&
          !query.includes("workflow_command")
        ) {
          return [
            {
              runId: input.runId,
              executionId: input.executionId,
              createdAt,
              definitionMatches: true,
              payloadMatches: true,
              maxAttemptsMatches: true,
              runIdMatches: true,
              executionIdMatches: true,
            },
          ];
        }
        if (query.includes("INSERT") && query.includes("workflow_command")) {
          return [{ command_id: `start:${input.runId}` }];
        }
        return [];
      };
      const recorder = yield* makeTestSqlClient(rowsForAcceptanceQuery);
      const store = yield* makeWorkflowStore().pipe(
        Effect.provideService(SqlClient.SqlClient, recorder.sql),
      );

      const accepted = yield* store.enqueue(input);

      expect(accepted).toEqual({
        runId: input.runId,
        executionId: input.executionId,
        createdAt,
      });
      expect(recorder.queries.some((query) => query.includes('created_at AS "createdAt"'))).toBe(
        true,
      );
    }),
  );

  it.effect("writes the invocation and start intent through the same adapter", () =>
    Effect.gen(function* () {
      const runAfter = new Date("2026-01-01T00:00:00.000Z");
      const createdAt = new Date("2026-01-01T00:00:01.000Z");
      const writes = yield* Ref.make<ReadonlyArray<string>>([]);
      const commands = yield* Ref.make<ReadonlyArray<EnqueueWorkflowCommand>>([]);
      const transaction: WorkflowEnqueueTransaction = {
        insertRun: (run): Effect.Effect<EnqueuedWorkflow> =>
          Ref.update(writes, (events) => [...events, `run:${run.runId}`]).pipe(
            Effect.as({ runId: run.runId, executionId: run.executionId, createdAt }),
          ),
        insertCommand: (command: EnqueueWorkflowCommand) =>
          Ref.update(writes, (events) => [...events, `command:${command.commandId}`]).pipe(
            Effect.andThen(Ref.update(commands, (current) => [...current, command])),
          ),
      };

      expect(yield* enqueueWorkflowInTransaction(transaction, { ...input, runAfter })).toEqual({
        runId: "invocation-1",
        executionId: "execution-1",
        createdAt,
      });
      expect(yield* Ref.get(writes)).toEqual(["run:invocation-1", "command:start:invocation-1"]);
      expect(yield* Ref.get(commands)).toEqual([
        {
          commandId: "start:invocation-1",
          runId: "invocation-1",
          kind: "start",
          payload: input.payload,
          availableAt: runAfter,
        },
      ]);
    }),
  );

  it.effect("uses the persisted identifiers when enqueue reuses an existing run", () =>
    Effect.gen(function* () {
      const commands = yield* Ref.make<ReadonlyArray<EnqueueWorkflowCommand>>([]);
      const createdAt = new Date("2025-12-31T23:59:00.000Z");
      const transaction: WorkflowEnqueueTransaction = {
        insertRun: () =>
          Effect.succeed({ runId: "existing-run", executionId: "existing-execution", createdAt }),
        insertCommand: (command) => Ref.update(commands, (current) => [...current, command]),
      };

      expect(yield* enqueueWorkflowInTransaction(transaction, input)).toEqual({
        runId: "existing-run",
        executionId: "existing-execution",
        createdAt,
      });
      expect(yield* Ref.get(commands)).toEqual([
        {
          commandId: "start:existing-run",
          runId: "existing-run",
          kind: "start",
          payload: input.payload,
          availableAt: undefined,
        },
      ]);
    }),
  );

  it.effect("does not write a start command when the run insert fails", () =>
    Effect.gen(function* () {
      const commands = yield* Ref.make<ReadonlyArray<EnqueueWorkflowCommand>>([]);
      const transaction: WorkflowEnqueueTransaction<string> = {
        insertRun: () => Effect.fail("insert failed"),
        insertCommand: (command) => Ref.update(commands, (current) => [...current, command]),
      };

      const exit = yield* Effect.exit(enqueueWorkflowInTransaction(transaction, input));

      expect(exit).toEqual(Exit.fail("insert failed"));
      expect(yield* Ref.get(commands)).toEqual([]);
    }),
  );

  it("checks lease ownership and requires a positive fencing token", () => {
    const claimed: WorkflowCommand = {
      commandId: "start:invocation-1",
      runId: "invocation-1",
      workflowName: "example",
      definitionVersion: "v1",
      executionId: "execution-1",
      kind: "start",
      payload: input.payload,
      status: "delivering",
      attempts: 2,
      maxAttempts: 10,
      leaseOwner: "worker-2",
      leaseToken: 2,
    };

    expect(isWorkflowCommandLeaseCurrent(claimed, "worker-2")).toBe(true);
    expect(isWorkflowCommandLeaseCurrent({ ...claimed, leaseToken: 1 }, "worker-2")).toBe(true);
    expect(isWorkflowCommandLeaseCurrent({ ...claimed, leaseToken: 0 }, "worker-2")).toBe(false);
    expect(
      isWorkflowCommandLeaseCurrent(
        {
          ...claimed,
          leaseOwner: "worker-1",
          leaseToken: 1,
        },
        "worker-2",
      ),
    ).toBe(false);
  });
});

it.live(
  "verifies mixed-case relations and refuses unrecorded tables",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        const options = { tablePrefix: "Tenant" };
        const init = initializeWorkflowStoreTables(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* Effect.promise(() =>
          database.exec(
            'CREATE TABLE tenant_workflow_run (id int); CREATE TABLE "Tenant_workflow_command" (id int)',
          ),
        );
        expect(Exit.isFailure(yield* Effect.exit(init))).toBe(true);
        yield* Effect.promise(() => database.exec('DROP TABLE "Tenant_workflow_command"'));
        yield* init;
        yield* init;
        const store = yield* makeWorkflowStore(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        expect((yield* store.enqueue(input)).runId).toBe(input.runId);
        expect((yield* store.enqueue(input)).runId).toBe(input.runId);
      }),
    ),
  15000,
);

it.live(
  "refuses deferred arbiters alone and alongside immediate uniqueness",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        const init = initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* init;
        yield* Effect.promise(() =>
          database.exec(
            "ALTER TABLE workflow_run ADD CONSTRAINT deferred_key UNIQUE (idempotency_key, workflow_name) DEFERRABLE",
          ),
        );
        expect(Exit.isFailure(yield* Effect.exit(init))).toBe(true);
        yield* Effect.promise(() =>
          database.exec(
            "DROP INDEX workflow_run_uq; ALTER TABLE workflow_run RENAME CONSTRAINT deferred_key TO workflow_run_uq",
          ),
        );
        expect(Exit.isFailure(yield* Effect.exit(init))).toBe(true);
      }),
    ),
  15000,
);

it.live(
  "claims only a timely never-claimed terminal cancellation and replays it after expiry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const cancel: EnqueueWorkflowCommand = {
          commandId: "cancel:first",
          runId: "first",
          kind: "cancel",
          payload: { reason: "same" },
        };
        for (const runId of ["first", "previous"]) {
          yield* store.enqueue({ ...input, runId, idempotencyKey: runId, executionId: runId });
          yield* store.enqueueCommand({ ...cancel, runId, commandId: "cancel:" + runId });
        }
        yield* Effect.promise(() =>
          database.exec(`
 UPDATE workflow_run SET status='succeeded',created_at=now()-interval '12 minutes',completed_at=now()-interval '4 minutes',updated_at=now()-interval '4 minutes';
 UPDATE workflow_command SET updated_at=now()-interval '11 minutes',attempts=CASE WHEN run_id='previous' THEN 1 ELSE 0 END WHERE kind='cancel'`),
        );
        const claims = yield* store.claim(10, "late");
        expect(claims.map((c) => c.commandId)).toEqual([cancel.commandId]);
        const read = () => database.query("select * from workflow_command order by command_id");
        const before = yield* Effect.promise(read);
        yield* store.enqueueCommand(cancel);
        for (const other of [
          { ...cancel, kind: "resume" as const },
          { ...cancel, payload: null },
          { ...cancel, runId: "previous" },
          { ...cancel, commandId: "new" },
        ])
          expect(Exit.isFailure(yield* Effect.exit(store.enqueueCommand(other)))).toBe(true);
        expect((yield* Effect.promise(read)).rows).toEqual(before.rows);
        expect(yield* store.claim(10, "next")).toEqual([]);
      }),
    ),
  15000,
);

it.live(
  "compensates only an owned admitted start refused by an expired cancellation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* store.enqueue(input);
        yield* Effect.promise(() =>
          database.exec(
            "UPDATE workflow_run SET created_at=date_trunc('milliseconds',clock_timestamp()-interval '11 minutes')",
          ),
        );
        const start = yield* requireWorkflowStoreFixtureValue(
          (yield* store.claim(1, "worker"))[0],
          "expected start",
        );
        expect(yield* store.beginClaimedStart(start)).toBe(true);
        yield* Effect.promise(() =>
          database.exec(`INSERT INTO workflow_command(command_id,run_id,kind,payload,status,attempts,available_at,lease_token,created_at,updated_at)
 SELECT 'cancel:owned',run_id,'cancel','null'::jsonb,'pending',0,created_at,0,created_at,created_at FROM workflow_run`),
        );
        let refused = 0;
        const compensation = Effect.sync(() => {
          refused++;
        });
        expect(
          yield* store.markAcceptedStart(
            { ...start, leaseToken: start.leaseToken + 1 },
            compensation,
          ),
        ).toBe(false);
        expect(refused).toBe(0);
        expect(yield* store.markAcceptedStart(start, compensation)).toBe(false);
        expect(refused).toBe(1);
        expect((yield* store.getRun(start.runId))?.status).toBe("pending");
        yield* Effect.promise(() =>
          database.exec(
            "UPDATE workflow_run SET status='succeeded',completed_at=clock_timestamp()",
          ),
        );
        expect(yield* store.markAcceptedStart(start, compensation)).toBe(false);
        expect(refused).toBe(1);
      }),
    ),
  15000,
);

it.live(
  "leaves a previously claimed running cancellation untouched after expiry",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        for (const runId of ["first", "prior"]) {
          yield* store.enqueue({ ...input, runId, idempotencyKey: runId, executionId: runId });
          yield* store.enqueueCommand({
            commandId: "cancel:" + runId,
            runId,
            kind: "cancel",
            payload: null,
          });
        }
        yield* Effect.promise(() =>
          database.exec(`
 UPDATE workflow_run SET status='running',created_at=now()-interval '12 minutes';
 UPDATE workflow_command SET updated_at=now()-interval '11 minutes' WHERE kind='cancel';
 UPDATE workflow_command SET attempts=1,status='delivering',lease_owner='old',lease_token=7,lease_until=now()-interval '1 minute' WHERE command_id='cancel:prior'`),
        );
        const read = () =>
          database.query("select * from workflow_command where command_id='cancel:prior'");
        const before = yield* Effect.promise(read);
        expect(before.rows).toHaveLength(1);
        expect((yield* store.claim(10, "late")).map((c) => c.commandId)).toEqual(["cancel:first"]);
        expect(yield* store.claim(10, "again")).toEqual([]);
        expect((yield* Effect.promise(read)).rows).toEqual(before.rows);
      }),
    ),
  15000,
);

it.live(
  "hands late admission to a fresh owner when reclaim never entered the engine",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const open = makeWorkflowStore().pipe(Effect.provideService(SqlClient.SqlClient, sql));
        const a = yield* open;
        yield* a.enqueue(input);
        yield* Effect.promise(() =>
          database.exec(
            "UPDATE workflow_run SET created_at=date_trunc('milliseconds',now()-interval '11 minutes')",
          ),
        );
        const first = yield* requireWorkflowStoreFixtureValue((yield* a.claim(1, "a"))[0], "first");
        expect(yield* a.beginClaimedStart(first)).toBe(true);
        yield* Effect.promise(() =>
          database.exec("UPDATE workflow_command SET lease_until=now()-interval '1 second'"),
        );
        const b = yield* open;
        const second = yield* requireWorkflowStoreFixtureValue(
          (yield* b.claim(1, "b"))[0],
          "second",
        );
        yield* Effect.promise(() =>
          database.exec(`INSERT INTO workflow_command(command_id,run_id,kind,payload,status,attempts,available_at,lease_token,created_at,updated_at)
 SELECT 'cancel:owned',run_id,'cancel','null'::jsonb,'pending',0,created_at,0,created_at,created_at FROM workflow_run`),
        );
        expect(yield* b.beginClaimedStart(second)).toBe(false);
        let calls = 0;
        expect(
          yield* a.markAcceptedStart(
            first,
            Effect.sync(() => {
              calls++;
            }),
          ),
        ).toBe(false);
        expect(calls).toBe(0);
        const pending = yield* Effect.promise(() =>
          database.query<{ last_error: unknown }>(
            "SELECT last_error FROM workflow_command WHERE kind='start'",
          ),
        );
        expect(pending.rows[0]?.last_error).toMatchObject({
          phase: "stop-pending",
          owner: "a",
          currentOwner: "b",
        });
        const fresh = yield* open;
        const targets: string[] = [];
        const workflow = Workflow.make({
          name: "example",
          payload: Schema.Struct({ value: Schema.Number }),
          idempotencyKey: () => first.executionId,
        });
        const definition = (version: string) => ({
          ...workflow,
          interrupt: (id: string) =>
            Effect.sync(() => {
              targets.push([workflow.name, version, id].join("/"));
            }),
        });
        const dispatcher = (version: string) =>
          dispatchWorkflowCommandBatch().pipe(
            Effect.provide(
              workflowRuntimeCommandExecutorLayer.pipe(
                Layer.provide(
                  workflowRuntimeLayer({
                    workflows: [definition(version)],
                    definitionVersion: () => version,
                  }),
                ),
                Layer.provide(Layer.mock(WorkflowEngine.WorkflowEngine)({})),
                Layer.provideMerge(WorkflowStore.testLayer(fresh)),
              ),
            ),
          );
        yield* dispatcher("wrong");
        expect(targets).toEqual([]);
        yield* dispatcher("v1");
        yield* dispatcher("v1");
        expect(
          yield* a.markAcceptedStart(
            first,
            Effect.sync(() => {
              calls++;
            }),
          ),
        ).toBe(false);
        expect(targets).toEqual(["example/v1/execution-1"]);
        expect(calls).toBe(0);
        expect((yield* fresh.getRun(first.runId))?.status).toBe("pending");
      }),
    ),
  15000,
);

it.live(
  "fences duplicate and superseded admissions and reserves uncertain stops only once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const open = makeWorkflowStore().pipe(Effect.provideService(SqlClient.SqlClient, sql));
        const store = yield* open;
        yield* store.enqueue(input);
        yield* Effect.promise(() =>
          database.exec(
            "UPDATE workflow_run SET created_at=date_trunc('milliseconds',now()-interval '11 minutes')",
          ),
        );
        const first = yield* requireWorkflowStoreFixtureValue(
          (yield* store.claim(1, "a"))[0],
          "first",
        );
        expect(yield* store.beginClaimedStart(first)).toBe(true);
        expect(yield* store.beginClaimedStart(first)).toBe(false);
        yield* Effect.promise(() =>
          database.exec("UPDATE workflow_command SET lease_until=now()-interval '1 second'"),
        );
        const second = yield* requireWorkflowStoreFixtureValue(
          (yield* store.claim(1, "b"))[0],
          "second",
        );
        expect(yield* store.beginClaimedStart(second)).toBe(true);
        yield* Effect.promise(() =>
          database.exec(`INSERT INTO workflow_command(command_id,run_id,kind,payload,status,attempts,available_at,lease_token,created_at,updated_at)
 SELECT 'cancel:owned',run_id,'cancel','null'::jsonb,'pending',0,created_at,0,created_at,created_at FROM workflow_run`),
        );
        const fresh = yield* open;
        if (!fresh.recoverLateStart) return yield* Effect.die("missing recovery");
        let calls = 0;
        const interrupt = Effect.sync(() => {
          calls++;
        });
        const drain = fresh.recoverLateStart(() => interrupt);
        const readStart = () =>
          Effect.promise(() =>
            database
              .query<{ marker: unknown; lease: unknown }>(
                "SELECT last_error AS marker, to_jsonb(c)-'last_error' AS lease FROM workflow_command c WHERE kind='start'",
              )
              .then((result) => result.rows[0]),
          );
        const before = yield* readStart();
        expect(before?.marker).toMatchObject({
          phase: "admitting",
          witnesses: [
            { owner: first.leaseOwner, token: first.leaseToken, attempts: first.attempts },
            { owner: second.leaseOwner, token: second.leaseToken, attempts: second.attempts },
          ],
        });
        expect(
          yield* store.markAcceptedStart({ ...first, leaseOwner: "wrong-owner" }, interrupt),
        ).toBe(false);
        expect(yield* readStart()).toEqual(before);
        expect(calls).toBe(0);
        // Neither an inflated token nor an unrelated execution proves admission.
        expect(
          yield* store.markAcceptedStart({ ...first, leaseToken: first.leaseToken + 9 }, interrupt),
        ).toBe(false);
        expect(
          yield* store.markAcceptedStart({ ...second, executionId: "different" }, interrupt),
        ).toBe(false);
        yield* drain;
        expect(calls).toBe(0);
        expect(yield* readStart()).toEqual(before);
        expect(yield* store.markAcceptedStart(first, interrupt)).toBe(false);
        const pending = yield* readStart();
        expect(pending?.lease).toEqual(before?.lease);
        expect(pending?.marker).toEqual({
          phase: "stop-pending",
          runId: first.runId,
          commandId: first.commandId,
          executionId: first.executionId,
          workflowName: first.workflowName,
          definitionVersion: first.definitionVersion,
          acceptedAt: first.acceptedAtEpochMs,
          owner: first.leaseOwner,
          token: first.leaseToken,
          attempts: first.attempts,
          cancelId: "cancel:owned",
          currentOwner: second.leaseOwner,
          currentToken: second.leaseToken,
          currentAttempts: second.attempts,
        });
        expect(calls).toBe(0);
        expect(yield* store.markAcceptedStart(second)).toBe(false);
        expect(yield* readStart()).toEqual(pending);
        yield* store.enqueue({ ...input, runId: "duplicate", idempotencyKey: "duplicate" });
        yield* drain;
        expect(calls).toBe(0);
        yield* Effect.promise(() =>
          database.exec("UPDATE workflow_run SET execution_id='other' WHERE run_id='duplicate'"),
        );
        const fail = fresh.recoverLateStart(() =>
          interrupt.pipe(Effect.andThen(Effect.fail("unknown"))),
        );
        yield* fail;
        yield* drain;
        expect(calls).toBe(1);
        expect((yield* fresh.getRun(first.runId))?.status).toBe("pending");
      }),
    ),
  15000,
);

it.live(
  "uses database admission time for a first late cancel despite application skew",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        // Control only this database's wall clock. The application stays ahead.
        yield* Effect.promise(() =>
          database.exec(`
      CREATE TABLE test_clock (stamp timestamptz NOT NULL);
      INSERT INTO test_clock VALUES (now() - interval '1 hour');
      CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
        AS 'SELECT stamp FROM public.test_clock';
      SET search_path TO public, pg_catalog;`),
        );
        const scheduled = new Date("2050-01-01T00:00:00Z");
        for (const runId of ["early", "equal", "late", "scheduled"]) {
          yield* store.enqueue({ ...input, runId, idempotencyKey: runId, executionId: runId });
        }
        yield* Effect.promise(() =>
          database.exec(`
      UPDATE workflow_command SET status='delivered', delivered_at=now() WHERE kind='start';
      UPDATE workflow_run SET status='running', created_at=(SELECT stamp FROM test_clock)-interval '10 minutes'
        + CASE run_id WHEN 'equal' THEN interval '0 seconds' WHEN 'late' THEN interval '-1 microsecond' ELSE interval '1 microsecond' END;`),
        );
        const cancel = (runId: string): EnqueueWorkflowCommand => ({
          runId,
          commandId: "cancel:" + runId,
          kind: "cancel",
          payload: null,
        });
        yield* store.enqueueCommand(cancel("early"));
        yield* store.enqueueCommand(cancel("equal"));
        yield* store.enqueueCommand({ ...cancel("scheduled"), availableAt: scheduled });
        expect(Exit.isFailure(yield* Effect.exit(store.enqueueCommand(cancel("late"))))).toBe(true);
        const read = () =>
          database.query(`SELECT command_id, created_at=stamp AND updated_at=stamp AS admitted,
      available_at=stamp AS immediate, available_at='2050-01-01T00:00:00Z' AS scheduled
      FROM workflow_command CROSS JOIN test_clock WHERE kind='cancel' ORDER BY command_id`);
        const before = yield* Effect.promise(read);
        expect(before.rows).toEqual(
          ["early", "equal", "scheduled"].map((id) => ({
            command_id: "cancel:" + id,
            admitted: true,
            immediate: id !== "scheduled",
            scheduled: id === "scheduled",
          })),
        );
        yield* Effect.promise(() =>
          database.exec("UPDATE test_clock SET stamp=stamp+interval '1 second'"),
        );
        const snapshot = () => database.query("SELECT * FROM workflow_command ORDER BY command_id");
        const original = yield* Effect.promise(snapshot);
        yield* store.enqueueCommand(cancel("early"));
        expect((yield* Effect.promise(snapshot)).rows).toEqual(original.rows);
        expect((yield* store.claim(10, "worker")).map((c) => c.commandId)).toEqual([
          "cancel:early",
        ]);
        expect(yield* store.claim(10, "next")).toEqual([]);
      }),
    ),
  15000,
);

it.live(
  "requires an immediate command arbiter on the selected relation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        const options = { commandTablePrefix: "Mixed" };
        const table = workflowTableNamesForOptions(options).command;
        const initialize = initializeWorkflowStoreTables(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* initialize;
        const ddl = (statement: string) => Effect.promise(() => database.exec(statement));
        yield* ddl(`ALTER TABLE "${table}" DROP CONSTRAINT "${table}_pkey";
 CREATE TABLE sibling(command_id text PRIMARY KEY);
 CREATE UNIQUE INDEX partial_cmd ON "${table}"(command_id) WHERE attempts=0;
 CREATE UNIQUE INDEX composite_cmd ON "${table}"(command_id,run_id)`);
        expect(Exit.isFailure(yield* Effect.exit(initialize))).toBe(true);
        yield* ddl(
          `ALTER TABLE "${table}" ADD CONSTRAINT deferred_cmd UNIQUE(command_id) DEFERRABLE`,
        );
        expect(Exit.isFailure(yield* Effect.exit(initialize))).toBe(true);
        yield* ddl(`CREATE UNIQUE INDEX immediate_cmd ON "${table}"(command_id) INCLUDE (run_id)`);
        expect(Exit.isFailure(yield* Effect.exit(initialize))).toBe(true);
        yield* ddl(`ALTER TABLE "${table}" DROP CONSTRAINT deferred_cmd`);
        yield* initialize;
        const store = yield* makeWorkflowStore(options).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* store.enqueue(input);
        yield* store.enqueue(input);
      }),
    ),
  15000,
);

it.live(
  "keeps cancellation retries strictly inside the SQL claim window",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { database, sql } = yield* acquirePGliteSqlClient();
        yield* initializeWorkflowStoreTables().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        const store = yield* makeWorkflowStore().pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        yield* store.enqueue(input);
        yield* store.enqueueCommand({
          commandId: "cancel",
          runId: input.runId,
          kind: "cancel",
          payload: null,
        });
        const command = yield* requireWorkflowStoreFixtureValue(
          (yield* store.claim(1, "worker"))[0],
          "cancel",
        );
        const deadline = Number(command.acceptedAtEpochMs) + 600000;
        yield* Effect.promise(() =>
          database.exec(`CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE
 AS 'SELECT created_at + interval ''599 seconds'' FROM public.workflow_run';
 SET search_path TO public, pg_catalog;`),
        );
        const retry = (delay: number, c = command) =>
          store.retryCommand(c, Duration.millis(delay), null, deadline);
        const snapshot = () =>
          Effect.promise(() =>
            database.query(
              "SELECT to_jsonb(c) AS complete FROM workflow_command c WHERE kind='cancel' AND status='delivering'",
            ),
          );
        for (const rejected of [
          retry(1000),
          retry(1001),
          retry(999, { ...command, leaseToken: command.leaseToken + 1 }),
        ]) {
          const before = yield* snapshot();
          expect(before.rows).toHaveLength(1);
          expect(yield* rejected).toBe(false);
          expect((yield* snapshot()).rows).toEqual(before.rows);
        }
        expect(yield* retry(999)).toBe(true);
        const row = yield* Effect.promise(() =>
          database.query(
            "SELECT available_at = r.created_at + interval '599.999 seconds' AS timely FROM workflow_command c JOIN workflow_run r USING (run_id) WHERE kind='cancel' AND c.status='pending'",
          ),
        );
        expect(row.rows).toEqual([{ timely: true }]);
      }),
    ),
  15000,
);

const prepareOverlappingStarts = (timing: string) =>
  Effect.gen(function* () {
    const { database, sql } = yield* acquirePGliteSqlClient();
    yield* initializeWorkflowStoreTables().pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const open = makeWorkflowStore().pipe(Effect.provideService(SqlClient.SqlClient, sql));
    const store = yield* open;
    yield* store.enqueue(input);
    const exec = (s: string) => Effect.promise(() => database.exec(s));
    yield* exec(`CREATE TABLE wall AS SELECT created_at+interval '10 minutes' AS deadline,created_at AS stamp FROM workflow_run;
CREATE FUNCTION public.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT stamp FROM public.wall';
SET search_path TO public,pg_catalog;`);
    const claim = (owner: string) =>
      Effect.gen(function* () {
        yield* exec(
          "UPDATE workflow_command SET lease_until=now()-interval '1 second' WHERE kind='start'",
        );
        return yield* requireWorkflowStoreFixtureValue(
          (yield* store.claim(1, owner))[0],
          "missing start",
        );
      });
    if (timing === "early")
      yield* exec(
        "UPDATE workflow_run SET created_at=date_trunc('milliseconds',now()-interval '1 hour'); UPDATE wall SET stamp=(SELECT created_at FROM workflow_run),deadline=(SELECT created_at+interval '10 minutes' FROM workflow_run)",
      );
    const a = yield* claim("a");
    expect(yield* store.beginClaimedStart(a)).toBe(true);
    if (timing === "early")
      yield* exec(
        "UPDATE workflow_command SET last_error=last_error->'witnesses'->0 WHERE kind='start'",
      );
    const b = yield* claim("b");
    if (timing !== "early" && timing !== "equal")
      expect(yield* store.beginClaimedStart(b)).toBe(true);
    if (timing === "retry") expect(yield* store.retryCommand(b, Duration.zero, null)).toBe(true);
    if (timing === "reverse") {
      const c = yield* claim("c");
      expect(yield* store.beginClaimedStart(c)).toBe(true);
      expect(yield* store.failCommand(c, null)).toBe(false);
    }
    return { a, b, store, open, exec, database };
  });
for (const timing of ["early", "equal", "late", "retry", "current", "reverse"] as const) {
  it.live(
    "recovers an exact overlapping start reply: " + timing,
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { a, b, store, open, exec, database } = yield* prepareOverlappingStarts(timing);
          yield* store.enqueueCommand({
            commandId: "cancel",
            runId: a.runId,
            kind: "cancel",
            payload: null,
          });
          const offset = { early: -1, equal: 0, late: 1, retry: 1, current: -1, reverse: 1 }[
            timing
          ];
          yield* Effect.promise(() =>
            database.query("UPDATE wall SET stamp=deadline+$1::int*interval '1 millisecond'", [
              offset,
            ]),
          );
          const calls: string[] = [];
          const stale = Effect.sync(() => {
            calls.push("stale");
          });
          if (timing === "late") expect(yield* store.failCommand(b, null)).toBe(false);
          const lease = () =>
            Effect.promise(() =>
              database.query(
                "SELECT status,lease_owner,lease_token,lease_until,attempts FROM workflow_command WHERE kind='start'",
              ),
            );
          const before = yield* lease();
          if (timing === "reverse") expect(yield* store.markAcceptedStart(b, stale)).toBe(false);
          expect(yield* store.markAcceptedStart(a, stale)).toBe(false);
          expect((yield* lease()).rows).toEqual(before.rows);
          expect(calls).toEqual([]);
          const fresh = yield* open;
          if (!fresh.recoverLateStart) return yield* Effect.die("missing recovery");
          const recover = fresh.recoverLateStart((_, __, id) =>
            Effect.sync(() => {
              calls.push(id);
            }),
          );
          if (timing === "current") {
            expect(yield* store.markAcceptedStart(b, stale)).toBe(true);
            expect(yield* store.markCommandDelivered(b)).toBe(true);
            yield* exec("UPDATE wall SET stamp=deadline+interval '1 millisecond'");
            yield* recover;
            expect(calls).toEqual([]);
            expect((yield* fresh.getRun(a.runId))?.status).toBe("running");
            return;
          }
          if (offset <= 0) {
            yield* recover;
            expect(calls).toEqual([]);
            yield* exec("UPDATE wall SET stamp=deadline+interval '1 millisecond'");
          }
          yield* Effect.all([recover, recover], { concurrency: 2 });
          expect(yield* store.markAcceptedStart(a, stale)).toBe(false);
          yield* recover;
          expect(calls).toEqual([a.executionId]);
          expect((yield* fresh.getRun(a.runId))?.status).toBe("pending");
        }),
      ),
    15000,
  );
}

it.live(
  "holds a full admission history without evicting a live caller",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { store, exec, a, b, database } = yield* prepareOverlappingStarts("limit");
        yield* exec(`UPDATE workflow_command SET last_error=jsonb_set(last_error,'{witnesses}',
 (SELECT jsonb_agg(jsonb_set(jsonb_set(last_error->'witnesses'->0,'{token}',to_jsonb(n)),'{attempts}',to_jsonb(n))) FROM generate_series(1,64)n)),
 attempts=64,lease_token=64,lease_until=now()-interval '1 second' WHERE kind='start'`);
        expect(yield* store.claim(1, "overflow")).toEqual([]);
        expect(yield* store.beginClaimedStart({ ...b, attempts: 64, leaseToken: 64 })).toBe(false);
        yield* store.enqueueCommand({
          commandId: "cancel",
          runId: a.runId,
          kind: "cancel",
          payload: null,
        });
        expect(yield* store.markAcceptedStart(a)).toBe(false);
        expect(
          (yield* Effect.promise(() =>
            database.query(
              "SELECT last_error->>'phase' AS phase FROM workflow_command WHERE kind='start'",
            ),
          )).rows,
        ).toEqual([{ phase: "stop-pending" }]);
      }),
    ),
  15000,
);
