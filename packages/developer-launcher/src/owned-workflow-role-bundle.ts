import { createHash } from "node:crypto";
import { isDeepStrictEqual as same } from "node:util";
import { Effect, Redacted, Schema } from "effect";
import {
  parseJsonWithoutDuplicateKeys,
  ownedWorkflowPostgresDevelopmentInfisicalStore as store,
  SafePathSegment,
} from "./owned-workflow-postgres-infisical";
import { OwnedWorkflowPostgresCredentialGrantBindingSchema as Binding } from "./owned-workflow-postgres-credential-binding";
import {
  bundlePath,
  type readOwnedWorkflowPostgresInfisicalRoleBundlePreparation as preflight,
} from "./owned-workflow-role-bundle-preflight";
import type { prepareAbsentProvisioningCredentials } from "./owned-workflow-postgres-recovery";

type Evidence = Effect.Success<ReturnType<typeof preflight>>;
type Source = Parameters<typeof prepareAbsentProvisioningCredentials>[2]["source"];
type Request = Parameters<Source["credentialsFor"]>[0];
const role = Schema.Struct({
  connectionUrl: Schema.RedactedFromValue(Schema.NonEmptyString),
  passwordVerifier: Schema.RedactedFromValue(Schema.NonEmptyString),
});
const bundle = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  binding: Binding,
  credentials: Schema.Struct({ api: role, runner: role, migration: role }),
});
const response = Schema.Struct({
  secret: Schema.Struct({
    id: SafePathSegment,
    version: Schema.Int.check(Schema.isGreaterThan(0)),
    secretKey: Schema.Literal("ROLE_CREDENTIAL_SET"),
    secretPath: Schema.NonEmptyString,
    workspace: Schema.Literal(store.projectId),
    environment: Schema.Literal(store.environmentSlug),
    type: Schema.Literal("shared"),
    secretValue: Schema.NonEmptyString,
  }),
});
class Invalid extends Schema.TaggedErrorClass<Invalid>()("RoleBundleUnproved", {}) {}
const invalid = () => Effect.fail(new Invalid({}));
const decode = <A>(schema: Schema.Decoder<A>, text: string) =>
  Effect.try({
    try: () =>
      Schema.decodeUnknownSync(schema)(parseJsonWithoutDuplicateKeys(text), {
        onExcessProperty: "error",
      }),
    catch: () => new Invalid({}),
  });
const setId = (proof: Evidence, secret: typeof response.Type.secret) =>
  "infisical-v1:" +
  createHash("sha256")
    .update(
      JSON.stringify([
        proof.issuerId,
        proof.store.projectId,
        proof.store.environmentSlug,
        proof.secretPath,
        secret.id,
        secret.version,
        proof.bundleSourceSetId,
      ]),
    )
    .digest("hex");

const matchesRequest = (proof: Evidence, request: Request, issuer: string) => {
  const pin = proof.pinnedCredentialSetId;
  return [
    proof.issuerId === issuer,
    same(proof.store, store),
    proof.secretName === "ROLE_CREDENTIAL_SET",
    proof.databaseOid === null,
    proof.preparationId === proof.bundleSourceSetId,
    same(request, {
      stage: "provision",
      identity: proof.identity,
      ...(pin === undefined ? {} : { credentialSetId: pin }),
    }),
  ].every(Boolean);
};
const current = (binding: typeof Binding.Type, proof: Evidence, now: number) => {
  const { issuerId, credentialSetId, issuedAt, expiresAt, ...identity } = binding;
  return [
    issuerId === proof.issuerId,
    credentialSetId === proof.bundleSourceSetId,
    same({ schemaVersion: 1, ...identity }, proof.identity),
    Number.isSafeInteger(now),
    now >= proof.planRecordedAt,
    issuedAt <= now + 1000,
    expiresAt > now,
    expiresAt > issuedAt,
    expiresAt - issuedAt <= 86400000,
  ].every(Boolean);
};
// Trusted composition must rerun the reservation preflight on each inspection.
// The pinned issuer must keep each secret version immutable. No authority after return.
export const provisionBundleSource = (
  issuerId: string,
  inspect: Effect.Effect<Evidence, Error>,
  read: Effect.Effect<Redacted.Redacted<string>, Error>,
  now: () => number,
) =>
  ({
    issuerId,
    credentialsFor: (request: Request) =>
      Effect.gen(function* () {
        const before = yield* inspect;
        if (!matchesRequest(before, request, issuerId)) return yield* invalid();
        const path = yield* bundlePath(before.identity, store.secretPathPrefix);
        if (path !== before.secretPath) return yield* invalid();
        const { secret } = yield* decode(response, Redacted.value(yield* read));
        if (secret.secretPath !== path) return yield* invalid();
        const { binding, credentials } = yield* decode(bundle, secret.secretValue);
        const credentialSetId = setId(before, secret);
        if (request.credentialSetId !== undefined && request.credentialSetId !== credentialSetId)
          return yield* invalid();
        const after = yield* inspect;
        if (
          !same(before, after) ||
          !matchesRequest(after, request, issuerId) ||
          !current(binding, after, now())
        )
          return yield* invalid();
        return { binding: { ...binding, credentialSetId }, credentials };
      }).pipe(Effect.mapError(() => new Invalid({}))),
  }) satisfies Source;
