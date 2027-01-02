import { roomLabels } from "./roomLabels";
import { handlers } from "dfx/Interactions/handlers";
import type { APIApplicationCommandAutocompleteInteraction } from "dfx/types";
import {
  ApplicationCommandOptionType as Kind,
  ApplicationCommandType,
} from "discord-api-types/v10";
import { choiceValue, makeSearchRetries } from "./context";
import { enqueueChannelFillers, makeFillersHandler } from "./fillers";
import {
  lookupReads,
  makeRoomPicker,
  scheduleRooms,
  scopedLookups,
  makeRoomAutocomplete,
} from "./scheduleRooms";
import { expect, it } from "@effect/vitest";
import { Discord, DiscordREST, Ix } from "dfx";
import { InteractionResponse, provideInteractionToken } from "dfx-discord-utils/utils";
import {
  ComponentType,
  MessageFlags,
  MessageType,
  InteractionType,
  type APIMessageComponentInteraction,
} from "discord-api-types/v10";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Stream,
  Schema,
} from "effect";
import { WorkspaceId } from "sheet-workflow-contracts/values";
import { interaction, Unauthorized } from "./commandFixture";
import { ResponseReference } from "sheet-bot-api";
import { SheetWorkflowHttpClient, SheetZeroClient } from "../services";
import {
  SchedulesDeliverChannelFillers,
  SchedulesLoadRooms,
  ScreenshotsCaptureAndDeliver,
} from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { enqueueScreenshot, makeScreenshotHandler } from "./screenshot";

const workspaceId = Schema.decodeSync(WorkspaceId)("100000000000000001");
const request = { workspaceId, day: 2 };
const room = { workspaceId, conversationId: "200", name: "Room A", running: true };
const deniedReply = {
  content: "I couldn’t access that selection. Check your selection or permissions.",
};
const makeCaptureState = () => {
  // Share the transcript across a command and its follow-ups, never across tests.
  const captures: (typeof request & { conversationName: string })[] = [];
  const events: unknown[] = [];
  let publication: Effect.Effect<void, unknown> = Effect.void;
  const publishWith = (effect: Effect.Effect<void, unknown>) => {
    publication = effect;
  };
  const state = {
    uncertainCapture: false,
    pauseRead: false,
    readFailed: false,
    allowed: true,
    rooms: [room],
    scheduled: false,
    server: Option.none<string>(),
    explicit: Option.none<string>(),
  };
  return { captures, events, publishWith, state, publication: () => publication };
};
const CaptureState = Context.Service<ReturnType<typeof makeCaptureState>>(
  "test/screenshotCaptureState",
);
const fixture = Effect.gen(function* () {
  const { captures, events, publishWith, state, publication } = yield* CaptureState;
  const readStarted = yield* Deferred.make<void>();
  const resumeRead = yield* Deferred.make<void>();
  const handler = yield* makeScreenshotHandler({
    authorize: (server) =>
      Effect.sync(() => {
        events.push(server);
        return state.allowed;
      }),
    conversations: (server, { day }) =>
      Effect.gen(function* () {
        if (state.readFailed) return yield* Effect.fail(new Error("room lookup unavailable"));
        if (state.pauseRead) {
          yield* Deferred.succeed(readStarted, undefined);
          yield* Deferred.await(resumeRead);
        }
        if (state.scheduled) {
          expect(day).toBe(2);
          return scheduleRooms(server, state.rooms, ["Room A"]);
        }
        return state.rooms;
      }),
    deliver: (input) =>
      Effect.gen(function* () {
        captures.push(input);
        events.push(input);
        if (state.uncertainCapture) return yield* Effect.fail(new Error("unknown enqueue outcome"));
      }),
  });
  const response = Layer.mock(InteractionResponse, {
    deferReply: (flags) =>
      Effect.sync(() => {
        events.push(flags);
        return true;
      }),
    editReply: ({ payload }) =>
      Effect.gen(function* () {
        events.push(payload);
        if (payload.components) yield* publication();
      }),
  });
  const run = (channel: string, pick?: { custom_id: string; value: string }, user = "400") =>
    (pick
      ? handler.select.pipe(
          Effect.provideService(Ix.MessageComponentData, {
            custom_id: pick.custom_id,
            component_type: ComponentType.StringSelect,
            values: [pick.value],
          }),
        )
      : handler.submit({
          optionValue: () => request.day,
          optionValueOptional: (name) => ({ server: state.server, room: state.explicit })[name],
        })
    ).pipe(
      Effect.provideService(Ix.Interaction, {
        ...interaction(channel, user, "screenshot"),
        id: String(events.length + 1),
        guild_id: pick ? "101" : workspaceId,
      }),
      Effect.provide(response),
    );
  return { events, state, run, captures, readStarted, resumeRead, publishWith };
}).pipe(Effect.provide(Layer.sync(CaptureState, makeCaptureState)));
const privateReply = { flags: MessageFlags.Ephemeral };
const page = (payload: unknown) => {
  const data = Schema.decodeUnknownSync(
    Schema.Struct({
      content: Schema.String,
      components: Schema.Array(
        Schema.Struct({
          components: Schema.Array(
            Schema.Struct({
              custom_id: Schema.String,
              options: Schema.Array(
                Schema.Struct({
                  label: Schema.String,
                  value: Schema.String,
                  description: Schema.optional(Schema.String),
                }),
              ),
            }),
          ),
        }),
      ),
    }),
  )(payload);
  expect(data.content).toContain("complete");
  expect(data.content).not.toContain("channel_name");
  const select = data.components[0]!.components[0]!;
  expect(select.options.length).toBeLessThanOrEqual(25);
  return select;
};
const menu = (payload: unknown) => {
  const select = page(payload);
  const option = select.options[0]!;
  expect(option.label).toContain("Room A");
  return { custom_id: select.custom_id, value: option.value };
};
it.effect("captures Day 2 privately in the running channel", () =>
  Effect.gen(function* () {
    const { events, run } = yield* fixture;
    yield* run("200");
    expect(events).toEqual([privateReply, workspaceId, { ...request, conversationName: "Room A" }]);
  }),
);
it.effect("rechecks a caller-owned room choice, refreshes stale options and completes once", () =>
  Effect.gen(function* () {
    const { events, state, run, captures } = yield* fixture;
    yield* run("300");
    expect(events).toEqual([privateReply, workspaceId, expect.anything()]);
    const pick = menu(events.at(-1));
    yield* run("300", pick, "401");
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("selection") });
    state.rooms = [{ ...room, conversationId: "201" }];
    yield* run("300", pick);
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("no longer valid") });
    const fresh = menu(events.at(-1));
    expect(fresh.custom_id).not.toBe(pick.custom_id);
    yield* run("300", fresh);
    expect(events.slice(-3)).toEqual([
      privateReply,
      workspaceId,
      { ...request, conversationName: "Room A" },
    ]);
    yield* run("300", fresh);
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("selection") });
    expect(captures).toHaveLength(1);
  }),
);
it.effect("denies a revoked monitor without capturing or showing rooms", () =>
  Effect.gen(function* () {
    const { events, state, run } = yield* fixture;
    yield* run("999");
    state.allowed = false;
    yield* run("999", menu(events.at(-1)));
    expect(events.slice(3)).toEqual([privateReply, workspaceId, deniedReply]);
  }),
);

