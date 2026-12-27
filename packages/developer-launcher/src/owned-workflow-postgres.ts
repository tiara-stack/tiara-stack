import { createHash } from "node:crypto";
import { Schema } from "effect";
import { isApprovedDevelopmentPostgresEndpoint } from "./preview-workflow-api-supervisor";
import type { WorkflowExecutionEvidenceBinding } from "./owned-workflow-execution";
import {
  RepositoryOwnedWorkflowProviderPlanSchema,
  workflowPlanBindingsAgree,
  type RepositoryOwnedWorkflowProviderPlan,
} from "./owned-workflow-provider-plan";
import type { OwnedWorkflowProviderResourceBinding } from "./owned-workflow-provider-evidence";
import {
  identifier,
  literal,
  ownerMarker,
  checkPlane,
  databaseOwners,
  requireDatabaseOwner,
  provisionScopedRole,
  scopedRoleStatement,
} from "./owned-postgres-shared";
import { Cause, Effect, Fiber, Option, Predicate, Redacted, Scope } from "effect";
import * as Exit from "effect/Exit";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { OwnedApplicationError, type OwnedApplicationPlane } from "./owned-application-plane";

export type OwnedPostgresPlane = Pick<
  OwnedApplicationPlane,
  | "sessionId"
  | "ownerToken"
  | "server"
  | "app"
  | "database"
  | "role"
  | "replicationRole"
  | "migrationOwner"
  | "resources"
>;

const fail = (reason: string) => Effect.fail(new OwnedApplicationError({ reason }));
type OwnedPostgresAllocatorIdentity = {
  readonly allocator: string;
  readonly allocatorOid: string;
  readonly allocatorInherit: boolean;
  readonly serverVersionNum: number;
};

type OwnedPostgresBootstrapIdentity = {
  readonly roleName: string;
  readonly roleOid: string;
};

const postgresBootstrapSuperuserOid = "10";
const isCatalogOid = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]*$/.test(value);
const isNonEmptyString = (value: unknown): value is string =>
  Predicate.isString(value) && value.length > 0;
const isNullableBoolean = (value: unknown) => value === null || Predicate.isBoolean(value);

type OwnedPostgresMembershipReadback = Readonly<Record<string, unknown>>;
type OwnedPostgresAllocatorIdentityReadback = {
  readonly allocator: string;
  readonly allocator_oid: string;
  readonly allocator_superuser: boolean;
  readonly allocator_createdb: boolean;
  readonly allocator_createrole: boolean;
  readonly allocator_replication: boolean;
  readonly allocator_inherit: boolean;
  readonly server_version_num: number;
};
const verifyOwnedWorkflowPostgresAllocatorGrants = (control: SqlClient) =>
  Effect.gen(function* () {
    const roles =
      yield* control`SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname=current_user`;
    if (
      roles.length !== 1 ||
      roles[0]!.rolsuper !== false ||
      roles[0]!.rolcreatedb !== true ||
      roles[0]!.rolcreaterole !== true ||
      roles[0]!.rolreplication !== false
    )
      return yield* fail("postgres-allocator-grants-unverified");
  });

const workflowSchema = "workflow_state";
/** Operator-provided, TLS-verified connections only. Never constructed from ambient env. */
export type OwnedWorkflowPostgresRoleVerifiers = {
  readonly api: Redacted.Redacted<string>;
  readonly runner: Redacted.Redacted<string>;
  readonly migration: Redacted.Redacted<string>;
};

