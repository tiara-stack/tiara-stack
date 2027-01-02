import { vi } from "vitest";
import { expect, it } from "@effect/vitest";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { WorkspaceId } from "sheet-workflow-contracts";
import { Ix } from "dfx";
import { InteractionResponse, InteractionToken } from "dfx-discord-utils/utils";
import { ComponentType, MessageFlags } from "discord-api-types/v10";
import { Clock, ConfigProvider, Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { interaction, selectionDenied, Unauthorized } from "./commandFixture";
import { roomValue } from "./context";
import { ResponseReference } from "sheet-bot-api";
import {
  WorkflowTransportUnavailable,
  workflowInvocationIdFromString,
} from "sheet-workflow-http-client";
import { buildKickCommand, enqueueKick } from "./kick";
import { makeKickHandler } from "./kickReview";

const server = { id: "123456789012345680", name: "North" };
const room = {
  workspaceId: server.id,
  conversationId: "200",
  name: "Room A",
  running: true,
  roleId: "700" as string | null,
  checkinConversationId: "300",
};
const fixture = Effect.gen(function* () {
  const available: Effect.Effect<void, unknown> = Effect.void;
  const state = {
    allowed: true,
    reject: false,
    ambiguous: false,
    revoked: false,
    rejectDelivery: false,
    retry: undefined as string | undefined,
    requestedHour: undefined as number | undefined,
    deadlines: Array<number | undefined>(),
    configured: true,
    slowReceipt: true,
    discovery: Effect.void,
    receipt: available,
    missing: false,
    afterVerification: available,
    previews: 0,
    members: ["800", "900"],
    room: { ...room },
    hour: 3,
    roster: "first",
  };
  const events: unknown[] = [];
  const sends: unknown[] = [];
  const references: unknown[] = [];
  const responseReference = Schema.decodeUnknownSync(ResponseReference)("confirmation-response");
  const storage = yield* Unstorage.pipe(Effect.provide(Unstorage.memoryLayer));
  const handler = yield* makeKickHandler({
    resolve: () => Effect.succeed(state.allowed ? server : undefined),
    rooms: () => state.discovery.pipe(Effect.as([state.room])),
    recover: (number, matchesTarget) =>
      Effect.succeed(
        number === "123" && !state.missing
          ? {
              invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
              report: {
                workspaceId: Schema.decodeUnknownSync(WorkspaceId)(server.id),
                conversationId: "200",
                reviewed: {
                  room: "Room A",
                  roleId: "700",
                  hour: 3,
                  scheduledMemberIds: ["first"],
                  memberIds: ["800", "900", "901"],
                },
                removedMemberIds: ["800"],
                failedMemberIds: ["900"],
                uncertainMemberIds: ["901"],
              },
            }
          : undefined,
      ).pipe(
        Effect.flatMap((original) => state.receipt.pipe(Effect.as(original))),
        Effect.flatMap((original) =>
          original && matchesTarget(original.report)
            ? state.afterVerification.pipe(Effect.as(original))
            : Effect.succeed(undefined),
        ),
      ),
    review: (_, hour, recovery) => {
      state.previews++;
      if (state.revoked)
        return Effect.fail({
          _tag: "Declared",
          error: { _tag: "AuthorizationRevoked", policy: "private" },
        });
      if (recovery) state.deadlines.push(recovery.receiptDeadline);
      return state.configured
        ? Effect.succeed({
            room: state.room.name,
            roleId: state.room.roleId,
            hour: hour ?? state.hour,
            scheduledMemberIds: [state.roster],
            memberIds: recovery
              ? state.members.filter(
                  (id) => recovery.memberIds.includes(id) && (!state.slowReceipt || id !== "901"),
                )
              : state.members,
          })
        : Effect.fail(new Error("unconfigured"));
    },
    send: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueKick(
          response,
          {
            enqueueMembersKick: (request) =>
              state.reject
                ? Effect.fail(new Unauthorized({ message: "private" }))
                : Effect.gen(function* () {
                    sends.push(request);
                    if (state.ambiguous)
                      return yield* Effect.fail(
                        new WorkflowTransportUnavailable({
                          operation: "Enqueue",
                          retryable: true,
                          message: "ack lost",
                        }),
                      );
                    return {
                      invocationId: workflowInvocationIdFromString(
                        "123e4567-e89b-42d3-a456-426614174000",
                      ),
                      contractIdentity: "members.kick" as const,
                      wireVersion: "1" as const,
                    };
                  }),
          },
          {
            issueResponseReference: (request) =>
              Effect.sync(() => {
                references.push(request);
                return responseReference;
              }),
          },
          input,
        ),
      ),
  });
  const response = Layer.mock(InteractionResponse, {
    deferReply: (flags) =>
      Effect.sync(() => {
        events.push(flags);
        return true;
      }),
    editReplyWithFiles: (files, { payload }) =>
      Effect.gen(function* () {
        events.push(payload);
        events.push(yield* Effect.promise(() => files[0]!.text()));
      }),
    editReply: ({ payload }) =>
      state.rejectDelivery
        ? Effect.fail(new Error("Discord rejected review"))
        : Effect.sync(() => {
            events.push(payload);
          }),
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
                retry: state.retry,
                server: "north",
                room: local ? undefined : roomValue(server, state.room),
                hour: local ? 7 : state.requestedHour,
              }[key],
            ),
        })
    ).pipe(
      Effect.provideService(Ix.Interaction, {
        ...interaction(local ? "200" : "500", user, "kick"),
        guild_id: local ? server.id : "100",
      }),
      Effect.provide(
        InteractionToken.testLayer({
          applicationId: "application-1",
          token: button ? "button-token" : "command-token",
        }),
      ),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
      ),
      Effect.provide(response),
      Effect.provideService(Unstorage, storage),
    );
  const buttons = () =>
    Schema.decodeUnknownSync(
      Schema.Struct({
        components: Schema.Array(
          Schema.Struct({ components: Schema.Array(Schema.Struct({ custom_id: Schema.String })) }),
        ),
      }),
    )(events[1]).components[0]!.components.map((b) => b.custom_id);
  return { state, events, sends, references, run, buttons, storage };
});
it.effect("registers bare /kick with optional targeting, hour and recovery", () =>
  Effect.gen(function* () {
    const { data } = yield* buildKickCommand(() => Effect.void);
    expect(data.name).toBe("kick");
    expect(data.options.map((o) => o.name).sort()).toEqual(["hour", "retry", "room", "server"]);
    for (const option of data.options) expect(option).not.toMatchObject({ required: true });
  }),
);
const ephemeral = { flags: MessageFlags.Ephemeral };
it.effect("privately reviews North from South, then submits once for the reviewed members", () =>
  Effect.gen(function* () {
    const { run, events, sends, references, buttons } = yield* fixture;
    yield* run();
    expect(events).toEqual([
      ephemeral,
      expect.objectContaining({
        content: expect.stringMatching(/North.*Room A.*hour 3.*<@&700>.*<@800>.*<@900>/),
      }),
    ]);
    expect(sends).toEqual([]);
    expect(references).toEqual([]);
    const [confirm] = buttons();
    yield* run(confirm, "other");
    expect(sends).toEqual([]);
    yield* Effect.all([run(confirm), run(confirm)], { concurrency: "unbounded" });
    expect(references).toMatchObject([
      {
        workspaceId: server.id,
        interactionToken: "button-token",
        permittedOperations: ["respond"],
      },
    ]);
    expect(sends).toEqual([
      {
        requestNumber: "123456789012345678",
        responseReference: "confirmation-response",
        workspaceId: server.id,
        conversationId: "200",
        reviewed: {
          room: "Room A",
          roleId: "700",
          memberIds: ["800", "900"],
          hour: 3,
          scheduledMemberIds: ["first"],
        },
      },
    ]);
    expect(events.slice(2, 4)).toEqual([
      ephemeral,
      { content: expect.stringContaining("unavailable") },
    ]);
    expect(events.slice(4)).toEqual(
      expect.arrayContaining([
        ephemeral,
        { content: expect.stringContaining("unavailable") },
        expect.objectContaining({
          content: expect.stringContaining("Request #123456789012345678 · Server " + server.id),
        }),
      ]),
    );
  }),
);
type Fixture = Effect.Success<typeof fixture>;
const changes: Record<string, (fixture: Fixture) => Effect.Effect<unknown, unknown>> = {
  cancel: ({ run, buttons, events }) =>
    Effect.gen(function* () {
      yield* run(buttons()[1]);
      expect(events.at(-1)).toEqual({ content: "Cancelled. No roles removed." });
    }),
  expiry: () => TestClock.adjust("5 minutes"),
  access: ({ state }) =>
    Effect.sync(() => {
      state.allowed = false;
    }),
  room: ({ state }) =>
    Effect.sync(() => {
      state.room.name = "Room B";
    }),
  hour: ({ state }) =>
    Effect.sync(() => {
      state.hour++;
    }),
  role: ({ state }) =>
    Effect.sync(() => {
      state.room.roleId = "701";
    }),
  members: ({ state }) =>
    Effect.sync(() => {
      state.members = ["801"];
    }),
  roster: ({ state }) =>
    Effect.sync(() => {
      state.roster = "changed";
    }),
  configuration: ({ state }) =>
    Effect.sync(() => {
      state.configured = false;
    }),
};
for (const [reason, change] of Object.entries(changes)) {
  it.effect(`prevents submission after ${reason} changes or invalidates the review`, () =>
    Effect.gen(function* () {
      const review = yield* fixture;
      const { events, sends, run, buttons } = review;
      yield* run();
      const [confirm] = buttons();
      yield* change(review);
      yield* run(confirm);
      expect(events.at(-2)).toEqual(ephemeral);
      expect(events.at(-1)).toMatchObject({
        content: reason === "access" ? selectionDenied : expect.stringContaining("/kick"),
      });
      expect(sends).toEqual([]);
    }),
  );
}
it.effect("requires private confirmation even in the running room", () =>
  Effect.gen(function* () {
    const { events, sends, run, buttons } = yield* fixture;
    yield* run(undefined, "400", true);
    expect(events[0]).toEqual(ephemeral);
    expect(events[1]).toMatchObject({ content: expect.stringContaining("hour 7") });
    expect(sends).toEqual([]);
    yield* run(buttons()[0], "400", true);
    expect(events[2]).toEqual(ephemeral);
    expect(events[3]).toMatchObject({
      content: expect.stringContaining("Request #123456789012345678 · Server " + server.id),
      components: [
        { components: [{ label: "Check status", custom_id: "request:123456789012345678" }] },
      ],
    });
    expect(sends).toMatchObject([{ hour: 7, reviewed: { hour: 7 } }]);
  }),
);
it.effect("explains a missing lockdown role privately without buttons", () =>
  Effect.gen(function* () {
    const { state, events, sends, run } = yield* fixture;
    state.room.roleId = null;
    yield* run(undefined, "400", true);
    expect(events).toEqual([ephemeral, { content: expect.stringContaining("No lockdown role") }]);
    expect(sends).toEqual([]);
  }),
);
it.effect("attaches every member ID privately when mentions would exceed the message limit", () =>
  Effect.gen(function* () {
    const { state, events, sends, run, buttons } = yield* fixture;
    state.members = Array.from({ length: 150 }, (_, i) => String(123456789012345600n + BigInt(i)));
    yield* run();
    expect(events[0]).toEqual(ephemeral);
    expect(events[1]).toMatchObject({ content: expect.stringContaining("150 members") });
    expect(events[2]).toBe(state.members.join("\n"));
    expect(buttons()).toHaveLength(2);
    expect(sends).toEqual([]);
  }),
);

