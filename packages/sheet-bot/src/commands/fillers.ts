import { MembersCache } from "dfx-discord-utils/discord/cache";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Effect, Layer, Schema } from "effect";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type SchedulesDeliverChannelFillersInput,
  type SheetWorkflowHttpClientShape,
  SheetZeroClient,
} from "../services";
import { prefixedUnstorageLayer } from "../discord/cache";
import { discordConfigLayer } from "../discord/config";
import {
  makeRoomAutocomplete,
  makeRoomHandler,
  makeRoomPicker,
  lookupReads,
  type LookupDeps,
} from "./scheduleRooms";
import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

const fillersEnqueueRejectedMessage = "I couldn't start the filler lookup. Please try again.";
const fillersEnqueueUnauthorizedMessage = "You aren't allowed to view fillers in that workspace.";
const fillersEnqueuePendingMessage =
  "The filler lookup is still processing. I'll update this message when it finishes.";

type ChannelFillersWorkflowInput = Omit<SchedulesDeliverChannelFillersInput, "responseReference">;

export const enqueueChannelFillers = Effect.fn("fillers.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueSchedulesDeliverChannelFillers">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: ChannelFillersWorkflowInput,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "filler lookup",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueSchedulesDeliverChannelFillers,
    clientOwnsInvocationId: true,
    rejectedMessage: fillersEnqueueRejectedMessage,
    unauthorizedMessage: fillersEnqueueUnauthorizedMessage,
    pendingMessage: fillersEnqueuePendingMessage,
  });
});

const HourRange = Schema.Struct({
  startHour: Schema.Int,
  finishHour: Schema.Int,
}).check(
  Schema.makeFilter(({ finishHour, startHour }) =>
    startHour <= finishHour
      ? undefined
      : "The start hour must be less than or equal to the finish hour",
  ),
);

export const makeFillersHandler = <R, A>(deps: LookupDeps<typeof HourRange.Type, R, A>) =>
  makeRoomHandler(deps, "fillers", (read: (key: "start_hour" | "end_hour") => number) =>
    Schema.decodeUnknownEffect(HourRange)({
      startHour: read("start_hour"),
      finishHour: read("end_hour"),
    }),
  );
export const fillersCommandLayer = Layer.unwrap(
  Effect.gen(function* () {
    const workflow = yield* SheetWorkflowHttpClient;
    const store = yield* BotCapabilityStore;
    const handler = yield* makeFillersHandler({
      ...(yield* lookupReads),
      deliver: (input) =>
        Effect.flatMap(InteractionResponse, (response) =>
          enqueueChannelFillers(response, workflow, store, input),
        ),
    });
    return Layer.mergeAll(
      registerGlobalCommandLayer(
        CommandHelper.makeCommand(
          (builder) =>
            builder
              .setName("fillers")
              .setDescription("List unique fillers for a scheduled room")
              .setIntegrationTypes(
                ApplicationIntegrationType.GuildInstall,
                ApplicationIntegrationType.UserInstall,
              )
              .setContexts(
                InteractionContextType.BotDM,
                InteractionContextType.Guild,
                InteractionContextType.PrivateChannel,
              )
              .addIntegerOption((o) =>
                o.setName("start_hour").setDescription("First schedule hour").setRequired(true),
              )
              .addIntegerOption((o) =>
                o.setName("end_hour").setDescription("Last schedule hour").setRequired(true),
              )
              .addStringOption((o) =>
                o.setName("room").setAutocomplete(true).setDescription("Scheduled room"),
              )
              .addStringOption((o) => o.setName("server").setDescription("Target server ID")),
          handler.submit,
        ),
      ),
      registerGlobalAutocompleteLayer(makeRoomPicker(handler)),
      registerGlobalAutocompleteLayer(makeRoomAutocomplete("fillers")),
    );
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      SheetWorkflowHttpClient.layer,
      SheetZeroClient.layer,
      MembersCache.layer.pipe(Layer.provide([prefixedUnstorageLayer, discordConfigLayer])),
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
