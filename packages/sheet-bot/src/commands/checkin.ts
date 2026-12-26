import { Interaction } from "dfx-discord-utils";
import { targetingLayer } from "./context";
import { runningRoomOption, checkinServices, roomAutocompleteDefinition } from "./room";
import { makeRoomPicker } from "./scheduleRooms";
import { currentCheckinTarget, makeSendHandler } from "./checkinSend";
import { terminalRunFromSubscription } from "../utils/workflowObservation";
import { Effect, Layer, Option, Schema } from "effect";
import { Ix } from "dfx/index";
import { makeWorkflowInvocationId } from "sheet-workflow-http-client";
import { safeCheckinRetry } from "../utils/requestObservation";
import {
  type CheckinTarget,
  RequestRecord,
  requestKey,
  retryClaimKey,
  RetryClaim,
  queuedReceipt,
} from "../utils/requestReceipt";
import { MembersCache, Unstorage } from "dfx-discord-utils/discord/cache";
import { InteractionsRegistry } from "dfx/gateway";
import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import { loadInteractionWorkspaceCapabilities } from "./sheet";
import { makeTestHandler } from "./checkinTest";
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
import { makeResponseReferenceInput } from "../utils/commandHelpers";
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
const checkinEnqueuePendingMessage = "Delivery unconfirmed. Check status on the original request.";
const checkinTestAutoEnqueuePendingMessage =
  "The auto check-in test is still processing. I'll update this message when it finishes.";

export const makeCheckinResponseReferenceInput = makeResponseReferenceInput;

export const enqueueCheckin = Effect.fn("checkin.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueCheckinsOpen">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: CheckinWorkflowInput,
  checkin: typeof CheckinTarget.Type,
  retryNumber?: string,
) {
  const invocationId = yield* makeWorkflowInvocationId();
  const storage = yield* Unstorage;
  const user = yield* Interaction.user();
  const number = (yield* Ix.Interaction).id;
  const record = {
    workspaceId: input.workspaceId,
    operation: "Check-in",
    checkin,
    reference: { contractIdentity: "checkins.open", wireVersion: "1", invocationId },
  } as const;
  const claimKey = retryNumber ? retryClaimKey(user.id, retryNumber) : undefined;
  let dispatched = false;
  const claim = { number, invocationId } satisfies typeof RetryClaim.Type;
  const cleanup = Effect.gen(function* () {
    if (dispatched) return;
    // Never remove a different confirmation's receipt or retry claim.
    yield* Effect.tryPromise(() =>
      storage.compareAndRemoveItem(requestKey(user.id, number), record),
    ).pipe(Effect.ignore({ log: true }));
    if (claimKey)
      yield* Effect.tryPromise(() => storage.compareAndRemoveItem(claimKey, claim)).pipe(
        Effect.ignore({ log: true }),
      );
  });
  yield* Effect.gen(function* () {
    if (claimKey) {
      const claimed = yield* Effect.tryPromise(() =>
        storage.setItemIfAbsent(claimKey, claim, { ttl: 30 * 24 * 60 * 60 }),
      ).pipe(
        Effect.uninterruptible,
        Effect.orElseSucceed(() => false),
      );
      if (!claimed)
        return yield* response.editReply({
          payload: { content: "Retry unavailable. Check status on the original request." },
        });
    }
    // Publish before dispatch so a fast workflow summary always wins the edit race.
    const receipt = yield* queuedReceipt(record, undefined, "starting");
    if (!("components" in receipt))
      return yield* response.editReply({
        payload: { content: "Could not save the request. No check-in sent." },
      });
    yield* response.editReply({ payload: receipt });

    yield* enqueueSheetWorkflow({
      response,
      operation: "check-in",
      workspaceId: input.workspaceId,
      capabilityStore,
      makeInput: (responseReference) => ({ ...input, responseReference }),
      enqueue: (request) =>
        Effect.suspend(() => {
          dispatched = true;
          return workflowClient.enqueueCheckinsOpen(request, { invocationId });
        }),
      report: (content) => {
        if (content === checkinEnqueuePendingMessage) return Effect.void;
        dispatched = false;
        return response.editReply({ payload: { content, components: [] } });
      },
      clientOwnsInvocationId: true,
      rejectedMessage: checkinEnqueueRejectedMessage,
      unauthorizedMessage: checkinEnqueueUnauthorizedMessage,
      pendingMessage: checkinEnqueuePendingMessage,
    });
  }).pipe(Effect.ensuring(cleanup));
});