it.effect("privately reconfirms only outstanding safe members on the original request", () =>
  Effect.gen(function* () {
    const { state, run, buttons, events, sends } = yield* fixture;
    state.retry = "123";
    state.members = ["800", "900", "901", "new"];
    const started = yield* Clock.currentTimeMillis;
    yield* run();
    expect(events[0]).toEqual(ephemeral);
    expect(events[1]).toMatchObject({ content: expect.stringMatching(/#123.*<@900>/) });
    expect(JSON.stringify(events[1])).not.toMatch(/<@(800|901|new)>/);
    expect(sends).toEqual([]);
    expect(state.deadlines).toEqual([started + 30_000]);
    state.slowReceipt = false;
    yield* TestClock.adjust("4 seconds");
    yield* run(buttons()[0]);
    expect(state.deadlines).toEqual([started + 30_000, started + 34_000]);
    expect(sends[0]).not.toHaveProperty("recovery.receiptDeadline");
    expect(events[2]).toEqual(ephemeral);
    expect(events[3]).toMatchObject({
      content: expect.stringContaining("Request #123 · Server " + server.id),
      components: [{ components: [{ label: "Check status", custom_id: "request:123" }] }],
    });
    expect(sends).toMatchObject([
      {
        requestNumber: "123",
        conversationId: "200",
        reviewed: { memberIds: ["900"] },
        recovery: {
          memberIds: ["900"],
          invocationId: "123e4567-e89b-42d3-a456-426614174000",
        },
      },
    ]);
  }),
);

for (const reason of ["access", "role", "hour", "roster", "members"] as const) {
  it.effect("rechecks " + reason + " before confirming a partial cleanup", () =>
    Effect.gen(function* () {
      const review = yield* fixture;
      review.state.retry = "123";
      yield* review.run();
      const [confirm] = review.buttons();
      yield* changes[reason]!(review);
      yield* review.run(confirm);
      expect(review.events.slice(-2)).toEqual([
        ephemeral,
        { content: reason === "access" ? selectionDenied : expect.stringContaining("/kick") },
      ]);
      expect(review.sends).toEqual([]);
      expect(review.references).toEqual([]);
    }),
  );
}

it.effect(
  "honors a retry hour matching the original implicit review after the clock advances",
  () =>
    Effect.gen(function* () {
      const { state, run, buttons, events, sends } = yield* fixture;
      state.retry = "123";
      state.hour = 4;
      state.requestedHour = 3;
      yield* run();
      expect(events[1]).toMatchObject({ content: expect.stringContaining("hour 3") });
      expect(sends).toEqual([]);
      yield* run(buttons()[0]);
      expect(sends).toMatchObject([{ hour: 3, reviewed: { hour: 3, memberIds: ["900"] } }]);
    }),
);
it.effect("rejects a retry hour different from the original review before discovery", () =>
  Effect.gen(function* () {
    const { state, run, events, sends } = yield* fixture;
    state.retry = "123";
    state.requestedHour = 4;
    yield* run();
    expect(events).toEqual([ephemeral, { content: expect.stringContaining("/kick") }]);
    expect(state.deadlines).toEqual([]);
    expect(sends).toEqual([]);
  }),
);

it.effect("rejects a different running room before recovering a retry", () =>
  Effect.gen(function* () {
    const { state, run, events, sends } = yield* fixture;
    state.retry = "123";
    state.room.conversationId = "201";
    yield* run();
    expect(events).toEqual([ephemeral, { content: expect.stringContaining("/kick") }]);
    expect(state.deadlines).toEqual([]);
    expect(sends).toEqual([]);
  }),
);

it.effect("does not accept a kick confirmation after failed preview delivery", () =>
  Effect.gen(function* () {
    const { state, run, events, sends, references } = yield* fixture;
    state.rejectDelivery = true;
    expect(yield* Effect.isFailure(run())).toBe(true);
    state.rejectDelivery = false;
    yield* run("kick-review:confirm:123456789012345678");
    expect(events.at(-1)).toMatchObject({ content: expect.stringContaining("unavailable") });
    expect(sends).toEqual([]);
    expect(references).toEqual([]);
  }),
);

for (const stage of ["submission", "preview", "enqueue"]) {
  it.effect("keeps a kick denial private at " + stage, () =>
    Effect.gen(function* () {
      const { run, state, events, sends, references, buttons, storage } = yield* fixture;
      state.allowed = stage !== "submission";
      yield* run();
      if (state.allowed) {
        state.revoked = stage === "preview";
        state.reject = stage === "enqueue";
        yield* run(buttons()[0]);
      }
      expect(events[stage === "submission" ? 0 : 2]).toEqual(ephemeral);
      expect(events.at(-1)).toMatchObject({ content: selectionDenied });
      expect(sends).toEqual([]);
      expect(yield* Effect.promise(() => storage.getKeys("requests:400:"))).toEqual([]);
      if (state.reject) expect(events.at(-1)).toEqual({ content: selectionDenied, components: [] });
      else expect(references).toEqual([]);
    }),
  );
}

it.effect("does not review an inaccessible cleanup receipt", () =>
  Effect.gen(function* () {
    const { run, state, events, sends, references } = yield* fixture;
    state.retry = "456";
    yield* run();
    expect(events).toEqual([ephemeral, { content: selectionDenied }]);
    expect(state.deadlines).toEqual([]);
    expect(references).toEqual([]);
    expect(sends).toEqual([]);
  }),
);

for (const phase of ["submission", "confirmation"]) {
  for (const failure of ["error", "stall", "missing"]) {
    it.effect("denies unverified retry receipts on " + phase + " after " + failure, () =>
      Effect.gen(function* () {
        const { state, run, buttons, events, references, sends } = yield* fixture;
        state.retry = "123";
        if (phase === "confirmation") yield* run();
        const previews = state.previews;
        const button = phase === "confirmation" ? buttons()[0] : undefined;
        if (failure === "missing") state.missing = true;
        if (failure === "error") state.receipt = Effect.fail(new Error("private storage failure"));
        const discovered = yield* Deferred.make<void>();
        if (failure === "stall") {
          state.discovery = Deferred.await(discovered);
          state.receipt = Effect.never;
        }
        const pending = yield* Effect.forkChild(run(button));
        yield* TestClock.adjust("8 seconds");
        yield* Deferred.succeed(discovered, undefined);
        yield* TestClock.adjust("22 seconds");
        yield* Fiber.join(pending);
        expect(events.slice(-2)).toEqual([ephemeral, { content: selectionDenied }]);
        expect(state.previews).toBe(previews);
        expect(references).toEqual([]);
        expect(sends).toEqual([]);
      }),
    );
  }
}
it.effect("retains correction guidance when an owned receipt fails reconciliation", () =>
  Effect.gen(function* () {
    const { state, run, events, references, sends } = yield* fixture;
    state.retry = "123";
    state.afterVerification = Effect.fail(new Error("receipt service unavailable"));
    yield* run();
    expect(events).toEqual([ephemeral, { content: expect.stringContaining("/kick") }]);
    expect(state.previews).toBe(0);
    expect(references).toEqual([]);
    expect(sends).toEqual([]);
  }),
);

it.effect("keeps a bounded private cleanup receipt and direct lookup when indexing fails", () =>
  Effect.gen(function* () {
    const { state, run, buttons, events, sends, storage } = yield* fixture;
    const index = vi
      .spyOn(storage, "addOrderedMember")
      .mockRejectedValueOnce(new Error("index unavailable"));
    state.room.name = "@everyone <@123>\nRequest #999 " + "🎵".repeat(1500);
    yield* run();
    yield* run(buttons()[0]);
    index.mockRestore();
    const receipt = events.at(-1);
    expect(events.at(-2)).toEqual(ephemeral);
    expect(receipt).toMatchObject({
      allowed_mentions: { parse: [] },
      components: [
        { components: [{ label: "Check status", custom_id: "request:123456789012345678" }] },
      ],
    });
    const { content } = Schema.decodeUnknownSync(Schema.Struct({ content: Schema.String }))(
      receipt,
    );
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).not.toMatch(/@everyone|<@123>|\nRequest #999/);
    expect(content).toContain("Running <#200> · Role 700");
    expect(content).toContain("Request #123456789012345678 · Server " + server.id);
    expect(content).toContain("may be missing from My requests");
    expect(sends).toHaveLength(1);
  }),
);

it.effect("keeps the original private status control after a lost cleanup acknowledgement", () =>
  Effect.gen(function* () {
    const { state, run, buttons, events, sends, references } = yield* fixture;
    state.ambiguous = true;
    yield* run();
    const [confirm] = buttons();
    yield* run(confirm);
    expect(events.slice(2)).toMatchObject([
      ephemeral,
      {
        content: expect.stringMatching(
          /Starting lockdown cleanup.*unconfirmed.*Room A.*Running <#200>.*Role 700.*Request #123456789012345678 · Server 123456789012345680/s,
        ),
        components: [
          { components: [{ label: "Check status", custom_id: "request:123456789012345678" }] },
        ],
      },
    ]);
    yield* run(confirm);
    expect(references).toHaveLength(1);
    expect(sends).toHaveLength(1);
  }),
);
it.effect("does not dispatch or leave a lookup if the private cleanup receipt fails", () =>
  Effect.gen(function* () {
    const { state, run, buttons, storage, sends, references } = yield* fixture;
    yield* run();
    state.rejectDelivery = true;
    expect(yield* Effect.isFailure(run(buttons()[0]))).toBe(true);
    expect(yield* Effect.promise(() => storage.getKeys("requests:400:"))).toEqual([]);
    expect(references).toEqual([]);
    expect(sends).toEqual([]);
  }),
);
