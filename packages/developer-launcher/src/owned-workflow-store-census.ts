import { Cause, Effect, Option, Schema, type Scope } from "effect";
import { SqlError, type SqlClient } from "effect/unstable/sql";
import {
  WorkflowCommandStatus,
  WorkflowRunStatus,
  workflowTableNamesForOptions,
} from "effect-zero-workflow";
import { WorkflowDatabaseOid } from "./owned-workflow-postgres-credential-binding";
import {
  ownedWorkflowPostgresIdentityForPlan,
  type OwnedWorkflowPostgresIdentity,
} from "./owned-workflow-postgres";

type Identity = OwnedWorkflowPostgresIdentity;
type Sql = SqlClient.SqlClient;
type Plan = Parameters<typeof ownedWorkflowPostgresIdentityForPlan>;
type Dependencies = {
  readonly configuration: Plan[0];
  readonly plan: Plan[1];
  readonly databaseOid: string;
  readonly now: () => number;
  readonly connect: (identity: Identity) => Effect.Effect<Sql, Error, Scope.Scope>;
};
class Unproved extends Schema.TaggedErrorClass<Unproved>()("WorkflowStoreCensusUnproved", {}) {}
const deny = () => Effect.fail(new Unproved({}));
const verifyConnection = (sql: Sql, id: Identity, oid: string) =>
  Effect.gen(function* () {
    const rows = yield* sql`SELECT current_database() AS database, current_user AS role,
 session_user AS login, current_schema() AS schema, d.oid::text AS database_oid,
 pg_catalog.pg_get_userbyid(d.datdba) AS owner,
 pg_catalog.shobj_description(d.oid,'pg_database') AS marker,
 pg_catalog.current_setting('transaction_isolation') AS isolation,
 pg_catalog.current_setting('transaction_read_only') AS readonly
 FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;
    const r = rows[0];
    if (
      !r ||
      ![
        rows.length === 1,
        r.database === id.database,
        r.database_oid === oid,
        r.role === id.apiRole,
        r.login === id.apiRole,
        r.schema === "workflow_state",
        r.owner === id.migrationRole,
        r.marker === id.ownerMarker,
        r.isolation === "repeatable read",
        r.readonly === "on",
      ].every(Boolean)
    )
      return yield* deny();
  });
const verifyStores = (
  sql: Sql,
  id: Identity,
  tables: ReturnType<typeof workflowTableNamesForOptions>,
) =>
  Effect.gen(function* () {
    const rows =
      yield* sql`SELECT c.relname AS name, pg_catalog.pg_get_userbyid(c.relowner) AS owner,
 pg_catalog.pg_get_userbyid(n.nspowner) AS schema_owner,
 pg_catalog.obj_description(n.oid,'pg_namespace') AS marker,
 c.relkind AS kind, c.relpersistence AS persistence, c.relispartition AS partitioned,
 c.relrowsecurity AS rls, pg_catalog.pg_table_is_visible(c.oid) AS visible,
 pg_catalog.has_table_privilege(c.oid,'SELECT') AS readable,
 EXISTS(SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent=c.oid OR i.inhrelid=c.oid) AS inherited
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
 WHERE n.nspname='workflow_state' AND c.relname IN (${tables.run},${tables.command})`;
    const names = new Set([tables.run, tables.command]);
    for (const r of rows) {
      if (
        ![
          typeof r.name === "string" && names.delete(r.name),
          r.owner === id.migrationRole,
          r.schema_owner === id.migrationRole,
          r.marker === id.ownerMarker,
          r.kind === "r",
          r.persistence === "p",
          r.partitioned === false,
          r.rls === false,
          r.visible === true,
          r.readable === true,
          r.inherited === false,
        ].every(Boolean)
      )
        return yield* deny();
    }
    if (names.size !== 0) return yield* deny();
  });
const positive = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2147483647));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const counts = { count: positive, delayed: count, invalid: Schema.Literal(0) };
const run = Schema.Struct({ ...counts, status: WorkflowRunStatus });
const command = Schema.Struct({ ...counts, status: WorkflowCommandStatus, leases: count });
const strict = { onExcessProperty: "error" } as const;
const readRuns = (sql: Sql, name: string, at: number) =>
  Effect.gen(function* () {
    const raw = yield* sql`SELECT status, COUNT(*)::int AS count,
 COUNT(*) FILTER (WHERE status='pending' AND run_after > pg_catalog.to_timestamp(${at} / 1000.0))::int AS delayed,
 COUNT(*) FILTER (WHERE run_after IS NULL OR NOT pg_catalog.isfinite(run_after))::int AS invalid
 FROM workflow_state.${sql(name)} GROUP BY status`;
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(run))(raw, strict);
    const runStatuses = { pending: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 };
    let delayedRuns = 0;
    for (const r of rows) {
      if (runStatuses[r.status] !== 0 || r.delayed > (r.status === "pending" ? r.count : 0))
        return yield* deny();
      runStatuses[r.status] = r.count;
      delayedRuns += r.delayed;
    }
    return {
      runStatuses,
      delayedRuns,
      unresolvedRunCount: runStatuses.pending + runStatuses.running,
    };
  });
const readCommands = (sql: Sql, name: string, at: number) =>
  Effect.gen(function* () {
    const raw = yield* sql`SELECT status, COUNT(*)::int AS count,
 COUNT(*) FILTER (WHERE status='pending' AND available_at > pg_catalog.to_timestamp(${at} / 1000.0))::int AS delayed,
 COUNT(*) FILTER (WHERE status='delivering' AND lease_until > pg_catalog.to_timestamp(${at} / 1000.0))::int AS leases,
 COUNT(*) FILTER (WHERE available_at IS NULL OR NOT pg_catalog.isfinite(available_at)
 OR (status='delivering' AND (lease_until IS NULL OR NOT pg_catalog.isfinite(lease_until) OR lease_owner IS NULL))
 OR (status<>'delivering' AND (lease_until IS NOT NULL OR lease_owner IS NOT NULL)))::int AS invalid
 FROM workflow_state.${sql(name)} GROUP BY status`;
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(command))(raw, strict);
    const commandStatuses = { pending: 0, delivering: 0, delivered: 0, failed: 0, cancelled: 0 };
    let delayedCommands = 0;
    let activeCommandLeases = 0;
    for (const r of rows) {
      if (
        commandStatuses[r.status] !== 0 ||
        r.delayed > (r.status === "pending" ? r.count : 0) ||
        r.leases > (r.status === "delivering" ? r.count : 0)
      )
        return yield* deny();
      commandStatuses[r.status] = r.count;
      delayedCommands += r.delayed;
      activeCommandLeases += r.leases;
    }
    return {
      commandStatuses,
      delayedCommands,
      activeCommandLeases,
      unresolvedCommandCount:
        commandStatuses.pending + commandStatuses.delivering + commandStatuses.failed,
    };
  });
// Trusted composition supplies a dedicated authenticated connection and a current
// independently bound OID. It must exclude concurrent schema replacement.
export const inspectWorkflowStore = ({
  configuration,
  plan,
  databaseOid,
  connect,
  now,
}: Dependencies) => {
  const pinned = structuredClone({ configuration, plan });
  return Effect.scoped(
    Effect.gen(function* () {
      const id = yield* ownedWorkflowPostgresIdentityForPlan(pinned.configuration, pinned.plan);
      if (!Schema.is(WorkflowDatabaseOid)(databaseOid)) return yield* deny();
      const sql = yield* connect({ ...id });
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* deny();
      const tables = workflowTableNamesForOptions({
        runTablePrefix: id.runStore,
        commandTablePrefix: id.commandStore,
      });
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
          const observedAt = now();
          if (!Number.isSafeInteger(observedAt) || observedAt < 0) return yield* deny();
          yield* verifyConnection(sql, id, databaseOid);
          yield* verifyStores(sql, id, tables);
          const runs = yield* readRuns(sql, tables.run, observedAt);
          const commands = yield* readCommands(sql, tables.command, observedAt);
          return {
            databaseOid,
            executionDatabaseIdentity: id.executionDatabaseIdentity,
            groupDigest: id.groupDigest,
            runStore: id.runStore,
            commandStore: id.commandStore,
            observedAt,
            ...runs,
            ...commands,
            readOnlySnapshot: true as const,
            providerCessationProven: false as const,
          };
        }),
      );
    }),
  ).pipe(
    Effect.flatMap((result) => {
      const end = now();
      if (!Number.isSafeInteger(end) || end < result.observedAt || end - result.observedAt > 15000)
        return deny();
      return Effect.succeed(result);
    }),
    Effect.timeout("5 seconds"),
    // SqlClient promotes failed COMMIT and ROLLBACK statements to defects.
    // Replace only driver defects and typed failures, preserving other reasons.
    Effect.catchCause((cause) =>
      Effect.failCause(
        Cause.fromReasons(
          cause.reasons.map((reason) => {
            if (
              Cause.isFailReason(reason) ||
              (Cause.isDieReason(reason) && SqlError.isSqlError(reason.defect))
            )
              return Cause.makeFailReason(new Unproved({}));
            return reason;
          }),
        ),
      ),
    ),
  );
};
export const workflowStoreSettled = (input: Dependencies) =>
  inspectWorkflowStore(input).pipe(
    Effect.map(
      (s) =>
        s.unresolvedRunCount === 0 &&
        s.unresolvedCommandCount === 0 &&
        s.delayedRuns === 0 &&
        s.delayedCommands === 0 &&
        s.activeCommandLeases === 0,
    ),
  );
