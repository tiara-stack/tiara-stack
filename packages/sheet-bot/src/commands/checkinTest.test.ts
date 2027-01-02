import { TestClock } from "effect/testing";
import { CommandHelper as DiscordCommand } from "dfx/Interactions/commandHelper";
import { ResponseReference } from "sheet-bot-api";
import { CheckinsTestAuto } from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { enqueueCheckinTestAuto, testSubCommand } from "./checkin";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import {
  CommandHelper,
  InteractionResponse,
  provideInteractionToken,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandOptionType as Type,
  ComponentType,
  MessageFlags,
} from "discord-api-types/v10";
import { ConfigProvider, Context, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { interaction, selectionDenied, Unauthorized } from "./commandFixture";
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
    state: {
      capabilities: string[];
      workspaceId: string;
      reads: number;
      slow: boolean;
      uncertain: boolean;
      reject: boolean;
      monitor: string;
    };
  }
>()("test/CheckinTestTranscript") {}
const transcriptLayer = Layer.sync(TestTranscript, () => ({
  events: [],
  sends: [],
  state: {
    capabilities: ["manage"],
    workspaceId: server.id,
    reads: 0,
    slow: false,
    uncertain: false,
    reject: false,
    monitor: "400",
  },
}));
const reference = Schema.decodeSync(ResponseReference)("test-reference");
const fixture = Effect.gen(function* () {
  const { events, sends, state } = yield* TestTranscript;
  const handler = yield* makeTestHandler({
    capabilities: () => {
      if (state.uncertain) return Effect.fail(new Error("private"));
      return state.slow ? Effect.sleep("3 seconds").pipe(Effect.as(state)) : Effect.succeed(state);
    },
    monitor: () =>
      Effect.sync(() => {
        state.reads++;
        return state.monitor;
      }),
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
    send: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueCheckinTestAuto(
          response,
          {
            enqueueCheckinsTestAuto: (payload) =>
              state.reject
                ? Effect.fail(new Unauthorized({ message: "private" }))
                : Effect.sync(() => {
                    sends.push(payload);
                    return {
                      invocationId: workflowInvocationIdFromString(
                        "123e4567-e89b-42d3-a456-426614174000",
                      ),
                      contractIdentity: CheckinsTestAuto.identity,
                      wireVersion: CheckinsTestAuto.wireVersion,
                    };
                  }),
          },
          {
            issueResponseReference: (details) => {
              expect(details.publicFollowUp).toBe(true);
              return Effect.succeed(reference);
            },
          },
          input,
        ),
      ),
  });
  const sub = yield* testSubCommand(handler.submit);
  const command = yield* CommandHelper.makeCommand(
    (b) =>
      b
        .setName("checkin")
        .setDescription("Checkin commands")
        .addSubcommand(() => sub.data),
    (c) => c.subCommands({ test: sub.handler }),
  );
  expect(command.data.options).toMatchObject([
    { name: "test", options: [{ name: "hour", type: Type.Integer }] },
  ]);
  const run = (action?: string, guild = server.id, hour?: number) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      const response = Layer.mock(InteractionResponse, {
        deferReply: (flags) =>
          Effect.sync(() => {
            events.push(flags);
            return true;
          }),
        awaitInitialResponse: Deferred.await(done).pipe(
          Effect.as({ files: [], payload: { type: 5 as const } }),
        ),
        respondWithError: (error) => Deferred.die(done, error),
        editReply: ({ payload }) =>
          Effect.sync(() => {
            events.push(payload);
          }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
      });

      const ix = interaction("500", "600", "checkin");
      ix.data.options = [
        {
          type: Type.Subcommand,
          name: "test",
          options: hour === undefined ? [] : [{ type: Type.Integer, name: "hour", value: hour }],
        },
      ];
      if (!guild) delete ix.guild_id;
      else ix.guild_id = guild;
      yield* Effect.gen(function* () {
        if (action)
          return yield* handler.select.pipe(
            Effect.provideService(Ix.MessageComponentData, {
              component_type: ComponentType.Button,
              custom_id: handler.prefix + action + ":" + ix.id,
            }),
          );
        yield* command.handler(new DiscordCommand(ix));
      }).pipe(
        provideInteractionToken,
        Effect.provideService(Ix.Interaction, ix),
        Effect.provide(response),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
        ),
      );
    });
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
        expect.objectContaining({
          content: expect.stringMatching(/hour 7.*500.*300.*400.*200/s),
          components: [
            expect.objectContaining({
              components: [
                expect.objectContaining({
                  label: "Confirm",
                  custom_id: "checkin-test:confirm:123456789012345678",
                }),
                expect.objectContaining({
                  label: "Cancel",
                  custom_id: "checkin-test:cancel:123456789012345678",
                }),
              ],
            }),
          ],
        }),
      ]);
      expect(sends).toEqual([]);
      yield* run("confirm");
      expect(events[2]).toEqual(privateReply);
      yield* run("confirm");
      expect(sends).toEqual([
        {
          workspaceId: server.id,
          anchorConversationId: "500",
          responseReference: reference,
          reviewedRoutes: reviewedRoutes("400"),
          hour: 7,
        },
      ]);
    }),
);
it.effect(
  "privately rejects a command when the resolved server differs from the invoking guild",
  () =>
    Effect.gen(function* () {
      const { events, sends, run } = yield* fixture;
      yield* run(undefined, "123456789012345681");
      expect(events).toEqual([privateReply, { content: selectionDenied }]);
      expect(sends).toEqual([]);
    }),
);
it.effect("rejects DMs, missing Manage Server and cross-server confirmation privately", () =>
  Effect.gen(function* () {
    const { events, sends, run, state } = yield* fixture;
    yield* run(undefined, "");
    state.capabilities = [];
    yield* run();
    state.capabilities = ["manage"];
    yield* run();
    yield* run("confirm", "other");
    expect(events[1]).toMatchObject({ content: selectionDenied });
    expect(events[3]).toEqual(events[1]);
    expect(events[7]).toMatchObject({ content: expect.stringContaining("unavailable") });
    expect(events.filter((_, i) => i % 2 === 0)).toEqual(Array(4).fill(privateReply));
    expect(sends).toEqual([]);
  }),
);
for (const capabilities of [["monitor"], [], ["manage"], ["manage", "monitor"]]) {
  it.effect(
    "checks Manage Server on submission and confirmation for " +
      (capabilities.join("+") || "neither"),
    () =>
      Effect.gen(function* () {
        const { state, run, sends, events } = yield* fixture;
        state.capabilities = capabilities;
        yield* run();
        if (!capabilities.includes("manage")) {
          expect(events).toEqual([privateReply, { content: selectionDenied }]);
          expect(state.reads).toBe(0);
          expect(sends).toEqual([]);
          return;
        }
        expect(events[0]).toEqual(privateReply);
        yield* run("confirm");
        expect(events[2]).toEqual(privateReply);
        expect(sends).toHaveLength(1);
      }),
  );
}
for (const reason of ["revoked", "wrong workspace", "uncertain"]) {
  it.effect("privately rejects confirmation before rediscovery when access is " + reason, () =>
    Effect.gen(function* () {
      const { state, run, sends, events } = yield* fixture;
      yield* run();
      if (reason === "revoked") state.capabilities = ["monitor"];
      else if (reason === "uncertain") state.uncertain = true;
      else state.workspaceId = "123456789012345681";
      yield* run("confirm");
      expect(events.slice(2)).toEqual([privateReply, { content: selectionDenied }]);
      expect(state.reads).toBe(1);
      expect(sends).toEqual([]);
    }),
  );
}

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
        responseReference: reference,
        reviewedRoutes: reviewedRoutes("401"),
      },
    ]);
  }),
);

it.effect("acknowledges privately while a slow confirmation rechecks access", () =>
  Effect.gen(function* () {
    const { state, events, run, sends } = yield* fixture;
    yield* run();
    state.slow = true;
    const click = yield* Effect.forkChild(run("confirm"));
    yield* TestClock.adjust("2 seconds");
    expect(events.slice(2)).toEqual([privateReply]);
    expect(sends).toEqual([]);
    yield* TestClock.adjust("1 second");
    yield* Fiber.join(click);
    expect(sends).toHaveLength(1);
  }),
);

it.effect("denies a revoked test enqueue privately without posting a preview", () =>
  Effect.gen(function* () {
    const { run, state, events, sends } = yield* fixture;
    yield* run();
    state.reject = true;
    yield* run("confirm");
    expect(events[2]).toEqual(privateReply);
    expect(events.at(-1)).toEqual({ content: selectionDenied });
    expect(sends).toEqual([]);
  }),
);
