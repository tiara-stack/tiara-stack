import { fileURLToPath } from "node:url";
import { NodeFileSystem } from "@effect/platform-node";
import { InteractionsRegistry } from "dfx/gateway";
import { vi } from "vitest";
import { expect, it } from "@effect/vitest";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { MessageFlags } from "discord-api-types/v10";
import { ConfigProvider, Context, Effect, FileSystem, Layer } from "effect";
import { helpCommandLayer, helpHandler } from "./help";
import { commandLayers } from "./layers";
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
    expect(replies[1]).toContain("/sheet history to compare, copy or restore");
    expect(replies[1]).toContain("/sheet rollback revision_id:legacy");
    expect(String(replies[1]).length).toBeLessThanOrEqual(2000);
  }).pipe(Effect.provide(Layer.sync(HelpReplies, () => []))),
);

vi.mock("../discord/gateway", async () => ({
  discordGatewayLayer: (await import("effect")).Layer.empty,
}));
vi.mock("../discord/application", async () => ({
  discordApplicationLayer: (await import("effect")).Layer.empty,
}));

class RegisteredCommands extends Context.Service<RegisteredCommands, string[]>()(
  "test/help/RegisteredCommands",
) {}

it.effect("registers help as a global command in the bot command list", () =>
  Effect.gen(function* () {
    expect(commandLayers).toContain(helpCommandLayer);
    const names = yield* RegisteredCommands;
    yield* Layer.build(helpCommandLayer).pipe(
      Effect.provideService(InteractionsRegistry, {
        register: (builder) =>
          Effect.sync(() => {
            for (const [definition] of builder.definitions) {
              if (definition._tag === "GlobalApplicationCommand")
                names.push(definition.command.name);
            }
          }),
      }),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://host/sheetweb" }),
        ),
      ),
      Effect.scoped,
    );
    expect(names).toEqual(["help"]);
  }).pipe(Effect.provide(Layer.sync(RegisteredCommands, () => []))),
);

it.live("links the opt-in announcement to the migration heading in TiaraDocs", () =>
  Effect.gen(function* () {
    const note = makeUpdateAnnouncements().find(
      (entry) => entry.id === "command-migration-2027-01-01",
    );
    const link = new URL(note?.description.match(/https:\/\/[^\s]+/)?.[0] ?? "");
    expect(link.pathname).toBe("/docs/tiarabot/command-reference");
    const page = fileURLToPath(
      new URL(`../../../sheet-web/content${link.pathname}/index.mdx`, import.meta.url),
    );
    const fs = yield* FileSystem.FileSystem;
    const source = yield* fs.readFileString(page);
    const headings = Array.from(
      source.matchAll(/^## (.+)$/gm),
      ([, title]) => "#" + title?.trim().toLowerCase().replaceAll(" ", "-"),
    );
    expect(headings).toContain(link.hash);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);
