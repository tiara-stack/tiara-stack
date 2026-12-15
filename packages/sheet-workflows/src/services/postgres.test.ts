import { Duration, Redacted } from "effect";
import { expect, it } from "vitest";
import { workflowReconciliationObservationBudgetMillis } from "effect-zero-workflow/internal/deadline";
import { workflowPostgresPoolConfig } from "./postgres";

it("configures the PostgreSQL pool with the five-second observation budget", () => {
  const url = Redacted.make("synthetic-pool-input");
  const options = workflowPostgresPoolConfig(url);
  expect(options.url).toBe(url);
  expect(options.applicationName).toBe("sheet-workflows");
  expect(options.transformJson).toBe(true);
  expect(workflowReconciliationObservationBudgetMillis).toBe(5_000);
  if (options.connectTimeout === undefined) throw new Error("Missing pool timeout");

  expect(Duration.toMillis(Duration.fromInputUnsafe(options.connectTimeout))).toBe(
    workflowReconciliationObservationBudgetMillis,
  );
  expect(options.maxConnections).toBe(10);
});
