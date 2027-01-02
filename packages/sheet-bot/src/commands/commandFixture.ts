import { Data } from "effect";
import type { APIChatInputApplicationCommandInteraction } from "dfx/types";
import {
  ApplicationCommandType,
  ChannelType,
  GuildMemberFlags,
  InteractionType,
  Locale,
} from "discord-api-types/v10";
export const interaction = (
  channelId: string,
  userId: string,
  name = "context",
): APIChatInputApplicationCommandInteraction => ({
  id: "123456789012345678",
  application_id: "application-1",
  type: InteractionType.ApplicationCommand,
  data: { id: "command-1", name, type: ApplicationCommandType.ChatInput },
  guild_id: "100",
  member: {
    user: {
      id: userId,
      username: "monitor",
      discriminator: "0001",
      global_name: null,
      avatar: null,
    },
    roles: [],
    permissions: "0",
    joined_at: null,
    flags: GuildMemberFlags.CompletedOnboarding,
    deaf: false,
    mute: false,
  },
  channel_id: channelId,
  channel: { id: channelId, type: ChannelType.GuildText },
  token: "interaction-token",
  version: 1,
  app_permissions: "0",
  locale: Locale.EnglishUS,
  entitlements: [],
  authorizing_integration_owners: {},
  attachment_size_limit: 8_000_000,
});

export const selectionDenied =
  "I couldn’t access that selection. Check your selection or permissions.";
export class Unauthorized extends Data.TaggedError("WorkflowInvocationUnauthorized")<{
  message: string;
}> {}