const manyRooms = Array.from({ length: 51 }, (_, i) => ({
  ...room,
  conversationId: String(500 + i),
  name: "Room " + (i + 1),
}));
const choose = (payload: unknown, label: string) => {
  const select = page(payload);
  const option = select.options.find((o) => o.label === label);
  expect(option).toBeDefined();
  return { custom_id: select.custom_id, value: option!.value };
};
it.effect("navigates privately in both directions and completes only the current page once", () =>
  Effect.gen(function* () {
    const { events, state, run, captures } = yield* fixture;
    state.rooms = manyRooms;
    yield* run("300");
    const first = events.at(-1);
    const next = choose(first, "Next page");
    yield* run("300", next, "401");
    expect(events.slice(-2)).toEqual([
      privateReply,
      expect.objectContaining({ content: expect.stringContaining("selection") }),
    ]);
    yield* run("300", next);
    const second = events.at(-1);
    yield* run("300", choose(first, "Room 1"));
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("selection") });
    yield* run("300", choose(second, "Previous page"));
    yield* run("300", choose(events.at(-1), "Next page"));
    yield* run("300", choose(events.at(-1), "Next page"));
    const last = choose(events.at(-1), "Room 51");
    yield* run("300", last);
    expect(events.slice(-3)).toEqual([
      privateReply,
      workspaceId,
      { ...request, conversationName: "Room 51" },
    ]);
    yield* run("300", last);
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("selection") });
    expect(captures).toEqual([{ ...request, conversationName: "Room 51" }]);
    expect(events.filter((e) => e === workspaceId)).toHaveLength(6);
  }),
);
it.effect("rechecks access before showing another page", () =>
  Effect.gen(function* () {
    const { events, state, run } = yield* fixture;
    state.rooms = manyRooms;
    yield* run("300");
    state.allowed = false;
    yield* run("300", choose(events.at(-1), "Next page"));
    expect(events.slice(3)).toEqual([privateReply, workspaceId, deniedReply]);
  }),
);
it.effect("refreshes the overflow page on a remap without completing a stale pick", () =>
  Effect.gen(function* () {
    const { events, state, run, captures } = yield* fixture;
    state.rooms = manyRooms.slice(0, 26);
    yield* run("300");
    yield* run("300", choose(events.at(-1), "Next page"));
    const last = choose(events.at(-1), "Room 26");
    state.rooms = state.rooms.map((r) =>
      r.name === "Room 26" ? { ...r, conversationId: "777" } : r,
    );
    yield* run("300", last);
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("no longer valid") });
    const fresh = choose(events.at(-1), "Room 26");
    yield* run("300", { ...fresh, value: last.value });
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("selection") });
    expect(captures).toHaveLength(0);
    yield* run("300", fresh);
    expect(events.slice(-3)).toEqual([
      privateReply,
      workspaceId,
      { ...request, conversationName: "Room 26" },
    ]);
  }),
);

it.effect("uses an explicit remote server instead of inferring from the local channel", () =>
  Effect.gen(function* () {
    const { events, state, run } = yield* fixture;
    const remote = Schema.decodeSync(WorkspaceId)("100000000000000002");
    state.server = Option.some(remote);
    state.rooms = [{ ...room, workspaceId: remote }];
    yield* run("200");
    expect(events).toEqual([privateReply, remote, expect.anything()]);
    yield* run("200", menu(events.at(-1)));
    expect(events.slice(3)).toEqual([
      privateReply,
      remote,
      { workspaceId: remote, day: 2, conversationName: "Room A" },
    ]);
  }),
);

it.effect("allows retry after a room read failure and consumes the recovered pick once", () =>
  Effect.gen(function* () {
    const { events, state, run, captures } = yield* fixture;
    yield* run("300");
    const pick = menu(events.at(-1));
    state.readFailed = true;
    yield* run("300", pick);
    expect(events.slice(3)).toEqual([privateReply, workspaceId, deniedReply]);
    state.readFailed = false;
    yield* run("300", pick);
    expect(events.slice(-3)).toEqual([
      privateReply,
      workspaceId,
      { ...request, conversationName: "Room A" },
    ]);
    yield* run("300", pick);
    expect(events.slice(-2)).toEqual([
      privateReply,
      expect.objectContaining({ content: expect.stringContaining("selection") }),
    ]);
    expect(captures).toHaveLength(1);
  }),
);

it.effect(
  "only one overlapping selection may capture, even when the earlier read finishes last",
  () =>
    Effect.gen(function* () {
      const { events, state, run, captures, readStarted, resumeRead } = yield* fixture;
      yield* run("300");
      const pick = menu(events.at(-1));
      state.pauseRead = true;
      const slower = yield* run("300", pick).pipe(Effect.forkChild);
      yield* Deferred.await(readStarted);
      state.pauseRead = false;
      yield* run("300", pick);
      yield* Deferred.succeed(resumeRead, undefined);
      yield* Fiber.join(slower);
      expect(events.at(-1)).toEqual(deniedReply);
      expect(captures).toEqual([{ ...request, conversationName: "Room A" }]);
    }),
);

const pickerInteraction = (pick: ReturnType<typeof menu>) => {
  const original = interaction("300", "400", "screenshot");
  return {
    ...original,
    id: "123456789012345679",
    token: "follow-up-token",
    guild_id: workspaceId,
    type: InteractionType.MessageComponent,
    data: {
      component_type: ComponentType.StringSelect,
      custom_id: pick.custom_id,
      values: [pick.value],
    },
    message: {
      id: "123456789012345680",
      channel_id: original.channel_id,
      author: {
        id: "123456789012345681",
        username: "TiaraBot",
        discriminator: "0001",
        global_name: null,
        avatar: null,
        bot: true,
      },
      flags: MessageFlags.Ephemeral,
      type: MessageType.Default,
      timestamp: "2026-01-01T00:00:00Z",
      edited_timestamp: null,
      content: "Choose a room",
      tts: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      pinned: false,
    },
  } satisfies APIMessageComponentInteraction;
};

class LookupTranscript extends Context.Service<
  LookupTranscript,
  { events: unknown[]; discovery: "rooms" | "wrongServer" | "missing" | "empty"; issued: unknown[] }
