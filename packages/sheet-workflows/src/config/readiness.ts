import { Config, Effect, Option, Schema } from "effect";
import type { SheetWorkflowsRuntimePolicy } from "./runtimePolicy";
const hash = Schema.String.check(Schema.isPattern(/^(?!0{64}$)[a-f0-9]{64}$/));
const uid = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
);
const ownedClaims = Config.all({
  client: Config.schema(hash, "WORKFLOWS_PREVIEW_API_CLIENT_ID_DIGEST"),
  oid: Config.schema(
    Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,9}$/)),
    "WORKFLOWS_PREVIEW_DATABASE_OID",
  ),

  service: Config.schema(uid, "WORKFLOWS_PREVIEW_RUNNER_SERVICE_UID"),
  workload: Config.schema(uid, "WORKFLOWS_PREVIEW_RUNNER_WORKLOAD_UID"),
  namespace: Config.schema(uid, "WORKFLOWS_PREVIEW_NAMESPACE_UID"),
  manifest: Config.schema(hash, "WORKFLOWS_PREVIEW_RUNNER_MANIFEST_DIGEST"),
  snapshot: Config.schema(hash, "WORKFLOWS_PREVIEW_SOURCE_SNAPSHOT_DIGEST"),
});
// Host claims for independent comparison only. Never infer readiness or
// producer authority from a complete set of headers.
export const ownedHeaders = Effect.fnUntraced(function* (
  policy: SheetWorkflowsRuntimePolicy,
  pins: { database: string; group: string },
) {
  const { preview: p, boundAttempt, clusterPrefix } = policy;
  if (!boundAttempt || !clusterPrefix) return {};
  if (
    ![
      policy.role === "api",
      p.statePlanePolicy === "owned-admission",
      policy.boundGeneration !== undefined,
      /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|(owned-api-)?attempt-[0-9]{1,16})$/.test(
        boundAttempt,
      ),
      p.previewApiEndpoint.length > 0,
      p.previewApiEndpoint.length <= 255,
      p.previewCatalogDigest === policy.workflowContractCatalogDigest,
      p.previewSchemaArtifactDigest === policy.schemaArtifactDigest,
      Schema.is(hash)(p.previewApiArtifactDigest.slice(7)),
      Schema.is(hash)(p.previewManifestDigest.slice(7)),
    ].every(Boolean)
  )
    return {};
  const result = yield* Effect.option(ownedClaims);
  if (Option.isNone(result)) return {};
  const c = result.value;
  if (
    Number(c.oid) > 4294967295 ||
    p.previewGroupTarget !== "workflow-execution:" + pins.group ||
    new Set([c.service, c.workload, c.namespace]).size !== 3
  )
    return {};
  return {
    "x-tiara-workflows-state-plane-policy": p.statePlanePolicy,
    "x-tiara-preview-attempt": boundAttempt,
    "x-tiara-preview-api-client-id-digest": c.client,
    "x-tiara-preview-execution-database": pins.database,
    "x-tiara-preview-database-oid": c.oid,
    "x-tiara-preview-state-binding": pins.group,
    "x-tiara-preview-workflow-cluster-store-prefix": clusterPrefix,
    "x-tiara-preview-runner-service-uid": c.service,
    "x-tiara-preview-runner-workload-uid": c.workload,
    "x-tiara-preview-runner-manifest": c.manifest,
    "x-tiara-preview-namespace-uid": c.namespace,
    "x-tiara-preview-source-snapshot": c.snapshot,
  };
});
