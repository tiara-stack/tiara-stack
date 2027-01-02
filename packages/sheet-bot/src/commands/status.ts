import { InteractionsRegistry } from "dfx/gateway";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Ix } from "dfx/index";
import { Effect, Layer } from "effect";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { prefixedUnstorageLayer } from "../discord/cache";
import { discordApplicationLayer } from "../discord/application";
import { discordGatewayLayer } from "../discord/gateway";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type BotCapabilityStoreShape,
  type SheetWorkflowHttpClientShape,
} from "../services";
import { makeResponseReferenceInput } from "../utils/commandHelpers";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

const statusEnqueueRejectedMessage = "I couldn't start the service status check. Please try again.";
const statusEnqueuePendingMessage =
  "I couldn't confirm the status check. The result may still appear in this channel.";
export const makeStatusResponseReferenceInput = makeResponseReferenceInput;

export const enqueueStatus = Effect.fn("status.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply" | "deferReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueServicesDeliverStatus">,
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">,
) {
  if (!(yield* response.deferReply({ flags: MessageFlags.Ephemeral }))) return;
  // Complete the private acknowledgement before the authorized public follow-up.
  yield* response.editReply({
    payload: {
      content: "Checking bot readiness. The report will appear in this channel if authorized.",
    },
  });
  yield* enqueueSheetWorkflow({
    response,
    operation: "status",
    capabilityStore: {
      issueResponseReference: (input) =>
        capabilityStore.issueResponseReference({ ...input, publicFollowUp: true }),
    },
    makeInput: (responseReference) => ({ responseReference }),
    enqueue: workflowClient.enqueueServicesDeliverStatus,
    clientOwnsInvocationId: true,
    rejectedMessage: statusEnqueueRejectedMessage,
    pendingMessage: statusEnqueuePendingMessage,
  });
});

const makeStatusCommand = Effect.gen(function* () {
  const capabilityStore = yield* BotCapabilityStore;
  const workflowClient = yield* SheetWorkflowHttpClient;

  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("status")
        .setDescription("Show service readiness status")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        ),
    Effect.fn("status")(function* () {
      const response = yield* InteractionResponse;
      yield* enqueueStatus(response, workflowClient, capabilityStore);
    }),
  );
});

const makeGlobalStatusCommand = Effect.gen(function* () {
  const statusCommand = yield* makeStatusCommand;

  return CommandHelper.makeGlobalCommand(
    statusCommand.data,
    statusCommand.handler /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as never /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
  );
});

export const statusCommandLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* InteractionsRegistry;
    const command = yield* makeGlobalStatusCommand;

    yield* registry.register(Ix.builder.add(command).catchAllCause(Effect.log));
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      discordGatewayLayer,
      discordApplicationLayer,
      SheetWorkflowHttpClient.layer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
