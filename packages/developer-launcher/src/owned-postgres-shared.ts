import { Effect, Redacted } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { OwnedApplicationError, type OwnedApplicationPlane } from "./owned-application-plane";

const fail = (reason: string) => Effect.fail(new OwnedApplicationError({ reason }));
export const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const literal = (value: string) =>
  `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
type Plane = Pick<
  OwnedApplicationPlane,
  | "app"
  | "server"
  | "sessionId"
  | "ownerToken"
  | "database"
  | "migrationOwner"
  | "role"
  | "replicationRole"
>;
export const ownerMarker = (plane: Plane) =>
  JSON.stringify({
    session: plane.sessionId,
    owner: plane.ownerToken,
    app: plane.app,
    server: plane.server,
  });
export const scopedRoleStatement = (connection: Connection, statement: string) =>
  connection
    .executeUnprepared(statement, [], undefined)
    .pipe(
      Effect.mapError(
        () => new OwnedApplicationError({ reason: "scoped-role-provisioning-failed" }),
      ),
    );
export const provisionScopedRole = <A, E>(
  connection: Connection,
  plane: Plane,
  role: string,
  verifier: Redacted.Redacted<string>,
  replication: boolean,
  afterMarker: Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const value = Redacted.value(verifier);
    if (!/^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/.test(value))
      return yield* fail("scram-verifier-required");
    const createAndMarkRole = Effect.gen(function* () {
      yield* scopedRoleStatement(
        connection,
        `CREATE ROLE ${identifier(role)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT ${replication ? "REPLICATION" : "NOREPLICATION"} PASSWORD ${literal(value)}`,
      );
      yield* scopedRoleStatement(
        connection,
        `COMMENT ON ROLE ${identifier(role)} IS ${literal(ownerMarker(plane))}`,
      );
      return yield* afterMarker;
    });
    // Install rollback protection before BEGIN. Resolve the transaction before
    // returning this reserved connection, even if cancellation arrives mid-query.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        yield* scopedRoleStatement(connection, "BEGIN");
        const result = yield* restore(createAndMarkRole);
        yield* scopedRoleStatement(connection, "COMMIT");
        return result;
      }).pipe(
        Effect.onExit((exit) =>
          exit._tag === "Failure"
            ? connection.executeUnprepared("ROLLBACK", [], undefined).pipe(
                Effect.mapError(
                  () => new OwnedApplicationError({ reason: "scoped-role-rollback-unproved" }),
                ),
                Effect.asVoid,
              )
            : Effect.void,
        ),
      ),
    );
  });

export const checkPlane = (server: string, plane: Plane, primary: string, secondary: string) =>
  server === plane.server &&
  /^p[a-f0-9]{32}$/.test(plane.app) &&
  plane.database === plane.app + "_db" &&
  plane.migrationOwner === plane.app + "_migrate" &&
  plane.role === primary &&
  plane.replicationRole === secondary
    ? Effect.void
    : fail("postgres-identity-mismatch");

export const databaseOwners = (control: SqlClient, plane: Plane) =>
  control`SELECT oid, pg_get_userbyid(datdba) AS owner, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname=${plane.database}`;

export const requireDatabaseOwner = (plane: Plane, rows: readonly Record<string, unknown>[]) =>
  rows.length === 1 &&
  rows[0]?.owner === plane.migrationOwner &&
  rows[0]?.marker === ownerMarker(plane)
    ? Effect.void
    : fail("postgres-database-ownership-unproved");
