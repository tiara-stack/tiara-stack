import { SqliteClient } from "@effect/sql-sqlite-node";
import { ownedDatabaseObserver } from "./owned-workflow-postgres-observation";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  prepareAbsentProvisioningCredentials,
  bindCredentialSetToDatabaseOid,
  recoverUnboundOwnedDatabaseCredentials,
} from "./owned-workflow-postgres-recovery";
import {
  ownedWorkflowPostgresCredentialPreparationId,
  OwnedWorkflowPostgresCredentialGrantBindingSchema,
} from "./owned-workflow-postgres-credential-binding";
import { Schema } from "effect";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import {
  workflowExecutionGroupIdentity,
  workflowExecutionEvidenceBinding,
} from "./owned-workflow-execution";
import {
  repositoryOwnedWorkflowProviderPlanMatchesAttempt,
  RepositoryOwnedWorkflowProviderPlanSchema,
  type RepositoryOwnedWorkflowProviderPlan,
} from "./owned-workflow-provider-plan";
import {
  ownedWorkflowPostgresIdentityForPlan,
  ownedPostgresPlaneForIdentity,
} from "./owned-workflow-postgres";
import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Fiber, Redacted, Stream, Semaphore, Duration } from "effect";

import * as ActivitySqlite from "@effect/sql-sqlite-node/SqliteClient";
import { inspectClusterActivity } from "./owned-workflow-cluster-activity-census";
import { TestClock } from "effect/testing";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, SqlError, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { applicationPlaneIdentity, OwnedApplicationError } from "./owned-application-plane";
import { makeOwnedWorkflowPostgresPrimitives } from "./owned-workflow-postgres";
const app = applicationPlaneIdentity({
  sessionId: "one",
  ownerToken: "owner",
  server: "test",
  generation: 1,
  callbackOrigin: "https://one-db.test",
  cacheOrigin: "https://one-cache.test",
  artifacts: {
    generatedSchema: "1".repeat(64),
    callbacks: "2".repeat(64),
    authorization: "3".repeat(64),
    client: "4".repeat(64),
    deployment: "5".repeat(64),
    zeroVersion: "1.5.0",
    migrations: [{ id: 1, name: "initial", digest: "6".repeat(64) }],
  },
});
const plane = { ...app, role: app.app + "_api", replicationRole: app.app + "_runner" };
const marker = JSON.stringify({
  session: plane.sessionId,
  owner: plane.ownerToken,
  app: plane.app,
  server: plane.server,
});
const makePool = Effect.gen(function* () {
  const permit = yield* Semaphore.make(1);
  const gate = yield* Deferred.make<void>();
  const events: string[] = [];
  const fallbackStarted = yield* Deferred.make<void>();
  let stall = false;
  let exhausted = false;
  let leases = 0;
  const acquire = (name: string) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        events.push("waiting:" + name);
        if (exhausted && name === "fallback") yield* Deferred.succeed(fallbackStarted, undefined);
        if (stall && name === "fallback") {
          yield* Deferred.succeed(fallbackStarted, undefined);
          yield* Effect.uninterruptible(Deferred.await(gate));
        }
        yield* permit.take(1);
        leases++;
        events.push("acquired:" + name);
      }),
      (_, exit) =>
        Effect.suspend(() => {
          if (exit._tag === "Failure") events.push("discard:" + name);
          leases--;
          events.push("released:" + name);
          if (exhausted && exit._tag === "Failure") return Effect.void;
          return permit.release(1);
        }),
      { interruptible: !stall },
    );
  return {
    events,
    gate,
    acquire,
    fallbackStarted,
    exhaust: () => {
      exhausted = true;
    },
    stall: () => {
      stall = true;
    },
    get leases() {
      return leases;
    },
    unblock: permit.release(1),
  };
});
type TestPool = Effect.Success<typeof makePool>;
const fixture = (
  read: (
    query: string,
    parameters: readonly unknown[],
    reserved: boolean,
  ) => readonly Record<string, unknown>[],
  transaction: {
    readonly pool?: TestPool | undefined;
    readonly afterStatement?: (query: string) => Effect.Effect<void, SqlError.SqlError>;
    readonly failReservedStatement?: (query: string, parameters: readonly unknown[]) => boolean;
    readonly release?: Effect.Effect<void>;
    readonly separateControlConnection?: boolean;
    readonly useControlConnectionForReserve?: () => boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const commands: { query: string; parameters: readonly unknown[] }[] = [];
    const controlCommands: { query: string; parameters: readonly unknown[] }[] = [];
    const makeConnection = (reserved: boolean): Connection => {
      const execute: Connection["execute"] = (query, parameters) =>
        Effect.try({
          try: () => {
            commands.push({ query, parameters });
            if (!reserved) controlCommands.push({ query, parameters });
            if (reserved && transaction.failReservedStatement?.(query, parameters))
              throw new Error("simulated reserved connection loss");
            return read(query, parameters, reserved);
          },
          catch: (cause) => new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause }) }),
        });
      return {
        execute,
        executeRaw: (query, parameters) => execute(query, parameters, undefined),
        executeUnprepared: (query, parameters, transform) =>
          execute(query, parameters, transform).pipe(
            Effect.tap(() =>
              reserved ? (transaction.afterStatement?.(query) ?? Effect.void) : Effect.void,
            ),
          ),
        executeValues: () => Effect.succeed([]),
        executeStream: () => Stream.empty,
      };
    };
    const reservedConnection = makeConnection(true);
    const controlConnection = transaction.separateControlConnection
      ? makeConnection(false)
      : reservedConnection;
    const pool = transaction.pool;
    const reserve = Effect.suspend(() => {
      const fallback = transaction.useControlConnectionForReserve?.() === true;
      const lease = pool?.acquire(fallback ? "fallback" : "reserved") ?? Effect.void;
      return lease.pipe(
        Effect.andThen(
          Effect.acquireRelease(
            Effect.succeed(fallback ? controlConnection : reservedConnection),
            () => transaction.release ?? Effect.void,
          ),
        ),
      );
    });
    const sql = yield* SqlClient.make({
      acquirer: pool
        ? pool.acquire("catalog").pipe(Effect.as(controlConnection))
        : Effect.succeed(controlConnection),
      transactionAcquirer: reserve,
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    const pg = makeOwnedWorkflowPostgresPrimitives({
      server: "test",
      control: sql,
      database: () =>
        Effect.acquireRelease(Effect.succeed(sql), () =>
          Effect.sync(() => {
            pool?.events.push("database closed");
          }),
        ),
      passwordVerifiers: () =>
        Effect.succeed({
          api: Redacted.make("SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVk:c2VydmVy"),
          migration: Redacted.make("SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVk:c2VydmVy"),
          runner: Redacted.make("SCRAM-SHA-256$4096:c2FsdA==$c3RvcmVk:c2VydmVy"),
        }),
    });
    return { pg, commands, controlCommands, sql };
  });
const workflowAllocator = "workflow_allocator";
const workflowAllocatorOid = "20001";
const fixtureBootstrapIdentity: { readonly roleName: string; readonly roleOid: string } = {
  roleName: "fixture_admin",
  roleOid: "10",
};
type WorkflowMembershipScenario =
  | "success"
  | "uncertain"
  | "connection-loss"
  | "unproved"
  | "interrupted"
  | "foreign-role-marker";
type BootstrapMembershipFault =
  | "none"
  | "wrong-grantor"
  | "wrong-superuser-grantor"
  | "wrong-options"
  | "incomplete-readback"
  | "extra-row";
type WorkflowMembershipRow = {
  readonly role: string;
  readonly member: string;
  readonly grantor: string;
  readonly grantorOid: string;
  readonly grantorSuperuser: boolean;
  readonly marker: string;
  readonly adminOption: boolean;
  readonly setOption: boolean | null;
  readonly inheritOption: boolean | null;
};

const workflowBootstrapMembershipRow = (input: {
  readonly role: string;
  readonly migrationOwner: string;
  readonly marker: string;
  readonly fault: BootstrapMembershipFault;
}): WorkflowMembershipRow => {
  const isMigrationOwner = input.role === input.migrationOwner;
  const wrongGrantor = isMigrationOwner && input.fault === "wrong-grantor";
  const wrongSuperuserGrantor = isMigrationOwner && input.fault === "wrong-superuser-grantor";
  const wrongOptions = isMigrationOwner && input.fault === "wrong-options";
  const incompleteReadback = input.fault === "incomplete-readback";
  let setOption: boolean | null = false;
  let inheritOption: boolean | null = false;
  if (wrongOptions) {
    setOption = true;
    inheritOption = true;
  } else if (incompleteReadback) {
    if (isMigrationOwner) setOption = null;
    inheritOption = null;
  }
  let grantor = fixtureBootstrapIdentity.roleName;
  let grantorOid = fixtureBootstrapIdentity.roleOid;
  if (wrongSuperuserGrantor) {
    grantor = "other_superuser";
    grantorOid = "42";
  } else if (wrongGrantor) {
    grantor = "unverified_bootstrap";
    grantorOid = "41";
  }
  return {
    role: input.role,
    member: workflowAllocator,
    grantor,
    grantorOid,
    grantorSuperuser: !wrongGrantor,
    marker: input.marker,
    adminOption: !wrongOptions,
    setOption,
    inheritOption,
  };
};

