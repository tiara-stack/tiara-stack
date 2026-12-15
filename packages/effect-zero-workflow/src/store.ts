import {
  Context,
  Data,
  Duration,
  Effect,
  Equal,
  Exit,
  Layer,
  Option,
  Predicate,
  Schema,
} from "effect";
import { SqlClient, SqlError } from "effect/unstable/sql";
import {
  acceptedChildCompletionDrainMillis,
  acceptedChildSafeFinalizationMillis,
} from "./contract";
import {
  runEffectBeforeDeadline,
  workflowReconciliationObservationBudgetMillis,
} from "./internal/deadline";
import {
  WorkflowCommandKind,
  WorkflowCommandStatus,
  WorkflowRunStatus,
  type WorkflowRunStatus as WorkflowRunStatusType,
} from "./models";

const terminalWorkflowRunStatuses = [
  "succeeded",
  "failed",
  "cancelled",
] as const satisfies ReadonlyArray<WorkflowRunStatusType>;

const terminalWorkflowRunStatusSet = new Set<WorkflowRunStatusType>(terminalWorkflowRunStatuses);

export const defaultWorkflowMaxAttempts = 10;

export class WorkflowClockBehindAcceptance extends Data.TaggedError(
  "WorkflowClockBehindAcceptance",
)<{ readonly acceptedAt: number }> {}

export class WorkflowCancellationDeadlineExpired extends Data.TaggedError(
  "WorkflowCancellationDeadlineExpired",
)<{
  readonly runId: string;
}> {}

/** A claimed start may have reached the engine; keep its cancellation fence held. */
export class WorkflowStartAcceptanceUncertain extends Data.TaggedError(
  "WorkflowStartAcceptanceUncertain",
)<{
  readonly runId: string;
}> {}

class UnclaimedStartSuppressionConflict extends Data.TaggedError(
  "UnclaimedStartSuppressionConflict",
)<{}> {}

export type WorkflowJson =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<WorkflowJson>
  | { readonly [key: string]: WorkflowJson };

export type WorkflowCommand = {
  readonly commandId: string;
  readonly runId: string;
  readonly workflowName: string;
  readonly definitionVersion: string;
  readonly executionId: string;
  readonly kind: typeof WorkflowCommandKind.Type;
  readonly payload: WorkflowJson;
  readonly status: typeof WorkflowCommandStatus.Type;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly leaseOwner: string;
  readonly leaseToken: number;
  /** Server-derived from the exact run.created_at on claim; never read from caller payload. */
  readonly acceptedAtEpochMs?: number | undefined;
};

export type WorkflowRun = {
  readonly runId: string;
  readonly workflowName: string;
  readonly definitionVersion: string;
  readonly executionId: string;
  readonly status: WorkflowRunStatusType;
  readonly result: WorkflowJson | null;
  readonly error: WorkflowJson | null;
  /** Immutable acceptance time used to reconstruct bounded accepted-work phases. */
  readonly createdAt?: Date;
  readonly updatedAt: Date;
  /** Present only when a durable cancellation currently fences reconciliation. */
  readonly cancellationDeadline?: Date | null;
};

export type WorkflowReconciliationCancellation = {
  readonly commandId: string;
  readonly attempts: number;
  readonly leaseOwner: string | null;
  readonly leaseToken: number | null;
  readonly acceptedAtEpochMs: number;
  /** Exact PostgreSQL JSONB text; absent legacy snapshots cannot pass a store commit guard. */
  readonly payloadJson?: string | null | undefined;
  /** True for legacy SQL NULL and JSONB literal-null payloads. */
  readonly legacyNullPayload?: boolean | undefined;
};

export type WorkflowReconciliationSnapshot = {
  readonly run: WorkflowRun & { readonly createdAt: Date };
  readonly cancellation: WorkflowReconciliationCancellation | undefined;
};

const exactUpdatedAtByRun = new WeakMap<WorkflowRun, string>();

export type WorkflowRunCursor = Pick<WorkflowRun, "runId" | "updatedAt"> & {
  /** Exact UTC database timestamp from a store-returned run, when available. */
  readonly updatedAtExact?: string | undefined;
};

/** Builds a cursor that preserves PostgreSQL's sub-millisecond timestamp precision. */
export const workflowRunCursorFrom = (run: WorkflowRun): WorkflowRunCursor => {
  const updatedAtExact = exactUpdatedAtByRun.get(run);
  return {
    runId: run.runId,
    updatedAt: run.updatedAt,
    ...(Predicate.isUndefined(updatedAtExact) ? {} : { updatedAtExact }),
  };
};

/**
 * The persisted fields needed by the contract observation transport. The
 * owner and workflow filters are applied in SQL before these rows leave the
 * store so callers cannot accidentally widen observation scope.
 */
export type WorkflowRunObservation = WorkflowRun & {
  readonly completedAt: Date | null;
  readonly createdAt: Date;
};

export type WorkflowRunObservationCursor = Pick<WorkflowRunObservation, "runId" | "createdAt">;

export type EnqueueWorkflow = {
  readonly runId: string;
  readonly workflowName: string;
  readonly definitionVersion: string;
  readonly executionId: string;
  readonly idempotencyKey: string;
  readonly visibilityKey: string;
  readonly principal?: WorkflowJson | undefined;
  readonly payload: WorkflowJson;
  readonly maxAttempts?: number | undefined;
  readonly runAfter?: Date | undefined;
};

export type EnqueueWorkflowCommand = {
  readonly commandId: string;
  readonly runId: string;
  readonly kind: typeof WorkflowCommandKind.Type;
  readonly payload: WorkflowJson;
  readonly availableAt?: Date | undefined;
};

export type EnqueuedWorkflow = {
  readonly runId: string;
  readonly executionId: string;
  /** Immutable acceptance time returned from the inserted or reused durable run. */
  readonly createdAt: Date;
};

export type WorkflowStoreOptions = {
  readonly tablePrefix?: string | undefined;
  readonly commandTablePrefix?: string | undefined;
  readonly runTablePrefix?: string | undefined;
  readonly claimLease?: Duration.Input | undefined;
};

export interface WorkflowEnqueueTransaction<Error = never, Requirements = never> {
  readonly insertRun: (
    input: EnqueueWorkflow,
  ) => Effect.Effect<EnqueuedWorkflow, Error, Requirements>;
  readonly insertCommand: (
    input: EnqueueWorkflowCommand,
  ) => Effect.Effect<void, Error, Requirements>;
}

/**
 * Writes the public invocation and its private start command through one
 * transaction adapter. Zero mutators can implement this interface over their
 * transaction so domain writes and workflow intent commit atomically.
 */
export const enqueueWorkflowInTransaction = <Error, Requirements>(
  transaction: WorkflowEnqueueTransaction<Error, Requirements>,
  input: EnqueueWorkflow,
): Effect.Effect<EnqueuedWorkflow, Error, Requirements> =>
  Effect.gen(function* () {
    const run = yield* transaction.insertRun(input);
    yield* transaction.insertCommand({
      commandId: `start:${run.runId}`,
      runId: run.runId,
      kind: "start",
      payload: input.payload,
      availableAt: input.runAfter,
    });
    return run;
  });

