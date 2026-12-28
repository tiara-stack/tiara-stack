import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import {
  OwnedWorkflowPostgresCredentialGrantBindingSchema as Binding,
  WorkflowDatabaseOid,
  WorkflowCredentialOidBinding as Receipt,
  OwnedWorkflowPostgresCredentialPreparationBindingSchema as Preparation,
  ownedWorkflowPostgresCredentialPreparationId as preparationId,
} from "./owned-workflow-postgres-credential-binding";
import {
  ownedWorkflowPostgresIdentityForPlan,
  type OwnedWorkflowPostgresIdentity as Identity,
  type OwnedWorkflowPostgresPlanIdentityConfiguration as Configuration,
} from "./owned-workflow-postgres";
import { OwnedWorkflowProviderResourceBindingsSchema } from "./owned-workflow-provider-evidence";
import {
  RepositoryOwnedWorkflowProviderPlanSchema as Plan,
  repositoryOwnedWorkflowProviderPlanMatchesAttempt,
} from "./owned-workflow-provider-plan";
import { previewWorkflowApiCredentialMatchesDatabaseTarget } from "./preview-workflow-api-supervisor";

class RecoveryError extends Schema.TaggedErrorClass<RecoveryError>()(
  "WorkflowPostgresRecoveryError",
  { reason: Schema.String },
) {}
const failure = (reason: string) => new RecoveryError({ reason });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const Role = Schema.Struct({
  connectionUrl: Schema.Redacted(Schema.NonEmptyString),
  passwordVerifier: Schema.Redacted(
    Schema.String.check(
      Schema.isPattern(/^SCRAM-SHA-256\$[0-9]+:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/),
    ),
  ),
});
const Grant = Schema.Struct({
  binding: Binding,
  credentials: Schema.Struct({ api: Role, runner: Role, migration: Role }),
});
const Snapshot = Schema.Struct({
  attempt: Plan.fields.attempt,
  state: Schema.Literals(["starting", "ready"]),
  resourceBindings: Schema.NonEmptyString,
  plan: Plan,
  revision: Schema.Literal(1),
  digest: Schema.NonEmptyString,
  recordedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  preparation: Schema.NullOr(Preparation),
  oidBinding: Schema.Null,
});
type Dependencies = {
  readonly now: () => number;
  readonly inspect: (sessionId: string) => Effect.Effect<unknown, Error>;
  readonly source: {
    readonly issuerId: string;
    readonly credentialsFor: (request: {
      readonly identity: Identity;
      readonly stage: "provision";
      readonly credentialSetId: string;
    }) => Effect.Effect<unknown, Error>;
  };
};
type Prepared = typeof Snapshot.Type & { readonly preparation: typeof Preparation.Type };
const validTime = (snapshot: Prepared, now: number) => {
  const {
    preparedAt,
    binding: { issuedAt, expiresAt },
  } = snapshot.preparation;
  return [
    Number.isSafeInteger(now),
    now > 0,
    snapshot.recordedAt <= preparedAt,
    preparedAt <= now + 1000,
    issuedAt <= preparedAt + 1000,
    issuedAt <= now + 1000,
    expiresAt > preparedAt,
    expiresAt > now,
    expiresAt > issuedAt,
    expiresAt - issuedAt <= 86400000,
  ].every(Boolean);
};
const matchesPreparation = (snapshot: Prepared, identity: Identity, issuer: string) => {
  const p = snapshot.preparation;
  const {
    issuerId,
    credentialSetId,
    issuedAt: _issuedAt,
    expiresAt: _expiresAt,
    databaseOid,
    ...fields
  } = p.binding;
  return [
    issuer.trim().length > 0,
    issuerId === issuer,
    credentialSetId.trim().length > 0,
    databaseOid === undefined,
    JSON.stringify({ schemaVersion: 1, ...fields }) === JSON.stringify(identity),
    p.planDigest === snapshot.digest,
    p.resourceBindingsDigest === hash(snapshot.resourceBindings),
    p.preparationId === preparationId(p),
  ].every(Boolean);
};
const readSnapshot = (
  deps: Dependencies,
  plan: typeof Plan.Type,
  identity: Identity,
  issuer: string,
) =>
  Effect.gen(function* () {
    const raw = yield* deps
      .inspect(identity.sessionId)
      .pipe(Effect.mapError(() => failure("reservation-unavailable")));
    const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(raw, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure("reservation-invalid")));
    return yield* validateSnapshot(snapshot, plan, identity, issuer);
  });
