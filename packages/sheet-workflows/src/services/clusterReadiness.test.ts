import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect } from "effect";
import { SqlClient, Statement } from "effect/unstable/sql";
import {
  isBrowserRunnerFleetReady,
  isClusterRunnerFleetReady,
  isCurrentClusterRunnerReady,
  isWorkflowApiReady,
} from "./clusterReadiness";

const configLayer = (env: Record<string, unknown> = {}) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      POSTGRES_URL: "postgres://workflows:test@127.0.0.1:5432/workflows",
      WORKFLOWS_RUNNER_HOST: "10.0.0.12",
      WORKFLOWS_RUNNER_PORT: "34431",
      ...env,
    }),
  );

const fakeSql = (
  rows: readonly unknown[],
  queries: string[] = [],
  parameterSets: unknown[][] = [],
): SqlClient.SqlClient =>
  ((strings: TemplateStringsArray, ...parameters: unknown[]) => {
    queries.push(strings.join("?"));
    parameterSets.push(parameters);
    return Effect.succeed(rows);
  }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as SqlClient.SqlClient /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

// Preserve the existing template recorder, rendering identifier fragments
// separately from value parameters as the SQL compiler does.
const recordIdentifiers = (queries: string[] = [], sets: unknown[][] = []) => {
  for (const [i, params] of sets.entries()) {
    const query = queries[i];
    if (!query) continue;
    let index = 0;
    queries[i] = query.replaceAll("?", () => {
      const param = params[index++];
      if (!Statement.isFragment(param)) return "?";
      const name = param.segments[0];
      if (name?._tag !== "Identifier") throw new Error("Unexpected SQL fragment");
      return '"' + name.value.replaceAll('"', '""') + '"';
    });
    sets[i] = params.filter((param) => !Statement.isFragment(param));
  }
};

const runReadiness = (
  effect: Effect.Effect<boolean, unknown, SqlClient.SqlClient>,
  rows: readonly unknown[],
  options: {
    readonly env?: Record<string, unknown>;
    readonly parameterSets?: unknown[][];
    readonly queries?: string[];
  } = {},
) =>
  Effect.suspend(() => {
    const sets = options.parameterSets ?? [];
    return effect.pipe(
      Effect.provideService(SqlClient.SqlClient, fakeSql(rows, options.queries, sets)),
      Effect.provide(configLayer(options.env)),
      Effect.tap(() => Effect.sync(() => recordIdentifiers(options.queries, sets))),
    );
  });

describe("cluster readiness", () => {
  // This synthetic SqlClient fixture models the count equality; it is not database execution.
  it.effect("requires every assigned browser shard lock for browser-runner self-readiness", () =>
    Effect.gen(function* () {
      const cases = [
        { heldLockCount: 600, expected: true },
        { heldLockCount: 300, expected: false },
        { heldLockCount: 0, expected: false },
      ] as const;

      for (const { heldLockCount, expected } of cases) {
        const queries: string[] = [];
        const parameterSets: unknown[][] = [];
        const ready = yield* runReadiness(isWorkflowApiReady, [{ ready: heldLockCount === 600 }], {
          env: { SHEET_WORKFLOWS_ROLE: "browser-runner" },
          parameterSets,
          queries,
        });

        expect(ready).toBe(expected);
        expect(parameterSets[0]?.at(-1)).toBe(600);
        const query = queries.join("\n");
        expect(query).toContain('"sheet_workflows_runners".healthy = TRUE');
        expect(query).toContain('"sheet_workflows_runners".last_heartbeat');
        expect(query).toContain('"sheet_workflows_locks".address = ?');
        expect(query).toContain('"sheet_workflows_locks".acquired_at');
      }
    }),
  );

  it.effect("requires a healthy runner holding the browser shard group", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const parameterSets: unknown[][] = [];
      const ready = yield* runReadiness(isBrowserRunnerFleetReady, [{ ready: true }], {
        parameterSets,
        queries,
      });

      expect(ready).toBe(true);
      expect(queries.join("\n")).toContain('FROM "sheet_workflows_runners" AS runner');
      expect(queries.join("\n")).toContain('"sheet_workflows_locks".address = runner.address');
      expect(parameterSets.flat()).toContain(300);
      expect(parameterSets.flat()).not.toContain(600);
    }),
  );

  it.effect("marks the current runner ready when its healthy heartbeat is recent", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const parameterSets: unknown[][] = [];
      const ready = yield* runReadiness(isCurrentClusterRunnerReady, [{ ready: true }], {
        parameterSets,
        queries,
      });

      expect(ready).toBe(true);
      const query = queries.join("\n");
      expect(query).toContain('"sheet_workflows_runners".address = ?');
      expect(query).toContain('"sheet_workflows_locks".address = ?');
      expect(query).toContain(") = ?");
      const lockCountSubquery = query.split("SELECT COUNT(*)")[1]?.split(") = ?")[0];
      expect(lockCountSubquery).toContain('"sheet_workflows_locks".address = ?');
      expect(parameterSets.flat()).toContain(600);
    }),
  );

  it.effect("marks the current runner unready when it has no recent healthy heartbeat", () =>
    Effect.gen(function* () {
      expect(yield* runReadiness(isCurrentClusterRunnerReady, [{ ready: false }])).toBe(false);
    }),
  );

  it.effect("marks the current runner unready when its heartbeat is stale", () =>
    Effect.gen(function* () {
      expect(yield* runReadiness(isCurrentClusterRunnerReady, [{ ready: false }])).toBe(false);
    }),
  );

  it.effect("marks the runner fleet ready when any healthy runner has a recent heartbeat", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const ready = yield* runReadiness(isClusterRunnerFleetReady, [{ ready: true }], { queries });

      expect(ready).toBe(true);
      const query = queries.join("\n");
      expect(query).toContain('FROM "sheet_workflows_runners" AS runner');
      expect(query).toContain('"sheet_workflows_locks".address = runner.address');
      expect(query).toContain(") = ?");
      const lockCountSubquery = query.split("SELECT COUNT(*)")[1]?.split(") = ?")[0];
      expect(lockCountSubquery).toContain('"sheet_workflows_locks".address = runner.address');
    }),
  );

  it.effect("marks the runner fleet unready when no healthy runner has a recent heartbeat", () =>
    Effect.gen(function* () {
      expect(yield* runReadiness(isClusterRunnerFleetReady, [{ ready: false }])).toBe(false);
    }),
  );

  it.effect("uses fleet readiness for api role", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const ready = yield* runReadiness(isWorkflowApiReady, [{ ready: true }], {
        env: { SHEET_WORKFLOWS_ROLE: "api" },
        queries,
      });

      expect(ready).toBe(true);
      expect(queries.join("\n")).not.toContain('"sheet_workflows_runners".address = ?');
    }),
  );

  it.effect("checks producer API persistence readiness without runner locks", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const ready = yield* runReadiness(isWorkflowApiReady, [{ ready: true }], {
        env: { SHEET_WORKFLOWS_ROLE: "producer" },
        queries,
      });

      expect(ready).toBe(true);
      expect(queries).toEqual(["SELECT TRUE AS ready"]);
    }),
  );

  it.effect("uses current runner readiness for combined role", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const ready = yield* runReadiness(isWorkflowApiReady, [{ ready: true }], {
        env: { SHEET_WORKFLOWS_ROLE: "combined" },
        queries,
      });

      expect(ready).toBe(true);
      expect(queries.join("\n")).toContain('"sheet_workflows_runners".address = ?');
    }),
  );

  it.effect("uses current runner readiness for runner role", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const ready = yield* runReadiness(isWorkflowApiReady, [{ ready: true }], {
        env: { SHEET_WORKFLOWS_ROLE: "runner" },
        queries,
      });

      expect(ready).toBe(true);
      expect(queries.join("\n")).toContain('"sheet_workflows_runners".address = ?');
    }),
  );

  it.effect("uses current runner readiness for browser-runner role", () =>
    Effect.gen(function* () {
      const queries: string[] = [];
      const parameterSets: unknown[][] = [];
      const ready = yield* runReadiness(isWorkflowApiReady, [{ ready: true }], {
        env: { SHEET_WORKFLOWS_ROLE: "browser-runner" },
        parameterSets,
        queries,
      });

      expect(ready).toBe(true);
      expect(queries.join("\n")).toContain('"sheet_workflows_runners".address = ?');
      expect(parameterSets[0]?.at(-1)).toBe(600);
    }),
  );
});
