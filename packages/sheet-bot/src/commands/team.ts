import { ApplicationIntegrationType, InteractionContextType } from "discord-api-types/v10";
import { Effect, Layer } from "effect";
import { CommandHelper } from "dfx-discord-utils/utils";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type TeamsDeliverListInput,
} from "../services";
import { serverOption } from "../utils/commandHelpers";
import { beginUserLookup, makeServerResolver, serverAutocomplete } from "./serverTargets";
import { targetingLayer } from "./context";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

const teamRejectedMessage = "I couldn't load the team list. Please try again.";
const teamUnauthorizedMessage = "You aren't allowed to view that user's teams.";
const teamPendingMessage =
  "The team list is still processing. I'll update this message when it finishes.";

export const makeTeamCommand = Effect.gen(function* () {
  const workflowClient = yield* SheetWorkflowHttpClient;
  const capabilityStore = yield* BotCapabilityStore;
  const resolve = yield* makeServerResolver;

  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("team")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.BotDM,
          InteractionContextType.Guild,
          InteractionContextType.PrivateChannel,
        )
        .setDescription("Get the teams for a user")
        .addUserOption((option) =>
          option.setName("user").setDescription("The user to get the teams for"),
        )
        .addStringOption(serverOption),
    Effect.fn("team.list")(function* (command) {
      const selected = yield* beginUserLookup(command, resolve);
      if (!selected) return;
      const { response, workspaceId, targetUser } = selected;

      yield* enqueueSheetWorkflow({
        response,
        operation: "the team list",
        workspaceId,
        capabilityStore,
        makeInput: (responseReference): TeamsDeliverListInput => ({
          workspaceId,
          targetUserId: targetUser.id,
          targetUsername: targetUser.username,
          responseReference,
        }),
        enqueue: workflowClient.enqueueTeamsDeliverList,
        clientOwnsInvocationId: true,
        rejectedMessage: teamRejectedMessage,
        unauthorizedMessage: teamUnauthorizedMessage,
        pendingMessage: teamPendingMessage,
      });
    }),
  );
});

export const teamCommandLayer = Layer.merge(
  registerGlobalCommandLayer(makeTeamCommand),
  registerGlobalAutocompleteLayer(serverAutocomplete("team")),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
