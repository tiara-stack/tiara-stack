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
import { denied, targetingLayer } from "./context";
import {
  featureAccess,
  featureDirectory,
  featureServerAutocomplete,
  isFeatureServerId,
  type FeatureDirectory,
} from "./featureServers";
import { makeRoomConfirmation, reply, reviewButtons } from "./roomConfirmation";
import { makeRoomPicker } from "./scheduleRooms";
import { prefixedUnstorageLayer } from "../discord/cache";
import { enqueueWithReceipt, receiptLabel } from "../utils/requestReceipt";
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
import { requireString } from "../utils/commandHelpers";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";

const featureFlagRejectedMessage = "I couldn't update the feature flag. Please try again.";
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
    [
      "Flag: " + receiptLabel(input.flagName),
      input.reviewedConversationId
        ? "Announcement destination: <#" + input.reviewedConversationId + ">."
        : "No sendable channel. No announcement will be sent.",
    ].join("\n"),
  ).pipe(
    Effect.map((receipt) => ({ ...receipt, allowed_mentions: { parse: [] } })),
    Effect.catch((error) =>
      Effect.succeed({
        content: Predicate.isTagged("WorkflowInvocationUnauthorized")(error)
          ? denied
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
) => Effect.Effect<{ id: string; name: string | undefined } | null, unknown, Ix.Interaction>;

type FeatureTarget = { authorize: ReturnType<typeof featureAccess>; destination: Destination };
const makeFeatureTarget = (directory: FeatureDirectory) =>
  Effect.gen(function* () {
    const workflow = yield* SheetWorkflowHttpClient;
    const zero = yield* SheetZeroClient;
    const members = yield* MembersCache;
    const channels = yield* ChannelsCache;
    const roles = yield* RolesCache;
    const authorize = featureAccess(directory, (workspaceId) =>
      Effect.gen(function* () {
        const access = yield* loadInteractionWorkspaceCapabilities(
          workflow,
          zero.observeAuthorizationLoadWorkspaceCapabilities,
          workspaceId,
        );
        return access.workspaceId === workspaceId && access.capabilities.includes("app_owner");
      }),
    );
    const destination = Effect.fn("featureFlag.destination")(function* (
      workspaceId: typeof WorkspaceId.Type,
    ) {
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
    return { authorize, destination };
  });

const prefix = "feature-review:";
const resolveChange =
  ({ authorize, destination }: FeatureTarget) =>
  (change: Change) =>
    Effect.gen(function* () {
      const allowed = yield* authorize(change.workspaceId).pipe(
        Effect.timeout("15 seconds"),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!allowed) return;
      return yield* destination(change.workspaceId).pipe(
        Effect.map((channel) => ({
          input: { ...change, reviewedConversationId: channel?.id ?? null },
          name: channel?.name,
        })),
        Effect.timeout("15 seconds"),
        Effect.catch(() => Effect.succeed(null)),
      );
    });

const featurePreview = (change: Change, channel: string, name: string | undefined) => {
  const action = change.enabled ? "Enable" : "Disable";
  const label = name ? " #" + name : "";
  return `${action} ${JSON.stringify(change.flagName)} on server ${change.workspaceId}? Announce in${label} <#${channel}> (${channel}). Confirm within five minutes.`;
};

export const makeFeatureReview = (targeting: FeatureTarget) =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const workflow = yield* SheetWorkflowHttpClient;
    const send = (input: Reviewed) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueFeatureFlag(response, workflow, input).pipe(
          Effect.provideService(Unstorage, storage),
        ),
      );
    const resolve = resolveChange(targeting);
    const { deliver, select } = yield* makeRoomConfirmation({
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
      if (!owner || !target) return yield* reply(denied);
      const channel = target.input.reviewedConversationId;
      if (channel === null) return yield* send(target.input);
      const content = featurePreview(change, channel, target.name);
      if (content.length > 2000)
        return yield* reply("The flag name is too long to review. No change submitted.");
      const response = yield* InteractionResponse;
      yield* deliver(
        ix.id,
        owner,
        change,
        target,
        response.editReply({
          payload: {
            content,
            allowed_mentions: { parse: [] },
            components: [reviewButtons(prefix, ix.id)],
          },
        }),
      );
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
              .setDescription("Choose a server by name or enter its Discord ID")
              .setAutocomplete(true)
              .setRequired(true),
          ),
      Effect.fn(`featureFlag.${enabled ? "enable" : "disable"}`)(function* (command) {
        const response = yield* InteractionResponse;
        if (!(yield* response.deferReply({ flags: MessageFlags.Ephemeral }))) return;

        const id = Option.getOrUndefined(command.optionValueOptional("server"));
        if (!isFeatureServerId(id)) return yield* reply(denied);
        const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(id);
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
  const directory = yield* featureDirectory;
  const handler = yield* makeFeatureReview(yield* makeFeatureTarget(directory));
  yield* registry.register(
    Ix.builder
      .add(yield* makeRoomPicker(handler))
      .add(featureServerAutocomplete(directory))
      .catchAllCause(Effect.log),
  );
  return yield* buildFeatureFlagCommand(handler.submit);
});

export const featureFlagCommandLayer = registerGlobalCommandLayer(makeFeatureFlagCommand).pipe(
  Layer.provide([targetingLayer, prefixedUnstorageLayer]),
);
