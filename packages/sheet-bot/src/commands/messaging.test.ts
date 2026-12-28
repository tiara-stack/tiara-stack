import { Unstorage } from "dfx-discord-utils/discord/cache";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import type { APIChatInputApplicationCommandInteraction } from "dfx/types";
import {
  InteractionResponse,
  InteractionToken,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandOptionType as Type,
  ApplicationCommandType,
  ChannelType,
  InteractionType,
  Locale,
  MessageFlags,
} from "discord-api-types/v10";
import {
  Context,
  Data,
  Effect,
  ConfigProvider,
  Deferred,
  Layer,
  Schema,
  Option,
  Stream,
} from "effect";
import { ResponseReference } from "sheet-bot-api";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  SheetWorkflowHttpRequestContext,
} from "../services";
import { makeFeatureFlagCommand } from "./featureFlags";
import { makePreferenceCommand } from "./preference";

class Unauthorized extends Data.TaggedError("WorkflowInvocationUnauthorized")<{
  message: string;
}> {}
const guild = "123456789012345680";
const otherUserId = "123456789012345684";
const targetGuildId = "123456789012345682";
const ownerUserId = "123456789012345683";
const referenceFor = (user: string) =>
  Schema.decodeUnknownSync(ResponseReference)("response-" + user);
const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");

const unusedWorkflow = {
  enqueue: () => Effect.die("Unexpected workflow enqueue"),
  get: () => Stream.die("Unexpected workflow read"),
  list: () => Stream.die("Unexpected workflow list"),
};

const commands = { feature: makeFeatureFlagCommand, dm: makePreferenceCommand };
const makeHarness = (
  name: keyof typeof commands,
  userId: string,
  done: Deferred.Deferred<void>,
) => {
  const calls: unknown[] = [];
  const replies: unknown[] = [];
  const capture = <const Identity extends string>(contractIdentity: Identity, input: unknown) =>
    Effect.gen(function* () {
      const actor = Option.getOrThrow(yield* Effect.serviceOption(SheetWorkflowHttpRequestContext));
      if (name === "feature" && actor.discordUserId !== ownerUserId)
        return yield* Effect.fail(new Unauthorized({ message: "Owner required" }));
      calls.push({ actor, input, contractIdentity });
      if (name === "dm") yield* Deferred.succeed(done, undefined);
      return { invocationId, contractIdentity, wireVersion: "1" as const };
    });
  const services = Layer.mergeAll(
    Unstorage.memoryLayer,
    Layer.mock(SheetWorkflowHttpClient, {
      authorizationLoadWorkspaceCapabilities: unusedWorkflow,
      sheetsVerifyMetadata: unusedWorkflow,
      checkinMessagesLoad: unusedWorkflow,
      checkinMessagesSave: unusedWorkflow,
      enqueueWorkspacesFeatureFlagsSetAndDeliver: (input) =>
        capture("workspaces.featureFlags.setAndDeliver", input),
      enqueuePreferencesDeliverStatus: (input) => capture("preferences.deliverStatus", input),
      enqueuePreferencesUpdateAndDeliver: (input) => capture("preferences.updateAndDeliver", input),
    }),
    Layer.mock(BotCapabilityStore, {
      issueResponseReference: (input) => {
        calls.push(input);
        return Effect.succeed(referenceFor(userId));
      },
    }),
  );
  const unexpected = () => Effect.die("unexpected interaction response");
  const response: CommandInteractionResponseContext = {
    getAcknowledgementState: Effect.succeed("deferred-reply"),
    reply: unexpected,
    showModal: unexpected,
    replyWithFiles: unexpected,
    deferReply: (payload) =>
      Effect.sync(() => {
        replies.push(payload);
        return true;
      }),
    followUp: unexpected,
    editReply: ({ payload }) => {
      replies.push(payload);
      return Deferred.succeed(done, undefined);
    },
    editReplyWithFiles: unexpected,
    respondWithError: (error) => Deferred.die(done, error),
    awaitInitialResponse: Deferred.await(done).pipe(
      Effect.as({ files: [], payload: { type: 5 as const } }),
    ),
  };

  return { calls, replies, services, response };
};
const Harness = Context.Service<ReturnType<typeof makeHarness>>("MessagingTestHarness");

