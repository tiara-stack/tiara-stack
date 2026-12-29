import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Option, Stream } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement } from "effect/unstable/sql";
import { apiHealthRoutesLayer } from "../http";
import { config } from "./config";
import { sheetWorkflowsRuntimePolicy } from "./runtimePolicy";

const git = "a".repeat(40);
const digest = "sha256:" + "b".repeat(64);
const sessionId = "00000000-0000-4000-8000-000000000223";
const binding = {
  schemaVersion: 1,
  statePlanePolicy: "owned-admission",
  sessionId,
  owner: sessionId,
  generation: 7,
  attemptId: "attempt-7",
  sourceRevision: git,
  workflowClusterStorePrefix: "fixture_cluster",
  controllerUrl: "https://controller.fixture.invalid/owned%23route",
  triggers: [],
  smokeEnabled: true,
  smokeTargets: [],
  ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "smoke.echo" },
};
const env = (role: string, revision = git) => ({
  SHEET_WORKFLOWS_ROLE: role,
  WORKFLOWS_STATE_PLANE_POLICY: "owned-admission",
  WORKFLOWS_PREVIEW_SESSION_ID: sessionId,
  WORKFLOWS_PREVIEW_GENERATION: "7",
  WORKFLOWS_PREVIEW_ATTEMPT_ID: "attempt-7",
  WORKFLOWS_SOURCE_REVISION: revision,
  WORKFLOWS_TRIGGER_CONTROLLER_URL: binding.controllerUrl,
  WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({ ...binding, sourceRevision: revision }),
  WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "autoCheckin",
  WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "true",
  WORKFLOWS_TRIGGER_TARGET_OWNER: "inherited",
});
const layer = (values: Record<string, unknown>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(values));
const policy = (values: Record<string, unknown>) =>
  sheetWorkflowsRuntimePolicy.pipe(Effect.provide(layer(values)));
const readiness = (values: Record<string, unknown>, ready: boolean) =>
  Effect.gen(function* () {
    const rows = () => Effect.succeed([{ ready }]);
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed({
        execute: rows,
        executeRaw: () => Effect.void,
        executeUnprepared: rows,
        executeValues: () => Effect.succeed([]),
        executeStream: () => Stream.empty,
      }),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    const handler = yield* HttpRouter.toHttpEffect(
      apiHealthRoutesLayer.pipe(Layer.provide(HttpRouter.layer)),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    return yield* handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://fixture.invalid/ready")),
      ),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  }).pipe(Effect.provide(layer(values)), Effect.scoped);
it.effect("preserves owned Git identity without claiming evidence or readiness", () =>
  Effect.gen(function* () {
    for (const revision of [git, digest]) {
      for (const role of ["api", "runner"]) {
        const values = env(role, revision);
        const p = yield* policy(values);
        expect(p.sourceRevision).toBe(revision);
        expect(p.evidenceSourceDigest).toBe(revision === git ? "" : digest);
        expect(p.triggerTargetOwner).toEqual(Option.none());
        expect(p.autonomousTriggerNames).toEqual([]);
        expect(p.smokeEnqueue).toBe(false);
        expect(
          yield* Effect.isSuccess(
            config.workflowsSourceRevision.pipe(Effect.provide(layer(values))),
          ),
        ).toBe(revision === digest);
      }
      for (const ready of [false, true]) {
        const response = yield* readiness(env("api", revision), ready);
        expect(response.status).toBe(ready ? 200 : 503);
        expect(response.headers["x-tiara-workflows-source-revision"]).toBe(revision);
        expect(response.headers["x-tiara-preview-generation"]).toBe("7");
      }
    }
  }),
);
it.effect("requires unambiguous exact owned revision evidence", () =>
  Effect.gen(function* () {
    for (const role of ["api", "runner"]) {
      const values = env(role);
      for (const revision of [
        "",
        git.slice(1),
        git.toUpperCase(),
        "a".repeat(64),
        "0".repeat(40),
        "sha256:" + "0".repeat(64),
        "c".repeat(40),
        digest,
      ]) {
        expect(
          yield* Effect.isFailure(policy({ ...values, WORKFLOWS_SOURCE_REVISION: revision })),
        ).toBe(true);
      }
      for (const patch of [
        { attemptId: undefined },
        { attemptId: "other" },
        { owner: "other" },
        { generation: 8 },
        { sessionId: "other" },
        { sourceRevision: "other" },
        { workflowClusterStorePrefix: undefined },
        { controllerUrl: "other" },
      ]) {
        expect(
          yield* Effect.isFailure(
            policy({
              ...values,
              WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({ ...binding, ...patch }),
            }),
          ),
        ).toBe(true);
      }
      for (const key of [
        "WORKFLOWS_PREVIEW_ATTEMPT_ID",
        "WORKFLOWS_PREVIEW_GENERATION",
        "WORKFLOWS_OWNED_PREVIEW_BINDINGS",
        "WORKFLOWS_PREVIEW_SESSION_ID",
        "WORKFLOWS_SOURCE_REVISION",
      ]) {
        expect(yield* Effect.isFailure(policy({ ...values, [key]: undefined }))).toBe(true);
      }
      for (const raw of [
        "private",
        '{"owner":"private",' + values.WORKFLOWS_OWNED_PREVIEW_BINDINGS.slice(1),
      ]) {
        const error = yield* Effect.flip(
          policy({ ...values, WORKFLOWS_OWNED_PREVIEW_BINDINGS: raw }),
        );
        expect(JSON.stringify(error)).not.toContain("private");
      }
    }
  }),
);
it.effect("keeps all other policies digest-only and unbound defaults unavailable", () =>
  Effect.gen(function* () {
    for (const role of ["runner", "api", "combined", "browser-runner", "producer"]) {
      for (const state of ["deployment-default", "shared-admission", "owned-admission"]) {
        if (state === "owned-admission" && (role === "api" || role === "runner")) continue;
        expect(
          yield* Effect.isFailure(policy({ ...env(role), WORKFLOWS_STATE_PLANE_POLICY: state })),
        ).toBe(true);
      }
    }
    expect((yield* policy({})).evidenceSourceDigest).toBe("");
  }),
);
