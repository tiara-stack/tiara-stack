import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import type { KickReport } from "sheet-workflow-contracts";
import {
  makeKickProgress,
  kickFailure,
  observeWithKickAttempts,
  recordKickAttempt,
} from "../utils/kickAttempts";
import { Interaction } from "dfx-discord-utils";
import { Ix } from "dfx";
import { InteractionsRegistry } from "dfx/gateway";
import { denied, targetingLayer } from "./context";
import {
  runningRoomOption,
  checkinServices,
  roomAutocompleteDefinition,
  roomServerOption,
} from "./room";
import { makeRoomPicker } from "./scheduleRooms";
import { makeKickHandler } from "./kickReview";
import { terminalRunFromSubscription } from "../utils/workflowObservation";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";

import { Unstorage } from "dfx-discord-utils/discord/cache";
import { decodeWorkflowInvocationId, makeWorkflowInvocationId } from "sheet-workflow-http-client";
import { queuedReceipt, RequestRecord, requestKey } from "../utils/requestReceipt";
import { Effect, Layer, Option, Predicate, Schema } from "effect";

import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type MembersKickInput,
  type SheetWorkflowHttpClientShape,
  SheetZeroClient,
  SheetWorkflowHttpRequestContext,
} from "../services";
import { prefixedUnstorageLayer } from "../discord/cache";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

import { registerGlobalAutocompleteLayer } from "../utils/registerGlobalCommandLayer";

const kickEnqueueRejectedMessage = "I couldn't start member cleanup. Please try again.";
const kickEnqueuePendingMessage =
  "Member cleanup is still processing. I'll update this message when it finishes.";
export const enqueueKick = Effect.fn("kick.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueMembersKick">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: Omit<MembersKickInput, "responseReference">,
) {
  const invocationId = yield* makeWorkflowInvocationId();
  const confirmation = (yield* Ix.Interaction).id;
  const requestNumber = input.requestNumber ?? confirmation;
  const storage = yield* Unstorage;
  const owner = yield* Interaction.user();
  const recovery = input.recovery;
  const record = {
    workspaceId: input.workspaceId,
    operation: "Lockdown cleanup",
    reference: { invocationId, contractIdentity: "members.kick", wireVersion: "1" },
  } as const;
  if (!recovery) {
    const receipt = yield* queuedReceipt(record);
    if (!receipt.components)
      return yield* response.editReply({
        payload: { content: "Could not save the cleanup request. No roles removed." },
      });
    yield* response.editReply({
      payload: {
        ...receipt,
        content:
          "Submitting lockdown request #" + requestNumber + ". Check /requests for progress.",
      },
    });
  }
  yield* enqueueSheetWorkflow({
    response,
    operation: "member cleanup",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, requestNumber, responseReference }),
    enqueue: (request) => {
      const send = () => workflowClient.enqueueMembersKick(request, { invocationId });
      if (!recovery) return send();
      return recordKickAttempt(storage, {
        owner: owner.id,
        number: requestNumber,
        root: recovery.invocationId,
        confirmation,
        invocationId,
        ids: input.reviewed?.memberIds ?? [],
      }).pipe(
        Effect.flatMap(({ reject }) =>
          send().pipe(
            Effect.tapError((error) =>
              Predicate.isTagged("WorkflowInvocationUnauthorized")(error) ||
              Predicate.isTagged("WorkflowInputRejected")(error)
                ? reject
                : Effect.void,
            ),
          ),
        ),
      );
    },
    report: (content) =>
      Effect.gen(function* () {
        if (content !== denied || recovery)
          return yield* response.editReply({ payload: { content } });
        yield* Effect.tryPromise(() =>
          storage.compareAndRemoveItem(requestKey(owner.id, confirmation), record),
        ).pipe(Effect.ignore({ log: true }));
        yield* response.editReply({ payload: { content, components: [] } });
      }),
    clientOwnsInvocationId: true,
    rejectedMessage: kickEnqueueRejectedMessage,
    unauthorizedMessage: denied,
    pendingMessage: kickEnqueuePendingMessage + " Request #" + requestNumber,
  });
});

