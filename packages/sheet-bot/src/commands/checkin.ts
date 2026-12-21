import { Interaction } from "dfx-discord-utils";
import { targetingLayer } from "./context";
import { checkinServices, roomAutocompleteDefinition } from "./room";
import { makeRoomPicker } from "./scheduleRooms";
import { makeSendHandler } from "./checkinSend";
import { terminalRunFromSubscription } from "../utils/workflowObservation";
import { Effect, Layer, Option, Schema, pipe } from "effect";
import { Ix } from "dfx/index";
import { MembersCache } from "dfx-discord-utils/discord/cache";
import { InteractionsRegistry } from "dfx/gateway";
import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import { WorkspaceId } from "sheet-workflow-contracts/values";
import { discordGatewayLayer } from "../discord/gateway";
import { discordConfigLayer } from "../discord/config";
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
  type CheckinsOpenInput,
  type CheckinsTestAutoInput,
  type SheetWorkflowHttpClientShape,
  SheetZeroClient,
  SheetWorkflowHttpRequestContext,
} from "../services";
import { discordApplicationLayer } from "../discord/application";
import {
  makeResponseReferenceInput,
  resolveChannelId,
  resolveGuildId,
} from "../utils/commandHelpers";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";
import { makeChannelNameAutocomplete } from "../utils/channelNameAutocomplete";
import { registerGlobalAutocompleteLayer } from "../utils/registerGlobalCommandLayer";
import {
  makeSavedMessageEditButtonDefinition,
  makeSavedMessageModalDefinition,
  makeSavedMessageSubCommand,
} from "./checkinSavedMessage";

type CheckinWorkflowInput = Omit<CheckinsOpenInput, "responseReference">;
type CheckinTestAutoWorkflowInput = Omit<CheckinsTestAutoInput, "responseReference">;

const checkinEnqueueRejectedMessage = "I couldn't start the check-in. Please try again.";
const checkinEnqueueUnauthorizedMessage =
  "You aren't allowed to start a check-in for that workspace.";
const checkinTestAutoEnqueueRejectedMessage =
  "I couldn't start the auto check-in test. Please try again.";
const checkinTestAutoEnqueueUnauthorizedMessage =
  "You aren't allowed to test auto check-in for that workspace.";
const checkinEnqueuePendingMessage =
  "The check-in is still processing. I'll update this message when it finishes.";
const checkinTestAutoEnqueuePendingMessage =
  "The auto check-in test is still processing. I'll update this message when it finishes.";

export const makeCheckinResponseReferenceInput = makeResponseReferenceInput;

export const enqueueCheckin = Effect.fn("checkin.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueCheckinsOpen">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: CheckinWorkflowInput,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "check-in",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueCheckinsOpen,
    clientOwnsInvocationId: true,
    rejectedMessage: checkinEnqueueRejectedMessage,
    unauthorizedMessage: checkinEnqueueUnauthorizedMessage,
    pendingMessage: checkinEnqueuePendingMessage,
  });
});

export const enqueueCheckinTestAuto = Effect.fn("checkin.testAutoEnqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueCheckinsTestAuto">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: CheckinTestAutoWorkflowInput,
) {
  // fallow-ignore-next-line code-duplication
  yield* enqueueSheetWorkflow({
    response,
    operation: "auto check-in test",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueCheckinsTestAuto,
    clientOwnsInvocationId: true,
    rejectedMessage: checkinTestAutoEnqueueRejectedMessage,
    unauthorizedMessage: checkinTestAutoEnqueueUnauthorizedMessage,
    pendingMessage: checkinTestAutoEnqueuePendingMessage,
  });
});

const previewQuery = (runningConversationId: string, hour: number | undefined) =>
  hour === undefined ? { runningConversationId } : { runningConversationId, hour };

const makeManualSubCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  const zero = yield* SheetZeroClient;
  const handler = yield* makeSendHandler({
    ...(yield* checkinServices),
    review: (workspaceId, runningConversationId, hour) =>
      SheetWorkflowHttpRequestContext.asInteractionUser(() =>
        Effect.gen(function* () {
          const ref = yield* workflowClient.enqueueSchedulesLoadRooms({
            workspaceId,
            query: previewQuery(runningConversationId, hour),
          });
          const user = yield* Interaction.user();
          const { result } = yield* terminalRunFromSubscription(() =>
            zero.observeSchedulesLoadRooms(user.id, ref),
          );
          if (
            result._tag !== "Success" ||
            result.value.workspaceId !== workspaceId ||
            !result.value.checkin
          )
            return yield* Effect.fail(new Error("Check-in preview unavailable"));
          return result.value.checkin;
        }),
      )(),
    send: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueCheckin(response, workflowClient, capabilityStore, input),
      ),
  });
  const registry = yield* InteractionsRegistry;
  const button = yield* makeRoomPicker(handler);
  yield* registry.register(Ix.builder.add(button).catchAllCause(Effect.log));
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("send")
        .setDescription("Send a check-in to a running room")
        .addStringOption((o) =>
          o.setName("server").setDescription("Search servers by name").setAutocomplete(true),
        )
        .addStringOption((o) =>
          o.setName("room").setDescription("Choose a running room").setAutocomplete(true),
        )
        .addNumberOption((o) => o.setName("hour").setDescription("The hour to check in users for"))
        .addStringOption((o) =>
          o
            .setName("template")
            .setDescription("Optional Handlebars template for the check-in message"),
        ),
    (command) => handler.submit(command),
  );
});

const makeTestAutoSubCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("test_auto")
        .setDescription("Test automatic check-in configuration")
        .addStringOption((option) =>
          option.setName("server_id").setDescription("The server to test auto check-in for"),
        )
        .addNumberOption((option) =>
          option.setName("hour").setDescription("The hour to test automatic check-in for"),
        ),
    Effect.fn("checkin.test_auto")(function* (command) {
      const response = yield* InteractionResponse;
      yield* response.deferReply({});

      const guildId = yield* resolveGuildId(command.optionValueOptional("server_id"));
      const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(guildId);
      const anchorChannelId = yield* resolveChannelId(Option.none());

      yield* enqueueCheckinTestAuto(response, workflowClient, capabilityStore, {
        workspaceId,
        anchorConversationId: anchorChannelId,
        ...pipe(
          command.optionValueOptional("hour"),
          Option.match({
            onSome: (hour) => ({ hour }),
            onNone: () => ({}),
          }),
        ),
      });
    }),
  );
});

const makeCheckinCommand = Effect.gen(function* () {
  const manualSubCommand = yield* makeManualSubCommand;
  const savedMessageSubCommand = yield* makeSavedMessageSubCommand;
  const testAutoSubCommand = yield* makeTestAutoSubCommand;

  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("checkin")
        .setDescription("Checkin commands")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        )
        .addSubcommand(() => manualSubCommand.data)
        .addSubcommand(() => savedMessageSubCommand.data)
        .addSubcommand(() => testAutoSubCommand.data),
    (command) =>
      command.subCommands({
        send: manualSubCommand.handler,
        saved: savedMessageSubCommand.handler,
        test_auto: testAutoSubCommand.handler,
      }),
  );
});

const makeGlobalCheckinCommand = Effect.gen(function* () {
  const checkinCommand = yield* makeCheckinCommand;

  return CommandHelper.makeGlobalCommand(
    checkinCommand.data,
    checkinCommand.handler /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as never /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
  );
});

export const checkinCommandLayer = Layer.mergeAll(
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* InteractionsRegistry;
      const command = yield* makeGlobalCheckinCommand;
      const savedMessageModal = yield* makeSavedMessageModalDefinition;
      const savedMessageEditButton = yield* makeSavedMessageEditButtonDefinition;

      yield* registry.register(Ix.builder.add(command).catchAllCause(Effect.log));
      const savedMessageModalBuilder = Ix.builder

        .add<never, never>(
          savedMessageModal /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as never /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
        )

        .add<never, never>(
          savedMessageEditButton /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as never /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
        )
        .catchAllCause(Effect.log);
      yield* registry.register(savedMessageModalBuilder);
    }),
  ),
  registerGlobalAutocompleteLayer(makeChannelNameAutocomplete("checkin")),
  ...(["server", "room"] as const).map((key) =>
    registerGlobalAutocompleteLayer(
      checkinServices.pipe(Effect.map((svc) => roomAutocompleteDefinition(svc, key, "checkin"))),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      discordGatewayLayer,
      discordApplicationLayer,
      targetingLayer,
      MembersCache.layer.pipe(Layer.provide([prefixedUnstorageLayer, discordConfigLayer])),
      prefixedUnstorageLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
