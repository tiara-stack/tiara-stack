import { ConfigProvider, Effect, Stream } from "effect";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { MessageStorage, RunnerStorage, ShardingConfig, Snowflake } from "effect/unstable/cluster";
import { expect, it } from "@effect/vitest";
import { sheetWorkflowsRuntimePolicy } from "../config/runtimePolicy";
import {
  isWorkflowApiReady,
  isCurrentClusterRunnerReady,
  isBrowserRunnerFleetReady,
  getClusterRunnerReadinessSnapshot,
} from "../services/clusterReadiness";
import { clusterStorageLayer, clusterSelectionLayer } from "./storage";

const recordingSqlClient = () =>
  Effect.gen(function* () {
    const queries: Array<string> = [];
    const execute = (query: string) =>
      Effect.sync(() => {
        queries.push(query);
        return query.includes(" AS ready") || query.includes("hasRecentHealthyRunner")
          ? [
              {
                ready: true,
                address: "fixture",
                hasRecentHealthyRunner: true,
                heldLockCount: 600,
                totalRunnerCount: 1,
                totalLockCount: 600,
              },
            ]
          : [];
      });
    const connection: Connection = {
      execute,
      executeRaw: execute,
      executeUnprepared: execute,
      executeValues: (query) =>
        Effect.sync(() => {
          queries.push(query);
          return [];
        }),
      executeStream: (query) => Stream.fromEffectDrain(execute(query)),
    };
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    return { queries, sql };
  });