export interface WorkflowStoreService {
  readonly enqueue: (input: EnqueueWorkflow) => Effect.Effect<EnqueuedWorkflow, SqlError.SqlError>;
  readonly enqueueCommand: (
    input: EnqueueWorkflowCommand,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly claim: (
    limit: number,
    workerId: string,
  ) => Effect.Effect<ReadonlyArray<WorkflowCommand>, SqlError.SqlError>;
  readonly getRun: (runId: string) => Effect.Effect<WorkflowRun | undefined, SqlError.SqlError>;
  /** Reads an exact owner-scoped persisted enqueue identity without returning its payload. */
  readonly getRunForEnqueueReplay: (
    input: EnqueueWorkflow,
  ) => Effect.Effect<WorkflowRun | undefined, SqlError.SqlError>;
  /** Reads the accepted child only while this cancellation command still owns its durable lease token. */
  readonly getRunForCurrentCancellationAcknowledgement: (
    command: WorkflowCommand,
  ) => Effect.Effect<WorkflowRun | undefined, SqlError.SqlError>;
  /** True once a durable cancellation intent exists, including a failed/uncertain command. */
  readonly hasCancellationRequest: (runId: string) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Atomically orders a claimed start's engine call against durable cancellation enqueue. */
  readonly beginClaimedStart: (
    command: WorkflowCommand,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Atomically cancels the run while fencing its exact never-claimed pending start. */
  readonly suppressUnclaimedStart: (input: {
    readonly command: WorkflowCommand;
    readonly runId: string;
    readonly workflowName: string;
    readonly definitionVersion: string;
    readonly executionId: string;
    readonly acceptedAtEpochMs: number;
    readonly deadlineEpochMs: number;
  }) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Atomically records that the exact first claimed start was skipped before engine invocation. */
  readonly suppressClaimedStart: (
    command: WorkflowCommand,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Reserve one pending stop before engine I/O. No automatic replay after submission. */
  readonly recoverLateStart?: (
    interrupt: (name: string, version: string, executionId: string) => Effect.Effect<void, unknown>,
    definitions?: ReadonlyArray<{ readonly name: string; readonly version: string }>,
  ) => Effect.Effect<void, SqlError.SqlError>;
  /** False alone conveys no interrupt authority. Compensation runs after commit. */
  readonly markAcceptedStart: (
    command: WorkflowCommand,
    onRefused?: Effect.Effect<void>,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  readonly listRuns: (
    status: WorkflowRunStatusType,
    limit: number,
    cursor?: WorkflowRunCursor,
    operationDeadline?: number,
  ) => Effect.Effect<ReadonlyArray<WorkflowRun>, SqlError.SqlError>;
  /** Locks and refreshes one listRuns row plus its current cancellation identity before polling. */
  readonly getRunForReconciliation: (
    run: WorkflowRun,
    operationDeadline: number,
  ) => Effect.Effect<WorkflowReconciliationSnapshot | undefined, SqlError.SqlError>;
  /** Reads a run only when both its owner and contract workflow key match. */
  readonly getRunForOwner: (
    ownerKey: string,
    workflowName: string,
    runId: string,
  ) => Effect.Effect<WorkflowRunObservation | undefined, SqlError.SqlError>;
  /**
   * Lists owner- and contract-scoped runs in the cursor order used by the
   * generated observation transport. An empty status list means all states.
   */
  readonly listRunsForOwner: (
    ownerKey: string,
    workflowName: string,
    statuses: ReadonlyArray<WorkflowRunStatusType>,
    limit: number,
    cursor?: WorkflowRunObservationCursor,
  ) => Effect.Effect<ReadonlyArray<WorkflowRunObservation>, SqlError.SqlError>;
  readonly markCommandDelivered: (
    command: WorkflowCommand,
    deadline?: number,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  readonly retryCommand: (
    command: WorkflowCommand,
    delay: Duration.Input,
    error: WorkflowJson,
    deadline?: number,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Fails the leased command; a cancel cannot fail its run without engine proof. */
  readonly failCommand: (
    command: WorkflowCommand,
    error: WorkflowJson,
    deadline?: number,
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Updates a non-terminal run; an already-terminal run is left unchanged. */
  readonly markRun: (
    runId: string,
    status: WorkflowRunStatusType,
    details?: {
      readonly result?: WorkflowJson | undefined;
      readonly error?: WorkflowJson | undefined;
    },
  ) => Effect.Effect<void, SqlError.SqlError>;
  /**
   * Reconciles one exact run snapshot using fresh cancellation authority. The
   * operation deadline bounds this poll/persist attempt, not the workflow run.
   */
  readonly markRunFromReconciliation: (
    snapshot: WorkflowReconciliationSnapshot,
    status: WorkflowRunStatusType,
    operationDeadline: number,
    details?: {
      readonly result?: WorkflowJson | undefined;
      readonly error?: WorkflowJson | undefined;
    },
  ) => Effect.Effect<boolean, SqlError.SqlError>;
  /** Persists a terminal state only while the immutable cancellation deadline remains open. */
  readonly markRunBeforeDeadline: (
    command: WorkflowCommand,
    status: WorkflowRunStatusType,
    deadline: number,
    details?: {
      readonly result?: WorkflowJson | undefined;
      readonly error?: WorkflowJson | undefined;
    },
  ) => Effect.Effect<boolean, SqlError.SqlError>;
}

export class WorkflowStore extends Context.Service<WorkflowStore, WorkflowStoreService>()(
  "effect-zero-workflow/WorkflowStore",
) {
  static readonly testLayer = (
    service: WorkflowStore["Service"] | Effect.Effect<WorkflowStore["Service"]>,
  ) =>
    Effect.isEffect(service)
      ? Layer.effect(WorkflowStore, service)
      : Layer.succeed(WorkflowStore, service);
}

export const workflowTablePrefixSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/),
).check(Schema.isMaxLength(46));

const normalizePrefix = (prefix: string | undefined) =>
  prefix
    ? `${Schema.decodeUnknownSync(workflowTablePrefixSchema)(prefix).replace(/_+$/, "")}_`
    : "";

const normalizeRequiredPrefix = (prefix: string) =>
  `${Schema.decodeUnknownSync(workflowTablePrefixSchema)(prefix).replace(/_+$/, "")}_`;

export const workflowTableNames = (prefix?: string) => {
  const normalized = normalizePrefix(prefix);
  return {
    command: `${normalized}workflow_command`,
    run: `${normalized}workflow_run`,
  } as const;
};

export const workflowTableNamesForOptions = (options: WorkflowStoreOptions) => {
  const defaults = workflowTableNames(options.tablePrefix);
  const commandPrefix = options.commandTablePrefix;
  const runPrefix = options.runTablePrefix;
  return {
    command:
      commandPrefix === undefined
        ? defaults.command
        : `${normalizeRequiredPrefix(commandPrefix)}workflow_command`,
    run:
      runPrefix === undefined ? defaults.run : `${normalizeRequiredPrefix(runPrefix)}workflow_run`,
  } as const;
};

const ClaimedWorkflowCommand = Schema.Struct({
  commandId: Schema.String,
  runId: Schema.String,
  workflowName: Schema.String,
  definitionVersion: Schema.String,
  executionId: Schema.String,
  kind: WorkflowCommandKind,
  payload: Schema.Json,
  status: WorkflowCommandStatus,
  attempts: Schema.Number,
  maxAttempts: Schema.Number,
  leaseOwner: Schema.String,
  leaseToken: Schema.Number,
  acceptedAtEpochMs: Schema.optional(Schema.Number),
});

const EnqueuedWorkflowRow = Schema.Struct({
  runId: Schema.String,
  executionId: Schema.String,
  createdAt: Schema.DateValid,
  definitionMatches: Schema.Boolean,
  payloadMatches: Schema.Boolean,
  maxAttemptsMatches: Schema.Boolean,
  runIdMatches: Schema.Boolean,
  executionIdMatches: Schema.Boolean,
});

const ExistingWorkflowCommandRow = Schema.Struct({
  runId: Schema.String,
  kind: WorkflowCommandKind,
  payloadMatches: Schema.Boolean,
});

const WorkflowRunRow = Schema.Struct({
  runId: Schema.String,
  workflowName: Schema.String,
  definitionVersion: Schema.String,
  executionId: Schema.String,
  status: WorkflowRunStatus,
  result: Schema.NullOr(Schema.Json),
  error: Schema.NullOr(Schema.Json),
  createdAt: Schema.DateValid,
  updatedAt: Schema.DateValid,
  updatedAtExact: Schema.optionalKey(Schema.String),
  cancellationDeadline: Schema.optionalKey(Schema.NullOr(Schema.DateValid)),
});

const ReconciliationCancellationRow = Schema.Struct({
  commandId: Schema.String,
  attempts: Schema.Int,
  leaseOwner: Schema.NullOr(Schema.String),
  leaseToken: Schema.NullOr(Schema.Int),
  payloadJson: Schema.NullOr(Schema.String),
  legacyNullPayload: Schema.Boolean,
});
const decodeReconciliationCancellationRow = Schema.decodeUnknownEffect(
  ReconciliationCancellationRow,
);

type CurrentReconciliationCancellation =
  | { readonly _tag: "Absent" }
  | { readonly _tag: "Invalid" }
  | { readonly _tag: "Present"; readonly value: WorkflowReconciliationCancellation };

const currentCancellationAcceptedAt = (createdAt: Date) => {
  const acceptedAtEpochMs = createdAt.getTime();
  if (!Number.isSafeInteger(acceptedAtEpochMs) || acceptedAtEpochMs !== createdAt.getTime())
    return undefined;
  return acceptedAtEpochMs;
};

const decodeCurrentReconciliationCancellation = (
  row: unknown,
  createdAt: Date,
): Effect.Effect<CurrentReconciliationCancellation> =>
  Effect.gen(function* () {
    if (Predicate.isUndefined(row)) return { _tag: "Absent" };
    const decoded = yield* Effect.exit(decodeReconciliationCancellationRow(row));
    if (Exit.isFailure(decoded)) return { _tag: "Invalid" };
    const acceptedAtEpochMs = currentCancellationAcceptedAt(createdAt);
    if (Predicate.isUndefined(acceptedAtEpochMs)) return { _tag: "Invalid" };
    return {
      _tag: "Present",
      value: {
        commandId: decoded.value.commandId,
        attempts: decoded.value.attempts,
        leaseOwner: decoded.value.leaseOwner,
        leaseToken: decoded.value.leaseToken,
        acceptedAtEpochMs,
        payloadJson: decoded.value.payloadJson,
        legacyNullPayload: decoded.value.legacyNullPayload,
      },
    };
  });

const WorkflowRunObservationRow = Schema.Struct({
  runId: Schema.String,
  workflowName: Schema.String,
  definitionVersion: Schema.String,
  executionId: Schema.String,
  status: WorkflowRunStatus,
  result: Schema.NullOr(Schema.Json),
  error: Schema.NullOr(Schema.Json),
  completedAt: Schema.NullOr(Schema.DateValid),
  createdAt: Schema.DateValid,
  updatedAt: Schema.DateValid,
});

const decodeClaimedCommand = Schema.decodeUnknownEffect(ClaimedWorkflowCommand);
const decodeEnqueuedWorkflow = Schema.decodeUnknownEffect(EnqueuedWorkflowRow);
const decodeExistingWorkflowCommand = Schema.decodeUnknownEffect(ExistingWorkflowCommandRow);
const decodeWorkflowRun = Schema.decodeUnknownEffect(WorkflowRunRow);
const decodeWorkflowRunObservation = Schema.decodeUnknownEffect(WorkflowRunObservationRow);
const encodeWorkflowJson = Schema.encodeSync(Schema.fromJsonString(Schema.Json));

const workflowStoreError = (message: string, operation: string) =>
  new SqlError.SqlError({
    reason: new SqlError.UnknownError({
      cause: new Error(message),
      message,
      operation,
    }),
  });

const workflowStoreRunColumns = [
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
] as const;
const workflowStoreCommandColumns = [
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
] as const;

const failWorkflowStoreInitialization = (message: string) =>
  Effect.fail(workflowStoreError(message, "initialize"));

const assertNoUnrecordedWorkflowTables = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    const existing = yield* sql`SELECT
        to_regclass(quote_ident(${tables.run})) AS run_table,
        to_regclass(quote_ident(${tables.command})) AS command_table`;
    if (existing[0]?.run_table != null || existing[0]?.command_table != null)
      return yield* failWorkflowStoreInitialization(
        "unrecorded workflow state tables already exist",
      );
  });

const ensureWorkflowMigrationTable = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    const migrationsTable =
      yield* sql`SELECT to_regclass('workflow_store_migrations') AS table_name`;
    if (migrationsTable[0]?.table_name != null) return;
    yield* assertNoUnrecordedWorkflowTables(sql, tables);
    const migrationTable = sql("workflow_store_migrations");
    yield* sql`CREATE TABLE ${migrationTable} (
      component text PRIMARY KEY,
      schema_version integer NOT NULL,
      run_table text NOT NULL,
      command_table text NOT NULL
    )`;
  });

const readWorkflowMigrationRecord = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    const migrationTable = sql("workflow_store_migrations");
    const records = yield* sql`SELECT schema_version, run_table, command_table
      FROM ${migrationTable} WHERE component='workflow-store'`;
    if (records.length > 1)
      return yield* failWorkflowStoreInitialization("ambiguous workflow store schema record");
    const record = records[0];
    const mismatch =
      record !== undefined &&
      (Number(record.schema_version) !== 1 ||
        record.run_table !== tables.run ||
        record.command_table !== tables.command);
    if (mismatch)
      return yield* failWorkflowStoreInitialization("workflow store schema binding mismatch");
    return record;
  });