const validateSnapshot = (
  snapshot: typeof Snapshot.Type,
  plan: typeof Plan.Type,
  identity: Identity,
  issuer: string,
) =>
  Effect.gen(function* () {
    const resources = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(OwnedWorkflowProviderResourceBindingsSchema),
    )(snapshot.resourceBindings, { onExcessProperty: "error" }).pipe(
      Effect.mapError(() => failure("resources-invalid")),
    );
    if (!repositoryOwnedWorkflowProviderPlanMatchesAttempt(plan, snapshot.attempt, resources))
      return yield* Effect.fail(failure("reservation-mismatch"));
    const json = JSON.stringify(plan);
    if (JSON.stringify(snapshot.plan) !== json || snapshot.digest !== hash(json))
      return yield* Effect.fail(failure("plan-mismatch"));
    if (
      snapshot.preparation &&
      !matchesPreparation({ ...snapshot, preparation: snapshot.preparation }, identity, issuer)
    )
      return yield* Effect.fail(failure("preparation-mismatch"));
    return snapshot;
  });
const validRole = (role: typeof Role.Type, expected: string, target: string) => {
  try {
    const raw = Redacted.value(role.connectionUrl);
    const url = new URL(raw);
    return (
      decodeURIComponent(url.username) === expected &&
      url.password.length > 0 &&
      previewWorkflowApiCredentialMatchesDatabaseTarget(raw, target)
    );
  } catch {
    return false;
  }
};
const validUrls = (
  identity: Identity,
  endpoint: string,
  credentials: (typeof Grant.Type)["credentials"],
) => {
  const target = new URL(endpoint);
  target.pathname = "/" + identity.database;
  return (
    validRole(credentials.api, identity.apiRole, target.href) &&
    validRole(credentials.runner, identity.runnerRole, target.href) &&
    validRole(credentials.migration, identity.migrationRole, target.href)
  );
};

type Reservation = typeof Snapshot.Type;
type RecordPreparation = {
  // Atomic journal contract: after acquiring write ownership, recheck the
  // entire expected starting reservation, no OID, issuer and expiry using the
  // journal clock. Enforce unique preparation and set IDs across attempts.
  // Never overwrite a conflict. Exact retries return the original record.
  readonly recordIfCurrent: (input: {
    readonly expected: Reservation;
    readonly candidate: typeof Preparation.Type;
  }) => Effect.Effect<unknown, Error>;
  readonly source: {
    readonly issuerId: string;
    readonly credentialsFor: (request: {
      readonly stage: "provision";
      readonly identity: Identity;
      readonly credentialSetId?: string;
    }) => Effect.Effect<unknown, Error>;
  };
} & Pick<Dependencies, "inspect" | "now">;
type Output = {
  readonly credentials: (typeof Grant.Type)["credentials"];
  readonly requiresOidBinding: true;
};
const same = (a: unknown, b: unknown) => isDeepStrictEqual(a, b);
const decodeGrant = (value: unknown) =>
  Schema.decodeUnknownEffect(Grant)(value, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() => failure("grant-invalid")),
  );
const context = (configuration: Configuration, submitted: typeof Plan.Type, deps: Dependencies) =>
  Effect.gen(function* () {
    const config = { ...configuration };
    const source = deps.source;
    const issuer = source.issuerId;
    if (typeof issuer !== "string" || !issuer.trim())
      return yield* Effect.fail(failure("issuer-unavailable"));
    const plan = yield* Schema.decodeUnknownEffect(Plan)(submitted, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure("plan-invalid")));
    const identity = yield* ownedWorkflowPostgresIdentityForPlan(config, plan).pipe(
      Effect.mapError((e) => failure(e.reason)),
    );
    const read = () => readSnapshot(deps, plan, identity, issuer);

    const current = () => source === deps.source && issuer === source.issuerId;
    const fresh = (snapshot: Prepared) => current() && validTime(snapshot, deps.now());
    return { config, source, issuer, identity, read, current, fresh, plan };
  });
const requirePrepared = (snapshot: Reservation) => {
  const preparation = snapshot.preparation;
  if (!preparation) return Effect.fail(failure("preparation-missing"));
  return Effect.succeed({ ...snapshot, preparation });
};

