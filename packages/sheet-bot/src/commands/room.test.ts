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
import { Context, Effect, ConfigProvider, Deferred, Layer, Schema } from "effect";

import { ResponseReference } from "sheet-bot-api";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import {
  RoomAssignment,
  roomConfigurationReply,
  type ConversationsDeliverConfigInput,
  type ConversationsUpdateConfigAndDeliverInput,
} from "sheet-workflow-contracts";
import { toDiscordMessagePayload } from "../discord/renderSheetMessage";
import { roomValue } from "./context";
import { handlers } from "dfx/Interactions/handlers";
import type { APIApplicationCommandAutocompleteInteraction } from "dfx/types";
import { makeRoomCommand, roomAutocompleteDefinition } from "./room";
const guild = "123456789012345680";
const other = "123456789012345682";
const id = "123456789012345683";
const responseReference = Schema.decodeUnknownSync(ResponseReference)("opaque-response-reference");
const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");

const north = { id: other, name: "North" };
const existing = {
  conversationId: "old",
  name: "Room A",
  running: true,
  roleId: "runner",
  checkinConversationId: id,
};
const choice = roomValue(north, { workspaceId: other, ...existing });
class RoomTranscript extends Context.Service<
  RoomTranscript,
  { calls: unknown[]; replies: unknown[]; deliveries: unknown[] }
>()("test/RoomTranscript") {}
const transcriptLayer = Layer.sync(RoomTranscript, () => ({
  calls: [],
  replies: [],
  deliveries: [],
}));

type FixtureOptions = {
  remote?: boolean;
  compose?: boolean;
  current?: Omit<typeof existing, "name"> & { name: string | null; moveInvocationId?: string };
};

const run = (
  sub: string,
  values: Record<string, string | boolean>,
  { remote = false, compose = false, current = existing }: FixtureOptions = {},
) =>
  Effect.gen(function* () {
    const interaction: APIChatInputApplicationCommandInteraction = {
      id: "123456789012345678",
      application_id: "application-1",
      type: InteractionType.ApplicationCommand,
      data: {
        id: "command-1",
        name: "room",
        type: ApplicationCommandType.ChatInput,
        options: [
          {
            type: Type.Subcommand,
            name: sub,
            options: Object.entries(values).map(([name, value]) =>
              typeof value === "boolean"
                ? { type: Type.Boolean, name, value }
                : { type: Type.String, name, value },
            ),
          },
        ],
      },
      user: {
        id: "123456789012345679",
        username: "test-user",
        discriminator: "0001",
        global_name: "test-user",
        avatar: null,
      },
      channel_id: "123456789012345681",
      channel: { id: "123456789012345681", type: ChannelType.GuildText },
      token: "interaction-token",
      version: 1,
      app_permissions: "0",
      locale: Locale.EnglishUS,
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 8000000,
      guild: { id: guild, features: [], locale: Locale.EnglishUS },
    };
    const done = yield* Deferred.make<void>();
    const { calls, replies, deliveries } = yield* RoomTranscript;
    // Complete the mocked workflow through the command's private response reference,
    // using the same room message and Discord renderer as the real delivery.
    const capture = <const Identity extends string>(
      contractIdentity: Identity,
      input: ConversationsDeliverConfigInput | ConversationsUpdateConfigAndDeliverInput,
    ) =>
      Effect.gen(function* () {
        calls.push(input);
        expect(input.responseReference).toBe(responseReference);
        const updated = "patch" in input;
        const state = Schema.decodeUnknownSync(RoomAssignment)({
          name: null,
          running: null,
          roleId: null,
          checkinConversationId: null,
          ...input.expectedRoom,
          ...(updated ? input.patch : {}),
          conversationId: input.conversationId,
        });
        const message = roomConfigurationReply(
          { platform: "discord", clientId: "discord-main" },
          { ...state, workspaceId: input.workspaceId },
          updated,
        );
        deliveries.push({
          reference: input.responseReference,
          payload: toDiscordMessagePayload(message),
        });
        yield* Deferred.succeed(done, undefined);
        return { invocationId, contractIdentity, wireVersion: "1" as const };
      });
    const services: Parameters<typeof makeRoomCommand>[0] = {
      capabilityStore: {
        issueResponseReference: ({ workspaceId, permittedOperations }) => {
          calls.push({ workspaceId, permittedOperations });
          return Effect.succeed(responseReference);
        },
      },

      resolve: (server) => {
        if (server === "revoked") return Effect.fail(new Error("Access revoked"));
        return Effect.succeed(remote ? north : { id: guild, name: "South" });
      },
      rooms: () => Effect.succeed([{ workspaceId: other, ...current }]),
      channels: () =>
        Effect.succeed([
          ...(remote
            ? [
                { id: "new", name: "new" },
                { id: "old", name: "old" },
              ]
            : [{ id: interaction.channel_id, name: "here" }]),
          { id, name: "arrival" },
        ]),
      roles: () => Effect.succeed([{ id: "runner", name: "Runner" }]),
      monitor: () => Effect.succeed(undefined),
      workflowClient: {
        enqueueConversationsDeliverConfig: (input) => capture("conversations.deliverConfig", input),
        enqueueConversationsUpdateConfigAndDeliver: (input) =>
          capture("conversations.updateConfigAndDeliver", input),
      },
    };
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

    if (compose) {
      const autocomplete: APIApplicationCommandAutocompleteInteraction = {
        ...interaction,
        type: InteractionType.ApplicationCommandAutocomplete,
        data: {
          id: interaction.data.id,
          name: "room",
          type: ApplicationCommandType.ChatInput,
          options: [
            {
              type: Type.Subcommand,
              name: "set",
              options: [
                { type: Type.String, name: "server", value: "north" },
                { type: Type.String, name: "room", value: "Room A", focused: true },
              ],
            },
          ],
        },
      };
      const definition = roomAutocompleteDefinition(
        {
          ...services,
          resolve: (explicit) => Effect.succeed(explicit === "north" ? north : undefined),
          search: () => Effect.die("Unexpected server search"),
          channelNames: () => Effect.succeed(new Map([["old", "run-a"]])),
        },
        "room",
      );
      const dispatch = handlers(Ix.builder.add(definition).definitions, (_, response) =>
        Effect.sync(() => {
          replies.push(response);
        }),
      );
      yield* dispatch[InteractionType.ApplicationCommandAutocomplete](autocomplete).pipe(
        Effect.provideService(Ix.Interaction, autocomplete),
      );
      return { calls, replies, deliveries };
    }
    const command = yield* makeRoomCommand(services);
    expect(command.data.options[1].options.find((option) => option.name === "name")).toMatchObject({
      max_length: 1022,
    });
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

    return { calls, replies, deliveries };
  }).pipe(Effect.provide(transcriptLayer));

