import { ownedHeaders } from "../config/readiness";
import { config } from "../config/config";
import { Config, ConfigProvider, Context, Effect, Layer, Schema, Option } from "effect";
import {
  clusterWorkflowStorageExistingSchemaLayer,
  clusterWorkflowStorageLayer,
} from "effect-zero-workflow";
import {
  sheetWorkflowsRuntimePolicy,
  type SheetWorkflowsRuntimePolicy,
} from "../config/runtimePolicy";

const hash = Schema.String.check(Schema.isPattern(/^(?!0{64}$)[a-f0-9]{64}$/));
const pins = Config.all({
  group: Config.schema(hash, "WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST"),
  database: Config.schema(
    Schema.String.check(Schema.isPattern(/^sha256:(?!0{64}$)[a-f0-9]{64}$/)),
    "WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY",
  ),
});
const unavailable = () =>
  new Config.ConfigError(
    new ConfigProvider.SourceError({ message: "Unproved owned cluster storage" }),
  );
// The launcher must authenticate the complete binding and database. The
// group digest alone cannot reconstruct the owner-derived store prefix.
const owned = (role: string, state: string) =>
  state === "owned-admission" && (role === "api" || role === "runner");
const ordinary = (role: SheetWorkflowsRuntimePolicy["role"]) => ({
  role,
  prefix: "sheet_workflows",
  existing: false,
});
const select = Effect.fnUntraced(function* (policy: SheetWorkflowsRuntimePolicy) {
  const { role, preview, clusterPrefix } = policy;
  if (!owned(role, preview.statePlanePolicy)) return ordinary(role);
  const { group, database } = yield* pins.pipe(Effect.mapError(unavailable));
  if (
    !clusterPrefix ||
    !/^w[a-f0-9]{24}_cluster$/.test(clusterPrefix) ||
    !policy.boundAttempt ||
    !policy.boundGeneration ||
    preview.previewGroupTarget !== "workflow-execution:" + group
  )
    return yield* Effect.fail(unavailable());
  return { role, prefix: clusterPrefix, existing: true, group, database };
});
const Selection = Context.Reference<Effect.Success<ReturnType<typeof select>> | undefined>(
  "sheet-workflows/ClusterSelection",
  { defaultValue: () => undefined },
);
// Capture all response claims at admission, before mounting the router.
// Standalone health layers also pin their query, including a failed selection.
const snapshot = Effect.fnUntraced(function* (policy: SheetWorkflowsRuntimePolicy) {
  const selection = yield* Effect.option(select(policy));
  const selected = Option.getOrUndefined(selection);
  const claims = selected && "database" in selected ? yield* ownedHeaders(policy, selected) : {};
  const previewGeneration =
    policy.boundGeneration ??
    (policy.workflowApi ? yield* config.workflowsPreviewGeneration : undefined);
  return { policy, claims, previewGeneration, selection };
});
const Admission = Context.Reference<Effect.Success<ReturnType<typeof snapshot>> | undefined>(
  "sheet-workflows/ClusterAdmission",
  { defaultValue: () => undefined },
);
export const clusterSelectionLayer = (policy: SheetWorkflowsRuntimePolicy) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const admitted = yield* snapshot(policy);
      if (Option.isNone(admitted.selection)) return yield* Effect.fail(unavailable());
      return Layer.merge(
        Layer.succeed(Selection, admitted.selection.value),
        Layer.succeed(Admission, admitted),
      );
    }),
  );
export const readinessSelection = Effect.gen(function* () {
  const admitted = (yield* Admission) ?? (yield* snapshot(yield* sheetWorkflowsRuntimePolicy));
  const { selection } = admitted;
  return {
    ...admitted,
    check: <R>(query: Effect.Effect<boolean, never, R>) =>
      Option.isSome(selection)
        ? Effect.provideService(query, Selection, selection.value)
        : Effect.succeed(false),
  };
});
export const clusterSelection = Effect.gen(function* () {
  const pinned = yield* Selection;
  if (pinned) return pinned;
  const role = yield* config.sheetWorkflowsRole;
  const state = yield* config.statePlanePolicy;
  if (!owned(role, state)) return ordinary(role);
  const policy = yield* sheetWorkflowsRuntimePolicy;
  if (policy.role !== role || policy.preview.statePlanePolicy !== state)
    return yield* Effect.fail(unavailable());
  return yield* select(policy);
});
export const clusterStorageLayer = Layer.unwrap(
  clusterSelection.pipe(
    Effect.map(({ prefix, existing }) => {
      const storage = existing
        ? clusterWorkflowStorageExistingSchemaLayer
        : clusterWorkflowStorageLayer;
      return storage({ prefix }).pipe(Layer.withSpan("sheet-workflows.clusterStorage"));
    }),
  ),
);

export const withClusterSelection = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  clusterSelection.pipe(
    Effect.flatMap((selection) => Effect.provideService(effect, Selection, selection)),
  );
