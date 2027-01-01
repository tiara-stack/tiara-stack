import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";

import { Effect, Layer } from "effect";

import { CommandHelper, type CommandInteractionResponseContext } from "dfx-discord-utils/utils";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type SchedulesDeliverUserScheduleInput,
  type SheetWorkflowHttpClientShape,
} from "../services";
import {
  makeInteractionResponseReferenceInput,
  requireNumber,
  serverOption,
} from "../utils/commandHelpers";
import { targetingLayer } from "./context";
import { beginUserLookup, makeServerResolver, serverAutocomplete } from "./serverTargets";
import {
  registerGlobalAutocompleteLayer,
  registerGlobalCommandLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

const scheduleEnqueueRejectedMessage = "I couldn't start the schedule lookup. Please try again.";
const scheduleEnqueueUnauthorizedMessage = "You aren't allowed to view that user's schedule.";
const scheduleEnqueuePendingMessage =
  "The schedule lookup is still processing. I'll update this message when it finishes.";
type ScheduleWorkflowInput = Omit<SchedulesDeliverUserScheduleInput, "responseReference">;

export const makeScheduleResponseReferenceInput = makeInteractionResponseReferenceInput;

export const enqueueSchedule = Effect.fn("schedule.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueSchedulesDeliverUserSchedule">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: ScheduleWorkflowInput,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "schedule lookup",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueSchedulesDeliverUserSchedule,
    clientOwnsInvocationId: true,
    rejectedMessage: scheduleEnqueueRejectedMessage,
    unauthorizedMessage: scheduleEnqueueUnauthorizedMessage,
    pendingMessage: scheduleEnqueuePendingMessage,
  });
});

export const makeScheduleCommand = Effect.gen(function* () {
  const resolve = yield* makeServerResolver;
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;

  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("schedule")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        )
        .setDescription("Get your schedule (fill/overfill/standby) for a day")
        .addNumberOption((option) =>
          option.setName("day").setDescription("The day to get the schedule for").setRequired(true),
        )
        .addUserOption((option) =>
          option.setName("user").setDescription("The user to get the schedule for"),
        )
        .addStringOption(serverOption),
    Effect.fn("schedule.list")(function* (command) {
      const selected = yield* beginUserLookup(command, resolve);
      if (!selected) return;
      const { response, workspaceId, targetUser } = selected;
      const day = yield* requireNumber(command.optionValue("day"), "day");
      yield* enqueueSchedule(response, workflowClient, capabilityStore, {
        workspaceId,
        day,
        targetUserId: targetUser.id,
        targetUsername: targetUser.username,
      });
    }),
  );
});

export const scheduleCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeScheduleCommand),
  registerGlobalAutocompleteLayer(serverAutocomplete("schedule")),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
