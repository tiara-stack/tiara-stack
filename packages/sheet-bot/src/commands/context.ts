import { Ix } from "dfx";
import { GuildsCache } from "dfx-discord-utils/discord/cache";
import { CommandHelper, InteractionResponse } from "dfx-discord-utils/utils";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Effect, Layer } from "effect";
import type { ConfigWorkspaceConversationRow } from "sheet-zero-api/rows";
import { cachesLayer } from "../discord/cache";
import { SheetWorkflowHttpClient, SheetZeroClient } from "../services";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";
import { requireSheetConfigurationManageAccess } from "./sheet";

type Room = Pick<
  ConfigWorkspaceConversationRow,
  "workspaceId" | "conversationId" | "running" | "name" | "checkinConversationId"
>;

const denied = "I couldn’t access that selection. Check your selection or permissions.";

const uniqueRunningRoom = (rows: readonly Room[], server: string, channel: string) => {
  const matches = rows.filter(
    (row) => row.workspaceId === server && row.running === true && row.conversationId === channel,
  );
  return matches.length === 1 ? matches[0] : undefined;
};

const roomDetails = (room: Room | undefined) =>
  room
    ? [
        `Inferred room: ${room.name?.trim() || "Unnamed room"}`,
        `Running channel: <#${room.conversationId}>`,
        `Check-in destination: <#${room.checkinConversationId ?? room.conversationId}>`,
      ]
    : [
        "Inferred room: Unresolved",
        "Running channel: Unresolved",
        "Check-in destination: Unresolved",
      ];

type Access = Parameters<typeof requireSheetConfigurationManageAccess>;

export const contextHandler = (reads: {
  readonly workflow: Access[0];
  readonly observe: Access[1];
  readonly serverName: (server: string) => Effect.Effect<string, unknown>;
  readonly conversations: (server: string) => Effect.Effect<ReadonlyArray<Room>, unknown>;
}) =>
  Effect.fn("context")(function* () {
    const response = yield* InteractionResponse;
    const interaction = yield* Ix.Interaction;
    yield* response.deferReply({ flags: MessageFlags.Ephemeral });
    const content = yield* Effect.gen(function* () {
      const server = interaction.guild_id;
      const channel = interaction.channel?.id;
      if (!server || !channel || !interaction.member?.user?.id) return denied;
      const checkAccess = requireSheetConfigurationManageAccess(
        reads.workflow,
        reads.observe,
        server,
      );
      yield* checkAccess;
      // A failed guild lookup may signal lost access. Recheck before showing routing details.
      const name = yield* reads
        .serverName(server)
        .pipe(Effect.catch(() => checkAccess.pipe(Effect.as(server))));
      const rows = yield* reads.conversations(server);
      return [
        `Invocation server: ${name}`,
        `Invocation channel: <#${channel}>`,
        ...roomDetails(uniqueRunningRoom(rows, server, channel)),
      ].join("\n");
    }).pipe(Effect.catch(() => Effect.succeed(denied)));
    yield* response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
  });

const makeContextCommand = Effect.gen(function* () {
  const workflow = yield* SheetWorkflowHttpClient;
  const guilds = yield* GuildsCache;
  const zero = yield* SheetZeroClient;
  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("context")
        .setDescription("Privately inspect this server, channel and room destinations")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(InteractionContextType.Guild),
    contextHandler({
      workflow,
      observe: zero.observeAuthorizationLoadWorkspaceCapabilities,
      serverName: (server) => guilds.get(server).pipe(Effect.map((guild) => guild.name)),
      conversations: zero.getWorkspaceConversations,
    }),
  );
});

export const contextCommandLayer = registerGlobalCommandLayer(makeContextCommand).pipe(
  Layer.provide(Layer.mergeAll(cachesLayer, SheetZeroClient.layer, SheetWorkflowHttpClient.layer)),
);
