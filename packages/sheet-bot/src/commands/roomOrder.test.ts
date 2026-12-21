import { orderReviewLine, reviewedOrderServer } from "sheet-bot-api/actions";
import { canNavigateOrder, confirmOrderSend } from "../messageComponents/buttons/roomOrder";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ApplicationCommandOptionType as Type, MessageFlags } from "discord-api-types/v10";
import { Effect, Layer } from "effect";
import { interaction } from "./commandFixture";
import { roomValue } from "./context";
import { orderHandler } from "./roomOrder";

const server = { id: "123456789012345680", name: "North" };
const room = {
  workspaceId: server.id,
  conversationId: "200",
  name: "Run One",
  running: true,
  checkinConversationId: null,
};
const run = (channel: string, selection?: string, allowed = true) =>
  Effect.gen(function* () {
    const events: unknown[] = [];
    const ix = interaction(channel, "400", "order");
    yield* orderHandler({
      resolve: () => (allowed ? Effect.succeed(server) : Effect.fail("denied")),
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
        yield* run("200", undefined, false),
      ]) {
        expect(result).toEqual([
          deferred,
          { content: expect.stringContaining("Check monitor access") },
        ]);
      }
    }),
);

it.effect("Send requires the visible public destination and only then starts delivery", () =>
  Effect.gen(function* () {
    const events: unknown[] = [];
    const click = (content: string) =>
      confirmOrderSend(
        content,
        {
          editReply: ({ payload }) =>
            Effect.sync(() => {
              events.push(payload);
            }),
        },
        Effect.sync(() => events.push("send")),
      );
    expect(canNavigateOrder("draft without a destination")).toBe(false);
    expect(canNavigateOrder("(tentative)\nMonis: Luka")).toBe(true);
    yield* click("draft without a destination");
    expect(events).toEqual([{ content: expect.stringContaining("Create a new draft") }]);
    const draft = "Monis: Luka\n" + orderReviewLine(server.id, "200");
    expect(reviewedOrderServer(draft)).toBe(server.id);
    expect(canNavigateOrder(draft)).toBe(true);
    yield* click(draft);
    expect(events).toHaveLength(2);
    expect(events.at(-1)).toBe("send");
  }),
);
