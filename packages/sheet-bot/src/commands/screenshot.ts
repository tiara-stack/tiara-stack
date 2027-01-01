import { discordGatewayLayer } from "../discord/gateway";
import {
  makeRoomAutocomplete,
  makeRoomHandler,
  makeRoomPicker,
  monitorLookups,
  type LookupDeps,
} from "./scheduleRooms";
import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import { targetingLayer } from "./context";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Effect, Layer } from "effect";

import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type ScreenshotsCaptureAndDeliverInput,
  type SheetWorkflowHttpClientShape,
} from "../services";
import { prefixedUnstorageLayer } from "../discord/cache";

import { requireNumber, requiredDayOption } from "../utils/commandHelpers";
import {
  registerGlobalAutocompleteLayer,
  registerGlobalCommandLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

const screenshotEnqueueRejectedMessage = "I couldn't start the screenshot. Please try again.";
const screenshotEnqueueUnauthorizedMessage = "You aren't allowed to capture screenshots.";
const screenshotEnqueuePendingMessage =
  "The screenshot is still processing. I'll update this message when it finishes.";
export const enqueueScreenshot = Effect.fn("screenshot.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueScreenshotsCaptureAndDeliver">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: Omit<ScreenshotsCaptureAndDeliverInput, "responseReference">,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "screenshot",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueScreenshotsCaptureAndDeliver,
    clientOwnsInvocationId: true,
    rejectedMessage: screenshotEnqueueRejectedMessage,
    unauthorizedMessage: screenshotEnqueueUnauthorizedMessage,
    pendingMessage: screenshotEnqueuePendingMessage,
  });
});

export const makeScreenshotHandler = <R, A>(deps: LookupDeps<{ day: number }, R, A>) =>
  makeRoomHandler(deps, "screenshot", (read: (key: "day") => number) =>
    requireNumber(read("day"), "day").pipe(Effect.map((day) => ({ day }))),
  );
const makeHandlers = Effect.gen(function* () {
  const workflow = yield* SheetWorkflowHttpClient;
  const store = yield* BotCapabilityStore;
  const reads = yield* monitorLookups;
  const handler = yield* makeScreenshotHandler({
    ...reads,
    deliver: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueScreenshot(response, workflow, store, input),
      ),
  });
  return { handler, reads };
});
type Handlers = Effect.Success<typeof makeHandlers>["handler"];
const makeScreenshotCommand = (handler: Handlers) =>
  Effect.gen(function* () {
    return yield* CommandHelper.makeCommand(
      (builder) =>
        builder
          .setName("screenshot")
          .setDescription("Day screenshot command")
          .addNumberOption(requiredDayOption("The day to capture"))
          .addStringOption((o) =>
            o.setName("room").setAutocomplete(true).setDescription("Scheduled room to capture"),
          )
          .addStringOption((o) =>
            o
              .setName("server")
              .setDescription("Search servers by name or enter an ID")
              .setAutocomplete(true),
          )
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.BotDM,
            InteractionContextType.Guild,
            InteractionContextType.PrivateChannel,
          ),
      handler.submit,
    );
  });

export const screenshotCommandLayer = Layer.unwrap(
  makeHandlers.pipe(
    Effect.map(({ handler, reads }) =>
      Layer.mergeAll(
        registerGlobalCommandLayer(makeScreenshotCommand(handler)),
        registerGlobalAutocompleteLayer(makeRoomPicker(handler)),
        registerGlobalAutocompleteLayer(Effect.succeed(reads.serverAutocomplete("screenshot"))),
        registerGlobalAutocompleteLayer(Effect.succeed(makeRoomAutocomplete("screenshot", reads))),
      ),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      discordGatewayLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