const createWorkflowRunAndCommandTables = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    const runTable = sql(tables.run);
    const commandTable = sql(tables.command);
    yield* sql`CREATE TABLE IF NOT EXISTS ${runTable} (
      run_id text PRIMARY KEY,
      workflow_name text NOT NULL,
      contract_identity text,
      contract_wire_version text,
      canonical_input_hash text,
      definition_version text NOT NULL,
      execution_id text NOT NULL,
      idempotency_key text NOT NULL,
      visibility_key text NOT NULL,
      principal jsonb,
      actor_provenance jsonb,
      input jsonb NOT NULL,
      status text NOT NULL,
      result jsonb,
      error jsonb,
      max_attempts integer NOT NULL,
      run_after timestamp with time zone NOT NULL,
      started_at timestamp with time zone,
      completed_at timestamp with time zone,
      created_at timestamp with time zone NOT NULL,
      updated_at timestamp with time zone NOT NULL
    )`;
    yield* sql`CREATE TABLE IF NOT EXISTS ${commandTable} (
      command_id text PRIMARY KEY,
      run_id text NOT NULL,
      kind text NOT NULL,
      payload jsonb NOT NULL,
      status text NOT NULL,
      attempts integer NOT NULL,
      available_at timestamp with time zone NOT NULL,
      lease_owner text,
      lease_token integer NOT NULL,
      lease_until timestamp with time zone,
      delivered_at timestamp with time zone,
      last_error jsonb,
      created_at timestamp with time zone NOT NULL,
      updated_at timestamp with time zone NOT NULL
    )`;
    yield* sql`CREATE INDEX IF NOT EXISTS workflow_run_workflow_owner_submitted_idx
      ON ${runTable} (workflow_name, visibility_key, created_at, run_id)`;
    yield* sql`CREATE INDEX IF NOT EXISTS workflow_run_visibility_updated_idx
      ON ${runTable} (visibility_key, updated_at)`;
    yield* sql`CREATE INDEX IF NOT EXISTS workflow_run_status_updated_idx
      ON ${runTable} (status, updated_at)`;
    yield* sql`CREATE INDEX IF NOT EXISTS workflow_command_delivery_idx
      ON ${commandTable} (status, available_at, created_at)`;
    yield* sql`CREATE INDEX IF NOT EXISTS workflow_command_run_idx
      ON ${commandTable} (run_id, created_at)`;
    const migrationTable = sql("workflow_store_migrations");
    yield* sql`INSERT INTO ${migrationTable}
      (component, schema_version, run_table, command_table)
      VALUES ('workflow-store', 1, ${tables.run}, ${tables.command})`;
  });

// The validated run-table name is at most 59 ASCII characters, so `_uq` keeps
// the identifier below PostgreSQL's 63-byte limit without prefix truncation.
const workflowRunIdempotencyIndexName = (runTable: string) => `${runTable}_uq`;

const workflowRunIdempotencyIndexMetadata = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
  indexName: string,
) => sql`
      SELECT
        index_relation.relkind AS "relationKind",
        access_method.amname AS "accessMethod",
        workflow_index.indrelid::text AS "indexedTableOid",
        to_regclass(quote_ident(${tables.run}))::oid::text AS "selectedTableOid",
        workflow_index.indisunique AS "isUnique",
        workflow_index.indimmediate AS "isImmediate",
        workflow_index.indisvalid AS "isValid",
        workflow_index.indisready AS "isReady",
        (workflow_index.indpred IS NULL) AS "hasNoPredicate",
        (workflow_index.indexprs IS NULL) AS "hasNoExpressions",
        workflow_index.indnkeyatts AS "keyCount",
        workflow_index.indnatts AS "attributeCount",
        COALESCE(
          array_agg(column_attribute.attname::text ORDER BY index_key.ordinality)
            FILTER (WHERE column_attribute.attname IS NOT NULL),
          ARRAY[]::text[]
        ) AS "keyColumns"
      FROM pg_class AS index_relation
      LEFT JOIN pg_index AS workflow_index ON workflow_index.indexrelid = index_relation.oid
      LEFT JOIN pg_am AS access_method ON access_method.oid = index_relation.relam
      LEFT JOIN LATERAL unnest(workflow_index.indkey) WITH ORDINALITY
        AS index_key(attnum, ordinality)
        ON index_key.ordinality <= workflow_index.indnkeyatts
      LEFT JOIN pg_attribute AS column_attribute
        ON column_attribute.attrelid = workflow_index.indrelid
          AND column_attribute.attnum = index_key.attnum
      WHERE index_relation.relnamespace = (
        SELECT selected_table.relnamespace
        FROM pg_class AS selected_table
        WHERE selected_table.oid = to_regclass(quote_ident(${tables.run}))
      )
        AND index_relation.relname = ${indexName}
      GROUP BY index_relation.relkind, access_method.amname, workflow_index.indrelid,
        workflow_index.indisunique, workflow_index.indimmediate, workflow_index.indisvalid, workflow_index.indisready,
        (workflow_index.indpred IS NULL), (workflow_index.indexprs IS NULL),
        workflow_index.indnkeyatts, workflow_index.indnatts, to_regclass(quote_ident(${tables.run}))`;

const workflowIndexHasExpectedRelation = (index: Record<string, unknown> | undefined) =>
  index?.relationKind === "i" && index.accessMethod === "btree";

const workflowIndexTargetsSelectedRunTable = (index: Record<string, unknown> | undefined) =>
  index?.indexedTableOid !== undefined && index.indexedTableOid === index.selectedTableOid;

const workflowIndexIsUsableUnique = (index: Record<string, unknown> | undefined) =>
  [
    index?.isUnique === true,
    index?.isImmediate === true,
    index?.isValid === true,
    index?.isReady === true,
    index?.hasNoPredicate === true,
    index?.hasNoExpressions === true,
  ].every(Boolean);

const workflowIndexHasExpectedKey = (index: Record<string, unknown> | undefined) =>
  [
    Number(index?.keyCount) === 2,
    Number(index?.attributeCount) === 2,
    JSON.stringify(index?.keyColumns) === JSON.stringify(["workflow_name", "idempotency_key"]),
  ].every(Boolean);

const isExactWorkflowRunIdempotencyIndex = (index: Record<string, unknown> | undefined) =>
  [
    workflowIndexHasExpectedRelation(index),
    workflowIndexTargetsSelectedRunTable(index),
    workflowIndexIsUsableUnique(index),
    workflowIndexHasExpectedKey(index),
  ].every(Boolean);

const workflowRunIdempotencyIndexMatches = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
  indexName: string,
) =>
  workflowRunIdempotencyIndexMetadata(sql, tables, indexName).pipe(
    Effect.map((indexes) => isExactWorkflowRunIdempotencyIndex(indexes[0])),
  );

