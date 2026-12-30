import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Cause, Effect, Option, Schema } from "effect";
import { SqlClient, SqlError } from "effect/unstable/sql";
import { previewCapacityDimensionsByGroup } from "./preview-allocations";
import { digestIdentity } from "./preview-sessions";
import {
  ownedWorkflowPostgresIdentityForPlan,
  type OwnedWorkflowPostgresIdentity,
  type OwnedWorkflowPostgresPlanIdentityConfiguration,
} from "./owned-workflow-postgres";
import {
  RepositoryOwnedWorkflowProviderPlanSchema as Plan,
  repositoryOwnedWorkflowProviderPlanMatchesAttempt,
} from "./owned-workflow-provider-plan";
import { OwnedWorkflowProviderResourceBindingsSchema } from "./owned-workflow-provider-evidence";
import {
  OwnedWorkflowPostgresCredentialPreparationBindingSchema as Preparation,
  ownedWorkflowPostgresCredentialPreparationId,
} from "./owned-workflow-postgres-credential-binding";
import {
  ownedWorkflowPostgresDevelopmentInfisicalStore,
  OwnedWorkflowPostgresInfisicalStoreSchema,
  SafePathSegment,
} from "./owned-workflow-postgres-infisical";

class PreflightError extends Schema.TaggedErrorClass<PreflightError>()("RoleBundlePreflightError", {
  reason: Schema.String,
}) {}
const deny = (reason: string) => Effect.fail(new PreflightError({ reason }));
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const profile = "owned-workflow-ordinary-v1";
const selectedRoles = ["sheet-workflows-api", "sheet-workflows-runner"];
const ownedGroups = ["workflow-execution"];
const dimensions = previewCapacityDimensionsByGroup["workflow-execution"];
const label = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:._/@+-]{0,159}$/));
const demand = Schema.Struct({
  dimension: label,
  amount: Schema.Finite.check(Schema.isGreaterThan(0)),
  provider: label,
  identity: label,
});
const demands = Schema.Array(demand);
const reservation = Schema.Struct({ ...demand.fields, releasedAt: Schema.Null });
const strings = Schema.fromJsonString(Schema.Array(Schema.NonEmptyString));
const baseline = Schema.Struct({
  selected_roles: strings,
  owned_groups: strings,
  resources: strings,
  demands: Schema.fromJsonString(demands),
});
const journal = Schema.Struct({
  attempt: Plan.fields.attempt,
  state: Schema.Literal("starting"),
  validUntil: Schema.Int,
  resourceBindings: Schema.NonEmptyString,
  plan: Plan,
  revision: Schema.Literal(1),
  digest: Schema.NonEmptyString,
  recordedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  preparation: Schema.NullOr(Preparation),
  oidBinding: Schema.Null,
  capacityReservationRowsDigest: Schema.NonEmptyString,
  reservationScopeDigest: Schema.NonEmptyString,
});
const authority = Schema.Struct({
  issuerId: Schema.String.check(Schema.isPattern(/^infisical-universal-auth-v1:[a-f0-9]{64}$/)),
  store: OwnedWorkflowPostgresInfisicalStoreSchema,
});
type Input = {
  readonly attempt: typeof Plan.fields.attempt.Type;
  readonly configuration: OwnedWorkflowPostgresPlanIdentityConfiguration;
  readonly expectedAuthority: typeof authority.Type;
  readonly expectedDemands: typeof demands.Type;
  readonly inspectAuthority: () => Effect.Effect<unknown, Error>;
  readonly inspectJournal: (sessionId: string) => Effect.Effect<unknown, Error>;
  readonly now: () => number;
};
const sorted = (rows: typeof demands.Type) =>
  [...rows].sort((a, b) => a.dimension.localeCompare(b.dimension));
const sameSet = (a: readonly string[], b: readonly string[]) =>
  isDeepStrictEqual([...a].sort(), [...b].sort());
