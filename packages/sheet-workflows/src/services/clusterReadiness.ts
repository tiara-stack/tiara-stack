import { clusterSelection, withClusterSelection } from "../cluster/storage";
import { Effect, Schema } from "effect";
import { SqlClient, Statement } from "effect/unstable/sql";
import { config } from "@/config";
import {
  browserRunnerCapabilityGroup,
  browserRunnerCapabilityShardPattern,
} from "./browserRunnerCapability";
import { screenshotShardGroups } from "@/workflows/screenshots/catalog";

type ClusterReadinessRow = {
  readonly ready: boolean;
};

const HEARTBEAT_WINDOW_SECONDS = 35;
const SHARD_LOCK_WINDOW_SECONDS = 35;
const SHARD_LOCK_COUNT_PER_WORKFLOW_GROUP = 300;
const ORDINARY_SHARD_LOCK_COUNT = 2 * SHARD_LOCK_COUNT_PER_WORKFLOW_GROUP;
const BROWSER_SHARD_LOCK_COUNT = SHARD_LOCK_COUNT_PER_WORKFLOW_GROUP;
const BROWSER_RUNNER_SELF_READINESS_LOCK_COUNT = 2 * BROWSER_SHARD_LOCK_COUNT;

const shardLockCountByRole = {
  api: ORDINARY_SHARD_LOCK_COUNT,
  "browser-runner": BROWSER_RUNNER_SELF_READINESS_LOCK_COUNT,
  combined: ORDINARY_SHARD_LOCK_COUNT,
  producer: 0,
  runner: ORDINARY_SHARD_LOCK_COUNT,
} satisfies Record<"api" | "browser-runner" | "combined" | "producer" | "runner", number>;

const tables = Effect.gen(function* () {
  const { role, prefix } = yield* clusterSelection;
  const table = (suffix: string) =>
    Statement.fragment([Statement.identifier(prefix + "_" + suffix)]);
  return { runners: table("runners"), locks: table("locks"), role };
});

const ClusterRunnerReadinessSnapshotRowSchema = Schema.Struct({
  address: Schema.String,
  hasRecentHealthyRunner: Schema.Boolean,
  heldLockCount: Schema.Number,
  totalRunnerCount: Schema.Number,
  totalLockCount: Schema.Number,
});

type ClusterRunnerReadinessSnapshotDbRow = {
  readonly address: string;
  readonly hasRecentHealthyRunner: boolean;
  readonly heldLockCount: number;
  readonly totalRunnerCount: number;
  readonly totalLockCount: number;
};

const configuredRunnerAddress = Effect.gen(function* () {
  const host = yield* config.workflowsRunnerHost;
  const port = yield* config.workflowsRunnerPort;
  return `${host}:${port}`;
});

export const isCurrentClusterRunnerReady = Effect.gen(function* () {
  const { runners, locks, role } = yield* tables;
  const sql = yield* SqlClient.SqlClient;
  const address = yield* configuredRunnerAddress;
  const expectedShardLockCount = shardLockCountByRole[role];
  const [row] = yield* sql<ClusterReadinessRow>`
    SELECT EXISTS (
      SELECT 1
      FROM ${runners}
      WHERE ${runners}.address = ${address}
        AND ${runners}.healthy = TRUE
        AND ${runners}.last_heartbeat > NOW() - (${HEARTBEAT_WINDOW_SECONDS} * INTERVAL '1 second')
        AND EXISTS (
          SELECT 1
          FROM ${locks}
          WHERE ${locks}.address = ${address}
            AND ${locks}.acquired_at > NOW() - (${SHARD_LOCK_WINDOW_SECONDS} * INTERVAL '1 second')
        )
        AND (
          SELECT COUNT(*)
          FROM ${locks}
          WHERE ${locks}.address = ${address}
            AND ${locks}.acquired_at > NOW() - (${SHARD_LOCK_WINDOW_SECONDS} * INTERVAL '1 second')
        ) = ${expectedShardLockCount}
    ) AS ready
  `;
  return row?.ready === true;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to verify sheet-workflows runner readiness", cause).pipe(
      Effect.as(false),
    ),
  ),
  Effect.withSpan("sheet-workflows.runner.ready"),
);