// Coherent journal reads and immutable issuer sets are required. Sampling
// cannot exclude ABA or changes after return. No database access is implied.
export const recoverUnboundOwnedDatabaseCredentials = (
  configuration: Configuration,
  submitted: typeof Plan.Type,
  deps: Dependencies,
): Effect.Effect<Output, RecoveryError> =>
  Effect.gen(function* () {
    const { config, source, identity, read, fresh } = yield* context(
      configuration,
      submitted,
      deps,
    );
    const before = yield* requirePrepared(yield* read());
    if (!fresh(before)) return yield* Effect.fail(failure("preparation-stale"));
    const supplied = yield* source
      .credentialsFor({
        identity: { ...identity },
        stage: "provision",
        credentialSetId: before.preparation.binding.credentialSetId,
      })
      .pipe(Effect.mapError(() => failure("grant-unavailable")));
    const grant = yield* decodeGrant(supplied);
    if (!fresh(before) || !same(grant.binding, before.preparation.binding))
      return yield* Effect.fail(failure("grant-mismatch"));
    if (!validUrls(identity, config.serverEndpoint, grant.credentials))
      return yield* Effect.fail(failure("grant-target-mismatch"));
    const after = yield* read();
    if (!same(before, after) || !fresh(before))
      return yield* Effect.fail(failure("preparation-changed"));
    return { credentials: grant.credentials, requiresOidBinding: true as const };
  });
const eligible = (reservation: Reservation, now: number) => {
  if (
    reservation.state !== "starting" ||
    !Number.isSafeInteger(now) ||
    now < reservation.recordedAt
  )
    return false;
  const preparation = reservation.preparation;
  return !preparation || validTime({ ...reservation, preparation }, now);
};
const persistCredentialPreparationBinding = (
  deps: RecordPreparation,
  expected: Reservation,
  candidate: typeof Preparation.Type,
) =>
  Effect.gen(function* () {
    // Keep caller evidence separate from anything the writer may mutate.
    const reply = yield* deps
      .recordIfCurrent(structuredClone({ expected, candidate }))
      .pipe(Effect.mapError(() => failure("preparation-persist-failed")));
    const saved = yield* Schema.decodeUnknownEffect(Preparation)(reply, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure("preparation-ack-invalid")));
    if (!same(saved, candidate)) return yield* Effect.fail(failure("preparation-ack-mismatch"));
  });
const candidateFor = (
  deps: RecordPreparation,
  before: Reservation,
  identity: Identity,
  issuer: string,
  config: Configuration,
) =>
  Effect.gen(function* () {
    const supplied = yield* deps.source
      .credentialsFor({
        identity: { ...identity },
        stage: "provision",
        ...(before.preparation
          ? { credentialSetId: before.preparation.binding.credentialSetId }
          : {}),
      })
      .pipe(Effect.mapError(() => failure("grant-unavailable")));
    const grant = yield* decodeGrant(supplied);
    if (!validUrls(identity, config.serverEndpoint, grant.credentials))
      return yield* Effect.fail(failure("grant-target-mismatch"));
    const pin = {
      binding: grant.binding,
      planDigest: before.digest,
      resourceBindingsDigest: hash(before.resourceBindings),
    };
    const candidate = {
      schemaVersion: 1 as const,
      ...pin,
      preparationId: preparationId(pin),
      preparedAt: before.preparation?.preparedAt ?? deps.now(),
    };
    const prepared = { ...before, preparation: candidate };
    if (!matchesPreparation(prepared, identity, issuer) || !validTime(prepared, deps.now()))
      return yield* Effect.fail(failure("grant-mismatch"));
    if (before.preparation && !same(before.preparation, candidate))
      return yield* Effect.fail(failure("preparation-conflict"));
    return { prepared, grant };
  });
export const prepareAbsentProvisioningCredentials = (
  configuration: Configuration,
  submitted: typeof Plan.Type,
  deps: RecordPreparation,
): Effect.Effect<Output, RecoveryError> =>
  Effect.gen(function* () {
    const { config, identity, issuer, read, current, fresh } = yield* context(
      configuration,
      submitted,
      deps,
    );
    const before = yield* read();
    if (!current() || !eligible(before, deps.now()))
      return yield* Effect.fail(failure("reservation-stale"));
    const { prepared, grant } = yield* candidateFor(deps, before, identity, issuer, config);
    const observed = yield* read();
    if (!same(before, observed) || !fresh(prepared))
      return yield* Effect.fail(failure("reservation-changed"));
    yield* persistCredentialPreparationBinding(deps, before, prepared.preparation);
    const after = yield* read();
    if (!same(prepared, after) || !fresh(prepared))
      return yield* Effect.fail(failure("preparation-unconfirmed"));
    return { credentials: grant.credentials, requiresOidBinding: true as const };
  });

