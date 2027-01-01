import { makeTrustedSheetPersistenceMock } from "@/services/testHelpers";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { WorkflowEngine } from "effect/unstable/workflow";
import { WorkflowStore } from "effect-zero-workflow";
import { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import { ReadOnlyWorkflowAuthorization } from "@/workflows/readOnly/authorization";
import { vi } from "vitest";
import { selectedAutonomousTriggerWorkflowLayer } from "./triggerSelection";

const counters = vi.hoisted(() => ({ providers: 0, fail: false }));
vi.mock("@/workflows/autonomous/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/workflows/autonomous/provider")>();
  const { Effect, Layer } = await import("effect");
  return {
    ...actual,
    autonomousTriggerProviderLayer: Layer.effect(
      actual.AutonomousTriggerProvider,
      Effect.suspend(() => {
        counters.providers++;
        if (counters.fail)
          return Effect.fail(
            new actual.AutonomousTriggerProviderError({
              operation: "create-client",
              cause: "synthetic",
            }),
          );
        return Effect.succeed({
          loadEventStart: () => Effect.die("unexpected work"),
          loadLegacyScheduleTimeReference: () => Effect.die("unexpected read"),
        });
      }),
    ),
  };
});
const build = (env: Record<string, string>, names: string[]) =>
  Effect.scoped(Layer.build(Layer.fresh(selectedAutonomousTriggerWorkflowLayer))).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          SHEET_WORKFLOWS_ROLE: "runner",
          SHEET_AUTO_CHECKIN_SERVICE_ID: "auto-checkin",
          SHEET_AUTH_OAUTH_CLIENT_ID: "synthetic",
          SHEET_BOT_CLIENT_ID: "bot",
          SHEET_AUTO_CHECKIN_OAUTH_CLIENT_ID: "checkin",
          ...env,
        }),
      ),
    ),
    Effect.provide(
      Layer.mock(WorkflowEngine.WorkflowEngine)({
        register: (workflow) =>
          Effect.sync(() => {
            names.push(workflow.name);
          }),
      }),
    ),
    Effect.provide(Layer.mock(WorkflowStore)({})),
    Effect.provide(TrustedSheetPersistence.testLayer(makeTrustedSheetPersistenceMock())),
    Effect.provide(Layer.mock(ReadOnlyWorkflowAuthorization)({})),
  );
const session = { WORKFLOWS_PREVIEW_SESSION_ID: "11111111-1111-4111-8111-111111111111" };
it.effect("skips trigger service and registrations when disabled", () =>
  Effect.gen(function* () {
    const names: string[] = [];
    counters.providers = 0;
    for (const env of [
      session,
      { ...session, WORKFLOWS_STATE_PLANE_POLICY: "shared-admission" },
      { WORKFLOWS_STATE_PLANE_POLICY: "owned-admission" },
      { WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "" },
    ]) {
      yield* build(env, names);
      yield* build(env, names);
    }
    expect(names).toEqual([]);
    expect(counters.providers).toBe(0);
  }),
);

it.effect("acquires one service for the selected workflows per scope", () =>
  Effect.gen(function* () {
    for (const selection of [
      undefined,
      "autoCheckin",
      "autoRoleCleanup",
      "autoCheckin,autoRoleCleanup",
    ]) {
      const env = selection === undefined ? {} : { WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: selection };
      const expected = (selection ?? "autoCheckin,autoRoleCleanup")
        .split(",")
        .map((name) => name + ".sweep");
      counters.providers = 0;
      for (const count of [1, 2]) {
        const names: string[] = [];
        yield* build(env, names);
        expect(names.sort()).toEqual(expected);
        expect(counters.providers).toBe(count);
      }
    }
  }),
);
it.effect("only enabled selections require trigger configuration and a working provider", () =>
  Effect.gen(function* () {
    const names: string[] = [];
    counters.providers = 0;
    const invalid = { AUTO_CHECKIN_CONCURRENCY: "invalid" };
    yield* build({ ...session, ...invalid }, names);
    expect(counters.providers).toBe(0);
    expect(yield* Effect.isFailure(build(invalid, names))).toBe(true);
    counters.fail = true;
    yield* Effect.gen(function* () {
      yield* build(session, names);
      expect(yield* Effect.isFailure(build({}, names))).toBe(true);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          counters.fail = false;
        }),
      ),
    );
    expect(names).toEqual([]);
  }),
);
