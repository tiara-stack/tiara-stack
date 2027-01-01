import { makeSheetWebDocumentationUrl, commandMigrationUrl } from "../utils/documentation";
import { DiscordGateway } from "dfx/gateway";
import { Effect, Layer, Predicate, Schema } from "effect";
import { workflowWorkspaceIdFromString } from "sheet-workflow-http-client";
import { config } from "../config";
import { discordGatewayLayer } from "../discord/gateway";
import {
  SheetWorkflowHttpClient,
  type AnnouncementsDeliverUpdateInput,
  type AnnouncementsDeliverUpdateReference,
} from "../services";
import { makeDeterministicWorkflowInvocationId } from "../utils/workflowInvocationId";

const GuildCreateEvent = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  joined_at: Schema.String,
  unavailable: Schema.optional(Schema.Boolean),
  system_channel_id: Schema.optional(Schema.NullOr(Schema.String)),
});

type GuildCreateEvent = typeof GuildCreateEvent.Type;

interface UpdateAnnouncementSource {
  readonly id: string;
  readonly publishedAt: string;
  readonly title: string;
  readonly description: string;
  readonly color?: number;
}

const defaultSheetWebBaseUrl = new URL("https://schedule.theerapakg.moe");

export const makeUpdateAnnouncements = (sheetWebBaseUrl: URL = defaultSheetWebBaseUrl) =>
  [
    {
      id: "update-announcements-2026-06-05",
      publishedAt: "2026-06-04T17:00:00.000Z",
      title: "TiaraBot update announcements",
      description:
        "TiaraBot can now share occasional product updates in this server. Each update is sent once to the server's system channel when available, otherwise #general or the first sendable text channel. Updates are only sent for releases published after TiaraBot joined and never use mass mentions. Read the TiaraDocs guide for details: https://schedule.theerapakg.moe/docs/tiarabot/monitors/update-announcements",
      color: 0x5865f2,
    },
    {
      id: "auth-update-2026-06-12",
      publishedAt: "2026-06-12T02:30:00.000Z",
      title: "Sign-in and access update",
      description:
        "Hi! Tiara has an update to sign-in and service access. You can keep signing in with Discord like before, and developers can now create and manage OAuth clients from the dashboard for their own Sheet integrations. The dashboard and bot also use the same OAuth-based access behind the scenes now, which should make access more reliable and easier to build on. If anything feels off, signing out and back in should refresh your access.",
      color: 0x57f287,
    },
    {
      id: "team-submission-confirmations-2026-07-08",
      publishedAt: "2026-07-08T00:00:00.000Z",
      title: "Team submission confirmations",
      description:
        "Team submission channels require the team-submission-confirmations workspace feature flag. When enabled, Tiara previews submissions with the reaction, progress embed, and submitter-owned confirm/reject flow, then writes only after Confirm; without it, messages are ignored.",
      color: 0x57f287,
    },
    {
      id: "web-sheet-configuration-2026-09-01",
      publishedAt: "2026-09-01T07:09:33.000Z",
      title: "Web Sheet Configuration editor",
      description: `Server managers and monitors can now manage TiaraBot's sheet mappings from Dashboard → Server settings → Sheet mappings. Import the legacy Settings tab into a draft, type or drag tab-qualified A1 ranges on the read-only grid, review changed fields and fresh samples, then activate a versioned revision when it is ready. The current source stays live until activation, and earlier web revisions or the retained legacy source can be restored. Read the TiaraDocs guide: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/sheetweb/sheet-configuration")}`,
      color: 0x33ccbb,
    },
    {
      id: "sheetweb-dashboard-navigation-2026-09-04",
      publishedAt: "2026-09-04T00:00:00.000Z",
      title: "SheetWeb dashboard navigation",
      description: `SheetWeb's dashboard navigation is now organized around your current server. Use the named server chooser or the server rail to switch servers, SCHEDULE for schedule navigation, and SERVER SETTINGS for server administration. Sheet mappings are grouped with server administration, while personal notification settings live under Settings. Read the TiaraDocs guide: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/sheetweb/navigation")}`,
      color: 0x33ccbb,
    },
    {
      id: "sticky-slot-buttons-2026-09-05",
      publishedAt: "2026-09-05T00:00:00.000Z",
      title: "Sticky slot buttons",
      description: `The Open slots button now stays easy to reach in its configured channel. TiaraBot reposts it after each new human message to keep it at or near the bottom, while each press still refreshes the current open slots. Read the TiaraDocs guide: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/tiarabot/monitors/post-schedule")}`,
      color: 0x33ccbb,
    },
    {
      id: "team-submission-deferred-writes-2026-09-05",
      publishedAt: "2026-09-05T03:24:04.000Z",
      title: "Team submission writes now wait for confirmation",
      description:
        "TiaraBot now previews team submissions and waits for the original submitter to press Confirm before writing to the sheet. Press Reject to discard a pending plan without changing the sheet.",
      color: 0x57f287,
    },
    {
      id: "remove-sticky-slot-buttons-2026-09-05",
      publishedAt: "2026-09-05T04:00:00.000Z",
      title: "Remove sticky slot buttons",
      description:
        "Monitors can now run /slot remove in a channel to delete its Open slots button and stop it from reposting. To bring it back, specify the schedule day, for example /slot post day:2.",
      color: 0x33ccbb,
    },
    {
      id: "feature-flag-command-2026-09-06",
      publishedAt: "2026-09-06T00:00:00.000Z",
      title: "Bot owner feature-flag controls",
      description: `The TiaraBot owner can use /feature enable or /feature disable. Both commands require flag_name and server. After the workflow commits the change, TiaraBot posts the resulting announcement in the target server. Read the TiaraDocs command reference for details: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/tiarabot/command-reference")}`,
      color: 0x33ccbb,
    },
    {
      id: "sheet-configuration-transfer-2026-09-07",
      publishedAt: "2026-09-07T00:00:00.000Z",
      title: "Sheet configuration file transfer",
      description: `Server managers can now move an owned Sheet Configuration between SheetWeb and TiaraBot. Use Export JSON in SheetWeb or /sheet export to download a portable file. Review an upload with /sheet import, then use the preview approval number within five minutes to save the file as a draft. Imports never activate the file or change the live source. Read the TiaraDocs guide: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/sheetweb/sheet-configuration")}`,
      color: 0x33ccbb,
    },
    {
      id: "hourly-checkin-messages-2026-09-07",
      publishedAt: "2026-09-07T08:00:00.000Z",
      title: "Hourly check-in messages",
      description: `Mana/moni can save a message for one room and schedule hour in SheetWeb or Discord. For example, use /checkin edit hour:8 to edit the message for Hour 8. Supported placeholders can mention fillers, name the running channel, show the hour, and show its time window. Leave a value blank to restore TiaraBot's randomized default. Read the TiaraDocs guide: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/tiarabot/monitors/check-in-messages")}`,
      color: 0x33ccbb,
    },
    {
      id: "unique-channel-fillers-2026-09-09",
      publishedAt: "2026-09-09T00:00:00.000Z",
      title: "Unique filler lookup",
      description: `Mana/moni can use /fillers start_hour:8 end_hour:10 to list each filler scheduled from Hour 8 through Hour 10, inclusive. Both hours are required. The room is optional. The response puts raw Discord mention tokens in a code block, so copy the lines and paste them into another message to mention the fillers. TiaraBot skips blanks and break rows, collapses repeated assignments, and leaves unresolved names as plain text. Large results or unresolved names containing code fences use a fillers.txt attachment. Read the TiaraDocs command reference: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/tiarabot/command-reference")}`,
      color: 0x33ccbb,
    },
    {
      id: "announcement-channel-2026-09-10",
      publishedAt: "2026-09-10T00:00:00.000Z",
      title: "Choose an update-announcement channel",
      description: `Server managers can now choose where TiaraBot posts product and service updates with /server announcement-channel. Run it without a channel and select Clear to restore the existing system-channel, #general, then first-sendable-channel routing. The update-announcements flag still controls delivery, so setting a channel does not enable the feed. Read the TiaraDocs guide: ${makeSheetWebDocumentationUrl(sheetWebBaseUrl, "docs/tiarabot/monitors/update-announcements")}`,
      color: 0x33ccbb,
    },
    {
      id: "command-migration-2027-01-01",
      publishedAt: "2027-01-01T00:00:00.000Z",
      title: "Find your TiaraBot commands",
      description: `Check your room privately with /context. Try /schedule day:2, /fillers start_hour:8 end_hour:10 or /order for your event. Review a saved revision privately with /sheet review revision_id:… before activation. Find replacements in /help or open the migration guide: ${commandMigrationUrl(sheetWebBaseUrl)}`,
      color: 0x33ccbb,
    },
  ] as const satisfies ReadonlyArray<UpdateAnnouncementSource>;