const run = (
  name: "feature" | "dm",
  userId: string,
  options: NonNullable<APIChatInputApplicationCommandInteraction["data"]["options"]>,
) =>
  Effect.gen(function* () {
    const interaction: APIChatInputApplicationCommandInteraction = {
      id: "123456789012345678",
      application_id: "application-1",
      type: InteractionType.ApplicationCommand,
      data: {
        id: "command-1",
        name,
        type: ApplicationCommandType.ChatInput,
        options,
      },
      user: {
        id: userId,
        username: "test-user",
        discriminator: "0001",
        global_name: "test-user",
        avatar: null,
      },
      channel_id: "123456789012345681",
      channel: { id: "123456789012345681", type: ChannelType.GuildText },
      token: "token-" + userId,
      version: 1,
      app_permissions: "0",
      locale: Locale.EnglishUS,
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 8000000,
      guild: { id: guild, features: [], locale: Locale.EnglishUS },
    };
    const done = yield* Deferred.make<void>();
    return yield* Effect.gen(function* () {
      const { calls, replies, services, response } = yield* Harness;
      const command = yield* Effect.gen(function* () {
        return yield* commands[name];
      }).pipe(Effect.provide(services));
      expect(command.data.name).toBe(name);
      if (name === "feature") {
        for (const action of command.data.options) {
          expect(action.options).toContainEqual(
            expect.objectContaining({ name: "server", required: true }),
          );
        }
      }
      yield* command.handler(new CommandHelper(interaction)).pipe(
        Effect.provideService(InteractionResponse, response),
        Effect.provideService(Ix.Interaction, interaction),
        Effect.provide(
          InteractionToken.testLayer({
            applicationId: interaction.application_id,
            token: interaction.token,
          }),
        ),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
        ),
      );
      expect(replies[0]).toEqual({ flags: MessageFlags.Ephemeral });

      return { calls, replies };
    }).pipe(Effect.provide(Layer.sync(Harness, () => makeHarness(name, userId, done))));
  });
const flag = {
  type: Type.String,
  name: "flag_name",
  value: "team-submission-confirmations",
} as const;
it.effect("requires an explicit feature server even inside a guild", () =>
  Effect.gen(function* () {
    const result = yield* run("feature", ownerUserId, [
      { type: Type.Subcommand, name: "enable", options: [flag] },
    ]);
    expect(result.calls).toEqual([]);
    expect(result.replies[1]).toEqual({
      content: "Provide a valid server ID to change a feature flag.",
    });
  }),
);
const server = { type: Type.String, name: "server", value: targetGuildId } as const;
const platform = { type: Type.String, name: "platform", value: "discord" } as const;
const client = { type: Type.String, name: "client_id", value: "selected-client" } as const;
for (const action of ["enable", "disable"] as const) {
  it.effect(`queues feature ${action} for the explicit server`, () =>
    Effect.gen(function* () {
      const result = yield* run("feature", ownerUserId, [
        { type: Type.Subcommand, name: action, options: [flag, server] },
      ]);
      expect(result.calls).toEqual([
        {
          actor: { discordUserId: ownerUserId },
          contractIdentity: "workspaces.featureFlags.setAndDeliver",
          input: { workspaceId: targetGuildId, flagName: flag.value, enabled: action === "enable" },
        },
      ]);
      expect(result.replies[1]).toEqual({
        content: [
          `Feature flag ${action} request queued.`,
          "Announcement destination: a sendable channel in the target server, if available.",
          `Request #123456789012345678 · Server ${targetGuildId}`,
          "Use /requests with this number to check later.",
        ].join("\n"),
        components: [
          expect.objectContaining({
            components: [
              expect.objectContaining({
                label: "Check status",
                custom_id: "request:123456789012345678",
              }),
            ],
          }),
        ],
      });
    }),
  );
}
for (const kind of ["checkin", "monitor"] as const) {
  for (const action of ["status", "enable", "disable"] as const) {
    it.effect(`dispatches /dm ${kind} ${action} to the caller's private response`, () =>
      Effect.gen(function* () {
        const result = yield* run("dm", ownerUserId, [
          {
            type: Type.SubcommandGroup,
            name: kind,
            options: [
              {
                type: Type.Subcommand,
                name: action,
                options: action === "enable" ? [platform, client] : [platform],
              },
            ],
          },
        ]);
        expect(result.calls).toEqual([
          expect.objectContaining({
            interactionToken: "token-" + ownerUserId,
            permittedOperations: ["respond"],
            workspaceId: guild,
          }),
          {
            actor: { discordUserId: ownerUserId },
            contractIdentity:
              action === "status" ? "preferences.deliverStatus" : "preferences.updateAndDeliver",
            input: {
              responseReference: referenceFor(ownerUserId),
              platform: "discord",
              ...(action === "status" ? { kind } : { [`${kind}DmEnabled`]: action === "enable" }),
              ...(action === "enable" ? { defaultClientId: client.value } : {}),
            },
          },
        ]);
      }),
    );
  }
}
it.effect("keeps DM client choices and reply destinations separate for two users", () =>
  Effect.gen(function* () {
    for (const user of [ownerUserId, otherUserId]) {
      const result = yield* run("dm", user, [
        { type: Type.Subcommand, name: "client", options: [{ ...client, value: user }] },
      ]);
      expect(result.calls).toEqual([
        expect.objectContaining({ interactionToken: "token-" + user }),
        {
          actor: { discordUserId: user },
          contractIdentity: "preferences.updateAndDeliver",
          input: {
            responseReference: referenceFor(user),
            platform: "discord",
            defaultClientId: user,
          },
        },
      ]);
    }
  }),
);
it.effect("shows the owner denial privately without accepting a feature change", () =>
  Effect.gen(function* () {
    const result = yield* run("feature", otherUserId, [
      { type: Type.Subcommand, name: "disable", options: [flag, server] },
    ]);
    expect(result.calls).toEqual([]);
    expect(result.replies[1]).toEqual({
      content: "Only the TiaraBot owner can change feature flags.",
    });
  }),
);
