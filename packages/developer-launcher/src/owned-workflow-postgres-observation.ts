import { isDeepStrictEqual } from "node:util";
import { Effect, Schema, type Scope } from "effect";
import {
  ownedWorkflowPostgresIdentityForPlan,
  type OwnedWorkflowPostgresIdentity,
} from "./owned-workflow-postgres";
import { WorkflowDatabaseOid as oid } from "./owned-workflow-postgres-credential-binding";

const text = Schema.String.check(Schema.isPattern(/^\S+$/));
const witness = Schema.Struct({
  authorityId: text,
  serverIdentity: text,
  controlRole: text,
  database: text,
  databaseOid: oid,
  apiOid: oid,
  runnerOid: oid,
  migrationOid: oid,
  revision: text,
  validUntil: Schema.Int,
});
type Witness = typeof witness.Type;
const row = Schema.Struct({
  control_database: text,
  control_role: text,
  database: text,
  database_oid: oid,
  owner_oid: oid,
  database_marker: Schema.NonEmptyString,
  allow_connections: Schema.Literal(true),
  rolname: text,
  role_oid: oid,
  role_marker: Schema.NonEmptyString,
  rolsuper: Schema.Literal(false),
  rolcreatedb: Schema.Literal(false),
  rolcreaterole: Schema.Literal(false),
  rolreplication: Schema.Literal(false),
  rolcanlogin: Schema.Literal(true),
  rolinherit: Schema.Literal(false),
  rolbypassrls: Schema.Literal(false),
  member_of_owner: Schema.Literal(false),
});
// One statement snapshot. Resolve the database owner by OID against the
// independently identified migration role, never by a display name alone.
// Follow every membership edge, even for NOINHERIT roles. UNION visits each
// reachable OID once. The owner itself needs no membership to own the database.
const query = `SELECT current_database() AS control_database, current_user AS control_role,
 d.datname AS database, d.oid::text AS database_oid, d.datdba::text AS owner_oid,
 pg_catalog.shobj_description(d.oid, 'pg_database') AS database_marker,
 d.datallowconn AS allow_connections, r.rolname, r.oid::text AS role_oid,
 pg_catalog.shobj_description(r.oid, 'pg_authid') AS role_marker,
 r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolcanlogin,
 r.rolinherit, r.rolbypassrls,
 EXISTS (
   WITH RECURSIVE memberships(roleid) AS (
     SELECT m.roleid FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid
     UNION
     SELECT m.roleid FROM pg_catalog.pg_auth_members m
     JOIN memberships parent ON parent.roleid = m.member
   )
   SELECT 1 FROM memberships WHERE roleid = d.datdba
 ) AS member_of_owner
 FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_roles r
 WHERE d.datname = $1 AND r.rolname IN ($2, $3, $4)`;
type Read = (input: {
  readonly endpoint: string;
  readonly statement: string;
  readonly parameters: readonly string[];
}) => Effect.Effect<unknown, Error, Scope.Scope>;
class Unproved extends Schema.TaggedErrorClass<Unproved>()("WorkflowOwnershipUnproved", {}) {}
const refuse = () => Effect.fail(new Unproved({}));
const strict = { onExcessProperty: "error" } as const;
const roleIds = (identity: OwnedWorkflowPostgresIdentity, pin: Witness) =>
  new Map([
    [identity.apiRole, pin.apiOid],
    [identity.runnerRole, pin.runnerOid],
    [identity.migrationRole, pin.migrationOid],
  ]);
const exactRows = (
  rows: readonly (typeof row.Type)[],
  identity: OwnedWorkflowPostgresIdentity,
  pin: Witness,
  control: string,
) => {
  const remaining = roleIds(identity, pin);
  for (const item of rows) {
    if (
      ![
        item.control_database === control,
        item.control_role === pin.controlRole,
        item.database === identity.database,
        item.database_oid === pin.databaseOid,
        item.owner_oid === pin.migrationOid,
        item.database_marker === identity.ownerMarker,
        item.role_marker === identity.ownerMarker,
        remaining.get(item.rolname) === item.role_oid,
      ].every(Boolean)
    )
      return false;
    remaining.delete(item.rolname);
  }
  return remaining.size === 0;
};
const current = (identity: OwnedWorkflowPostgresIdentity, pin: Witness, now: number) => {
  const ids = roleIds(identity, pin);
  return [
    pin.authorityId === identity.authorityId,
    pin.serverIdentity === identity.serverIdentity,
    pin.database === identity.database,
    ids.size === 3,
    new Set(ids.values()).size === 3,
    !ids.has(pin.controlRole),
    Number.isSafeInteger(now),
    now > 0,
    now < pin.validUntil,
  ].every(Boolean);
};
type PlanInputs = Parameters<typeof ownedWorkflowPostgresIdentityForPlan>;
// The trusted reader must authenticate the pinned endpoint and return one
// statement's rows. Independent authority must bind the revision to these
// OIDs and validity window, and the journal must compare it atomically.
// Capture once per binding operation so later samples cannot adopt new roles.
export const ownedDatabaseObserver = (
  configuration: PlanInputs[0],
  submitted: PlanInputs[1],
  inputs: {
    readonly expected: Witness;
    readonly inspectAuthority: Effect.Effect<unknown, Error>;
    readonly read: Read;
    readonly now: () => number;
  },
) => {
  const { read, inspectAuthority, now } = inputs;
  const { config, plan, expected } = structuredClone({
    config: configuration,
    plan: submitted,
    expected: inputs.expected,
  });
  const verify = (pin: Witness, identity: OwnedWorkflowPostgresIdentity) =>
    Effect.gen(function* () {
      const observed = yield* Schema.decodeUnknownEffect(witness)(yield* inspectAuthority, strict);
      if (!isDeepStrictEqual(pin, observed) || !current(identity, pin, now()))
        return yield* refuse();
    });
  return () =>
    Effect.gen(function* () {
      const identity = yield* ownedWorkflowPostgresIdentityForPlan(config, plan);
      const pin = yield* Schema.decodeUnknownEffect(witness)(expected, strict);
      yield* verify(pin, identity);
      const rows = yield* Effect.scoped(
        Effect.gen(function* () {
          const result = yield* read({
            endpoint: config.serverEndpoint,
            statement: query,
            parameters: [identity.database, ...roleIds(identity, pin).keys()],
          });
          return yield* Schema.decodeUnknownEffect(Schema.Array(row))(result, strict);
        }),
      );
      if (!exactRows(rows, identity, pin, config.controlDatabase)) return yield* refuse();
      yield* verify(pin, identity);
      const { authorityId, serverIdentity, database, ownerMarker, migrationRole } = identity;
      return {
        authorityId,
        serverIdentity,
        database,
        ownerMarker,
        migrationRole,
        databaseOid: pin.databaseOid,
        revision: pin.revision,
        validUntil: pin.validUntil,
      };
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError(() => new Unproved({})),
    );
};