export interface OwnedPostgresConnections {
  readonly server: string;
  readonly control: SqlClient;
  readonly database: (plane: OwnedPostgresPlane) => Effect.Effect<SqlClient, Error, Scope.Scope>;
  /** Verifiers for fresh scoped logins, stored and delivered outside logs/ledger/configuration. */
  readonly passwordVerifiers: (
    plane: OwnedPostgresPlane,
  ) => Effect.Effect<OwnedWorkflowPostgresRoleVerifiers, Error>;
}
// The caller must serialize provisioning and discard connections whose
// transaction or role restoration cannot be proved. No ambient connection.
export const makeOwnedWorkflowPostgresPrimitives = (connections: OwnedPostgresConnections) => {
  const control = connections.control;
  const allocatorIdentityRowIsWellFormed = (
    row: Record<string, unknown> | undefined,
  ): row is OwnedPostgresAllocatorIdentityReadback =>
    row !== undefined &&
    [
      isNonEmptyString(row.allocator),
      isCatalogOid(row.allocator_oid),
      Predicate.isBoolean(row.allocator_superuser),
      Predicate.isBoolean(row.allocator_createdb),
      Predicate.isBoolean(row.allocator_createrole),
      Predicate.isBoolean(row.allocator_replication),
      Predicate.isBoolean(row.allocator_inherit),
      Predicate.isNumber(row.server_version_num) &&
        Number.isSafeInteger(row.server_version_num) &&
        row.server_version_num >= 150000,
    ].every(Boolean);
  const allocatorIdentityHasExpectedGrants = (identity: {
    readonly superuser: boolean;
    readonly createdb: boolean;
    readonly createrole: boolean;
    readonly replication: boolean;
  }) =>
    [
      identity.superuser === false,
      identity.createdb === true,
      identity.createrole === true,
      identity.replication === false,
    ].every(Boolean);
  const allocatorIdentityFromRows = (rows: readonly Record<string, unknown>[]) =>
    Effect.gen(function* () {
      const row = rows[0];
      if (rows.length !== 1 || !allocatorIdentityRowIsWellFormed(row))
        return yield* fail("postgres-temporary-role-allocator-unproved");
      if (
        !allocatorIdentityHasExpectedGrants({
          superuser: row.allocator_superuser,
          createdb: row.allocator_createdb,
          createrole: row.allocator_createrole,
          replication: row.allocator_replication,
        })
      )
        return yield* fail("postgres-allocator-grants-unverified");
      return {
        allocator: row.allocator,
        allocatorOid: row.allocator_oid,
        allocatorInherit: row.allocator_inherit,
        serverVersionNum: row.server_version_num,
      } satisfies OwnedPostgresAllocatorIdentity;
    });
  const allocatorIdentityOnConnection = (connection: Connection) =>
    connection
      .executeUnprepared(
        `SELECT current_user AS allocator,
       allocator.oid::text AS allocator_oid,
       allocator.rolsuper AS allocator_superuser,
       allocator.rolcreatedb AS allocator_createdb,
       allocator.rolcreaterole AS allocator_createrole,
       allocator.rolreplication AS allocator_replication,
       allocator.rolinherit AS allocator_inherit,
       current_setting('server_version_num')::integer AS server_version_num
FROM pg_roles AS allocator
WHERE allocator.rolname=current_user`,
        [],
        undefined,
      )
      .pipe(
        Effect.mapError(
          () => new OwnedApplicationError({ reason: "postgres-temporary-role-allocator-unproved" }),
        ),
        Effect.flatMap(allocatorIdentityFromRows),
      );
  const bootstrapIdentityFromRows = (rows: readonly Record<string, unknown>[]) =>
    Effect.gen(function* () {
      const row = rows[0];
      if (
        rows.length !== 1 ||
        typeof row?.bootstrap_name !== "string" ||
        row.bootstrap_name.length === 0 ||
        row.bootstrap_oid !== postgresBootstrapSuperuserOid ||
        row.bootstrap_superuser !== true
      )
        return yield* fail("postgres-temporary-role-allocator-unproved");
      return {
        roleName: row.bootstrap_name,
        roleOid: row.bootstrap_oid,
      } satisfies OwnedPostgresBootstrapIdentity;
    });
  const bootstrapIdentityOnConnection = (connection: Connection) =>
    connection
      .executeUnprepared(
        `SELECT bootstrap.rolname AS bootstrap_name,
       bootstrap.oid::text AS bootstrap_oid,
       bootstrap.rolsuper AS bootstrap_superuser
FROM pg_roles AS bootstrap
WHERE bootstrap.oid=${postgresBootstrapSuperuserOid}`,
        [],
        undefined,
      )
      .pipe(
        Effect.mapError(
          () => new OwnedApplicationError({ reason: "postgres-temporary-role-allocator-unproved" }),
        ),
        Effect.flatMap(bootstrapIdentityFromRows),
      );
  const bootstrapIdentityMatches = (
    current: OwnedPostgresBootstrapIdentity,
    expected: OwnedPostgresBootstrapIdentity,
  ) =>
    current.roleOid === postgresBootstrapSuperuserOid &&
    current.roleOid === expected.roleOid &&
    current.roleName === expected.roleName;
  const membershipSql = `SELECT role.rolname AS role_name,
       member.rolname AS member_name,
       grantor.oid::text AS grantor_oid,
       grantor.rolname AS grantor_name,
       (to_jsonb(membership)->>'admin_option')::boolean AS admin_option,
       (to_jsonb(membership)->>'set_option')::boolean AS set_option,
       (to_jsonb(membership)->>'inherit_option')::boolean AS inherit_option,
       grantor.rolsuper AS grantor_superuser,
       shobj_description(role.oid, 'pg_authid') AS role_marker
FROM pg_auth_members AS membership
JOIN pg_roles AS role ON role.oid=membership.roleid
JOIN pg_roles AS member ON member.oid=membership.member
JOIN pg_roles AS grantor ON grantor.oid=membership.grantor
WHERE role.rolname=$1 AND member.rolname=$2`;
  const readMembershipOnConnection = (connection: Connection, role: string, member: string) =>
    connection.executeUnprepared(membershipSql, [role, member], undefined).pipe(
      Effect.mapError(
        () =>
          new OwnedApplicationError({
            reason: "postgres-temporary-role-membership-readback-unproved",
          }),
      ),
    );
  const migrationRoleOwnedOnConnection = (connection: Connection, plane: OwnedPostgresPlane) =>
    connection
      .executeUnprepared(
        "SELECT shobj_description(oid, 'pg_authid') AS marker FROM pg_roles WHERE rolname=$1",
        [plane.migrationOwner],
        undefined,
      )
      .pipe(
        Effect.mapError(
          () =>
            new OwnedApplicationError({
              reason: "postgres-temporary-role-membership-readback-unproved",
            }),
        ),
        Effect.map((rows) => rows.length === 1 && rows[0]?.marker === ownerMarker(plane)),
      );
  const membershipRowBelongsToRole = (
    row: OwnedPostgresMembershipReadback,
    plane: OwnedPostgresPlane,
    role: string,
    allocator: string,
  ) =>
    [
      row.role_name === role,
      row.member_name === allocator,
      row.role_marker === ownerMarker(plane),
      isNonEmptyString(row.grantor_name),
      isCatalogOid(row.grantor_oid),
      Predicate.isBoolean(row.admin_option),
      Predicate.isBoolean(row.grantor_superuser),
      isNullableBoolean(row.set_option),
      isNullableBoolean(row.inherit_option),
    ].every(Boolean);
  const membershipRowsBelongToRole = (
    rows: readonly OwnedPostgresMembershipReadback[],
    plane: OwnedPostgresPlane,
    role: string,
    allocator: string,
  ) => rows.every((row) => membershipRowBelongsToRole(row, plane, role, allocator));
  const membershipRowsMatch = (
    row: OwnedPostgresMembershipReadback,
    candidate: OwnedPostgresMembershipReadback,
  ) =>
    [
      row.role_name === candidate.role_name,
      row.member_name === candidate.member_name,
      row.grantor_oid === candidate.grantor_oid,
      row.grantor_name === candidate.grantor_name,
      row.role_marker === candidate.role_marker,
      row.admin_option === candidate.admin_option,
      row.set_option === candidate.set_option,
      row.inherit_option === candidate.inherit_option,
      row.grantor_superuser === candidate.grantor_superuser,
    ].every(Boolean);
  const membershipRowsEqual = (
    left: readonly OwnedPostgresMembershipReadback[],
    right: readonly OwnedPostgresMembershipReadback[],
  ) => {
    if (left.length !== right.length) return false;
    const unmatched = [...right];
    for (const row of left) {
      const index = unmatched.findIndex((candidate) => membershipRowsMatch(row, candidate));
      if (index === -1) return false;
      unmatched.splice(index, 1);
    }
    return unmatched.length === 0;
  };
  const membershipRowsAfterBaseline = (
    rows: readonly OwnedPostgresMembershipReadback[],
    baseline: readonly OwnedPostgresMembershipReadback[],
  ): OwnedPostgresMembershipReadback[] | undefined => {
    const unmatched = [...rows];
    for (const row of baseline) {
      const index = unmatched.findIndex((candidate) => membershipRowsEqual([candidate], [row]));
      if (index === -1) return undefined;
      unmatched.splice(index, 1);
    }
    return unmatched;
  };
  const bootstrapMembershipOptionsMatch = (
    row: OwnedPostgresMembershipReadback,
    identity: OwnedPostgresAllocatorIdentity,
  ) => {
    if (identity.serverVersionNum >= 160000)
      return row.set_option === false && row.inherit_option === false;
    return row.set_option === null && row.inherit_option === null;
  };
  const bootstrapMembershipMatches = (
    row: OwnedPostgresMembershipReadback,
    plane: OwnedPostgresPlane,
    role: string,
    identity: OwnedPostgresAllocatorIdentity,
    bootstrapIdentity: OwnedPostgresBootstrapIdentity,
  ) =>
    [
      row.role_name === role,
      row.member_name === identity.allocator,
      row.grantor_oid === bootstrapIdentity.roleOid,
      row.grantor_name === bootstrapIdentity.roleName,
      row.grantor_superuser === true,
      row.role_marker === ownerMarker(plane),
      row.admin_option === true,
      bootstrapMembershipOptionsMatch(row, identity),
    ].every(Boolean);
  const bootstrapMembershipBaseline = (
    rows: readonly OwnedPostgresMembershipReadback[],
    plane: OwnedPostgresPlane,
    role: string,
    identity: OwnedPostgresAllocatorIdentity,
    bootstrapIdentity: OwnedPostgresBootstrapIdentity,
  ) => {
    if (!membershipRowsBelongToRole(rows, plane, role, identity.allocator))
      return fail("postgres-temporary-role-membership-ownership-unproved");
    const exactBaseline =
      (identity.serverVersionNum < 160000 && rows.length === 0) ||
      (rows.length === 1 &&
        bootstrapMembershipMatches(rows[0]!, plane, role, identity, bootstrapIdentity));
    if (exactBaseline) return Effect.succeed(rows);
    const preexistingAllocatorGrant = rows.some(
      (row) =>
        row.grantor_name === identity.allocator &&
        row.grantor_oid === identity.allocatorOid &&
        row.grantor_superuser === false,
    );
    if (preexistingAllocatorGrant) return fail("postgres-temporary-role-membership-preexisting");
    return fail("postgres-bootstrap-role-membership-unproved");
  };
  const identityMatches = (
    current: OwnedPostgresAllocatorIdentity,
    original: OwnedPostgresAllocatorIdentity,
  ) =>
    current.allocator === original.allocator &&
    current.allocatorOid === original.allocatorOid &&
    current.allocatorInherit === original.allocatorInherit &&
    current.serverVersionNum === original.serverVersionNum;
  const attemptTemporaryMembershipOptionsMatch = (
    row: OwnedPostgresMembershipReadback,
    identity: OwnedPostgresAllocatorIdentity,
  ) => {
    if (identity.serverVersionNum >= 160000)
      return row.set_option === true && row.inherit_option === identity.allocatorInherit;
    return row.set_option === null && row.inherit_option === null;
  };
  const attemptTemporaryMembershipMatches = (
    row: OwnedPostgresMembershipReadback,
    plane: OwnedPostgresPlane,
    identity: OwnedPostgresAllocatorIdentity,
  ) =>
    [
      row.role_name === plane.migrationOwner,
      row.member_name === identity.allocator,
      row.grantor_oid === identity.allocatorOid,
      row.grantor_name === identity.allocator,
      row.grantor_superuser === false,
      row.role_marker === ownerMarker(plane),
      row.admin_option === false,
      attemptTemporaryMembershipOptionsMatch(row, identity),
    ].every(Boolean);
  const revokeAttemptTemporaryMembershipAndVerifyBaseline = (
    connection: Connection,
    plane: OwnedPostgresPlane,
    identity: OwnedPostgresAllocatorIdentity,
    bootstrapMemberships: readonly OwnedPostgresMembershipReadback[],
  ) =>
    Effect.gen(function* () {
      const revoke = `REVOKE ${identifier(plane.migrationOwner)} FROM ${identifier(identity.allocator)} GRANTED BY ${identifier(identity.allocator)}`;
      yield* Effect.result(connection.executeUnprepared(revoke, [], undefined));
      const remaining = yield* Effect.result(
        readMembershipOnConnection(connection, plane.migrationOwner, identity.allocator),
      );
      return (
        remaining._tag === "Success" &&
        membershipRowsBelongToRole(
          remaining.success,
          plane,
          plane.migrationOwner,
          identity.allocator,
        ) &&
        membershipRowsEqual(remaining.success, bootstrapMemberships)
      );
    });
  const membershipCleanupIdentityIsExact = (
    connection: Connection,
    plane: OwnedPostgresPlane,
    identity: OwnedPostgresAllocatorIdentity,
    bootstrapIdentity: OwnedPostgresBootstrapIdentity,
  ) =>
    Effect.gen(function* () {
      const currentIdentity = yield* allocatorIdentityOnConnection(connection);
      if (!identityMatches(currentIdentity, identity)) return false;
      const currentBootstrapIdentity = yield* bootstrapIdentityOnConnection(connection);
      if (!bootstrapIdentityMatches(currentBootstrapIdentity, bootstrapIdentity)) return false;
      return yield* migrationRoleOwnedOnConnection(connection, plane);
    });
  const reconcileMembershipOnConnection = (
    connection: Connection,
    plane: OwnedPostgresPlane,
    identity: OwnedPostgresAllocatorIdentity,
    bootstrapIdentity: OwnedPostgresBootstrapIdentity,
    bootstrapMemberships: readonly OwnedPostgresMembershipReadback[],
  ) =>
    Effect.gen(function* () {
      const exactIdentity = yield* membershipCleanupIdentityIsExact(
        connection,
        plane,
        identity,
        bootstrapIdentity,
      );
      if (!exactIdentity) return false;
      const rows = yield* readMembershipOnConnection(
        connection,
        plane.migrationOwner,
        identity.allocator,
      );
      if (!membershipRowsBelongToRole(rows, plane, plane.migrationOwner, identity.allocator))
        return false;
      const attemptRows = membershipRowsAfterBaseline(rows, bootstrapMemberships);
      if (attemptRows === undefined) return false;
      if (attemptRows.length === 0) return true;
      if (
        attemptRows.length !== 1 ||
        !attemptTemporaryMembershipMatches(attemptRows[0]!, plane, identity)
      )
        return false;
      return yield* revokeAttemptTemporaryMembershipAndVerifyBaseline(
        connection,
        plane,
        identity,
        bootstrapMemberships,
      );
    });
  const checked = (plane: OwnedPostgresPlane) =>
    checkPlane(connections.server, plane, plane.app + "_api", plane.app + "_runner");
  const databaseClient = (plane: OwnedPostgresPlane) =>
    Effect.gen(function* () {
      yield* checked(plane);
      yield* requireDatabaseOwner(plane, yield* databaseOwners(control, plane));
      const sql = yield* connections.database(plane);
      const rows = yield* sql`SELECT current_database() AS database`;
      if (rows.length !== 1 || rows[0]?.database !== plane.database)
        return yield* fail("postgres-connection-target-mismatch");
      return sql;
    });
  const verifyAllocatorGrants = verifyOwnedWorkflowPostgresAllocatorGrants(control);
  // Only acquisition runs in the detached fiber. A driver may mask interruption
  // while opening a connection. Closing this scope also releases late arrivals,
  // and only the waiting parent can authorize reconciliation.
  const reserveRecovery = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const pending = yield* Effect.forkDetach(Scope.provide(control.reserve, scope));
    // Keep the cleanup parent masked. timeoutOption races the wait and timer
    // in separate interruptible fibers, without racing reconciliation SQL.
    const result = yield* Fiber.await(pending).pipe(Effect.timeoutOption("5 seconds"));
    if (Option.isNone(result)) {
      pending.interruptUnsafe();
      return yield* fail("postgres-temporary-role-cleanup-unproved");
    }
    return yield* result.value;
  });
  const createOwnedDatabase = (
    plane: OwnedPostgresPlane,
    roleCreationEvidence: {
      readonly identity: OwnedPostgresAllocatorIdentity;
      readonly bootstrapIdentity: OwnedPostgresBootstrapIdentity;
      readonly bootstrapMemberships: readonly OwnedPostgresMembershipReadback[];
    },
  ) => {
    const create = `CREATE DATABASE ${identifier(plane.database)} OWNER ${identifier(plane.migrationOwner)} TEMPLATE template0`;

    const {
      identity: createdRoleIdentity,
      bootstrapIdentity,
      bootstrapMemberships,
    } = roleCreationEvidence;

    // Preserve the exact CREATE ROLE membership baseline. PostgreSQL 16 creates
    // an ADMIN-only row for the bootstrap grantor; only the later SET-capable
    // allocator grant is temporary and eligible for cleanup.
    return Effect.gen(function* () {
      const lease = yield* Scope.fork(yield* Effect.scope);
      const connection = yield* Scope.provide(control.reserve, lease);
      const identity = yield* allocatorIdentityOnConnection(connection);
      if (!identityMatches(identity, createdRoleIdentity))
        return yield* fail("postgres-temporary-role-allocator-unproved");
      const currentBootstrapIdentity = yield* bootstrapIdentityOnConnection(connection);
      if (!bootstrapIdentityMatches(currentBootstrapIdentity, bootstrapIdentity))
        return yield* fail("postgres-temporary-role-allocator-unproved");
      const allocator = identity.allocator;
      if (allocator === plane.migrationOwner)
        return yield* fail("postgres-temporary-role-allocator-mismatch");
      if (!(yield* migrationRoleOwnedOnConnection(connection, plane)))
        return yield* fail("postgres-role-ownership-unproved");
      const priorMembership = yield* readMembershipOnConnection(
        connection,
        plane.migrationOwner,
        allocator,
      );
      if (!membershipRowsBelongToRole(priorMembership, plane, plane.migrationOwner, allocator))
        return yield* fail("postgres-temporary-role-membership-ownership-unproved");
      if (!membershipRowsEqual(priorMembership, bootstrapMemberships)) {
        if (
          priorMembership.some(
            (row) =>
              row.role_name === plane.migrationOwner &&
              row.member_name === allocator &&
              row.grantor_oid === identity.allocatorOid &&
              row.grantor_name === allocator &&
              row.role_marker === ownerMarker(plane),
          )
        )
          return yield* fail("postgres-temporary-role-membership-preexisting");
        return yield* fail("postgres-bootstrap-role-membership-unproved");
      }

      let roleSwitchAttempted = false;
      const cleanup = () =>
        Effect.gen(function* () {
          let roleRestored = true;
          if (roleSwitchAttempted) {
            yield* Effect.result(scopedRoleStatement(connection, "RESET ROLE"));
            const currentIdentity = yield* Effect.result(allocatorIdentityOnConnection(connection));
            roleRestored =
              currentIdentity._tag === "Success" &&
              identityMatches(currentIdentity.success, identity);
          }

          const reservedCleanup = yield* Effect.result(
            reconcileMembershipOnConnection(
              connection,
              plane,
              identity,
              bootstrapIdentity,
              bootstrapMemberships,
            ),
          );
          if (roleRestored && reservedCleanup._tag === "Success" && reservedCleanup.success) return;

          // No second checkout while holding the first permit. Signal failure to
          // the discard-capable pool even if independent reconciliation succeeds.
          yield* Scope.close(
            lease,
            Exit.fail(
              new OwnedApplicationError({ reason: "postgres-temporary-role-cleanup-unproved" }),
            ),
          );
          const healthyCleanup = yield* Effect.result(
            Effect.scoped(
              Effect.gen(function* () {
                const healthyConnection = yield* reserveRecovery;
                return yield* reconcileMembershipOnConnection(
                  healthyConnection,
                  plane,
                  identity,
                  bootstrapIdentity,
                  bootstrapMemberships,
                );
              }),
            ),
          );
          if (roleRestored && healthyCleanup._tag === "Success" && healthyCleanup.success) return;
          return yield* fail("postgres-temporary-role-cleanup-unproved");
        });

      const grantAndProvision = Effect.gen(function* () {
        yield* scopedRoleStatement(
          connection,
          `GRANT ${identifier(plane.migrationOwner)} TO CURRENT_USER${identity.serverVersionNum >= 160000 ? " WITH SET TRUE" : ""}`,
        );
        const afterGrant = yield* readMembershipOnConnection(
          connection,
          plane.migrationOwner,
          allocator,
        );
        if (!membershipRowsBelongToRole(afterGrant, plane, plane.migrationOwner, allocator))
          return yield* fail("postgres-temporary-role-membership-readback-unproved");
        const attemptRows = membershipRowsAfterBaseline(afterGrant, bootstrapMemberships);
        if (
          attemptRows === undefined ||
          attemptRows.length !== 1 ||
          !attemptTemporaryMembershipMatches(attemptRows[0]!, plane, identity)
        )
          return yield* fail("postgres-temporary-role-membership-readback-unproved");
        yield* scopedRoleStatement(connection, create);
        roleSwitchAttempted = true;
        yield* scopedRoleStatement(connection, `SET ROLE ${identifier(plane.migrationOwner)}`);
        yield* scopedRoleStatement(
          connection,
          `COMMENT ON DATABASE ${identifier(plane.database)} IS ${literal(ownerMarker(plane))}`,
        );
        yield* scopedRoleStatement(
          connection,
          `REVOKE ALL ON DATABASE ${identifier(plane.database)} FROM PUBLIC`,
        );
        yield* scopedRoleStatement(
          connection,
          `GRANT CONNECT ON DATABASE ${identifier(plane.database)} TO ${identifier(plane.role)}, ${identifier(plane.replicationRole)}`,
        );
      });

      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const operationExit = yield* Effect.exit(restore(grantAndProvision));
          const cleanupExit = yield* Effect.exit(cleanup());
          if (Exit.isFailure(operationExit)) {
            if (Exit.isFailure(cleanupExit))
              return yield* Effect.failCause(Cause.combine(operationExit.cause, cleanupExit.cause));
            return yield* Effect.failCause(operationExit.cause);
          }
          if (Exit.isFailure(cleanupExit)) return yield* Effect.failCause(cleanupExit.cause);
          return operationExit.value;
        }),
      );
    });
  };
  return {
    verifyAllocatorGrants,
    provision: (plane: OwnedPostgresPlane) =>
      Effect.gen(function* () {
        yield* checked(plane);
        yield* verifyAllocatorGrants;
        // An existing database, even if marked, is not a fresh attempt.
        const existing = yield* databaseOwners(control, plane);
        if (existing.length !== 0)
          return yield* fail("postgres-database-provisioning-already-present");
        const credentials = yield* connections.passwordVerifiers(plane);
        const roles = [
          [plane.migrationOwner, credentials.migration],
          [plane.role, credentials.api],
          [plane.replicationRole, credentials.runner],
        ] as const;
        // Use the low-level connection so secret-bearing CREATE ROLE text is never a traced SQL span.
        const roleCreationEvidence = yield* Effect.scoped(
          Effect.gen(function* () {
            const connection = yield* control.reserve;
            const identity = yield* allocatorIdentityOnConnection(connection);
            const bootstrapIdentity = yield* bootstrapIdentityOnConnection(connection);

            let migrationOwnerMemberships: readonly OwnedPostgresMembershipReadback[] | undefined;
            for (const [role, verifier] of roles) {
              const memberships = yield* provisionScopedRole(
                connection,
                plane,
                role,
                verifier,
                false,
                Effect.suspend(() =>
                  readMembershipOnConnection(connection, role, identity.allocator),
                ).pipe(
                  Effect.flatMap((rows) =>
                    bootstrapMembershipBaseline(rows, plane, role, identity, bootstrapIdentity),
                  ),
                ),
              );
              if (role === plane.migrationOwner) migrationOwnerMemberships = memberships;
            }
            if (migrationOwnerMemberships === undefined)
              return yield* fail("postgres-bootstrap-role-membership-unproved");
            return {
              identity,
              bootstrapIdentity,
              bootstrapMemberships: migrationOwnerMemberships,
            };
          }),
        );
        yield* Effect.scoped(createOwnedDatabase(plane, roleCreationEvidence));
        const sql = yield* databaseClient(plane);
        yield* sql.unsafe("REVOKE ALL ON SCHEMA public FROM PUBLIC");
        const schemas =
          yield* sql`SELECT pg_get_userbyid(nspowner) AS owner, obj_description(oid, 'pg_namespace') AS marker
              FROM pg_namespace WHERE nspname=${workflowSchema}`;
        if (schemas.length === 0) {
          yield* sql.unsafe(
            `CREATE SCHEMA ${identifier(workflowSchema)} AUTHORIZATION ${identifier(plane.migrationOwner)}`,
          );
          yield* sql.unsafe(
            `COMMENT ON SCHEMA ${identifier(workflowSchema)} IS ${literal(ownerMarker(plane))}`,
          );
        } else if (
          schemas.length !== 1 ||
          schemas[0]!.owner !== plane.migrationOwner ||
          schemas[0]!.marker !== ownerMarker(plane)
        ) {
          return yield* fail("postgres-schema-ownership-unproved");
        }
        yield* sql.unsafe(
          `GRANT USAGE, CREATE ON SCHEMA ${identifier(workflowSchema)} TO ${identifier(plane.migrationOwner)}`,
        );
        yield* sql.unsafe(
          `GRANT USAGE ON SCHEMA ${identifier(workflowSchema)} TO ${identifier(plane.role)}, ${identifier(plane.replicationRole)}`,
        );
      }),
  };
};

