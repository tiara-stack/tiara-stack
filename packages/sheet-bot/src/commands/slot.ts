import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Effect, Layer, Option, Schema } from "effect";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  SheetZeroClient,
  type BotCapabilityStoreShape,
  type SheetWorkflowHttpClientShape,
  type SlotsDeliverListInput,
  type SlotsPublishButtonInput,
  type SlotsRemoveButtonInput,
} from "../services";
import {
  makeResponseReferenceInput,
  requiredDayOption,
  resolveChannelId,
  beginServerCommand,
  deferEphemeralReply,
  serverOption,
  resolveWorkspaceId,
  resolveInteractionWorkspaceId,
} from "../utils/commandHelpers";
import { loadInteractionWorkspaceCapabilities } from "./sheet";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

type SlotListWorkflowInput = Omit<SlotsDeliverListInput, "responseReference">;
type SlotPublishButtonWorkflowInput = Omit<SlotsPublishButtonInput, "responseReference">;
type SlotRemoveButtonWorkflowInput = Omit<SlotsRemoveButtonInput, "responseReference">;

const invalidServerMessage = "Choose a valid server or run this command in a server.";
const slotListEnqueueRejectedMessage = "I couldn't start the slot list. Please try again.";
const slotListEnqueueUnauthorizedMessage = "You aren't allowed to view slots in that workspace.";
const slotPublishButtonEnqueueRejectedMessage =
  "I couldn't publish the slot button. Please try again.";
const slotPublishButtonEnqueueUnauthorizedMessage =
  "You aren't allowed to publish a slot button in that workspace.";
const slotRemoveButtonEnqueueRejectedMessage =
  "I couldn't remove the slot button. Please try again.";
const slotRemoveButtonEnqueueUnauthorizedMessage =
  "You aren't allowed to remove the slot button in that workspace.";
const slotEnqueuePendingMessage =
  "The slot request is still processing. I'll update this message when it finishes.";

export const makeSlotResponseReferenceInput = makeResponseReferenceInput;

export const enqueueSlotList = Effect.fn("slot.enqueueListWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueSlotsDeliverList">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: SlotListWorkflowInput,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "slot list",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueSlotsDeliverList,
    clientOwnsInvocationId: true,
    rejectedMessage: slotListEnqueueRejectedMessage,
    unauthorizedMessage: slotListEnqueueUnauthorizedMessage,
    pendingMessage: slotEnqueuePendingMessage,
  });
});

export const enqueueSlotButton = Effect.fn("slot.enqueueButtonWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueSlotsPublishButton">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: SlotPublishButtonWorkflowInput,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "slot post",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueSlotsPublishButton,
    clientOwnsInvocationId: true,
    rejectedMessage: slotPublishButtonEnqueueRejectedMessage,
    unauthorizedMessage: slotPublishButtonEnqueueUnauthorizedMessage,
    pendingMessage: slotEnqueuePendingMessage,
  });
});

export const enqueueSlotButtonRemoval = Effect.fn("slot.enqueueButtonRemovalWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueSlotsRemoveButton">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: SlotRemoveButtonWorkflowInput,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "slot button removal",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueSlotsRemoveButton,
    clientOwnsInvocationId: true,
    rejectedMessage: slotRemoveButtonEnqueueRejectedMessage,
    unauthorizedMessage: slotRemoveButtonEnqueueUnauthorizedMessage,
    pendingMessage: slotEnqueuePendingMessage,
  });
});

const slotVisibility = Schema.Literals(["public", "private"]);
const messageTypes = {
  public: "persistent",
  private: "ephemeral",
} satisfies Record<typeof slotVisibility.Type, SlotListWorkflowInput["messageType"]>;

const sharingErrors = {
  unverified: "I couldn’t verify your monitor access. Please try again or choose private.",
  denied:
    "Only monitors can share slots in the selected server. Run this command there or choose private.",
} satisfies Record<"unverified" | "denied", string>;

