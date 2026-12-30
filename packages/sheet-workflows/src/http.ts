import { NodeFileSystem, NodeHttpServer } from "@effect/platform-node";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/unstable/http";
import { Config, Effect, Layer, Option, Schema } from "effect";
import { createServer } from "http";
import {
  isCurrentClusterRunnerReady,
  isWorkflowApiReady,
  postgresSqlLayer,
  rolloutGateControlLayer,
  sheetBotCacheClientLayer,
  trustedSheetPersistenceLayer,
} from "./services";
import { config } from "./config";
import { workflowHttpRoutesLayer } from "./handlers/workflowHttp";
import { rolloutGateRoutesLayer } from "./handlers/rolloutGate";
import { readOnlyWorkflowAuthorizationLayer } from "./workflows/readOnly";
import { sheetWorkflowsRuntimePolicy } from "./config/runtimePolicy";

const hash = Schema.String.check(Schema.isPattern(/^(?!0{64}$)[a-f0-9]{64}$/));
const uid = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/),
);
const ownedClaims = Config.all({
  client: Config.schema(hash, "WORKFLOWS_PREVIEW_API_CLIENT_ID_DIGEST"),
  database: Config.schema(
    Schema.String.check(Schema.isPattern(/^sha256:(?!0{64}$)[a-f0-9]{64}$/)),
    "WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY",
  ),
  oid: Config.schema(
    Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,9}$/)),
    "WORKFLOWS_PREVIEW_DATABASE_OID",
  ),
  state: Config.schema(hash, "WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST"),
  service: Config.schema(uid, "WORKFLOWS_PREVIEW_RUNNER_SERVICE_UID"),
  workload: Config.schema(uid, "WORKFLOWS_PREVIEW_RUNNER_WORKLOAD_UID"),
  namespace: Config.schema(uid, "WORKFLOWS_PREVIEW_NAMESPACE_UID"),
  manifest: Config.schema(hash, "WORKFLOWS_PREVIEW_RUNNER_MANIFEST_DIGEST"),
  snapshot: Config.schema(hash, "WORKFLOWS_PREVIEW_SOURCE_SNAPSHOT_DIGEST"),
});
// Host claims for independent comparison only. Never infer readiness or
// producer authority from a complete set of headers.
const ownedHeaders = Effect.fnUntraced(function* (
  policy: Effect.Success<typeof sheetWorkflowsRuntimePolicy>,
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
    p.previewGroupTarget !== "workflow-execution:" + c.state ||
    new Set([c.service, c.workload, c.namespace]).size !== 3
  )
    return {};
  return {
    "x-tiara-workflows-state-plane-policy": p.statePlanePolicy,
    "x-tiara-preview-attempt": boundAttempt,
    "x-tiara-preview-api-client-id-digest": c.client,
    "x-tiara-preview-execution-database": c.database,
    "x-tiara-preview-database-oid": c.oid,
    "x-tiara-preview-state-binding": c.state,
    "x-tiara-preview-workflow-cluster-store-prefix": clusterPrefix,
    "x-tiara-preview-runner-service-uid": c.service,
    "x-tiara-preview-runner-workload-uid": c.workload,
    "x-tiara-preview-runner-manifest": c.manifest,
    "x-tiara-preview-namespace-uid": c.namespace,
    "x-tiara-preview-source-snapshot": c.snapshot,
  };
});
export const apiHealthRoutesLayer = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* sheetWorkflowsRuntimePolicy;
    const { sourceRevision, previewSessionId } = policy;
    const {
      previewApiEndpoint,
      previewGroupTarget,
      previewApiArtifactDigest,
      previewManifestDigest,
    } = policy.preview;
    const claims = yield* ownedHeaders(policy);
    const previewGeneration = policy.boundGeneration ?? (yield* config.workflowsPreviewGeneration);
    return HttpRouter.add("GET", "/live", HttpServerResponse.empty({ status: 200 })).pipe(
      Layer.merge(
        HttpRouter.add(
          "GET",
          "/ready",
          isWorkflowApiReady.pipe(
            Effect.map((ready) =>
              HttpServerResponse.empty({
                status: ready ? 200 : 503,
                headers:
                  sourceRevision.length === 0
                    ? {}
                    : {
                        ...claims,
                        "x-tiara-workflows-source-revision": sourceRevision,
                        "x-tiara-workflows-role": policy.role,
                        "x-tiara-workflows-producer-only": String(policy.producer),
                        "x-tiara-workflows-runner": String(policy.workflowRunner),
                        "x-tiara-workflows-reconciliation-consumer": String(
                          policy.reconciliationConsumer,
                        ),
                        "x-tiara-workflows-autonomous-triggers":
                          policy.autonomousTriggerNames.join(","),
                        "x-tiara-workflows-smoke-enqueue": String(policy.smokeEnqueue),
                        "x-tiara-preview-session": previewSessionId,
                        "x-tiara-preview-generation": String(previewGeneration),
                        "x-tiara-preview-api-endpoint": previewApiEndpoint,
                        "x-tiara-preview-workflow-group": previewGroupTarget,
                        "x-tiara-preview-api-artifact": previewApiArtifactDigest,
                        "x-tiara-preview-deployed-manifest": previewManifestDigest,
                        "x-tiara-preview-schema-artifact": policy.schemaArtifactDigest,
                        "x-tiara-preview-workflow-catalog": policy.workflowContractCatalogDigest,
                      },
              }),
            ),
          ),
        ),
      ),
    );
  }),
);
const apiRoutesLayer = Layer.unwrap(
  Effect.gen(function* () {
    const sheetWebBaseUrl = yield* config.sheetWebBaseUrl;
    return workflowHttpRoutesLayer.pipe(
      Layer.merge(apiHealthRoutesLayer),
      Layer.provideMerge(HttpRouter.layer),
      Layer.provide(
        HttpRouter.cors({
          allowedOrigins: [sheetWebBaseUrl.origin],
        }),
      ),
    );
  }),
);

