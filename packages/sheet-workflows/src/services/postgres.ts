import { PgClient } from "@effect/sql-pg";
import type { PgPoolConfig } from "@effect/sql-pg/PgClient";
import { Duration, Effect, Layer } from "effect";
import { workflowReconciliationObservationBudgetMillis } from "effect-zero-workflow/internal/deadline";
import { config } from "@/config";

export const workflowPostgresPoolConfig = (url: PgPoolConfig["url"]): PgPoolConfig => ({
  url,
  applicationName: "sheet-workflows",
  maxConnections: 10,
  connectTimeout: Duration.millis(workflowReconciliationObservationBudgetMillis),
  transformJson: true,
});

export const postgresSqlLayer = Layer.unwrap(
  Effect.gen(function* () {
    const url = yield* config.postgresUrl;
    return PgClient.layer(workflowPostgresPoolConfig(url));
  }),
);
