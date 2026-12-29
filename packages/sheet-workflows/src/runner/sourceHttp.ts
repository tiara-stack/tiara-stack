import { Config, Effect, Layer, Schema } from "effect";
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
const denied = () =>
  new RunnerSourceSupervisorError({ reason: "owned-runner-source-identity-required" });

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
  const estimate = runtime?.estimatePreparedSnapshotBytes;
  const prepare = runtime?.prepareSnapshot;
  const restart = runtime?.restart;
  const readyForRevision = runtime?.verifyReadiness;
  const reclaim = runtime?.isRevisionSafelyReclaimable;
  const source = Layer.unwrap(
    Effect.gen(function* () {
      const runtimeRole = yield* config.sheetWorkflowsRole;
      const policy = yield* config.statePlanePolicy;
      const sessionId = yield* config.workflowsPreviewSessionId;
      // The shared config defaults to 1. This route requires a deliberate binding.
      const generation = yield* Config.schema(
        Schema.Int.check(Schema.isGreaterThan(0)),
        "WORKFLOWS_PREVIEW_GENERATION",
      );
      if (
        ![
          runtimeRole === "runner",
          policy === "owned-admission",
          sessionId.length > 0,
          typeof authorize === "function",
          typeof authorizeActivation === "function",
          [stagedRoot, activeRoot, workspaceRoot].every(
            (root) => typeof root === "string" && root.trim().length > 0,
          ),
        ].every(Boolean) ||
        typeof estimate !== "function" ||
        typeof prepare !== "function" ||
        typeof restart !== "function" ||
        typeof readyForRevision !== "function" ||
        (reclaim !== undefined && typeof reclaim !== "function")
      )
        return yield* Effect.fail(denied());
      const boundRuntime: RunnerSourceRuntimeApi = {
        estimatePreparedSnapshotBytes: estimate.bind(runtime),
        prepareSnapshot: prepare.bind(runtime),
        restart: restart.bind(runtime),
        verifyReadiness: readyForRevision.bind(runtime),
        isRevisionSafelyReclaimable: reclaim?.bind(runtime),
      };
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
