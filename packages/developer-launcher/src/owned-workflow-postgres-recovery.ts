import { createHash } from "node:crypto";
import { Effect, Redacted, Schema } from "effect";
import {
  OwnedWorkflowPostgresCredentialGrantBindingSchema as Binding,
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
  preparation: Preparation,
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
const validTime = (snapshot: typeof Snapshot.Type, now: number) => {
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
const matchesPreparation = (snapshot: typeof Snapshot.Type, identity: Identity, issuer: string) => {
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
    if (!matchesPreparation(snapshot, identity, issuer))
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

// inspect must return one coherent journal snapshot. The issuer must bind an
// immutable role set to its ID. Sampling cannot exclude concurrent changes
// after the last read or authorize any database operation.
export const recoverUnboundOwnedDatabaseCredentials = (
  configuration: Configuration,
  submitted: typeof Plan.Type,
  deps: Dependencies,
): Effect.Effect<
  { readonly credentials: (typeof Grant.Type)["credentials"]; readonly requiresOidBinding: true },
  RecoveryError
> =>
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
    const current = (snapshot: typeof Snapshot.Type) =>
      source === deps.source && issuer === source.issuerId && validTime(snapshot, deps.now());
    const before = yield* read();
    if (!current(before)) return yield* Effect.fail(failure("preparation-stale"));
    const supplied = yield* source
      .credentialsFor({
        identity: { ...identity },
        stage: "provision",
        credentialSetId: before.preparation.binding.credentialSetId,
      })
      .pipe(Effect.mapError(() => failure("grant-unavailable")));
    const grant = yield* Schema.decodeUnknownEffect(Grant)(supplied, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure("grant-invalid")));
    if (
      !current(before) ||
      JSON.stringify(grant.binding) !== JSON.stringify(before.preparation.binding)
    )
      return yield* Effect.fail(failure("grant-mismatch"));
    if (!validUrls(identity, config.serverEndpoint, grant.credentials))
      return yield* Effect.fail(failure("grant-target-mismatch"));
    const after = yield* read();
    if (!current(after) || JSON.stringify(before) !== JSON.stringify(after))
      return yield* Effect.fail(failure("preparation-changed"));
    return { credentials: grant.credentials, requiresOidBinding: true as const };
  });