const workflowMembershipFixture = (
  scenario: WorkflowMembershipScenario,
  seedTemporaryMembership = false,
  postgres16BootstrapMemberships = false,
  bootstrapMembershipFault: BootstrapMembershipFault = "none",
  fault?:
    | "missing"
    | "duplicate"
    | "malformed"
    | "changed"
    | "reset"
    | "create"
    | "comment"
    | "record",
  pool?: TestPool,
) =>
  Effect.gen(function* () {
    const membershipRows: WorkflowMembershipRow[] = [
      {
        role: "unrelated_role",
        member: workflowAllocator,
        grantor: workflowAllocator,
        grantorOid: workflowAllocatorOid,
        grantorSuperuser: false,
        marker,
        adminOption: false,
        setOption: true,
        inheritOption: false,
      },
      {
        role: plane.migrationOwner,
        member: "other_allocator",
        grantor: "other_grantor",
        grantorOid: "20002",
        grantorSuperuser: false,
        marker,
        adminOption: false,
        setOption: true,
        inheritOption: false,
      },
      ...(seedTemporaryMembership
        ? [
            {
              role: plane.migrationOwner,
              member: workflowAllocator,
              grantor: workflowAllocator,
              grantorOid: workflowAllocatorOid,
              grantorSuperuser: false,
              marker,
              adminOption: false,
              setOption: true,
              inheritOption: false,
            },
          ]
        : []),
    ];
    let bootstrapMembershipCandidate: Record<string, unknown> | undefined;
    const roleMarkers = new Map<string, string>();
    let databaseExists = false;
    let databaseMarker: string | null = null;
    let reservedCurrentUser = workflowAllocator;
    let reservedConnectionLost = false;
    const grantStarted = yield* Deferred.make<void>();
    const grantResponse = yield* Deferred.make<void>();
    const releases: boolean[] = [];
    const grantStatement = `GRANT "${plane.migrationOwner}" TO CURRENT_USER${postgres16BootstrapMemberships ? " WITH SET TRUE" : ""}`;
    const revokeStatement = `REVOKE "${plane.migrationOwner}" FROM "${workflowAllocator}" GRANTED BY "${workflowAllocator}"`;
    const ownedAllocatorRoleFlagsRows = (query: string) =>
      query.includes("rolsuper, rolcreatedb, rolcreaterole, rolreplication")
        ? [{ rolsuper: false, rolcreatedb: true, rolcreaterole: true, rolreplication: false }]
        : undefined;
    const ownedAllocatorIdentityRows = (query: string, reserved: boolean) =>
      query.includes("current_user AS allocator")
        ? [
            {
              allocator: reserved ? reservedCurrentUser : workflowAllocator,
              allocator_oid: workflowAllocatorOid,
              allocator_superuser: false,
              allocator_createdb: true,
              allocator_createrole: true,
              allocator_replication: false,
              allocator_inherit: false,
              server_version_num: postgres16BootstrapMemberships ? 160015 : 150015,
            },
          ]
        : undefined;
    const bootstrapIdentityRows = (query: string) =>
      query.includes("AS bootstrap_name") && query.includes("bootstrap.oid=10")
        ? [
            {
              bootstrap_name: fixtureBootstrapIdentity.roleName,
              bootstrap_oid: fixtureBootstrapIdentity.roleOid,
              bootstrap_superuser: true,
            },
          ]
        : undefined;
    const ownedRoleMarkerRows = (query: string, parameters: readonly unknown[]) => {
      if (!query.includes("FROM pg_roles WHERE rolname=$1")) return undefined;
      let roleMarker = roleMarkers.get(String(parameters[0])) ?? "missing";
      if (scenario === "foreign-role-marker") roleMarker = "foreign-role-marker";
      return [{ marker: roleMarker }];
    };
    const readAllocatorAndRole = (
      query: string,
      parameters: readonly unknown[],
      reserved: boolean,
    ) =>
      ownedAllocatorRoleFlagsRows(query) ??
      ownedAllocatorIdentityRows(query, reserved) ??
      bootstrapIdentityRows(query) ??
      ownedRoleMarkerRows(query, parameters);
    const readMembership = (
      query: string,
      parameters: readonly unknown[],
    ): readonly Record<string, unknown>[] | undefined => {
      if (query.includes("FROM pg_auth_members")) {
        const [roleName, memberName] = parameters.map(String);
        return membershipRows
          .filter((row) => row.role === roleName && row.member === memberName)
          .map((row) => ({
            role_name: row.role,
            member_name: row.member,
            grantor_oid: row.grantorOid,
            grantor_name: row.grantor,
            grantor_superuser: row.grantorSuperuser,
            role_marker: roleMarkers.get(row.role) ?? "missing",
            admin_option: row.adminOption,
            set_option: row.setOption,
            inherit_option: row.inheritOption,
          }))
          .map((row) => {
            if (bootstrapMembershipFault === "wrong-superuser-grantor")
              bootstrapMembershipCandidate = row;
            return row;
          });
      }
      return undefined;
    };
    const applyRoleCommand = (query: string) => {
      if (postgres16BootstrapMemberships && query.startsWith("CREATE ROLE ")) {
        const role = [plane.migrationOwner, plane.role, plane.replicationRole].find((candidate) =>
          query.startsWith(`CREATE ROLE "${candidate}" `),
        );
        if (role !== undefined) {
          membershipRows.push(
            workflowBootstrapMembershipRow({
              role,
              migrationOwner: plane.migrationOwner,
              marker,
              fault: bootstrapMembershipFault,
            }),
          );
          if (role === plane.migrationOwner && bootstrapMembershipFault === "extra-row")
            membershipRows.push({
              role,
              member: workflowAllocator,
              grantor: "unverified_grantor",
              grantorOid: "43",
              grantorSuperuser: false,
              marker,
              adminOption: false,
              setOption: true,
              inheritOption: false,
            });
        }
      }
    };
    const recordRoleMarker = (query: string) => {
      if (query.startsWith("COMMENT ON ROLE") && query.includes(marker)) {
        for (const role of [plane.migrationOwner, plane.role, plane.replicationRole])
          if (query.startsWith(`COMMENT ON ROLE "${role}"`)) roleMarkers.set(role, marker);
      }
    };
    const addAttemptMembership = () =>
      membershipRows.push({
        role: plane.migrationOwner,
        member: reservedCurrentUser,
        grantor: reservedCurrentUser,
        grantorOid: workflowAllocatorOid,
        grantorSuperuser: false,
        marker: roleMarkers.get(plane.migrationOwner) ?? "missing-owner-marker",
        adminOption: false,
        setOption: postgres16BootstrapMemberships ? true : null,
        inheritOption: postgres16BootstrapMemberships ? false : null,
      });
    const removeAttemptMembership = (reserved: boolean) => {
      if (scenario === "unproved" && !reserved) return;
      const index = membershipRows.findIndex(
        (row) =>
          row.role === plane.migrationOwner &&
          row.member === workflowAllocator &&
          row.grantor === workflowAllocator &&
          row.grantorOid === workflowAllocatorOid,
      );
      if (index !== -1) membershipRows.splice(index, 1);
    };
    const applyMembershipCommand = (query: string, reserved: boolean) => {
      if (query === grantStatement) addAttemptMembership();
      if (query === `SET ROLE "${plane.migrationOwner}"`)
        reservedCurrentUser = plane.migrationOwner;
      if (query === "RESET ROLE") reservedCurrentUser = workflowAllocator;
      if (query === revokeStatement) removeAttemptMembership(reserved);
    };
    const applyDatabaseCommand = (query: string) => {
      if (query.startsWith("CREATE DATABASE ")) databaseExists = true;
      if (query.startsWith("COMMENT ON DATABASE ") && query.includes(marker))
        databaseMarker = marker;
    };
    const readDatabase = (query: string): readonly Record<string, unknown>[] | undefined => {
      if (query.includes("FROM pg_database"))
        return databaseExists
          ? [{ oid: 123, owner: plane.migrationOwner, marker: databaseMarker }]
          : [];
      if (query === "SELECT current_database() AS database") return [{ database: plane.database }];
      return undefined;
    };
    let identityReads = 0;
    const identityFault = (query: string, reserved: boolean) => {
      if (query.includes("current_user AS allocator")) {
        identityReads++;
        const row = ownedAllocatorIdentityRows(query, reserved)?.[0];
        if (fault === "missing" || !row) return [];
        if (fault === "duplicate") return [row, row];
        if (fault === "malformed") return [{ ...row, allocator_oid: "" }];
        if (fault === "changed" && identityReads > 1) return [{ ...row, allocator_oid: "20002" }];
      }
      return undefined;
    };
    const failurePrefix = new Map([
      ["create", "CREATE DATABASE"],
      ["comment", "COMMENT ON DATABASE"],
      ["record", "COMMENT ON ROLE"],
    ]).get(fault ?? "");
    const read = (query: string, parameters: readonly unknown[], reserved: boolean) => {
      const overridden = identityFault(query, reserved);
      if (overridden) return overridden;
      if (fault === "reset" && query === "RESET ROLE") throw new Error("reset refused");
      const readback =
        readAllocatorAndRole(query, parameters, reserved) ??
        readMembership(query, parameters) ??
        readDatabase(query);
      if (readback !== undefined) return readback;
      applyRoleCommand(query);
      recordRoleMarker(query);
      applyMembershipCommand(query, reserved);
      applyDatabaseCommand(query);
      return [];
    };
    const f = yield* fixture(read, {
      pool,
      separateControlConnection: true,
      useControlConnectionForReserve: () => reservedConnectionLost,
      failReservedStatement: (query) =>
        reservedConnectionLost &&
        (query.includes("current_user AS allocator") || query.includes("FROM pg_auth_members")),
      afterStatement: (query) => {
        if (failurePrefix && query.startsWith(failurePrefix))
          return Effect.fail(
            new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: "lost reply" }) }),
          );
        if (query !== grantStatement) return Effect.void;
        if (scenario === "interrupted")
          return Deferred.succeed(grantStarted, undefined).pipe(
            Effect.flatMap(() => Deferred.await(grantResponse)),
          );
        if (scenario === "uncertain" || scenario === "connection-loss" || scenario === "unproved") {
          reservedConnectionLost = scenario !== "uncertain";
          return Effect.fail(
            new SqlError.SqlError({
              reason: new SqlError.UnknownError({
                cause: new Error("simulated lost GRANT response"),
              }),
            }),
          );
        }
        return Effect.void;
      },
      release: Effect.sync(() => {
        releases.push(
          membershipRows.some(
            (row) =>
              row.role === plane.migrationOwner &&
              row.member === workflowAllocator &&
              row.grantor === workflowAllocator &&
              row.adminOption === false &&
              row.setOption === (postgres16BootstrapMemberships ? true : null) &&
              row.inheritOption === (postgres16BootstrapMemberships ? false : null),
          ),
        );
      }),
    });
    return {
      ...f,
      membershipRows,
      get bootstrapMembershipCandidate() {
        return bootstrapMembershipCandidate;
      },
      releases,
      grantStarted,
      loseReservedConnection: () => {
        reservedConnectionLost = true;
      },
      grantResponse,
      get reservedConnectionLost() {
        return reservedConnectionLost;
      },
      get databaseExists() {
        return databaseExists;
      },
    };
  });

it.effect(
  "provisions with a workflow allocator and removes only the exact temporary membership",
  () =>
    Effect.gen(function* () {
      const f = yield* workflowMembershipFixture("success");
      const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
      expect(result).toMatchObject({ _tag: "Success" });
      expect(f.databaseExists).toBe(true);
      expect(
        f.membershipRows.some(
          (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
        ),
      ).toBe(false);
      expect(f.membershipRows).toHaveLength(2);
      expect(f.releases.at(-1)).toBe(false);
      expect(f.commands.some(({ query }) => query.startsWith("SET ROLE "))).toBe(true);
      expect(f.commands.some(({ query }) => query === "RESET ROLE")).toBe(true);
    }),
);

it.effect("cleans an uncertain GRANT result while preserving its original failure", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("uncertain");
    const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "OwnedApplicationError", reason: "scoped-role-provisioning-failed" },
    });
    expect(
      f.commands.some(({ query }) => query.startsWith("REVOKE ") && query.includes("GRANTED BY")),
    ).toBe(true);
    expect(
      f.membershipRows.some(
        (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
      ),
    ).toBe(false);
    expect(f.membershipRows).toHaveLength(2);
    expect(f.databaseExists).toBe(false);
    expect(f.releases.at(-1)).toBe(false);
  }),
);

it.effect(
  "preserves PostgreSQL 16 bootstrap ADMIN memberships and removes only the temporary grant",
  () =>
    Effect.gen(function* () {
      const f = yield* workflowMembershipFixture("success", false, true);
      const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
      expect(result).toMatchObject({ _tag: "Success" });
      expect(f.databaseExists).toBe(true);
      expect(f.commands.filter(({ query }) => query.startsWith("CREATE DATABASE "))).toHaveLength(
        1,
      );
      expect(
        f.commands.some(
          ({ query }) => query.includes("AS bootstrap_name") && query.includes("bootstrap.oid=10"),
        ),
      ).toBe(true);
      const bootstrapMemberships = f.membershipRows.filter(
        (row) =>
          [plane.migrationOwner, plane.role, plane.replicationRole].includes(row.role) &&
          row.member === workflowAllocator,
      );
      expect(bootstrapMemberships).toHaveLength(3);
      expect(
        bootstrapMemberships.every(
          (row) =>
            row.grantor === fixtureBootstrapIdentity.roleName &&
            row.grantorOid === fixtureBootstrapIdentity.roleOid &&
            row.adminOption === true &&
            row.setOption === false &&
            row.inheritOption === false,
        ),
      ).toBe(true);
      expect(
        f.membershipRows.some(
          (row) =>
            row.role === plane.migrationOwner &&
            row.member === workflowAllocator &&
            row.grantor === workflowAllocator &&
            row.grantorOid === workflowAllocatorOid,
        ),
      ).toBe(false);
      expect(f.releases.at(-1)).toBe(false);
    }),
);

it.effect(
  "preserves PostgreSQL 16 bootstrap ADMIN memberships after an uncertain temporary GRANT",
  () =>
    Effect.gen(function* () {
      const f = yield* workflowMembershipFixture("uncertain", false, true);
      const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "OwnedApplicationError", reason: "scoped-role-provisioning-failed" },
      });
      expect(f.databaseExists).toBe(false);
      expect(
        f.membershipRows.filter(
          (row) =>
            [plane.migrationOwner, plane.role, plane.replicationRole].includes(row.role) &&
            row.member === workflowAllocator &&
            row.grantor === fixtureBootstrapIdentity.roleName &&
            row.grantorOid === fixtureBootstrapIdentity.roleOid &&
            row.adminOption === true &&
            row.setOption === false &&
            row.inheritOption === false,
        ),
      ).toHaveLength(3);
      expect(
        f.membershipRows.some(
          (row) => row.role === plane.migrationOwner && row.grantor === workflowAllocator,
        ),
      ).toBe(false);
      expect(f.commands.filter(({ query }) => query.startsWith("CREATE DATABASE "))).toHaveLength(
        0,
      );
      expect(f.releases.at(-1)).toBe(false);
    }),
);