const exactProfile = (row: typeof baseline.Type, expected: typeof demands.Type) =>
  [
    sameSet(row.selected_roles, selectedRoles),
    sameSet(row.owned_groups, ownedGroups),
    sameSet(row.resources, ownedGroups),
    sameSet(
      row.demands.map((d) => d.dimension),
      dimensions,
    ),
    isDeepStrictEqual(sorted(row.demands), sorted(expected)),
  ].every(Boolean);

// Standalone allocation stores have no session table. When colocated, a
// journal observation cannot override the controller's current lease.
const sessionDeadline = (sql: SqlClient.SqlClient, attempt: Input["attempt"]) =>
  Effect.gen(function* () {
    const tables =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='preview_sessions'`;
    if (!tables.length) return undefined;
    const rows =
      yield* sql`SELECT lease_deadline FROM preview_sessions WHERE id=${attempt.sessionId}
 AND generation=${attempt.generation} AND checkout=${attempt.checkout} AND requested_revision=${attempt.sourceRevision}
 AND phase IN ('pending','starting','active') AND ended_at IS NULL AND trigger_count=0`;
    const deadline = rows[0]?.lease_deadline;
    if (rows.length !== 1 || typeof deadline !== "number" || !Number.isSafeInteger(deadline))
      return yield* deny("session");
    return deadline;
  });
const readOwnedWorkflowOrdinaryRunnerReservationScope = (
  attempt: Input["attempt"],
  expected: typeof demands.Type,
  resourceId: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return yield* deny("ambient-transaction");
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const sessionId = attempt.sessionId;
        const leaseDeadline = yield* sessionDeadline(sql, attempt);
        const profiles =
          yield* sql`SELECT selected_roles,owned_groups,resources,demands FROM preview_profile_demand_plans WHERE profile=${profile}`;
        const row = yield* Schema.decodeUnknownEffect(baseline)(profiles[0], {
          onExcessProperty: "error",
        });
        if (profiles.length !== 1 || !exactProfile(row, expected)) return yield* deny("profile");
        const reservations = yield* Schema.decodeUnknownEffect(Schema.Array(reservation))(
          yield* sql`SELECT dimension,amount,provider,provider_identity AS identity,released_at AS releasedAt FROM preview_capacity_reservations WHERE session_id=${sessionId} ORDER BY dimension`,
        );
        const ordered = sorted(row.demands);
        const actual = [...reservations].sort((a, b) => a.dimension.localeCompare(b.dimension));
        if (
          !isDeepStrictEqual(
            actual,
            ordered.map((d) => ({ ...d, releasedAt: null })),
          )
        )
          return yield* deny("capacity");
        const allocations =
          yield* sql`SELECT l.resource,l.provider_resource_id,l.owner_token,l.state,l.failure,d.state AS dispatch,c.owner_digest,c.physical_id FROM preview_allocation_ledger l
 LEFT JOIN preview_allocation_dispatch d USING(session_id,resource,owner_token)
 LEFT JOIN preview_physical_claims c USING(session_id,resource)
 WHERE l.session_id=${sessionId}`;
        if (!exactAllocation(allocations, resourceId)) return yield* deny("allocation");
        const cleanup =
          yield* sql`SELECT 1 FROM preview_cleanup_state WHERE session_id=${sessionId}`;
        if (cleanup.length) return yield* deny("cleanup");
        const capacityReservationRowsDigest = hash(JSON.stringify(actual));
        const reservationScopeDigest = hash(
          JSON.stringify({
            schemaVersion: 1,
            sessionId,
            profile,
            selectedRoles,
            ownedGroups,
            demands: ordered,
            resources: ownedGroups,
            capacityReservationRowsDigest,
          }),
        );
        return {
          capacityReservationRowsDigest,
          reservationScopeDigest,
          leaseDeadline,
          owner: allocations[0]?.owner_digest,
        };
      }),
    );
  });
const exactAllocation = (rows: readonly Record<string, unknown>[], id: string) => {
  const row = rows[0];
  if (rows.length !== 1 || !row || typeof row.owner_token !== "string" || !row.owner_token)
    return false;
  return [
    row.resource === "workflow-execution",
    row.state === "owned",
    row.failure === null,
    row.dispatch === "completed",
    row.provider_resource_id === id,
    row.physical_id === id,
    row.owner_digest === digestIdentity(row.owner_token),
  ].every(Boolean);
};
const preparationIdForBundle = (input: {
  readonly issuerId: string;
  readonly store: typeof authority.Type.store;
  readonly secretPath: string;
  readonly identity: OwnedWorkflowPostgresIdentity;
  readonly planDigest: string;
  readonly resourceBindingsDigest: string;
  readonly capacityReservationRowsDigest: string;
  readonly reservationScopeDigest: string;
}) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        input.issuerId,
        input.store.apiOrigin,
        input.store.projectId,
        input.store.environmentSlug,
        input.store.secretPathPrefix,
        input.secretPath,
        input.identity.authorityId,
        input.identity.serverIdentity,
        input.identity.sessionId,
        input.identity.generation,
        input.identity.attemptId,
        input.identity.sourceRevision,
        input.identity.checkout,
        input.identity.providerResourceId,
        input.identity.database,
        input.identity.apiRole,
        input.identity.runnerRole,
        input.identity.migrationRole,
        input.identity.applicationStore,
        input.identity.commandStore,
        input.identity.runStore,
        input.identity.clusterStore,
        input.identity.groupDigest,
        input.identity.executionDatabaseIdentity,
        input.planDigest,
        input.resourceBindingsDigest,
        input.capacityReservationRowsDigest,
        input.reservationScopeDigest,
      ]),
    )
    .digest("hex");

const validPin = (
  record: typeof journal.Type,
  identity: OwnedWorkflowPostgresIdentity,
  issuer: string,
  now: number,
) => {
  const p = record.preparation;
  if (!p) return true;
  const { issuerId, credentialSetId, issuedAt, expiresAt, databaseOid, ...fields } = p.binding;
  return [
    issuerId === issuer,
    credentialSetId.trim().length > 0,
    databaseOid === undefined,
    isDeepStrictEqual({ schemaVersion: 1, ...fields }, identity),
    p.planDigest === record.digest,
    p.resourceBindingsDigest === hash(record.resourceBindings),
    p.preparationId === ownedWorkflowPostgresCredentialPreparationId(p),
    record.recordedAt <= p.preparedAt,
    p.preparedAt <= now + 1000,
    issuedAt <= now + 1000,
    issuedAt <= p.preparedAt + 1000,
    expiresAt > issuedAt,
    expiresAt > p.preparedAt,
    expiresAt > now,
    expiresAt - issuedAt <= 86400000,
  ].every(Boolean);
};
const strict = { onExcessProperty: "error" } as const;
const readAuthority = (input: Input) =>
  Effect.gen(function* () {
    const trusted = yield* Schema.decodeUnknownEffect(authority)(
      yield* input.inspectAuthority(),
      strict,
    );
    const { machineIdentityId, ...location } = trusted.store;
    if (
      !machineIdentityId ||
      !isDeepStrictEqual(trusted, input.expectedAuthority) ||
      !isDeepStrictEqual(location, ownedWorkflowPostgresDevelopmentInfisicalStore)
    )
      return yield* deny("authority");
    return { trusted, location };
  });
const readExactReservedPlan = (input: Input) =>
  Effect.gen(function* () {
    const record = yield* Schema.decodeUnknownEffect(journal)(
      yield* input.inspectJournal(input.attempt.sessionId),
      strict,
    );
    const bindings = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(OwnedWorkflowProviderResourceBindingsSchema),
    )(record.resourceBindings, strict);
    if (
      !isDeepStrictEqual(record.attempt, input.attempt) ||
      !repositoryOwnedWorkflowProviderPlanMatchesAttempt(record.plan, input.attempt, bindings) ||
      bindings.length !== 1 ||
      record.digest !== hash(JSON.stringify(record.plan))
    )
      return yield* deny("plan");
    return record;
  });
const observe = (input: Input) =>
  Effect.gen(function* () {
    const { trusted, location } = yield* readAuthority(input);
    const record = yield* readExactReservedPlan(input);
    const identity = yield* ownedWorkflowPostgresIdentityForPlan(input.configuration, record.plan);
    const scope = yield* readOwnedWorkflowOrdinaryRunnerReservationScope(
      input.attempt,
      input.expectedDemands,
      identity.providerResourceId,
    );
    if (
      record.capacityReservationRowsDigest !== scope.capacityReservationRowsDigest ||
      record.reservationScopeDigest !== scope.reservationScopeDigest
    )
      return yield* deny("scope");
    const now = input.now();
    if (now >= (scope.leaseDeadline ?? Infinity)) return yield* deny("expired");
    if (
      !Number.isSafeInteger(now) ||
      record.recordedAt > now ||
      record.validUntil <= now ||
      !validPin(record, identity, trusted.issuerId, now)
    )
      return yield* deny("stale");
    return { trusted, record, identity, scope, location };
  });
export const bundlePath = (
  identity: Pick<OwnedWorkflowPostgresIdentity, "authorityId" | "attemptId" | "providerResourceId">,
  prefix: string,
) =>
  Effect.gen(function* () {
    const safe = Schema.is(SafePathSegment);
    const id = identity.providerResourceId;
    if (
      prefix !== ownedWorkflowPostgresDevelopmentInfisicalStore.secretPathPrefix ||
      !safe(identity.authorityId) ||
      !safe(identity.attemptId) ||
      !id.length ||
      id.length > 1024 ||
      Buffer.from(id).toString("utf8") !== id
    )
      return yield* deny("path");
    const segment = safe(id) ? id : "resource-" + hash(id);
    return [prefix, identity.authorityId, segment, identity.attemptId].join("/");
  });
const makeRoleBundlePreparation = ({
  trusted,
  record,
  identity,
  scope,
  location,
}: Effect.Success<ReturnType<typeof observe>>) =>
  Effect.gen(function* () {
    const secretPath = yield* bundlePath(identity, location.secretPathPrefix);
    const { capacityReservationRowsDigest, reservationScopeDigest } = scope;
    const details = {
      issuerId: trusted.issuerId,
      secretPath,
      identity,
      planDigest: record.digest,
      resourceBindingsDigest: hash(record.resourceBindings),
      capacityReservationRowsDigest,
      reservationScopeDigest,
    };
    const preparationId = preparationIdForBundle({ ...details, store: trusted.store });
    return {
      ...details,
      schemaVersion: 2,
      preparationId,
      bundleSourceSetId: preparationId,
      store: location,
      secretName: "ROLE_CREDENTIAL_SET",
      planRevision: 1,
      databaseOid: null,
      planRecordedAt: record.recordedAt,
      maximumCredentialLifetimeMs: 86400000,
      writePolicy: "create-only",
      retryPolicy: "identical-bundle-only",
      ...(record.preparation
        ? { pinnedCredentialSetId: record.preparation.binding.credentialSetId }
        : {}),
    } as const;
  });

// Trusted composition must pin host metadata, demands and attempt independently.
// Journal snapshots must include live session eligibility. SQLite and journal
// reads are not atomic together: no ABA protection or authority after return.
export const readOwnedWorkflowPostgresInfisicalRoleBundlePreparation = (input: Input) =>
  Effect.gen(function* () {
    const pinned = {
      ...input,
      ...structuredClone({
        attempt: input.attempt,
        configuration: input.configuration,
        expectedAuthority: input.expectedAuthority,
        expectedDemands: input.expectedDemands,
      }),
    };
    const before = yield* observe(pinned);
    const after = yield* observe(pinned);
    if (!isDeepStrictEqual(before, after)) return yield* deny("changed");
    return yield* makeRoleBundlePreparation(after);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.failCause(Cause.fromReasons(cause.reasons.map(preflightReason))),
    ),
  );

// SqlClient uses orDie for transaction completion. Preserve observable
// interrupts and unrelated defects, including those in a mixed cause.
const preflightReason = (reason: Cause.Reason<unknown>): Cause.Reason<PreflightError> => {
  if (Cause.isInterruptReason(reason)) return reason;
  if (Cause.isDieReason(reason) && !SqlError.isSqlError(reason.defect)) return reason;
  return Cause.makeFailReason(new PreflightError({ reason: "role-bundle-preflight-unproved" }));
};