>()("test/LookupTranscript") {}
const transcriptLayer = Layer.sync(LookupTranscript, () => ({
  events: [],
  discovery: "rooms" as const,
  issued: [],
}));
const recordReplies = (events: unknown[]) =>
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
  });

for (const { command, revoked } of (["screenshot", "fillers"] as const).flatMap((command) =>
  [false, true].map((revoked) => ({ command, revoked })),
)) {
  it.effect(
    `routes the registered ${command} picker only to the authorized follow-up’s private response · revoked=${revoked}`,
    () =>
      Effect.gen(function* () {
        const { events, issued } = yield* LookupTranscript;
        const enqueued = yield* Deferred.make<unknown>();
        const reference = Schema.decodeSync(ResponseReference)("picker-reference");
        const store: Parameters<typeof enqueueScreenshot>[2] = {
          issueResponseReference: (details) =>
            Effect.sync(() => {
              issued.push(details);
              return reference;
            }),
        };
        const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");
        const reads = {
          authorize: () => Effect.succeed(true),
          conversations: () => Effect.succeed(scheduleRooms(workspaceId, [], ["Room A"])),
        };
        const recordEnqueue =
          <Identity extends string, Version extends string>(contract: {
            readonly identity: Identity;
            readonly wireVersion: Version;
          }) =>
          (payload: unknown) =>
            revoked
              ? Effect.fail(new Unauthorized({ message: "private policy" }))
              : Deferred.succeed(enqueued, payload).pipe(
                  Effect.as({
                    invocationId,
                    contractIdentity: contract.identity,
                    wireVersion: contract.wireVersion,
                  }),
                );
        const workflow = {
          enqueueScreenshotsCaptureAndDeliver: recordEnqueue(ScreenshotsCaptureAndDeliver),
          enqueueSchedulesDeliverChannelFillers: recordEnqueue(SchedulesDeliverChannelFillers),
        };
        const handler = yield* {
          screenshot: () =>
            makeScreenshotHandler({
              ...reads,
              deliver: (input) =>
                Effect.flatMap(InteractionResponse, (response) =>
                  enqueueScreenshot(response, workflow, store, input),
                ),
            }),
          fillers: () =>
            makeFillersHandler({
              ...reads,
              deliver: (input) =>
                Effect.flatMap(InteractionResponse, (response) =>
                  enqueueChannelFillers(response, workflow, store, input),
                ),
            }),
        }[command]();
        const args = { day: 2, start_hour: 4, end_hour: 8 };
        yield* handler
          .submit({
            optionValue: (key: keyof typeof args) => args[key],
            optionValueOptional: () => Option.none(),
          })
          .pipe(
            provideInteractionToken,
            Effect.provideService(Ix.Interaction, {
              ...interaction("300", "400", command),
              guild_id: workspaceId,
            }),
            Effect.provide(recordReplies(events)),
          );
        expect(events[0]).toEqual(privateReply);
        const click = pickerInteraction(menu(events.at(-1)));
        const picker = yield* makeRoomPicker(handler);
        expect(picker.predicate(click.data.custom_id)).toBe(true);
        yield* handler.select.pipe(
          provideInteractionToken,
          Effect.provideService(Ix.Interaction, interaction("300", "401", command)),
          Effect.provideService(Ix.MessageComponentData, click.data),
          Effect.provide(recordReplies(events)),
        );
        expect(events.slice(-2)).toEqual([privateReply, deniedReply]);
        expect(issued).toEqual([]);
        expect(yield* Deferred.isDone(enqueued)).toBe(false);
        if (revoked) {
          yield* handler.select.pipe(
            provideInteractionToken,
            Effect.provideService(Ix.Interaction, click),
            Effect.provideService(Ix.MessageComponentData, click.data),
            Effect.provide(recordReplies(events)),
          );
          expect(events.slice(-2)).toEqual([privateReply, deniedReply]);
          expect(issued).toHaveLength(1);
          expect(yield* Deferred.isDone(enqueued)).toBe(false);
          return;
        }
        const initial = yield* picker.handle.pipe(
          Effect.provideService(Ix.Interaction, click),
          Effect.provideService(Ix.MessageComponentData, click.data),
        );
        expect(initial).toMatchObject({ type: 5, data: privateReply });
        expect(yield* Deferred.await(enqueued)).toEqual({
          ...{ screenshot: request, fillers: { workspaceId, startHour: 4, finishHour: 8 } }[
            command
          ],
          conversationName: "Room A",
          responseReference: reference,
        });
        expect(issued).toEqual([
          expect.objectContaining({
            interactionToken: click.token,
            workspaceId,
            permittedOperations: ["respond"],
          }),
        ]);
      }).pipe(
        Effect.provide(transcriptLayer),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
        ),
        Effect.provide(
          Layer.mock(DiscordREST, {
            httpClient: HttpClient.make(() => Effect.die("Unexpected Discord request")),
            withFormData: () => () => Effect.die("Unexpected form"),
            withFiles: () => () => Effect.die("Unexpected files"),
          }),
        ),
      ),
  );
}
it.effect(
  "completes a duplicate-name choice only while its selected channel still maps to that name",
  () =>
    Effect.gen(function* () {
      const { events, state, run, captures } = yield* fixture;
      const other = { ...room, conversationId: "201", name: " Room A " };
      state.rooms = [room, other];
      yield* run("300");
      const first = page(events.at(-1));
      const selected = first.options[1]!;
      state.rooms = [room, { ...other, name: "Room B" }, { ...room, conversationId: "202" }];
      yield* run("300", { custom_id: first.custom_id, value: selected.value });
      expect(captures).toHaveLength(0);
      expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("no longer valid") });
      yield* run("300", menu(events.at(-1)));
      expect(captures).toEqual([{ ...request, conversationName: "Room A" }]);
      expect(first.options.map((o) => o.description)).toEqual([
        "Running channel ID 200",
        "Running channel ID 201",
      ]);
    }),
);

const rejectedPage = Effect.fail(
  Discord.DiscordRestError(
    "ErrorResponse",
    { message: "Invalid form body", code: 50035 },
    HttpClientResponse.fromWeb(
      HttpClientRequest.patch("https://discord.invalid"),
      new Response(null, { status: 400 }),
    ),
  ),
);

