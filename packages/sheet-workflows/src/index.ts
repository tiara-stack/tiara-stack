import { clusterSelectionLayer } from "./cluster/storage";
import { NodeFileSystem, NodeHttpClient, NodeRuntime } from "@effect/platform-node";
import { Effect, Layer, Logger } from "effect";
import { admitSheetDbMigrationHistory } from "sheet-zero-server/state-plane-admission";
import { workflowStoreLayer } from "effect-zero-workflow";
import { dotEnvConfigProviderLayer } from "typhoon-core/config";
import { config } from "./config/config";
import {
  browserClusterHttpLayer,
  clusterHttpLayer,
  clusterWorkflowEngineClientLayer,
  shardingConfigLayer,
} from "./cluster";
import { sheetWorkflowsRuntimePolicy } from "./config/runtimePolicy";
import { httpLayer, producerHttpLayer, runnerHealthLayer } from "./http";
import { MetricsLive } from "./metrics";
import { postgresSqlLayer } from "./services";
import { autoCheckinTaskLayer } from "./tasks";
import { smokeWorkflowTaskLayer } from "./tasks/smokeWorkflow";
import { TracesLive } from "./traces";

export { sheetWorkflowContractCatalogDigest } from "./catalogIdentity";

const configProviderLayer = dotEnvConfigProviderLayer().pipe(Layer.provide(NodeFileSystem.layer));

const clientWorkflowLayers = Layer.mergeAll(
  httpLayer,
  autoCheckinTaskLayer,
  smokeWorkflowTaskLayer,
).pipe(Layer.provide(clusterWorkflowEngineClientLayer), Layer.provide(shardingConfigLayer));

// Producer-only API runtimes serve enqueue and observation routes while leaving
// scheduled producers and smoke work to an explicitly owned runtime.
// The producer API writes only explicit workflow invocations through its HTTP
// routes. It does not acquire the cluster mailbox/runner storage or sharding
// client used by runtime roles that execute workflows.
const producerWorkflowLayers = producerHttpLayer;

const clusterServerLayer = clusterHttpLayer.pipe(Layer.provide(shardingConfigLayer));
const browserClusterServerLayer = browserClusterHttpLayer.pipe(Layer.provide(shardingConfigLayer));

const runnerLayer = runnerHealthLayer.pipe(Layer.provideMerge(clusterServerLayer));
const browserRunnerLayer = runnerHealthLayer.pipe(Layer.provideMerge(browserClusterServerLayer));

const statePlaneAdmissionLayer = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* config.statePlanePolicy;
    const check =
      policy === "deployment-default"
        ? Effect.void
        : admitSheetDbMigrationHistory.pipe(
            Effect.tap(() => Effect.logInfo("Workflow State Plane admitted", { policy })),
          );
    return Layer.effectDiscard(check).pipe(Layer.provideMerge(postgresSqlLayer));
  }),
);

const appLayersByRole = {
  api: clientWorkflowLayers,
  producer: producerWorkflowLayers,
  runner: runnerLayer,
  "browser-runner": browserRunnerLayer,
  combined: clientWorkflowLayers.pipe(Layer.provideMerge(clusterServerLayer)),
};

const appLayer = Layer.unwrap(
  Effect.gen(function* () {
    const policy = yield* sheetWorkflowsRuntimePolicy;
    return appLayersByRole[policy.role].pipe(Layer.provide(clusterSelectionLayer(policy)));
  }),
);

const mainLayer = appLayer.pipe(
  Layer.provide(MetricsLive),
  Layer.provide(TracesLive),
  Layer.provide(Logger.layer([Logger.consoleLogFmt])),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(workflowStoreLayer({ tablePrefix: "sheet_db" })),
  Layer.provide(statePlaneAdmissionLayer),
  Layer.provide(configProviderLayer),
  Layer.provide(NodeFileSystem.layer),
);

NodeRuntime.runMain(Layer.launch(mainLayer));
