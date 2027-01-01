import { expect, it } from "@effect/vitest";
import { Cause, ConfigProvider, Deferred, Effect, Fiber, Logger } from "effect";
import { inertRunnerTelemetry } from "./ownedInertRunner";

const stateBindingDigest = "17fd6264f99bcdfe65dae8fd108db2d0f1cd9129bcce48b664e43b8abc0202fb";
const pins = {
  sessionId: "00000000-0000-4000-8000-000000000223",
  generation: 7,
  attemptId: "fixture-attempt",
  sourceRevision: "sha256:" + "a".repeat(64),
  controllerUrl: "https://controller.fixture.invalid/path%23ok",
  workflowClusterStorePrefix: "w19cf05cd85cf6f372474fbc5_cluster",
  workflowGroupTarget: "workflow-execution:" + stateBindingDigest,
  stateBindingDigest,
  executionDatabaseIdentity:
    "sha256:56abf950f6a803aeff347453ea99952097f932c9eeed073c6a323369efbff449",
  workflowStoreIdentityDigest: "0015fd38274d29b3ec1fa4843adb6ec7fe37cd8a74835bdcebd4054333122b5c",
  deploymentManifestDigest: "sha256:" + "8".repeat(64),
};
const bindings = {
  schemaVersion: 1,
  statePlanePolicy: "owned-admission",
  sessionId: pins.sessionId,
  owner: pins.sessionId,
  generation: 7,
  attemptId: pins.attemptId,
  sourceRevision: pins.sourceRevision,
  controllerUrl: pins.controllerUrl,
  workflowClusterStorePrefix: pins.workflowClusterStorePrefix,
  smokeEnabled: true,
  ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "smoke.echo" },
  smokeTargets: [],
  triggers: [],
};
const env = {
  SHEET_WORKFLOWS_ROLE: "runner",
  WORKFLOWS_STATE_PLANE_POLICY: "owned-admission",
  WORKFLOWS_PREVIEW_SESSION_ID: pins.sessionId,
  WORKFLOWS_PREVIEW_GENERATION: "7",
  WORKFLOWS_PREVIEW_ATTEMPT_ID: pins.attemptId,
  WORKFLOWS_SOURCE_REVISION: pins.sourceRevision,
  WORKFLOWS_PREVIEW_GROUP_TARGET: pins.workflowGroupTarget,
  WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY: pins.executionDatabaseIdentity,
  WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: stateBindingDigest,
  WORKFLOWS_PREVIEW_MANIFEST_DIGEST: pins.deploymentManifestDigest,
  WORKFLOWS_TRIGGER_CONTROLLER_URL: pins.controllerUrl,
  WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "true",
  WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify(bindings),
};
const read = (patch: Record<string, unknown> = {}, expected = pins) =>
  inertRunnerTelemetry(ConfigProvider.fromUnknown({ ...env, ...patch }), expected);
const nested = (patch: object) => ({
  WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({ ...bindings, ...patch }),
});