it.effect("keeps navigation exclusive until rejection and lets only the owner retry", () =>
  Effect.gen(function* () {
    const { events, state, run, captures, publishWith } = yield* fixture;
    state.rooms = manyRooms;
    yield* run("300");
    const first = events.at(-1);
    const next = choose(first, "Next page");
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    publishWith(
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.andThen(rejectedPage),
      ),
    );
    const publishing = yield* run("300", next).pipe(Effect.exit, Effect.forkChild);
    yield* Deferred.await(started);
    const failedPick = choose(events.at(-1), "Room 24");
    yield* run("300", choose(first, "Room 1"));
    expect(events.at(-1)).toEqual(deniedReply);
    yield* run("300", failedPick);
    expect(events.at(-1)).toEqual(deniedReply);
    yield* Deferred.succeed(resume, undefined);
    expect(Exit.isFailure(yield* Fiber.join(publishing))).toBe(true);
    publishWith(Effect.void);
    yield* run("300", failedPick);
    expect(events.at(-1)).toEqual(deniedReply);
    yield* run("300", next, "401");
    expect(events.at(-1)).toEqual(deniedReply);
    state.allowed = false;
    yield* run("300", next);
    expect(events.slice(-3)).toEqual([privateReply, workspaceId, deniedReply]);
    state.allowed = true;
    yield* run("300", next);
    const pick = choose(events.at(-1), "Room 24");
    yield* run("300", next);
    expect(events.at(-1)).toEqual(deniedReply);
    yield* run("300", pick);
    expect(captures).toEqual([{ ...request, conversationName: "Room 24" }]);
  }),
);

it.effect("retries a rejected stale-room refresh against the latest mapping", () =>
  Effect.gen(function* () {
    const { events, state, run, captures, publishWith } = yield* fixture;
    yield* run("300");
    const stale = menu(events.at(-1));
    state.rooms = [{ ...room, name: "Room B" }];
    publishWith(rejectedPage);
    expect(Exit.isFailure(yield* Effect.exit(run("300", stale)))).toBe(true);
    const rejected = choose(events.at(-1), "Room B");
    publishWith(Effect.void);
    state.rooms = [{ ...room, name: "Room C" }];
    yield* run("300", stale);
    const fresh = choose(events.at(-1), "Room C");
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("no longer valid") });
    yield* run("300", rejected);
    expect(events.at(-1)).toEqual(deniedReply);
    yield* run("300", stale);
    expect(events.at(-1)).toEqual(deniedReply);
    yield* run("300", fresh);
    expect(captures).toEqual([{ ...request, conversationName: "Room C" }]);
  }),
);

it.effect("never reopens a picker after an uncertain edit or capture", () =>
  Effect.gen(function* () {
    const { events, state, run, captures, publishWith } = yield* fixture;
    state.rooms = manyRooms;
    yield* run("300");
    const first = events.at(-1);
    publishWith(Effect.fail(new Error("connection lost")));
    expect(Exit.isFailure(yield* Effect.exit(run("300", choose(first, "Next page"))))).toBe(true);
    const possible = choose(events.at(-1), "Room 24");
    yield* run("300", choose(first, "Room 1"));
    expect(events.at(-1)).toEqual(deniedReply);
    state.uncertainCapture = true;
    expect(Exit.isFailure(yield* Effect.exit(run("300", possible)))).toBe(true);
    yield* run("300", possible);
    expect(events.at(-1)).toEqual(deniedReply);
    expect(captures).toEqual([{ ...request, conversationName: "Room 24" }]);
  }),
);

it.effect("allows backward navigation to retry after a Discord rate limit", () =>
  Effect.gen(function* () {
    const { events, state, run, captures, publishWith } = yield* fixture;
    state.rooms = manyRooms;
    yield* run("300");
    yield* run("300", choose(events.at(-1), "Next page"));
    const back = choose(events.at(-1), "Previous page");
    publishWith(
      Effect.fail(
        Discord.DiscordRestError(
          "RatelimitedResponse",
          { message: "Rate limited", retry_after: 1, global: false },
          HttpClientResponse.fromWeb(
            HttpClientRequest.patch("https://discord.invalid"),
            new Response(null, { status: 429 }),
          ),
        ),
      ),
    );
    expect(Exit.isFailure(yield* Effect.exit(run("300", back)))).toBe(true);
    publishWith(Effect.void);
    yield* run("300", back);
    yield* run("300", choose(events.at(-1), "Room 1"));
    expect(captures).toEqual([{ ...request, conversationName: "Room 1" }]);
  }),
);

it.effect("offers an unmapped scheduled room and accepts its explicit name privately", () =>
  Effect.gen(function* () {
    const { events, state, run, captures } = yield* fixture;
    state.rooms = [];
    state.scheduled = true;
    yield* run("300");
    expect(page(events.at(-1)).options.map((o) => o.label)).toEqual(["Room A"]);
    const pick = menu(events.at(-1));
    yield* run("300", pick);
    state.explicit = Option.some("Room A");
    yield* run("300");
    expect(events.slice(-3)).toEqual([
      privateReply,
      workspaceId,
      { ...request, conversationName: "Room A" },
    ]);
    expect(captures).toHaveLength(2);
  }),
);

it.effect("keeps a remote filler selection private and enqueues its inclusive hours once", () =>
  Effect.gen(function* () {
    const { events } = yield* LookupTranscript;
    const handler = yield* makeFillersHandler({
      authorize: (server) => Effect.succeed(server === workspaceId),
      conversations: (server, params) => {
        expect(params.startHour).toBe(4);
        expect(params.finishHour).toBe(8);
        return Effect.succeed(scheduleRooms(server, [], ["Room A", "Room B"]));
      },
      deliver: (input) => Effect.sync(() => events.push(input)),
    });
    const submit = (start: number, explicit?: string) =>
      handler.submit({
        optionValue: (key) => ({ start_hour: start, end_hour: 8 })[key],
        optionValueOptional: (key) =>
          ({ server: Option.some(workspaceId), room: Option.fromNullishOr(explicit) })[key],
      });
    yield* Effect.gen(function* () {
      yield* submit(9);
      expect(events).toEqual([privateReply, deniedReply]);
      yield* submit(4);
      expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("4–8") });
      expect(page(events.at(-1)).options.map((o) => o.label)).toEqual(["Room A", "Room B"]);
      const pick = menu(events.at(-1));
      const select = handler.select.pipe(
        Effect.provideService(Ix.MessageComponentData, {
          custom_id: pick.custom_id,
          component_type: ComponentType.StringSelect,
          values: [pick.value],
        }),
      );
      yield* select;
      yield* select;
      const input = { workspaceId, conversationName: "Room A", startHour: 4, finishHour: 8 };
      expect(events.slice(4)).toEqual([privateReply, input, privateReply, deniedReply]);
      yield* submit(4, "Room A");
      expect(events.slice(-2)).toEqual([privateReply, input]);
    }).pipe(
      Effect.provideService(Ix.Interaction, interaction("300", "400", "fillers")),
      Effect.provide(recordReplies(events)),
    );
  }).pipe(Effect.provide(transcriptLayer)),
);