const prefix = "wf6911c4b5799f2e1821dbc8c_cluster";
const group = "a".repeat(64);
const sessionId = "00000000-0000-4000-8000-000000000223";
const env = (role: string, revision: string, patch: Record<string, unknown> = {}) => ({
  SHEET_WORKFLOWS_ROLE: role,
  WORKFLOWS_STATE_PLANE_POLICY: "owned-admission",
  WORKFLOWS_PREVIEW_GENERATION: "7",
  WORKFLOWS_PREVIEW_SESSION_ID: sessionId,
  WORKFLOWS_PREVIEW_ATTEMPT_ID: "attempt-7",
  WORKFLOWS_SOURCE_REVISION: revision,
  WORKFLOWS_PREVIEW_GROUP_TARGET: "workflow-execution:" + group,
  WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: group,
  WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY: "sha256:" + "b".repeat(64),
  WORKFLOWS_RUNNER_HOST: "runner",
  POSTGRES_URL: "postgres://fixture.invalid/owned",
  WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({
    schemaVersion: 1,
    statePlanePolicy: "owned-admission",
    owner: sessionId,
    sessionId,
    generation: 7,
    attemptId: "attempt-7",
    sourceRevision: revision,
    workflowClusterStorePrefix: prefix,
    controllerUrl: "",
    triggers: [],
    smokeEnabled: false,
    smokeTargets: [],
    ...patch,
  }),
});
const exercise = Effect.gen(function* () {
  const messages = yield* MessageStorage.MessageStorage;
  const runners = yield* RunnerStorage.RunnerStorage;
  yield* messages.repliesForUnfiltered([Snowflake.Snowflake(1n)]);
  yield* runners.getRunners;
}).pipe(Effect.provide(clusterStorageLayer), Effect.provide(ShardingConfig.layerDefaults));
const configured = (values: Record<string, unknown>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(values));
for (const role of ["api", "runner"]) {
  for (const revision of ["a".repeat(40), "sha256:" + group]) {
    it.effect("selects existing owned tables for " + role + " " + revision.length, () =>
      Effect.gen(function* () {
        const { queries, sql } = yield* recordingSqlClient();
        const policy = yield* sheetWorkflowsRuntimePolicy;
        expect(policy.clusterPrefix).toBe(prefix);
        expect(policy.smokeEnqueue).toBe(false);
        expect(policy.autonomousTriggerNames).toEqual([]);
        yield* exercise.pipe(Effect.provideService(SqlClient.SqlClient, sql));
        expect(queries).toHaveLength(2);
        expect(queries[0]).toContain(prefix + "_replies");
        expect(queries[1]).toContain(prefix + "_runners");
      }).pipe(Effect.provide(configured(env(role, revision)))),
    );
    it.effect("selects owned readiness for " + role + " " + revision.length, () =>
      Effect.gen(function* () {
        const { queries, sql } = yield* recordingSqlClient();
        yield* Effect.gen(function* () {
          expect(yield* isWorkflowApiReady).toBe(true);
          expect(yield* isCurrentClusterRunnerReady).toBe(true);
          expect(yield* isBrowserRunnerFleetReady).toBe(true);
          yield* getClusterRunnerReadinessSnapshot;
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        expect(queries).toHaveLength(4);
        for (const query of queries) {
          expect(query).toContain(prefix + "_runners");
          expect(query).toContain(prefix + "_locks");
          expect(query).not.toContain("sheet_workflows");
          expect(query).toContain("last_heartbeat");
        }
      }).pipe(Effect.provide(configured(env(role, revision)))),
    );
  }
}
it.effect("refuses missing and conflicting owned storage before any SQL", () =>
  Effect.gen(function* () {
    const revision = "a".repeat(40);
    for (const role of ["api", "runner"]) {
      const base = env(role, revision);
      for (const values of [
        { ...base, WORKFLOWS_PREVIEW_GENERATION: "8" },
        { ...base, WORKFLOWS_PREVIEW_ATTEMPT_ID: "changed" },
        { ...base, WORKFLOWS_SOURCE_REVISION: "b".repeat(40) },
        { ...base, WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: "b".repeat(64) },
        { ...base, WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY: "" },
        { ...base, WORKFLOWS_PREVIEW_GROUP_TARGET: "" },
        {
          ...base,
          WORKFLOWS_OWNED_PREVIEW_BINDINGS: "",
          WORKFLOWS_SOURCE_REVISION: "",
          WORKFLOWS_PREVIEW_ATTEMPT_ID: "",
        },
        env(role, revision, { owner: "other" }),
        ...[undefined, "sheet_workflows", "public", "other_cluster", prefix + '"'].map(
          (workflowClusterStorePrefix) => env(role, revision, { workflowClusterStorePrefix }),
        ),
      ]) {
        const { queries, sql } = yield* recordingSqlClient();
        yield* Effect.gen(function* () {
          expect(yield* Effect.isFailure(exercise)).toBe(true);
          expect(yield* isWorkflowApiReady).toBe(false);
          expect(yield* Effect.isFailure(getClusterRunnerReadinessSnapshot)).toBe(true);
        }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.provide(configured(values)),
        );
        expect(queries).toEqual([]);
      }
    }
  }),
);
it.effect("keeps the admitted selection through later environment changes", () =>
  Effect.gen(function* () {
    const { queries, sql } = yield* recordingSqlClient();
    const p = yield* sheetWorkflowsRuntimePolicy;
    yield* Effect.gen(function* () {
      yield* exercise;
      expect(yield* isWorkflowApiReady).toBe(true);
    }).pipe(
      Effect.provide(configured({ SHEET_WORKFLOWS_ROLE: "producer" })),
      Effect.provide(clusterSelectionLayer(p)),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    expect(queries).toHaveLength(3);
    for (const query of queries) expect(query).toContain(prefix);
  }).pipe(Effect.provide(configured(env("api", "a".repeat(40))))),
);
it.effect("preserves default migrating stores outside owned API and runner", () =>
  Effect.gen(function* () {
    for (const role of ["combined", "browser-runner", "runner", "api"]) {
      const { queries, sql } = yield* recordingSqlClient();
      yield* exercise.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provide(
          configured({
            SHEET_WORKFLOWS_ROLE: role,
            WORKFLOWS_STATE_PLANE_POLICY: "shared-admission",
            WORKFLOWS_CLUSTER_STORE_PREFIX: prefix,
          }),
        ),
      );
      expect(queries.join(" ")).toContain("sheet_workflows_messages");
      expect(queries.join(" ")).toContain("sheet_workflows_runners");
      expect(queries.join(" ")).not.toContain(prefix);
    }
  }),
);
