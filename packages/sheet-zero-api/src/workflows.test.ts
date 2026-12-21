import { Effect, Option, Schema, Stream } from "effect";
import { describe, expect, it } from "@effect/vitest";
import { ZeroApiEndpoint } from "typhoon-zero/zeroApi";
import { InvocationId, workflowContractKey } from "effect-zero-workflow/contract";
import {
  AuthorizationLoadWorkspaceCapabilities,
  SchedulesLoadRooms,
  MembersKick,
  CheckinMessagesLoad,
  CheckinMessagesSave,
  SheetWorkflowContractCatalog,
} from "sheet-workflow-contracts";
import { workflowContractZeroGroupIdentifier } from "effect-zero-workflow/contract/transport";
import { zql } from "./schema";
import { serverMutators, serverQueries } from "./serverRegistries";
import { queries } from "./queries";
import {
  makeSheetWorkflowZeroObservationGroups,
  makeSheetWorkflowZeroClients,
  sheetWorkflowZeroObservationProcedureManifest,
  sheetWorkflowZeroProcedureManifest,
} from "./workflows";

describe("sheet Workflow Contract Zero clients", () => {
  it("publishes three explicit procedures per contract", () => {
    expect(sheetWorkflowZeroProcedureManifest).toHaveLength(
      SheetWorkflowContractCatalog.length * 3,
    );
    expect(new Set(sheetWorkflowZeroProcedureManifest).size).toBe(
      sheetWorkflowZeroProcedureManifest.length,
    );
  });

  it("preserves the typed contract tree without a generic dispatcher", () => {
    const clients = makeSheetWorkflowZeroClients({
      enqueue: () => Effect.void,
      get: () => Stream.succeed(Option.none()),
      list: () => Stream.succeed([]),
    });

    expect(clients.roomOrders.navigate).toHaveProperty("enqueue");
    expect(clients.workspaces.featureFlags.setAndDeliver).toHaveProperty("get");
    expect(clients).not.toHaveProperty("dispatch");
    expect(clients).not.toHaveProperty("getByName");
  });

  it("mounts the supported bot observations as read-only client/server pairs", () => {
    const groups = [
      workflowContractZeroGroupIdentifier(CheckinMessagesLoad),
      workflowContractZeroGroupIdentifier(CheckinMessagesSave),
      workflowContractZeroGroupIdentifier(AuthorizationLoadWorkspaceCapabilities),
      workflowContractZeroGroupIdentifier(SchedulesLoadRooms),
      workflowContractZeroGroupIdentifier(MembersKick),
    ];

    const clientQueries =
      queries as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
        string,
        Record<string, unknown>
      > /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

    const mountedServerQueries =
      serverQueries as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
        string,
        Record<string, unknown>
      > /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

    const mountedServerMutators =
      serverMutators as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
        string,
        unknown
      > /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

    expect(sheetWorkflowZeroObservationProcedureManifest).toEqual(
      groups.flatMap((group) => [`${group}.get`, `${group}.list`]),
    );
    for (const group of groups) {
      expect(Object.keys(clientQueries[group]!).filter((name) => name !== "~")).toEqual([
        "get",
        "list",
      ]);
      expect(Object.keys(mountedServerQueries[group]!).filter((name) => name !== "~")).toEqual([
        "get",
        "list",
      ]);
      expect(mountedServerMutators[group]).toBeUndefined();
    }
  });

  it("builds the mounted query from the contract and authenticated owner", () => {
    const calls: Array<readonly unknown[]> = [];

    const query = {
      where: (field: string, operator: string, value: unknown) => {
        calls.push(["where", field, operator, value]);
        return query;
      },
      one: () => {
        calls.push(["one"]);
        return query;
      },
    } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof zql.workflowRun /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
    Object.assign(query, { orderBy: () => query, limit: () => query });
    for (const contract of [CheckinMessagesLoad, MembersKick]) {
      calls.length = 0;
      const group = makeSheetWorkflowZeroObservationGroups(query).find(
        (candidate) => candidate.identifier === workflowContractZeroGroupIdentifier(contract),
      );
      const get = group?.endpoints.get;
      if (get === undefined || !ZeroApiEndpoint.isKind("query")(get)) {
        throw new Error("Workflow observation query is not mounted");
      }
      const invocationId = Schema.decodeUnknownSync(InvocationId)(
        "123e4567-e89b-42d3-a456-426614174000",
      );

      get.query({
        args: {
          invocationId,
          contractIdentity: contract.identity,
          wireVersion: contract.wireVersion,
        },
        ctx: { ownerKey: "user:auth-user-1" },
      });

      expect(calls).toEqual([
        ["where", "runId", "=", invocationId],
        ["where", "workflowName", "=", workflowContractKey(contract)],
        ["where", "visibilityKey", "=", "user:auth-user-1"],
        ["one"],
      ]);
      const list = group?.endpoints.list;
      if (list === undefined || !ZeroApiEndpoint.isKind("query")(list))
        throw new Error("Missing observation list");
      calls.length = 0;
      list.query({ args: { limit: 10 }, ctx: { ownerKey: "user:auth-user-2" } });
      expect(calls).toEqual([
        ["where", "workflowName", "=", workflowContractKey(contract)],
        ["where", "visibilityKey", "=", "user:auth-user-2"],
      ]);
    }
  });
});
