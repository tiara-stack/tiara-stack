import { createHash } from "node:crypto";
import { Config, ConfigProvider, Effect, Layer, Schema } from "effect";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import { makeSmokeTelemetry } from "../ownedSmokeTelemetry";
import { config } from "./config";

class Invalid extends Schema.TaggedErrorClass<Invalid>()("InvalidInertRunnerBinding", {}) {}
const deny = () => Effect.fail(new Invalid({}));
const strict = { onExcessProperty: "error" } as const;
const digest = Schema.String.check(Schema.isPattern(/^(?!0{64}$)[a-f0-9]{64}$/));
const tagged = Schema.String.check(Schema.isPattern(/^sha256:(?!0{64}$)[a-f0-9]{64}$/));
const pins = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.NonEmptyString.check(Schema.isTrimmed()),
  sourceRevision: Schema.String.check(
    Schema.isPattern(/^(?:(?!0{40}$)[a-f0-9]{40}|sha256:(?!0{64}$)[a-f0-9]{64})$/),
  ),
  controllerUrl: Schema.NonEmptyString,
  workflowClusterStorePrefix: Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,50}$/)),
  workflowGroupTarget: Schema.NonEmptyString,
  executionDatabaseIdentity: tagged,
  stateBindingDigest: digest,
  workflowStoreIdentityDigest: digest,
  deploymentManifestDigest: tagged,
});
const empty = (name: string) => Config.string(name).pipe(Config.withDefault(""));
const settings = Config.all({
  role: config.sheetWorkflowsRole,
  policy: config.statePlanePolicy,
  sessionId: config.workflowsPreviewSessionId,
  generation: Config.string("WORKFLOWS_PREVIEW_GENERATION"),
  attemptId: Config.string("WORKFLOWS_PREVIEW_ATTEMPT_ID"),
  sourceRevision: Config.string("WORKFLOWS_SOURCE_REVISION"),
  controllerUrl: Config.string("WORKFLOWS_TRIGGER_CONTROLLER_URL"),
  workflowGroupTarget: config.workflowsPreviewGroupTarget,
  executionDatabaseIdentity: Config.string("WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY"),
  stateBindingDigest: Config.string("WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST"),
  deploymentManifestDigest: config.workflowsPreviewManifestDigest,
  enabled: Config.boolean("WORKFLOWS_SMOKE_WORKFLOW_ENABLED"),
  triggers: empty("WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES"),
  owner: config.workflowsTriggerTargetOwner,
  targets: empty("WORKFLOWS_TRIGGER_TARGET_IDS"),
  serialized: Config.string("WORKFLOWS_OWNED_PREVIEW_BINDINGS"),
});
const validEndpoint = (raw: string) => {
  if (/[?#\\\s]/u.test(raw)) return false;
  if (!/^https:\/\/[^/@]+(?:\/|$)/u.test(raw)) return false;
  const endpoint = URL.parse(raw);
  return endpoint !== null && !endpoint.username && !endpoint.password;
};
const decode = Effect.fnUntraced(function* (raw: string) {
  // Accept only the producer's JSON.stringify representation, before schema
  // projection. This excludes duplicate keys, including escaped aliases.
  const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(raw);
  if (JSON.stringify(value) !== raw) return yield* deny();
  return yield* Schema.decodeUnknownEffect(OwnedPreviewRuntimeBindingsSchema)(value, strict);
});

type Local = Extract<Effect.Success<ReturnType<typeof makeSmokeTelemetry>>, { mode: "local-only" }>;

// Only the supervised inert path may call this adapter. The supervisor pins
// the current deployment and supplies an isolated, stable provider snapshot.
// No environment fallback, service startup or execution authority is supplied.
export const inertRunnerTelemetry = (
  provider: ConfigProvider.ConfigProvider,
  expected: typeof pins.Type,
): Effect.Effect<Pick<Local, "layer" | "snapshot">, Invalid> =>
  Effect.gen(function* () {
    const trusted = yield* Schema.decodeUnknownEffect(pins)(expected, strict);
    const env = yield* settings.parse(provider);
    if (
      ![
        env.role === "runner",
        env.policy === "owned-admission",
        env.enabled,
        env.triggers === "",
        env.owner === "",
        env.targets === "",
        validEndpoint(env.controllerUrl),
      ].every(Boolean)
    )
      return yield* deny();
    const bindings = yield* decode(env.serialized);
    const prefix = bindings.workflowClusterStorePrefix;
    if (!prefix) return yield* deny();
    const workflowStoreIdentityDigest = createHash("sha256")
      .update(
        JSON.stringify([
          prefix,
          env.workflowGroupTarget,
          env.executionDatabaseIdentity,
          env.stateBindingDigest,
        ]),
      )
      .digest("hex");
    const {
      sessionId,
      generation,
      attemptId,
      sourceRevision,
      controllerUrl,
      workflowGroupTarget,
      deploymentManifestDigest,
    } = env;
    const actual = {
      sessionId,
      generation: Number(generation),
      attemptId,
      sourceRevision,
      controllerUrl,
      workflowGroupTarget,
      deploymentManifestDigest,
      workflowClusterStorePrefix: prefix,
      executionDatabaseIdentity: env.executionDatabaseIdentity,
      stateBindingDigest: env.stateBindingDigest,
      workflowStoreIdentityDigest,
    };
    if (generation !== String(trusted.generation) || !Schema.toEquivalence(pins)(trusted, actual))
      return yield* deny();
    const mode = yield* makeSmokeTelemetry(
      {
        role: env.role,
        statePlanePolicy: env.policy,
        bindings,
        expected: {
          role: env.role,
          statePlanePolicy: env.policy,
          sessionId,
          generation: trusted.generation,
          attemptId,
          sourceRevision,
          controllerUrl,
          workflowGroupTarget,
          deploymentManifestDigest,
          workflowClusterStorePrefix: prefix,
          workflowStoreIdentityDigest,
        },
      },
      () => Layer.empty,
    );
    if (mode.mode !== "local-only") return yield* deny();
    return { layer: mode.layer, snapshot: mode.snapshot };
  }).pipe(Effect.mapError(() => new Invalid({})));
