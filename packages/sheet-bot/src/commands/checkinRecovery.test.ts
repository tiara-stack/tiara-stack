import { vi } from "vitest";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { InteractionResponse, provideInteractionToken } from "dfx-discord-utils/utils";
import { MessageFlags } from "discord-api-types/v10";
import { ConfigProvider, Effect, Exit, Layer, Option, Schema } from "effect";
import { BotDependencyUnavailable, ResponseReference } from "sheet-bot-api";
import { WorkspaceId } from "sheet-workflow-contracts";
import { WorkflowTransportUnavailable } from "sheet-workflow-http-client";
import { requestHandlers } from "./requests";
import { requestKey, requestIndexKey } from "../utils/requestReceipt";
import { enqueueCheckin } from "./checkin";
import { interaction, selectionDenied, Unauthorized } from "./commandFixture";

it.effect("releases failed retry setup and keeps only the winning ambiguous request", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const replies: unknown[] = [];
    let attempts = 0;
    const handlers = yield* requestHandlers({
      access: () =>
        Effect.succeed({
          workspaceId: Schema.decodeUnknownSync(WorkspaceId)("123"),
          capabilities: ["monitor"],
        }),
      observe: () => Effect.die("Listing must not observe or repeat a check-in"),
    });
    const browse = handlers.show(Option.none()).pipe(
      Effect.provideService(Ix.Interaction, interaction("200", "400", "requests")),
      Effect.provide(
        Layer.mock(InteractionResponse, {
          deferReply: (flags) =>
            Effect.sync(() => {
              expect(flags).toEqual({ flags: MessageFlags.Ephemeral });
              return true;
            }),
          editReply: ({ payload }) =>
            Effect.sync(() => {
              replies.push(payload);
            }),
        }),
      ),
    );
    const claim = requestKey("400", "100") + ":retry";
    const run = (id: string, failure?: "reference" | "reply" | "denied") =>
      Effect.gen(function* () {
        const response = yield* InteractionResponse;
        yield* enqueueCheckin(
          response,
          {
            enqueueCheckinsOpen: () =>
              Effect.gen(function* () {
                if (failure === "denied")
                  return yield* Effect.fail(new Unauthorized({ message: "private" }));
                attempts++;
                return yield* Effect.fail(
                  new WorkflowTransportUnavailable({
                    operation: "Enqueue",
                    retryable: true,
                    message: "ack lost",
                  }),
                );
              }),
          },
          {
            issueResponseReference: () =>
              failure === "reference"
                ? Effect.fail(new BotDependencyUnavailable({ message: "unavailable" }))
                : Effect.succeed(Schema.decodeUnknownSync(ResponseReference)("private-response")),
          },
          { workspaceId: Schema.decodeUnknownSync(WorkspaceId)("123") },
          { server: "north", room: "room", destination: "300" },
          "100",
        );
      }).pipe(
        provideInteractionToken,
        Effect.provideService(Ix.Interaction, { ...interaction("200", "400", "checkin"), id }),
        Effect.provide(
          Layer.mock(InteractionResponse, {
            editReply: ({ payload }) =>
              failure === "reply"
                ? Effect.die("reply expired")
                : Effect.sync(() => {
                    replies.push(payload);
                  }),
          }),
        ),
      );
    const write = storage.setItemIfAbsent.bind(storage);
    const lostReply = vi
      .spyOn(storage, "setItemIfAbsent")
      .mockImplementationOnce(async (...args) => {
        await write(...args);
        throw new Error("Redis acknowledgement lost");
      });
    yield* run("105");
    lostReply.mockRestore();
    expect(yield* Effect.promise(() => storage.getKeys("requests:400:"))).toEqual([]);
    expect(Exit.isFailure(yield* Effect.exit(run("104", "reply")))).toBe(true);
    expect(yield* Effect.promise(() => storage.getKeys("requests:400:"))).toEqual([]);
    yield* run("101", "reference");
    expect(attempts).toBe(0);
    expect(replies.at(-1)).toMatchObject({ content: expect.stringContaining("couldn't start") });
    expect(yield* Effect.promise(() => storage.getKeys("requests:400:"))).toEqual([]);
    // Cleanup removes the direct records. Their ordered index entries remain until expiry.
    expect(
      yield* Effect.promise(() => storage.orderedPage(requestIndexKey("400"), undefined, 5)),
    ).toEqual(["104", "101"].map((id) => id.padStart(20, "0")));
    yield* browse;
    expect(replies.at(-1)).toEqual({ content: "No recent requests available." });
    yield* run("106", "denied");
    expect(replies.at(-1)).toEqual({ content: selectionDenied, components: [] });
    expect(yield* Effect.promise(() => storage.getKeys("requests:400:"))).toEqual([]);
    yield* Effect.all([run("102"), run("103")], { concurrency: "unbounded" });
    const winner = yield* Effect.promise(() => storage.getItem<{ number: string }>(claim));
    expect(["102", "103"]).toContain(winner?.number);
    expect(attempts).toBe(1);
    expect((yield* Effect.promise(() => storage.getKeys("requests:400:"))).sort()).toEqual(
      [claim, requestKey("400", winner!.number)].sort(),
    );
    expect(replies).toContainEqual({ content: expect.stringContaining("Retry unavailable") });
    yield* browse;
    expect(replies.at(-1)).toMatchObject({
      content: "My requests",
      components: [{ components: [{ custom_id: "request:" + winner!.number }] }],
    });
    expect(attempts).toBe(1);
  }).pipe(
    Effect.provide(Unstorage.memoryLayer),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
    ),
  ),
);