const workflowHttpAuthorizationLayer = readOnlyWorkflowAuthorizationLayer.pipe(
  Layer.provide(sheetBotCacheClientLayer),
  Layer.provide(trustedSheetPersistenceLayer),
);

const httpServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* config.port;
    const host = yield* config.host;
    return NodeHttpServer.layer(
      createServer,
      Option.match(host, {
        onNone: () => ({ port }),
        onSome: (value) => ({ host: value, port }),
      }),
    );
  }),
);

/** Producer requests use only the catalogued workflow API and readiness routes. */
export const producerApiRoutesLayer = apiRoutesLayer;

export const producerHttpLayer = HttpRouter.serve(producerApiRoutesLayer).pipe(
  Layer.provide(workflowHttpAuthorizationLayer),
  Layer.provide(postgresSqlLayer),
  Layer.provide(NodeFileSystem.layer),
  HttpServer.withLogAddress,
  Layer.provide(httpServerLayer),
);

export const httpLayer = HttpRouter.serve(
  apiRoutesLayer.pipe(Layer.merge(rolloutGateRoutesLayer)),
).pipe(
  Layer.provide(workflowHttpAuthorizationLayer),
  Layer.provide(rolloutGateControlLayer),
  Layer.provide(postgresSqlLayer),
  Layer.provide(NodeFileSystem.layer),
  HttpServer.withLogAddress,
  Layer.provide(httpServerLayer),
);

const runnerHealthRoutesLayer = HttpRouter.add(
  "GET",
  "/live",
  HttpServerResponse.empty({ status: 200 }),
).pipe(
  Layer.merge(
    HttpRouter.add(
      "GET",
      "/ready",
      isCurrentClusterRunnerReady.pipe(
        Effect.map((ready) => HttpServerResponse.empty({ status: ready ? 200 : 503 })),
      ),
    ),
  ),
  Layer.provideMerge(HttpRouter.layer),
);

export const runnerHealthLayer = HttpRouter.serve(runnerHealthRoutesLayer).pipe(
  Layer.provide(postgresSqlLayer),
  HttpServer.withLogAddress,
  Layer.provide(httpServerLayer),
);