const Identifier = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,62}$/));
const HexDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Sha256Identity = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/));
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
/** Non-secret inputs used to derive a plan identity without reading DB credentials. */
export const OwnedWorkflowPostgresPlanIdentityConfigurationSchema = Schema.Struct({
  authorityId: Schema.NonEmptyString,
  serverEndpoint: Schema.NonEmptyString,
  controlDatabase: Identifier,
});
export type OwnedWorkflowPostgresPlanIdentityConfiguration =
  typeof OwnedWorkflowPostgresPlanIdentityConfigurationSchema.Type;
const OwnedWorkflowPostgresIdentitySchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  authorityId: Schema.NonEmptyString,
  serverIdentity: Sha256Identity,
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.NonEmptyString,
  sourceRevision: Schema.NonEmptyString,
  checkout: Schema.NonEmptyString,
  resource: Schema.Literal("workflow-execution"),
  providerResourceId: Schema.NonEmptyString,
  database: Identifier,
  app: Schema.String.check(Schema.isPattern(/^p[a-f0-9]{32}$/)),
  apiRole: Identifier,
  runnerRole: Identifier,
  migrationRole: Identifier,
  applicationStore: Identifier,
  commandStore: Identifier,
  runStore: Identifier,
  clusterStore: Identifier,
  groupDigest: HexDigest,
  executionDatabaseIdentity: Sha256Identity,
  ownerMarker: Schema.NonEmptyString,
});
export type OwnedWorkflowPostgresIdentity = typeof OwnedWorkflowPostgresIdentitySchema.Type;

