import { Predicate, Schema } from "effect";
import { describe, expect, it } from "@effect/vitest";
import {
  SchedulesDeliverUserSchedule,
  SheetWorkflowContractCatalog,
  SheetWorkflowContracts,
  MembersKick,
  RoomOrdersNavigate,
  RoomOrdersPinTentative,
  RoomOrdersSend,
  ScreenshotsCaptureAndDeliver,
  SlotsOpen,
  TeamsDeliverList,
} from "./catalog";
import { SheetWorkflowAuthorizationPolicyMetadata } from "./policy";

const approvedIntentInventory = [
  "discord.loadProfile",
  "discord.loadWorkspaceChannels",
  "discord.loadWorkspaceRoles",
  "authorization.loadWorkspaceCapabilities",
  "sheets.verifyMetadata",
  "sheets.describe",
  "sheets.readSnapshot",
  "sheetConfiguration.importLegacy",
  "sheetConfiguration.saveDraft",
  "sheetConfiguration.editDraft",
  "sheetConfiguration.saveRevision",
  "sheetConfiguration.activate",
  "sheetConfiguration.rollback",
  "sheetConfiguration.discardDraft",
  "sheetConfiguration.scheduleTimeReferencePreview",
  "sheetConfiguration.scheduleTimeReferenceApply",
  "schedules.loadRooms",
  "schedules.loadWorkspace",
  "checkinMessages.load",
  "checkinMessages.save",
  "notifications.loadSupportedClients",
  "checkins.open",
  "checkins.testAuto",
  "checkins.respond",
  "roomOrders.create",
  "roomOrders.navigate",
  "roomOrders.send",
  "roomOrders.pinTentative",
  "slots.deliverList",
  "slots.publishButton",
  "slots.removeButton",
  "slots.refreshButton",
  "slots.open",
  "members.kick",
  "preferences.deliverStatus",
  "preferences.updateAndDeliver",
  "workspaces.deliverConfig",
  "workspaces.updateConfigAndDeliver",
  "workspaces.setMonitorRoleAndDeliver",
  "workspaces.deliverWelcome",
  "workspaces.featureFlags.setAndDeliver",
  "conversations.deliverConfig",
  "conversations.updateConfigAndDeliver",
  "conversations.setLockdown",
  "teams.deliverList",
  "schedules.deliverUserSchedule",
  "schedules.deliverChannelFillers",
  "screenshots.captureAndDeliver",
  "services.deliverStatus",
  "teamSubmissions.process",
  "teamSubmissions.decide",
  "announcements.deliverUpdate",
  "calculations.recalculateSheet",
] as const;

const expectedAuthorizationPolicyVersions: Readonly<Record<string, string>> = {
  "roomOrders.navigate": "2",
  "roomOrders.pinTentative": "2",
  "roomOrders.send": "2",
  "schedules.deliverUserSchedule": "2",
  "slots.open": "2",
  "screenshots.captureAndDeliver": "2",
  "teams.deliverList": "2",
};