it.effect(
  "keeps discovery owner-bound and distinguishes unavailable, unconfigured and empty schedules privately",
  () =>
    Effect.gen(function* () {
      const ref = {
        invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
        contractIdentity: SchedulesLoadRooms.identity,
        wireVersion: SchedulesLoadRooms.wireVersion,
      };
      const transcript = yield* LookupTranscript;
      const { events } = transcript;
      const unused = {
        enqueue: () => Effect.die("Unexpected enqueue"),
        get: () => Stream.never,
        list: () => Stream.never,
      };
      const reads = yield* lookupReads.pipe(
        Effect.provide(
          Layer.merge(
            Layer.mock(SheetWorkflowHttpClient, {
              sheetsVerifyMetadata: unused,
              checkinMessagesLoad: unused,
              checkinMessagesSave: unused,
              authorizationLoadWorkspaceCapabilities: unused,
              enqueueSchedulesLoadRooms: (input) =>
                Effect.sync(() => {
                  events.push(input);
                  return ref;
                }),
            }),
            Layer.mock(SheetZeroClient, {
              observeSchedulesLoadRooms: (owner, reference) => {
                expect(reference).toEqual(ref);
                expect(owner).toBe("400");
                const now = new Date(0);
                if (transcript.discovery === "missing")
                  return Stream.succeed(
                    Option.some({
                      reference: ref,
                      submittedAt: now,
                      updatedAt: now,
                      result: {
                        _tag: "Failure" as const,
                        completedAt: now,
                        failure: {
                          _tag: "Declared" as const,
                          error: {
                            _tag: "ConfigurationMissing" as const,
                            configuration: "workspace.sheetConfiguration",
                          },
                        },
                      },
                    }),
                  );
                const value = Schema.decodeUnknownSync(SchedulesLoadRooms.success)(
                  {
                    rooms: { workspaceId, rooms: ["Room A"] },
                    wrongServer: { workspaceId: "100000000000000002", rooms: ["Private room"] },
                    empty: { workspaceId, rooms: [] },
                  }[transcript.discovery],
                );
                return Stream.succeed(
                  Option.some({
                    reference: ref,
                    result: { _tag: "Success" as const, value, completedAt: now },
                    submittedAt: now,
                    updatedAt: now,
                  }),
                );
              },
              getWorkspaceConversations: () => Effect.succeed([]),
            }),
          ),
        ),
      );
      const deps = {
        authorize: () => Effect.succeed(true),
        conversations: reads.conversations,
        deliver: () => Effect.die("Unexpected delivery"),
      };
      const screenshot = yield* makeScreenshotHandler(deps);
      const fillers = yield* makeFillersHandler(deps);
      const optionValueOptional = (name: "server" | "room") =>
        ({ server: Option.some(workspaceId), room: Option.none<string>() })[name];
      yield* Effect.gen(function* () {
        yield* screenshot.submit({ optionValue: () => 2, optionValueOptional });
        expect(events.slice(0, 2)).toEqual([privateReply, { workspaceId, query: { day: 2 } }]);
        expect(page(events.at(-1)).options.map((o) => o.label)).toEqual(["Room A"]);
        yield* fillers.submit({
          optionValue: (key) => ({ start_hour: 4, end_hour: 8 })[key],
          optionValueOptional,
        });
        expect(events.slice(3, 5)).toEqual([
          privateReply,
          { workspaceId, query: { startHour: 4, finishHour: 8 } },
        ]);
        const pick = menu(events.at(-1));
        transcript.discovery = "wrongServer";
        yield* fillers.select.pipe(
          Effect.provideService(Ix.MessageComponentData, {
            custom_id: pick.custom_id,
            component_type: ComponentType.StringSelect,
            values: [pick.value],
          }),
        );
        expect(events.slice(6)).toEqual([
          privateReply,
          { workspaceId, query: { startHour: 4, finishHour: 8 } },
          deniedReply,
        ]);

        for (const submit of [
          screenshot.submit({ optionValue: () => 2, optionValueOptional }),
          fillers.submit({
            optionValue: (key) => ({ start_hour: 4, end_hour: 8 })[key],
            optionValueOptional,
          }),
        ]) {
          transcript.discovery = "missing";
          yield* submit;
          expect(events.at(-3)).toEqual(privateReply);
          expect(events.at(-1)).toEqual({
            content:
              "No active schedule is configured for this server. Ask a manager to configure the sheet.",
          });
          transcript.discovery = "empty";
          yield* submit;
          expect(events.at(-3)).toEqual(privateReply);
          expect(events.at(-1)).toMatchObject({
            content: expect.stringContaining("No scheduled rooms are available"),
          });
        }
      }).pipe(
        Effect.provideService(Ix.Interaction, interaction("300", "400")),
        Effect.provide(recordReplies(events)),
      );
    }).pipe(Effect.provide(transcriptLayer)),
);

const AutocompleteReplies = Context.Service<unknown[]>("test/lookupAutocompleteReplies");
const autocompleteRepliesLayer = Layer.sync(AutocompleteReplies, () => []);
const LookupState = Context.Service<{
  state: { allowed: boolean; name: string; running: boolean; names: readonly string[] };
  loaded: string[];
  events: unknown[];
  delivered: unknown[];
}>("test/lookupState");
const lookupStateLayer = Layer.sync(LookupState, () => ({
  state: { allowed: true, name: "North", running: false, names: ["Room A"] },
  loaded: [],
  events: [],
  delivered: [],
}));

const lookupAutocomplete = (
  reads: ReturnType<typeof scopedLookups>,
  command: "screenshot" | "fillers",
  ix: ReturnType<typeof interaction>,
  roomFocus?: { server?: string; query?: string },
) =>
  Effect.gen(function* () {
    const input: APIApplicationCommandAutocompleteInteraction = {
      ...ix,
      type: InteractionType.ApplicationCommandAutocomplete,
      data: {
        id: ix.data.id,
        name: command,
        type: ApplicationCommandType.ChatInput,
        options:
          roomFocus === undefined
            ? [{ type: Kind.String, name: "server", value: "", focused: true }]
            : [
                ...(roomFocus.server === undefined
                  ? []
                  : [{ type: Kind.String, name: "server", value: roomFocus.server } as const]),
                ...(command === "screenshot"
                  ? [{ type: Kind.Number, name: "day", value: "2" } as const]
                  : [
                      { type: Kind.Integer, name: "start_hour", value: "4" } as const,
                      { type: Kind.Integer, name: "end_hour", value: "8" } as const,
                    ]),
                {
                  type: Kind.String,
                  name: "room",
                  value: roomFocus.query ?? "room",
                  focused: true,
                },
              ],
      },
    };
    const definitions = Ix.builder
      .add(reads.serverAutocomplete(command))
      .add(makeRoomAutocomplete(command, reads));
    const replies = yield* Effect.provide(AutocompleteReplies, autocompleteRepliesLayer);
    const dispatch = handlers(definitions.definitions, (_, reply) =>
      Effect.sync(() => {
        replies.push(reply);
      }),
    );
    yield* dispatch[InteractionType.ApplicationCommandAutocomplete](input).pipe(
      Effect.provideService(Ix.Interaction, input),
    );
    expect(replies).toHaveLength(1);
    return Schema.decodeUnknownSync(
      Schema.Struct({
        data: Schema.Struct({
          choices: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
        }),
      }),
    )(replies[0]).data.choices;
  });