class OwnedWorkflowPostgresError extends Schema.TaggedErrorClass<OwnedWorkflowPostgresError>()(
  "OwnedWorkflowPostgresError",
  { reason: Schema.String },
) {}
export const ownedWorkflowPostgresServerIdentity = (endpoint: string) => {
  const url = new URL(endpoint);
  return (
    "sha256:" +
    digest(JSON.stringify([url.protocol, url.hostname.toLowerCase(), url.port || "5432"]))
  );
};

export const controlTargetIsApproved = (input: OwnedWorkflowPostgresPlanIdentityConfiguration) => {
  try {
    const endpoint = new URL(input.serverEndpoint);
    return (
      isApprovedDevelopmentPostgresEndpoint(input.serverEndpoint) &&
      endpoint.pathname === "/" + input.controlDatabase &&
      endpoint.username.length === 0 &&
      endpoint.password.length === 0 &&
      endpoint.search.length === 0 &&
      endpoint.hash.length === 0
    );
  } catch {
    return false;
  }
};

const ownedWorkflowPostgresDatabaseName = (input: {
  readonly authorityId: string;
  readonly serverIdentity: string;
  readonly attempt: RepositoryOwnedWorkflowProviderPlan["attempt"];
  readonly providerResourceId: string;
}) => {
  const app =
    "p" +
    digest(
      JSON.stringify([
        input.authorityId,
        input.serverIdentity,
        input.attempt.sessionId,
        input.attempt.generation,
        input.attempt.attemptId,
        input.providerResourceId,
      ]),
    ).slice(0, 32);
  return app + "_db";
};

