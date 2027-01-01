import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import { Ix } from "dfx";
import { Effect, Layer, Option } from "effect";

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
  deferEphemeralReply,
  resolveGuildId,
  decodeWorkflowWorkspaceId,
  isDiscordSnowflakeId,
  serverOption,
  resolveTargetUserIdentity,
} from "../utils/commandHelpers";
import {
  contextAutocompleteDefinition,
  denied,
  makeReads,
  resolveServer,
  targetingLayer,
} from "./context";
import { loadInteractionWorkspaceCapabilities } from "./sheet";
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

const scheduleReads = Effect.gen(function* () {
  const base = yield* makeReads;
  return {
    ...base,
    requireAccess: (id: string) =>
      loadInteractionWorkspaceCapabilities(base.workflow, base.observe, id).pipe(
        Effect.filterOrFail(
          (c) => c.workspaceId === id && c.capabilities.includes("member"),
          () => new Error(denied),
        ),
        Effect.asVoid,
      ),
  };
});
type ResolveChoice = (value: string) => Effect.Effect<string | undefined, unknown, Ix.Interaction>;
const buildSchedule = (resolve: ResolveChoice) =>
  Effect.gen(function* () {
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
            option
              .setName("day")
              .setDescription("The day to get the schedule for")
              .setRequired(true),
          )
          .addUserOption((option) =>
            option.setName("user").setDescription("The user to get the schedule for"),
          )
          .addStringOption((o) =>
            serverOption(o)
              .setDescription("Search servers by name or enter an ID")
              .setAutocomplete(true),
          ),
      Effect.fn("schedule.list")(function* (command) {
        const response = yield* deferEphemeralReply;
        const explicit = Option.getOrUndefined(command.optionValueOptional("server"));
        const selected = yield* (
          explicit === undefined ? resolveGuildId(Option.none()) : resolve(explicit)
        ).pipe(Effect.catch(() => Effect.succeed(undefined)));
        if (!selected) return yield* response.editReply({ payload: { content: denied } });
        const workspaceId = yield* decodeWorkflowWorkspaceId(selected);
        const day = yield* requireNumber(command.optionValue("day"), "day");
        const targetUser = yield* resolveTargetUserIdentity(
          command.optionUserValueOptional("user"),
        );

        yield* enqueueSchedule(response, workflowClient, capabilityStore, {
          workspaceId,
          day,
          targetUserId: targetUser.id,
          targetUsername: targetUser.username,
        });
      }),
    );
  });

export const makeScheduleCommand = scheduleReads.pipe(
  Effect.flatMap((reads) =>
    buildSchedule((value) =>
      isDiscordSnowflakeId(value)
        ? reads.requireAccess(value).pipe(Effect.as(value))
        : resolveServer(reads, undefined, value).pipe(Effect.map((s) => s?.id)),
    ),
  ),
);
export const scheduleCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeScheduleCommand),
  registerGlobalAutocompleteLayer(
    scheduleReads.pipe(
      Effect.map((reads) => contextAutocompleteDefinition(reads, "server", "schedule")),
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