const lookupDirectory = Effect.gen(function* () {
  const remote = { id: "100000000000000002", name: "North" };
  const local = { id: workspaceId, name: "North" };
  const hidden = { id: "100000000000000003", name: "Secret" };
  const { state, loaded } = yield* LookupState;
  const reads = scopedLookups(
    {
      retries: yield* makeSearchRetries,
      servers: Effect.sync(() => [local, { ...remote, name: state.name }, hidden]),
      workflow: {
        authorizationLoadWorkspaceCapabilities: {
          enqueue: () => Effect.die("Unexpected manager check"),
          get: () => Stream.never,
          list: () => Stream.never,
        },
      },
      observe: () => Stream.never,
      serverName: () => Effect.die("Unexpected name lookup"),
      channelNames: () => Effect.die("Unexpected channels"),
      conversations: () => Effect.die("Unexpected running rooms"),
    },
    {
      authorize: (id) => Effect.sync(() => state.allowed && id !== hidden.id),
      conversations: (id) =>
        Effect.sync(() => {
          loaded.push(id);
          return scheduleRooms(
            id,
            state.running ? [{ ...room, workspaceId: id, conversationId: "300" }] : [],
            state.names,
          );
        }),
    },
  );
  return { reads, state, loaded, remote, local, hidden };
});

const lookupSession = (command: "screenshot" | "fillers") =>
  Effect.gen(function* () {
    const directory = yield* lookupDirectory;
    const { reads } = directory;
    const { events, delivered } = yield* LookupState;
    const deps = {
      ...reads,
      deliver: (input: unknown) =>
        Effect.sync(() => {
          delivered.push(input);
        }),
    };
    const handler = yield* {
      screenshot: () => makeScreenshotHandler(deps),
      fillers: () => makeFillersHandler(deps),
    }[command]();
    const ix = interaction("300", "400", command);
    const submitLookup = (server?: string, chosen?: string) =>
      handler
        .submit({
          optionValue: (key: "start_hour" | "end_hour" | "day") =>
            ({ start_hour: 4, end_hour: 8, day: 2 })[key],
          optionValueOptional: (key) => Option.fromNullishOr({ server, room: chosen }[key]),
        })
        .pipe(Effect.provideService(Ix.Interaction, ix), Effect.provide(recordReplies(events)));
    const selectLookup = (pick: { custom_id: string; value: string }) =>
      handler.select.pipe(
        Effect.provideService(Ix.MessageComponentData, {
          custom_id: pick.custom_id,
          component_type: ComponentType.StringSelect,
          values: [pick.value],
        }),
        Effect.provideService(Ix.Interaction, { ...ix, id: String(events.length + 1) }),
        Effect.provide(recordReplies(events)),
      );
    return { ...directory, events, delivered, ix, submitLookup, selectLookup };
  });

for (const command of ["screenshot", "fillers"] as const) {
  it.effect(command + " uses the invoking guild for room suggestions and local inference", () =>
    Effect.gen(function* () {
      const { reads, remote, local, state, loaded, events, delivered, ix, submitLookup } =
        yield* lookupSession(command);
      state.running = true;
      delete ix.guild_id;
      ix.guild = { id: local.id, features: [], locale: ix.locale };
      const rooms = (server?: string) =>
        lookupAutocomplete(reads, command, ix, server === undefined ? {} : { server });
      expect(yield* rooms()).toMatchObject([{ name: "Room A" }]);
      yield* submitLookup();
      expect(delivered).toMatchObject([{ workspaceId: local.id, conversationName: "Room A" }]);
      expect(events).toEqual([privateReply]);
      // The remote room deliberately reuses the local channel ID. It must still prompt.
      const selected = choiceValue(remote);
      const remoteRooms = yield* rooms(selected);
      yield* submitLookup(selected);
      expect(page(events.at(-1)).options[0]?.label).toBe("Room A");
      expect(delivered).toHaveLength(1);
      // The top-level ID wins when both representations are present.
      ix.guild_id = remote.id;
      expect(yield* rooms()).toEqual(remoteRooms);
      yield* submitLookup();
      expect(delivered).toMatchObject([
        { workspaceId: local.id },
        { workspaceId: remote.id, conversationName: "Room A" },
      ]);
      delete ix.guild_id;
      delete ix.guild;
      expect(yield* rooms()).toEqual([]);
      yield* submitLookup();
      expect(events.slice(-2)).toEqual([privateReply, deniedReply]);
      expect(loaded).toEqual([local.id, local.id, remote.id, remote.id, remote.id, remote.id]);
      expect(delivered).toHaveLength(2);
    }).pipe(Effect.provide(lookupStateLayer)),
  );

  it.effect(command + " scopes DM and remote choices and refuses stale or revoked selections", () =>
    Effect.gen(function* () {
      const { reads, remote, local, hidden, state, loaded, events, delivered, ix, submitLookup } =
        yield* lookupSession(command);
      ix.user = Option.getOrThrow(Option.fromNullishOr(ix.member?.user));
      delete ix.guild_id;
      delete ix.member;
      const servers = yield* lookupAutocomplete(reads, command, ix);
      expect(servers.map((s) => s.value)).toEqual([choiceValue(local), choiceValue(remote)]);
      expect(servers[0]?.name).not.toEqual(servers[1]?.name);
      expect(JSON.stringify(servers)).not.toContain("Secret");
      const selected = servers[1]!.value;
      const rooms = yield* lookupAutocomplete(reads, command, ix, { server: selected });
      expect(rooms).toMatchObject([{ name: "Room A" }]);
      const chosen = rooms[0]!.value;
      const submit = (server?: string) => submitLookup(server, chosen);
      yield* submit();
      expect(events).toEqual([privateReply, deniedReply]);
      yield* submit(selected);
      ix.guild_id = workspaceId;
      yield* submit(selected);
      expect(delivered).toEqual(
        Array(2).fill({
          workspaceId: remote.id,
          conversationName: "Room A",
          ...(command === "screenshot" ? { day: 2 } : { startHour: 4, finishHour: 8 }),
        }),
      );
      yield* submit(choiceValue(local));
      expect(events.at(-1)).toEqual(deniedReply);
      expect(loaded).toEqual([remote.id, remote.id, remote.id, local.id]);
      state.name = "Renamed";
      expect(yield* lookupAutocomplete(reads, command, ix, { server: selected })).toEqual([]);
      yield* submit(selected);
      yield* submit(choiceValue(hidden));
      state.name = remote.name;
      state.allowed = false;
      expect(yield* lookupAutocomplete(reads, command, ix)).toEqual([]);
      expect(yield* lookupAutocomplete(reads, command, ix, { server: selected })).toEqual([]);
      yield* submit(selected);
      yield* submit(remote.id);
      expect(events.slice(-8)).toEqual([
        privateReply,
        deniedReply,
        privateReply,
        deniedReply,
        privateReply,
        deniedReply,
        privateReply,
        deniedReply,
      ]);
      expect(loaded).toHaveLength(4);
      expect(delivered).toHaveLength(2);
    }).pipe(Effect.provide(lookupStateLayer)),
  );
}