describe("sheet Workflow Contract catalog", () => {
  it("is complete against the approved intent inventory", () => {
    expect(SheetWorkflowContractCatalog.map(({ identity }) => identity)).toEqual(
      approvedIntentInventory,
    );
    expect(new Set(SheetWorkflowContractCatalog.map(({ identity }) => identity)).size).toBe(
      approvedIntentInventory.length,
    );
  });

  it("publishes one explicit immutable versioned policy per intent", () => {
    const policyIdentities = SheetWorkflowContractCatalog.map(
      ({ authorizationPolicy }) => authorizationPolicy.policy,
    );

    for (const contract of SheetWorkflowContractCatalog) {
      expect(contract.wireVersion).toBe("1");
      expect(
        Schema.decodeUnknownSync(SheetWorkflowAuthorizationPolicyMetadata)(
          contract.authorizationPolicy,
        ),
      ).toEqual(contract.authorizationPolicy);
      expect(contract.authorizationPolicy.version).toBe(
        expectedAuthorizationPolicyVersions[contract.identity] ?? "1",
      );
      expect(contract.authorizationPolicy.policy).toBe(
        `sheet.workflow.${contract.identity}.invoke`,
      );
      expect(contract.authorizationPolicy.principalKinds.length).toBeGreaterThan(0);
      expect(contract.authorizationPolicy.revalidateBeforeEffects).toBe(true);
      expect(Object.isFrozen(contract)).toBe(true);
      expect(Object.isFrozen(contract.authorizationPolicy)).toBe(true);
      expect(Object.isFrozen(contract.authorizationPolicy.principalKinds)).toBe(true);
      expect(Object.isFrozen(contract.authorizationPolicy.requiredCapabilities)).toBe(true);
    }

    expect(new Set(policyIdentities).size).toBe(approvedIntentInventory.length);
  });

  it("reserves empty unruled workspace policies for capability discovery", () => {
    expect(
      SheetWorkflowContractCatalog.filter(
        ({ authorizationPolicy }) =>
          authorizationPolicy.resource === "workspace" &&
          authorizationPolicy.requiredCapabilities.length === 0 &&
          Predicate.isUndefined(authorizationPolicy.requiredAnyCapabilities) &&
          Predicate.isUndefined(authorizationPolicy.userRule),
      ).map(({ identity }) => identity),
    ).toEqual(["authorization.loadWorkspaceCapabilities"]);
  });

  it("publishes the same named target-user rule for team-list and user-schedule delivery", () => {
    for (const contract of [TeamsDeliverList, SchedulesDeliverUserSchedule]) {
      expect(contract.wireVersion).toBe("1");
      expect(contract.authorizationPolicy).toMatchObject({
        version: "2",
        principalKinds: ["user"],
        requiredCapabilities: [],
        resource: "workspace",
        resourceField: "workspaceId",
        targetUserField: "targetUserId",
        userRule: "target-user-or-workspace-monitor-or-application-owner",
        revalidateBeforeEffects: true,
      });
    }
  });

  it("publishes registered-message workspace membership for slot-open authorization", () => {
    expect(SlotsOpen.wireVersion).toBe("1");
    expect(SlotsOpen.authorizationPolicy).toMatchObject({
      version: "2",
      principalKinds: ["user"],
      requiredCapabilities: ["workspace.member"],
      resource: "message",
      resourceField: "messageId",
      revalidateBeforeEffects: true,
    });
  });

  it("publishes registered-message workspace monitor authorization for room-order navigation", () => {
    expect(RoomOrdersNavigate.wireVersion).toBe("1");
    expect(RoomOrdersNavigate.authorizationPolicy).toMatchObject({
      version: "2",
      principalKinds: ["user"],
      requiredCapabilities: ["workspace.monitor"],
      resource: "message",
      resourceField: "messageId",
      revalidateBeforeEffects: true,
    });
  });

  it("publishes registered-message workspace monitor authorization for room-order send", () => {
    expect(RoomOrdersSend.wireVersion).toBe("1");
    expect(RoomOrdersSend.authorizationPolicy).toMatchObject({
      version: "2",
      principalKinds: ["user"],
      requiredCapabilities: ["workspace.monitor"],
      resource: "message",
      resourceField: "messageId",
      revalidateBeforeEffects: true,
    });
  });

  it("publishes user-only registered-message monitor authorization for tentative pinning", () => {
    expect(RoomOrdersPinTentative.wireVersion).toBe("1");
    expect(RoomOrdersPinTentative.authorizationPolicy).toMatchObject({
      version: "2",
      principalKinds: ["user"],
      requiredCapabilities: ["workspace.monitor"],
      resource: "message",
      resourceField: "messageId",
      revalidateBeforeEffects: true,
    });
    expect(RoomOrdersPinTentative.authorizationPolicy).not.toHaveProperty("serviceRule");
  });

  it("publishes user-only workspace-monitor authorization for screenshot delivery", () => {
    expect(ScreenshotsCaptureAndDeliver.wireVersion).toBe("1");
    expect(ScreenshotsCaptureAndDeliver.authorizationPolicy).toMatchObject({
      version: "2",
      principalKinds: ["user"],
      requiredCapabilities: ["workspace.monitor"],
      resource: "workspace",
      resourceField: "workspaceId",
      revalidateBeforeEffects: true,
    });
  });

  it("keeps member cleanup wire-v1 compatible with autonomous invocations", () => {
    expect(
      Schema.decodeUnknownSync(MembersKick.input)({
        workspaceId: "workspace-1",
        conversationId: "conversation-1",
        hour: 4,
      }),
    ).toEqual({
      workspaceId: "workspace-1",
      conversationId: "conversation-1",
      hour: 4,
    });
    expect(
      Schema.decodeUnknownSync(MembersKick.input)({
        workspaceId: "workspace-1",
        responseReference: "response-1",
        conversationName: "alpha",
      }),
    ).toEqual({
      workspaceId: "workspace-1",
      responseReference: "response-1",
      conversationName: "alpha",
    });
  });

  it("exposes explicit grouped declarations without a generic name dispatcher", () => {
    expect(SheetWorkflowContracts.roomOrders.navigate.identity).toBe("roomOrders.navigate");
    expect(SheetWorkflowContracts.workspaces.featureFlags.setAndDeliver.identity).toBe(
      "workspaces.featureFlags.setAndDeliver",
    );
    expect(SheetWorkflowContracts.calculations.recalculateSheet.identity).toBe(
      "calculations.recalculateSheet",
    );
    expect(SheetWorkflowContracts).not.toHaveProperty("dispatch");
    expect(SheetWorkflowContracts).not.toHaveProperty("getByName");
  });

  it("groups exactly the contracts in the flat catalog", () => {
    const flattenIdentities = (node: object): ReadonlyArray<string> =>
      Object.values(node).flatMap((value) =>
        Predicate.hasProperty(value, "identity")
          ? [
              value.identity /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as string /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
            ]
          : flattenIdentities(
              value /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as object /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
            ),
      );

    expect([...flattenIdentities(SheetWorkflowContracts)].sort()).toEqual(
      SheetWorkflowContractCatalog.map(({ identity }) => identity).sort(),
    );
  });
});

it("preserves omitted discard baselines for v1 replay without defaulting them to null", () => {
  const contract = SheetWorkflowContracts.sheetConfiguration.discardDraft;
  expect(contract.wireVersion).toBe("1");
  const prior = { workspaceId: "workspace-1", expectedDraftVersion: 4 };
  for (const input of [
    prior,
    { ...prior, expectedBaselineDigest: null },
    { ...prior, expectedBaselineDigest: "digest" },
  ]) {
    const decoded = Schema.decodeUnknownSync(contract.input)(input);
    expect(Schema.encodeSync(contract.input)(decoded)).toStrictEqual(input);
  }
});
