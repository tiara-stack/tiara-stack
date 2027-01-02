import { GuildsCache } from "dfx-discord-utils/discord/cache";
import { expect, it } from "@effect/vitest";
import { DiscordREST, Ix } from "dfx";
import { handlers } from "dfx/Interactions/handlers";
import { makeServerCommand } from "./server";
import { makeServerResolver, serverAutocomplete } from "./serverTargets";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import type {
  APIApplicationCommandAutocompleteInteraction,
  APIChatInputApplicationCommandInteraction,
} from "dfx/types";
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
  WorkspacesDeliverConfig,
  WorkspacesUpdateConfigAndDeliver,
  WorkspacesSetMonitorRoleAndDeliver,
  SlotsDeliverList,
  TeamsDeliverList,
  SchedulesDeliverUserSchedule,
  SlotsRemoveButton,
  SlotsPublishButton,
  SlotsOpen,
} from "sheet-workflow-contracts";
import { SheetWorkflowHttpClient, SheetZeroClient, BotCapabilityStore } from "../services";
import { selectionDenied as denied, Unauthorized } from "./commandFixture";
import { choiceValue } from "./context";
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

class LookupFixture extends Context.Service<
  LookupFixture,
  {
    targets: Map<unknown, string>;
    calls: unknown[];
    replies: unknown[];
    done: Deferred.Deferred<void>;
  }
>()("test/lookup/fixture") {}
const fixtureLayer = Layer.sync(LookupFixture, () => ({
  targets: new Map<unknown, string>(),
  calls: [],
  replies: [],
  done: Deferred.makeUnsafe<void>(),
}));