const sharedStart = "Room " + "🌙".repeat(70);
const sharedEnd = "🌿".repeat(65);
const eastRoom = sharedStart + " East " + sharedEnd;
const westRoom = sharedStart + " West " + sharedEnd;
const expectedLookup = (
  command: "screenshot" | "fillers",
  id: string,
  conversationName: string,
) => ({
  workspaceId: id,
  conversationName,
  ...(command === "screenshot" ? { day: 2 } : { startHour: 4, finishHour: 8 }),
});
const expectValidLabels = (labels: readonly string[]) => {
  expect(new Set(labels).size).toBe(labels.length);
  for (const label of labels) {
    expect(label.length).toBeGreaterThan(0);
    expect(label.length).toBeLessThanOrEqual(100);
    expect(label).not.toMatch(/\p{Cs}/u);
  }
};
for (const command of ["screenshot", "fillers"] as const) {
  for (const [direction, target] of [
    ["East", eastRoom],
    ["West", westRoom],
  ] as const) {
    it.effect(
      command + " completes only the chosen unmapped " + direction + " room across pages",
      () =>
        Effect.gen(function* () {
          const { reads, state, events, delivered, remote, ix, submitLookup, selectLookup } =
            yield* lookupSession(command);
          const server = choiceValue(remote);
          state.names = [eastRoom, ...Array.from({ length: 24 }, (_, i) => "Room " + i), westRoom];
          const suggestions = yield* lookupAutocomplete(reads, command, ix, {
            server,
            query: direction,
          });
          expect(suggestions).toHaveLength(1);
          expect(suggestions[0]?.name).toContain(direction);
          expect(suggestions[0]!.value.length).toBeLessThanOrEqual(100);
          yield* submitLookup(server);
          expect(events[0]).toEqual(privateReply);
          const first = events.at(-1);
          const firstLabels = page(first).options.map((o) => o.label);
          expect(firstLabels).toContain("Room 0");
          expect(firstLabels[0]).toContain("East");
          const next = choose(first, "Next page");
          yield* selectLookup(next);
          const second = events.at(-1);
          const secondLabels = page(second).options.map((o) => o.label);
          expect(secondLabels.some((label) => label.includes("West"))).toBe(true);
          expectValidLabels([...firstLabels, ...secondLabels]);
          expect(delivered).toEqual([]);
          let current = second;
          if (direction === "East") {
            yield* selectLookup(choose(second, "Previous page"));
            current = events.at(-1);
          }
          const picked = choose(current, suggestions[0]!.name);
          state.names = [...state.names].reverse();
          yield* selectLookup(picked);
          yield* selectLookup(picked);
          expect(delivered).toEqual([expectedLookup(command, remote.id, target)]);
          expect(events.at(-1)).toEqual(deniedReply);
        }).pipe(Effect.provide(lookupStateLayer)),
    );
  }
  it.effect(
    command + " distinguishes long suffixes and equal abbreviations in autocomplete and selection",
    () =>
      Effect.gen(function* () {
        const { reads, state, remote, ix, events, delivered, submitLookup, selectLookup } =
          yield* lookupSession(command);
        const server = choiceValue(remote);
        const prefix = "Room " + "x".repeat(105);
        const literal = prefix.slice(0, 50) + "…" + (prefix + " Alpha").slice(-49);
        const names = [prefix + " Alpha", prefix + " Beta", eastRoom, westRoom, literal, "Room A"];
        state.names = names;
        const choices = yield* lookupAutocomplete(reads, command, ix, { server });
        expect(choices).toHaveLength(names.length);
        expectValidLabels(choices.map((c) => c.name));
        expect(choices.map((c) => c.value)).toEqual(
          expect.arrayContaining(
            names.map((name) => "room:" + choiceValue({ id: remote.id, name })),
          ),
        );
        expect(choices[0]?.name).toContain("Alpha");
        expect(choices[1]?.name).toContain("Beta");
        expect(choices[4]?.name).toBe(literal);
        expect(choices.at(-1)?.name).toBe("Room A");
        yield* submitLookup(server);
        const menu = events.at(-1);
        expect(page(menu).options.map((o) => o.label)).toEqual(choices.map((c) => c.name));
        const stale = choose(menu, choices[2]!.name);
        for (const option of choices) yield* submitLookup(server, option.value);
        expect(delivered).toEqual(names.map((name) => expectedLookup(command, remote.id, name)));
        state.names = [westRoom];
        yield* submitLookup(server, choices[2]!.value);
        expect(events.at(-1)).toEqual(deniedReply);
        yield* selectLookup(stale);
        expect(events.at(-1)).toMatchObject({
          content: expect.stringContaining("no longer valid"),
        });
        expect(delivered).toHaveLength(names.length);
        state.allowed = false;
        yield* submitLookup(server, choices[3]!.value);
        expect(events.at(-1)).toEqual(deniedReply);
        expect(delivered).toHaveLength(names.length);
      }).pipe(Effect.provide(lookupStateLayer)),
  );
}

it.effect("keeps literal page-control names distinct from navigation", () =>
  Effect.gen(function* () {
    const { events, state, delivered, local, submitLookup, selectLookup } =
      yield* lookupSession("screenshot");
    state.names = [
      "Next page",
      "Next page (1)",
      ...Array.from({ length: 24 }, (_, i) => "Room " + i),
      "Previous page",
    ];
    yield* submitLookup(local.id);
    const first = events.at(-1);
    const options = page(first).options;
    expectValidLabels(options.map((option) => option.label));
    const next = options.find((o) => o.description === "Go to room page 2");
    expect(next).toBeDefined();
    yield* selectLookup(choose(first, next!.label));
    const second = events.at(-1);
    expectValidLabels(page(second).options.map((o) => o.label));
    expect(delivered).toEqual([]);
    yield* selectLookup(choose(second, "Previous page"));
    expect(delivered).toEqual([expectedLookup("screenshot", local.id, "Previous page")]);
  }).pipe(Effect.provide(lookupStateLayer)),
);

