import { GuildsCache } from "dfx-discord-utils/discord/cache";
import { expect, it } from "@effect/vitest";
import { DiscordREST, Ix } from "dfx";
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
  MessageType,
  type APIMessageComponentInteraction,
  InteractionType,
  Locale,
  MessageFlags,
} from "discord-api-types/v10";
import {
  Context,
  Data,
  Effect,
  Fiber,
  ConfigProvider,
  Deferred,
  Stream,
  Option,
  Layer,
  Schema,
} from "effect";

import { TestClock } from "effect/testing";
import { HttpClient } from "effect/unstable/http";
import { ResponseReference } from "sheet-bot-api";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import {
  AuthorizationLoadWorkspaceCapabilities,
  SlotsDeliverList,
  TeamsDeliverList,
  SchedulesDeliverUserSchedule,
  SlotsRemoveButton,
  SlotsPublishButton,
  SlotsOpen,
} from "sheet-workflow-contracts";
import { SheetWorkflowHttpClient, SheetZeroClient, BotCapabilityStore } from "../services";
import { choiceValue, denied } from "./context";
import { makeScheduleCommand } from "./schedule";
import { makeTeamCommand } from "./team";
import { makeSlotButton } from "../messageComponents/buttons/slot";
import { SLOT_OPEN_ACTION_ID } from "sheet-bot-api/actions";
import { makeSlotCommand } from "./slot";
const invokingUserId = "123456789012345679";
const channelId = "123456789012345681";
const messageId = "123456789012345684";
const guildId = "123456789012345680";
const otherGuildId = "123456789012345682";
const targetUserId = "123456789012345683";
const responseReference = Schema.decodeUnknownSync(ResponseReference)("opaque-response-reference");
const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");

class Unauthorized extends Data.TaggedError("WorkflowInvocationUnauthorized")<{
  message: string;
}> {}
class LookupFixture extends Context.Service<
  LookupFixture,
  {
    requestedGuild: string;
    calls: unknown[];
    replies: unknown[];
    done: Deferred.Deferred<void>;
  }
>()("test/lookup/fixture") {}
const fixtureLayer = Layer.sync(LookupFixture, () => ({
  requestedGuild: guildId,
  calls: [],
  replies: [],
  done: Deferred.makeUnsafe<void>(),
}));

type Options = NonNullable<APIChatInputApplicationCommandInteraction["data"]["options"]>;
type Access = "revoked" | "member" | "monitor" | "stalled" | "denied";
const capabilities = {
  revoked: [],
  member: ["member"],
  monitor: ["monitor"],
  denied: ["member"],
} satisfies Record<Exclude<Access, "stalled">, string[]>;
const unusedWorkflow = {
  enqueue: () => Effect.die("Unexpected workflow enqueue"),
  get: () => Stream.die("Unexpected workflow read"),
  list: () => Stream.die("Unexpected workflow list"),
};

it.effect("registers direct user lookups and an optional private or public slot visibility", () =>
  Effect.gen(function* () {
    const schedule = yield* makeScheduleCommand;
    const team = yield* makeTeamCommand;
    const slot = yield* makeSlotCommand;
    const userOption = { name: "user", type: Type.User, required: false };
    const serverOption = { name: "server", type: Type.String, required: false };
    const dayOption = { name: "day", type: Type.Number, required: true };
    expect(schedule.data.options).toMatchObject([dayOption, userOption, serverOption]);
    expect(team.data.options).toMatchObject([userOption, serverOption]);
    expect(slot.data.options.find((option) => option.name === "list")).toMatchObject({
      type: Type.Subcommand,
      options: [
        dayOption,
        serverOption,
        {
          name: "visibility",
          type: Type.String,
          required: false,
          choices: [
            { name: "public", value: "public" },
            { name: "private", value: "private" },
          ],
        },
      ],
    });
    expect(slot.data.options.find((option) => option.name === "post")).toMatchObject({
      type: Type.Subcommand,
      options: [dayOption, serverOption],
    });
    expect(slot.data.options.find((option) => option.name === "remove")).toMatchObject({
      type: Type.Subcommand,
      options: [serverOption],
    });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(GuildsCache, {}),
        Layer.mock(DiscordREST, {
          httpClient: HttpClient.make(() => Effect.die("unexpected")),
          withFormData: () => () => Effect.die("unexpected"),
          withFiles: () => () => Effect.die("unexpected"),
        }),
        Layer.mock(BotCapabilityStore, {}),
        Layer.mock(SheetWorkflowHttpClient, {
          sheetsVerifyMetadata: unusedWorkflow,
          checkinMessagesLoad: unusedWorkflow,
          checkinMessagesSave: unusedWorkflow,
          authorizationLoadWorkspaceCapabilities: unusedWorkflow,
        }),
        Layer.mock(SheetZeroClient, {}),
      ),
    ),
  ),
);

