import { Effect, Layer, Stream } from "effect";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import {
  MessageStorage,
  RunnerStorage,
  ShardingConfig,
  Snowflake,
  SqlMessageStorage,
  SqlRunnerStorage,
} from "effect/unstable/cluster";
import { describe, expect, it } from "@effect/vitest";
import { clusterWorkflowStorageExistingSchemaLayer, clusterWorkflowStorageLayer } from "./index";

const recordingSqlClient = () =>
  Effect.gen(function* () {
    const queries: Array<string> = [];
    const execute = (query: string) =>
      Effect.sync(() => {
        queries.push(query);
        return [];
      });
    const connection: Connection = {
      execute,
      executeRaw: execute,
      executeUnprepared: execute,
      executeValues: execute,
      executeStream: (query) => Stream.fromEffectDrain(execute(query)),
    };
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed(connection),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    return { queries, sql };
  });

const observeStorage = (storage: ReturnType<typeof clusterWorkflowStorageLayer>) =>
  Effect.gen(function* () {
    const { queries, sql } = yield* recordingSqlClient();
    return yield* Effect.gen(function* () {
      const messages = yield* MessageStorage.MessageStorage;
      const runners = yield* RunnerStorage.RunnerStorage;
      const initialization = queries.splice(0);
      yield* messages.repliesForUnfiltered([Snowflake.Snowflake(1n)]);
      yield* runners.getRunners;
      return { initialization, reads: queries };
    }).pipe(
      Effect.provide(storage),
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provide(ShardingConfig.layerDefaults),
    );
  });

describe("cluster SQL storage schema modes", () => {
  it.effect("uses both prefixed stores without initializing an existing schema", () =>
    Effect.gen(function* () {
      const { initialization, reads } = yield* observeStorage(
        clusterWorkflowStorageExistingSchemaLayer({ prefix: "owned_cluster" }),
      );
      expect(initialization).toEqual([]);
      expect(reads).toEqual([
        expect.stringContaining("owned_cluster_replies"),
        expect.stringContaining("owned_cluster_runners"),
      ]);
    }),
  );

  for (const mode of ["default", "migrate"] as const) {
    it.effect(`initializes both prefixed SQL stores in ${mode} mode`, () =>
      Effect.gen(function* () {
        const prefix = "shared_cluster";
        const storage =
          mode === "default"
            ? clusterWorkflowStorageLayer({ prefix })
            : Layer.mergeAll(
                SqlMessageStorage.layerWith({ prefix, schemaMode: mode }),
                SqlRunnerStorage.layerWith({ prefix, schemaMode: mode }),
              );
        const { initialization } = yield* observeStorage(storage);
        const creation = initialization.filter((query) => /create\s+table/i.test(query));
        for (const table of ["migrations", "messages", "replies", "runners", "locks"]) {
          expect(creation).toContainEqual(expect.stringContaining(`${prefix}_${table}`));
        }
      }),
    );
  }
});
