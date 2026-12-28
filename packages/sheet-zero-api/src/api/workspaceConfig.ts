import {
  RoomAssignment,
  clearsRoomSettings,
  fitsRoomName,
  matchesRoomSnapshot,
  sameRoomSettings,
} from "sheet-workflow-contracts";
import { Option, Predicate, Schema } from "effect";
import { ZeroApiEndpoint, ZeroApiGroup } from "typhoon-zero/zeroApi";
import { makeArgumentError } from "typhoon-core/error";
import {
  type ConfigWorkspaceConversationRow,
  TeamSubmissionRemovedRowStrategy,
  TeamSubmissionWriteMode,
} from "../rows";
import { zeroTableAccess } from "../accessors";
import { activeRecord, preserveOmitted } from "../timestamps";
import type { SheetZeroApiSuccessSchemas } from "./successSchemas";

// Clearing a legacy binding would allow replacement through initial setup.
const clearMessage =
  "Clearing a spreadsheet binding is unsupported. Omit sheetId to keep the current binding.";
const retainedSheetId = (
  requested: string | null | undefined,
  current: string | null | undefined,
) => {
  if (requested === null) throw makeArgumentError(clearMessage);
  if (requested !== undefined && requested !== (current ?? null))
    throw makeArgumentError(
      "Use /sheet connect for initial setup. Replacement is unavailable until mapping review is supported.",
    );
  return current ?? null;
};

const ConversationUpdate = Schema.Struct({
  workspaceId: Schema.String,
  expectedRoom: Schema.optional(Schema.NullOr(RoomAssignment)),
  moveInvocationId: Schema.optional(Schema.NonEmptyString),
  conversationId: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  running: Schema.optional(Schema.NullOr(Schema.Boolean)),
  roleId: Schema.optional(Schema.NullOr(Schema.String)),
  checkinConversationId: Schema.optional(Schema.NullOr(Schema.String)),
});
type ConversationUpdate = typeof ConversationUpdate.Type;

const roomMove = (
  { expectedRoom, conversationId, moveInvocationId }: ConversationUpdate,
  existing: ConfigWorkspaceConversationRow | undefined,
) => {
  // Guarded writes advance the assignment identity. Legacy patches preserve it.
  const previousId = existing?.moveInvocationId ?? null;
  if (expectedRoom === undefined) return { sourceId: undefined, moveInvocationId: previousId };
  if (!expectedRoom || expectedRoom.conversationId === conversationId) {
    return {
      sourceId: undefined,
      moveInvocationId: moveInvocationId ?? previousId,
    };
  }
  if (!moveInvocationId) throw makeArgumentError("Moving a room requires a workflow invocation");
  return { sourceId: expectedRoom.conversationId, moveInvocationId };
};

const validRoomName = (args: ConversationUpdate, expected: RoomAssignment | null) => {
  if (!expected)
    return Predicate.isString(args.name) && Boolean(args.name.trim()) && fitsRoomName(args.name);
  if (args.name !== expected.name) return false;
  return (
    Boolean(args.name?.trim()) ||
    (args.conversationId === expected.conversationId && clearsRoomSettings(args))
  );
};

const requestedAssignment = (args: ConversationUpdate): RoomAssignment => {
  const expected = args.expectedRoom;
  return {
    conversationId: args.conversationId,
    name: args.name ?? null,
    running: preserveOmitted(args.running, expected?.running) ?? null,
    roleId: preserveOmitted(args.roleId, expected?.roleId) ?? null,
    checkinConversationId:
      preserveOmitted(args.checkinConversationId, expected?.checkinConversationId) ?? null,
  };
};

const matchesRetiredSource = (
  source: ConfigWorkspaceConversationRow | undefined,
  expected: RoomAssignment,
  id: string,
) =>
  source?.moveInvocationId === id &&
  source.deletedAt !== null &&
  sameRoomSettings(source, { ...expected, name: null });

// A write can commit before its workflow activity records success. Match the
// invocation and the entire resulting assignment, including omitted fields.
type AssignmentCheck = {
  readonly args: ConversationUpdate;
  readonly source: ConfigWorkspaceConversationRow | undefined;
  readonly destination: ConfigWorkspaceConversationRow | undefined;
};
const completedAssignment = ({ args, source, destination }: AssignmentCheck) => {
  const id = args.moveInvocationId;
  if (!id || destination?.moveInvocationId !== id) return false;
  if (!sameRoomSettings(destination, requestedAssignment(args))) return false;
  const expected = args.expectedRoom;
  if (!expected || expected.conversationId === destination.conversationId) return true;
  return matchesRetiredSource(source, expected, id);
};

