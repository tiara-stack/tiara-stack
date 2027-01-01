import { Reactivity } from "effect/unstable/reactivity";
import { WorkflowEngine } from "effect/unstable/workflow";
import { SqlClient, Statement } from "effect/unstable/sql";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vitest";
import { autoCheckinTaskLayer } from "./autoCheckin";
import { smokeWorkflowTaskLayer } from "./smokeWorkflow";
import { sheetWorkflowsRuntimePolicy } from "../config/runtimePolicy";
import { selectAutonomousTriggerSelection } from "../workflows/autonomousTriggerLayer";

const calls = vi.hoisted(() => ({ client: 0, ready: 0, enqueue: 0 }));
vi.mock("@/services", async () => {
  const { Effect, Layer } = await import("effect");
  return {
    isClusterRunnerFleetReady: Effect.sync(() => {
      calls.ready++;
      return true;
    }),
    AutonomousTriggerWorkflowClient: {
      layer: Layer.effectDiscard(
        Effect.sync(() => {
          calls.client++;
        }),
      ),
    },
  };
});
vi.mock("@/workflows/smoke", async () => {
  const { Effect } = await import("effect");
  return {
    SmokeWorkflow: {
      execute: () =>
        Effect.sync(() => {
          calls.enqueue++;
        }),
    },
  };
});
for (const binding of [
  { WORKFLOWS_STATE_PLANE_POLICY: "owned-admission" },
  { WORKFLOWS_PREVIEW_SESSION_ID: "11111111-1111-4111-8111-111111111111" },
  {
    WORKFLOWS_STATE_PLANE_POLICY: "shared-admission",
    WORKFLOWS_PREVIEW_SESSION_ID: "11111111-1111-4111-8111-111111111111",
  },
])
  it.effect(
    "does not acquire scheduled clients or poll smoke readiness on " +
      (binding.WORKFLOWS_STATE_PLANE_POLICY ?? "deployment-default"),
    () =>
      Effect.gen(function* () {
        for (const role of ["api", "combined", "runner", "browser-runner"]) {
          const env = {
            SHEET_WORKFLOWS_ROLE: role,
            ...binding,
            WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "true",
            WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "autoCheckin,autoRoleCleanup",
            WORKFLOWS_TRIGGER_TARGET_OWNER: "untrusted",
          };
          yield* Effect.scoped(
            Effect.gen(function* () {
              const policy = yield* sheetWorkflowsRuntimePolicy;
              expect(selectAutonomousTriggerSelection(policy.autonomousTriggerNames)).toBe("none");
              yield* Layer.build(Layer.merge(autoCheckinTaskLayer, smokeWorkflowTaskLayer));
              yield* TestClock.adjust("1 hour");
            }),
          ).pipe(
            Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
            Effect.provide(Layer.mock(WorkflowEngine.WorkflowEngine)({})),
            Effect.provide(
              Layer.effect(
                SqlClient.SqlClient,
                SqlClient.make({
                  acquirer: Effect.die("unexpected SQL"),
                  compiler: Statement.makeCompilerSqlite(),
                  spanAttributes: [],
                }),
              ).pipe(Layer.provide(Reactivity.layer)),
            ),
          );
        }
        expect(calls).toEqual({ client: 0, ready: 0, enqueue: 0 });
      }),
  );