const visibleReply = (
  title: string,
  channel: string,
  running: string,
  role: string,
  checkin: string,
) => [
  {
    reference: responseReference,
    payload: {
      allowed_mentions: { parse: [] },
      embeds: [
        {
          title,
          description: "<#" + channel + ">",
          fields: [
            { name: "Room", value: "`Room A`" },
            { name: "Running", value: running },
            { name: "Lockdown role", value: role },
            { name: "Check-in channel", value: "<#" + checkin + ">" },
          ],
        },
      ],
    },
  },
];
it.effect("creates a room on the current unmapped channel with a private response", () =>
  Effect.gen(function* () {
    const result = yield* run("set", { name: "Room A", checkin_channel: id });
    expect(result.deliveries).toMatchObject(
      visibleReply("Room updated", "123456789012345681", "Yes", "None", id),
    );
    expect(result.calls).toEqual([
      { workspaceId: guild, permittedOperations: ["respond"] },
      {
        workspaceId: guild,
        responseReference,
        conversationId: "123456789012345681",
        expectedRoom: null,
        patch: { name: "Room A", running: true, roleId: null, checkinConversationId: id },
      },
    ]);
  }),
);

it.effect("moves North Room A without changing the schedule key, check-ins or role", () =>
  Effect.gen(function* () {
    const composed = yield* run("set", {}, { remote: true, compose: true });
    expect(composed.calls).toEqual([]);
    expect(composed.replies).toMatchObject([
      { data: { choices: [{ name: expect.stringContaining("Room A · #run-a"), value: choice }] } },
    ]);
    const result = yield* run(
      "set",
      { server: "north", room: choice, channel: "new" },
      { remote: true },
    );
    expect(result.replies).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(result.deliveries).toMatchObject(
      visibleReply("Room updated", "new", "Yes", "<@&runner>", id),
    );
    expect(result.calls).toEqual([
      { workspaceId: other, permittedOperations: ["respond"] },
      {
        workspaceId: other,
        responseReference,
        conversationId: "new",
        expectedRoom: existing,
        patch: { name: "Room A", running: true, roleId: "runner", checkinConversationId: id },
      },
    ]);
  }),
);
it.effect("inspects the selected room privately and unsets only requested settings", () =>
  Effect.gen(function* () {
    const status = yield* run("status", { room: choice }, { remote: true });
    expect(status.deliveries).toMatchObject(
      visibleReply("Room status", "old", "Yes", "<@&runner>", id),
    );
    expect(status.calls[1]).toEqual({
      expectedRoom: existing,
      workspaceId: other,
      responseReference,
      conversationId: "old",
    });
    const cleared = yield* run("unset", { room: choice, role: true }, { remote: true });
    expect(cleared.deliveries).toMatchObject(
      visibleReply("Room updated", "old", "Yes", "None", id),
    );
    expect(cleared.calls[1]).toMatchObject({
      conversationId: "old",
      expectedRoom: existing,
      patch: { roleId: null, name: "Room A" },
    });
    const stopped = yield* run("unset", { room: choice }, { remote: true });
    expect(stopped.deliveries).toMatchObject(
      visibleReply("Room updated", "old", "No", "<@&runner>", id),
    );
    expect(stopped.calls[1]).toMatchObject({ patch: { name: "Room A", running: false } });
  }),
);
it.effect(
  "rejects incompatible selections privately without issuing a response capability or mutation",
  () =>
    Effect.gen(function* () {
      const cases: Array<[Record<string, string>, string]> = [
        [{ room: choice }, "Choose a running channel"],
        [{ room: choice, channel: "south" }, "Choose valid running"],
        [{ room: choice, channel: "new", checkin_channel: "south" }, "Choose valid running"],
        [{ room: choice, channel: "new", role: "south" }, "Choose a role"],
        [{ name: " Room A ", channel: "new" }, "unique new name"],
        [{ name: "Room B", channel: "old" }, "already assigned"],
        [{ room: "stale", channel: "new" }, "Choose a room"],
      ];
      for (const [values, message] of cases) {
        const result = yield* run("set", values, { remote: true });
        expect(result.calls).toEqual([]);
        expect(result.replies[1]).toEqual({ content: expect.stringContaining(message) });
      }
      expect((yield* run("set", { room: choice, channel: id })).calls).toEqual([]);
    }),
);

