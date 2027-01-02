import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ComponentType, MessageFlags } from "discord-api-types/v10";
import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { interaction, selectionDenied, Unauthorized } from "./commandFixture";
import { choiceValue, roomValue } from "./context";
import { currentCheckinTarget, makeSendHandler } from "./checkinSend";

const server = { id: "123456789012345680", name: "North" };
const room = {
  workspaceId: server.id,
  conversationId: "200",
  name: "Room A",
  running: true,
  roleId: null,
  checkinConversationId: "300",
};
const fixture = Effect.gen(function* () {
  const state = {
    allowed: true,
    revoked: false,
    delay: Effect.void,
    configured: true,
    missingChannel: "",
    reviewedDestination: Option.none<string>(),
    room: { ...room },
    hour: 3,
    roster: "first",
  };
  const events: unknown[] = [];
  const sends: unknown[] = [];
  const handler = yield* makeSendHandler({
    recover: (number) =>
      Effect.succeed(
        number === "123"
          ? currentCheckinTarget(
              server.id,
              {
                server: choiceValue({ ...server, name: server.id }),
                room: roomValue(server, room),
                destination: "300",
              },
              [server],
            )
          : undefined,
      ),
    resolve: (key) =>
      Effect.succeed(
        state.allowed && (key === "north" || key === choiceValue(server)) ? server : undefined,
      ),
    rooms: () => Effect.succeed([state.room]),
    channels: () =>
      Effect.succeed(
        [
          { id: "200", name: "running" },
          { id: "300", name: "arrival" },
        ].filter((channel) => channel.id !== state.missingChannel),
      ),
    review: (_, id, hour) => {
      if (state.revoked) return Effect.fail(new Unauthorized({ message: "private" }));
      return state.configured
        ? Effect.succeed({
            room: state.room.name,
            runningConversationId: id,
            checkinConversationId: Option.getOrElse(
              state.reviewedDestination,
              () => state.room.checkinConversationId,
            ),
            hour: hour ?? state.hour,
            roster: state.roster,
          })
        : Effect.fail(new Error("unconfigured"));
    },
    send: (input) => Effect.sync(() => sends.push(input)),
  });
  const response = Layer.mock(InteractionResponse, {
    deferReply: (flags) =>
      Effect.sync(() => {
        events.push(flags);
        return true;
      }),
    editReply: ({ payload }) =>
      state.delay.pipe(
        Effect.map(() => {
          events.push(payload);
        }),
      ),
  });
  const run = (button?: string, user = "400", local = false) =>
    (button
      ? handler.select.pipe(
          Effect.provideService(Ix.MessageComponentData, {
            component_type: ComponentType.Button,
            custom_id: button,
          }),
        )
      : handler.submit({
          optionValueOptional: (key) =>
            Option.fromNullishOr(
              {
                server: "north",
                room: roomValue(server, room),
                hour: local ? 7 : undefined,
                template: local ? "Hello" : undefined,
              }[key],
            ),
        })
    ).pipe(
      Effect.provideService(Ix.Interaction, {
        ...interaction(local ? "300" : "500", user, "checkin"),
        guild_id: local ? server.id : "100",
      }),
      Effect.provide(response),
    );
  const buttons = () =>
    Schema.decodeUnknownSync(
      Schema.Struct({
        components: Schema.Array(
          Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) }),
        ),
      }),
    )(events[1]).components[0]!.components.map((b) => b.custom_id);
  return { state, events, sends, run, buttons };
});
const ephemeral = { flags: MessageFlags.Ephemeral };
it.effect("privately reviews North from South, then submits once for #arrival", () =>
  Effect.gen(function* () {
    const { run, events, sends, buttons } = yield* fixture;
    yield* run();
    expect(events).toEqual([
      ephemeral,
      expect.objectContaining({
        content: expect.stringMatching(/North.*Room A.*hour 3.*#arrival/),
      }),
    ]);
    expect(sends).toEqual([]);
    const [confirm] = buttons();
    yield* run(confirm, "other");
    expect(sends).toEqual([]);
    yield* Effect.all([run(confirm), run(confirm)], { concurrency: "unbounded" });
    expect(sends).toEqual([
      {
        workspaceId: server.id,
        conversationId: "200",
        reviewed: {
          room: "Room A",
          runningConversationId: "200",
          checkinConversationId: "300",
          hour: 3,
          roster: "first",
        },
      },
    ]);
    expect(events[2]).toEqual(ephemeral);
  }),
);
for (const reason of [
  "cancel",
  "expiry",
  "access",
  "room",
  "hour",
  "destination",
  "roster",
  "configuration",
] as const) {
  const content = reason === "access" ? selectionDenied : expect.stringContaining("/checkin send");
  it.effect(`prevents submission after ${reason} changes or invalidates the review`, () =>
    Effect.gen(function* () {
      const { state, events, sends, run, buttons } = yield* fixture;
      yield* run();
      const [confirm, cancel] = buttons();
      if (reason === "cancel") {
        yield* run(cancel);
        expect(events.at(-1)).toEqual({ content: "Cancelled. No check-in sent." });
      }
      if (reason === "expiry") yield* TestClock.adjust("5 minutes");
      if (reason === "access") state.allowed = false;
      if (reason === "room") state.room.name = "Room B";
      if (reason === "hour") state.hour++;
      if (reason === "destination") state.room.checkinConversationId = "200";
      if (reason === "roster") state.roster = "changed";
      if (reason === "configuration") state.configured = false;
      yield* run(confirm);
      expect(events.at(-2)).toEqual(ephemeral);
      expect(events.at(-1)).toMatchObject({
        content,
      });
      expect(sends).toEqual([]);
    }),
  );
}
it.effect("delivers locally without a second prompt, retaining explicit overrides", () =>
  Effect.gen(function* () {
    const { events, sends, run } = yield* fixture;
    yield* run(undefined, "400", true);
    expect(events).toEqual([ephemeral]);
    expect(sends).toMatchObject([
      { hour: 7, template: "Hello", reviewed: { hour: 7, checkinConversationId: "300" } },
    ]);
  }),
);
it.effect("withholds the preview without monitor access or operational configuration", () =>
  Effect.gen(function* () {
    const { state, events, sends, run } = yield* fixture;
    state.allowed = false;
    yield* run();
    state.allowed = true;
    state.configured = false;
    yield* run();
    const retry = { content: expect.stringContaining("/checkin send") };
    expect(events).toEqual([ephemeral, { content: selectionDenied }, ephemeral, retry]);
    expect(sends).toEqual([]);
  }),
);
it.effect("rejects a missing channel or a disagreement between the workflow and room mapping", () =>
  Effect.gen(function* () {
    const { state, events, sends, run } = yield* fixture;
    for (const channel of ["200", "300"]) {
      state.missingChannel = channel;
      yield* run();
      expect(events.at(-1)).toEqual({ content: expect.stringContaining("/checkin send") });
    }
    state.missingChannel = "";
    state.reviewedDestination = Option.some("200");
    yield* run();
    expect(events.at(-1)).toEqual({ content: expect.stringContaining("/checkin send") });
    expect(sends).toEqual([]);
  }),
);

it.effect("requires fresh confirmation even for a local Retry and rechecks monitor access", () =>
  Effect.gen(function* () {
    const { run, buttons, events, state, sends } = yield* fixture;
    yield* run("checkin-send:retry:123", "400", true);
    expect(events[1]).toMatchObject({ content: expect.stringContaining("#arrival") });
    expect(sends).toEqual([]);
    state.allowed = false;
    yield* run(buttons()[0], "400", true);
    expect(events.at(-1)).toEqual({ content: selectionDenied });
    expect(sends).toEqual([]);
  }),
);

it.effect("keeps remote check-in confirmation disabled until the private review arrives", () =>
  Effect.gen(function* () {
    const { state, run, sends } = yield* fixture;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    state.delay = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const pending = yield* run().pipe(Effect.forkChild);
    yield* Deferred.await(started);
    state.delay = Effect.void;
    const confirm = "checkin-send:confirm:123456789012345678";
    yield* run(confirm);
    expect(sends).toEqual([]);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(pending);
    yield* run(confirm);
    expect(sends).toHaveLength(1);
  }),
);

it.effect("denies loss of monitor access during the local preview without dispatch", () =>
  Effect.gen(function* () {
    const { run, state, events, sends } = yield* fixture;
    state.revoked = true;
    yield* run(undefined, "400", true);
    expect(events).toEqual([ephemeral, { content: selectionDenied }]);
    expect(sends).toEqual([]);
  }),
);
