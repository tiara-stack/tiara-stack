import { BotCapabilityStore } from "../services";
import { ResponseReference } from "sheet-bot-api";
import { RoomOrdersNavigate, RoomOrdersSend } from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { orderReviewLine } from "sheet-bot-api/actions";
import { navigateOrder, sendOrder } from "../messageComponents/buttons/roomOrder";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import {
  InteractionResponse,
  MessageComponentInteractionResponse,
  provideInteractionToken,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandOptionType as Type,
  MessageFlags,
  ComponentType,
  MessageType,
  InteractionType,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import { Effect, Layer, Schema, ConfigProvider } from "effect";
import { interaction, selectionDenied, Unauthorized } from "./commandFixture";
import { roomValue } from "./context";
import { orderHandler, requireOrderMonitor } from "./roomOrder";

const server = { id: "123456789012345680", name: "North" };
const room = {
  workspaceId: server.id,
  conversationId: "200",
  name: "Run One",
  running: true,
  checkinConversationId: null,
};
const run = (
  channel: string,
  selection?: string,
  capabilities = { workspaceId: server.id, capabilities: ["monitor"] },
) =>
  Effect.gen(function* () {
    const events: unknown[] = [];
    const ix = interaction(channel, "400", "order");
    yield* orderHandler({
      resolve: () => requireOrderMonitor(server.id, capabilities).pipe(Effect.as(server)),
      rooms: () => Effect.succeed([room]),
      channels: () => Effect.succeed(new Map([["200", "running"]])),
      submit: (input) => Effect.sync(() => events.push(input)),
    }).pipe(
      Effect.provideService(Ix.Interaction, {
        ...ix,
        guild_id: server.id,
        data: {
          ...ix.data,
          options:
            selection === undefined
              ? []
              : [
                  { name: "room", type: Type.String, value: selection },
                  { name: "hour", type: Type.Number, value: 3 },
                  { name: "healers", type: Type.Number, value: 0 },
                ],
        },
      }),
      Effect.provide(
        Layer.mock(InteractionResponse, {
          deferReply: (flags) =>
            Effect.sync(() => {
              events.push(flags);
              return true;
            }),
          editReply: ({ payload }) =>
            Effect.sync(() => {
              events.push(payload);
            }),
        }),
      ),
    );
    return events;
  });
const deferred = { flags: MessageFlags.Ephemeral };
const target = { workspaceId: server.id, conversationId: "200", conversationName: "Run One" };
it.effect(
  "privately drafts for the current room with workflow defaults or the verified override",
  () =>
    Effect.gen(function* () {
      expect(yield* run("200")).toEqual([deferred, target]);
      expect(yield* run("500", roomValue(server, room))).toEqual([
        deferred,
        { ...target, hour: 3, healNeeded: 0 },
      ]);
    }),
);
it.effect(
  "replies privately without creating an order for missing, stale, mismatched or unauthorized rooms",
  () =>
    Effect.gen(function* () {
      for (const result of [
        yield* run("500"),
        yield* run("200", roomValue(server, { ...room, name: "Old" })),
        yield* run("200", roomValue({ ...server, id: "other" }, room)),
      ]) {
        expect(result).toEqual([deferred, { content: expect.stringContaining("/order") }]);
      }
      for (const result of [
        yield* run("200", undefined, { workspaceId: server.id, capabilities: ["manage"] }),
        yield* run("200", undefined, { workspaceId: "other", capabilities: ["monitor"] }),
      ]) {
        expect(result).toEqual([deferred, { content: selectionDenied }]);
      }
    }),
);

const reference = Schema.decodeUnknownSync(ResponseReference)("order-reference");
const draft = "Monis: Luka\n" + orderReviewLine(server.id, "200");
const click = (action: "next" | "send", content: string, revoked = false) =>
  Effect.gen(function* () {
    const events: unknown[] = [];
    const original = interaction("500", "400", "order");
    const ix = {
      ...original,
      guild: { id: "100", features: [], locale: original.locale },
      type: InteractionType.MessageComponent,
      data: { component_type: ComponentType.Button, custom_id: action },
      message: {
        id: "700",
        channel_id: "500",
        content,
        author: {
          id: "800",
          username: "bot",
          discriminator: "0",
          avatar: null,
          global_name: null,
          bot: true,
        },
        flags: MessageFlags.Ephemeral,
        type: MessageType.Default,
        timestamp: "2026-01-01T00:00:00Z",
        edited_timestamp: null,
        tts: false,
        mention_everyone: false,
        mentions: [],
        mention_roles: [],
        attachments: [],
        embeds: [],
        pinned: false,
      },
    } satisfies APIMessageComponentInteraction;
    const record =
      <I extends string, V extends string>(contract: { identity: I; wireVersion: V }) =>
      (payload: unknown) =>
        revoked
          ? Effect.fail(new Unauthorized({ message: "private" }))
          : Effect.sync(() => {
              events.push(payload);
              return {
                invocationId: workflowInvocationIdFromString(
                  "123e4567-e89b-42d3-a456-426614174000",
                ),
                contractIdentity: contract.identity,
                wireVersion: contract.wireVersion,
              };
            });
    const acknowledge = (kind: string, flags: unknown) =>
      Effect.sync(() => {
        events.push([kind, flags]);
        return true;
      });
    yield* Effect.gen(function* () {
      const client = {
        enqueueRoomOrdersNavigate: record(RoomOrdersNavigate),
        enqueueRoomOrdersSend: record(RoomOrdersSend),
      };
      const store = yield* BotCapabilityStore;
      yield* action === "next" ? navigateOrder(client, store, "next") : sendOrder(client, store);
    }).pipe(
      provideInteractionToken,
      Effect.provideService(Ix.Interaction, ix),
      Effect.provide(
        Layer.mergeAll(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
          Layer.mock(MessageComponentInteractionResponse, {
            getAcknowledgementState: Effect.succeed<"deferred-update" | "deferred-reply">(
              action === "next" ? "deferred-update" : "deferred-reply",
            ),
            followUp: (payload) =>
              Effect.sync(() => {
                events.push(payload);
              }),
            deferReply: (flags) => acknowledge("reply", flags),
            deferUpdate: (flags) => acknowledge("update", flags),
            editReply: ({ payload }) =>
              Effect.sync(() => {
                events.push(payload);
              }),
          }),
          Layer.mock(BotCapabilityStore, {
            issueResponseReference: () => Effect.succeed(reference),
          }),
        ),
      ),
    );
    return events;
  });
it.effect("rejects stale navigation and Send privately without enqueueing", () =>
  Effect.gen(function* () {
    for (const action of ["next", "send"] as const)
      expect(yield* click(action, "old draft")).toEqual([
        ["reply", deferred],
        { content: expect.stringContaining("Create a new draft") },
      ]);
  }),
);
it.effect("updates the original private draft and confirms Send for the selected workspace", () =>
  Effect.gen(function* () {
    const payload = {
      workspaceId: server.id,
      messageConversationId: "500",
      messageId: "700",
      messageContent: draft,
      responseReference: reference,
    };
    expect(yield* click("next", draft)).toEqual([
      ["update", deferred],
      { ...payload, direction: "next" },
    ]);
    expect(yield* click("send", draft)).toEqual([["reply", deferred], payload]);
    expect(yield* click("next", "(tentative)\nMonis: Luka")).toMatchObject([
      ["reply", deferred],
      { workspaceId: "100", direction: "next" },
    ]);
  }),
);

it.effect("keeps revoked order navigation and confirmation private", () =>
  Effect.gen(function* () {
    expect(yield* click("next", draft, true)).toEqual([
      ["update", deferred],
      { content: selectionDenied, ...deferred },
    ]);
    expect(yield* click("send", draft, true)).toEqual([
      ["reply", deferred],
      { content: selectionDenied },
    ]);
  }),
);