const matchesSource = (
  source: ConfigWorkspaceConversationRow | undefined,
  expected: RoomAssignment,
) => {
  const active = activeRecord(source);
  return active !== undefined && matchesRoomSnapshot(active, expected);
};

const validateAssignment = (check: AssignmentCheck) => {
  const { args, source, destination } = check;
  const expected = args.expectedRoom;
  if (expected === undefined) return "write";
  if (!validRoomName(args, expected)) throw makeArgumentError("Choose the original room name");
  if (completedAssignment(check)) return "replay";
  if (destination && destination.conversationId !== expected?.conversationId) {
    throw makeArgumentError("The destination channel is already configured");
  }
  if (expected && !matchesSource(source, expected))
    throw makeArgumentError("The selected room has changed");
  return "write";
};

const updateAnnouncementDeliveryPendingConversationId = "__pending_update_announcement_delivery__";
const updateAnnouncementDeliveryClaimLeaseMs = 5 * 60 * 1000;

const hasActiveDelivery = <
  T extends {
    readonly deletedAt: unknown;
    readonly conversationId: string;
    readonly deliveredAt: Date | number;
  },
>(
  delivery: T | null | undefined,
  now: number,
) =>
  Option.match(Option.fromNullishOr(delivery), {
    onNone: () => false,
    onSome: (value) =>
      Predicate.isNullish(value.deletedAt) &&
      (value.conversationId !== updateAnnouncementDeliveryPendingConversationId ||
        new Date(value.deliveredAt).getTime() + updateAnnouncementDeliveryClaimLeaseMs > now),
  });

const hasDeletedDelivery = <T extends { readonly deletedAt: unknown }>(
  delivery: T | null | undefined,
) =>
  Option.match(Option.fromNullishOr(delivery), {
    onNone: () => false,
    onSome: (value) => Predicate.isNotNullish(value.deletedAt),
  });

const matchesPendingDeliveryClaim = <
  T extends {
    readonly deletedAt: unknown;
    readonly conversationId: string;
    readonly messageId: string;
  },
>(
  delivery: T | null | undefined,
  claimToken: string,
) =>
  Option.match(Option.fromNullishOr(delivery), {
    onNone: () => false,
    onSome: (value) =>
      [
        Predicate.isNullish(value.deletedAt),
        value.conversationId === updateAnnouncementDeliveryPendingConversationId,
        value.messageId === claimToken,
      ].every(Predicate.isTruthy),
  });

const withRunningFilter = <
  Query extends {
    where: (column: "running", operator: "=", value: boolean) => Query;
  },
>(
  query: Query,
  running: boolean | undefined,
) => (Predicate.isUndefined(running) ? query : query.where("running", "=", running));

const upsertRevivingSoftDeleted = async <Value>({
  insert,
  isDeleted,
  remove,
  upsert,
  value,
}: {
  readonly isDeleted: boolean;
  readonly remove: () => Promise<unknown>;
  readonly insert: (value: Value) => Promise<unknown>;
  readonly upsert: (value: Value) => Promise<unknown>;
  readonly value: Value;
}) => {
  if (isDeleted) {
    await remove();
    await insert(value);
    return;
  }
  await upsert(value);
};