const nestedRoom = (middle: string) => "x".repeat(110) + middle + "z".repeat(60);
const nestedRooms = [
  nestedRoom("A"),
  nestedRoom("B" + "y".repeat(100) + "East"),
  nestedRoom("B" + "y".repeat(100) + "West"),
];
for (const limit of [56, 100] as const) {
  it("shows both levels of a nested room collision at " + limit + " units", () => {
    const names = ["A", "B"].flatMap((branch) =>
      ["East", "West"].map((direction) => nestedRoom(branch + "🌙".repeat(65) + direction)),
    );
    const literal = roomLabels([names[0]!], limit)(names[0]!);
    const all = [...names, literal];
    const label = roomLabels(all, limit);
    const reversed = roomLabels([...all].reverse(), limit);
    expect(label(literal)).toBe(literal);
    expectValidLabels(all.map(label));
    for (const [index, name] of names.entries()) {
      const detail = label(name);
      expect(detail).toBe(reversed(name));
      expect(detail.length).toBeLessThanOrEqual(limit);
      expect(detail).toContain(index < 2 ? "A" : "B");
      expect(detail).toContain(index % 2 === 0 ? "East" : "West");
    }
  });
}
for (const command of ["screenshot", "fillers"] as const) {
  for (const [index, query] of ["A", "East", "West"].entries()) {
    it.effect(
      command + " shows and selects the nested " + query + " room before and after reordering",
      () =>
        Effect.gen(function* () {
          const { reads, state, events, delivered, remote, ix, submitLookup, selectLookup } =
            yield* lookupSession(command);
          const server = choiceValue(remote);
          state.names = nestedRooms;
          yield* submitLookup(server);
          const first = events.at(-1);
          const labels = page(first).options.map((option) => option.label);
          expectValidLabels(labels);
          expect(labels[0]).toContain("A");
          expect(labels[1]).toContain("East");
          expect(labels[2]).toContain("West");
          const picked = choose(first, labels[index]!);
          state.names = [...nestedRooms].reverse();
          const suggestions = yield* lookupAutocomplete(reads, command, ix, {
            server,
            query: query === "A" ? "xAz" : query,
          });
          expect(suggestions).toHaveLength(1);
          expect(suggestions[0]?.name).toBe(labels[index]);
          const expected = expectedLookup(command, remote.id, nestedRooms[index]!);
          yield* selectLookup(picked);
          expect(delivered).toEqual([expected]);
          yield* submitLookup(server, suggestions[0]!.value);
          expect(delivered).toEqual([expected, expected]);
        }).pipe(Effect.provide(lookupStateLayer)),
    );
  }
}

it("retains a distinguishing middle branch between two other splits", () => {
  const names = ["A", "B"].flatMap((first) =>
    ["Red", "Blue"].flatMap((middle) =>
      ["East", "West"].map((last) =>
        nestedRoom(first + "x".repeat(110) + middle + "y".repeat(100) + last),
      ),
    ),
  );
  for (const limit of [56, 100] as const) {
    const label = roomLabels(names, limit);
    expectValidLabels(names.map(label));
    for (const name of names) {
      const text = label(name);
      expect(text.length).toBeLessThanOrEqual(limit);
      for (const detail of ["A", "B", "Red", "Blue", "East", "West"]) {
        if (name.includes(detail)) expect(text).toContain(detail);
      }
    }
  }
});

it("bounds deep collision groups and keeps the final Unicode difference", () => {
  const chain = Array.from({ length: 128 }, (_, index) => nestedRoom("🌙".repeat(index) + "a"));
  const stem = "🌙".repeat(128);
  const names = [...chain, nestedRoom(stem + "🌍East"), nestedRoom(stem + "🌎West")];
  for (const limit of [56, 100] as const) {
    const labels = roomLabels(names, limit);
    const visible = names.map(labels);
    expectValidLabels(visible);
    expect(visible.every((label) => label.length <= limit)).toBe(true);
    expect(visible.at(-2)).toContain("🌍East");
    expect(visible.at(-1)).toContain("🌎West");
  }
});

const clusteredRoom = (direction: string, left = "AAAA", right = "AAAA") =>
  nestedRoom(left + "x".repeat(100) + direction + "y".repeat(100) + right);
const codeVariants = ["BAAA", "ABAA", "AABA", "AAAB"];
const clusteredRooms = [
  clusteredRoom("East"),
  clusteredRoom("West"),
  ...codeVariants.map((code) => clusteredRoom("East", code)),
  ...codeVariants.flatMap((code) =>
    ["East", "West"].map((direction) => clusteredRoom(direction, "AAAA", code)),
  ),
];

for (const limit of [56, 100] as const) {
  it("merges adjacent code differences without hiding direction at " + limit + " units", () => {
    const label = roomLabels(clusteredRooms, limit);
    const reordered = roomLabels([...clusteredRooms].reverse(), limit);
    expect(clusteredRooms).toHaveLength(14);
    expectValidLabels(clusteredRooms.map(label));
    for (const name of clusteredRooms) {
      expect(label(name)).toBe(reordered(name));
      expect(label(name).length).toBeLessThanOrEqual(limit);
    }
    for (const direction of ["East", "West"]) {
      expect(label(clusteredRoom(direction))).toContain(direction);
    }
  });
}
for (const command of ["screenshot", "fillers"] as const) {
  for (const direction of ["East", "West"]) {
    it.effect(
      command +
        " retains " +
        direction +
        " in filtered 14-room choices and delivers the exact name",
      () =>
        Effect.gen(function* () {
          const { reads, state, events, delivered, remote, ix, submitLookup, selectLookup } =
            yield* lookupSession(command);
          const server = choiceValue(remote);
          state.names = clusteredRooms;
          yield* submitLookup(server);
          const menu = events.at(-1);
          const name = clusteredRoom(direction);
          const pickedLabel = page(menu).options[clusteredRooms.indexOf(name)]!.label;
          expect(pickedLabel).toContain(direction);
          state.names = [...clusteredRooms].reverse();
          const choices = yield* lookupAutocomplete(reads, command, ix, {
            server,
            query: direction,
          });
          const choice = choices.find((c) => c.name === pickedLabel);
          expect(choice?.name).toContain(direction);
          expect(choice?.value).toEqual("room:" + choiceValue({ id: remote.id, name }));
          yield* selectLookup(choose(menu, pickedLabel));
          yield* submitLookup(server, choice!.value);
          const expected = expectedLookup(command, remote.id, name);
          expect(delivered).toEqual([expected, expected]);
        }).pipe(Effect.provide(lookupStateLayer)),
    );
  }
}

it("keeps whole emoji when clustered directions split at the low surrogate", () => {
  const names = clusteredRooms.map((name) =>
    name.replace("East", "🌍East").replace("West", "🌎West"),
  );
  for (const limit of [56, 100] as const) {
    const visible = names.map(roomLabels(names, limit));
    expectValidLabels(visible);
    expect(visible.every((label) => label.length <= limit)).toBe(true);
    expect(visible[0]).toContain("🌍East");
    expect(visible[1]).toContain("🌎West");
  }
});