it.effect(
  "uses healthy-connection cleanup after PG16 reserved loss without revoking bootstrap membership",
  () =>
    Effect.gen(function* () {
      const f = yield* workflowMembershipFixture("connection-loss", false, true);
      const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "OwnedApplicationError", reason: "scoped-role-provisioning-failed" },
      });
      expect(f.reservedConnectionLost).toBe(true);
      expect(f.controlCommands.some(({ query }) => query.includes("FROM pg_auth_members"))).toBe(
        true,
      );
      expect(
        f.controlCommands.some(
          ({ query }) => query.startsWith("REVOKE ") && query.includes("GRANTED BY"),
        ),
      ).toBe(true);
      expect(
        f.membershipRows.some(
          (row) =>
            row.role === plane.migrationOwner &&
            row.member === workflowAllocator &&
            row.grantor === fixtureBootstrapIdentity.roleName &&
            row.grantorOid === fixtureBootstrapIdentity.roleOid &&
            row.adminOption === true &&
            row.setOption === false &&
            row.inheritOption === false,
        ),
      ).toBe(true);
      expect(
        f.membershipRows.some(
          (row) => row.role === plane.migrationOwner && row.grantor === workflowAllocator,
        ),
      ).toBe(false);
      expect(f.databaseExists).toBe(false);
      expect(f.releases.at(-1)).toBe(false);
    }),
);

it.effect("removes only the interrupted PG16 temporary grant and retains bootstrap rows", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("interrupted", false, true);
    const run = Effect.gen(function* () {
      const provisioning = yield* Effect.scoped(f.pg.provision(plane)).pipe(Effect.forkChild);
      yield* Deferred.await(f.grantStarted);
      yield* Fiber.interrupt(provisioning);
      expect((yield* Fiber.await(provisioning))._tag).toBe("Failure");
      expect(
        f.membershipRows.filter(
          (row) =>
            [plane.migrationOwner, plane.role, plane.replicationRole].includes(row.role) &&
            row.member === workflowAllocator &&
            row.grantor === fixtureBootstrapIdentity.roleName &&
            row.grantorOid === fixtureBootstrapIdentity.roleOid &&
            row.adminOption === true &&
            row.setOption === false &&
            row.inheritOption === false,
        ),
      ).toHaveLength(3);
      expect(
        f.membershipRows.some(
          (row) => row.role === plane.migrationOwner && row.grantor === workflowAllocator,
        ),
      ).toBe(false);
      expect(f.databaseExists).toBe(false);
      expect(f.releases.at(-1)).toBe(false);
    });
    yield* run.pipe(
      Effect.ensuring(Deferred.succeed(f.grantResponse, undefined).pipe(Effect.asVoid)),
    );
  }),
);

it.effect("fails before database creation on an unclassified PG16 role membership", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("success", false, true, "extra-row");
    const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OwnedApplicationError",
        reason: "postgres-bootstrap-role-membership-unproved",
      },
    });
    expect(
      f.commands.some(
        ({ query }) => query.startsWith("GRANT ") && query.includes("TO CURRENT_USER"),
      ),
    ).toBe(false);
    expect(f.commands.filter(({ query }) => query.startsWith("CREATE DATABASE "))).toHaveLength(0);
    expect(
      f.commands.some(({ query }) => query.startsWith("REVOKE ") && query.includes("GRANTED BY")),
    ).toBe(false);
  }),
);

for (const membershipFault of [
  "wrong-grantor",
  "wrong-superuser-grantor",
  "wrong-options",
  "incomplete-readback",
] as const)
  it.effect(`fails closed on PG16 bootstrap membership ${membershipFault}`, () =>
    Effect.gen(function* () {
      const f = yield* workflowMembershipFixture("success", false, true, membershipFault);
      const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
      if (membershipFault === "wrong-superuser-grantor") {
        expect(f.bootstrapMembershipCandidate).toMatchObject({
          role_name: plane.migrationOwner,
          member_name: workflowAllocator,
          grantor_name: "other_superuser",
          grantor_oid: "42",
          grantor_superuser: true,
        });
      }
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "OwnedApplicationError",
          reason: "postgres-bootstrap-role-membership-unproved",
        },
      });
      expect(
        f.commands.some(
          ({ query }) => query.startsWith("GRANT ") && query.includes("TO CURRENT_USER"),
        ),
      ).toBe(false);
      expect(f.commands.filter(({ query }) => query.startsWith("CREATE DATABASE "))).toHaveLength(
        0,
      );
      expect(
        f.commands.some(({ query }) => query.startsWith("REVOKE ") && query.includes("GRANTED BY")),
      ).toBe(false);
    }),
  );

it.effect("reconciles an uncertain GRANT on a healthy control connection after reserved loss", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("connection-loss");
    const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "OwnedApplicationError", reason: "scoped-role-provisioning-failed" },
    });
    expect(f.reservedConnectionLost).toBe(true);
    expect(f.controlCommands.some(({ query }) => query.includes("FROM pg_auth_members"))).toBe(
      true,
    );
    expect(
      f.controlCommands.some(
        ({ query }) => query.startsWith("REVOKE ") && query.includes("GRANTED BY"),
      ),
    ).toBe(true);
    expect(
      f.membershipRows.some(
        (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
      ),
    ).toBe(false);
    expect(f.membershipRows).toHaveLength(2);
    expect(f.databaseExists).toBe(false);
    expect(f.releases.at(-1)).toBe(false);
  }),
);

it.effect("fails closed and keeps both failures when membership cleanup cannot be proved", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("unproved");
    const result = yield* Effect.exit(Effect.scoped(f.pg.provision(plane)));
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    const reasons = Cause.pretty(
      Cause.map(
        result.cause,
        (error) => new Error(error instanceof OwnedApplicationError ? error.reason : String(error)),
      ),
    );
    expect(reasons).toContain("scoped-role-provisioning-failed");
    expect(reasons).toContain("postgres-temporary-role-cleanup-unproved");
    expect(
      f.membershipRows.some(
        (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
      ),
    ).toBe(true);
    expect(f.databaseExists).toBe(false);
    expect(f.releases.at(-1)).toBe(true);
  }),
);

it.effect("cleans an interrupted GRANT attempt before returning the reserved connection", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("interrupted");
    const run = Effect.gen(function* () {
      const provisioning = yield* Effect.scoped(f.pg.provision(plane)).pipe(Effect.forkChild);
      yield* Deferred.await(f.grantStarted);
      yield* Fiber.interrupt(provisioning);
      expect((yield* Fiber.await(provisioning))._tag).toBe("Failure");
      expect(
        f.membershipRows.some(
          (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
        ),
      ).toBe(false);
      expect(f.databaseExists).toBe(false);
      expect(f.releases.at(-1)).toBe(false);
    });
    yield* run.pipe(
      Effect.ensuring(Deferred.succeed(f.grantResponse, undefined).pipe(Effect.asVoid)),
    );
  }),
);

it.effect("does not revoke a pre-existing exact migration-owner membership", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("success", true);
    const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "OwnedApplicationError",
        reason: "postgres-temporary-role-membership-preexisting",
      },
    });
    expect(
      f.commands.some(
        ({ query }) => query.startsWith("GRANT ") && query.includes("TO CURRENT_USER"),
      ),
    ).toBe(false);
    expect(
      f.commands.some(({ query }) => query.startsWith("REVOKE ") && query.includes("GRANTED BY")),
    ).toBe(false);
    expect(
      f.membershipRows.some(
        (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
      ),
    ).toBe(true);
    expect(f.databaseExists).toBe(false);
  }),
);

it.effect("does not grant membership to a same-name migration role with a foreign marker", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("foreign-role-marker");
    const result = yield* Effect.result(Effect.scoped(f.pg.provision(plane)));
    expect(result).toMatchObject({
      failure: { reason: "postgres-role-ownership-unproved" },
    });
    expect(
      f.commands.some(
        ({ query }) => query.startsWith("GRANT ") && query.includes("TO CURRENT_USER"),
      ),
    ).toBe(false);
    expect(
      f.membershipRows.some(
        (row) => row.role === plane.migrationOwner && row.member === workflowAllocator,
      ),
    ).toBe(false);
  }),
);

for (const fault of [
  "missing",
  "duplicate",
  "malformed",
  "changed",
  "record",
  "create",
  "comment",
  "reset",
] as const)
  it.effect("holds workflow bootstrap on " + fault, () =>
    Effect.gen(function* () {
      const f = yield* workflowMembershipFixture("success", false, true, "none", fault);
      const error = yield* Effect.flip(Effect.scoped(f.pg.provision(plane)));
      const statements = f.commands.map((c) => c.query);
      if (fault === "reset") {
        expect(error).toMatchObject({ reason: "postgres-temporary-role-cleanup-unproved" });
        expect(statements).toContain("RESET ROLE");
        return;
      }
      if (fault === "create" || fault === "comment") {
        expect(error).toMatchObject({ reason: "scoped-role-provisioning-failed" });
        expect(statements.filter((q) => q.startsWith("CREATE DATABASE"))).toHaveLength(1);
        expect(f.releases.at(-1)).toBe(false);
        expect(yield* Effect.isFailure(Effect.scoped(f.pg.provision(plane)))).toBe(true);
        expect(f.commands.filter((c) => c.query.startsWith("CREATE DATABASE"))).toHaveLength(1);
        return;
      }
      if (fault === "record") expect(statements).toContain("ROLLBACK");
      else expect(error).toMatchObject({ reason: "postgres-temporary-role-allocator-unproved" });
      expect(
        statements.some((q) => q.startsWith("GRANT ") || q.startsWith("CREATE DATABASE")),
      ).toBe(false);
    }),
  );

it.effect("requires workflow identities and nonreplicating logins without logical WAL", () =>
  Effect.gen(function* () {
    const f = yield* workflowMembershipFixture("success", false, true);
    expect(yield* Effect.flip(Effect.scoped(f.pg.provision(app)))).toMatchObject({
      reason: "postgres-identity-mismatch",
    });
    expect(f.commands).toHaveLength(0);
    yield* Effect.scoped(f.pg.provision(plane));
    expect(f.commands.some((c) => c.query.includes("wal_level"))).toBe(false);
    const roles = f.commands.filter((c) => c.query.startsWith("CREATE ROLE"));
    expect(roles).toHaveLength(3);
    expect(roles.every((c) => c.query.includes(" NOREPLICATION "))).toBe(true);
    const commits = f.commands.flatMap(({ query }, index) => (query === "COMMIT" ? [index] : []));
    expect(commits).toHaveLength(3);
    for (const [index, role] of [
      plane.migrationOwner,
      plane.role,
      plane.replicationRole,
    ].entries()) {
      const commit = commits[index]!;
      expect(f.commands[commit - 2]?.query.startsWith('COMMENT ON ROLE "' + role + '"')).toBe(true);
      const read = f.commands[commit - 1];
      expect(read?.query).toContain("FROM pg_auth_members");
      expect(read?.parameters).toEqual([role, workflowAllocator]);
      expect(f.controlCommands).not.toContainEqual(read);
    }
  }),
);

it.effect("refuses elevated or incomplete allocator flags before role creation", () =>
  Effect.gen(function* () {
    const flags = {
      rolsuper: false,
      rolcreatedb: true,
      rolcreaterole: true,
      rolreplication: false,
    };
    for (const rows of [
      [],
      [flags, flags],
      [{ ...flags, rolsuper: true }],
      [{ ...flags, rolreplication: true }],
      [{ ...flags, rolcreatedb: false }],
      [{ ...flags, rolcreaterole: false }],
    ]) {
      const f = yield* fixture(() => rows);
      expect(yield* Effect.flip(Effect.scoped(f.pg.provision(plane)))).toMatchObject({
        reason: "postgres-allocator-grants-unverified",
      });
      expect(f.commands).toHaveLength(1);
    }
  }),
);

for (const scenario of ["success", "connection-loss", "unproved"] as const)
  it.effect("releases a single creation permit before " + scenario, () =>
    Effect.gen(function* () {
      const pool = yield* makePool;
      const f = yield* workflowMembershipFixture(scenario, false, true, "none", undefined, pool);
      const done = yield* Deferred.make<void>();
      const fiber = yield* Effect.forkChild(
        Effect.scoped(
          Effect.gen(function* () {
            const result = yield* Effect.exit(f.pg.provision(plane));
            yield* Deferred.succeed(done, undefined);
            yield* Deferred.await(pool.gate);
            return result;
          }),
        ),
      );
      yield* TestClock.adjust(Duration.zero);
      const progressed = yield* Deferred.isDone(done);
      if (!progressed) yield* pool.unblock;
      const events = [...pool.events];
      const held = pool.leases;
      yield* Deferred.succeed(pool.gate, undefined);
      const result = yield* Fiber.join(fiber);
      expect(progressed).toBe(true);
      expect(held).toBe(0);
      expect(events).not.toContain("database closed");
      expect(pool.leases).toBe(0);
      const end = events.lastIndexOf("released:reserved");
      expect(end, JSON.stringify(events)).toBeGreaterThan(0);
      expect(f.commands.filter((c) => c.query.startsWith("CREATE DATABASE"))).toHaveLength(
        scenario === "success" ? 1 : 0,
      );
      if (scenario === "success") {
        expect(result._tag).toBe("Success");
        expect(events.indexOf("waiting:catalog", end)).toBeGreaterThan(end);
        expect(pool.events.at(-1)).toBe("database closed");
      } else {
        expect(events).toContain("discard:reserved");
        expect(events.indexOf("waiting:fallback")).toBeGreaterThan(end);
        expect(result._tag).toBe("Failure");
        expect(f.releases.at(-1)).toBe(scenario === "unproved");
      }
    }),
  );