export const isClusterRunnerFleetReady = Effect.gen(function* () {
  const { runners, locks } = yield* tables;
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<ClusterReadinessRow>`
    SELECT EXISTS (
      SELECT 1
      FROM ${runners} AS runner
      WHERE runner.healthy = TRUE
        AND runner.last_heartbeat > NOW() - (${HEARTBEAT_WINDOW_SECONDS} * INTERVAL '1 second')
        AND EXISTS (
          SELECT 1
          FROM ${locks}
          WHERE ${locks}.address = runner.address
            AND ${locks}.acquired_at > NOW() - (${SHARD_LOCK_WINDOW_SECONDS} * INTERVAL '1 second')
        )
        AND (
          SELECT COUNT(*)
          FROM ${locks}
          WHERE ${locks}.address = runner.address
            AND ${locks}.acquired_at > NOW() - (${SHARD_LOCK_WINDOW_SECONDS} * INTERVAL '1 second')
        ) = ${ORDINARY_SHARD_LOCK_COUNT}
    ) AS ready
  `;
  return row?.ready === true;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to verify sheet-workflows runner fleet readiness", cause).pipe(
      Effect.as(false),
    ),
  ),
  Effect.withSpan("sheet-workflows.runner.fleetReady"),
);

/** Browser workflows remain unaccepted until one compatible runner owns both browser groups. */
export const isBrowserRunnerFleetReady = Effect.gen(function* () {
  const { runners, locks } = yield* tables;
  const sql = yield* SqlClient.SqlClient;
  const browserCapabilityGroup = yield* browserRunnerCapabilityGroup;
  const browserActionShardPattern = `${screenshotShardGroups.browser}:%`;
  const [row] = yield* sql<ClusterReadinessRow>`
    SELECT EXISTS (
      SELECT 1
      FROM ${runners} AS runner
      WHERE runner.healthy = TRUE
        AND runner.last_heartbeat > NOW() - (${HEARTBEAT_WINDOW_SECONDS} * INTERVAL '1 second')
        AND (
          SELECT COUNT(*)
          FROM ${locks}
          WHERE ${locks}.address = runner.address
            AND ${locks}.shard_id LIKE ${browserActionShardPattern}
            AND ${locks}.acquired_at > NOW() - (${SHARD_LOCK_WINDOW_SECONDS} * INTERVAL '1 second')
        ) = ${BROWSER_SHARD_LOCK_COUNT}
        AND (
          SELECT COUNT(*)
          FROM ${locks}
          WHERE ${locks}.address = runner.address
            AND ${locks}.shard_id LIKE ${browserRunnerCapabilityShardPattern(browserCapabilityGroup)}
            AND ${locks}.acquired_at > NOW() - (${SHARD_LOCK_WINDOW_SECONDS} * INTERVAL '1 second')
        ) = ${BROWSER_SHARD_LOCK_COUNT}
    ) AS ready
  `;
  return row?.ready === true;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to verify browser workflow runner capability", cause).pipe(
      Effect.as(false),
    ),
  ),
  Effect.withSpan("sheet-workflows.browserRunner.ready"),
);

const isWorkflowProducerReady = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<ClusterReadinessRow>`SELECT TRUE AS ready`;
  return row?.ready === true;
}).pipe(Effect.withSpan("sheet-workflows.producer.ready"));

export const isWorkflowApiReady = Effect.gen(function* () {
  const { role } = yield* clusterSelection;
  if (role === "producer") {
    return yield* isWorkflowProducerReady;
  }
  if (role === "api") {
    return yield* isClusterRunnerFleetReady;
  }

  return yield* isCurrentClusterRunnerReady;
}).pipe(
  withClusterSelection,
  Effect.catchCause((cause) =>
    Effect.logWarning("Failed to verify sheet-workflows API readiness", cause).pipe(
      Effect.as(false),
    ),
  ),
  Effect.withSpan("sheet-workflows.api.ready"),
);

export const getClusterRunnerReadinessSnapshot = Effect.gen(function* () {
  const { runners, locks } = yield* tables;
  const sql = yield* SqlClient.SqlClient;
  const address = yield* configuredRunnerAddress;
  const [row] = yield* sql<ClusterRunnerReadinessSnapshotDbRow>`
    SELECT
      ${address} AS address,
      EXISTS (
        SELECT 1
        FROM ${runners}
        WHERE ${runners}.address = ${address}
          AND ${runners}.healthy = TRUE
          AND ${runners}.last_heartbeat > NOW() - (${HEARTBEAT_WINDOW_SECONDS} * INTERVAL '1 second')
      ) AS "hasRecentHealthyRunner",
      (
        SELECT COUNT(*)::int
        FROM ${locks}
        WHERE ${locks}.address = ${address}
      ) AS "heldLockCount",
      (
        SELECT COUNT(*)::int
        FROM ${runners}
      ) AS "totalRunnerCount",
      (
        SELECT COUNT(*)::int
        FROM ${locks}
      ) AS "totalLockCount"
  `;
  return yield* Schema.decodeUnknownEffect(ClusterRunnerReadinessSnapshotRowSchema)(row);
}).pipe(Effect.withSpan("sheet-workflows.runner.readinessSnapshot"));
