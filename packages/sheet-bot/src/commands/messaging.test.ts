import { Unstorage } from "dfx-discord-utils/discord/cache";
import { expect, it } from "@effect/vitest";
import { TestClock } from "effect/testing";
import { interaction as commandInteraction } from "./commandFixture";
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
  ComponentType,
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
import { buildFeatureFlagCommand, makeFeatureReview } from "./featureFlags";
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

const commands = {
  feature: makeFeatureReview(() =>
    Effect.gen(function* () {
      const ix = yield* Ix.Interaction;
      return ix.user?.id === ownerUserId ? null : undefined;
    }),
  ).pipe(Effect.flatMap((handler) => buildFeatureFlagCommand(handler.submit))),
  dm: makePreferenceCommand,
};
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
          input: {
            workspaceId: targetGuildId,
            flagName: flag.value,
            enabled: action === "enable",
            reviewedConversationId: null,
          },
        },
      ]);
      expect(result.replies[1]).toEqual({
        content: [
          `Feature flag ${action} request queued.`,
          "No sendable channel. No announcement will be sent.",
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

const featureFixture = Effect.gen(function* () {
  const { services, calls, replies, response } = yield* Harness;
  const state = {
    channel: "123456789012345690",
    allowed: true,
    failPreview: false,
    unavailable: false,
  };
  const handler = yield* makeFeatureReview((id) =>
    state.unavailable
      ? Effect.fail(new Error("Cache unavailable"))
      : Effect.sync(() => {
          expect(id).toBe(targetGuildId);
          return state.allowed ? { id: state.channel, name: "news" } : undefined;
        }),
  ).pipe(Effect.provide(services));
  const command = yield* buildFeatureFlagCommand(handler.submit);
  const invoke = (button?: string, user = ownerUserId, dm = false) => {
    const base = commandInteraction("123456789012345681", user, "feature");
    const { guild_id: _guild, member, ...privateIx } = base;
    const ix: APIChatInputApplicationCommandInteraction = {
      ...(dm ? { ...privateIx, user: member!.user } : base),
      id: button ? "123456789012345679" : base.id,
      data: {
        ...base.data,
        options: [{ type: Type.Subcommand, name: "disable", options: [flag, server] }],
      },
    };
    const action = button
      ? handler.select.pipe(
          Effect.provideService(Ix.MessageComponentData, {
            component_type: ComponentType.Button,
            custom_id: button,
          }),
        )
      : command.handler(new CommandHelper(ix));
    return action.pipe(
      Effect.provideService(Ix.Interaction, ix),
      Effect.provideService(InteractionResponse, {
        ...response,
        editReply: (args) =>
          state.failPreview
            ? Effect.fail(new Error("Preview unavailable"))
            : response.editReply(args),
      }),
      Effect.provide(
        InteractionToken.testLayer({ applicationId: ix.application_id, token: ix.token }),
      ),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
      ),
    );
  };
  const confirm = "feature-review:confirm:123456789012345678";
  return { state, calls, replies, invoke, confirm };
}).pipe(
  Effect.provide(
    Layer.effect(
      Harness,
      Effect.map(Deferred.make<void>(), (done) => makeHarness("feature", ownerUserId, done)),
    ),
  ),
);

it.effect(
  "previews the precise remote announcement privately in DMs and consumes approval once",
  () =>
    Effect.gen(function* () {
      const { state, calls, replies, invoke, confirm } = yield* featureFixture;
      yield* invoke(undefined, ownerUserId, true);
      expect(replies).toEqual([
        { flags: MessageFlags.Ephemeral },
        expect.objectContaining({
          content: expect.stringContaining(
            'Disable "team-submission-confirmations" on server ' +
              targetGuildId +
              "? Announce in #news <#" +
              state.channel +
              ">",
          ),
          allowed_mentions: { parse: [] },
          components: [
            expect.objectContaining({
              components: [
                expect.objectContaining({ custom_id: confirm }),
                expect.objectContaining({ label: "Cancel" }),
              ],
            }),
          ],
        }),
      ]);
      yield* invoke(confirm, otherUserId, true);
      expect(replies.at(-1)).toMatchObject({ content: expect.stringContaining("unavailable") });
      expect(calls).toEqual([]);
      yield* Effect.all([invoke(confirm, ownerUserId, true), invoke(confirm, ownerUserId, true)], {
        concurrency: 2,
      });
      expect(calls).toEqual([
        {
          actor: { discordUserId: ownerUserId },
          contractIdentity: "workspaces.featureFlags.setAndDeliver",
          input: {
            workspaceId: targetGuildId,
            flagName: flag.value,
            enabled: false,
            reviewedConversationId: state.channel,
          },
        },
      ]);
      expect(replies).toContainEqual(
        expect.objectContaining({
          content: expect.stringContaining("Announcement destination: <#" + state.channel + ">."),
        }),
      );
    }),
);

it.effect("does not mistake a failed destination check for a flag-only change", () =>
  Effect.gen(function* () {
    const { state, calls, replies, invoke, confirm } = yield* featureFixture;
    state.unavailable = true;
    yield* invoke();
    expect(replies).toEqual([
      { flags: MessageFlags.Ephemeral },
      { content: expect.stringContaining("No change submitted") },
    ]);
    state.unavailable = false;
    yield* invoke(confirm);
    expect(calls).toEqual([]);
  }),
);

for (const scenario of ["changed", "revoked", "expired", "cancelled", "undelivered"] as const) {
  it.effect("never submits a " + scenario + " feature approval", () =>
    Effect.gen(function* () {
      const { state, calls, replies, invoke, confirm } = yield* featureFixture;
      if (scenario === "undelivered") {
        state.failPreview = true;
        yield* Effect.exit(invoke());
        state.failPreview = false;
      } else yield* invoke();
      if (scenario === "changed") state.channel = "123456789012345699";
      if (scenario === "revoked") state.allowed = false;
      if (scenario === "expired") yield* TestClock.adjust("5 minutes");
      if (scenario === "cancelled") yield* invoke(confirm.replace("confirm", "cancel"));
      yield* invoke(confirm);
      expect(replies.at(-2)).toEqual({ flags: MessageFlags.Ephemeral });
      expect(replies.at(-1)).toMatchObject({
        content: expect.stringMatching(/unavailable|changed/),
      });
      state.channel = "123456789012345690";
      state.allowed = true;
      yield* invoke(confirm);
      expect(calls).toEqual([]);
    }),
  );
}