it.effect("bounds masked fallback acquisition and never reconciles a late lease", () =>
  Effect.gen(function* () {
    const pool = yield* makePool;
    pool.stall();
    const f = yield* workflowMembershipFixture(
      "connection-loss",
      false,
      true,
      "none",
      undefined,
      pool,
    );
    const fiber = yield* Effect.forkChild(Effect.scoped(f.pg.provision(plane)));
    yield* Deferred.await(pool.fallbackStarted);
    yield* TestClock.adjust(Duration.seconds(5));
    const exit = fiber.pollUnsafe();
    const count = f.commands.length;
    yield* Deferred.succeed(pool.gate, undefined);
    yield* TestClock.adjust(Duration.zero);
    yield* Fiber.await(fiber);
    if (!exit || exit._tag !== "Failure")
      return yield* Effect.die("expected bounded failure before fallback release");
    const reasons = Cause.pretty(
      Cause.map(
        exit.cause,
        (e) => new Error(e instanceof OwnedApplicationError ? e.reason : String(e)),
      ),
    );
    expect(reasons).toContain("scoped-role-provisioning-failed");
    expect(reasons).toContain("postgres-temporary-role-cleanup-unproved");
    expect(f.commands).toHaveLength(count);
    expect(pool.events).toContain("released:fallback");
    expect(f.databaseExists).toBe(false);
    expect(pool.leases).toBe(0);
    expect(pool.events).toContain("discard:reserved");
    expect(
      f.membershipRows.some(
        (row) => row.grantor === workflowAllocator && row.role === plane.migrationOwner,
      ),
    ).toBe(true);
  }),
);

it.effect("cancels a queued fallback when the discarded permit is unavailable", () =>
  Effect.gen(function* () {
    const pool = yield* makePool;
    pool.exhaust();
    const f = yield* workflowMembershipFixture(
      "connection-loss",
      false,
      true,
      "none",
      undefined,
      pool,
    );
    const fiber = yield* Effect.forkChild(Effect.scoped(f.pg.provision(plane)));
    yield* Deferred.await(pool.fallbackStarted);
    yield* TestClock.adjust(Duration.seconds(5));
    const exit = fiber.pollUnsafe();
    yield* pool.unblock;
    yield* TestClock.adjust(Duration.zero);
    yield* Fiber.await(fiber);
    expect(exit?._tag).toBe("Failure");
    expect(pool.events).not.toContain("acquired:fallback");
    expect(pool.leases).toBe(0);
    expect(f.controlCommands.some((c) => c.query.startsWith("REVOKE "))).toBe(false);
  }),
);

for (const mode of ["legacy", "PG16", "masked", "exhausted"] as const)
  it.effect("recovers an interrupted grant after reserved loss: " + mode, () =>
    Effect.gen(function* () {
      const pool = yield* makePool;
      if (mode === "masked") pool.stall();
      if (mode === "exhausted") pool.exhaust();
      const f = yield* workflowMembershipFixture(
        "interrupted",
        false,
        mode !== "legacy",
        "none",
        undefined,
        pool,
      );
      const fiber = yield* Effect.forkChild(Effect.scoped(f.pg.provision(plane)));
      yield* Deferred.await(f.grantStarted);
      const granted = [...f.membershipRows];
      const temporary = granted.filter(
        (row) => row.role === plane.migrationOwner && row.grantor === workflowAllocator,
      );
      expect(temporary).toHaveLength(1);
      f.loseReservedConnection();
      const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber));
      yield* TestClock.adjust(Duration.millis(4999));
      const before = fiber.pollUnsafe();
      yield* TestClock.adjust(Duration.millis(1));
      const exit = fiber.pollUnsafe();
      const count = f.commands.length;
      yield* Deferred.succeed(pool.gate, undefined);
      if (mode === "exhausted") yield* pool.unblock;
      yield* Deferred.succeed(f.grantResponse, undefined);
      yield* TestClock.adjust(Duration.zero);
      yield* Fiber.join(interruption);
      if (!exit || exit._tag !== "Failure")
        return yield* Effect.die("expected bounded interruption");
      expect(Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(pool.events).toContain("discard:reserved");
      expect(pool.leases).toBe(0);
      expect(f.commands).toHaveLength(count);
      expect(f.commands.filter((c) => c.query.startsWith("GRANT "))).toHaveLength(1);
      expect(f.commands.some((c) => c.query.startsWith("CREATE DATABASE"))).toBe(false);
      const revokes = f.controlCommands
        .filter((c) => c.query.startsWith("REVOKE "))
        .map((c) => c.query);
      if (mode === "masked" || mode === "exhausted") {
        expect(before).toBeUndefined();
        expect(
          Cause.pretty(
            Cause.map(
              exit.cause,
              (e) => new Error(e instanceof OwnedApplicationError ? e.reason : String(e)),
            ),
          ),
        ).toContain("postgres-temporary-role-cleanup-unproved");
        expect(revokes).toEqual([]);
        expect(f.membershipRows).toEqual(granted);
        if (mode === "masked") expect(pool.events).toContain("released:fallback");
        return;
      }
      expect(revokes).toEqual([
        'REVOKE "' +
          plane.migrationOwner +
          '" FROM "' +
          workflowAllocator +
          '" GRANTED BY "' +
          workflowAllocator +
          '"',
      ]);
      expect(f.membershipRows).toEqual(granted.filter((row) => row !== temporary[0]));
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }),
  );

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
it.effect("reconstructs the exact non-secret workflow plane from reordered bindings", () =>
  Effect.gen(function* () {
    const bindings = [...resourceBindings, { resource: "other", providerResourceId: "other-id" }];
    const restored = yield* Schema.decodeUnknownEffect(RepositoryOwnedWorkflowProviderPlanSchema)(
      JSON.parse(JSON.stringify({ ...plan, resourceBindings: [...bindings].reverse() })),
    );
    expect(repositoryOwnedWorkflowProviderPlanMatchesAttempt(restored, attempt, bindings)).toBe(
      true,
    );
    expect(
      repositoryOwnedWorkflowProviderPlanMatchesAttempt(restored, attempt, resourceBindings),
    ).toBe(false);
    expect(
      repositoryOwnedWorkflowProviderPlanMatchesAttempt(
        restored,
        { ...attempt, checkout: "/other" },
        bindings,
      ),
    ).toBe(false);
    const identity = yield* ownedWorkflowPostgresIdentityForPlan(config, restored);
    expect(identity).toEqual({
      ...expectedIdentity,
      ...attempt,
      schemaVersion: 1,
      resource: "workflow-execution",
      providerResourceId,
      authorityId,
    });
    expect(identity).toEqual(yield* ownedWorkflowPostgresIdentityForPlan(config, plan));
    const mapped = ownedPostgresPlaneForIdentity(identity);
    expect(mapped).toMatchObject({
      server: authorityId,
      ownerToken: expectedIdentity.executionDatabaseIdentity,
      role: expectedIdentity.apiRole,
      replicationRole: expectedIdentity.runnerRole,
      migrationOwner: expectedIdentity.migrationRole,
      database,
    });
    expect(mapped.resources.map((r) => r.name)).toEqual([
      database,
      identity.apiRole,
      identity.runnerRole,
      identity.migrationRole,
    ]);
  }),
);
it.effect("denies unapproved workflow control targets", () =>
  Effect.gen(function* () {
    for (const endpoint of [
      "bad",
      serverEndpoint + "?host=other",
      serverEndpoint + "#x",
      serverEndpoint + "/other",
      "postgres://localhost/workflow_control",
      serverEndpoint.replace("://", "://user@"),
    ]) {
      expect(
        yield* Effect.flip(
          ownedWorkflowPostgresIdentityForPlan({ ...config, serverEndpoint: endpoint }, plan),
        ),
      ).toMatchObject({ reason: "postgres-control-target-not-approved" });
    }
  }),
);
it.effect("refuses substituted plans and ambiguous workflow resources", () =>
  Effect.gen(function* () {
    const runtime = plan.workflowRuntime;
    const ids = workflowStateBinding.ownershipRecordIds;
    const invalid: Partial<RepositoryOwnedWorkflowProviderPlan>[] = [
      { providerAuthorityId: "other" },
      { resourceBindings: [] },
      { resourceBindings: [{ resource: "workflow-execution", providerResourceId: null }] },
      {
        resourceBindings: [
          ...resourceBindings,
          { resource: "workflow-execution", providerResourceId: "other" },
        ],
      },
      { resourceBindings: [...resourceBindings, { resource: "other", providerResourceId }] },
      { resourceBindings: [{ resource: "workflow-execution", providerResourceId: "new" }] },
      { attempt: { ...attempt, attemptId: "other" } },
      { attempt: { ...attempt, checkout: "/different" } },
      { workflowStateBinding: { ...workflowStateBinding, generation: 5 } },
      {
        workflowStateBinding: {
          ...workflowStateBinding,
          ownershipRecordIds: { ...ids, runStore: ids.commandStore },
        },
      },
      {
        workflowStateBinding: {
          ...workflowStateBinding,
          ownershipRecordIds: { ...ids, database: "shared" },
        },
      },
      { workflowRuntime: { ...runtime, workflowGroupTarget: "workflow-execution:other" } },
      { workflowRuntime: { ...runtime, runtimeBindings: { ...runtimeBindings, owner: "other" } } },
      {
        workflowRuntime: {
          ...runtime,
          runtimeBindings: { ...runtimeBindings, workflowClusterStorePrefix: "other" },
        },
      },
      { workflowRuntime: { ...runtime, databaseCredentialSecretName: "wfpg-" + "0".repeat(24) } },
      { executionDatabaseIdentity: "sha256:" + "0".repeat(64) },
    ];
    for (const patch of invalid)
      expect(
        yield* Effect.isFailure(
          ownedWorkflowPostgresIdentityForPlan(config, { ...plan, ...patch }),
        ),
      ).toBe(true);
  }),
);