const ensureWorkflowRunIdempotencyIndex = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    // ON CONFLICT infers every matching unique arbiter, regardless of
    // column order or index name. One deferred match poisons the whole set.
    const deferred = yield* sql`SELECT 1 FROM pg_index i
      WHERE i.indrelid = to_regclass(quote_ident(${tables.run}))
        AND i.indisunique AND i.indisvalid AND NOT i.indimmediate
        AND i.indpred IS NULL AND i.indexprs IS NULL
        AND (SELECT array_agg(DISTINCT a.attname::text ORDER BY a.attname::text)
          FROM unnest(i.indkey) WITH ORDINALITY AS k(num,pos)
          JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
          WHERE k.pos<=i.indnkeyatts) = ARRAY['idempotency_key','workflow_name']::text[]
      LIMIT 1`;
    if (deferred.length)
      return yield* failWorkflowStoreInitialization("Deferred workflow idempotency arbiter");
    // Stores initialized before the table-specific index name already have
    // this index. Reuse it only after the catalog proves it belongs to this
    // exact run table and enforces the exact conflict key.
    const legacyIndexMatches = yield* workflowRunIdempotencyIndexMatches(
      sql,
      tables,
      "workflow_run_workflow_idempotency_idx",
    );
    if (legacyIndexMatches) return;

    const indexName = workflowRunIdempotencyIndexName(tables.run);
    yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS ${sql(indexName)}
      ON ${sql(tables.run)} (workflow_name, idempotency_key)`;
    if (!(yield* workflowRunIdempotencyIndexMatches(sql, tables, indexName)))
      return yield* failWorkflowStoreInitialization(
        "workflow idempotency index is not bound to the selected run table",
      );
  });

const verifyWorkflowStoreColumns = (
  sql: SqlClient.SqlClient,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    const columns = yield* sql`SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema=current_schema()
        AND table_name IN ${sql.in([tables.run, tables.command])}`;
    const actual = new Set(
      columns.map((row) => `${String(row.table_name)}.${String(row.column_name)}`),
    );
    const expected = [
      ...workflowStoreRunColumns.map((column) => `${tables.run}.${column}`),
      ...workflowStoreCommandColumns.map((column) => `${tables.command}.${column}`),
    ];
    if (actual.size !== expected.length || expected.some((column) => !actual.has(column)))
      return yield* failWorkflowStoreInitialization(
        "workflow store schema does not match its recorded version",
      );
  });

/** Creates only the dedicated run/command tables; cluster storage is initialized separately. */
export const initializeWorkflowStoreTables = (
  options: WorkflowStoreOptions = {},
): Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = workflowTableNamesForOptions(options);
    const tableLock = `workflow-store-schema:${tables.run}:${tables.command}`;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`SELECT pg_advisory_xact_lock(hashtext(${tableLock}))`;
        yield* ensureWorkflowMigrationTable(sql, tables);
        const record = yield* readWorkflowMigrationRecord(sql, tables);
        if (record === undefined) {
          yield* assertNoUnrecordedWorkflowTables(sql, tables);
          yield* createWorkflowRunAndCommandTables(sql, tables);
        }
        yield* ensureWorkflowRunIdempotencyIndex(sql, tables);
        yield* verifyWorkflowStoreColumns(sql, tables);
        // ON CONFLICT infers all matching unique indexes, including deferrable ones.
        const arbiters =
          yield* sql`SELECT i.indimmediate AND i.indisready AND NOT i.indisexclusion AS usable
          FROM pg_index i JOIN pg_attribute a
            ON a.attrelid=i.indrelid AND a.attnum=i.indkey[0]
          WHERE i.indrelid=to_regclass(quote_ident(${tables.command}))
            AND i.indisvalid AND i.indisunique AND i.indnkeyatts=1
            AND i.indpred IS NULL AND i.indexprs IS NULL AND a.attname='command_id'`;
        if (!arbiters.length || arbiters.some((row) => row.usable !== true))
          return yield* failWorkflowStoreInitialization(
            "Missing or incompatible workflow command arbiter",
          );
      }),
    );
  });

const normalizeSqlLimit = (limit: number): number =>
  Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : 1;

export const makeWorkflowStore = (
  options: WorkflowStoreOptions = {},
): Effect.Effect<WorkflowStoreService, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = workflowTableNamesForOptions(options);
    const runTable = sql(tables.run);
    const commandTable = sql(tables.command);
    const claimLeaseMillis = Duration.toMillis(options.claimLease ?? Duration.minutes(5));
    const jsonb = (value: WorkflowJson) => sql`${encodeWorkflowJson(value)}::jsonb`;
    const acceptedChildFinalizationWindowMillis =
      acceptedChildCompletionDrainMillis + acceptedChildSafeFinalizationMillis;

    const lockRunForReconciliation = (run: WorkflowReconciliationSnapshot["run"]) =>
      sql`SELECT run_id FROM ${runTable}
        WHERE run_id=${run.runId}
          AND workflow_name=${run.workflowName}
          AND definition_version=${run.definitionVersion}
          AND execution_id=${run.executionId}
          AND created_at=${run.createdAt}
          AND status=${run.status}
          AND status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
        FOR UPDATE`;

    const readCurrentReconciliationCancellation = (
      runId: string,
      createdAt: Date,
    ): Effect.Effect<CurrentReconciliationCancellation, SqlError.SqlError> =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT
            command_id AS "commandId",
            attempts,
            lease_owner AS "leaseOwner",
            lease_token AS "leaseToken",
            payload::text AS "payloadJson",
            (payload IS NULL OR jsonb_typeof(payload)='null') AS "legacyNullPayload"
          FROM ${commandTable}
          WHERE run_id=${runId} AND kind='cancel' AND status <> 'cancelled'
          ORDER BY created_at, command_id
          LIMIT 1 FOR UPDATE`;
        return yield* decodeCurrentReconciliationCancellation(rows[0], createdAt);
      });

    const sameObservedCancellation = (
      observed: WorkflowReconciliationCancellation | undefined,
      current: CurrentReconciliationCancellation,
    ) =>
      Predicate.isUndefined(observed)
        ? current._tag === "Absent"
        : current._tag === "Present" && Equal.equals(observed, current.value);

    const setReconciliationStatementTimeout = (deadline: number) =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const remainingMillis = deadline - now;
        if (!Number.isFinite(remainingMillis) || remainingMillis <= 0) return false;
        yield* sql`SELECT set_config(
          'statement_timeout',
          ${`${Math.max(1, Math.floor(remainingMillis))}ms`},
          true
        )`;
        return true;
      });

    const transactionBeforeDeadline = <Value, OperationError>(
      operation: Effect.Effect<Value, OperationError>,
      deadline: number,
    ): Effect.Effect<
      { readonly _tag: "Completed"; readonly value: Value } | { readonly _tag: "TimedOut" },
      OperationError | SqlError.SqlError
    > =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const remainingMillis = deadline - now;
        if (!Number.isFinite(deadline) || remainingMillis <= 0) return { _tag: "TimedOut" };
        const statementTimeout = `${Math.max(1, Math.floor(remainingMillis))}ms`;
        const transaction = sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`SELECT set_config('statement_timeout', ${statementTimeout}, true)`;
            return yield* operation;
          }),
        );
        const result = yield* runEffectBeforeDeadline(transaction, deadline);
        if (result._tag === "TimedOut") return { _tag: "TimedOut" };
        if (Exit.isFailure(result.exit)) return yield* Effect.failCause(result.exit.cause);
        return { _tag: "Completed", value: result.exit.value };
      });

    const insertRun = (input: EnqueueWorkflow) => {
      const now = new Date();
      const maxAttempts = input.maxAttempts ?? defaultWorkflowMaxAttempts;
      const payload = jsonb(input.payload);
      const principal = Predicate.isUndefined(input.principal) ? null : jsonb(input.principal);
      return Effect.gen(function* () {
        const rows = yield* sql`
          INSERT INTO ${runTable} (
            run_id,
            workflow_name,
            definition_version,
            execution_id,
            idempotency_key,
            visibility_key,
            principal,
            input,
            status,
            result,
            error,
            max_attempts,
            run_after,
            started_at,
            completed_at,
            created_at,
            updated_at
          )
          VALUES (
            ${input.runId},
            ${input.workflowName},
            ${input.definitionVersion},
            ${input.executionId},
            ${input.idempotencyKey},
            ${input.visibilityKey},
            ${principal},
            ${payload},
            'pending',
            NULL,
            NULL,
            ${maxAttempts},
            ${input.runAfter ?? now},
            NULL,
            NULL,
            ${now},
            ${now}
          )
          ON CONFLICT (workflow_name, idempotency_key)
          DO UPDATE SET updated_at = ${runTable}.updated_at
          WHERE ${runTable}.visibility_key = EXCLUDED.visibility_key
            ${input.runAfter === undefined ? sql`` : sql`AND ${runTable}.run_after = EXCLUDED.run_after`}
          RETURNING
            run_id AS "runId",
            execution_id AS "executionId",
            created_at AS "createdAt",
            definition_version = ${input.definitionVersion} AS "definitionMatches",
            input = ${payload} AS "payloadMatches",
            max_attempts = ${maxAttempts} AS "maxAttemptsMatches",
            run_id = ${input.runId} AS "runIdMatches",
            execution_id = ${input.executionId} AS "executionIdMatches"
        `;
        const row = rows[0];
        if (Predicate.isUndefined(row)) {
          return yield* Effect.fail(
            workflowStoreError(
              `Workflow idempotency conflict is not accessible: ${input.workflowName}`,
              "insert workflow run",
            ),
          );
        }
        const enqueued = yield* decodeEnqueuedWorkflow(row).pipe(Effect.orDie);
        if (
          !enqueued.definitionMatches ||
          !enqueued.payloadMatches ||
          !enqueued.maxAttemptsMatches ||
          !enqueued.runIdMatches ||
          !enqueued.executionIdMatches
        ) {
          return yield* Effect.fail(
            workflowStoreError(
              `Workflow was already enqueued with different parameters: ${input.workflowName}`,
              "insert workflow run",
            ),
          );
        }
        return {
          createdAt: enqueued.createdAt,
          executionId: enqueued.executionId,
          runId: enqueued.runId,
        };
      });
    };

    const verifyReplay = (
      input: EnqueueWorkflowCommand,
      enforceAcceptedChildCancellationDeadline: boolean,
    ) =>
      sql`
            SELECT
              run_id AS "runId",
              kind,
              payload = ${jsonb(input.payload)} AS "payloadMatches"
            FROM ${commandTable}
            WHERE command_id = ${input.commandId}
            LIMIT 1
          `.pipe(
        Effect.flatMap((existing) => {
          const row = existing[0];
          if (Predicate.isUndefined(row)) {
            return Effect.fail(
              workflowStoreError(
                enforceAcceptedChildCancellationDeadline
                  ? `Accepted child cancellation deadline expired: ${input.runId}`
                  : `Active workflow run not found for command: ${input.runId}`,
                "insert workflow command",
              ),
            );
          }
          return decodeExistingWorkflowCommand(row).pipe(
            Effect.orDie,
            Effect.flatMap((command) =>
              command.runId === input.runId && command.kind === input.kind && command.payloadMatches
                ? Effect.void
                : Effect.fail(
                    workflowStoreError(
                      `Workflow command was already enqueued with different parameters: ${input.commandId}`,
                      "insert workflow command",
                    ),
                  ),
            ),
          );
        }),
      );

    const insertCommand = (
      input: EnqueueWorkflowCommand,
      enforceAcceptedChildCancellationDeadline = false,
    ) => {
      // Use one database instant for admission and the first late claim's
      // durable evidence, even when the application clock is ahead.
      const clock = enforceAcceptedChildCancellationDeadline
        ? sql`CROSS JOIN (SELECT clock_timestamp() AS admitted_at) AS admission`
        : sql``;
      const now = enforceAcceptedChildCancellationDeadline
        ? sql`admission.admitted_at`
        : new Date();
      const acceptedChildDeadlineCondition = enforceAcceptedChildCancellationDeadline
        ? sql`AND admission.admitted_at <= created_at +
            (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')`
        : sql``;
      return sql`
        INSERT INTO ${commandTable} (
          command_id,
          run_id,
          kind,
          payload,
          status,
          attempts,
          available_at,
          lease_owner,
          lease_token,
          lease_until,
          delivered_at,
          last_error,
          created_at,
          updated_at
        )
        SELECT
          ${input.commandId},
          run_id,
          ${input.kind},
          ${jsonb(input.payload)},
          'pending',
          0,
          ${input.availableAt ?? now},
          NULL,
          0,
          NULL,
          NULL,
          NULL,
          ${now},
          ${now}
        FROM ${runTable} ${clock}
        WHERE run_id = ${input.runId}
          AND status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
          ${acceptedChildDeadlineCondition}
        ON CONFLICT (command_id) DO NOTHING
        RETURNING command_id
      `.pipe(
        Effect.flatMap((rows) => {
          if (rows.length > 0) {
            return Effect.void;
          }
          return verifyReplay(input, enforceAcceptedChildCancellationDeadline);
        }),
      );
    };

    const enqueue = (input: EnqueueWorkflow) =>
      sql.withTransaction(enqueueWorkflowInTransaction({ insertRun, insertCommand }, input));

    const enqueueCommand = (input: EnqueueWorkflowCommand) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (input.kind === "cancel") {
            const locked = yield* sql`SELECT run_id FROM ${runTable}
              WHERE run_id=${input.runId}
                AND clock_timestamp() <= created_at +
                  (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
              FOR UPDATE`;
            if (locked.length !== 1) return yield* verifyReplay(input, true);
            const afterLock = yield* sql`SELECT run_id FROM ${runTable}
              WHERE run_id=${input.runId}
                AND clock_timestamp() <= created_at +
                  (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')`;
            if (afterLock.length !== 1) return yield* verifyReplay(input, true);
          }
          yield* insertCommand(input, input.kind === "cancel");
        }),
      );

    // Keep exact witnesses until acceptance or a single stop decision. At
    // capacity hold the start rather than evicting a possibly live caller.
    const admissionLimit = 64;
    const admissions = sql`CASE WHEN last_error->>'phase'='admitting'
      THEN COALESCE(last_error->'witnesses',jsonb_build_array(last_error))
      ELSE '[]'::jsonb END`;

    const claim = (limit: number, workerId: string) =>
      Effect.gen(function* () {
        const safeLimit = normalizeSqlLimit(limit);
        // A post-deadline claim is only available to a cancel command with no prior claim history.
        const rows = yield* sql`
          WITH claimable AS (
            SELECT command.command_id
            FROM ${commandTable} AS command
            INNER JOIN ${runTable} AS claimable_run
              ON claimable_run.run_id = command.run_id
            WHERE (
              claimable_run.status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
              OR (
                command.kind = 'cancel'
                AND command.attempts = 0
                AND command.updated_at < claimable_run.created_at +
                  (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
                AND claimable_run.completed_at IS NOT NULL
                AND claimable_run.completed_at <= claimable_run.created_at +
                  (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
              )
            )
              AND (
                command.kind <> 'cancel'
                OR clock_timestamp() < claimable_run.created_at +
                  (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
                OR (
                  command.attempts = 0
                  AND command.updated_at < claimable_run.created_at +
                    (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
                )
              )
              AND (
                command.kind <> 'start'
                OR (COALESCE(command.last_error->>'phase','') NOT IN ('stop-pending','stop-submitted')
                  AND COALESCE(CASE WHEN command.last_error->>'phase'='admitting'
                    THEN jsonb_array_length(command.last_error->'witnesses') END,0) < ${admissionLimit}
                AND NOT EXISTS (
                  SELECT 1
                  FROM ${commandTable} AS cancellation
                  WHERE cancellation.run_id = command.run_id
                    AND cancellation.kind = 'cancel'
                    AND cancellation.status <> 'cancelled'
                ))
              )
              AND (
                (
                  command.status = 'pending'
                  AND command.available_at <= NOW()
                ) OR (
                  command.status = 'delivering'
                  AND command.lease_until <= NOW()
                )
            )
            ORDER BY command.created_at
            LIMIT ${safeLimit}
            FOR UPDATE OF command SKIP LOCKED
          )
          UPDATE ${commandTable} AS command
          SET
            status = 'delivering',
            attempts = command.attempts + 1,
            lease_owner = ${workerId},
            lease_token = command.lease_token + 1,
            lease_until = NOW() + (${claimLeaseMillis} * INTERVAL '1 millisecond'),
            updated_at = clock_timestamp()
          FROM claimable, ${runTable} AS run
          WHERE command.command_id = claimable.command_id
            AND command.run_id = run.run_id
          RETURNING
            command.command_id AS "commandId",
            command.run_id AS "runId",
            run.workflow_name AS "workflowName",
            run.definition_version AS "definitionVersion",
            run.execution_id AS "executionId",
            command.kind,
            command.payload,
            command.status,
            command.attempts,
            run.max_attempts AS "maxAttempts",
            command.lease_owner AS "leaseOwner",
            command.lease_token AS "leaseToken",
            floor(extract(epoch FROM run.created_at) * 1000)::double precision AS "acceptedAtEpochMs"
        `;
        return yield* Effect.forEach(rows, (row) => decodeClaimedCommand(row).pipe(Effect.orDie));
      });

    const settleCommandUpdate = (
      command: WorkflowCommand,
      fields: {
        readonly status: "pending" | "delivered" | "failed";
        readonly delay?: Duration.Input | undefined;
        readonly error?: WorkflowJson | undefined;
      },
      deadline?: number,
    ) => {
      const retry = command.kind === "cancel" && fields.status === "pending";
      const proposedAt = Predicate.isUndefined(fields.delay)
        ? sql`clock_timestamp()`
        : sql`clock_timestamp() + (${Duration.toMillis(fields.delay)} * INTERVAL '1 millisecond')`;
      const availableAt = retry ? sql`proposal.retry_at` : proposedAt;
      const delivered = fields.status === "delivered";
      const timestamp = Predicate.isUndefined(deadline) ? sql`NOW()` : sql`clock_timestamp()`;
      const deadlineCondition = Predicate.isUndefined(deadline)
        ? sql``
        : sql`AND clock_timestamp() <= ${new Date(deadline)}`;
      const startCancellationDeadlineCondition =
        command.kind === "start"
          ? sql`AND NOT EXISTS (
              SELECT 1 FROM ${runTable} AS start_run
              WHERE start_run.run_id=${command.runId}
                AND (${fields.status}::text<>'delivered' OR clock_timestamp() >
                  start_run.created_at +
                    (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond'))
                AND EXISTS (
                  SELECT 1 FROM ${commandTable} AS cancellation
                  WHERE cancellation.run_id=${command.runId} AND cancellation.kind='cancel'
                    AND cancellation.status <> 'cancelled'
                )
            )`
          : sql``;
      return Effect.gen(function* () {
        // Lock first, then compare the exact proposed time with the strict
        // claim boundary. A miss leaves the delivering lease untouched.
        if (retry && !(yield* lockClaim(command, "cancel"))) return false;
        const proposal = retry ? sql`FROM (SELECT ${proposedAt} AS retry_at) proposal` : sql``;
        const eligible = retry
          ? sql`AND proposal.retry_at < (
          SELECT created_at + (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
          FROM ${runTable} WHERE run_id=${command.runId})`
          : sql``;
        const rows = yield* sql`
          UPDATE ${commandTable}
          SET
            status = ${fields.status},
            available_at = ${availableAt},
            lease_owner = NULL,
            lease_until = NULL,
            delivered_at = CASE WHEN ${delivered} THEN ${timestamp} ELSE delivered_at END,
            last_error = CASE WHEN kind='start' AND ${fields.status}::text='pending'
              AND last_error->>'phase'='admitting' THEN last_error
              ELSE ${Predicate.isUndefined(fields.error) ? sql`NULL::jsonb` : jsonb(fields.error)} END,
            updated_at = ${timestamp}
          ${proposal}
          WHERE command_id = ${command.commandId}
            AND run_id=${command.runId} AND kind=${command.kind} AND attempts=${command.attempts}
            AND status = 'delivering'
            AND lease_owner = ${command.leaseOwner}
            AND lease_token = ${command.leaseToken}
            ${deadlineCondition}
            ${eligible}
            AND (kind<>'start' OR (
              COALESCE(last_error->>'phase','') NOT IN ('stop-pending','stop-submitted')
              AND (${fields.status}::text<>'failed' OR NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(${admissions}) witness
                WHERE witness<>${admission(command)}))))
            ${startCancellationDeadlineCondition}
          RETURNING command_id
        `;
        return rows.length > 0;
      });
    };

    const settleCommand = (
      command: WorkflowCommand,
      fields: {
        readonly status: "pending" | "delivered" | "failed";
        readonly delay?: Duration.Input | undefined;
        readonly error?: WorkflowJson | undefined;
      },
      deadline?: number,
    ) => {
      const operation = settleCommandUpdate(command, fields, deadline);
      if (Predicate.isUndefined(deadline))
        return command.kind === "cancel" && fields.status === "pending"
          ? sql.withTransaction(operation)
          : operation;
      return transactionBeforeDeadline(operation, deadline).pipe(
        Effect.map((result) => (result._tag === "Completed" ? result.value : false)),
      );
    };

    const decodeRun = (row: unknown) =>
      decodeWorkflowRun(row).pipe(
        Effect.map((decoded) => {
          const { updatedAtExact, ...run } = decoded;
          if (Predicate.isNotUndefined(updatedAtExact))
            exactUpdatedAtByRun.set(run, updatedAtExact);
          return run;
        }),
        Effect.orDie,
      );

    const selectRunFields = sql`
      run_id AS "runId",
      workflow_name AS "workflowName",
      definition_version AS "definitionVersion",
      execution_id AS "executionId",
      status,
      result,
      error,
      created_at AS "createdAt",
      updated_at AS "updatedAt",
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') AS "updatedAtExact"
    `;

    const getRun = (runId: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`
          SELECT ${selectRunFields}
          FROM ${runTable}
          WHERE run_id = ${runId}
          LIMIT 1
        `;
        return Predicate.isUndefined(rows[0]) ? undefined : yield* decodeRun(rows[0]);
      });

    const getRunForEnqueueReplay: WorkflowStoreService["getRunForEnqueueReplay"] = (input) =>
      Effect.gen(function* () {
        const payload = jsonb(input.payload);
        const principal = Predicate.isUndefined(input.principal) ? null : jsonb(input.principal);
        const rows = yield* sql`
          SELECT ${selectRunFields}
          FROM ${runTable}
          WHERE run_id=${input.runId}
            AND workflow_name=${input.workflowName}
            AND definition_version=${input.definitionVersion}
            AND execution_id=${input.executionId}
            AND idempotency_key=${input.idempotencyKey}
            AND visibility_key=${input.visibilityKey}
            AND principal IS NOT DISTINCT FROM ${principal}
            AND input=${payload}
            AND max_attempts=${input.maxAttempts ?? defaultWorkflowMaxAttempts}
            ${input.runAfter === undefined ? sql`` : sql`AND run_after=${input.runAfter}`}
            AND EXISTS (
              SELECT 1 FROM ${commandTable} AS start_command
              WHERE start_command.command_id=${`start:${input.runId}`}
                AND start_command.run_id=${input.runId}
                AND start_command.kind='start'
                AND start_command.payload=${payload}
            )
          LIMIT 1
        `;
        return Predicate.isUndefined(rows[0]) ? undefined : yield* decodeRun(rows[0]);
      });

    const getRunForCurrentCancellationAcknowledgement: WorkflowStoreService["getRunForCurrentCancellationAcknowledgement"] =
      (command) =>
        Effect.gen(function* () {
          const rows = yield* sql`
            SELECT
              run.run_id AS "runId",
              run.workflow_name AS "workflowName",
              run.definition_version AS "definitionVersion",
              run.execution_id AS "executionId",
              run.status,
              run.result,
              run.error,
              run.created_at AS "createdAt",
              run.updated_at AS "updatedAt"
            FROM ${runTable} AS run
            INNER JOIN ${commandTable} AS cancellation
              ON cancellation.run_id = run.run_id
            WHERE run.run_id = ${command.runId}
              AND cancellation.command_id = ${command.commandId}
              AND cancellation.kind = 'cancel'
              AND cancellation.status = 'delivering'
              AND cancellation.attempts = ${command.attempts}
              AND cancellation.lease_owner = ${command.leaseOwner}
              AND cancellation.lease_token = ${command.leaseToken}
            LIMIT 1
          `;
          return Predicate.isUndefined(rows[0]) ? undefined : yield* decodeRun(rows[0]);
        });

    const hasCancellationRequest: WorkflowStoreService["hasCancellationRequest"] = (runId) =>
      Effect.map(
        sql`SELECT command_id FROM ${commandTable}
          WHERE run_id=${runId} AND kind='cancel' AND status <> 'cancelled'
          LIMIT 1`,
        (rows) => rows.length > 0,
      );

    // Always take the run before its command. Claim can replace a lease
    // without updating the run, so retain both locks through the write.
    const lockClaim = (command: WorkflowCommand, kind: "start" | "cancel") =>
      Effect.gen(function* () {
        const acceptedAt = command.acceptedAtEpochMs;
        if (
          command.kind !== kind ||
          command.status !== "delivering" ||
          acceptedAt === undefined ||
          !Number.isSafeInteger(acceptedAt)
        )
          return false;
        const locked = yield* sql`SELECT run_id FROM ${runTable}
        WHERE run_id=${command.runId} AND workflow_name=${command.workflowName}
          AND definition_version=${command.definitionVersion} AND execution_id=${command.executionId}
          AND created_at=${new Date(acceptedAt)}
          AND status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
        FOR UPDATE`;
        if (locked.length !== 1) return false;
        const kindMatch = kind === "start" ? sql`kind='start'` : sql`kind='cancel'`;
        const claimed = yield* sql`SELECT command_id FROM ${commandTable}
        WHERE command_id=${command.commandId} AND run_id=${command.runId}
          AND ${kindMatch} AND status='delivering' AND attempts=${command.attempts}
          AND lease_owner=${command.leaseOwner} AND lease_token=${command.leaseToken}
        FOR UPDATE`;
        return claimed.length === 1;
      });

    // A reclaim changes the lease but not the identity of an in-flight
    // engine call. Keep the old single-witness representation readable.
    const admission = (command: WorkflowCommand) =>
      jsonb({
        phase: "admitting",
        runId: command.runId,
        commandId: command.commandId,
        executionId: command.executionId,
        workflowName: command.workflowName,
        definitionVersion: command.definitionVersion,
        acceptedAt: command.acceptedAtEpochMs ?? null,
        owner: command.leaseOwner,
        token: command.leaseToken,
        attempts: command.attempts,
      });

    const beginClaimedStart: WorkflowStoreService["beginClaimedStart"] = (command) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (!(yield* lockClaim(command, "start"))) return false;
          if (yield* hasCancellationRequest(command.runId)) return false;
          const admitted = yield* sql`UPDATE ${commandTable} SET last_error=jsonb_build_object(
              'phase','admitting','witnesses',${admissions} || jsonb_build_array(${admission(command)}))
            WHERE command_id=${command.commandId} AND kind='start'
              AND jsonb_array_length(${admissions}) < ${admissionLimit}
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${admissions}) witness
                WHERE witness=${admission(command)})
              AND COALESCE(last_error->>'phase','') NOT IN ('stop-pending','stop-submitted')
              AND NOT EXISTS (SELECT 1 FROM ${runTable} other
                WHERE other.execution_id=${command.executionId} AND other.run_id<>${command.runId})
            RETURNING command_id`;
          return admitted.length === 1;
        }),
      );

    const matchesSuppression = (
      input: Parameters<WorkflowStoreService["suppressUnclaimedStart"]>[0],
    ) =>
      input.command.workflowName === input.workflowName &&
      input.command.definitionVersion === input.definitionVersion &&
      input.command.executionId === input.executionId &&
      input.command.runId === input.runId &&
      input.command.acceptedAtEpochMs === input.acceptedAtEpochMs &&
      input.deadlineEpochMs === input.acceptedAtEpochMs + acceptedChildFinalizationWindowMillis;

    const suppressUnclaimedStart: WorkflowStoreService["suppressUnclaimedStart"] = (input) => {
      const operation = Effect.gen(function* () {
        if (!matchesSuppression(input) || !(yield* lockClaim(input.command, "cancel")))
          return false;
        const suppressed = yield* sql`UPDATE ${commandTable}
          SET status='cancelled', lease_owner=NULL, lease_until=NULL,
            last_error=${jsonb({ message: "Workflow start was fenced before its first claim" })},
            updated_at=clock_timestamp()
          WHERE command_id=${`start:${input.runId}`} AND run_id=${input.runId}
            AND kind='start' AND status='pending' AND attempts=0
            AND EXISTS (
              SELECT 1 FROM ${runTable} AS run
              WHERE run.run_id=${input.runId}
                AND run.workflow_name=${input.workflowName}
                AND run.definition_version=${input.definitionVersion}
                AND run.execution_id=${input.executionId}
                AND run.created_at=${new Date(input.acceptedAtEpochMs)}
            )
            AND clock_timestamp() < ${new Date(input.deadlineEpochMs)}
          RETURNING command_id`;
        if (suppressed.length !== 1) return false;

        const terminalized = yield* sql`UPDATE ${runTable}
          SET status='cancelled',
            completed_at=clock_timestamp(),
            updated_at=clock_timestamp()
          WHERE run_id=${input.runId}
            AND workflow_name=${input.workflowName}
            AND definition_version=${input.definitionVersion}
            AND execution_id=${input.executionId}
            AND created_at=${new Date(input.acceptedAtEpochMs)}
            AND status='pending'
            AND clock_timestamp() < ${new Date(input.deadlineEpochMs)}
          RETURNING run_id`;
        if (terminalized.length !== 1) return yield* new UnclaimedStartSuppressionConflict();
        return true;
      });
      return transactionBeforeDeadline(operation, input.deadlineEpochMs).pipe(
        Effect.catchTag("UnclaimedStartSuppressionConflict", () =>
          Effect.succeed({ _tag: "Completed" as const, value: false }),
        ),
        Effect.map((result) => (result._tag === "Completed" ? result.value : false)),
      );
    };

    const suppressClaimedStart: WorkflowStoreService["suppressClaimedStart"] = (command) => {
      const acceptedAt = command.acceptedAtEpochMs;
      if (!Predicate.isNotUndefined(acceptedAt) || !Number.isSafeInteger(acceptedAt))
        return Effect.succeed(false);
      const deadline = acceptedAt + acceptedChildFinalizationWindowMillis;
      const proof: WorkflowJson = {
        message:
          "Workflow start was skipped before its first engine call under a durable cancellation request",
        commandId: command.commandId,
        attempts: command.attempts,
        leaseOwner: command.leaseOwner,
        leaseToken: command.leaseToken,
        acceptedAtEpochMs: acceptedAt,
      };
      const operation = Effect.gen(function* () {
        const locked = yield* sql`SELECT run_id FROM ${runTable}
            WHERE run_id=${command.runId}
              AND workflow_name=${command.workflowName}
              AND definition_version=${command.definitionVersion}
              AND execution_id=${command.executionId}
              AND created_at=${new Date(acceptedAt)}
              AND clock_timestamp() <= ${new Date(deadline)}
            FOR UPDATE`;
        if (locked.length !== 1) return false;
        const cancellations = yield* sql`SELECT command_id FROM ${commandTable}
            WHERE run_id=${command.runId} AND kind='cancel' AND status <> 'cancelled'
            LIMIT 1`;
        if (cancellations.length === 0) return false;
        const runs = yield* sql`UPDATE ${runTable}
            SET status='cancelled', error=${jsonb(proof)},
              completed_at=COALESCE(completed_at, clock_timestamp()),
              updated_at=clock_timestamp()
            WHERE run_id=${command.runId}
              AND workflow_name=${command.workflowName}
              AND definition_version=${command.definitionVersion}
              AND execution_id=${command.executionId}
              AND created_at=${new Date(acceptedAt)}
              AND status='pending'
              AND clock_timestamp() <= ${new Date(deadline)}
            RETURNING run_id`;
        if (runs.length !== 1) return false;
        const starts = yield* sql`UPDATE ${commandTable}
            SET status='cancelled', lease_owner=NULL, lease_until=NULL,
              last_error=${jsonb(proof)}, updated_at=clock_timestamp()
            WHERE command_id=${command.commandId} AND run_id=${command.runId}
              AND kind='start' AND status='delivering' AND attempts=1
              AND lease_owner=${command.leaseOwner} AND lease_token=${command.leaseToken}
              AND clock_timestamp() <= ${new Date(deadline)}
              AND EXISTS (
                SELECT 1 FROM ${commandTable} AS cancellation
                WHERE cancellation.run_id=${command.runId} AND cancellation.kind='cancel'
                  AND cancellation.status <> 'cancelled'
              )
            RETURNING command_id`;
        if (starts.length !== 1)
          return yield* Effect.fail(
            workflowStoreError(
              "Claimed workflow start changed while cancellation proof was being persisted",
              "suppress claimed workflow start",
            ),
          );
        return true;
      });
      return transactionBeforeDeadline(operation, deadline).pipe(
        Effect.map((result) => (result._tag === "Completed" ? result.value : false)),
      );
    };

    // A late reply can only record evidence of the exact admission. It
    // cannot consume a successor's lease or grant itself interrupt authority.
    const queueLateStop = (command: WorkflowCommand) =>
      Effect.gen(function* () {
        const acceptedAt = command.acceptedAtEpochMs;
        if (command.kind !== "start" || command.status !== "delivering" || acceptedAt === undefined)
          return false;
        const runs = yield* sql`SELECT run_id FROM ${runTable}
        WHERE run_id=${command.runId} AND workflow_name=${command.workflowName}
          AND definition_version=${command.definitionVersion} AND execution_id=${command.executionId}
          AND created_at=${new Date(acceptedAt)} AND status='pending' FOR UPDATE`;
        if (runs.length !== 1) return false;
        const queued = yield* sql`UPDATE ${commandTable} AS start
        SET last_error=${admission(command)} || jsonb_build_object('phase','stop-pending',
          'cancelId',(SELECT c.command_id FROM ${commandTable} c WHERE c.run_id=start.run_id
            AND c.kind='cancel' AND c.status<>'cancelled' ORDER BY c.command_id LIMIT 1),
          'currentOwner',start.lease_owner,'currentToken',start.lease_token,'currentAttempts',start.attempts)
        WHERE start.command_id=${command.commandId} AND start.run_id=${command.runId}
          AND start.kind='start' AND start.status IN ('delivering','pending')
          AND start.attempts>=${command.attempts} AND start.lease_token>=${command.leaseToken}
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(${admissions}) witness
            WHERE witness=${admission(command)})
          AND EXISTS (SELECT 1 FROM ${commandTable} c WHERE c.run_id=start.run_id
            AND c.kind='cancel' AND c.status<>'cancelled')
        RETURNING command_id`;
        return queued.length === 1;
      });

    // Use the durable cancellation fence, not a worker's expired lease.
    // The one-way reservation survives timeout, loss of reply and restart.
    const takeStop = (
      only?: WorkflowCommand,
      definitions?: ReadonlyArray<{ readonly name: string; readonly version: string }>,
    ) =>
      Effect.gen(function* () {
        const filter = only
          ? sql`AND s.command_id=${only.commandId} AND s.run_id=${only.runId}
        AND s.lease_token=${only.leaseToken} AND s.lease_owner=${only.leaseOwner}`
          : sql``;
        const supported =
          definitions === undefined
            ? sql``
            : sql`AND EXISTS (
          SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(definitions)}::jsonb) AS def(name text,version text)
          WHERE def.name=r.workflow_name AND def.version=r.definition_version)`;
        const rows = yield* sql`WITH candidate AS (
        SELECT s.command_id,s.status,s.last_error,r.workflow_name,r.definition_version,r.execution_id
        FROM ${runTable} r JOIN ${commandTable} s ON s.run_id=r.run_id
        WHERE r.status='pending' AND s.status IN ('delivering','pending') AND s.kind='start'
          AND s.last_error->>'phase'='stop-pending'
          AND ((s.status='delivering' AND s.lease_owner IS NOT NULL) OR (s.status='pending' AND s.lease_owner IS NULL AND s.attempts>0)) ${filter} ${supported}
          AND s.last_error @> jsonb_build_object('runId',r.run_id,'commandId',s.command_id,
            'executionId',r.execution_id,'workflowName',r.workflow_name,'definitionVersion',r.definition_version,
            'acceptedAt',floor(extract(epoch FROM r.created_at)*1000),
            'currentOwner',s.lease_owner,'currentToken',s.lease_token,'currentAttempts',s.attempts)
          AND clock_timestamp()>r.created_at+(${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
          AND EXISTS (SELECT 1 FROM ${commandTable} c WHERE c.run_id=r.run_id AND c.command_id=s.last_error->>'cancelId' AND c.kind='cancel' AND c.status<>'cancelled')
          AND NOT EXISTS (SELECT 1 FROM ${runTable} other WHERE other.execution_id=r.execution_id AND other.run_id<>r.run_id)
        ORDER BY s.command_id LIMIT 1 FOR UPDATE OF r SKIP LOCKED
      ) UPDATE ${commandTable} s SET last_error=s.last_error || '{"phase":"stop-submitted"}'::jsonb
        FROM candidate WHERE s.command_id=candidate.command_id AND s.last_error=candidate.last_error
          AND s.status=candidate.status AND s.last_error @> jsonb_build_object(
            'currentOwner',s.lease_owner,'currentToken',s.lease_token,'currentAttempts',s.attempts)
        RETURNING candidate.workflow_name,candidate.definition_version,candidate.execution_id`;
        return rows[0];
      });

    const processStop = (
      interrupt: Parameters<NonNullable<WorkflowStoreService["recoverLateStart"]>>[0],
      only?: WorkflowCommand,
      definitions?: ReadonlyArray<{ readonly name: string; readonly version: string }>,
    ) =>
      Effect.gen(function* () {
        // A nested transaction would retain its caller's locks past the savepoint.
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return;
        const target = yield* takeStop(only, definitions);
        if (!target) return;
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const result = yield* runEffectBeforeDeadline(
          Effect.suspend(() =>
            interrupt(
              String(target.workflow_name),
              String(target.definition_version),
              String(target.execution_id),
            ),
          ),
          now + workflowReconciliationObservationBudgetMillis,
        );
        if (result._tag === "TimedOut" || Exit.isFailure(result.exit))
          yield* Effect.logWarning("Late admission interrupt outcome remains unknown");
      });

    const markAcceptedStart: WorkflowStoreService["markAcceptedStart"] = (command, onRefused) => {
      const acceptedAt = command.acceptedAtEpochMs;
      if (acceptedAt === undefined || !Number.isSafeInteger(acceptedAt))
        return Effect.succeed(false);
      const deadline = acceptedAt + acceptedChildFinalizationWindowMillis;
      const decision = sql.withTransaction(
        Effect.gen(function* () {
          const current = yield* lockClaim(command, "start");
          const refuse = Effect.gen(function* () {
            const queued = yield* queueLateStop(command);
            return current && queued ? ("stop" as const) : false;
          });
          if (!current) return yield* refuse;
          const cancellation =
            yield* sql`SELECT command_id, clock_timestamp() > ${new Date(deadline)} AS expired
            FROM ${commandTable} WHERE run_id=${command.runId} AND kind='cancel'
              AND status <> 'cancelled' ORDER BY command_id LIMIT 1 FOR UPDATE`;
          if (cancellation[0]?.expired === true) return yield* refuse;
          const runs = yield* sql`UPDATE ${runTable}
            SET status='running', started_at=COALESCE(started_at, clock_timestamp()),
              updated_at=clock_timestamp()
            WHERE run_id=${command.runId}
              AND workflow_name=${command.workflowName}
              AND definition_version=${command.definitionVersion}
              AND execution_id=${command.executionId}
              AND created_at=${new Date(acceptedAt)}
              AND status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
              AND EXISTS (
                SELECT 1 FROM ${commandTable} AS start_command
                WHERE start_command.command_id=${command.commandId}
                  AND start_command.run_id=${command.runId}
                  AND start_command.kind='start' AND start_command.status='delivering'
                  AND COALESCE(start_command.last_error->>'phase','') <> 'stop-submitted'
                  AND start_command.lease_owner=${command.leaseOwner}
                  AND start_command.lease_token=${command.leaseToken}
              )
              AND (
                NOT EXISTS (
                  SELECT 1 FROM ${commandTable} AS cancellation
                  WHERE cancellation.run_id=${command.runId} AND cancellation.kind='cancel'
                    AND cancellation.status <> 'cancelled'
                )
                OR clock_timestamp() <= ${new Date(deadline)}
              )
            RETURNING run_id`;
          if (runs.length === 1) {
            // The current lease established running under the run lock. A
            // stale pending stop for this same execution is no longer needed.
            yield* sql`UPDATE ${commandTable} SET last_error=NULL
              WHERE command_id=${command.commandId} AND run_id=${command.runId}
                AND kind='start' AND status='delivering'
                AND lease_token=${command.leaseToken} AND lease_owner=${command.leaseOwner}
                AND last_error->>'phase'='stop-pending'`;
            return true;
          }
          if (!cancellation.length) return false;
          const expired = yield* sql`SELECT 1 WHERE clock_timestamp() > ${new Date(deadline)}`;
          return expired.length === 1 ? yield* refuse : false;
        }),
      );
      return decision.pipe(
        Effect.flatMap((result) =>
          result === "stop" && onRefused
            ? processStop(() => onRefused, command).pipe(Effect.as(false))
            : Effect.succeed(result === true),
        ),
      );
    };

    const selectRunObservationFields = sql`
      run_id AS "runId",
      workflow_name AS "workflowName",
      definition_version AS "definitionVersion",
      execution_id AS "executionId",
      status,
      result,
      error,
      completed_at AS "completedAt",
      created_at AS "createdAt",
      updated_at AS "updatedAt"
    `;

    const getRunForOwner = (ownerKey: string, workflowName: string, runId: string) =>
      Effect.gen(function* () {
        const rows = yield* sql`
          SELECT ${selectRunObservationFields}
          FROM ${runTable}
          WHERE workflow_name = ${workflowName}
            AND visibility_key = ${ownerKey}
            AND run_id = ${runId}
          LIMIT 1
        `;
        return Predicate.isUndefined(rows[0])
          ? undefined
          : yield* decodeWorkflowRunObservation(rows[0]).pipe(Effect.orDie);
      });

    const listRuns = (
      status: WorkflowRunStatusType,
      limit: number,
      cursor?: WorkflowRunCursor,
      operationDeadline?: number,
    ) =>
      Effect.gen(function* () {
        const cursorCondition = (() => {
          if (Predicate.isUndefined(cursor)) return sql``;
          if (Predicate.isUndefined(cursor.updatedAtExact))
            return sql`AND (updated_at, run_id) > (${cursor.updatedAt}, ${cursor.runId})`;
          return sql`AND (updated_at, run_id) >
            ((${cursor.updatedAtExact}::timestamp AT TIME ZONE 'UTC'), ${cursor.runId})`;
        })();
        const cancellationDeadline = sql`
          CASE WHEN EXISTS (
            SELECT 1 FROM ${commandTable} AS cancellation
            WHERE cancellation.run_id=run.run_id AND cancellation.kind='cancel'
              AND cancellation.status <> 'cancelled'
          ) THEN run.created_at +
            (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
          ELSE NULL END AS "cancellationDeadline"
        `;
        // Keep expired, unresolved cancellation rows visible to the existing
        // reconciler. It reports them as unresolved and skips Workflow.poll;
        // this query grants no new post-deadline acknowledgement or mutation.
        const read = sql`
          SELECT ${selectRunFields}, ${cancellationDeadline}
          FROM ${runTable} AS run
          WHERE status = ${status}
          ${cursorCondition}
          ORDER BY updated_at, run_id
          LIMIT ${normalizeSqlLimit(limit)}
        `.pipe(Effect.flatMap((rows) => Effect.forEach(rows, decodeRun)));
        if (Predicate.isUndefined(operationDeadline)) return yield* read;
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const bounded = yield* transactionBeforeDeadline(
          read,
          Math.min(operationDeadline, now + workflowReconciliationObservationBudgetMillis),
        );
        if (bounded._tag === "TimedOut")
          return yield* Effect.fail(
            workflowStoreError(
              "Workflow run reconciliation list exceeded its operation deadline",
              "list workflow runs",
            ),
          );
        return bounded.value;
      });

    const getRunForReconciliation: WorkflowStoreService["getRunForReconciliation"] = (
      run,
      operationDeadline,
    ) => {
      const createdAt = run.createdAt;
      if (Predicate.isUndefined(createdAt) || !Number.isFinite(createdAt.getTime()))
        return Effect.succeed(undefined);
      return Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const boundedDeadline = Math.min(
          operationDeadline,
          now + workflowReconciliationObservationBudgetMillis,
        );
        const operation = Effect.gen(function* () {
          const locked = yield* lockRunForReconciliation({ ...run, createdAt });
          if (locked.length !== 1) return undefined;

          const runRows = yield* sql`SELECT ${selectRunFields}
            FROM ${runTable} AS run
            WHERE run.run_id=${run.runId}
              AND run.workflow_name=${run.workflowName}
              AND run.definition_version=${run.definitionVersion}
              AND run.execution_id=${run.executionId}
              AND run.created_at=${createdAt}
              AND run.status=${run.status}
              AND run.status NOT IN ${sql.in(terminalWorkflowRunStatuses)}`;
          if (runRows.length !== 1) return undefined;
          const freshRun = yield* decodeRun(runRows[0]);
          const freshCreatedAt = freshRun.createdAt;
          if (
            Predicate.isUndefined(freshCreatedAt) ||
            freshCreatedAt.getTime() !== createdAt.getTime()
          )
            return undefined;
          const exactFreshRun = { ...freshRun, createdAt: freshCreatedAt };

          const currentCancellation = yield* readCurrentReconciliationCancellation(
            run.runId,
            createdAt,
          );
          if (currentCancellation._tag === "Invalid") return undefined;
          const cancellation =
            currentCancellation._tag === "Present" ? currentCancellation.value : undefined;
          const cancellationDeadline = Predicate.isUndefined(cancellation)
            ? null
            : new Date(cancellation.acceptedAtEpochMs + acceptedChildFinalizationWindowMillis);
          return {
            run: { ...exactFreshRun, cancellationDeadline },
            cancellation,
          };
        });
        const bounded = yield* transactionBeforeDeadline(operation, boundedDeadline);
        return bounded._tag === "Completed" ? bounded.value : undefined;
      });
    };

    const listRunsForOwner = (
      ownerKey: string,
      workflowName: string,
      statuses: ReadonlyArray<WorkflowRunStatusType>,
      limit: number,
      cursor?: WorkflowRunObservationCursor,
    ) =>
      Effect.gen(function* () {
        const statusCondition =
          statuses.length === 0 ? sql`` : sql`AND status IN ${sql.in(statuses)}`;
        const cursorCondition = Predicate.isUndefined(cursor)
          ? sql``
          : sql`AND (created_at, run_id) < (${cursor.createdAt}, ${cursor.runId})`;
        const rows = yield* sql`
          SELECT ${selectRunObservationFields}
          FROM ${runTable}
          WHERE workflow_name = ${workflowName}
            AND visibility_key = ${ownerKey}
          ${statusCondition}
          ${cursorCondition}
          ORDER BY created_at DESC, run_id DESC
          LIMIT ${normalizeSqlLimit(limit)}
        `;
        return yield* Effect.forEach(rows, (row) =>
          decodeWorkflowRunObservation(row).pipe(Effect.orDie),
        );
      });

    const updateRun = (
      runId: string,
      status: WorkflowRunStatusType,
      details: Parameters<WorkflowStoreService["markRun"]>[2],
      deadline?: number,
      respectCancellationDeadline = false,
    ) => {
      const deadlineCondition = Predicate.isUndefined(deadline)
        ? sql``
        : sql`AND clock_timestamp() <= ${new Date(deadline)}`;
      const cancellationDeadlineCondition = respectCancellationDeadline
        ? sql`AND (
            NOT EXISTS (
              SELECT 1 FROM ${commandTable} AS cancellation
              WHERE cancellation.run_id=${runId} AND cancellation.kind='cancel'
                AND cancellation.status <> 'cancelled'
            )
            OR clock_timestamp() <= created_at +
              (${acceptedChildFinalizationWindowMillis} * INTERVAL '1 millisecond')
          )`
        : sql``;
      return sql`
        UPDATE ${runTable}
        ${updateRunAssignments(status, details, Predicate.isNotUndefined(deadline))}
        WHERE run_id = ${runId}
          AND status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
          ${deadlineCondition}
          ${cancellationDeadlineCondition}
        RETURNING run_id
      `;
    };

    const updateRunAssignments = (
      status: WorkflowRunStatusType,
      details: Parameters<WorkflowStoreService["markRun"]>[2],
      useWallClock: boolean,
    ) => {
      const result = details?.result;
      const error = details?.error;
      const hasResult = Predicate.isNotUndefined(result);
      const hasError = Predicate.isNotUndefined(error);
      const resultValue = Predicate.isNotUndefined(result) ? jsonb(result) : null;
      const errorValue = Predicate.isNotUndefined(error) ? jsonb(error) : null;
      const started = status === "running";
      const terminal = isTerminalWorkflowRunStatus(status);
      const timestamp = useWallClock ? sql`clock_timestamp()` : sql`NOW()`;
      return sql`
        SET
          status = ${status},
          result = CASE WHEN ${hasResult} THEN ${resultValue} ELSE result END,
          error = CASE WHEN ${hasError} THEN ${errorValue} ELSE error END,
          started_at = COALESCE(started_at, ${started ? timestamp : null}),
          completed_at = CASE
            WHEN ${terminal} THEN COALESCE(completed_at, ${timestamp})
            ELSE completed_at
          END,
          updated_at = ${timestamp}
      `;
    };

    const reconciliationCancellationPayloadIdentityCondition = (
      cancellation: WorkflowReconciliationCancellation,
    ) => {
      if (Predicate.isUndefined(cancellation.payloadJson)) return sql`AND false`;
      if (Predicate.isNull(cancellation.payloadJson)) return sql`AND cancellation.payload IS NULL`;
      return sql`AND cancellation.payload::text=${cancellation.payloadJson}`;
    };

    const updateRunFromReconciliation = (
      snapshot: WorkflowReconciliationSnapshot,
      status: WorkflowRunStatusType,
      details: Parameters<WorkflowStoreService["markRun"]>[2],
      operationDeadline: number,
      cancellation: WorkflowReconciliationCancellation | undefined,
      cancellationDeadline: number | undefined,
    ) => {
      const run = snapshot.run;
      const createdAt = run.createdAt;
      const cancellationIdentityCondition = Predicate.isUndefined(cancellation)
        ? sql`AND NOT EXISTS (
            SELECT 1 FROM ${commandTable} AS cancellation
            WHERE cancellation.run_id=${run.runId} AND cancellation.kind='cancel'
              AND cancellation.status <> 'cancelled'
          )`
        : sql`AND EXISTS (
            SELECT 1 FROM ${commandTable} AS cancellation
            WHERE cancellation.command_id=${cancellation.commandId}
              AND cancellation.run_id=${run.runId} AND cancellation.kind='cancel'
              AND cancellation.status <> 'cancelled'
              AND cancellation.attempts=${cancellation.attempts}
              AND cancellation.lease_owner IS NOT DISTINCT FROM ${cancellation.leaseOwner}
              AND cancellation.lease_token IS NOT DISTINCT FROM ${cancellation.leaseToken}
              ${reconciliationCancellationPayloadIdentityCondition(cancellation)}
          )`;
      const cancellationDeadlineCondition = Predicate.isUndefined(cancellationDeadline)
        ? sql``
        : sql`AND clock_timestamp() <= ${new Date(cancellationDeadline)}`;
      return sql`
        UPDATE ${runTable}
        ${updateRunAssignments(status, details, true)}
        WHERE run_id=${run.runId}
          AND workflow_name=${run.workflowName}
          AND definition_version=${run.definitionVersion}
          AND execution_id=${run.executionId}
          AND created_at=${createdAt}
          AND status=${run.status}
          AND status NOT IN ${sql.in(terminalWorkflowRunStatuses)}
          AND clock_timestamp() <= ${new Date(operationDeadline)}
          ${cancellationIdentityCondition}
          ${cancellationDeadlineCondition}
        RETURNING run_id
      `;
    };

    const markRun: WorkflowStoreService["markRun"] = (runId, status, details) =>
      updateRun(runId, status, details).pipe(Effect.asVoid);

    const markRunFromReconciliation: WorkflowStoreService["markRunFromReconciliation"] = (
      snapshot,
      status,
      operationDeadline,
      details,
    ) => {
      const run = snapshot.run;
      const createdAt = run.createdAt;
      if (
        Predicate.isUndefined(createdAt) ||
        !Number.isFinite(createdAt.getTime()) ||
        (Predicate.isNotUndefined(operationDeadline) && !Number.isFinite(operationDeadline))
      ) {
        return Effect.succeed(false);
      }

      return Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const boundedOperationDeadline = Math.min(
          operationDeadline ?? Number.POSITIVE_INFINITY,
          now + workflowReconciliationObservationBudgetMillis,
        );
        const operation = Effect.gen(function* () {
          const locked = yield* lockRunForReconciliation(run);
          if (locked.length !== 1) return false;

          // listRuns is only a batch snapshot. Re-read cancellation while holding
          // the same run row lock used by enqueueCommand to order a new cancel.
          const currentCancellation = yield* readCurrentReconciliationCancellation(
            run.runId,
            createdAt,
          );
          if (
            currentCancellation._tag === "Invalid" ||
            !sameObservedCancellation(snapshot.cancellation, currentCancellation)
          )
            return false;
          const cancellation =
            currentCancellation._tag === "Present" ? currentCancellation.value : undefined;
          const cancellationDeadline = Predicate.isUndefined(cancellation)
            ? undefined
            : cancellation.acceptedAtEpochMs + acceptedChildFinalizationWindowMillis;

          if (Predicate.isNotUndefined(cancellationDeadline)) {
            const effectiveDeadline = Math.min(boundedOperationDeadline, cancellationDeadline);
            if (!(yield* setReconciliationStatementTimeout(effectiveDeadline))) return false;
          }

          const rows = yield* updateRunFromReconciliation(
            snapshot,
            status,
            details,
            boundedOperationDeadline,
            cancellation,
            cancellationDeadline,
          );
          return rows.length === 1;
        });
        return yield* transactionBeforeDeadline(operation, boundedOperationDeadline).pipe(
          Effect.map((result) => (result._tag === "Completed" ? result.value : false)),
        );
      });
    };

    const markRunBeforeDeadline: WorkflowStoreService["markRunBeforeDeadline"] = (
      command,
      status,
      deadline,
      details,
    ) => {
      const accepted = command.acceptedAtEpochMs;
      if (
        accepted === undefined ||
        deadline > accepted + acceptedChildFinalizationWindowMillis ||
        !isTerminalWorkflowRunStatus(status)
      )
        return Effect.succeed(false);
      const operation = Effect.gen(function* () {
        if (!(yield* lockClaim(command, "cancel"))) return false;
        if (!(yield* setReconciliationStatementTimeout(deadline))) return false;
        const rows = yield* updateRun(command.runId, status, details, deadline);
        return rows.length === 1;
      });
      return transactionBeforeDeadline(operation, deadline).pipe(
        Effect.map((result) => (result._tag === "Completed" ? result.value : false)),
      );
    };

    return {
      enqueue,
      enqueueCommand,
      claim,
      getRun,
      getRunForEnqueueReplay,
      getRunForCurrentCancellationAcknowledgement,
      hasCancellationRequest,
      beginClaimedStart,
      suppressUnclaimedStart,
      suppressClaimedStart,
      markAcceptedStart,
      recoverLateStart: (interrupt, definitions) => processStop(interrupt, undefined, definitions),
      listRuns,
      getRunForReconciliation,
      getRunForOwner,
      listRunsForOwner,
      markCommandDelivered: (command, deadline) =>
        settleCommand(
          command,
          {
            status: "delivered",
          },
          deadline,
        ),
      retryCommand: (command, delay, error, deadline) =>
        settleCommand(
          command,
          {
            status: "pending",
            delay,
            error,
          },
          deadline,
        ),
      failCommand: (command, error, deadline) => {
        const operation = Effect.gen(function* () {
          if (command.kind !== "cancel") {
            const locked =
              yield* sql`SELECT run_id FROM ${runTable} WHERE run_id=${command.runId} FOR UPDATE`;
            if (locked.length !== 1) return false;
          }
          const settled = yield* settleCommandUpdate(
            command,
            {
              status: "failed",
              error,
            },
            deadline,
          );
          if (settled && command.kind !== "cancel") {
            const cancellation = yield* sql`SELECT command_id FROM ${commandTable}
                WHERE run_id=${command.runId} AND kind='cancel' AND status <> 'cancelled'
                LIMIT 1`;
            // A failed start attempt cannot prove that an in-flight engine
            // acceptance was absent once a durable cancellation exists.
            if (cancellation.length === 0) yield* markRun(command.runId, "failed", { error });
          }
          return settled;
        });
        if (Predicate.isUndefined(deadline)) return sql.withTransaction(operation);
        return transactionBeforeDeadline(operation, deadline).pipe(
          Effect.map((result) => (result._tag === "Completed" ? result.value : false)),
        );
      },
      markRun,
      markRunFromReconciliation,
      markRunBeforeDeadline,
    };
  });

export const workflowStoreLayer = (
  options: WorkflowStoreOptions = {},
): Layer.Layer<WorkflowStore, never, SqlClient.SqlClient> =>
  Layer.effect(WorkflowStore, makeWorkflowStore(options));

export const isTerminalWorkflowRunStatus = (status: WorkflowRunStatusType): boolean =>
  terminalWorkflowRunStatusSet.has(status);

/**
 * Checks the lease data carried by a claimed command. Authoritative fencing is
 * performed by the store's conditional settlement statements.
 */
export const isWorkflowCommandLeaseCurrent = (
  command: WorkflowCommand,
  workerId: string,
): boolean => command.leaseOwner === workerId && command.leaseToken > 0;

export const allWorkflowRunStatuses = WorkflowRunStatus.literals;
