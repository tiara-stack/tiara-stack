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
      "/kick",
      "/sheet review",
      "/requests",
      "/dm monitor",
      "private",
      "channel",
    ])
      expect(replies[1]).toContain(example);
    expect(replies[1]).toContain("/slot list day:2 visibility:public");
    expect(replies[1]).toMatch(
      /\/sheet edit .*?\/sheet edit save_to_draft:… .*?latest private preview number in the same channel within five minutes.*?\/sheet check.*?\/sheet review action:save.*?\/sheet review revision_id:…/,
    );
    expect(replies[1]).toContain("/sheet review action:apply_now publishes one correction");
    expect(replies[1]).toContain("/sheet review action:apply_all publishes all reviewed changes");
    expect(replies[1]).toContain("/sheet check focus:fill");
    expect(replies[1]).toContain("server");
    expect(replies[1]).toContain("/sheet history to compare, copy or restore");
    expect(replies[1]).not.toMatch(/server_id|\/sheet rollback|\/kick manual/);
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
    const quick = yield* fs.readFileString(
      fileURLToPath(
        new URL(
          "../../../sheet-web/content/docs/tiarabot/quick-reference/commands.mdx",
          import.meta.url,
        ),
      ),
    );
    const monitor = yield* fs.readFileString(
      fileURLToPath(
        new URL(
          "../../../sheet-web/content/docs/tiarabot/monitors/post-schedule.mdx",
          import.meta.url,
        ),
      ),
    );
    const fillers = monitor
      .split("## List unique fillers across hours")[1]
      ?.split("## Publish current openings")[0];
    expect(fillers).toContain("/fillers room:Room A start_hour:8 end_hour:12");
    expect(fillers).toContain("logical room name");
    expect(fillers).toContain("no running channel");
    expect(fillers).toContain("read-only");
    expect(fillers).not.toMatch(/room:<running-channel>|choose[^.]*configured running channel/i);
    const migration = (guide: string) =>
      guide.split("## Command migration")[1]?.split("### Choose a destination")[0];
    expect(migration(quick)).toEqual(migration(source));
    for (const guide of [source, quick]) {
      expect(guide).not.toContain("**Planned**");
      const instructions = guide.split("### Choose a destination")[1];
      expect(instructions).toContain("/kick`");
      expect(instructions).toContain("`/team`, `/slot`, `/server`");
      expect(instructions).toContain("select a server suggestion by name or use its ID");
      expect(instructions).toContain(
        "Owner-only `/feature` commands always require an explicit server ID",
      );
      expect(instructions).toContain(
        "announcement channel privately before choosing **Confirm** within five minutes",
      );
      expect(instructions).toContain("the flag changes without an announcement");
      expect(instructions).toContain("choose an owner-only server suggestion by name");
      expect(instructions).toContain(
        "Each suggestion supplies the displayed ID. There is no default server",
      );
      expect(instructions).not.toContain("For `/slot list`, enter the target server’s Discord ID");
      expect(instructions).toContain("The acknowledgement and any denial stay private");
      expect(instructions).toContain("resume:true choice:2 field:encoding range:bold");
      expect(instructions).toContain("`none`, `regex`, `bold` and `underline`");
      expect(instructions).toContain("group:users field:notes range:unset");
      expect(instructions).toContain("field:oshis range:unset");
      expect(instructions).toContain("removes monitor IDs and names together");
      expect(instructions).toContain("group:teams field:label");
      expect(instructions).toContain("/sheet edit resume:true page:2");
      expect(instructions).toContain("Only numbers on the latest private page work");
      expect(instructions).toContain("field:move range:up");
      expect(instructions).toContain("/sheet history");
      expect(instructions).toContain("`room_key`");
      expect(instructions).toContain("leave `room` empty");
      expect(instructions).not.toMatch(
        /server_id|channel_name|\/kick manual|\/sheet (?:rollback|save|discard|activate|apply_)/,
      );
      for (const action of ["save", "activate", "discard", "apply_now", "apply_all"])
        expect(instructions).toContain("/sheet review action:" + action);
    }
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);