const activityPrefix = expectedIdentity.clusterStore;
const activityColumns: Record<string, string> = {
  locks: "shard_id:varchar address:varchar acquired_at:timestamp",
  runners: "machine_id:int4 address:varchar runner:text healthy:bool last_heartbeat:timestamp",
  messages:
    "id:int8 rowid:int8 message_id:varchar shard_id:varchar entity_type:varchar entity_id:varchar kind:int4 tag:varchar payload:text headers:text processed:bool request_id:int8 reply_id:int8 last_reply_id:int8 deliver_at:int8",
  replies: "id:int8 rowid:int8 kind:int4 request_id:int8 payload:text sequence:int4 acked:bool",
  migrations: "migration_id:int4 name:text",
};
const activityFixture = Effect.fnUntraced(function* (
  options: {
    connection?: object;
    fields?: string;
    missing?: boolean;
    rows?: ReadonlyArray<Record<string, unknown>>;
    totals?: object;
    now?: () => number;
    stall?: boolean;
    wrongVersion?: boolean;
    fault?: string;
    independent?: Error;
  } = {},
) {
  const events: string[] = [];
  const record = (event: string) =>
    Effect.sync(() => {
      events.push(event);
    });
  const rows = options.rows ?? [];
  const f = yield* fixture(
    (query, args) => {
      if (query.includes("current_database()"))
        return [
          {
            db: database,
            principal: expectedIdentity.apiRole,
            login: expectedIdentity.apiRole,
            namespace: "workflow_state",
            oid: "42",
            owner: expectedIdentity.migrationRole,
            marker: expectedIdentity.ownerMarker,
            isolation: "repeatable read",
            ro: "on",
            ...options.connection,
          },
        ];
      if (query.includes("pg_catalog.pg_class")) {
        if (options.missing) return [];
        expect(query).toContain("pg_table_is_visible");
        expect(query).toContain("NOT c.relrowsecurity");
        return [
          {
            fields:
              options.fields ??
              activityColumns[String(args[0]).slice(activityPrefix.length + 1)]?.split(" "),
          },
        ];
      }
      if (query.includes("migration_id,name"))
        return [
          { migration_id: 1, name: "create_tables" },
          { migration_id: 2, name: options.wrongVersion ? "private" : "entity_type_size" },
        ];
      if (query.includes("AS locks"))
        return [{ locks: 0, runners: 0, messages: rows.length, ...options.totals }];
      if (query.includes("AS linked")) return rows;
      return [];
    },
    {
      release: record("returned"),
      afterStatement: (q) =>
        Effect.suspend(() => {
          events.push(q);
          if (options.stall && q.includes("AS linked")) return Effect.never;
          if (q.toUpperCase() !== options.fault) return Effect.void;
          const driver = new SqlError.SqlError({
            reason: new SqlError.UnknownError({ cause: new Error("private-activity-value") }),
          });
          if (options.independent)
            return Effect.failCause(
              Cause.combine(Cause.die(options.independent), Cause.die(driver)),
            );
          return Effect.fail(driver);
        }),
    },
  );
  const input = {
    configuration: config,
    plan,
    databaseOid: "42",
    connect: () => Effect.acquireRelease(Effect.succeed(f.sql), () => record("closed")),
    now: options.now ?? (() => 100),
  };
  return { ...f, events, input, read: inspectClusterActivity(input) };
});
it.effect("checks the cluster snapshot, scope, migration and complete projections", () =>
  Effect.gen(function* () {
    const f = yield* activityFixture();
    expect(yield* f.read).toEqual({
      locks: 0,
      runners: 0,
      messages: 0,
      pendingMessages: 0,
      observedAt: 100,
      providerCessationProven: false,
    });
    expect(f.commands[1]?.query).toContain("REPEATABLE READ, READ ONLY");
    expect(f.commands.at(-1)?.query.toLowerCase()).toBe("commit");
    for (const patch of [
      { oid: "43" },
      { marker: "private" },
      { namespace: "public" },
      { login: "wrong" },
      { principal: "wrong" },
      { isolation: "read committed" },
      { ro: "off" },
    ]) {
      const bad = yield* activityFixture({ connection: patch });
      const error = yield* Effect.flip(bad.read);
      expect(JSON.stringify(error)).not.toContain("private");
      expect(bad.commands.at(-1)?.query.toLowerCase()).toBe("rollback");
    }
    for (const options of [
      { fields: "" },
      { missing: true },
      { wrongVersion: true },
      { totals: { messages: 1 } },
      { totals: { messages: 4097 } },
      { totals: { locks: -1 } },
      { now: () => NaN },
    ]) {
      expect(yield* Effect.isFailure((yield* activityFixture(options)).read)).toBe(true);
    }
    expect(yield* Effect.isFailure(f.sql.withTransaction(f.read))).toBe(true);
    for (const end of [99, 5101]) {
      const times = [100, end];
      expect(
        yield* Effect.isFailure((yield* activityFixture({ now: () => times.shift() ?? 0 })).read),
      ).toBe(true);
    }
    const timed = yield* activityFixture({ stall: true });
    const waiting = yield* Effect.forkChild(timed.read);
    yield* TestClock.adjust(Duration.seconds(5));
    expect((yield* Fiber.await(waiting))._tag).toBe("Failure");
    expect(timed.commands.at(-1)?.query.toLowerCase()).toBe("rollback");
    const stalled = yield* activityFixture({ stall: true });
    const fiber = yield* Effect.forkChild(stalled.read);
    yield* TestClock.adjust(Duration.millis(1));
    yield* Fiber.interrupt(fiber);
    const stopped = yield* Fiber.await(fiber);
    expect(stopped._tag === "Failure" && Cause.hasInterruptsOnly(stopped.cause)).toBe(true);
    expect(stalled.commands.at(-1)?.query.toLowerCase()).toBe("rollback");
  }),
);

for (const fault of ["COMMIT", "ROLLBACK"])
  it.effect("redacts activity finalizer failure on " + fault, () =>
    Effect.gen(function* () {
      const f = yield* activityFixture({ fault, wrongVersion: fault === "ROLLBACK" });
      const result = yield* Effect.exit(f.read);
      expect(f.events.slice(-3)).toEqual([fault, "returned", "closed"]);
      expect(f.commands).toHaveLength(fault === "COMMIT" ? 12 : 10);
      expect(f.commands.at(-1)?.query).toBe(fault);
      expect(f.events.filter((q) => q === "BEGIN")).toHaveLength(1);
      if (result._tag === "Success") return yield* Effect.die("unexpected activity evidence");
      expect(Cause.pretty(result.cause)).not.toContain("private-activity-value");
      expect(JSON.stringify(result.cause)).not.toMatch(
        /private-activity-value|pg_catalog|workflow_state/,
      );
      expect(result.cause.reasons).toMatchObject([
        { _tag: "Fail", error: { _tag: "ClusterActivityUnverified" } },
      ]);
    }),
  );

it.effect("keeps independent activity defects without exposing the SQL cause", () =>
  Effect.gen(function* () {
    const independent = new Error("independent");
    const f = yield* activityFixture({ fault: "COMMIT", independent });
    const result = yield* Effect.exit(f.read);
    if (result._tag === "Success") return yield* Effect.die("unexpected activity evidence");
    expect(result.cause.reasons.some((r) => Cause.isDieReason(r) && r.defect === independent)).toBe(
      true,
    );
    expect(result.cause.reasons.filter(Cause.isFailReason)).toHaveLength(1);
    expect(Cause.pretty(result.cause)).not.toContain("private-activity-value");
    expect(f.events.slice(-3)).toEqual(["COMMIT", "returned", "closed"]);
  }),
);

it.effect("never infers activity after stalled reads and failed rollback", () =>
  Effect.gen(function* () {
    for (const cancel of [true, false]) {
      const f = yield* activityFixture({ stall: true, fault: "ROLLBACK" });
      const fiber = yield* Effect.forkChild(f.read);
      yield* TestClock.adjust("1 second");
      if (cancel) yield* Fiber.interrupt(fiber);
      else yield* TestClock.adjust("4 seconds");
      const result = yield* Fiber.await(fiber);
      if (result._tag === "Success") return yield* Effect.die("unexpected activity evidence");
      expect(Cause.hasInterrupts(result.cause)).toBe(cancel);
      expect(JSON.stringify(result.cause)).not.toContain("private-activity-value");
      expect(f.events.slice(-3)).toEqual(["ROLLBACK", "returned", "closed"]);
    }
  }),
);

const requestRow = "(1,101,0,1,101,NULL,202,100,'s','t','e','run','{}','{}')";
const ackRow = "(2,102,1,1,101,201,202,NULL,'s','t','e',NULL,NULL,NULL)";
const interruptRow = "(3,103,2,1,101,NULL,202,NULL,'s','t','e',NULL,NULL,NULL)";
const exitRow = "(202,0,101,NULL,0)";
const chunkRow = "(201,NULL,101,0,1)";
it.effect(
  "executes the cluster projection against synthetic Effect links and all registrations",
  () =>
    Effect.gen(function* () {
      const db = yield* SqlClient.SqlClient;
      const f = yield* activityFixture();
      yield* f.read;
      const query = f.commands.find((c) => c.query.includes("AS linked"));
      const totals = f.commands.find((c) => c.query.includes("AS locks"));
      if (!query || !totals) return yield* Effect.die("missing projection");
      const check = Effect.fnUntraced(function* (
        messages: string[],
        replies: string[],
        pending: number,
      ) {
        const cte = `WITH ${activityPrefix}_locks(shard_id) AS (VALUES ('s')),
 ${activityPrefix}_runners(last_heartbeat,healthy) AS (VALUES (1,0),(100,1)),
 ${activityPrefix}_messages(rowid,id,kind,processed,request_id,reply_id,last_reply_id,deliver_at,shard_id,entity_type,entity_id,tag,payload,headers) AS (VALUES ${messages.join(",")}),
 ${activityPrefix}_replies(id,kind,request_id,sequence,acked) AS (${replies.length ? "VALUES " + replies.join(",") : "SELECT NULL,NULL,NULL,NULL,NULL WHERE 0"}) `;
        const [counts] = yield* db.unsafe<Record<string, unknown>>(
          cte + totals.query.replaceAll("::int", ""),
        );
        const raw = yield* db.unsafe<Record<string, unknown>>(cte + query.query, query.parameters);
        const rows = raw.map((r) => ({ ...r, linked: r.linked === 1 }));
        const result = yield* (yield* activityFixture({ rows, totals: counts ?? {} })).read;
        expect(result).toMatchObject({ locks: 1, runners: 2, pendingMessages: pending });
      });
      const replies = [exitRow, chunkRow];
      yield* check([requestRow, ackRow, interruptRow], replies, 0);
      yield* check([requestRow], [], 1);
      yield* check([requestRow.replace(",100,", ",99,")], replies, 0);
      yield* check([requestRow, ackRow], [exitRow, chunkRow.replace(",0,1)", ",0,0)")], 1);
      yield* check([requestRow, ackRow.replace(",1,1,", ",1,0,")], replies, 1);
      yield* check([ackRow, interruptRow], replies, 2);
      for (const changed of [
        requestRow.replace(",100,", ",101,"),
        requestRow.replace(",0,1,", ",0,0,"),
        requestRow.replace("'{}'", "'broken'"),
        requestRow.replace(",0,1,", ",9,1,"),
      ])
        yield* check([changed], replies, 1);
      for (const changed of [
        ackRow.replace("'e'", "'x'"),
        ackRow.replace("201", "999"),
        interruptRow.replace("'s'", "'x'"),
      ])
        yield* check([requestRow, changed], replies, 1);
      yield* check([requestRow, ackRow, ackRow.replace("2,102,1,1", "4,104,1,0")], replies, 2);
      yield* check([requestRow, interruptRow, interruptRow.replace("3,103", "4,104")], replies, 2);
      yield* check([requestRow], [exitRow, exitRow.replace("202", "203")], 1);
    }).pipe(Effect.provide(ActivitySqlite.layer({ filename: ":memory:" }))),
);