type Options = NonNullable<APIChatInputApplicationCommandInteraction["data"]["options"]>;
type Access = "manage" | "owner" | "revoked" | "member" | "monitor" | "stalled" | "denied";
const capabilities = {
  revoked: [],
  member: ["member"],
  monitor: ["member", "monitor"],
  owner: ["app_owner"],
  manage: ["member", "manage"],
  denied: ["member", "monitor", "manage"],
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
    const serverOption = { name: "server", type: Type.String, required: false, autocomplete: true };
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

const hiddenGuild = "123456789012345699";
const guildEntry = (id: string, name: string) => ({
  id,
  name,
  icon: null,
  banner: null,
  owner: false,
  permissions: "0",
  features: [],
});
type AutocompleteOptions = NonNullable<
  APIApplicationCommandAutocompleteInteraction["data"]["options"]
>;
type LookupCommand = "schedule" | "team" | "server" | "slot";
const dispatchSearch = Effect.fnUntraced(function* (
  name: LookupCommand,
  interaction: APIChatInputApplicationCommandInteraction,
  options: AutocompleteOptions,
) {
  const ix: APIApplicationCommandAutocompleteInteraction = {
    ...interaction,
    type: InteractionType.ApplicationCommandAutocomplete,
    data: { id: interaction.data.id, name, type: ApplicationCommandType.ChatInput, options },
  };
  const { replies } = yield* LookupFixture;
  const definitions = Ix.builder.add(yield* serverAutocomplete(name));
  const dispatch = handlers(definitions.definitions, (_, response) =>
    Effect.sync(() => {
      replies.push(response);
    }),
  );
  yield* dispatch[InteractionType.ApplicationCommandAutocomplete](ix).pipe(
    Effect.provideService(Ix.Interaction, ix),
  );
});
const serverCommand = Effect.gen(function* () {
  return yield* makeServerCommand({
    resolve: yield* makeServerResolver,
    workflowClient: yield* SheetWorkflowHttpClient,
    capabilityStore: yield* BotCapabilityStore,
  });
});

const run = (
  name: LookupCommand | "open",
  options: Options,
  access: Access = "member",
  dm = false,
  search?: AutocompleteOptions,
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
        issueResponseReference: ({ workspaceId, publicFollowUp }) => {
          calls.push(publicFollowUp ? { workspaceId, publicFollowUp } : workspaceId);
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
        enqueueWorkspacesDeliverConfig: (input) => capture(WorkspacesDeliverConfig, input),
        enqueueWorkspacesUpdateConfigAndDeliver: (input) =>
          capture(WorkspacesUpdateConfigAndDeliver, input),
        enqueueWorkspacesSetMonitorRoleAndDeliver: (input) =>
          capture(WorkspacesSetMonitorRoleAndDeliver, input),
        enqueueSlotsOpen: (input) => capture(SlotsOpen, input),
        enqueueSlotsDeliverList: (input) => capture(SlotsDeliverList, input),
        enqueueSlotsPublishButton: (input) => capture(SlotsPublishButton, input),
        enqueueSlotsRemoveButton: (input) => capture(SlotsRemoveButton, input),
        authorizationLoadWorkspaceCapabilities: {
          enqueue: ({ workspaceId }) => {
            const ref = { ...reference };
            fixture.targets.set(ref, workspaceId);
            return Effect.succeed(ref);
          },
          get: () => Stream.never,
          list: () => Stream.never,
        },
      }),
      Layer.mock(SheetZeroClient, {
        observeAuthorizationLoadWorkspaceCapabilities: (_, observed) => {
          if (access === "stalled") return Stream.never;
          const now = new Date(0);
          const value = Schema.decodeUnknownSync(AuthorizationLoadWorkspaceCapabilities.success)({
            workspaceId: fixture.targets.get(observed),
            capabilities: fixture.targets.get(observed) === hiddenGuild ? [] : capabilities[access],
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
          Effect.provide(
            Layer.mock(DiscordREST, {
              httpClient: HttpClient.make(unexpected),
              withFormData: () => unexpected,
              withFiles: () => unexpected,
              updateOriginalWebhookMessage: (_applicationId, _token, edit) =>
                Effect.gen(function* () {
                  replies.push(edit.payload);
                  yield* Deferred.succeed(done, undefined);
                  return {
                    ...click.message,
                    flags: MessageFlags.Ephemeral,
                    components: [],
                    author: {
                      ...click.message.author,
                      public_flags: 0,
                      flags: 0,
                      primary_guild: null,
                    },
                  };
                }),
            }),
          ),
        );
        expect(initial).toMatchObject({ type: 5, data: { flags: MessageFlags.Ephemeral } });
        return yield* Deferred.await(done);
      }
      if (search) return yield* dispatchSearch(name, interaction, search);
      const command = yield* {
        server: serverCommand,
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
              guildEntry(otherGuildId, "North"),
              guildEntry(guildId, "South"),
              guildEntry(hiddenGuild, "Hidden"),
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
const list = (
  ...options: ({ name: "server"; type: Type.String; value: string } | typeof share)[]
): Options => [{ type: Type.Subcommand, name: "list", options: [day, ...options] }];
const share = { type: Type.String, name: "visibility", value: "public" } as const;
const userLookups = {
  schedule: { args: [day], fields: { day: 2 } },
  team: { args: [], fields: {} },
} satisfies Record<"schedule" | "team", { args: Options; fields: { day?: number } }>;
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
      expect(yield* run(name, [...args, user, server], "monitor")).toEqual({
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
const publicSlotStart = {
  content: "Checking slots. The list will appear in this channel if authorized.",
};
const publicSlotReference = { workspaceId: guildId, publicFollowUp: true };
it.effect("keeps a revoked public slot enqueue private and never submits a public result", () =>
  Effect.gen(function* () {
    expect(yield* run("slot", list(share), "denied")).toEqual({
      replies: [privateReply, publicSlotStart, { content: denied }],
      calls: [publicSlotReference],
    });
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
      replies: [privateReply, publicSlotStart],
      calls: [
        publicSlotReference,
        { workspaceId: guildId, day: 2, messageType: "persistent", responseReference },
      ],
    });
    for (const result of [
      yield* run("slot", list(share)),
      yield* run("slot", list(server, share), "monitor"),
    ]) {
      expect(result).toEqual({
        replies: [privateReply, { content: denied }],
        calls: [],
      });
    }
  }),
);
it.effect("removes the button in the invocation channel privately", () =>
  Effect.gen(function* () {
    expect(yield* run("slot", [{ type: Type.Subcommand, name: "remove" }], "monitor")).toEqual({
      replies: [privateReply],
      calls: [guildId, { workspaceId: guildId, conversationId: channelId, responseReference }],
    });
  }),
);
it.effect("opens a public slot button privately for the clicked message", () =>
  Effect.gen(function* () {
    expect((yield* run("open", [])).calls).toEqual([guildId, { messageId, responseReference }]);
    expect(yield* run("open", [], "denied")).toEqual({
      replies: [{ content: denied }],
      calls: [guildId],
    });
  }),
);

it.effect("denies privately without sharing when monitor verification times out", () =>
  Effect.gen(function* () {
    const lookup = yield* run("slot", list(share), "stalled").pipe(Effect.forkChild);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(lookup)).toEqual({
      replies: [privateReply, { content: denied }],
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
        replies: [privateReply, { content: denied }],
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

it.effect("keeps revoked slot and server actions private with no accepted submission", () =>
  Effect.gen(function* () {
    for (const result of [
      yield* run("slot", post(), "denied"),
      yield* run("slot", [{ type: Type.Subcommand, name: "remove" }], "denied"),
      yield* run("slot", list(), "denied"),
      yield* run("server", [{ type: Type.Subcommand, name: "status" }], "denied"),
    ])
      expect(result).toEqual({ replies: [privateReply, { content: denied }], calls: [guildId] });
  }),
);

it.effect("acknowledges missing server selections privately in DMs without enqueueing", () =>
  Effect.gen(function* () {
    for (const options of [list(), list(share)]) {
      expect(yield* run("slot", options, "member", true)).toEqual({
        replies: [privateReply, { content: denied }],
        calls: [],
      });
    }
  }),
);

it.effect("reports rejected other-user lookups privately in the selected server", () =>
  Effect.gen(function* () {
    for (const name of ["schedule", "team"] as const) {
      const { args } = userLookups[name];
      expect(yield* run(name, [...args, user, server], "denied")).toEqual({
        replies: [privateReply, { content: denied }],
        calls: [otherGuildId],
      });
    }
  }),
);

it.effect("revalidates a named schedule server and never falls back to the invocation guild", () =>
  Effect.gen(function* () {
    const choice = { ...server, value: choiceValue({ id: otherGuildId, name: "North" }) };
    expect(yield* run("schedule", [day, server], "revoked", true)).toEqual(privateDenial);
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

const northChoice = { ...server, value: choiceValue({ id: otherGuildId, name: "North" }) };
const staleChoice = { ...server, value: choiceValue({ id: otherGuildId, name: "Old North" }) };
const privateDenial = {
  replies: [
    privateReply,
    { content: "I couldn’t access that selection. Check your selection or permissions." },
  ],
  calls: [],
};
for (const name of ["team", "schedule"] as const) {
  it.effect(
    name +
      " revalidates the selected user and server in a DM and rejects stale or unauthorized choices",
    () =>
      Effect.gen(function* () {
        const { args } = userLookups[name];
        const own = yield* run(name, [...args, northChoice], "member", true);
        expect(own.calls).toMatchObject([
          otherGuildId,
          { workspaceId: otherGuildId, targetUserId: invokingUserId },
        ]);
        for (const access of ["monitor", "owner"] as const) {
          const other = yield* run(name, [...args, user, northChoice], access, true);
          expect(other.calls).toMatchObject([
            otherGuildId,
            { workspaceId: otherGuildId, targetUserId },
          ]);
        }
        expect(yield* run(name, [...args, user, northChoice], "member")).toEqual(privateDenial);
        expect(yield* run(name, [...args, staleChoice])).toEqual(privateDenial);
        expect(yield* run(name, [...args, northChoice], "revoked")).toEqual(privateDenial);
        expect(yield* run(name, args, "member", true)).toEqual(privateDenial);
      }),
  );
}
it.effect(
  "resolves private slot choices but never shares remotely or falls back after denial",
  () =>
    Effect.gen(function* () {
      const found = yield* run("slot", list(northChoice), "member", true);
      expect(found.replies).toEqual([privateReply]);
      expect(found.calls).toMatchObject([
        otherGuildId,
        { workspaceId: otherGuildId, messageType: "ephemeral" },
      ]);
      for (const options of [
        list(staleChoice),
        list(staleChoice, share),
        list({ ...server, value: "bad" }),
        list({ ...server, value: "bad" }, share),
        list(northChoice, share),
      ]) {
        expect(yield* run("slot", options, "monitor")).toEqual(privateDenial);
      }
      expect(yield* run("slot", list(northChoice), "revoked")).toEqual(privateDenial);
      expect(yield* run("slot", list(server), "revoked")).toEqual(privateDenial);
    }),
);

const southChoice = { ...server, value: choiceValue({ id: guildId, name: "South" }) };
const focused = { name: "server", type: Type.String, value: "", focused: true } as const;
const searchServers = Effect.fnUntraced(function* (
  name: LookupCommand,
  options: AutocompleteOptions,
  access: Access,
  dm = false,
) {
  const { calls, replies } = yield* run(name, [], access, dm, options);
  expect(calls).toEqual([]);
  expect(replies).toHaveLength(1);
  const { data } = Schema.decodeUnknownSync(
    Schema.Struct({
      data: Schema.Struct({
        choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
      }),
    }),
  )(replies[0]);
  expect(JSON.stringify(data.choices)).not.toContain("Hidden");
  return data.choices.map((choice) => choice.value);
});
const both = [northChoice.value, southChoice.value];
for (const name of ["team", "schedule"] as const) {
  it.effect(name + " scopes suggestions by caller, subject and current capability", () =>
    Effect.gen(function* () {
      expect(yield* searchServers(name, [focused], "member", true)).toEqual(both);
      expect(yield* searchServers(name, [user, focused], "member")).toEqual([]);
      expect(yield* searchServers(name, [user, focused], "monitor")).toEqual(both);
      expect(yield* searchServers(name, [user, focused], "owner", true)).toEqual(both);
      expect(yield* searchServers(name, [focused], "revoked")).toEqual([]);
    }),
  );
}
it.effect("limits slot discovery and selection to compatible private and public destinations", () =>
  Effect.gen(function* () {
    const privateSearch = [
      { type: Type.Subcommand, name: "list", options: [focused] },
    ] satisfies AutocompleteOptions;
    expect(yield* searchServers("slot", privateSearch, "member", true)).toEqual(both);
    expect(yield* searchServers("slot", privateSearch, "revoked")).toEqual([]);
    for (const name of ["list", "post", "remove"]) {
      const options = [
        { type: Type.Subcommand, name, options: name === "list" ? [share, focused] : [focused] },
      ] satisfies AutocompleteOptions;
      expect(yield* searchServers("slot", options, "member")).toEqual([]);
      expect(yield* searchServers("slot", options, "monitor")).toEqual([southChoice.value]);
      expect(yield* searchServers("slot", options, "monitor", true)).toEqual([]);
    }
    const shared = yield* run("slot", list(southChoice, share), "monitor");
    expect(shared.replies).toEqual([privateReply, publicSlotStart]);
    expect(shared.calls).toMatchObject([
      publicSlotReference,
      { workspaceId: guildId, messageType: "persistent" },
    ]);
  }),
);
for (const action of ["post", "remove"] as const) {
  it.effect("revalidates " + action + " server choices before issuing a response reference", () =>
    Effect.gen(function* () {
      const request = (selected: typeof northChoice): Options => [
        {
          type: Type.Subcommand,
          name: action,
          options: action === "post" ? [day, selected] : [selected],
        },
      ];
      const valid = yield* run("slot", request(southChoice), "monitor");
      expect(valid.calls).toMatchObject([
        guildId,
        { workspaceId: guildId, conversationId: channelId },
      ]);
      for (const result of [
        yield* run("slot", request(northChoice), "monitor"),
        yield* run("slot", request(southChoice), "monitor", true),
        yield* run("slot", request(staleChoice), "monitor"),
        yield* run("slot", request(southChoice), "member"),
      ]) {
        expect(result.calls).toEqual([]);
        expect(result.replies[0]).toEqual(privateReply);
        expect(JSON.stringify(result.replies)).not.toMatch(/North|South|Hidden/);
      }
    }),
  );
}
it.effect("filters server settings by management access and native Discord selection scope", () =>
  Effect.gen(function* () {
    for (const name of ["status", "monitor-channel", "announcement-channel", "checkin"]) {
      const search = [
        { type: Type.Subcommand, name, options: [focused] },
      ] satisfies AutocompleteOptions;
      expect(yield* searchServers("server", search, "manage", true)).toEqual(both);
      expect(yield* searchServers("server", search, "monitor")).toEqual([]);
    }
    const monitor = [
      {
        type: Type.SubcommandGroup,
        name: "monitor",
        options: [{ type: Type.Subcommand, name: "add", options: [focused] }],
      },
    ] satisfies AutocompleteOptions;
    expect(yield* searchServers("server", monitor, "manage")).toEqual([southChoice.value]);
    expect(yield* searchServers("server", monitor, "manage", true)).toEqual([]);
    const channel = [
      {
        type: Type.Subcommand,
        name: "monitor-channel",
        options: [{ type: Type.Channel, name: "channel", value: channelId }, focused],
      },
    ] satisfies AutocompleteOptions;
    expect(yield* searchServers("server", channel, "manage")).toEqual([southChoice.value]);
  }),
);
it.effect("revalidates manager status and check-in settings after remote selection", () =>
  Effect.gen(function* () {
    const status = (option: typeof northChoice): Options => [
      { type: Type.Subcommand, name: "status", options: [option] },
    ];
    const result = yield* run("server", status(northChoice), "manage", true);
    expect(result.replies).toEqual([privateReply]);
    expect(result.calls).toMatchObject([otherGuildId, { workspaceId: otherGuildId }]);
    const change: Options = [
      {
        type: Type.Subcommand,
        name: "checkin",
        options: [{ type: Type.Boolean, name: "auto_checkin", value: false }, northChoice],
      },
    ];
    expect((yield* run("server", change, "manage")).calls).toMatchObject([
      otherGuildId,
      { workspaceId: otherGuildId, patch: { autoCheckin: false } },
    ]);
    expect(yield* run("server", change, "revoked")).toEqual(privateDenial);
    expect(yield* run("server", status(staleChoice), "manage")).toEqual(privateDenial);
    expect(yield* run("server", status(northChoice), "monitor")).toEqual(privateDenial);
    expect(yield* run("server", status({ ...server }), "member")).toEqual(privateDenial);
    expect(
      yield* run("server", [{ type: Type.Subcommand, name: "status" }], "manage", true),
    ).toEqual(privateDenial);
  }),
);