// The trusted catalog reader must independently verify ownership and return
// one current observation. The journal must atomically compare the complete
// expected snapshot and ownership revision after acquiring write ownership,
// recheck issuer and expiry on its clock, and enforce attempt and set uniqueness.
// An exact retry retains boundAt. These reads cannot exclude ABA or changes
// after return. Neither the receipt nor the role comparison authorizes use.
const Ownership = Schema.Struct({
  databaseOid: WorkflowDatabaseOid,
  authorityId: Schema.NonEmptyString,
  serverIdentity: Schema.NonEmptyString,
  database: Schema.NonEmptyString,
  ownerMarker: Schema.NonEmptyString,
  migrationRole: Schema.NonEmptyString,
  revision: Schema.NonEmptyString,
  validUntil: Schema.Int,
});
const OidSnapshot = Schema.Struct({
  ...Snapshot.fields,
  preparation: Preparation,
  state: Schema.Literal("starting"),
  oidBinding: Schema.NullOr(Receipt),
});
type OidDependencies = Dependencies & {
  readonly observeOwnedDatabase: () => Effect.Effect<unknown, Error>;
  readonly bindIfCurrent: (request: {
    readonly expected: typeof OidSnapshot.Type;
    readonly ownership: typeof Ownership.Type;
    readonly candidate: typeof Receipt.Type;
  }) => Effect.Effect<unknown, Error>;
  readonly boundGrant: (request: {
    readonly stage: "runtime";
    readonly identity: Identity;
    readonly databaseOid: string;
    readonly credentialSetId: string;
  }) => Effect.Effect<unknown, Error>;
};
const strict = { onExcessProperty: "error" } as const;
const inspectBinding = (
  deps: OidDependencies,
  plan: typeof Plan.Type,
  identity: Identity,
  issuer: string,
) =>
  Effect.gen(function* () {
    const snapshot = yield* Schema.decodeUnknownEffect(OidSnapshot)(
      yield* deps
        .inspect(identity.sessionId)
        .pipe(Effect.mapError(() => failure("reservation-unavailable"))),
      strict,
    ).pipe(Effect.mapError(() => failure("oid-snapshot-invalid")));
    // Reuse the exact reservation and preparation checks without admitting
    // bound rows through the unbound recovery or preparation entry points.
    const unbound = { ...snapshot, oidBinding: null };
    yield* validateSnapshot(unbound, plan, identity, issuer);
    const ownership = yield* Schema.decodeUnknownEffect(Ownership)(
      yield* deps
        .observeOwnedDatabase()
        .pipe(Effect.mapError(() => failure("ownership-unavailable"))),
      strict,
    ).pipe(Effect.mapError(() => failure("ownership-invalid")));
    const { databaseOid: _oid, validUntil, revision, ...fields } = ownership;
    const { authorityId, serverIdentity, database, ownerMarker, migrationRole } = identity;
    if (
      !same(fields, { authorityId, serverIdentity, database, ownerMarker, migrationRole }) ||
      !revision.trim()
    )
      return yield* Effect.fail(failure("ownership-mismatch"));
    const now = deps.now();
    if (!validTime(unbound, now) || now >= validUntil || issuer !== deps.source.issuerId)
      return yield* Effect.fail(failure("binding-stale"));
    return yield* bindingEvidence(snapshot, ownership, now);
  });
const bindingEvidence = (
  snapshot: typeof OidSnapshot.Type,
  ownership: typeof Ownership.Type,
  now: number,
) =>
  Effect.gen(function* () {
    const { databaseOid } = ownership;
    const p = snapshot.preparation;
    const boundAt = snapshot.oidBinding?.boundAt ?? now;
    const candidate = {
      schemaVersion: 1 as const,
      ...p.binding,
      databaseOid,
      planDigest: p.planDigest,
      resourceBindingsDigest: p.resourceBindingsDigest,
      boundAt,
    };
    if (
      boundAt < Math.max(p.preparedAt, p.binding.issuedAt) ||
      boundAt > now + 1000 ||
      boundAt >= p.binding.expiresAt
    )
      return yield* Effect.fail(failure("binding-time"));
    if (snapshot.oidBinding && !same(snapshot.oidBinding, candidate))
      return yield* Effect.fail(failure("binding-conflict"));
    return { snapshot, ownership, candidate };
  });
