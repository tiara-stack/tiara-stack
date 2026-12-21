import { Interaction } from "dfx-discord-utils";
import { Ix } from "dfx";
import { InteractionsRegistry } from "dfx/gateway";
import { targetingLayer } from "./context";
import { checkinServices, roomAutocompleteDefinition } from "./room";
import { makeRoomPicker } from "./scheduleRooms";
import { makeKickHandler } from "./kickReview";
import { terminalRunFromSubscription } from "../utils/workflowObservation";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";

import { Effect, Layer } from "effect";

import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type MembersKickInput,
  type SheetWorkflowHttpClientShape,
  SheetZeroClient,
  SheetWorkflowHttpRequestContext,
} from "../services";
import { prefixedUnstorageLayer } from "../discord/cache";
import { registerSingleSubCommandLayer } from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

import { registerGlobalAutocompleteLayer } from "../utils/registerGlobalCommandLayer";

const kickEnqueueRejectedMessage = "I couldn't start member cleanup. Please try again.";
const kickEnqueueUnauthorizedMessage = "You aren't allowed to run member cleanup.";
const kickEnqueuePendingMessage =
  "Member cleanup is still processing. I'll update this message when it finishes.";
export const enqueueKick = Effect.fn("kick.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueMembersKick">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: Omit<MembersKickInput, "responseReference">,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "member cleanup",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueMembersKick,
    clientOwnsInvocationId: true,
    rejectedMessage: kickEnqueueRejectedMessage,
    unauthorizedMessage: kickEnqueueUnauthorizedMessage,
    pendingMessage: kickEnqueuePendingMessage,
  });
});

const makeManualSubCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  const zero = yield* SheetZeroClient;
  const handler = yield* makeKickHandler({
    ...(yield* checkinServices),
    review: (target, hour) =>
      SheetWorkflowHttpRequestContext.asInteractionUser(() =>
        Effect.gen(function* () {
          const ref = yield* workflowClient.enqueueMembersKick({
            ...target,
            preview: true,
            ...(hour === undefined ? {} : { hour }),
          });
          const user = yield* Interaction.user();
          const { result } = yield* terminalRunFromSubscription(() =>
            zero.observeMembersKick(user.id, ref),
          );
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
        enqueueKick(response, workflowClient, capabilityStore, input),
      ),
  });
  const registry = yield* InteractionsRegistry;
  const button = yield* makeRoomPicker(handler);
  yield* registry.register(Ix.builder.add(button).catchAllCause(Effect.log));
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("manual")
        .setDescription("Review and remove lockdown roles")
        .addStringOption((o) =>
          o.setName("server").setDescription("Search servers by name").setAutocomplete(true),
        )
        .addStringOption((o) =>
          o.setName("room").setDescription("Choose a running room").setAutocomplete(true),
        )
        .addNumberOption((o) => o.setName("hour").setDescription("Schedule hour to review")),
    (command) => handler.submit(command),
  );
});

export const kickCommandLayer = Layer.mergeAll(
  registerSingleSubCommandLayer({
    commandName: "kick",
    commandDescription: "Review lockdown role cleanup",
    subCommandName: "manual",
    makeSubCommand: makeManualSubCommand,
  }),
  ...(["server", "room"] as const).map((key) =>
    registerGlobalAutocompleteLayer(
      checkinServices.pipe(Effect.map((svc) => roomAutocompleteDefinition(svc, key, "kick"))),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
