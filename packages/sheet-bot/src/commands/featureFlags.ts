import { Ix } from "dfx";
import { InteractionsRegistry } from "dfx/gateway";
import {
  ChannelsCache,
  MembersCache,
  RolesCache,
  Unstorage,
} from "dfx-discord-utils/discord/cache";
import { selectWorkspaceConversation } from "sheet-bot-api";
import { canSendMessages, type DiscordChannelPermissionInput } from "../discord/channelPermissions";
import { botConversationView } from "../services/botCachePagination";
import { loadInteractionWorkspaceCapabilities } from "./sheet";
import { targetingLayer } from "./context";
import { makeRoomConfirmation, reply, reviewButtons } from "./roomConfirmation";
import { makeRoomPicker } from "./scheduleRooms";
import { prefixedUnstorageLayer } from "../discord/cache";
import { enqueueWithReceipt } from "../utils/requestReceipt";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Effect, Layer, Option, Predicate, Schema } from "effect";
import { FeatureFlagName, WorkspaceId } from "sheet-workflow-contracts/values";
import {
  SheetWorkflowHttpClient,
  SheetZeroClient,
  type SheetWorkflowHttpClientShape,
  type WorkspacesFeatureFlagsSetAndDeliverInput,
} from "../services";
import { requireString, resolveGuildId } from "../utils/commandHelpers";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";

const featureFlagRejectedMessage = "I couldn't update the feature flag. Please try again.";
const featureFlagUnauthorizedMessage = "Only the TiaraBot owner can change feature flags.";
export const enqueueFeatureFlag = Effect.fn("featureFlag.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueWorkspacesFeatureFlagsSetAndDeliver">,
  input: Reviewed,
) {
  const payload = yield* enqueueWithReceipt(
    input.workspaceId,
    `Feature flag ${input.enabled ? "enable" : "disable"} request`,
    "workspaces.featureFlags.setAndDeliver",
    (options) => workflowClient.enqueueWorkspacesFeatureFlagsSetAndDeliver(input, options),
    input.reviewedConversationId
      ? "Announcement destination: <#" + input.reviewedConversationId + ">."
      : "No sendable channel. No announcement will be sent.",
  ).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        content: Predicate.isTagged("WorkflowInvocationUnauthorized")(error)
          ? featureFlagUnauthorizedMessage
          : featureFlagRejectedMessage,
      }),
    ),
  );
  yield* response.editReply({ payload });
});

type Change = Pick<
  WorkspacesFeatureFlagsSetAndDeliverInput,
  "workspaceId" | "flagName" | "enabled"
>;
type Reviewed = Change & { reviewedConversationId: string | null };
type Destination = (
  workspaceId: typeof WorkspaceId.Type,
) => Effect.Effect<
  { id: string; name: string | undefined } | null | undefined,
  unknown,
  Ix.Interaction
>;

const makeDestination = Effect.gen(function* () {
  const workflow = yield* SheetWorkflowHttpClient;
  const zero = yield* SheetZeroClient;
  const members = yield* MembersCache;
  const channels = yield* ChannelsCache;
  const roles = yield* RolesCache;
  return Effect.fn("featureFlag.destination")(function* (workspaceId: typeof WorkspaceId.Type) {
    const access = yield* loadInteractionWorkspaceCapabilities(
      workflow,
      zero.observeAuthorizationLoadWorkspaceCapabilities,
      workspaceId,
    );
    if (access.workspaceId !== workspaceId || !access.capabilities.includes("app_owner")) return;
    const bot = (yield* Ix.Interaction).application_id;
    const member = yield* members.get(workspaceId, bot);
    const permissions = yield* roles.getForParent(workspaceId);
    const rows = yield* channels.getForParent(workspaceId);
    const sendable = (channel: DiscordChannelPermissionInput & { readonly type: number }) =>
      canSendMessages(channel, workspaceId, bot, member, permissions);
    const conversations = Array.from(rows, ([id, channel]) =>
      botConversationView(id, channel, sendable(channel), workspaceId),
    );
    if (conversations.some((c) => c.workspaceId !== workspaceId))
      return yield* Effect.fail(new Error("Inconsistent channel cache"));
    const selected = selectWorkspaceConversation(conversations, undefined);
    return selected ? { id: selected.id, name: selected.name } : null;
  });
});

const prefix = "feature-review:";
const resolveChange = (destination: Destination) => (change: Change) =>
  destination(change.workspaceId).pipe(
    Effect.map((channel) =>
      channel === undefined
        ? undefined
        : {
            input: { ...change, reviewedConversationId: channel?.id ?? null },
            name: channel?.name,
          },
    ),
    Effect.timeout("30 seconds"),
    Effect.catch(() => Effect.succeed(null)),
  );