const roleValue = (role: string) => ({
  connectionUrl: Redacted.make(
    serverEndpoint
      .replace("://", "://" + role + ":fixture-only@")
      .replace("/workflow_control", "/" + database + "?sslmode=verify-full"),
  ),
  passwordVerifier: Redacted.make(
    "SCRAM-SHA-256$4096:" + Buffer.from(role).toString("base64") + "$c3RvcmVk:c2VydmVy",
  ),
});
const preparedRoles = () => ({
  api: roleValue(expectedIdentity.apiRole),
  runner: roleValue(expectedIdentity.runnerRole),
  migration: roleValue(expectedIdentity.migrationRole),
});
const expectRecoveredRoles = (actual: ReturnType<typeof preparedRoles>) => {
  // Rebuild independently so mutations to the supplied grant cannot affect expectations.
  const expected = preparedRoles();
  for (const role of ["api", "runner", "migration"] as const) {
    for (const field of ["connectionUrl", "passwordVerifier"] as const) {
      const matches = Redacted.value(actual[role][field]) === Redacted.value(expected[role][field]);
      expect(matches, role + "." + field).toBe(true);
    }
  }
};
const recoveryFixture = () => {
  const stored = Schema.decodeUnknownSync(RepositoryOwnedWorkflowProviderPlanSchema)(plan);
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const digest = hash(JSON.stringify(stored));
  const serialized = JSON.stringify(resourceBindings);
  const binding = Schema.decodeUnknownSync(OwnedWorkflowPostgresCredentialGrantBindingSchema)({
    ...expectedIdentity,
    ...attempt,
    authorityId,
    providerResourceId,
    resource: "workflow-execution",
    issuerId: "fixture",
    credentialSetId: "set-a",
    issuedAt: 10000,
    expiresAt: 20000,
  });
  const pin = { binding, planDigest: digest, resourceBindingsDigest: hash(serialized) };
  const preparation = {
    ...pin,
    preparedAt: 10000,
    schemaVersion: 1,
    preparationId: ownedWorkflowPostgresCredentialPreparationId(pin),
  };
  const snapshot = {
    attempt,
    state: "starting",
    plan: stored,
    resourceBindings: serialized,
    recordedAt: 9000,
    digest,
    revision: 1,
    preparation,
    oidBinding: null,
  };
  const credentials = preparedRoles();
  const grant = { binding, credentials };
  const state = { now: 12000, reads: 0, calls: 0 };
  const source = {
    issuerId: "fixture",
    credentialsFor: () =>
      Effect.sync(() => {
        state.calls++;
        return grant;
      }),
  };
  const deps = {
    now: () => state.now,
    source,
    inspect: () =>
      Effect.sync(() => {
        state.reads++;
        return structuredClone(snapshot);
      }),
  };
  const recover = () => recoverUnboundOwnedDatabaseCredentials(config, plan, deps);
  return { state, source, deps, snapshot, preparation, grant, credentials, recover };
};
it.effect("recovers the exact prepared set after reconstruction", () =>
  Effect.gen(function* () {
    const f = recoveryFixture();
    expect([
      f.preparation.preparationId,
      f.snapshot.digest,
      f.preparation.resourceBindingsDigest,
    ]).toEqual([
      "d01378b71e551a14b6e171579aef1971d566c2ceeca358ef4a8f10d298e283ca",
      "36c037589bf7c3b542bb08cfb5e2712dc0f3bcfe285c1e59a48ea68fd3c8508d",
      "da31b9f258be517a275129eddc2690a553076a8f14da33dd3d74e6eb1c4359ca",
    ]);
    const result = yield* f.recover();
    expect(result.requiresOidBinding).toBe(true);
    expectRecoveredRoles(result.credentials);
    expect(f.state).toMatchObject({ reads: 2, calls: 1 });
  }),
);
it.effect("rejects absent, stale and ambiguous journal evidence before grant lookup", () =>
  Effect.gen(function* () {
    const f = recoveryFixture();
    const invalid: (Record<string, unknown> | undefined)[] = [
      undefined,
      {},
      { state: "ready", attempt: { ...attempt, generation: 2 } },
      { state: "unconfirmed" },
      { resourceBindings: "bad" },
      { resourceBindings: "[]" },
      { resourceBindings: JSON.stringify([...resourceBindings, ...resourceBindings]) },
      { resourceBindings: " " + JSON.stringify(resourceBindings) },
      { revision: 2 },
      { digest: "a".repeat(64) },
      { plan: { ...plan, runnerImageDigest: "sha256:" + "b".repeat(64) } },
      { oidBinding: "42" },
      { preparation: null },
      { recordedAt: 13000 },
    ];
    for (const patch of invalid) {
      const raw =
        patch === undefined || Object.keys(patch).length === 0
          ? patch
          : Object.assign({}, f.snapshot, patch);
      const error = yield* Effect.flip(
        recoverUnboundOwnedDatabaseCredentials(config, plan, {
          ...f.deps,
          inspect: () => Effect.succeed(raw),
        }),
      );
      expect(error.reason).toMatch(/reservation|resources|plan|preparation/);
    }
    expect(f.state.calls).toBe(0);
  }),
);
it.effect("rejects forged preparation pins even with recomputed IDs", () =>
  Effect.gen(function* () {
    const f = recoveryFixture();
    for (const patch of [
      { issuerId: "other" },
      { ownerMarker: "other" },
      { databaseOid: "42" },
      { apiRole: "other" },
      { commandStore: "other" },
      { database: "other" },
      { serverIdentity: "sha256:" + "0".repeat(64) },
      { issuedAt: 11001 },
      { expiresAt: 12000 },
      { expiresAt: 86410001 },
    ]) {
      const p = { ...f.preparation, binding: { ...f.preparation.binding, ...patch } };
      p.preparationId = ownedWorkflowPostgresCredentialPreparationId(p);
      const error = yield* Effect.flip(
        recoverUnboundOwnedDatabaseCredentials(config, plan, {
          ...f.deps,
          inspect: () => Effect.succeed({ ...f.snapshot, preparation: p }),
        }),
      );
      expect(error.reason).toMatch(/preparation/);
    }
    expect(f.state.calls).toBe(0);
  }),
);
it.effect("holds rotations across the issuer wait and checks expiry at final readback", () =>
  Effect.gen(function* () {
    for (const change of ["issuer", "plan", "attempt", "preparation", "expiry", "final"]) {
      const f = recoveryFixture();
      const lookup = f.source.credentialsFor;
      f.source.credentialsFor = () =>
        lookup().pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (change === "issuer") f.source.issuerId = "rotated";
              if (change === "plan") f.snapshot.revision++;
              if (change === "attempt") f.snapshot.state = "ready";
              if (change === "preparation") f.preparation.preparedAt++;
              if (change === "expiry") f.state.now = 20000;
            }),
          ),
        );
      const inspect = f.deps.inspect;
      if (change === "final")
        f.deps.inspect = () =>
          inspect().pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (f.state.reads === 2) f.state.now = 20000;
              }),
            ),
          );
      expect(yield* Effect.isFailure(f.recover())).toBe(true);
      expect(f.state.calls).toBe(1);
    }
  }),
);
it.effect("rejects substituted sets and unsafe role URLs without exposing them", () =>
  Effect.gen(function* () {
    const f = recoveryFixture();
    const { api, runner } = f.credentials;
    const raw = Redacted.value(api.connectionUrl);
    for (const grant of [
      { ...f.grant, binding: { ...f.grant.binding, credentialSetId: "other" } },
      { ...f.grant, binding: { ...f.grant.binding, databaseOid: "42" } },
      { ...f.grant, credentials: { ...f.credentials, api: runner, runner: api } },
      ...[
        "invalid",
        raw.replace(database + "?", "other?"),
        raw.replace("workflow.", "elsewhere."),
        raw.replace("verify-full", "disable"),
        raw + "&host=other",
      ].map((url) => ({
        ...f.grant,
        credentials: { ...f.credentials, api: { ...api, connectionUrl: Redacted.make(url) } },
      })),
    ]) {
      const error = yield* Effect.flip(
        recoverUnboundOwnedDatabaseCredentials(config, plan, {
          ...f.deps,
          source: { issuerId: "fixture", credentialsFor: () => Effect.succeed(grant) },
        }),
      );
      expect(error.reason).toMatch(/^grant-/);
      expect(JSON.stringify(error)).not.toContain("fixture-only");
    }
  }),
);
it.effect("preserves interruption and sanitizes failed reads without replacement", () =>
  Effect.gen(function* () {
    const f = recoveryFixture();
    const failed = () => Effect.fail(new Error("fixture-only"));
    const source = { ...f.source, credentialsFor: failed };
    expect(
      yield* Effect.flip(
        recoverUnboundOwnedDatabaseCredentials(config, plan, { ...f.deps, source }),
      ),
    ).toMatchObject({ reason: "grant-unavailable" });
    expect(
      yield* Effect.flip(
        recoverUnboundOwnedDatabaseCredentials(config, plan, { ...f.deps, inspect: failed }),
      ),
    ).toMatchObject({ reason: "reservation-unavailable" });
    const exit = yield* Effect.exit(
      recoverUnboundOwnedDatabaseCredentials(config, plan, {
        ...f.deps,
        source: { ...source, credentialsFor: () => Effect.interrupt },
      }),
    );
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    const reconstructed = yield* recoverUnboundOwnedDatabaseCredentials(
      config,
      structuredClone(plan),
      f.deps,
    );
    expect(reconstructed.requiresOidBinding).toBe(true);
    expectRecoveredRoles(reconstructed.credentials);
    expect(f.state.calls).toBe(1);
  }),
);

it.effect("accepts the skew boundary, rejects a late readback and never retries the lookup", () =>
  Effect.gen(function* () {
    const f = recoveryFixture();
    f.state.now = 9000;
    const recovered = yield* f.recover();
    expect(recovered.requiresOidBinding).toBe(true);
    expectRecoveredRoles(recovered.credentials);
    f.state.now = 8999;
    expect(yield* Effect.flip(f.recover())).toMatchObject({ reason: "preparation-stale" });
    expect(f.state.calls).toBe(1);
    f.state.now = 19999;
    const inspect = f.deps.inspect;
    const error = yield* Effect.flip(
      recoverUnboundOwnedDatabaseCredentials(config, plan, {
        ...f.deps,
        inspect: () => (f.state.reads === 3 ? inspect() : Effect.fail(new Error("fixture-only"))),
      }),
    );
    expect(error.reason).toBe("reservation-unavailable");
    expect(JSON.stringify(error)).not.toContain("fixture-only");
    expect(f.state.calls).toBe(2);
  }),
);

type Recording = Parameters<typeof prepareAbsentProvisioningCredentials>[2];
type Write = Parameters<Recording["recordIfCurrent"]>[0];
const recordingFixture = () => {
  const f = recoveryFixture();
  const journal = {
    ...structuredClone(f.snapshot),
    preparation: null as Write["candidate"] | null,
    oidBinding: null as string | null,
  };
  const writes: Write[] = [];
  const used = new Set<string>();
  const deps: Recording = {
    ...f.deps,
    inspect: () => Effect.sync(() => structuredClone(journal)),
    recordIfCurrent: (input) =>
      Effect.suspend(() => {
        writes.push(input);
        const { expected, candidate } = input;
        if (
          !isDeepStrictEqual(expected, journal) ||
          f.state.now >= candidate.binding.expiresAt ||
          f.source.issuerId !== candidate.binding.issuerId
        )
          return Effect.fail(new Error("stale"));
        if (!journal.preparation) {
          if (used.has(candidate.binding.credentialSetId) || used.has(candidate.preparationId))
            return Effect.fail(new Error("conflict"));
          used.add(candidate.binding.credentialSetId);
          used.add(candidate.preparationId);
          journal.preparation = structuredClone(candidate);
        }
        return Effect.succeed(structuredClone(journal.preparation));
      }),
  };
  const prepare = (patch: Partial<Recording> = {}) =>
    prepareAbsentProvisioningCredentials(config, structuredClone(plan), { ...deps, ...patch });
  return { ...f, journal, writes, used, prepare, recording: deps };
};
it.effect("records one exact non-secret preparation and reuses its original timestamp", () =>
  Effect.gen(function* () {
    const f = recordingFixture();
    const first = yield* f.prepare();
    expectRecoveredRoles(first.credentials);
    expect(first.requiresOidBinding).toBe(true);
    expect(f.journal.preparation).toEqual({ ...f.preparation, preparedAt: 12000 });
    expect(f.journal.preparation?.preparationId).toBe(
      "d01378b71e551a14b6e171579aef1971d566c2ceeca358ef4a8f10d298e283ca",
    );
    const saved = structuredClone(f.journal);
    f.state.now++;
    expectRecoveredRoles((yield* f.prepare()).credentials);
    expect(f.journal).toEqual(saved);
    expect(f.writes).toHaveLength(2);
    expect(/passwordVerifier|connectionUrl|fixture-only|SCRAM/.test(JSON.stringify(f.writes))).toBe(
      false,
    );
    expectRecoveredRoles(
      (yield* recoverUnboundOwnedDatabaseCredentials(config, plan, f.recording)).credentials,
    );
    f.grant.binding = { ...f.grant.binding, credentialSetId: "other" };
    expect(yield* Effect.flip(f.prepare())).toMatchObject({ reason: "preparation-conflict" });
    expect(f.journal).toEqual(saved);
    expect(f.writes).toHaveLength(2);
  }),
);
const invalidatePreparation = (f: ReturnType<typeof recordingFixture>, fault: string) => {
  if (fault === "oid") f.journal.oidBinding = "42";
  if (fault === "attempt") f.journal.state = "ready";
  if (fault === "expired") f.state.now = 20000;
  if (fault === "role") f.grant.credentials.api = f.credentials.runner;
  if (fault === "issuer") f.source.issuerId = "different";
  if (fault === "plan") f.journal.digest = "a".repeat(64);
  if (fault === "bound") f.grant.binding = { ...f.grant.binding, databaseOid: "42" };
  if (fault === "store") f.grant.binding = { ...f.grant.binding, runStore: "other" };
};
it.effect("refuses ineligible first preparations before recording", () =>
  Effect.gen(function* () {
    for (const fault of ["oid", "attempt", "expired", "role", "issuer", "plan", "bound", "store"]) {
      const f = recordingFixture();
      invalidatePreparation(f, fault);
      expect(yield* Effect.isFailure(f.prepare()), fault).toBe(true);
      expect(f.writes).toHaveLength(0);
    }
  }),
);
it.effect("checks reservation after lookup and at conditional write", () =>
  Effect.gen(function* () {
    for (const phase of ["lookup", "record"])
      for (const change of ["issuer", "plan", "attempt", "oid", "expiry", "set"]) {
        const f = recordingFixture();
        const mutate = Effect.sync(() => {
          if (change === "issuer") f.source.issuerId = "other";
          if (change === "plan") f.journal.digest = "changed";
          if (change === "attempt") f.journal.state = "ready";
          if (change === "oid") f.journal.oidBinding = "42";
          if (change === "expiry") f.state.now = 20000;
          if (change === "set") f.used.add("set-a");
        });
        const patch =
          phase === "record"
            ? {
                recordIfCurrent: (input: Write) =>
                  mutate.pipe(Effect.andThen(f.recording.recordIfCurrent(input))),
              }
            : { source: f.source };
        const lookup = f.source.credentialsFor;
        if (phase === "lookup")
          f.source.credentialsFor = () => lookup().pipe(Effect.tap(() => mutate));
        expect(yield* Effect.isFailure(f.prepare(patch)), phase + change).toBe(true);
        expect(f.journal.preparation).toBeNull();
        expect(f.writes.length).toBeLessThanOrEqual(1);
      }
  }),
);
it.effect("requires independent confirmation and never replays uncertain writes", () =>
  Effect.gen(function* () {
    for (const fault of [
      "ack",
      "missing",
      "failed",
      "expired",
      "lost",
      "interrupt",
      "changed",
      "issuer",
    ]) {
      const f = recordingFixture();
      const recordIfCurrent: Recording["recordIfCurrent"] = (input) => {
        if (fault === "missing") return Effect.succeed(input.candidate);
        return f.recording.recordIfCurrent(input).pipe(
          Effect.flatMap((): Effect.Effect<unknown, Error> => {
            if (fault === "lost") return Effect.fail(new Error("fixture-only"));
            if (fault === "interrupt") return Effect.interrupt;
            if (fault === "expired") f.state.now = 20000;
            if (fault === "issuer") f.source.issuerId = "changed";
            if (fault === "changed") f.journal.oidBinding = "42";
            if (fault === "ack") return Effect.succeed({ ...input.candidate, preparedAt: 1 });
            return Effect.succeed(input.candidate);
          }),
        );
      };
      const inspect = (id: string) =>
        fault === "failed" && f.writes.length
          ? Effect.fail(new Error("fixture-only"))
          : f.recording.inspect(id);
      const exit = yield* Effect.exit(f.prepare({ recordIfCurrent, inspect }));
      if (exit._tag !== "Failure") return yield* Effect.die("accepted " + fault);
      expect(Cause.hasInterruptsOnly(exit.cause)).toBe(fault === "interrupt");
      expect(Cause.pretty(exit.cause).includes("fixture-only")).toBe(false);
      expect(f.state.calls).toBe(1);
      if (fault !== "missing") {
        expect(f.writes).toHaveLength(1);
        expect(f.journal.preparation?.preparedAt).toBe(12000);
      }
    }
  }),
);