export const updateAnnouncements = makeUpdateAnnouncements();

export const makeUpdateAnnouncementWorkflowRequests = (
  guild: GuildCreateEvent,
  announcements: ReadonlyArray<UpdateAnnouncementSource> = updateAnnouncements,
  clientId = "discord-main",
) => {
  if (guild.unavailable === true) {
    return [];
  }

  const joinedAtEpochMs = Date.parse(guild.joined_at);
  if (Number.isNaN(joinedAtEpochMs)) {
    return [];
  }

  return announcements
    .filter((announcement) => {
      const publishedAtEpochMs = Date.parse(announcement.publishedAt);
      return !Number.isNaN(publishedAtEpochMs) && publishedAtEpochMs > joinedAtEpochMs;
    })
    .map((announcement) => ({
      input: {
        workspaceId: workflowWorkspaceIdFromString(guild.id),
        workspaceName: guild.name,
        joinedAt: new Date(joinedAtEpochMs),
        ...(Predicate.isString(guild.system_channel_id)
          ? { systemConversationId: guild.system_channel_id }
          : {}),
        announcement: {
          ...announcement,
          publishedAt: new Date(announcement.publishedAt),
        },
      } satisfies AnnouncementsDeliverUpdateInput,
      invocationId: makeDeterministicWorkflowInvocationId([
        "discord-update-announcement",
        clientId,
        guild.id,
        announcement.id,
      ]),
    }));
};

