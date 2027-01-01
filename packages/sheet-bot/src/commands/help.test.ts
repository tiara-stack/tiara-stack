import { expect, it } from "@effect/vitest";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { MessageFlags } from "discord-api-types/v10";
import { Context, Effect, Layer } from "effect";
import { helpHandler } from "./help";
import { makeUpdateAnnouncements } from "../events/updateAnnouncements";

class HelpReplies extends Context.Service<HelpReplies, unknown[]>()("test/help/HelpReplies") {}

it.effect("leads returning users from the opt-in update to private help and the same guide", () =>
  Effect.gen(function* () {
    const base = new URL("https://host/sheetweb");
    const note = makeUpdateAnnouncements(base).find(
      (entry) => entry.id === "command-migration-2027-01-01",
    )?.description;
    const guide = "https://host/sheetweb/docs/tiarabot/command-reference#command-migration";
    for (const example of ["/help", "/context", "/schedule", "/sheet review", guide])
      expect(note).toContain(example);
    const replies = yield* HelpReplies;
    yield* helpHandler(base).pipe(
      Effect.provide(
        Layer.mock(InteractionResponse, {
          deferReply: (payload) =>
            Effect.sync(() => {
              replies.push(payload);
              return true;
            }),
          editReply: ({ payload }) =>
            Effect.sync(() => {
              replies.push(payload.content);
            }),
        }),
      ),
    );
    expect(replies).toEqual([{ flags: MessageFlags.Ephemeral }, expect.any(String)]);
    for (const example of [
      guide,
      "/context",
      "/schedule list",
      "/checkin send",
      "/order",
      "/kick manual",
      "/sheet review",
      "/requests",
      "/dm monitor",
      "private",
      "channel",
    ])
      expect(replies[1]).toContain(example);
    expect(replies[1]).toContain("/slot list day:2 visibility:public");
    expect(replies[1]).toMatch(
      /\/sheet edit .*?\/sheet edit save_to_draft:… .*?latest private preview number in the same channel within five minutes.*?\/sheet check.*?\/sheet save.*?\/sheet review revision_id:…/,
    );
    expect(replies[1]).toContain("/sheet apply_now publishes one correction");
    expect(replies[1]).toContain("/sheet apply_all publishes all reviewed changes");
    expect(replies[1]).toContain("server_id");
    expect(replies[1]).toContain("Roll back");
    expect(replies[1]).not.toContain("/sheet history");
    expect(String(replies[1]).length).toBeLessThanOrEqual(2000);
  }).pipe(Effect.provide(Layer.sync(HelpReplies, () => []))),
);