export const makeWorkspaceConfigGroup = <const SuccessSchemas extends SheetZeroApiSuccessSchemas>(
  success: SuccessSchemas,
) =>
  ZeroApiGroup.make("workspaceConfig").add(
    ZeroApiEndpoint.query("getAutoCheckinWorkspaces", {
      request: Schema.Struct({}),
      success: success.workspaceConfig.getAutoCheckinWorkspaces,
      query: () =>
        zeroTableAccess.configWorkspace.listActiveWhere(
          zeroTableAccess.configWorkspace.table.where("autoCheckin", "=", true),
        ),
    }),
    ZeroApiEndpoint.query("getWorkspaceConfigByWorkspaceId", {
      request: Schema.Struct({ workspaceId: Schema.String }),
      success: success.workspaceConfig.getWorkspaceConfigByWorkspaceId,
      query: ({ args: { workspaceId } }) =>
        zeroTableAccess.configWorkspace.getActiveByPrimaryKey(
          zeroTableAccess.configWorkspace.table,
          {
            workspaceId,
          },
        ),
    }),
    ZeroApiEndpoint.query("getWorkspaceMonitorRoles", {
      request: Schema.Struct({ workspaceId: Schema.String }),
      success: success.workspaceConfig.getWorkspaceMonitorRoles,
      query: ({ args: { workspaceId } }) =>
        zeroTableAccess.configWorkspaceMonitorRole.listActiveWhere(
          zeroTableAccess.configWorkspaceMonitorRole.table.where("workspaceId", "=", workspaceId),
        ),
    }),
    ZeroApiEndpoint.query("getWorkspaceFeatureFlags", {
      request: Schema.Struct({ workspaceId: Schema.String }),
      success: success.workspaceConfig.getWorkspaceFeatureFlags,
      query: ({ args: { workspaceId } }) =>
        zeroTableAccess.configWorkspaceFeatureFlag.listActiveWhere(
          zeroTableAccess.configWorkspaceFeatureFlag.table.where("workspaceId", "=", workspaceId),
        ),
    }),
    ZeroApiEndpoint.query("getWorkspacesForFeatureFlag", {
      request: Schema.Struct({ flagName: Schema.String }),
      success: success.workspaceConfig.getWorkspacesForFeatureFlag,
      query: ({ args: { flagName } }) =>
        zeroTableAccess.configWorkspaceFeatureFlag.listActiveWhere(
          zeroTableAccess.configWorkspaceFeatureFlag.table.where("flagName", "=", flagName),
        ),
    }),
    ZeroApiEndpoint.query("getWorkspaceFeatureFlag", {
      request: Schema.Struct({ workspaceId: Schema.String, flagName: Schema.String }),
      success: success.workspaceConfig.getWorkspaceFeatureFlag,
      query: ({ args: { workspaceId, flagName } }) =>
        zeroTableAccess.configWorkspaceFeatureFlag.getActiveByPrimaryKey(
          zeroTableAccess.configWorkspaceFeatureFlag.table,
          { workspaceId, flagName },
        ),
    }),
    ZeroApiEndpoint.query("getWorkspaceUpdateAnnouncementDelivery", {
      request: Schema.Struct({ workspaceId: Schema.String, announcementId: Schema.String }),
      success: success.workspaceConfig.getWorkspaceUpdateAnnouncementDelivery,
      query: ({ args: { workspaceId, announcementId } }) =>
        zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.getActiveByPrimaryKey(
          zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.table,
          { workspaceId, announcementId },
        ),
    }),
    ZeroApiEndpoint.query("getWorkspaceConversations", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        running: Schema.optional(Schema.Boolean),
      }),
      success: success.workspaceConfig.getWorkspaceConversations,
      query: ({ args: { workspaceId, running } }) => {
        const query = zeroTableAccess.configWorkspaceConversation.listActiveWhere(
          zeroTableAccess.configWorkspaceConversation.table.where("workspaceId", "=", workspaceId),
        );

        return withRunningFilter(query, running);
      },
    }),
    ZeroApiEndpoint.query("getWorkspaceConversationById", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        conversationId: Schema.String,
        running: Schema.optional(Schema.Boolean),
      }),
      success: success.workspaceConfig.getWorkspaceConversationById,
      query: ({ args: { workspaceId, conversationId, running } }) => {
        const query = zeroTableAccess.configWorkspaceConversation.listActiveWhere(
          zeroTableAccess.configWorkspaceConversation.table
            .where("workspaceId", "=", workspaceId)
            .where("conversationId", "=", conversationId),
        );

        return withRunningFilter(query, running).one();
      },
    }),
    ZeroApiEndpoint.query("getWorkspaceConversationByName", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        conversationName: Schema.String,
        running: Schema.optional(Schema.Boolean),
      }),
      success: success.workspaceConfig.getWorkspaceConversationByName,
      query: ({ args: { workspaceId, conversationName, running } }) => {
        const query = zeroTableAccess.configWorkspaceConversation.listActiveWhere(
          zeroTableAccess.configWorkspaceConversation.table
            .where("workspaceId", "=", workspaceId)
            .where("name", "=", conversationName),
        );

        return withRunningFilter(query, running).one();
      },
    }),
    ZeroApiEndpoint.query("getTeamSubmissionChannelByConversationId", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        conversationId: Schema.String,
      }),
      success: success.workspaceConfig.getTeamSubmissionChannelByConversationId,
      query: ({ args: { workspaceId, conversationId } }) =>
        zeroTableAccess.configWorkspaceTeamSubmissionChannel.getActiveByPrimaryKey(
          zeroTableAccess.configWorkspaceTeamSubmissionChannel.table,
          { workspaceId, conversationId },
        ),
    }),
    ZeroApiEndpoint.query("getTeamSubmissionChannelsForWorkspace", {
      request: Schema.Struct({ workspaceId: Schema.String }),
      success: success.workspaceConfig.getTeamSubmissionChannelsForWorkspace,
      query: ({ args: { workspaceId } }) =>
        zeroTableAccess.configWorkspaceTeamSubmissionChannel.listActiveWhere(
          zeroTableAccess.configWorkspaceTeamSubmissionChannel.table.where(
            "workspaceId",
            "=",
            workspaceId,
          ),
        ),
    }),
    ZeroApiEndpoint.mutator("upsertWorkspaceConfig", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        sheetId: Schema.optional(Schema.String).annotate({ message: clearMessage }),
        autoCheckin: Schema.optional(Schema.NullOr(Schema.Boolean)),
        monitorConversationId: Schema.optional(Schema.NullOr(Schema.String)),
        announcementConversationId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
      mutator: async ({ tx, args }) => {
        const existingConfigWorkspace = await tx.run(
          zeroTableAccess.configWorkspace.table.where("workspaceId", "=", args.workspaceId).one(),
        );
        const activeExistingConfigWorkspace = activeRecord(existingConfigWorkspace);
        const monitorConversationId = preserveOmitted(
          args.monitorConversationId,
          activeExistingConfigWorkspace?.monitorConversationId,
        );
        const announcementConversationId = preserveOmitted(
          args.announcementConversationId,
          activeExistingConfigWorkspace?.announcementConversationId,
        );
        if (Predicate.isString(monitorConversationId)) {
          const configuredConversation = activeRecord(
            await tx.run(
              zeroTableAccess.configWorkspaceConversation.table
                .where("workspaceId", "=", args.workspaceId)
                .where("conversationId", "=", monitorConversationId)
                .one(),
            ),
          );
          if (configuredConversation?.running === true) {
            throw makeArgumentError("The monitor channel cannot be a registered running channel");
          }
        }

        await tx.mutate.configWorkspace.upsert(
          zeroTableAccess.configWorkspace.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              sheetId: retainedSheetId(args.sheetId, activeExistingConfigWorkspace?.sheetId),
              autoCheckin: preserveOmitted(
                args.autoCheckin,
                activeExistingConfigWorkspace?.autoCheckin,
              ),
              monitorConversationId,
              announcementConversationId,
              deletedAt: null,
            },
            activeExistingConfigWorkspace,
          ),
        );
      },
    }),
    ZeroApiEndpoint.mutator("addWorkspaceMonitorRole", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        roleId: Schema.String,
      }),
      mutator: async ({ tx, args }) => {
        const existingRole = await tx.run(
          zeroTableAccess.configWorkspaceMonitorRole.table
            .where("workspaceId", "=", args.workspaceId)
            .where("roleId", "=", args.roleId)
            .one(),
        );

        await tx.mutate.configWorkspaceMonitorRole.upsert(
          zeroTableAccess.configWorkspaceMonitorRole.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              roleId: args.roleId,
              deletedAt: null,
            },
            existingRole,
          ),
        );
      },
    }),
    ZeroApiEndpoint.mutator("removeWorkspaceMonitorRole", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        roleId: Schema.String,
      }),
      mutator: async ({ tx, args }) =>
        await tx.mutate.configWorkspaceMonitorRole.update(
          zeroTableAccess.configWorkspaceMonitorRole.softDeleteByPrimaryKey({
            workspaceId: args.workspaceId,
            roleId: args.roleId,
          }),
        ),
    }),
    ZeroApiEndpoint.mutator("addWorkspaceFeatureFlag", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        flagName: Schema.String,
      }),
      mutator: async ({ tx, args }) => {
        const existingFlag = await tx.run(
          zeroTableAccess.configWorkspaceFeatureFlag.table
            .where("workspaceId", "=", args.workspaceId)
            .where("flagName", "=", args.flagName)
            .one(),
        );

        const value = zeroTableAccess.configWorkspaceFeatureFlag.upsertWithTimestamps(
          {
            workspaceId: args.workspaceId,
            flagName: args.flagName,
          },
          existingFlag,
        );

        await upsertRevivingSoftDeleted({
          isDeleted: Predicate.isNotNullish(existingFlag?.deletedAt),
          remove: () =>
            tx.mutate.configWorkspaceFeatureFlag.delete({
              workspaceId: args.workspaceId,
              flagName: args.flagName,
            }),
          insert: (insertValue) => tx.mutate.configWorkspaceFeatureFlag.insert(insertValue),
          upsert: (upsertValue) => tx.mutate.configWorkspaceFeatureFlag.upsert(upsertValue),
          value,
        });
      },
    }),
    ZeroApiEndpoint.mutator("removeWorkspaceFeatureFlag", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        flagName: Schema.String,
      }),
      mutator: async ({ tx, args }) =>
        await tx.mutate.configWorkspaceFeatureFlag.update(
          zeroTableAccess.configWorkspaceFeatureFlag.softDeleteByPrimaryKey({
            workspaceId: args.workspaceId,
            flagName: args.flagName,
          }),
        ),
    }),
    ZeroApiEndpoint.mutator("recordWorkspaceUpdateAnnouncementDelivery", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        announcementId: Schema.String,
        publishedAt: Schema.Number,
        deliveredAt: Schema.Number,
        conversationId: Schema.String,
        messageId: Schema.String,
        claimToken: Schema.String,
      }),
      mutator: async ({ tx, args }) => {
        const existingDelivery = await tx.run(
          zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.table
            .where("workspaceId", "=", args.workspaceId)
            .where("announcementId", "=", args.announcementId)
            .one(),
        );

        if (!matchesPendingDeliveryClaim(existingDelivery, args.claimToken)) {
          return undefined;
        }

        await tx.mutate.configWorkspaceUpdateAnnouncementDelivery.upsert(
          zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              announcementId: args.announcementId,
              publishedAt: args.publishedAt,
              deliveredAt: args.deliveredAt,
              conversationId: args.conversationId,
              messageId: args.messageId,
              deletedAt: null,
            },
            existingDelivery,
          ),
        );
      },
    }),
    ZeroApiEndpoint.mutator("claimWorkspaceUpdateAnnouncementDelivery", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        announcementId: Schema.String,
        publishedAt: Schema.Number,
        claimToken: Schema.String,
      }),
      mutator: async ({ tx, args }) => {
        const existingDelivery = await tx.run(
          zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.table
            .where("workspaceId", "=", args.workspaceId)
            .where("announcementId", "=", args.announcementId)
            .one(),
        );

        if (hasActiveDelivery(existingDelivery, Date.now())) {
          return;
        }

        const value =
          zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              announcementId: args.announcementId,
              publishedAt: args.publishedAt,
              deliveredAt: Date.now(),
              conversationId: updateAnnouncementDeliveryPendingConversationId,
              messageId: args.claimToken,
              deletedAt: null,
            },
            existingDelivery,
          );

        await upsertRevivingSoftDeleted({
          isDeleted: hasDeletedDelivery(existingDelivery),
          remove: () =>
            tx.mutate.configWorkspaceUpdateAnnouncementDelivery.delete({
              workspaceId: args.workspaceId,
              announcementId: args.announcementId,
            }),
          insert: (insertValue) =>
            tx.mutate.configWorkspaceUpdateAnnouncementDelivery.insert(insertValue),
          upsert: (upsertValue) =>
            tx.mutate.configWorkspaceUpdateAnnouncementDelivery.upsert(upsertValue),
          value,
        });
      },
    }),
    ZeroApiEndpoint.mutator("releaseWorkspaceUpdateAnnouncementDeliveryClaim", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        announcementId: Schema.String,
        claimToken: Schema.String,
      }),
      mutator: async ({ tx, args }) => {
        const existingDelivery = await tx.run(
          zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.table
            .where("workspaceId", "=", args.workspaceId)
            .where("announcementId", "=", args.announcementId)
            .one(),
        );

        if (matchesPendingDeliveryClaim(existingDelivery, args.claimToken)) {
          await tx.mutate.configWorkspaceUpdateAnnouncementDelivery.update(
            zeroTableAccess.configWorkspaceUpdateAnnouncementDelivery.softDeleteByPrimaryKey({
              workspaceId: args.workspaceId,
              announcementId: args.announcementId,
            }),
          );
        }
      },
    }),
    ZeroApiEndpoint.mutator("upsertWorkspaceConversationConfig", {
      request: ConversationUpdate,
      mutator: async ({ tx, args }) => {
        const existingConversation = await tx.run(
          zeroTableAccess.configWorkspaceConversation.table
            .where("workspaceId", "=", args.workspaceId)
            .where("conversationId", "=", args.conversationId)
            .one(),
        );
        const activeExistingConversation = activeRecord(existingConversation);
        // undefined preserves legacy channel patches. null means create on an unmapped channel.
        const { sourceId, moveInvocationId } = roomMove(args, existingConversation);
        const selected =
          sourceId !== undefined
            ? await tx.run(
                zeroTableAccess.configWorkspaceConversation.table
                  .where("workspaceId", "=", args.workspaceId)
                  .where("conversationId", "=", sourceId)
                  .one(),
              )
            : existingConversation;
        if (
          validateAssignment({
            args,
            source: selected,
            destination: activeExistingConversation,
          }) === "replay"
        )
          return;
        const source = activeRecord(selected);
        const existingValues = source ?? {
          name: undefined,
          running: undefined,
          roleId: undefined,
          checkinConversationId: undefined,
        };
        const running = preserveOmitted(args.running, existingValues.running);
        if (running === true) {
          const workspaceConfig = activeRecord(
            await tx.run(
              zeroTableAccess.configWorkspace.table
                .where("workspaceId", "=", args.workspaceId)
                .one(),
            ),
          );
          if (workspaceConfig?.monitorConversationId === args.conversationId) {
            throw makeArgumentError("The monitor channel cannot be a registered running channel");
          }
        }

        if (sourceId !== undefined) {
          // Release the unique workspace/name key in the same transaction as the new assignment.
          await tx.mutate.configWorkspaceConversation.update({
            ...zeroTableAccess.configWorkspaceConversation.softDeleteByPrimaryKey({
              workspaceId: args.workspaceId,
              conversationId: sourceId,
            }),
            name: null,
            moveInvocationId,
          });
        }
        await tx.mutate.configWorkspaceConversation.upsert(
          zeroTableAccess.configWorkspaceConversation.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              conversationId: args.conversationId,
              moveInvocationId,
              name: preserveOmitted(args.name, existingValues.name),
              running,
              roleId: preserveOmitted(args.roleId, existingValues.roleId),
              checkinConversationId: preserveOmitted(
                args.checkinConversationId,
                existingValues.checkinConversationId,
              ),
              deletedAt: null,
            },
            source,
          ),
        );
      },
    }),
    ZeroApiEndpoint.mutator("upsertTeamSubmissionChannel", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        conversationId: Schema.String,
        destinationTeamConfigName: Schema.optional(Schema.NullOr(Schema.String)),
        writeMode: TeamSubmissionWriteMode,
        removedRowStrategy: TeamSubmissionRemovedRowStrategy,
        requireValidOshi: Schema.optional(Schema.Boolean),
      }),
      mutator: async ({ tx, args }) => {
        const existingChannel = await tx.run(
          zeroTableAccess.configWorkspaceTeamSubmissionChannel.table
            .where("workspaceId", "=", args.workspaceId)
            .where("conversationId", "=", args.conversationId)
            .one(),
        );
        const activeExistingChannel = activeRecord(existingChannel);

        await tx.mutate.configWorkspaceTeamSubmissionChannel.upsert(
          zeroTableAccess.configWorkspaceTeamSubmissionChannel.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              conversationId: args.conversationId,
              destinationTeamConfigName: preserveOmitted(
                args.destinationTeamConfigName,
                activeExistingChannel?.destinationTeamConfigName,
              ),
              writeMode: args.writeMode,
              removedRowStrategy: args.removedRowStrategy,
              requireValidOshi:
                preserveOmitted(args.requireValidOshi, activeExistingChannel?.requireValidOshi) ??
                false,
              deletedAt: null,
            },
            activeExistingChannel,
          ),
        );
      },
    }),
    ZeroApiEndpoint.mutator("removeTeamSubmissionChannel", {
      request: Schema.Struct({
        workspaceId: Schema.String,
        conversationId: Schema.String,
      }),
      mutator: async ({ tx, args }) =>
        await tx.mutate.configWorkspaceTeamSubmissionChannel.update(
          zeroTableAccess.configWorkspaceTeamSubmissionChannel.softDeleteByPrimaryKey({
            workspaceId: args.workspaceId,
            conversationId: args.conversationId,
          }),
        ),
    }),
  );

export type WorkspaceConfigGroup<SuccessSchemas extends SheetZeroApiSuccessSchemas> = ReturnType<
  typeof makeWorkspaceConfigGroup<SuccessSchemas>
>;
