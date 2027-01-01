import { CommandHelper, InteractionResponse } from "dfx-discord-utils/utils";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Effect } from "effect";
import { config } from "../config";
import { commandMigrationUrl } from "../utils/documentation";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";

export const helpHandler = Effect.fn("help")(function* (base: URL) {
  const response = yield* InteractionResponse;
  yield* response.deferReply({ flags: MessageFlags.Ephemeral });
  yield* response.editReply({
    payload: {
      allowed_mentions: { parse: [] },
      content: [
        "**Find your target** · /context shows the current server, channel and room privately. Choose a server in DMs. Switching servers clears the room. Only one matching running channel selects a room automatically. A check-in destination alone never does.",
        "**Look up an event** · /schedule list → /schedule day:2 (defaults to you), /fillers list → /fillers and /screenshot are private. /slot list defaults to private. Only monitors can share slots here with /slot list day:2 visibility:public in the same server. Use /team for saved teams.",
        "**Run a room** · /checkin manual → /checkin send to the configured destination. Use /checkin edit for one hour, /checkin test for a local test, /room_order manual → /order for room order. Use /kick to review lockdown role cleanup. /slot post puts a button here.",
        "**Manage settings** · /server status, /room status and /lockdown setup. Use /dm checkin or /dm monitor with status, enable or disable. Choose delivery with /dm client.",
        "**Manage sheets privately** · Start with /sheet status or /sheet connect. /sheet edit previews without saving. Use /sheet edit save_to_draft:… with the latest private preview number in the same channel within five minutes. Then /sheet check → /sheet review action:save → /sheet review revision_id:… before activation. Alternatively, when offered, /sheet review action:apply_now publishes one correction and /sheet review action:apply_all publishes all reviewed changes. Try /sheet check focus:fill for fill rows and hours. Omit focus for readiness. Use server for another server. Use /sheet history to compare, copy or restore revisions. Restore legacy settings in SheetWeb.",
        "**Resume work** · /requests finds your requests. /status checks bot readiness.",
        `[All command changes and dashboard links](${commandMigrationUrl(base)})`,
      ].join("\n\n"),
    },
  });
});

export const helpCommandLayer = registerGlobalCommandLayer(
  Effect.gen(function* () {
    const base = yield* config.sheetWebBaseUrl;
    return yield* CommandHelper.makeCommand(
      (builder) =>
        builder
          .setName("help")
          .setDescription("Find commands by task and see what replaced older commands")
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.Guild,
            InteractionContextType.BotDM,
            InteractionContextType.PrivateChannel,
          ),
      () => helpHandler(base),
    );
  }),
);