it.effect("rejects matching but substituted acknowledgement and readback", () =>
  Effect.gen(function* () {
    const f = recordingFixture();
    const result = yield* Effect.flip(
      f.prepare({
        recordIfCurrent: (input) => {
          const replacement = { ...input.candidate, preparedAt: 11000 };
          f.journal.preparation = replacement;
          return Effect.succeed(replacement);
        },
      }),
    );
    expect(result.reason).toBe("preparation-ack-mismatch");
  }),
);

type OidDeps = Parameters<typeof bindCredentialSetToDatabaseOid>[2];
type OidWrite = Parameters<OidDeps["bindIfCurrent"]>[0];
const oidFixture = () => {
  const f = recoveryFixture();
  const { database, migrationRole, serverIdentity, ownerMarker } = expectedIdentity;
  const ownership = {
    database,
    migrationRole,
    serverIdentity,
    ownerMarker,
    authorityId,
    databaseOid: "42",
    revision: "catalog-a",
    validUntil: 21000,
  };
  const journal = {
    ...structuredClone(f.snapshot),
    oidBinding: null as OidWrite["candidate"] | null,
  };
  const writes: OidWrite[] = [];
  const used = new Set<string>();
  let boundCalls = 0;
  const deps: OidDeps = {
    ...f.deps,
    inspect: () => Effect.sync(() => structuredClone(journal)),
    observeOwnedDatabase: () => Effect.sync(() => structuredClone(ownership)),
    bindIfCurrent: (input) =>
      Effect.suspend(() => {
        writes.push(input);
        const { expected, candidate } = input;
        if (
          !isDeepStrictEqual(expected, journal) ||
          !isDeepStrictEqual(input.ownership, ownership) ||
          f.state.now >= Math.min(ownership.validUntil, candidate.expiresAt) ||
          f.source.issuerId !== candidate.issuerId
        )
          return Effect.fail(new Error("stale"));
        if (!journal.oidBinding) {
          if (used.has(candidate.credentialSetId)) return Effect.fail(new Error("duplicate"));
          used.add(candidate.credentialSetId);
          journal.oidBinding = structuredClone(candidate);
        }
        return Effect.succeed(structuredClone(journal.oidBinding));
      }),
    boundGrant: (request) =>
      Effect.sync(() => {
        boundCalls++;
        expect(request).toMatchObject({
          databaseOid: "42",
          credentialSetId: "set-a",
          stage: "runtime",
        });
        return { binding: { ...f.grant.binding, databaseOid: "42" }, credentials: preparedRoles() };
      }),
  };
  const bind = (patch: Partial<OidDeps> = {}) =>
    bindCredentialSetToDatabaseOid(config, structuredClone(plan), { ...deps, ...patch });
  return {
    ...f,
    ownership,
    journal,
    writes,
    used,
    oid: deps,
    bind,
    get boundCalls() {
      return boundCalls;
    },
  };
};
it.effect("confirms the exact OID receipt and keeps boundAt on reconstructed retry", () =>
  Effect.gen(function* () {
    const f = oidFixture();
    const expected = {
      schemaVersion: 1,
      ...expectedIdentity,
      ...attempt,
      resource: "workflow-execution",
      authorityId,
      providerResourceId,
      issuerId: "fixture",
      credentialSetId: "set-a",
      databaseOid: "42",
      issuedAt: 10000,
      expiresAt: 20000,
      boundAt: 12000,
      planDigest: "36c037589bf7c3b542bb08cfb5e2712dc0f3bcfe285c1e59a48ea68fd3c8508d",
      resourceBindingsDigest: "da31b9f258be517a275129eddc2690a553076a8f14da33dd3d74e6eb1c4359ca",
    };
    for (const now of [12000, 13000]) {
      f.state.now = now;
      const result = yield* f.bind();
      expect(result.receipt).toEqual(expected);
      expectRecoveredRoles(result.credentials);
    }
    expect(f.writes).toHaveLength(2);
    expect(f.boundCalls).toBe(2);
    expect(/passwordVerifier|connectionUrl|fixture-only|SCRAM/.test(JSON.stringify(f.writes))).toBe(
      false,
    );
    expect(
      yield* Effect.isFailure(recoverUnboundOwnedDatabaseCredentials(config, plan, f.oid)),
    ).toBe(true);
    f.ownership.databaseOid = "43";
    expect(yield* Effect.isFailure(f.bind())).toBe(true);
    expect(f.journal.oidBinding).toEqual(expected);
    expect(f.writes).toHaveLength(2);
  }),
);
it.effect("denies malformed or unrelated database and preparation evidence", () =>
  Effect.gen(function* () {
    const f = oidFixture();
    for (const patch of [
      { ownerMarker: "wrong" },
      { database: "other" },
      { migrationRole: "other" },
      { serverIdentity: "other" },
      { validUntil: 12000 },
      { revision: "" },
      { databaseOid: "0" },
      { databaseOid: "042" },
      { databaseOid: "4294967296" },
    ])
      expect(
        yield* Effect.isFailure(
          f.bind({ observeOwnedDatabase: () => Effect.succeed({ ...f.ownership, ...patch }) }),
        ),
      ).toBe(true);
    for (const patch of [
      { preparation: null },
      { state: "ready" },
      { plan: null },
      { resourceBindings: "[]" },
      { oidBinding: {} },
      { preparation: { ...f.preparation, preparedAt: 20001 } },
    ])
      expect(
        yield* Effect.isFailure(
          f.bind({ inspect: () => Effect.succeed({ ...f.journal, ...patch }) }),
        ),
      ).toBe(true);
    expect(f.writes).toHaveLength(0);
    expect(f.boundCalls).toBe(0);
  }),
);
it.effect("holds lost or substituted OID writes without grant use or replay", () =>
  Effect.gen(function* () {
    for (const fault of [
      "lost",
      "interrupt",
      "wrong",
      "absent",
      "changed",
      "expired",
      "conflict",
      "race",
      "failed",
    ]) {
      const f = oidFixture();
      if (fault === "conflict") f.used.add("set-a");
      const writer: OidDeps["bindIfCurrent"] = (input) => {
        if (fault === "race") f.ownership.revision = "rotated";
        if (fault === "absent") return Effect.succeed(input.candidate);
        return f.oid.bindIfCurrent(input).pipe(
          Effect.flatMap((saved): Effect.Effect<unknown, Error> => {
            if (fault === "lost") return Effect.fail(new Error("fixture-only"));
            if (fault === "interrupt") return Effect.interrupt;
            if (fault === "wrong") return Effect.succeed({ ...input.candidate, databaseOid: "43" });
            if (fault === "changed") f.ownership.databaseOid = "43";
            if (fault === "expired") f.state.now = 20000;
            return Effect.succeed(saved);
          }),
        );
      };
      const inspect = (id: string) =>
        fault === "failed" && f.writes.length
          ? Effect.fail(new Error("fixture-only"))
          : f.oid.inspect(id);
      const result = yield* Effect.exit(f.bind({ bindIfCurrent: writer, inspect }));
      if (result._tag !== "Failure") return yield* Effect.die("accepted " + fault);
      expect(Cause.hasInterruptsOnly(result.cause)).toBe(fault === "interrupt");
      expect(Cause.pretty(result.cause).includes("fixture-only")).toBe(false);
      expect(f.boundCalls).toBe(0);
      expect(f.writes.length).toBeLessThanOrEqual(1);
      if (fault === "lost") expect(f.journal.oidBinding?.boundAt).toBe(12000);
    }
  }),
);
it.effect("rejects bound grant substitutions and expiry after awaiting the source", () =>
  Effect.gen(function* () {
    for (const fault of ["set", "oid", "swap", "verifier", "issuer", "expiry", "final", "owner"]) {
      const f = oidFixture();
      const boundGrant = () =>
        Effect.sync(() => {
          const binding = { ...f.grant.binding, databaseOid: fault === "oid" ? "43" : "42" };
          const credentials = preparedRoles();
          if (fault === "set") binding.credentialSetId = "other";
          if (fault === "swap") credentials.api = credentials.runner;
          if (fault === "verifier")
            credentials.runner.passwordVerifier = credentials.api.passwordVerifier;
          if (fault === "issuer") f.source.issuerId = "changed";
          if (fault === "expiry") f.state.now = 20000;
          if (fault === "owner") f.ownership.ownerMarker = "different";
          return { binding, credentials };
        });
      let reads = 0;
      const inspect = (id: string) =>
        f.oid.inspect(id).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (++reads === 4 && fault === "final") f.state.now = 20000;
            }),
          ),
        );
      expect(yield* Effect.isFailure(f.bind({ boundGrant, inspect })), fault).toBe(true);
      expect(f.writes).toHaveLength(1);
    }
  }),
);

it.effect("revalidates prepared evidence after bootstrap and refuses a substituted receipt", () =>
  Effect.gen(function* () {
    for (const change of ["oid", "issuer", "expiry", "plan", "resource", "owner", "set"]) {
      const f = oidFixture();
      const credentialsFor = () =>
        Effect.sync(() => {
          if (change === "oid") f.ownership.databaseOid = "43";
          if (change === "issuer") f.source.issuerId = "rotated";
          if (change === "expiry") f.state.now = 20000;
          if (change === "plan") f.journal.digest = "other";
          if (change === "resource") f.journal.resourceBindings = "[]";
          if (change === "owner") f.ownership.ownerMarker = "other";
          if (change === "set") f.grant.binding = { ...f.grant.binding, credentialSetId: "other" };
          return f.grant;
        });
      f.source.credentialsFor = credentialsFor;
      expect(yield* Effect.isFailure(f.bind()), change).toBe(true);
      expect(f.writes).toHaveLength(0);
      expect(f.boundCalls).toBe(0);
    }
    const f = oidFixture();
    const result = yield* f.bind();
    f.journal.oidBinding = { ...result.receipt, planDigest: "0".repeat(64) };
    expect(yield* Effect.isFailure(f.bind())).toBe(true);
    expect(f.writes).toHaveLength(1);
  }),
);