export const loadKickRecovery =
  (
    storage: typeof Unstorage.Service,
    observe: SheetWorkflowHttpClientShape["observeRequest"],
    lookup: typeof BotCapabilityStore.Service.findMemberRoleReceipt,
    progress: Effect.Success<typeof makeKickProgress>,
    reservePreview?: SheetWorkflowHttpClientShape["enqueueMembersKick"],
  ) =>
  (number: string, matchesTarget: (report: KickReport) => boolean) =>
    Effect.gen(function* () {
      const owner = yield* Interaction.user();
      const raw = yield* Effect.tryPromise(() => storage.getItem(requestKey(owner.id, number)));
      const record = Option.getOrUndefined(Schema.decodeUnknownOption(RequestRecord)(raw));
      if (record?.reference.contractIdentity !== "members.kick") return;
      const result = Option.getOrUndefined(
        yield* SheetWorkflowHttpRequestContext.asInteractionUser(() =>
          observeWithKickAttempts(
            storage,
            owner.id,
            number,
            record,
            observe,
            lookup,
            {
              kind: "retry",
              matchesTarget,
              reservePreview,
            },
            progress,
          ),
        )(),
      );
      const failure = kickFailure(result, record.workspaceId);
      if (!failure) return;
      return {
        report: failure.report,
        invocationId: yield* decodeWorkflowInvocationId(record.reference.invocationId),
      };
    });

const makeKickCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  const zero = yield* SheetZeroClient;
  const registry = yield* InteractionsRegistry;
  const storage = yield* Unstorage;
  const handler = yield* makeKickHandler({
    ...(yield* checkinServices),
    recover: loadKickRecovery(
      storage,
      workflowClient.observeRequest,
      capabilityStore.findMemberRoleReceipt,
      yield* makeKickProgress,
      workflowClient.enqueueMembersKick,
    ),
    review: (target, hour, recovery) =>
      SheetWorkflowHttpRequestContext.asInteractionUser(() =>
        Effect.gen(function* () {
          const ref = yield* workflowClient.enqueueMembersKick({
            ...target,
            preview: true,
            ...(recovery ? { recovery } : {}),
            ...(hour === undefined ? {} : { hour }),
          });
          const user = yield* Interaction.user();
          const { result } = yield* terminalRunFromSubscription(() =>
            zero.observeMembersKick(user.id, ref),
          );
          if (result._tag === "Failure") return yield* Effect.fail(result.failure);
          if (
            result._tag !== "Success" ||
            result.value.workspaceId !== target.workspaceId ||
            result.value.runningConversationId !== target.conversationId
          )
            return;
          if (result.value.status === "tooEarly") return "tooEarly" as const;
          if (result.value.status === "missingRole") return "missingRole" as const;
          return result.value.review;
        }),
      )(),
    send: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueKick(response, workflowClient, capabilityStore, input).pipe(
          Effect.provideService(Unstorage, storage),
        ),
      ),
  });
  yield* registry.register(
    Ix.builder.add(yield* makeRoomPicker(handler)).catchAllCause(Effect.log),
  );
  return yield* buildKickCommand(handler.submit);
});

export const buildKickCommand = (
  submit: Effect.Success<ReturnType<typeof makeKickHandler>>["submit"],
) =>
  CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("kick")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        )
        .setDescription("Review and remove lockdown roles")
        .addStringOption(roomServerOption)
        .addStringOption(runningRoomOption)
        .addStringOption((o) =>
          o.setName("retry").setDescription("Original lockdown request number to recheck"),
        )
        .addNumberOption((o) => o.setName("hour").setDescription("Schedule hour to review")),
    (command) => submit(command),
  );

export const kickCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeKickCommand),
  ...(["server", "room"] as const).map((key) =>
    registerGlobalAutocompleteLayer(
      checkinServices.pipe(Effect.map((svc) => roomAutocompleteDefinition(svc, key, "kick"))),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      prefixedUnstorageLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
