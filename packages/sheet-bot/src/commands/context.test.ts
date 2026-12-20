import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import type { APIChatInputApplicationCommandInteraction } from "dfx/types";
import { InteractionResponse } from "dfx-discord-utils/utils";
import {
  ApplicationCommandType,
  ChannelType,
  GuildMemberFlags,
  InteractionType,
  Locale,
  MessageFlags,
} from "discord-api-types/v10";
import { Context, Effect, Layer, Option, Schema, Stream } from "effect";
import { AuthorizationLoadWorkspaceCapabilities } from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { SheetWorkflowHttpRequestContext } from "../services";
import { contextHandler } from "./context";

const interaction = (channelId: string): APIChatInputApplicationCommandInteraction => ({
  id: "123456789012345678",
  application_id: "application-1",
  type: InteractionType.ApplicationCommand,
  data: { id: "command-1", name: "context", type: ApplicationCommandType.ChatInput },
  guild_id: "100",
  member: {
    user: {
      id: "400",
      username: "monitor",
      discriminator: "0001",
      global_name: null,
      avatar: null,
    },
    roles: [],
    permissions: "0",
    joined_at: null,
    flags: GuildMemberFlags.CompletedOnboarding,
    deaf: false,
    mute: false,
  },
  channel_id: channelId,
  channel: { id: channelId, type: ChannelType.GuildText },
  token: "interaction-token",
  version: 1,
  app_permissions: "0",
  locale: Locale.EnglishUS,
  entitlements: [],
  authorizing_integration_owners: {},
  attachment_size_limit: 8_000_000,
});

const room = {
  workspaceId: "100",
  conversationId: "200",
  checkinConversationId: "300",
  running: true,
  name: "Room A",
};

const reference = {
  invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
  contractIdentity: AuthorizationLoadWorkspaceCapabilities.identity,
  wireVersion: AuthorizationLoadWorkspaceCapabilities.wireVersion,
} as const;

type Reads = Parameters<typeof contextHandler>[0];
type Rooms = Effect.Success<ReturnType<Reads["conversations"]>>;
class Fixture extends Context.Service<Fixture, { events: unknown[]; canManage: boolean }>()(
  "test/context/fixture",
) {}

const invoke = (
  channelId: string,
  rows: Rooms,
  { authorized = true, nameUnavailable = false, revoked = false } = {},
) =>
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    const { events } = fixture;
    const response = Layer.mock(InteractionResponse, {
      deferReply: (payload) =>
        Effect.sync(() => {
          events.push(payload);
          return true;
        }),
      editReply: ({ payload }) =>
        Effect.sync(() => {
          events.push(payload.content);
        }),
    });
    const handler = contextHandler({
      workflow: {
        authorizationLoadWorkspaceCapabilities: {
          enqueue: ({ workspaceId }) =>
            Effect.gen(function* () {
              const caller = yield* Effect.serviceOption(SheetWorkflowHttpRequestContext);
              events.push(["authorize", workspaceId, Option.getOrThrow(caller).discordUserId]);
              return reference;
            }),
          get: () => Stream.never,
          list: () => Stream.never,
        },
      },
      observe: (user, observed) => {
        events.push(["observe", user, observed]);
        const value = Schema.decodeUnknownSync(AuthorizationLoadWorkspaceCapabilities.success)({
          workspaceId: "100",
          capabilities: fixture.canManage ? ["manage"] : ["member"],
        });
        const now = new Date(0);
        return Stream.succeed(
          Option.some({
            reference,
            result: { _tag: "Success" as const, value, completedAt: now },
            submittedAt: now,
            updatedAt: now,
          }),
        );
      },
      serverName: (server) =>
        Effect.suspend(() => {
          events.push(["server", server]);
          if (revoked) fixture.canManage = false;
          return nameUnavailable ? Effect.fail("private lookup error") : Effect.succeed("North");
        }),
      conversations: (server) =>
        Effect.sync(() => {
          events.push(["rooms", server]);
          return rows;
        }),
    });
    yield* handler().pipe(
      Effect.provide(response),
      Effect.provideService(Ix.Interaction, interaction(channelId)),
    );
    return events;
  }).pipe(Effect.provide(Layer.sync(Fixture, () => ({ events: [], canManage: authorized }))));

const accessCheck = [
  ["authorize", "100", "400"],
  ["observe", "400", reference],
];
const permissionCheck = [{ flags: MessageFlags.Ephemeral }, ...accessCheck];
const authorizedReads = [...permissionCheck, ["server", "100"], ["rooms", "100"]];

it.effect("privately distinguishes the invocation from room action destinations", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room])).toEqual([
      ...authorizedReads,
      "Invocation server: North\nInvocation channel: <#200>\nInferred room: Room A\nRunning channel: <#200>\nCheck-in destination: <#300>",
    ]);
  }),
);

it.effect("leaves arrival, unmapped, inactive, foreign and ambiguous mappings unresolved", () =>
  Effect.gen(function* () {
    for (const [channel, rows] of [
      ["300", [room]],
      ["999", [room]],
      ["200", [{ ...room, running: false }]],
      ["200", [{ ...room, workspaceId: "101" }]],
      ["200", [room, { ...room, name: "Room B" }]],
    ] as const) {
      expect(yield* invoke(channel, rows)).toEqual([
        ...authorizedReads,
        `Invocation server: North\nInvocation channel: <#${channel}>\nInferred room: Unresolved\nRunning channel: Unresolved\nCheck-in destination: Unresolved`,
      ]);
    }
  }),
);

it.effect(
  "shows the running channel when check-ins have no override and leaves the mapping intact",
  () =>
    Effect.gen(function* () {
      const mapping = Object.freeze({ ...room, checkinConversationId: null });
      expect((yield* invoke("200", [mapping])).at(-1)).toContain("Check-in destination: <#200>");
      expect(mapping.checkinConversationId).toBeNull();
    }),
);

it.effect("denies privately before discovering any server or room details", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room], { authorized: false })).toEqual([
      ...permissionCheck,
      "I couldn’t access that selection. Check your selection or permissions.",
    ]);
  }),
);

it.effect("distinguishes an unnamed running room from an unresolved mapping", () =>
  Effect.gen(function* () {
    for (const name of [null, "   "]) {
      expect((yield* invoke("200", [{ ...room, name }])).at(-1)).toBe(
        "Invocation server: North\nInvocation channel: <#200>\nInferred room: Unnamed room\nRunning channel: <#200>\nCheck-in destination: <#300>",
      );
    }
  }),
);

it.effect("uses the server ID privately after a failed name lookup and renewed access", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room], { nameUnavailable: true })).toEqual([
      ...permissionCheck,
      ["server", "100"],
      ...accessCheck,
      ["rooms", "100"],
      "Invocation server: 100\nInvocation channel: <#200>\nInferred room: Room A\nRunning channel: <#200>\nCheck-in destination: <#300>",
    ]);
  }),
);

it.effect("stops before reading rooms if access was revoked during the name lookup", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room], { nameUnavailable: true, revoked: true })).toEqual([
      ...permissionCheck,
      ["server", "100"],
      ...accessCheck,
      "I couldn’t access that selection. Check your selection or permissions.",
    ]);
  }),
);