it.effect("retains the original expectation when writer and readback agree on a replacement", () =>
  Effect.gen(function* () {
    const f = oidFixture();
    const error = yield* Effect.flip(
      f.bind({
        bindIfCurrent: (input) => {
          const replacement = { ...input.candidate, boundAt: 11000 };
          f.journal.oidBinding = replacement;
          return Effect.succeed(replacement);
        },
      }),
    );
    expect(error.reason).toBe("oid-ack-mismatch");
    expect(f.boundCalls).toBe(0);
  }),
);

it.effect("holds expiry at writer admission and interruption after confirmation", () =>
  Effect.gen(function* () {
    const stale = oidFixture();
    expect(
      yield* Effect.isFailure(
        stale.bind({
          bindIfCurrent: (input) => {
            stale.state.now = 20000;
            return stale.oid.bindIfCurrent(input);
          },
        }),
      ),
    ).toBe(true);
    expect(stale.journal.oidBinding).toBeNull();
    const f = oidFixture();
    const exit = yield* Effect.exit(f.bind({ boundGrant: () => Effect.interrupt }));
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.journal.oidBinding?.boundAt).toBe(12000);
    expect(f.writes).toHaveLength(1);
  }),
);

const catalogPin = {
  authorityId,
  serverIdentity: expectedIdentity.serverIdentity,
  controlRole: "allocator",
  database,
  databaseOid: "42",
  apiOid: "101",
  runnerOid: "102",
  migrationOid: "103",
  revision: "catalog-a",
  validUntil: 21000,
};
const catalogRows = () =>
  [
    { rolname: expectedIdentity.apiRole, role_oid: "101" },
    { rolname: expectedIdentity.runnerRole, role_oid: "102" },
    { rolname: expectedIdentity.migrationRole, role_oid: "103" },
  ].map((role) => ({
    ...role,
    control_database: "workflow_control",
    control_role: "allocator",
    database,
    database_oid: "42",
    owner_oid: "103",
    database_marker: expectedIdentity.ownerMarker,
    role_marker: expectedIdentity.ownerMarker,
    allow_connections: true,
    rolsuper: false,
    rolcreatedb: false,
    rolcreaterole: false,
    rolreplication: false,
    rolcanlogin: true,
    rolinherit: false,
    rolbypassrls: false,
    member_of_owner: false,
  }));
type Observation = Parameters<typeof ownedDatabaseObserver>[2];
const observedFixture = (
  result: (call: number, statement: string) => Effect.Effect<unknown, Error>,
  authority: Observation["inspectAuthority"] = Effect.sync(() => ({ ...catalogPin })),
) => {
  const f = oidFixture();
  const stats = { reads: 0, released: 0 };
  const observeOwnedDatabase = ownedDatabaseObserver(config, plan, {
    expected: catalogPin,
    inspectAuthority: authority,
    now: () => f.state.now,
    read: ({ endpoint, statement, parameters }) =>
      Effect.gen(function* () {
        expect(endpoint).toBe(serverEndpoint);
        expect(parameters).toEqual([
          database,
          expectedIdentity.apiRole,
          expectedIdentity.runnerRole,
          expectedIdentity.migrationRole,
        ]);
        expect(statement).toMatch(/^SELECT current_database\(\)/);
        expect(statement).toContain("pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_roles r");
        expect(statement).toContain("d.datname = $1 AND r.rolname IN ($2, $3, $4)");
        expect(statement).not.toContain(database);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            stats.released++;
          }),
        );
        return yield* result(++stats.reads, statement);
      }),
  });
  return {
    ...f,
    stats,
    observeOwnedDatabase,
    run: () => f.bind({ observeOwnedDatabase }),
    calls: () => f.boundCalls,
  };
};
it.effect("uses scoped catalog evidence for initial OID binding and exact retry", () =>
  Effect.gen(function* () {
    const f = observedFixture(() => Effect.succeed(catalogRows().reverse()));
    expect(yield* f.observeOwnedDatabase()).toEqual(f.ownership);
    const first = yield* f.run();
    f.state.now++;
    const second = yield* f.run();
    expect(first.receipt.databaseOid).toBe("42");
    expect(second.receipt).toEqual(first.receipt);
    expect(f.stats).toEqual({ reads: 9, released: 9 });
    expect(f.writes).toHaveLength(2);
    expect(f.calls()).toBe(2);
  }),
);
const refuseRows = (rows: unknown) =>
  Effect.gen(function* () {
    const f = observedFixture(() => Effect.succeed(rows));
    expect(yield* Effect.isFailure(f.run())).toBe(true);
    expect(f.writes).toHaveLength(0);
    expect(f.calls()).toBe(0);
    expect(f.stats).toEqual({ reads: 1, released: 1 });
  });
// Exercise the observer's actual predicate against a tiny synthetic catalog.
// Only the PostgreSQL relation name and the boolean representation are adapted.
it.effect("refuses direct and transitive runtime membership in the database owner", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const read = (member: number, via: number) => (_call: number, statement: string) =>
      Effect.gen(function* () {
        const predicate = statement.match(/EXISTS \(.*?\) AS member_of_owner/s)?.[0];
        if (!predicate) return yield* Effect.die("missing membership predicate");
        const rows = yield* sql.unsafe<{ oid: number; member_of_owner: number }>(
          `WITH edges(member, roleid) AS (VALUES (?, ?), (999, 103)),
                roles(oid) AS (VALUES (101), (102), (103))
           SELECT r.oid, ${predicate.replaceAll("pg_catalog.pg_auth_members", "edges")}
           FROM roles r CROSS JOIN (SELECT 103 AS datdba) d`,
          [member, via],
        );
        const members = rows.filter((r) => r.member_of_owner === 1).map((r) => r.oid);
        expect(members).toEqual(via === 888 ? [] : [member]);
        return catalogRows().map((role) => ({
          ...role,
          member_of_owner: members.includes(Number(role.role_oid)),
        }));
      });
    // An unrelated membership and the migration role itself must still pass.
    const clean = observedFixture(read(101, 888));
    expect(yield* clean.observeOwnedDatabase()).toEqual(clean.ownership);
    for (const member of [101, 102]) {
      for (const via of [103, 999]) {
        const f = observedFixture(read(member, via));
        expect(yield* Effect.isFailure(f.run())).toBe(true);
        expect(f.writes).toHaveLength(0);
        expect(f.calls()).toBe(0);
        expect(f.stats).toEqual({ reads: 1, released: 1 });
      }
    }
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
it.effect("refuses partial, malformed or ambiguous catalog ownership before binding", () =>
  Effect.gen(function* () {
    const rows = catalogRows();
    for (const bad of [null, [], rows.slice(1), [...rows, rows[0]], [rows[0], rows[0], rows[2]]])
      yield* refuseRows(bad);
    for (const patch of [
      { control_database: "other" },
      { control_role: "foreign" },
      { database: "other" },
      { database_oid: "43" },
      { database_oid: "0" },
      { database_oid: "4294967296" },
      { owner_oid: "101" },
      { database_marker: "foreign" },
      { role_marker: "other" },
      { allow_connections: false },
      { rolname: "wrong" },
      { role_oid: "104" },
      { rolsuper: true },
      { rolcreatedb: true },
      { rolcreaterole: true },
      { rolreplication: true },
      { rolinherit: true },
      { rolbypassrls: true },
      { member_of_owner: true },
      { member_of_owner: null },
      { member_of_owner: undefined },
      { rolcanlogin: false },
      { rolsuper: null },
      { role_marker: undefined },
    ])
      yield* refuseRows(rows.map((row, i) => (i === 1 ? { ...row, ...patch } : row)));
    for (const patch of [
      { authorityId: "wrong" },
      { serverIdentity: "other" },
      { controlRole: "other" },
      { validUntil: 12000 },
      { revision: " " },
      { migrationOid: "101" },
      { databaseOid: "44" },
    ]) {
      const f = observedFixture(
        () => Effect.succeed(rows),
        Effect.succeed({ ...catalogPin, ...patch }),
      );
      expect(yield* Effect.isFailure(f.run())).toBe(true);
      expect(f.stats.reads).toBe(0);
      expect(f.writes).toHaveLength(0);
    }
  }),
);
it.effect("rejects ownership changes across grant, write and confirmation waits", () =>
  Effect.gen(function* () {
    for (const changedAt of [2, 3, 4]) {
      for (const [role, patch] of [
        [catalogPin.apiOid, { member_of_owner: true }],
        [catalogPin.runnerOid, { member_of_owner: true }],
        [catalogPin.migrationOid, { role_oid: "104" }],
        [catalogPin.migrationOid, { database_oid: "43" }],
        [catalogPin.migrationOid, { owner_oid: "101" }],
        [catalogPin.migrationOid, { role_marker: "changed" }],
      ] as const) {
        const f = observedFixture((call) =>
          Effect.succeed(
            catalogRows().map((row) =>
              call === changedAt && row.role_oid === role ? { ...row, ...patch } : row,
            ),
          ),
        );
        expect(yield* Effect.isFailure(f.run())).toBe(true);
        expect(f.stats).toEqual({ reads: changedAt, released: changedAt });
        expect(f.writes).toHaveLength(changedAt > 2 ? 1 : 0);
        expect(f.calls()).toBe(changedAt === 4 ? 1 : 0);
        expect(f.journal.oidBinding !== null).toBe(changedAt > 2);
      }
    }
    let checks = 0;
    const changed = observedFixture(
      () => Effect.succeed(catalogRows()),
      Effect.sync(() => ({ ...catalogPin, revision: ++checks === 1 ? "catalog-a" : "catalog-b" })),
    );
    expect(yield* Effect.isFailure(changed.run())).toBe(true);
    expect(changed.writes).toHaveLength(0);
    const expired = observedFixture(() =>
      Effect.sync(() => {
        expired.state.now = 21000;
        return catalogRows();
      }),
    );
    expect(yield* Effect.isFailure(expired.observeOwnedDatabase())).toBe(true);
    expect(expired.stats.released).toBe(1);
  }),
);
it.effect("bounds catalog waits and releases the reader on uncertainty and interruption", () =>
  Effect.gen(function* () {
    const f = observedFixture(() => Effect.never);
    const fiber = yield* Effect.forkChild(f.run());
    yield* TestClock.adjust(Duration.seconds(5));
    expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
    expect(f.stats.released).toBe(1);
    expect(f.writes).toHaveLength(0);
    for (const at of [1, 2, 3, 4]) {
      const interrupted = observedFixture((call) =>
        call === at ? Effect.interrupt : Effect.succeed(catalogRows()),
      );
      const exit = yield* Effect.exit(interrupted.run());
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(interrupted.stats).toEqual({ reads: at, released: at });
      expect(interrupted.writes).toHaveLength(at > 2 ? 1 : 0);
      expect(interrupted.calls()).toBe(at === 4 ? 1 : 0);
      expect(interrupted.journal.oidBinding !== null).toBe(at > 2);
    }
    const failed = observedFixture(() => Effect.fail(new Error("synthetic-private")));
    const error = yield* Effect.flip(failed.observeOwnedDatabase());
    expect(JSON.stringify(error)).not.toContain("synthetic-private");
    expect(failed.stats.released).toBe(1);
  }),
);

it.effect("does not trust matching witness echoes over plan identity or validity", () =>
  Effect.gen(function* () {
    for (const patch of [
      { authorityId: "other" },
      { serverIdentity: "other" },
      { database: "other" },
      { apiOid: "102" },
      { runnerOid: "0" },
      { controlRole: expectedIdentity.apiRole },
      { validUntil: 12000 },
      { validUntil: NaN },
      { revision: " " },
    ]) {
      const expected = { ...catalogPin, ...patch };
      const observe = ownedDatabaseObserver(config, plan, {
        expected,
        inspectAuthority: Effect.succeed(expected),
        read: () => Effect.die("unexpected catalog access"),
        now: () => 12000,
      });
      expect(yield* Effect.isFailure(observe())).toBe(true);
    }
    const observe = ownedDatabaseObserver({ ...config, controlDatabase: "other" }, plan, {
      expected: catalogPin,
      inspectAuthority: Effect.succeed(catalogPin),
      read: () => Effect.die("unexpected catalog access"),
      now: () => 12000,
    });
    expect(yield* Effect.isFailure(observe())).toBe(true);
  }),
);