const makeListSubCommand = Effect.gen(function* () {
  const zero = yield* SheetZeroClient;
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("list")
        .setDescription("Get the open slots for the day")
        .addNumberOption(requiredDayOption("The day to get the slots for"))
        .addStringOption(serverOption)
        .addStringOption((option) =>
          option
            .setName("visibility")
            .setDescription("Who can see the list (default private)")
            .addChoices({ name: "public", value: "public" }, { name: "private", value: "private" }),
        ),
    Effect.fn("slot.list")(function* (command) {
      const response = yield* InteractionResponse;

      const visibility = yield* Schema.decodeUnknownEffect(slotVisibility)(
        Option.getOrElse(command.optionValueOptional("visibility"), () => "private"),
      );

      if (visibility === "private") {
        yield* response.deferReply({ flags: MessageFlags.Ephemeral });
      }
      const selected = yield* Effect.option(
        resolveWorkspaceId(command.optionValueOptional("server")),
      );
      if (Option.isNone(selected)) {
        if (visibility === "public") yield* response.deferReply({ flags: MessageFlags.Ephemeral });
        return yield* response.editReply({
          payload: { content: invalidServerMessage },
        });
      }
      const workspaceId = selected.value;
      if (visibility === "public") {
        const local = yield* resolveInteractionWorkspaceId;
        const access =
          local !== workspaceId
            ? "denied"
            : yield* loadInteractionWorkspaceCapabilities(
                workflowClient,
                zero.observeAuthorizationLoadWorkspaceCapabilities,
                workspaceId,
              ).pipe(
                Effect.map((result) =>
                  result.workspaceId === workspaceId && result.capabilities.includes("monitor")
                    ? ("allowed" as const)
                    : ("denied" as const),
                ),
                Effect.timeout("2 seconds"),
                Effect.catch(() => Effect.succeed("unverified" as const)),
              );
        if (access !== "allowed") {
          yield* response.deferReply({ flags: MessageFlags.Ephemeral });
          return yield* response.editReply({
            payload: { content: sharingErrors[access] },
          });
        }
        yield* response.deferReply({});
      }
      const day = command.optionValue("day");

      yield* enqueueSlotList(response, workflowClient, capabilityStore, {
        workspaceId,
        day,
        messageType: messageTypes[visibility],
      });
    }),
  );
});

const makePostSubCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("post")
        .setDescription("Post an Open slots button in this channel")
        .addNumberOption(requiredDayOption("The day to get the slots for"))
        .addStringOption(serverOption),
    Effect.fn("slot.post")(function* (command) {
      const response = yield* deferEphemeralReply;
      const local = yield* resolveInteractionWorkspaceId;
      const server = command.optionValueOptional("server");
      const selected = yield* Effect.option(resolveWorkspaceId(server));
      if (Option.isSome(server) && Option.isNone(selected)) {
        return yield* response.editReply({ payload: { content: invalidServerMessage } });
      }
      if (Option.isNone(selected) || selected.value !== local) {
        return yield* response.editReply({
          payload: {
            content:
              "Run /slot post in the channel where you want the button, in the selected server.",
          },
        });
      }
      const workspaceId = selected.value;

      const day = command.optionValue("day");
      const channelId = yield* resolveChannelId(Option.none());
      yield* enqueueSlotButton(response, workflowClient, capabilityStore, {
        workspaceId,
        conversationId: channelId,
        day,
      });
    }),
  );
});

const makeRemoveSubCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("remove")
        .setDescription("Remove the sticky slot button from this channel")
        .addStringOption(serverOption),
    Effect.fn("slot.remove")(function* (command) {
      const { response, workspaceId } = yield* beginServerCommand(command);
      const channelId = yield* resolveChannelId(Option.none());
      yield* enqueueSlotButtonRemoval(response, workflowClient, capabilityStore, {
        workspaceId,
        conversationId: channelId,
      });
    }),
  );
});

export const makeSlotCommand = Effect.gen(function* () {
  const listSubCommand = yield* makeListSubCommand;
  const postSubCommand = yield* makePostSubCommand;
  const removeSubCommand = yield* makeRemoveSubCommand;

  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("slot")
        .setDescription("Day slots commands")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        )
        .addSubcommand(() => listSubCommand.data)
        .addSubcommand(() => postSubCommand.data)
        .addSubcommand(() => removeSubCommand.data),
    (command) =>
      command.subCommands({
        list: listSubCommand.handler,
        post: postSubCommand.handler,
        remove: removeSubCommand.handler,
      }),
  );
});

export const slotCommandLayer = registerGlobalCommandLayer(makeSlotCommand).pipe(
  Layer.provide(
    Layer.mergeAll(
      SheetWorkflowHttpClient.layer,
      SheetZeroClient.layer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
