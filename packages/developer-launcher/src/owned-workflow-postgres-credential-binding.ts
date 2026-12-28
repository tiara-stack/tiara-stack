import { createHash } from "node:crypto";
import { Schema } from "effect";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Sha256Identity = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/));
const Identifier = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,62}$/));
const DatabaseOid = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*$/));

/** Non-secret identity returned with one existing credential set. */
export const OwnedWorkflowPostgresCredentialGrantBindingSchema = Schema.Struct({
  issuerId: Schema.NonEmptyString,
  credentialSetId: Schema.NonEmptyString,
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
  app: Identifier,
  apiRole: Identifier,
  runnerRole: Identifier,
  migrationRole: Identifier,
  applicationStore: Identifier,
  commandStore: Identifier,
  runStore: Identifier,
  clusterStore: Identifier,
  groupDigest: Digest,
  executionDatabaseIdentity: Sha256Identity,
  ownerMarker: Schema.NonEmptyString,
  databaseOid: Schema.optionalKey(DatabaseOid),
  issuedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  expiresAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
/** Secret-free pin for the exact role set fetched before database creation. */
export const OwnedWorkflowPostgresCredentialPreparationBindingSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  preparationId: Digest,
  binding: OwnedWorkflowPostgresCredentialGrantBindingSchema,
  planDigest: Digest,
  resourceBindingsDigest: Digest,
  preparedAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
/** Stable across restarts and materializer retries; it contains no credential values. */
export const ownedWorkflowPostgresCredentialPreparationId = (input: {
  readonly binding: typeof OwnedWorkflowPostgresCredentialGrantBindingSchema.Type;
  readonly planDigest: string;
  readonly resourceBindingsDigest: string;
}) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        input.binding.issuerId,
        input.binding.credentialSetId,
        input.binding.authorityId,
        input.binding.serverIdentity,
        input.binding.sessionId,
        input.binding.generation,
        input.binding.attemptId,
        input.binding.sourceRevision,
        input.binding.checkout,
        input.binding.resource,
        input.binding.providerResourceId,
        input.binding.database,
        input.binding.app,
        input.binding.apiRole,
        input.binding.runnerRole,
        input.binding.migrationRole,
        input.binding.applicationStore,
        input.binding.commandStore,
        input.binding.runStore,
        input.binding.clusterStore,
        input.binding.groupDigest,
        input.binding.executionDatabaseIdentity,
        input.binding.ownerMarker,
        input.binding.databaseOid ?? null,
        input.binding.issuedAt,
        input.binding.expiresAt,
        input.planDigest,
        input.resourceBindingsDigest,
      ]),
    )
    .digest("hex");

export const WorkflowDatabaseOid = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,9}$/),
  Schema.makeFilter((value) => Number(value) <= 4294967295 || "invalid database OID"),
);
export const WorkflowCredentialOidBinding = Schema.Struct({
  ...OwnedWorkflowPostgresCredentialGrantBindingSchema.fields,
  schemaVersion: Schema.Literal(1),
  databaseOid: WorkflowDatabaseOid,
  planDigest: Digest,
  resourceBindingsDigest: Digest,
  boundAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