const ownedWorkflowPostgresExecutionDatabaseIdentity = (input: {
  readonly authorityId: string;
  readonly serverIdentity: string;
  readonly attempt: RepositoryOwnedWorkflowProviderPlan["attempt"];
  readonly providerResourceId: string;
  readonly workflowStateBinding: WorkflowExecutionEvidenceBinding;
}) =>
  "sha256:" +
  digest(
    JSON.stringify([
      input.authorityId,
      input.serverIdentity,
      input.attempt.sessionId,
      input.attempt.generation,
      input.attempt.attemptId,
      input.attempt.sourceRevision,
      input.attempt.checkout,
      input.providerResourceId,
      input.workflowStateBinding.groupDigest,
      input.workflowStateBinding.artifactsDigest,
      input.workflowStateBinding.ownershipRecordIds.database,
      input.workflowStateBinding.ownershipRecordIds.applicationStore,
      input.workflowStateBinding.ownershipRecordIds.commandStore,
      input.workflowStateBinding.ownershipRecordIds.runStore,
      input.workflowStateBinding.ownershipRecordIds.clusterStore,
    ]),
  );
export const ownedPostgresPlaneForIdentity = (
  identity: Omit<OwnedWorkflowPostgresIdentity, "ownerMarker">,
): OwnedPostgresPlane => ({
  sessionId: identity.sessionId,
  ownerToken: identity.executionDatabaseIdentity,
  server: identity.authorityId,
  app: identity.app,
  database: identity.database,
  role: identity.apiRole,
  replicationRole: identity.runnerRole,
  migrationOwner: identity.migrationRole,
  resources: [
    { kind: "database", name: identity.database },
    { kind: "role", name: identity.apiRole },
    { kind: "role", name: identity.runnerRole },
    { kind: "role", name: identity.migrationRole },
  ],
});
const executionProviderResourceId = (
  bindings: readonly OwnedWorkflowProviderResourceBinding[],
): Effect.Effect<string, OwnedWorkflowPostgresError> =>
  Effect.gen(function* () {
    const resources = bindings.map((binding) => binding.resource);
    const providerIds = bindings.flatMap((binding) =>
      binding.providerResourceId === null ? [] : [binding.providerResourceId],
    );
    if (
      new Set(resources).size !== resources.length ||
      new Set(providerIds).size !== providerIds.length
    )
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "workflow-resource-binding-ambiguous" }),
      );
    const executionBindings = bindings.filter(
      (binding) => binding.resource === "workflow-execution" && binding.providerResourceId !== null,
    );
    if (executionBindings.length !== 1)
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "workflow-execution-allocation-unavailable" }),
      );
    return executionBindings[0]!.providerResourceId!;
  });