type OidEvidence = Effect.Success<ReturnType<typeof inspectBinding>>;
const matchesEvidence = (a: OidEvidence, b: OidEvidence) =>
  same(a.snapshot, b.snapshot) && same(a.ownership, b.ownership);
const persistCredentialOidBinding = (deps: OidDependencies, before: OidEvidence) =>
  Effect.gen(function* () {
    const { candidate, ownership, snapshot } = before;
    const raw = yield* deps
      .bindIfCurrent(structuredClone({ candidate, ownership, expected: snapshot }))
      .pipe(Effect.mapError(() => failure("oid-write-uncertain")));
    const ack = yield* Schema.decodeUnknownEffect(Receipt)(raw, strict).pipe(
      Effect.mapError(() => failure("oid-ack-invalid")),
    );
    if (!same(ack, candidate)) return yield* Effect.fail(failure("oid-ack-mismatch"));
    return { ...before, snapshot: { ...snapshot, oidBinding: candidate } };
  });
const sameRoleValues = (a: Output["credentials"], b: Output["credentials"]) =>
  (["api", "runner", "migration"] as const).every(
    (role) =>
      Redacted.value(a[role].connectionUrl) === Redacted.value(b[role].connectionUrl) &&
      Redacted.value(a[role].passwordVerifier) === Redacted.value(b[role].passwordVerifier),
  );

const bootstrapGrant = (
  source: Dependencies["source"],
  identity: Identity,
  config: Configuration,
  preparation: typeof Preparation.Type,
) =>
  Effect.gen(function* () {
    const binding = preparation.binding;
    const request = {
      stage: "provision" as const,
      identity: { ...identity },
      credentialSetId: binding.credentialSetId,
    };
    const bootstrap = yield* source.credentialsFor(request).pipe(
      Effect.mapError(() => failure("grant-unavailable")),
      Effect.flatMap(decodeGrant),
    );
    if (
      !same(bootstrap.binding, binding) ||
      !validUrls(identity, config.serverEndpoint, bootstrap.credentials)
    )
      return yield* Effect.fail(failure("bootstrap-mismatch"));
    return bootstrap;
  });

const verifyBoundGrant = (
  deps: OidDependencies,
  identity: Identity,
  receipt: typeof Receipt.Type,
  bootstrap: typeof Grant.Type,
) =>
  Effect.gen(function* () {
    const binding = bootstrap.binding;
    const { databaseOid, credentialSetId } = receipt;
    const grant = yield* deps
      .boundGrant({ identity: { ...identity }, stage: "runtime", databaseOid, credentialSetId })
      .pipe(
        Effect.mapError(() => failure("bound-grant-unavailable")),
        Effect.flatMap(decodeGrant),
      );
    if (
      !same(grant.binding, { ...binding, databaseOid }) ||
      !sameRoleValues(bootstrap.credentials, grant.credentials)
    )
      return yield* Effect.fail(failure("bound-grant-mismatch"));
    return grant.credentials;
  });

export const bindCredentialSetToDatabaseOid = (
  configuration: Configuration,
  submitted: typeof Plan.Type,
  deps: OidDependencies,
): Effect.Effect<
  { readonly receipt: typeof Receipt.Type; readonly credentials: Output["credentials"] },
  RecoveryError
> =>
  Effect.gen(function* () {
    const { identity, issuer, current, config, source, plan } = yield* context(
      configuration,
      submitted,
      deps,
    );
    const read = () => inspectBinding(deps, plan, identity, issuer);
    const first = yield* read();
    if (!current()) return yield* Effect.fail(failure("issuer-changed"));
    const bootstrap = yield* bootstrapGrant(source, identity, config, first.snapshot.preparation);
    const before = yield* read();
    if (!current() || !matchesEvidence(first, before))
      return yield* Effect.fail(failure("binding-changed"));
    const expected = yield* persistCredentialOidBinding(deps, before);
    if (!matchesEvidence(expected, yield* read()) || !current())
      return yield* Effect.fail(failure("oid-unconfirmed"));
    const credentials = yield* verifyBoundGrant(deps, identity, expected.candidate, bootstrap);
    if (!matchesEvidence(expected, yield* read()) || !current())
      return yield* Effect.fail(failure("bound-grant-stale"));
    return { receipt: expected.candidate, credentials };
  });