const featurePreview = (change: Change, channel: string, name: string | undefined) => {
  const action = change.enabled ? "Enable" : "Disable";
  const label = name ? " #" + name : "";
  return `${action} ${JSON.stringify(change.flagName)} on server ${change.workspaceId}? Announce in${label} <#${channel}> (${channel}). Confirm within five minutes.`;
};

export const makeFeatureReview = (destination: Destination) =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const workflow = yield* SheetWorkflowHttpClient;
    const send = (input: Reviewed) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueFeatureFlag(response, workflow, input).pipe(
          Effect.provideService(Unstorage, storage),
        ),
      );
    const resolve = resolveChange(destination);
    const { save, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/feature",
      cancelled: "Cancelled. No feature change submitted.",
      retry:
        "Access or the announcement destination changed, or the review expired. Run /feature again.",
      resolve,
      send,
    });
    const submit = Effect.fn("featureFlag.review")(function* (change: Change) {
      const ix = yield* Ix.Interaction;
      const owner = ix.member?.user.id ?? ix.user?.id;
      const target = yield* resolve(change);
      if (target === null)
        return yield* reply(
          "I couldn’t verify the announcement destination. No change submitted. Try /feature again.",
        );
      if (!owner || !target) return yield* reply(featureFlagUnauthorizedMessage);
      const channel = target.input.reviewedConversationId;
      if (channel === null) return yield* send(target.input);
      const content = featurePreview(change, channel, target.name);
      if (content.length > 2000)
        return yield* reply("The flag name is too long to review. No change submitted.");
      const response = yield* InteractionResponse;
      yield* response.editReply({
        payload: {
          content,
          allowed_mentions: { parse: [] },
          components: [reviewButtons(prefix, ix.id)],
        },
      });
      // A failed Discord edit must never leave a usable approval.
      yield* save(ix.id, owner, change, target);
    });
    return { submit, select, prefix };
  });

type Submit = Effect.Success<ReturnType<typeof makeFeatureReview>>["submit"];
const makeToggleSubCommand = (enabled: boolean, submit: Submit) =>
  Effect.gen(function* () {
    return yield* CommandHelper.makeSubCommand(
      (builder) =>
        builder
          .setName(enabled ? "enable" : "disable")
          .setDescription(`${enabled ? "Enable" : "Disable"} a server feature flag`)
          .addStringOption((option) =>
            option
              .setName("flag_name")
              .setDescription("The feature flag to change")
              .setRequired(true),
          )
          .addStringOption((option) =>
            option
              .setName("server")
              .setDescription("The server to change the feature flag for")
              .setRequired(true),
          ),
      Effect.fn(`featureFlag.${enabled ? "enable" : "disable"}`)(function* (command) {
        const response = yield* InteractionResponse;
        if (!(yield* response.deferReply({ flags: MessageFlags.Ephemeral }))) return;

        const serverId = command.optionValueOptional("server");
        const guildId = Option.isSome(serverId)
          ? yield* resolveGuildId(serverId).pipe(Effect.option)
          : Option.none();
        if (Option.isNone(guildId)) {
          yield* response.editReply({
            payload: { content: "Provide a valid server ID to change a feature flag." },
          });
          return;
        }
        const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(guildId.value);
        const flagName = yield* Schema.decodeUnknownEffect(FeatureFlagName)(
          yield* requireString(command.optionValue("flag_name"), "feature flag name"),
        );

        yield* submit({
          workspaceId,
          flagName,
          enabled,
        });
      }),
    );
  });

export const buildFeatureFlagCommand = (submit: Submit) =>
  Effect.gen(function* () {
    const enableSubCommand = yield* makeToggleSubCommand(true, submit);
    const disableSubCommand = yield* makeToggleSubCommand(false, submit);

    return yield* CommandHelper.makeCommand(
      (builder) =>
        builder
          .setName("feature")
          .setDescription("Enable or disable a server feature flag")
          .addSubcommand(() => enableSubCommand.data)
          .addSubcommand(() => disableSubCommand.data)
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.BotDM,
            InteractionContextType.Guild,
            InteractionContextType.PrivateChannel,
          ),
      (command) =>
        command.subCommands({
          enable: enableSubCommand.handler,
          disable: disableSubCommand.handler,
        }),
    );
  });

const makeFeatureFlagCommand = Effect.gen(function* () {
  const registry = yield* InteractionsRegistry;
  const handler = yield* makeFeatureReview(yield* makeDestination);
  yield* registry.register(
    Ix.builder.add(yield* makeRoomPicker(handler)).catchAllCause(Effect.log),
  );
  return yield* buildFeatureFlagCommand(handler.submit);
});

export const featureFlagCommandLayer = registerGlobalCommandLayer(makeFeatureFlagCommand).pipe(
  Layer.provide([targetingLayer, prefixedUnstorageLayer]),
);
