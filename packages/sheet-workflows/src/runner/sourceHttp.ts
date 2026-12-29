import { Config, ConfigProvider, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/unstable/http";
import { config } from "../config/config";
import {
  RunnerSourceRuntime,
  RunnerSourceSnapshotAuthorizer,
  RunnerSourceSupervisorError,
  RunnerSourceSupervisorLive,
  runnerSourceSnapshotRoutesLayer,
  type RunnerSourceRuntimeApi,
  type RunnerSourceSnapshotAuthorizerApi,
  type RunnerSourceSnapshotActivationAuthorityApi,
} from "./stagedSourceSupervisor";

export const runnerHealthRoutes = <R>(ready: Effect.Effect<boolean, never, R>) =>
  HttpRouter.add("GET", "/live", HttpServerResponse.empty({ status: 200 })).pipe(
    Layer.merge(
      HttpRouter.add(
        "GET",
        "/ready",
        ready.pipe(Effect.map((ok) => HttpServerResponse.empty({ status: ok ? 200 : 503 }))),
      ),
    ),
    Layer.provideMerge(HttpRouter.layer),
  );

type Options = {
  readonly authorizer: RunnerSourceSnapshotAuthorizerApi;
  readonly runtime: RunnerSourceRuntimeApi;
  readonly authorizeActivation: RunnerSourceSnapshotActivationAuthorityApi["authorizeActivation"];
  readonly stagedRoot: string;
  readonly activeRoot: string;
  readonly workspaceRoot: string;
  readonly maxStagedStorageBytes?: number;
};
const invalidConfig = (field: string) =>
  Effect.fail(
    new RunnerSourceSupervisorError({ reason: "owned-runner-source-config-invalid:" + field }),
  );
// Schema errors can include the supplied value. Keep the error category
// and the configuration key without retaining the rejected input.
const readSetting = <A>(key: string, setting: Config.Config<A>) =>
  setting.pipe(
    Effect.mapError(
      () =>
        new Config.ConfigError(
          new ConfigProvider.SourceError({ message: "Invalid or missing " + key }),
        ),
    ),
  );
const validRoot = (root: string) => typeof root === "string" && root.trim().length > 0;
const denied = () =>
  new RunnerSourceSupervisorError({ reason: "owned-runner-source-identity-required" });

const configuredIdentity = Effect.gen(function* () {
  const runtimeRole = yield* readSetting("SHEET_WORKFLOWS_ROLE", config.sheetWorkflowsRole);
  const policy = yield* readSetting("WORKFLOWS_STATE_PLANE_POLICY", config.statePlanePolicy);
  const sessionId = yield* readSetting(
    "WORKFLOWS_PREVIEW_SESSION_ID",
    config.workflowsPreviewSessionId,
  );
  // The shared config defaults to 1. This route requires a deliberate binding.
  const generationKey = "WORKFLOWS_PREVIEW_GENERATION";
  const generation = yield* readSetting(
    generationKey,
    Config.schema(Schema.Int.check(Schema.isGreaterThan(0)), generationKey),
  );
  if (runtimeRole !== "runner") return yield* invalidConfig("role");
  if (policy !== "owned-admission") return yield* invalidConfig("policy");
  if (!sessionId) return yield* invalidConfig("sessionId");
  return { sessionId, generation };
});

// Capture methods once at construction, then validate at layer acquisition.
const captureRuntime = (runtime: RunnerSourceRuntimeApi) => {
  const estimate = runtime?.estimatePreparedSnapshotBytes;
  const prepare = runtime?.prepareSnapshot;
  const restart = runtime?.restart;
  const readyForRevision = runtime?.verifyReadiness;
  const reclaim = runtime?.isRevisionSafelyReclaimable;
  return Effect.gen(function* () {
    if (!runtime) return yield* invalidConfig("runtime");
    if (typeof estimate !== "function")
      return yield* invalidConfig("runtime.estimatePreparedSnapshotBytes");
    if (typeof prepare !== "function") return yield* invalidConfig("runtime.prepareSnapshot");
    if (typeof restart !== "function") return yield* invalidConfig("runtime.restart");
    if (typeof readyForRevision !== "function")
      return yield* invalidConfig("runtime.verifyReadiness");
    if (reclaim !== undefined && typeof reclaim !== "function")
      return yield* invalidConfig("runtime.isRevisionSafelyReclaimable");
    return {
      estimatePreparedSnapshotBytes: estimate.bind(runtime),
      prepareSnapshot: prepare.bind(runtime),
      restart: restart.bind(runtime),
      verifyReadiness: readyForRevision.bind(runtime),
      isRevisionSafelyReclaimable: reclaim?.bind(runtime),
    } satisfies RunnerSourceRuntimeApi;
  });
};

// Only a trusted host may supply the verifier, durable transition check and
// runtime. Neither a request nor an options object supplies the session.
export const ownedRunnerHealthRoutesWithSource = <R>(
  ready: Effect.Effect<boolean, never, R>,
  options: Options,
) => {
  const { stagedRoot, activeRoot, workspaceRoot, maxStagedStorageBytes, authorizeActivation } =
    options;
  const { authorizer, runtime } = options;
  const authorize = authorizer?.authorize;
  const capturedRuntime = captureRuntime(runtime);
  const source = Layer.unwrap(
    Effect.gen(function* () {
      const { sessionId, generation } = yield* configuredIdentity;
      if (typeof authorize !== "function") return yield* invalidConfig("authorizer");
      if (typeof authorizeActivation !== "function")
        return yield* invalidConfig("authorizeActivation");
      if (!validRoot(stagedRoot)) return yield* invalidConfig("stagedRoot");
      if (!validRoot(activeRoot)) return yield* invalidConfig("activeRoot");
      if (!validRoot(workspaceRoot)) return yield* invalidConfig("workspaceRoot");
      const boundRuntime = yield* capturedRuntime;
      const identity = { sessionId, generation, role: "ordinary-runner" } as const;
      const bound: RunnerSourceSnapshotAuthorizerApi = {
        authorize: ({ headers }) =>
          authorize
            .call(authorizer, { headers })
            .pipe(
              Effect.flatMap((actual) =>
                actual.sessionId === sessionId &&
                actual.generation === generation &&
                actual.role === identity.role
                  ? Effect.succeed(identity)
                  : Effect.fail(denied()),
              ),
            ),
      };
      const supervisor = RunnerSourceSupervisorLive({
        stagedRoot,
        activeRoot,
        workspaceRoot,
        ...(maxStagedStorageBytes === undefined ? {} : { maxStagedStorageBytes }),
        authorizeActivation: (request) => authorizeActivation(structuredClone(request)),
      }).pipe(Layer.provide(Layer.succeed(RunnerSourceRuntime, boundRuntime)));
      return runnerSourceSnapshotRoutesLayer.pipe(
        Layer.provide(supervisor),
        Layer.provide(Layer.succeed(RunnerSourceSnapshotAuthorizer, bound)),
      );
    }),
  );
  return runnerHealthRoutes(ready).pipe(Layer.merge(source));
};
