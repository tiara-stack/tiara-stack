import { Cause, Effect, Option, Schema, type Scope } from "effect";
import { SqlError, type SqlClient as Client } from "effect/unstable/sql";
type SqlClient = Client.SqlClient;
import { WorkflowDatabaseOid } from "./owned-workflow-postgres-credential-binding";
import {
  ownedWorkflowPostgresIdentityForPlan,
  type OwnedWorkflowPostgresIdentity as Identity,
} from "./owned-workflow-postgres";
import { parseJsonWithoutDuplicateKeys } from "./owned-workflow-postgres-infisical";

class Unverified extends Schema.TaggedErrorClass<Unverified>()("ClusterActivityUnverified", {}) {}
const deny = () => Effect.fail(new Unverified({}));
const layout = {
  locks: "shard_id:varchar address:varchar acquired_at:timestamp",
  runners: "machine_id:int4 address:varchar runner:text healthy:bool last_heartbeat:timestamp",
  messages:
    "id:int8 rowid:int8 message_id:varchar shard_id:varchar entity_type:varchar entity_id:varchar kind:int4 tag:varchar payload:text headers:text processed:bool request_id:int8 reply_id:int8 last_reply_id:int8 deliver_at:int8",
  replies: "id:int8 rowid:int8 kind:int4 request_id:int8 payload:text sequence:int4 acked:bool",
  migrations: "migration_id:int4 name:text",
};
const verifyConnection = Effect.fnUntraced(function* (sql: SqlClient, id: Identity, oid: string) {
  const connection =
    yield* sql`SELECT current_database() AS db,current_user AS principal,session_user AS login,
 current_schema() AS namespace,d.oid::text AS oid,pg_catalog.pg_get_userbyid(d.datdba) AS owner,
 pg_catalog.shobj_description(d.oid,'pg_database') AS marker,
 pg_catalog.current_setting('transaction_isolation') AS isolation,
 pg_catalog.current_setting('transaction_read_only') AS ro
 FROM pg_catalog.pg_database d WHERE d.datname=current_database()`;
  const [c] = connection;
  if (
    !c ||
    ![
      connection.length === 1,
      c.db === id.database,
      c.oid === oid,
      c.principal === id.apiRole,
      c.login === id.apiRole,
      c.namespace === "workflow_state",
      c.owner === id.migrationRole,
      c.marker === id.ownerMarker,
      c.isolation === "repeatable read",
      c.ro === "on",
    ].every(Boolean)
  )
    return yield* deny();
});
const verifyTables = Effect.fnUntraced(function* (sql: SqlClient, id: Identity) {
  for (const [suffix, fields] of Object.entries(layout)) {
    const name = id.clusterStore + "_" + suffix;
    const tables =
      yield* sql`SELECT pg_catalog.array_agg(a.attname::text||':'||t.typname::text ORDER BY a.attnum) AS fields
 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid
 JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
 JOIN pg_catalog.pg_type t ON t.oid=a.atttypid AND t.typnamespace='pg_catalog'::regnamespace
 WHERE n.nspname='workflow_state' AND c.relname=${name}
 AND pg_catalog.pg_get_userbyid(c.relowner)=${id.migrationRole}
 AND pg_catalog.pg_get_userbyid(n.nspowner)=${id.migrationRole}
 AND pg_catalog.obj_description(n.oid,'pg_namespace')=${id.ownerMarker}
 AND c.relkind='r' AND c.relpersistence='p' AND NOT c.relrowsecurity
 AND pg_catalog.pg_table_is_visible(c.oid) AND pg_catalog.has_table_privilege(c.oid,'SELECT')
 AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_inherits i WHERE c.oid IN (i.inhrelid,i.inhparent))
 GROUP BY c.oid LIMIT 2`;
    const available = tables[0]?.fields;
    if (
      tables.length !== 1 ||
      !Array.isArray(available) ||
      !fields.split(" ").every((field) => available.includes(field))
    )
      return yield* deny();
  }
});
const verifyVersions = Effect.fnUntraced(function* (sql: SqlClient, id: Identity) {
  const versions =
    yield* sql`SELECT migration_id,name FROM ${sql(id.clusterStore + "_migrations")} ORDER BY migration_id LIMIT 3`;
  if (
    versions.length !== 2 ||
    versions[0]?.migration_id !== 1 ||
    versions[0].name !== "create_tables" ||
    versions[1]?.migration_id !== 2 ||
    versions[1].name !== "entity_type_size"
  )
    return yield* deny();
});
const objectJson = (text: unknown) => {
  if (typeof text !== "string") return false;
  try {
    const value = parseJsonWithoutDuplicateKeys(text);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
};
const validEnvelope = (r: Record<string, unknown>) => {
  if (r.kind === 0)
    return (
      typeof r.tag === "string" &&
      r.tag.length > 0 &&
      objectJson(r.payload) &&
      objectJson(r.headers)
    );
  return (
    (r.kind === 1 || r.kind === 2) && r.tag === null && r.payload === null && r.headers === null
  );
};
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const observe = Effect.fnUntraced(function* (sql: SqlClient, id: Identity, observedAt: number) {
  const table = (suffix: keyof typeof layout) => sql(id.clusterStore + "_" + suffix);
  const m = table("messages"),
    r = table("replies");
  const totals = yield* sql`SELECT (SELECT COUNT(*) FROM ${table("locks")})::int AS locks,
 (SELECT COUNT(*) FROM ${table("runners")})::int AS runners,
 (SELECT COUNT(*) FROM ${m})::int AS messages`;
  const [summary] = yield* Schema.decodeUnknownEffect(
    Schema.Tuple([Schema.Struct({ locks: count, runners: count, messages: count })]),
  )(totals);
  if (summary.messages > 4096) return yield* deny();
  // A control message needs its processed original and the same unique terminal.
  // Count duplicates before filtering on processing, address or request identity.
  const rows = yield* sql`SELECT m.kind,m.tag,m.payload,m.headers,
 (m.processed=TRUE AND m.id>0 AND m.request_id>0
 AND (m.deliver_at IS NULL OR m.deliver_at BETWEEN 0 AND ${observedAt})
 AND m.entity_type<>'' AND m.entity_id<>'' AND m.shard_id<>''
 AND (SELECT COUNT(*) FROM ${m} q WHERE q.request_id=m.request_id AND q.kind=0)=1
 AND (SELECT COUNT(*) FROM ${r} t WHERE t.request_id=m.request_id AND t.kind=0)=1
 AND EXISTS(SELECT 1 FROM ${m} q JOIN ${r} t ON t.request_id=q.id AND t.id=q.last_reply_id
 WHERE q.id=m.request_id AND q.request_id=q.id AND q.kind=0 AND q.processed=TRUE
 AND q.shard_id=m.shard_id AND q.entity_type=m.entity_type AND q.entity_id=m.entity_id
 AND t.kind=0 AND t.id>0 AND t.sequence IS NULL AND t.acked=FALSE AND t.id=m.last_reply_id)
 AND ((m.kind=0 AND m.id=m.request_id AND m.reply_id IS NULL)
 OR (m.kind=1 AND (SELECT COUNT(*) FROM ${m} a WHERE a.kind=1 AND a.reply_id=m.reply_id)=1
 AND EXISTS(SELECT 1 FROM ${r} c WHERE c.id=m.reply_id AND c.request_id=m.request_id
 AND c.id>0 AND c.kind IS NULL AND c.sequence>=0 AND c.acked=TRUE))
 OR (m.kind=2 AND m.reply_id IS NULL AND
 (SELECT COUNT(*) FROM ${m} i WHERE i.kind=2 AND i.request_id=m.request_id)=1))) AS linked
 FROM ${m} m ORDER BY m.rowid LIMIT 4097`.unprepared;
  if (rows.length !== summary.messages) return yield* deny();
  const pendingMessages = rows.filter((row) => row.linked !== true || !validEnvelope(row)).length;
  return { ...summary, pendingMessages, observedAt, providerCessationProven: false as const };
});
type Plan = Parameters<typeof ownedWorkflowPostgresIdentityForPlan>;
// Trusted caller pins the plan, OID and clock, authenticates a dedicated API
// connection with bounded cancellation, and excludes concurrent DDL. Counts
// describe only durable activity, never advisory locks or reply settlement.
export const inspectClusterActivity = ({
  configuration,
  plan,
  databaseOid,
  connect,
  now,
}: {
  configuration: Plan[0];
  plan: Plan[1];
  databaseOid: string;
  now: () => number;
  connect: (id: Identity) => Effect.Effect<SqlClient, Error, Scope.Scope>;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      if (!Schema.is(WorkflowDatabaseOid)(databaseOid)) return yield* deny();
      const id = yield* ownedWorkflowPostgresIdentityForPlan(configuration, plan);
      if (!/^w[a-f0-9]{24}_cluster$/.test(id.clusterStore)) return yield* deny();
      const sql = yield* connect({ ...id });
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* deny();
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql.unsafe("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
          const observedAt = now();
          if (!Number.isSafeInteger(observedAt) || observedAt < 0) return yield* deny();
          yield* verifyConnection(sql, id, databaseOid);
          yield* verifyTables(sql, id);
          yield* verifyVersions(sql, id);
          return yield* observe(sql, id, observedAt);
        }),
      );
    }),
  ).pipe(
    Effect.filterOrFail(
      (result) => {
        const end = now();
        return (
          Number.isSafeInteger(end) && end >= result.observedAt && end - result.observedAt <= 5000
        );
      },
      () => new Unverified({}),
    ),
    Effect.timeout("5 seconds"),
    // Transaction finalizers promote SQL failures to defects. Keep all
    // interrupt and independent defect reasons that reach the observer.
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.fromReasons(cause.reasons.map(safeReason))),
    ),
  );

const safeReason = (reason: Cause.Reason<unknown>): Cause.Reason<Unverified> => {
  if (Cause.isInterruptReason(reason)) return reason;
  if (Cause.isDieReason(reason) && !SqlError.isSqlError(reason.defect)) return reason;
  return Cause.makeFailReason(new Unverified({}));
};