it.effect("rejects clearing a replacement role with an earlier room choice", () =>
  Effect.gen(function* () {
    const result = yield* run(
      "unset",
      { room: choice, role: true },
      { remote: true, current: { ...existing, roleId: "replacement" } },
    );
    expect(result.calls).toEqual([]);
    expect(result.replies).toEqual([
      { flags: MessageFlags.Ephemeral },
      { content: "Choose a room in the target server." },
    ]);
  }),
);
it.effect("rejects an explicit false unset and a missing local room without writes", () =>
  Effect.gen(function* () {
    const unset = yield* run("unset", { room: choice, channel: false }, { remote: true });
    expect(unset.replies[1]).toEqual({ content: "Select a setting to clear." });
    expect(unset.calls).toEqual([]);
    const status = yield* run("status", {});
    expect(status.replies[1]).toEqual({ content: "Choose a room in the target server." });
    expect(status.calls).toEqual([]);
  }),
);

it.effect("keeps a revoked target private across status, set and unset", () =>
  Effect.gen(function* () {
    for (const action of ["status", "set", "unset"]) {
      const result = yield* run(action, { server: "revoked", room: choice }, { remote: true });
      expect(result.replies).toEqual([
        { flags: MessageFlags.Ephemeral },
        { content: "I couldn’t access that selection. Check your selection or permissions." },
      ]);
      expect(result.calls).toEqual([]);
    }
  }),
);

it.effect(
  "stops a room without resubmitting deleted settings and still validates explicit assignments",
  () =>
    Effect.gen(function* () {
      const current = {
        ...existing,
        roleId: "deleted-role",
        checkinConversationId: "deleted-channel",
      };
      const room = roomValue(north, { workspaceId: other, ...current });
      const stopped = yield* run("unset", { room }, { remote: true, current });
      expect(stopped.replies).toEqual([{ flags: MessageFlags.Ephemeral }]);
      expect(stopped.calls[1]).toEqual({
        workspaceId: other,
        responseReference,
        conversationId: "old",
        expectedRoom: current,
        patch: { name: "Room A", running: false },
      });
      for (const [field, clear] of [
        ["role", { roleId: null }],
        ["checkin_channel", { checkinConversationId: null }],
      ] as const) {
        const cleared = yield* run("unset", { room, [field]: true }, { remote: true, current });
        expect(cleared.calls[1]).toEqual({
          workspaceId: other,
          responseReference,
          conversationId: "old",
          expectedRoom: current,
          patch: { name: "Room A", ...clear },
        });
      }
      const assigned = yield* run(
        "set",
        { room, channel: "old", role: "deleted-role", checkin_channel: id },
        { remote: true, current },
      );
      expect(assigned.calls).toEqual([]);
      expect(assigned.replies[1]).toEqual({ content: "Choose a role in the target server." });
    }),
);