it.effect(
  "binds the known store vector and closes local telemetry without ambient forwarding",
  () =>
    Effect.gen(function* () {
      let forwarded = 0;
      const mode = yield* read();
      expect(mode.snapshot()).toBeNull();
      yield* Effect.log("private").pipe(
        Effect.provide(mode.layer),
        Effect.provide(
          Logger.layer([
            Logger.make(() => {
              forwarded++;
            }),
          ]),
        ),
      );
      expect(forwarded).toBe(0);
      expect(mode.snapshot()).toMatchObject({
        status: "complete-local",
        loggerSink: { entryCount: 1 },
      });
      expect(mode.snapshot()).toEqual(mode.snapshot());
      expect(JSON.stringify(mode.snapshot())).not.toContain("private");
      const revision = "1".repeat(40);
      yield* read(
        { ...nested({ sourceRevision: revision }), WORKFLOWS_SOURCE_REVISION: revision },
        { ...pins, sourceRevision: revision },
      );
    }),
);
it.effect("requires every configured identity and independent pin", () =>
  Effect.gen(function* () {
    for (const key of Object.keys(env)) {
      expect(yield* Effect.isFailure(read({ [key]: undefined })), key).toBe(true);
      expect(yield* Effect.isFailure(read({ [key]: "private" })), key).toBe(true);
    }
    for (const [key, value] of Object.entries(pins)) {
      const changed =
        typeof value === "number"
          ? value + 1
          : value.replace(/[a-z0-9]$/, (v) => (v === "f" ? "e" : "f"));
      expect(yield* Effect.isFailure(read({}, { ...pins, [key]: changed })), key).toBe(true);
    }
    const stale = { attemptId: "other", generation: 8 };
    expect(
      yield* Effect.isFailure(
        read({
          ...nested(stale),
          WORKFLOWS_PREVIEW_ATTEMPT_ID: stale.attemptId,
          WORKFLOWS_PREVIEW_GENERATION: "8",
        }),
      ),
    ).toBe(true);
  }),
);
it.effect("rejects mixed or ambiguous input, inherited settings and invalid controllers", () =>
  Effect.gen(function* () {
    for (const patch of [
      { owner: "other" },
      { sessionId: "other" },
      { attemptId: "other" },
      { generation: 6 },
      { sourceRevision: "other" },
      { controllerUrl: "other" },
      { workflowClusterStorePrefix: "other" },
      { smokeEnabled: false },
      { ownedInertSmokeTarget: undefined },
      { smokeTargets: ["external"] },
      { triggers: [{ name: "autoCheckin", targets: ["external"] }] },
      { unexpected: true },
    ]) {
      expect(yield* Effect.isFailure(read(nested(patch)))).toBe(true);
    }
    for (const patch of [
      { SHEET_WORKFLOWS_ROLE: "producer" },
      { WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "false" },
      { WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "autoCheckin" },
      { WORKFLOWS_TRIGGER_TARGET_IDS: "external" },
      { WORKFLOWS_TRIGGER_TARGET_OWNER: pins.sessionId },
      {
        WORKFLOWS_OWNED_PREVIEW_BINDINGS:
          '{"ow\\u006eer":"private",' + env.WORKFLOWS_OWNED_PREVIEW_BINDINGS.slice(1),
      },
    ]) {
      expect(JSON.stringify(yield* Effect.flip(read(patch)))).not.toContain("private");
    }
    for (const controllerUrl of [
      "",
      "http://fixture.invalid",
      "https://user@fixture.invalid",
      pins.controllerUrl + "?",
      pins.controllerUrl + "#",
    ]) {
      expect(
        yield* Effect.isFailure(
          read(
            { ...nested({ controllerUrl }), WORKFLOWS_TRIGGER_CONTROLLER_URL: controllerUrl },
            { ...pins, controllerUrl },
          ),
        ),
      ).toBe(true);
    }
    expect(
      yield* Effect.isFailure(
        read({ WORKFLOWS_PREVIEW_MANIFEST_DIGEST: "sha256:" + "7".repeat(64) }),
      ),
    ).toBe(true);
    const zero = "sha256:" + "0".repeat(64);
    expect(
      yield* Effect.isFailure(
        read(
          { WORKFLOWS_PREVIEW_MANIFEST_DIGEST: zero },
          { ...pins, deploymentManifestDigest: zero },
        ),
      ),
    ).toBe(true);
  }),
);
it.effect("keeps a prepared scope independent of later changes and closes on interruption", () =>
  Effect.gen(function* () {
    const pin = { ...pins };
    const prepare = read({}, pin);
    const mode = yield* prepare;
    pin.attemptId = "changed";
    expect(yield* Effect.isFailure(prepare)).toBe(true);
    const gate = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        yield* Effect.log("inert");
        yield* Deferred.succeed(gate, undefined);
        yield* Effect.never;
      }).pipe(Effect.provide(mode.layer)),
    );
    yield* Deferred.await(gate);
    yield* Fiber.interrupt(fiber);
    const exit = yield* Fiber.await(fiber);
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(mode.snapshot()?.loggerSink.entryCount).toBe(1);
  }),
);