export const enqueueCheckinTestAuto = Effect.fn("checkin.testAutoEnqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueCheckinsTestAuto">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
  input: CheckinTestAutoWorkflowInput,
) {
  // Complete the private defer before Discord can treat a follow-up as its edit.
  yield* response.editReply({
    payload: { content: "Starting the test. The summary will appear in this channel." },
  });
  yield* enqueueSheetWorkflow({
    response,
    operation: "auto check-in test",
    workspaceId: input.workspaceId,
    capabilityStore: {
      issueResponseReference: (details) =>
        capabilityStore.issueResponseReference({ ...details, publicFollowUp: true }),
    },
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

const registerReview = (
  handler: Parameters<
    typeof makeRoomPicker<
      Ix.Interaction | Ix.MessageComponentData | InteractionResponse | Interaction.InteractionToken,
      unknown
    >
  >[0],
) =>
  Effect.gen(function* () {
    const registry = yield* InteractionsRegistry;
    const button = yield* makeRoomPicker(handler);
    yield* registry.register(Ix.builder.add(button).catchAllCause(Effect.log));
  });

const makeManualSubCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  const zero = yield* SheetZeroClient;
  const storage = yield* Unstorage;
  const services = yield* checkinServices;
  const handler = yield* makeSendHandler({
    recover: (number) =>
      Effect.gen(function* () {
        const owner = yield* Interaction.user();
        const key = requestKey(owner.id, number);
        const record = yield* Effect.tryPromise(() => storage.getItem(key)).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RequestRecord)),
        );
        if (
          record.reference.contractIdentity !== "checkins.open" ||
          !record.checkin ||
          (yield* Effect.tryPromise(() => storage.hasItem(retryClaimKey(owner.id, number))))
        )
          return;
        const result = yield* SheetWorkflowHttpRequestContext.asInteractionUser(() =>
          workflowClient.observeRequest(record.reference),
        )();
        if (Option.isSome(result) && safeCheckinRetry(result.value))
          return currentCheckinTarget(record.workspaceId, record.checkin, yield* services.servers);
      }),
    ...services,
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
    send: (input, target, retryNumber) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueCheckin(response, workflowClient, capabilityStore, input, target, retryNumber).pipe(
          Effect.provideService(Unstorage, storage),
        ),
      ),
  });
  yield* registerReview(handler);
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("send")
        .setDescription("Send a check-in to a running room")
        .addStringOption((o) =>
          o.setName("server").setDescription("Search servers by name").setAutocomplete(true),
        )
        .addStringOption(runningRoomOption)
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

  const zero = yield* SheetZeroClient;
  const { rooms, monitor } = yield* checkinServices;
  const handler = yield* makeTestHandler({
    rooms,
    monitor,
    capabilities: (server) =>
      loadInteractionWorkspaceCapabilities(
        workflowClient,
        zero.observeAuthorizationLoadWorkspaceCapabilities,
        server,
      ),
    send: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueCheckinTestAuto(response, workflowClient, capabilityStore, input),
      ),
  });
  yield* registerReview(handler);
  return yield* testSubCommand(handler.submit);
});

export const testSubCommand = <R, E>(
  submit: (hour: number | undefined) => Effect.Effect<unknown, E, R>,
) =>
  CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("test")
        .setDescription("Review and test automatic check-in delivery in this server")
        .addIntegerOption((option) =>
          option.setName("hour").setDescription("The hour to test automatic check-in for"),
        ),
    (command) => submit(Option.getOrUndefined(command.optionValueOptional("hour"))),
  );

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
        edit: savedMessageSubCommand.handler,
        test: testAutoSubCommand.handler,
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