it.effect("stops and clears an unnamed legacy room without allowing unnamed setup", () =>
  Effect.gen(function* () {
    const current = { ...existing, name: null };
    const room = roomValue(north, { workspaceId: other, ...current });
    const stopped = yield* run("unset", { room }, { remote: true, current });
    expect(stopped.calls[1]).toEqual({
      workspaceId: other,
      responseReference,
      conversationId: "old",
      expectedRoom: current,
      patch: { name: null, running: false },
    });
    const clear = yield* run(
      "unset",
      { room, role: true, checkin_channel: true },
      { remote: true, current },
    );
    expect(clear.calls[1]).toEqual({
      workspaceId: other,
      responseReference,
      conversationId: "old",
      expectedRoom: current,
      patch: { name: null, roleId: null, checkinConversationId: null },
    });
    expect((yield* run("set", { name: "  " })).calls).toEqual([]);
    expect((yield* run("set", { room, channel: "new" }, { remote: true, current })).calls).toEqual(
      [],
    );
  }),
);

it.effect(
  "rejects a selection from before a round trip and forwards the fresh source identity",
  () =>
    Effect.gen(function* () {
      const returned = { ...existing, moveInvocationId: "reverse" };
      const stale = yield* run(
        "set",
        { room: choice, channel: "new" },
        { remote: true, current: returned },
      );
      expect(stale.calls).toEqual([]);
      expect(stale.replies[1]).toEqual({ content: "Choose a room in the target server." });
      const fresh = roomValue(north, { workspaceId: other, ...returned });
      const selected = yield* run(
        "set",
        { room: fresh, channel: "new" },
        { remote: true, current: returned },
      );
      expect(selected.calls[1]).toMatchObject({ expectedRoom: returned, conversationId: "new" });
    }),
);

it.effect("can stop or clear a stored room after its running channel disappears", () =>
  Effect.gen(function* () {
    const current = { ...existing, conversationId: "deleted" };
    const room = roomValue(north, { workspaceId: other, ...current });
    const stopped = yield* run("unset", { room }, { remote: true, current });
    expect(stopped.replies).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(stopped.calls[1]).toEqual({
      workspaceId: other,
      responseReference,
      conversationId: "deleted",
      expectedRoom: current,
      patch: { name: "Room A", running: false },
    });
    const cleared = yield* run("unset", { room, role: true }, { remote: true, current });
    expect(cleared.calls[1]).toMatchObject({ expectedRoom: current, patch: { roleId: null } });
    const invalid = yield* run("set", { room, channel: "deleted" }, { remote: true, current });
    expect(invalid.calls).toEqual([]);
    expect(invalid.replies[1]).toEqual({
      content: expect.stringContaining("Choose valid running"),
    });
  }),
);

const roomField = (deliveries: unknown[]) => {
  const delivery = Schema.decodeUnknownSync(
    Schema.Struct({
      payload: Schema.Struct({
        embeds: Schema.Array(
          Schema.Struct({
            fields: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
          }),
        ),
      }),
    }),
  )(deliveries[0]);
  return delivery.payload.embeds[0]?.fields.find((field) => field.name === "Room")?.value;
};

it.effect(
  "bounds new names before enqueue including escaped backticks and both inline delimiters",
  () =>
    Effect.gen(function* () {
      for (const name of ["A".repeat(1022), "`".repeat(511), "😀".repeat(511)]) {
        const result = yield* run("set", { name });
        expect(roomField(result.deliveries)).toHaveLength(1024);
        expect(result.calls[1]).toMatchObject({ patch: { name } });
      }
      for (const name of [
        "A".repeat(1023),
        "A".repeat(1100),
        "`".repeat(511) + "a",
        "😀".repeat(512),
      ]) {
        const refused = yield* run("set", { name });
        expect(refused.calls).toEqual([]);
        expect(refused.deliveries).toEqual([]);
        expect(refused.replies[1]).toEqual({
          content: expect.stringContaining("shorter room name"),
        });
      }
    }),
);

it.effect("bounds only the display of legacy names on status, moves and clears", () =>
  Effect.gen(function* () {
    for (const name of ["A".repeat(1020) + "😀😀", "`".repeat(600)]) {
      const current = { ...existing, name };
      const room = roomValue(north, { workspaceId: other, ...current });
      for (const sub of ["status", "set", "unset"]) {
        const result = yield* run(sub, sub === "set" ? { room, channel: "new" } : { room }, {
          remote: true,
          current,
        });
        const rendered = roomField(result.deliveries);
        expect(rendered?.length).toBeLessThanOrEqual(1024);
        expect(rendered).toMatch(/…`$/u);
        expect(rendered).not.toMatch(/[\uD800-\uDBFF\\]…/u);
        expect(result.calls[1]).toMatchObject({ expectedRoom: { name } });
        if (sub !== "status") expect(result.calls[1]).toMatchObject({ patch: { name } });
      }
    }
  }),
);
