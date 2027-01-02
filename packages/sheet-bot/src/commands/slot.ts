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
  deferEphemeralReply,
  serverOption,
} from "../utils/commandHelpers";
import { Ix } from "dfx";
import { denied, invocationGuildId, targetingLayer } from "./context";
import { makeServerResolver, serverAutocomplete, type ServerResolver } from "./serverTargets";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

type SlotListWorkflowInput = Omit<SlotsDeliverListInput, "responseReference">;
type SlotPublishButtonWorkflowInput = Omit<SlotsPublishButtonInput, "responseReference">;
type SlotRemoveButtonWorkflowInput = Omit<SlotsRemoveButtonInput, "responseReference">;

const slotListEnqueueRejectedMessage = "I couldn't start the slot list. Please try again.";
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
  const shared = input.messageType === "persistent";
  // Complete the private defer first. Discord can otherwise treat the first
  // follow-up as an edit and inherit its private visibility.
  if (shared)
    yield* response.editReply({
      payload: { content: "Checking slots. The list will appear in this channel if authorized." },
    });
  yield* enqueueSheetWorkflow({
    response,
    operation: "slot list",
    workspaceId: input.workspaceId,
    capabilityStore: shared
      ? {
          issueResponseReference: (details) =>
            capabilityStore.issueResponseReference({ ...details, publicFollowUp: true }),
        }
      : capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueSlotsDeliverList,
    clientOwnsInvocationId: true,
    rejectedMessage: slotListEnqueueRejectedMessage,
    unauthorizedMessage: denied,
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

const listDenial = (timedOut: boolean) =>
  timedOut ? "I couldn’t verify your monitor access. Please try again or choose private." : denied;
const listTarget = Effect.fn("slot.listTarget")(function* (
  resolve: ServerResolver,
  server: Option.Option<string>,
  visibility: typeof slotVisibility.Type,
) {
  const response = yield* InteractionResponse;
  const shared = visibility === "public";
  if (!(yield* response.deferReply({ flags: MessageFlags.Ephemeral }))) return;
  const lookup = resolve(server, shared ? "monitor" : "member").pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const workspaceId = yield* shared
    ? lookup.pipe(
        Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed(null) }),
      )
    : lookup;
  if (!workspaceId || (shared && invocationGuildId(yield* Ix.Interaction) !== workspaceId)) {
    const content = listDenial(workspaceId === null);
    yield* response.editReply({ payload: { content } });
    return;
  }
  return { response, workspaceId };
});

const makeListSubCommand = Effect.gen(function* () {
  const resolve = yield* makeServerResolver;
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
      const visibility = yield* Schema.decodeUnknownEffect(slotVisibility)(
        Option.getOrElse(command.optionValueOptional("visibility"), () => "private"),
      );

      const target = yield* listTarget(resolve, command.optionValueOptional("server"), visibility);
      if (!target) return;
      const { response, workspaceId } = target;
      const day = command.optionValue("day");

      yield* enqueueSlotList(response, workflowClient, capabilityStore, {
        workspaceId,
        day,
        messageType: messageTypes[visibility],
      });
    }),
  );
});

const buttonTarget = Effect.fn("slot.buttonTarget")(function* (
  resolve: ServerResolver,
  server: Option.Option<string>,
  action: "post" | "remove",
) {
  const response = yield* deferEphemeralReply;
  const local = invocationGuildId(yield* Ix.Interaction);
  const workspaceId = yield* resolve(server, "monitor").pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (!workspaceId || workspaceId !== local) {
    const content =
      !workspaceId && (Option.isSome(server) || local !== undefined)
        ? denied
        : `Run /slot ${action} in the channel where you want the button, in the selected server.`;
    yield* response.editReply({ payload: { content } });
    return;
  }
  return { response, workspaceId };
});

const makePostSubCommand = Effect.gen(function* () {
  const resolve = yield* makeServerResolver;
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
      const target = yield* buttonTarget(resolve, command.optionValueOptional("server"), "post");
      if (!target) return;
      const { response, workspaceId } = target;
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
  const resolve = yield* makeServerResolver;
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("remove")
        .setDescription("Remove the sticky slot button from this channel")
        .addStringOption(serverOption),
    Effect.fn("slot.remove")(function* (command) {
      const target = yield* buttonTarget(resolve, command.optionValueOptional("server"), "remove");
      if (!target) return;
      const { response, workspaceId } = target;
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

export const slotCommandLayer = Layer.merge(
  registerGlobalCommandLayer(makeSlotCommand),
  registerGlobalAutocompleteLayer(serverAutocomplete("slot")),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