const logUpdateAnnouncementFailure = (
  cause: unknown,
  annotations: {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly announcementId: string;
    readonly invocationId: string;
  },
) =>
  Effect.logWarning("Failed to enqueue update announcement workflow").pipe(
    Effect.annotateLogs(annotations),
    Effect.andThen(Effect.logDebug(cause)),
  );

export const makeUpdateAnnouncementsHandler =
  ({
    announcements,
    clientId,
    enqueue,
  }: {
    readonly announcements: ReadonlyArray<UpdateAnnouncementSource>;
    readonly clientId: string;
    readonly enqueue: (
      input: AnnouncementsDeliverUpdateInput,
      options: { readonly invocationId: AnnouncementsDeliverUpdateReference["invocationId"] },
    ) => Effect.Effect<unknown, unknown>;
  }) =>
  (guild: unknown) =>
    Effect.gen(function* () {
      const decodedGuild = yield* Schema.decodeUnknownEffect(GuildCreateEvent)(guild).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Skipping invalid update announcement guild create payload").pipe(
            Effect.andThen(Effect.logDebug(cause)),
            Effect.as(null),
          ),
        ),
      );
      if (decodedGuild === null) {
        return;
      }

      const requests = makeUpdateAnnouncementWorkflowRequests(
        decodedGuild,
        announcements,
        clientId,
      );
      if (requests.length === 0) {
        return;
      }

      yield* Effect.forEach(
        requests,
        (request) =>
          enqueue(request.input, {
            invocationId: request.invocationId,
          }).pipe(
            Effect.catchCause((cause) =>
              logUpdateAnnouncementFailure(cause, {
                workspaceId: request.input.workspaceId,
                workspaceName: request.input.workspaceName,
                announcementId: request.input.announcement.id,
                invocationId: request.invocationId,
              }),
            ),
          ),
        { discard: true },
      );
    });

export const updateAnnouncementsEventLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const gateway = yield* DiscordGateway;
    const workflowClient = yield* SheetWorkflowHttpClient;
    const clientId = yield* config.sheetBotClientId;
    const sheetWebBaseUrl = yield* config.sheetWebBaseUrl;
    const announcements = makeUpdateAnnouncements(sheetWebBaseUrl);
    const handleGuildCreate = makeUpdateAnnouncementsHandler({
      announcements,
      clientId,
      enqueue: (input, options) => workflowClient.enqueueAnnouncementsDeliverUpdate(input, options),
    });

    yield* gateway.handleDispatch("GUILD_CREATE", handleGuildCreate).pipe(Effect.forkScoped);
  }),
).pipe(Layer.provide(Layer.mergeAll(discordGatewayLayer, SheetWorkflowHttpClient.layer)));