const run = (
  name: "schedule" | "team" | "slot" | "open",
  options: Options,
  access: Access = "member",
  dm = false,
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
        resolved: {
          users: {
            [targetUserId]: {
              id: targetUserId,
              username: "other",
              discriminator: "0001",
              global_name: null,
              avatar: null,
            },
          },
        },
      },
      user: {
        id: invokingUserId,
        username: "test-user",
        discriminator: "0001",
        global_name: "test-user",
        avatar: null,
      },
      channel_id: channelId,
      channel: { id: channelId, type: dm ? ChannelType.DM : ChannelType.GuildText },
      token: "interaction-token",
      version: 1,
      app_permissions: "0",
      locale: Locale.EnglishUS,
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 8000000,
      ...(dm ? {} : { guild: { id: guildId, features: [], locale: Locale.EnglishUS } }),
    };
    const fixture = yield* LookupFixture;
    const { calls, replies, done } = fixture;
    const capture = <const I extends string, const W extends string>(
      { identity, wireVersion }: { identity: I; wireVersion: W },
      input: unknown,
    ) =>
      Effect.gen(function* () {
        if (access === "denied")
          return yield* Effect.fail(new Unauthorized({ message: "Monitor required" }));
        calls.push(input);
        yield* Deferred.succeed(done, undefined);
        return { invocationId, contractIdentity: identity, wireVersion };
      });
    const reference = {
      invocationId,
      contractIdentity: AuthorizationLoadWorkspaceCapabilities.identity,
      wireVersion: AuthorizationLoadWorkspaceCapabilities.wireVersion,
    };
    const services = Layer.mergeAll(
      Layer.mock(GuildsCache, {}),
      Layer.mock(BotCapabilityStore, {
        issueResponseReference: ({ workspaceId }) => {
          calls.push(workspaceId);
          return Effect.succeed(responseReference);
        },
      }),
      Layer.mock(SheetWorkflowHttpClient, {
        sheetsVerifyMetadata: unusedWorkflow,
        checkinMessagesLoad: unusedWorkflow,
        checkinMessagesSave: unusedWorkflow,
        enqueueSchedulesDeliverUserSchedule: (input) =>
          capture(SchedulesDeliverUserSchedule, input),
        enqueueTeamsDeliverList: (input) => capture(TeamsDeliverList, input),
        enqueueSlotsOpen: (input) => capture(SlotsOpen, input),
        enqueueSlotsDeliverList: (input) => capture(SlotsDeliverList, input),
        enqueueSlotsPublishButton: (input) => capture(SlotsPublishButton, input),
        enqueueSlotsRemoveButton: (input) => capture(SlotsRemoveButton, input),
        authorizationLoadWorkspaceCapabilities: {
          enqueue: ({ workspaceId }) => {
            fixture.requestedGuild = workspaceId;
            if (name === "slot" && options[0]?.name === "post") {
              return Effect.die("Slot posts must not load workspace capabilities");
            }
            return Effect.succeed(reference);
          },
          get: () => Stream.never,
          list: () => Stream.never,
        },
      }),
      Layer.mock(SheetZeroClient, {
        observeAuthorizationLoadWorkspaceCapabilities: () => {
          if (access === "stalled") return Stream.never;
          const now = new Date(0);
          const value = Schema.decodeUnknownSync(AuthorizationLoadWorkspaceCapabilities.success)({
            workspaceId: fixture.requestedGuild,
            capabilities: capabilities[access],
          });
          return Stream.succeed(
            Option.some({
              reference,
              result: { _tag: "Success" as const, value, completedAt: now },
              submittedAt: now,
              updatedAt: now,
            }),
          );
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

    yield* Effect.gen(function* () {
      if (name === "open") {
        const click = {
          ...interaction,
          type: InteractionType.MessageComponent,
          data: { component_type: ComponentType.Button, custom_id: SLOT_OPEN_ACTION_ID },
          message: {
            id: messageId,
            channel_id: interaction.channel_id,
            author: {
              id: "123456789012345685",
              username: "TiaraBot",
              discriminator: "0001",
              global_name: null,
              avatar: null,
              bot: true,
            },
            type: MessageType.Default,
            timestamp: "2026-01-01T00:00:00Z",
            edited_timestamp: null,
            content: "",
            tts: false,
            mention_everyone: false,
            mentions: [],
            mention_roles: [],
            attachments: [],
            embeds: [],
            pinned: false,
          },
        } satisfies APIMessageComponentInteraction;

        const component = yield* makeSlotButton;
        expect(component.predicate(SLOT_OPEN_ACTION_ID)).toBe(true);
        const initial = yield* component.handle.pipe(
          Effect.provideService(Ix.Interaction, click),
          Effect.provideService(Ix.MessageComponentData, click.data),
        );
        expect(initial).toMatchObject({ type: 5, data: { flags: MessageFlags.Ephemeral } });
        return yield* Deferred.await(done);
      }
      const command = yield* {
        schedule: makeScheduleCommand,
        team: makeTeamCommand,
        slot: makeSlotCommand,
      }[name];
      expect(command.data.name).toBe(name);
      yield* command.handler(new CommandHelper(interaction));
      yield* Deferred.await(done);
    }).pipe(
      Effect.provide(services),
      Effect.provide(
        Layer.mock(DiscordREST, {
          listMyGuilds: () =>
            Effect.succeed([
              {
                id: otherGuildId,
                name: "North",
                icon: null,
                banner: null,
                owner: false,
                permissions: "0",
                features: [],
              },
            ]),
          httpClient: HttpClient.make(unexpected),
          withFormData: () => unexpected,
          withFiles: () => unexpected,
        }),
      ),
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

    return { calls, replies };
  }).pipe(Effect.provide(fixtureLayer));
const day = { name: "day", type: Type.Number, value: 2 } as const;
const server = { name: "server", type: Type.String, value: otherGuildId } as const;
const user = { name: "user", type: Type.User, value: targetUserId } as const;
const list = (...options: (typeof server | typeof share)[]): Options => [
  { type: Type.Subcommand, name: "list", options: [day, ...options] },
];
const share = { type: Type.String, name: "visibility", value: "public" } as const;
const userLookups = {
  schedule: { args: [day], fields: { day: 2 }, subject: "schedule" },
  team: { args: [], fields: {}, subject: "teams" },
} satisfies Record<
  "schedule" | "team",
  { args: Options; fields: { day?: number }; subject: string }
>;
const privateReply = { flags: MessageFlags.Ephemeral };
it.effect("looks up self and an explicit user privately across the selected server", () =>
  Effect.gen(function* () {
    for (const name of ["schedule", "team"] as const) {
      const { args, fields } = userLookups[name];
      expect(yield* run(name, args)).toEqual({
        replies: [privateReply],
        calls: [
          guildId,
          {
            workspaceId: guildId,
            targetUserId: invokingUserId,
            targetUsername: "test-user",
            responseReference,
            ...fields,
          },
        ],
      });
      expect(yield* run(name, [...args, user, server])).toEqual({
        replies: [privateReply],
        calls: [
          otherGuildId,
          {
            workspaceId: otherGuildId,
            targetUserId,
            targetUsername: "other",
            responseReference,
            ...fields,
          },
        ],
      });
    }
  }),
);
it.effect("keeps slots private by default and shares only for a local monitor", () =>
  Effect.gen(function* () {
    expect(yield* run("slot", list(server))).toEqual({
      replies: [privateReply],
      calls: [
        otherGuildId,
        { workspaceId: otherGuildId, day: 2, messageType: "ephemeral", responseReference },
      ],
    });
    expect(yield* run("slot", list(share), "monitor")).toEqual({
      replies: [{}],
      calls: [
        guildId,
        { workspaceId: guildId, day: 2, messageType: "persistent", responseReference },
      ],
    });
    for (const result of [
      yield* run("slot", list(share)),
      yield* run("slot", list(server, share), "monitor"),
    ]) {
      expect(result).toEqual({
        replies: [privateReply, { content: expect.stringContaining("Only monitors") }],
        calls: [],
      });
    }
  }),
);
it.effect("removes the button in the invocation channel privately", () =>
  Effect.gen(function* () {
    expect(yield* run("slot", [{ type: Type.Subcommand, name: "remove" }])).toEqual({
      replies: [privateReply],
      calls: [guildId, { workspaceId: guildId, conversationId: channelId, responseReference }],
    });
  }),
);
it.effect("opens a public slot button privately for the clicked message", () =>
  Effect.gen(function* () {
    expect((yield* run("open", [])).calls).toEqual([guildId, { messageId, responseReference }]);
  }),
);

it.effect("privately offers a retry without sharing when monitor verification times out", () =>
  Effect.gen(function* () {
    const lookup = yield* run("slot", list(share), "stalled").pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(lookup)).toEqual({
      replies: [privateReply, { content: expect.stringContaining("try again") }],
      calls: [],
    });
  }),
);

const post = (...options: { name: "server"; type: Type.String; value: string }[]): Options => [
  { type: Type.Subcommand, name: "post", options: [day, ...options] },
];

it.effect("posts only in the invocation channel with a private receipt", () =>
  Effect.gen(function* () {
    for (const options of [post(), post({ ...server, value: guildId })]) {
      expect(yield* run("slot", options, "monitor")).toEqual({
        replies: [privateReply],
        calls: [
          guildId,
          { workspaceId: guildId, day: 2, conversationId: channelId, responseReference },
        ],
      });
    }
  }),
);

it.effect("explains malformed slot post server IDs privately without starting a workflow", () =>
  Effect.gen(function* () {
    for (const dm of [false, true]) {
      expect(yield* run("slot", post({ ...server, value: "invalid" }), "monitor", dm)).toEqual({
        replies: [
          privateReply,
          { content: "Choose a valid server or run this command in a server." },
        ],
        calls: [],
      });
    }
  }),
);

it.effect("rejects remote and DM posts privately before issuing a reference", () =>
  Effect.gen(function* () {
    for (const result of [
      yield* run("slot", post(server), "monitor"),
      yield* run("slot", post(server), "monitor", true),
      yield* run("slot", post(), "monitor", true),
    ]) {
      expect(result).toEqual({
        replies: [
          privateReply,
          {
            content:
              "Run /slot post in the channel where you want the button, in the selected server.",
          },
        ],
        calls: [],
      });
    }
  }),
);

it.effect("reports monitor permission failures privately without posting", () =>
  Effect.gen(function* () {
    expect(yield* run("slot", post(), "denied")).toEqual({
      replies: [
        privateReply,
        { content: "You aren't allowed to publish a slot button in that workspace." },
      ],
      calls: [guildId],
    });
  }),
);

it.effect("acknowledges missing server selections privately in DMs without enqueueing", () =>
  Effect.gen(function* () {
    for (const options of [list(), list(share)]) {
      expect(yield* run("slot", options, "member", true)).toEqual({
        replies: [privateReply, { content: expect.stringContaining("server") }],
        calls: [],
      });
    }
  }),
);

it.effect("reports rejected other-user lookups privately in the selected server", () =>
  Effect.gen(function* () {
    for (const name of ["schedule", "team"] as const) {
      const { args, subject } = userLookups[name];
      expect(yield* run(name, [...args, user, server], "denied")).toEqual({
        replies: [privateReply, { content: `You aren't allowed to view that user's ${subject}.` }],
        calls: [otherGuildId],
      });
    }
  }),
);

it.effect("revalidates a named schedule server and never falls back to the invocation guild", () =>
  Effect.gen(function* () {
    const choice = { ...server, value: choiceValue({ id: otherGuildId, name: "North" }) };
    const selected = yield* run("schedule", [day, choice], "member", true);
    expect(selected.replies).toEqual([privateReply]);
    expect(selected.calls).toMatchObject([
      otherGuildId,
      { workspaceId: otherGuildId, day: 2, targetUserId: invokingUserId },
    ]);
    for (const result of [
      yield* run("schedule", [day, choice], "revoked"),
      yield* run("schedule", [
        day,
        { ...choice, value: choiceValue({ id: otherGuildId, name: "Old North" }) },
      ]),
    ]) {
      expect(result).toEqual({ replies: [privateReply, { content: denied }], calls: [] });
    }
  }),
);