const workflowStoreIdentitiesMatch = (
  ids: WorkflowExecutionEvidenceBinding["ownershipRecordIds"],
  database: string,
) =>
  ids.database === database &&
  new Set([ids.database, ids.applicationStore, ids.commandStore, ids.runStore, ids.clusterStore])
    .size === 5;

export const ownedWorkflowPostgresIdentityForPlan = (
  configuration: OwnedWorkflowPostgresPlanIdentityConfiguration,
  plan: RepositoryOwnedWorkflowProviderPlan,
): Effect.Effect<OwnedWorkflowPostgresIdentity, OwnedWorkflowPostgresError> =>
  Effect.gen(function* () {
    if (
      !Schema.is(OwnedWorkflowPostgresPlanIdentityConfigurationSchema)(configuration) ||
      !controlTargetIsApproved(configuration)
    )
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "postgres-control-target-not-approved" }),
      );
    const decoded = yield* Schema.decodeUnknownEffect(RepositoryOwnedWorkflowProviderPlanSchema)(
      plan,
    ).pipe(
      Effect.mapError(
        () => new OwnedWorkflowPostgresError({ reason: "owned-workflow-plan-invalid" }),
      ),
    );
    if (decoded.providerAuthorityId !== configuration.authorityId)
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "postgres-authority-mismatch" }),
      );
    const bindings = decoded.resourceBindings;
    const attempt = decoded.attempt;
    const resourceId = yield* executionProviderResourceId(bindings);
    if (!workflowPlanBindingsAgree(decoded))
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "workflow-state-attempt-binding-mismatch" }),
      );
    const stateBinding = decoded.workflowStateBinding;
    const serverIdentity = ownedWorkflowPostgresServerIdentity(configuration.serverEndpoint);
    const database = ownedWorkflowPostgresDatabaseName({
      authorityId: configuration.authorityId,
      serverIdentity,
      attempt,
      providerResourceId: resourceId,
    });
    const ids = stateBinding.ownershipRecordIds;
    if (!workflowStoreIdentitiesMatch(ids, database))
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "workflow-state-record-identities-mismatch" }),
      );
    const executionDatabaseIdentity = ownedWorkflowPostgresExecutionDatabaseIdentity({
      authorityId: configuration.authorityId,
      serverIdentity,
      attempt,
      providerResourceId: resourceId,
      workflowStateBinding: stateBinding,
    });
    if (decoded.executionDatabaseIdentity !== executionDatabaseIdentity)
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "workflow-database-identity-mismatch" }),
      );
    if (
      decoded.workflowRuntime.databaseCredentialSecretName !==
      "wfpg-" + digest(database).slice(0, 24)
    )
      return yield* Effect.fail(
        new OwnedWorkflowPostgresError({ reason: "workflow-database-identity-mismatch" }),
      );
    const app = database.slice(0, -3);
    const partial = {
      schemaVersion: 1 as const,
      authorityId: configuration.authorityId,
      serverIdentity,
      sessionId: attempt.sessionId,
      generation: attempt.generation,
      attemptId: attempt.attemptId,
      sourceRevision: attempt.sourceRevision,
      checkout: attempt.checkout,
      resource: "workflow-execution" as const,
      providerResourceId: resourceId,
      database,
      app,
      apiRole: app + "_api",
      runnerRole: app + "_runner",
      migrationRole: app + "_migrate",
      applicationStore: ids.applicationStore,
      commandStore: ids.commandStore,
      runStore: ids.runStore,
      clusterStore: ids.clusterStore,
      groupDigest: stateBinding.groupDigest,
      executionDatabaseIdentity,
    };
    return yield* Schema.decodeUnknownEffect(OwnedWorkflowPostgresIdentitySchema)({
      ...partial,
      ownerMarker: ownerMarker(ownedPostgresPlaneForIdentity(partial)),
    }).pipe(
      Effect.mapError(
        () => new OwnedWorkflowPostgresError({ reason: "workflow-postgres-identity-invalid" }),
      ),
    );
  });
