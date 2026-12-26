import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ComponentType, MessageFlags } from "discord-api-types/v10";
import { Context, Effect, Layer } from "effect";
import { interaction } from "./commandFixture";
import { makeTestHandler } from "./checkinTest";

const server = { id: "123456789012345680", name: "North" };
const reviewedRoutes = (monitorConversationId: string) => [
  {
    conversationName: "A",
    runningConversationId: "200",
    checkinConversationId: "300",
    monitorConversationId,
  },
];
class TestTranscript extends Context.Service<
  TestTranscript,
  {
    events: unknown[];
    sends: unknown[];
    state: { allowed: boolean; monitor: string };
  }
>()("test/CheckinTestTranscript") {}
const transcriptLayer = Layer.sync(TestTranscript, () => ({
  events: [],
  sends: [],
  state: { allowed: true, monitor: "400" },
}));
const fixture = Effect.gen(function* () {
  const { events, sends, state } = yield* TestTranscript;
  const handler = yield* makeTestHandler({
    resolve: () => Effect.succeed(state.allowed ? server : undefined),
    monitor: () => Effect.succeed(state.monitor),
    rooms: () =>
      Effect.succeed([
        {
          workspaceId: server.id,
          conversationId: "200",
          running: true,
          name: "A",
          roleId: null,
          checkinConversationId: "300",
        },
      ]),
    send: (input) => Effect.sync(() => sends.push(input)),
  });
  const response = Layer.mock(InteractionResponse, {
    deferReply: (flags) =>
      Effect.sync(() => {
        events.push(flags);
        return true;
      }),
    editReply: ({ payload }) =>
      Effect.sync(() => {
        events.push(payload);
      }),
  });
  const run = (action?: string, guild = server.id, hour?: number) => {
    const ix = interaction("500", "600", "checkin");
    if (!guild) delete ix.guild_id;
    else ix.guild_id = guild;
    return (
      action
        ? handler.select.pipe(
            Effect.provideService(Ix.MessageComponentData, {
              component_type: ComponentType.Button,
              custom_id: handler.prefix + action + ":" + ix.id,
            }),
          )
        : handler.submit(hour)
    ).pipe(Effect.provideService(Ix.Interaction, ix), Effect.provide(response));
  };
  return { events, sends, state, run };
}).pipe(Effect.provide(transcriptLayer));
const privateReply = { flags: MessageFlags.Ephemeral };
it.effect(
  "reviews destinations privately then anchors one public test in the invoking channel",
  () =>
    Effect.gen(function* () {
      const { events, sends, run } = yield* fixture;
      yield* run(undefined, server.id, 7);
      expect(events).toEqual([
        privateReply,
        expect.objectContaining({ content: expect.stringMatching(/hour 7.*500.*300.*400.*200/s) }),
      ]);
      expect(sends).toEqual([]);
      yield* run("confirm");
      expect(events[2]).toEqual({});
      yield* run("confirm");
      expect(sends).toEqual([
        {
          workspaceId: server.id,
          anchorConversationId: "500",
          reviewedRoutes: reviewedRoutes("400"),
          hour: 7,
        },
      ]);
    }),
);
it.effect("rejects DMs, missing monitor access and cross-server confirmation privately", () =>
  Effect.gen(function* () {
    const { events, sends, run, state } = yield* fixture;
    yield* run(undefined, "");
    state.allowed = false;
    yield* run();
    state.allowed = true;
    yield* run();
    yield* run("confirm", "other");
    expect(events.filter((_, i) => i % 2 === 0)).toEqual(Array(4).fill(privateReply));
    expect(sends).toEqual([]);
  }),
);
it.effect("rejects changed routes and cancellation and preserves omitted hour", () =>
  Effect.gen(function* () {
    const { events, sends, run, state } = yield* fixture;
    yield* run();
    expect(events[1]).toMatchObject({ content: expect.stringContaining("TEST RUN · hour 1 ·") });
    state.monitor = "401";
    yield* run("confirm");
    yield* run();
    yield* run("cancel");
    expect(sends).toEqual([]);
    yield* run();
    yield* run("confirm");
    expect(sends).toEqual([
      {
        workspaceId: server.id,
        anchorConversationId: "500",
        reviewedRoutes: reviewedRoutes("401"),
      },
    ]);
  }),
);
