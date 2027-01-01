import { Effect, Schema, Struct } from "effect";

const hex = Schema.String.check(Schema.isPattern(/^(?!0{64}$)[a-f0-9]{64}$/));
const digest = Schema.String.check(Schema.isPattern(/^sha256:(?!0{64}$)[a-f0-9]{64}$/));
const uid = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
);
const expectedIdentity = Schema.Struct({
  sessionId: Schema.String.check(
    Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i),
  ),
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.Union([
    uid,
    Schema.String.check(Schema.isPattern(/^(owned-api-)?attempt-[0-9]{1,16}$/)),
  ]),
  apiOAuthClientIdDigest: hex,
  revision: Schema.Union([
    digest,
    Schema.String.check(Schema.isPattern(/^(?!0{40}$)[a-f0-9]{40}$/)),
  ]),
  endpoint: Schema.String.check(
    Schema.isMaxLength(255),
    Schema.isPattern(/^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/),
  ),
  workflowGroupTarget: Schema.String,
  executionDatabaseIdentity: digest,
  databaseOid: Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,9}$/)),
  workflowStateBindingDigest: hex,
  workflowClusterStorePrefix: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,50}$/)),
  apiArtifactDigest: digest,
  deployedManifestDigest: digest,
  schemaArtifactDigest: digest,
  workflowContractCatalogDigest: digest,
  runnerServiceUid: uid,
  runnerWorkloadUid: uid,
  namespaceUid: uid,
  runnerManifestDigest: hex,
  sourceSnapshotDigest: hex,
  statePlanePolicy: Schema.Literal("owned-admission"),
  role: Schema.Literal("api"),
  producerOnly: Schema.Literal(false),
  workflowRunner: Schema.Literal(false),
  reconciliationConsumer: Schema.Literal(false),
  autonomousTriggers: Schema.Tuple([]),
  smokeEnqueue: Schema.Literal(false),
});
type Expected = typeof expectedIdentity.Type;
const names: Record<keyof Expected, string> = {
  sessionId: "x-tiara-preview-session",
  generation: "x-tiara-preview-generation",
  attemptId: "x-tiara-preview-attempt",
  apiOAuthClientIdDigest: "x-tiara-preview-api-client-id-digest",
  revision: "x-tiara-workflows-source-revision",
  endpoint: "x-tiara-preview-api-endpoint",
  workflowGroupTarget: "x-tiara-preview-workflow-group",
  executionDatabaseIdentity: "x-tiara-preview-execution-database",
  databaseOid: "x-tiara-preview-database-oid",
  workflowStateBindingDigest: "x-tiara-preview-state-binding",
  workflowClusterStorePrefix: "x-tiara-preview-workflow-cluster-store-prefix",
  apiArtifactDigest: "x-tiara-preview-api-artifact",
  deployedManifestDigest: "x-tiara-preview-deployed-manifest",
  schemaArtifactDigest: "x-tiara-preview-schema-artifact",
  workflowContractCatalogDigest: "x-tiara-preview-workflow-catalog",
  runnerServiceUid: "x-tiara-preview-runner-service-uid",
  runnerWorkloadUid: "x-tiara-preview-runner-workload-uid",
  runnerManifestDigest: "x-tiara-preview-runner-manifest",
  namespaceUid: "x-tiara-preview-namespace-uid",
  sourceSnapshotDigest: "x-tiara-preview-source-snapshot",
  statePlanePolicy: "x-tiara-workflows-state-plane-policy",
  role: "x-tiara-workflows-role",

  producerOnly: "x-tiara-workflows-producer-only",
  workflowRunner: "x-tiara-workflows-runner",
  reconciliationConsumer: "x-tiara-workflows-reconciliation-consumer",
  autonomousTriggers: "x-tiara-workflows-autonomous-triggers",
  smokeEnqueue: "x-tiara-workflows-smoke-enqueue",
};
const required = new Set(Object.values(names));
const uniqueHeaders = (headers: unknown) => {
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) return false;
  const seen = new Map<string, unknown>();
  for (const key of Object.getOwnPropertyNames(headers)) {
    const name = key.toLowerCase();
    if (!required.has(name)) continue;
    if (seen.has(name)) return false;
    seen.set(name, Object.getOwnPropertyDescriptor(headers, key)?.value);
  }
  return seen;
};
const matches = (headers: unknown, expected: Expected) => {
  const seen = uniqueHeaders(headers);
  if (!seen) return false;
  // Compare canonical wire strings, without numeric coercion, list splitting or defaults.
  for (const field of Struct.keys(names)) {
    const value = field === "autonomousTriggers" ? "" : String(expected[field]);
    if (seen.get(names[field]) !== value) return false;
  }
  return true;
};
class Unproved extends Schema.TaggedErrorClass<Unproved>()("OwnedApiReadinessUnproved", {}) {}
const deny = () => new Unproved({});
// The host independently authenticates the current pins and response origin.
// This checks one received sample only and grants no authority.
export const observeOwnedApiReadiness = (status: unknown, headers: unknown, pins: unknown) =>
  Effect.try({
    try: () => {
      if (status !== 200) throw deny();
      const expected = Schema.decodeUnknownSync(expectedIdentity)(pins, {
        onExcessProperty: "error",
      });
      const ids = [expected.namespaceUid, expected.runnerServiceUid, expected.runnerWorkloadUid];
      if (
        Number(expected.databaseOid) > 4294967295 ||
        new Set(ids).size !== 3 ||
        expected.workflowGroupTarget !==
          "workflow-execution:" + expected.workflowStateBindingDigest ||
        !matches(headers, expected)
      )
        throw deny();
    },
    catch: deny,
  });
