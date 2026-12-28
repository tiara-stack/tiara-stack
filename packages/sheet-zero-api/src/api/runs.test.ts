import type { Transaction } from "@rocicorp/zero";
import { Effect } from "effect";
import { describe, expect, it } from "@effect/vitest";
import type { WorkflowEnqueueRequest, WorkflowZeroContext } from "effect-zero-workflow";
import { api } from "../api";
import { internal, service } from "../internal";
import type { Schema as SheetZeroSchema } from "../schema";
import { serverMutators } from "../serverRegistries";
import { mutateWithWorkflow } from "./runs";

const context: WorkflowZeroContext = {
  principalId: "account-1",
  visibilityKey: "account:account-1",
};

const input: WorkflowEnqueueRequest = {
  runId: "invocation-1",
  workflowName: "example",
  definitionVersion: "v1",
  executionId: "execution-1",
  payload: { value: 1 },
  runAfter: Date.UTC(2026, 0, 2, 3, 4, 5),
};

const makeServerTx = (
  query: (sql: string, args: readonly unknown[]) => Promise<readonly unknown[]>,
) =>
  ({
    location: "server",
    dbTransaction: { query },
  }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Transaction<SheetZeroSchema> /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

describe("Sheet workflow Zero component installation", () => {
  it("mounts the stable public, service, and internal runs catalogs", () => {
    const publicReferences = Object.values(api).flatMap((group) => Object.values(group));

    expect(publicReferences.every((reference) => reference.visibility === "public")).toBe(true);
    expect(Object.keys(api.runs)).toEqual(["get", "list"]);
    expect(Object.keys(service.runs)).toEqual(["enqueueAsCaller"]);
    expect(Object.keys(internal.runs)).toEqual(["enqueue", "command", "sendEvent"]);
    expect(serverMutators.runs).toHaveProperty("enqueueAsCaller");
  });

  it.effect("binds authoritative workflow writes to the sheet_db tables", () =>
    Effect.gen(function* () {
      const statements: Array<{ readonly sql: string; readonly args: readonly unknown[] }> = [];
      let domainMutationExecuted = false;
      const tx = makeServerTx((sql, args) => {
        statements.push({ sql, args });
        return Promise.resolve(
          sql.includes("RETURNING run_id")
            ? [
                {
                  run_id: input.runId,
                  visibility_key: context.visibilityKey,
                  definition_matches: true,
                  payload_matches: true,
                  max_attempts_matches: true,
                  schedule_matches: true,
                },
              ]
            : [],
        );
      });

      yield* Effect.promise(() =>
        mutateWithWorkflow(tx, context, input, () => {
          domainMutationExecuted = true;
          return Promise.resolve();
        }),
      );

      expect(domainMutationExecuted).toBe(true);
      expect(statements[0]?.sql).toContain("INSERT INTO sheet_db_workflow_run");
      expect(statements[1]?.sql).toContain("INSERT INTO sheet_db_workflow_command");
    }),
  );

  it.effect("maps delegated callers to account visibility", () =>
    Effect.gen(function* () {
      const statements: Array<{ readonly args: readonly unknown[] }> = [];
      const tx = makeServerTx((sql, args) => {
        statements.push({ args });
        return Promise.resolve(
          sql.includes("RETURNING run_id")
            ? [
                {
                  run_id: input.runId,
                  visibility_key: "account:account-2",
                  definition_matches: true,
                  payload_matches: true,
                  max_attempts_matches: true,
                  schedule_matches: true,
                },
              ]
            : [],
        );
      });

      yield* Effect.promise(() =>
        service.runs.enqueueAsCaller.endpoint.mutator({
          args: {
            caller: { principalId: "account-2" },
            workflow: input,
          },
          ctx: {
            principalId: "sheet-workflows",
            visibilityKey: "service:sheet-workflows",
          },
          tx,
        }),
      );

      expect(statements[0]?.args[4]).toBe("account:account-2");
      expect(statements[0]?.args[5]).toBe('{"id":"account-2"}');
    }),
  );
});
import { workflowContractKey } from "effect-zero-workflow/contract";
import { SheetsDescribe, SheetsReadSnapshot } from "sheet-workflow-contracts";
it("keeps protected spreadsheet rows out of generic Zero get and list", () => {
  const ctx = context;
  const expected = [workflowContractKey(SheetsDescribe), workflowContractKey(SheetsReadSnapshot)];
  for (const query of [
    api.runs.get.endpoint.query({ args: { runId: "id" }, ctx }),
    api.runs.list.endpoint.query({ args: {}, ctx }),
  ]) {
    expect(query).toMatchObject({
      ast: {
        where: {
          type: "and",
          conditions: expect.arrayContaining([
            expect.objectContaining({
              left: { type: "column", name: "workflowName" },
              op: "NOT IN",
              right: { type: "literal", value: expected },
            }),
          ]),
        },
      },
    });
  }
});
