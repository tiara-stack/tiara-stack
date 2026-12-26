import { Unstorage } from "dfx-discord-utils/discord/cache";
import { prefixedUnstorageLayer } from "../discord/cache";
import { queuedReceipt } from "../utils/requestReceipt";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import { FeatureFlagName, WorkspaceId } from "sheet-workflow-contracts/values";
import {
  SheetWorkflowHttpClient,
  SheetWorkflowHttpRequestContext,
  type SheetWorkflowHttpClientShape,
  type WorkspacesFeatureFlagsSetAndDeliverInput,
} from "../services";
import { requireString, resolveGuildId } from "../utils/commandHelpers";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";

const featureFlagRejectedMessage = "I couldn't update the feature flag. Please try again.";
const featureFlagUnauthorizedMessage = "Only the TiaraBot owner can change feature flags.";
const featureFlagPendingMessage =
  "The feature-flag update is still processing. I'll update the target server when it finishes.";

export const enqueueFeatureFlag = Effect.fn("featureFlag.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueWorkspacesFeatureFlagsSetAndDeliver">,
  input: Omit<WorkspacesFeatureFlagsSetAndDeliverInput, "responseReference">,
) {
  yield* SheetWorkflowHttpRequestContext.asInteractionUser(() =>
    workflowClient.enqueueWorkspacesFeatureFlagsSetAndDeliver(input),
  )().pipe(
    Effect.matchEffect({
      onSuccess: (reference) =>
        queuedReceipt(
          {
            workspaceId: input.workspaceId,
            operation: `Feature flag ${input.enabled ? "enable" : "disable"} request`,
            reference,
          },
          "Announcement destination: a sendable channel in the target server, if available.",
        ).pipe(
          Effect.flatMap((payload) => response.editReply({ payload })),
          Effect.asVoid,
        ),
      onFailure: (error) => {
        const message = Match.value(error).pipe(
          Match.when(
            Predicate.isTagged("WorkflowInvocationUnauthorized"),
            () => featureFlagUnauthorizedMessage,
          ),
          Match.when(
            Predicate.isTagged("WorkflowTransportUnavailable"),
            () => featureFlagPendingMessage,
          ),
          Match.orElse(() => featureFlagRejectedMessage),
        );
        return response.editReply({ payload: { content: message } }).pipe(Effect.asVoid);
      },
    }),
  );
});

const makeToggleSubCommand = (enabled: boolean) =>
  Effect.gen(function* () {
    const workflowClient = yield* SheetWorkflowHttpClient;

    return yield* CommandHelper.makeSubCommand(
      (builder) =>
        builder
          .setName(enabled ? "enable" : "disable")
          .setDescription(`${enabled ? "Enable" : "Disable"} a server feature flag`)
          .addStringOption((option) =>
            option
              .setName("flag_name")
              .setDescription("The feature flag to change")
              .setRequired(true),
          )
          .addStringOption((option) =>
            option
              .setName("server")
              .setDescription("The server to change the feature flag for")
              .setRequired(true),
          ),
      Effect.fn(`featureFlag.${enabled ? "enable" : "disable"}`)(function* (command) {
        const response = yield* InteractionResponse;
        yield* response.deferReply({ flags: MessageFlags.Ephemeral });

        const serverId = command.optionValueOptional("server");
        const guildId = Option.isSome(serverId)
          ? yield* resolveGuildId(serverId).pipe(Effect.option)
          : Option.none();
        if (Option.isNone(guildId)) {
          yield* response.editReply({
            payload: { content: "Provide a valid server ID to change a feature flag." },
          });
          return;
        }
        const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(guildId.value);
        const flagName = yield* Schema.decodeUnknownEffect(FeatureFlagName)(
          yield* requireString(command.optionValue("flag_name"), "feature flag name"),
        );

        yield* enqueueFeatureFlag(response, workflowClient, {
          workspaceId,
          flagName,
          enabled,
        });
      }),
    );
  });

export const makeFeatureFlagCommand = Effect.gen(function* () {
  const storage = yield* Unstorage;
  const enableSubCommand = yield* makeToggleSubCommand(true);
  const disableSubCommand = yield* makeToggleSubCommand(false);

  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("feature")
        .setDescription("Enable or disable a server feature flag")
        .addSubcommand(() => enableSubCommand.data)
        .addSubcommand(() => disableSubCommand.data)
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        ),
    (command) =>
      command
        .subCommands({
          enable: enableSubCommand.handler,
          disable: disableSubCommand.handler,
        })
        .pipe(Effect.provideService(Unstorage, storage)),
  );
});

export const featureFlagCommandLayer = registerGlobalCommandLayer(makeFeatureFlagCommand).pipe(
  Layer.provide([SheetWorkflowHttpClient.layer, prefixedUnstorageLayer]),
);
