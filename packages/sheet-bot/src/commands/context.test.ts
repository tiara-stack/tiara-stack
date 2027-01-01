import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { handlers } from "dfx/Interactions/handlers";
import type {
  APIApplicationCommandAutocompleteInteraction,
  APIChatInputApplicationCommandInteraction,
} from "dfx/types";
import { InteractionResponse } from "dfx-discord-utils/utils";
import {
  ApplicationCommandType,
  ApplicationCommandOptionType,
  ComponentType,
  InteractionType,
  InteractionResponseType,
  MessageFlags,
} from "discord-api-types/v10";
import { TestClock } from "effect/testing";
import {
  type Cache,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { AuthorizationLoadWorkspaceCapabilities } from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { SheetWorkflowHttpRequestContext } from "../services";
import { interaction } from "./commandFixture";
import {
  contextAutocomplete,
  contextAutocompleteDefinition,
  contextHandler,
  contextSelectionHandler,
  makeSearchRetries,
} from "./context";

const room = {
  workspaceId: "100",
  conversationId: "200",
  checkinConversationId: "300",
  running: true,
  name: "Room A",
};

const reference = {
  invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
  contractIdentity: AuthorizationLoadWorkspaceCapabilities.identity,
  wireVersion: AuthorizationLoadWorkspaceCapabilities.wireVersion,
} as const;

type Reads = Parameters<typeof contextHandler>[0];
type Rooms = Effect.Success<ReturnType<Reads["conversations"]>>;
class Fixture extends Context.Service<
  Fixture,
  { events: unknown[]; canManage: boolean; targets: Map<unknown, string>; replies: unknown[] }
>()("test/context/fixture") {}

const commandInteraction = (
  channelId: string,
  userId: string,
  dm: boolean,
  server: string,
  selectedRoom: string,
) => {
  const ix = interaction(channelId, userId);
  if (dm) {
    ix.user = Option.getOrThrow(Option.fromNullishOr(ix.member?.user));
    delete ix.guild_id;
    delete ix.member;
  }
  if (server)
    ix.data.options = [
      { type: ApplicationCommandOptionType.String, name: "server", value: server },
    ];
  if (selectedRoom)
    ix.data.options = [
      ...(ix.data.options ?? []),
      { type: ApplicationCommandOptionType.String, name: "room", value: selectedRoom },
    ];
  return ix;
};

const commandAction = (
  handler: ReturnType<typeof contextHandler>,
  mode: string,
  server: string,
  selectedRoom: string,
  roomMenu: string,
) =>
  mode === "pick" || mode === "pickRoom"
    ? contextSelectionHandler(handler).pipe(
        Effect.provideService(Ix.MessageComponentData, {
          custom_id: mode === "pickRoom" ? roomMenu : "context-server",
          component_type: ComponentType.StringSelect,
          values: [mode === "pickRoom" ? selectedRoom : server],
        }),
      )
    : handler();

const dispatchRoomAutocomplete = (
  reads: Reads,
  ix: APIChatInputApplicationCommandInteraction,
  server: string,
  query: string,
) =>
  Effect.gen(function* () {
    const autocomplete: APIApplicationCommandAutocompleteInteraction = {
      ...ix,
      type: InteractionType.ApplicationCommandAutocomplete,
      data: {
        id: ix.data.id,
        name: ix.data.name,
        type: ApplicationCommandType.ChatInput,
        options: [
          ...(server
            ? [
                {
                  type: ApplicationCommandOptionType.String,
                  name: "server",
                  value: server,
                } as const,
              ]
            : []),
          { type: ApplicationCommandOptionType.String, name: "room", focused: true, value: query },
        ],
      },
    };
    const definitions = Ix.builder
      .add(contextAutocompleteDefinition(reads, "server"))
      .add(contextAutocompleteDefinition(reads, "room"));
    const { replies } = yield* Fixture;
    const dispatch = handlers(definitions.definitions, (_, response) =>
      Effect.sync(() => {
        replies.push(response);
      }),
    );
    yield* dispatch[InteractionType.ApplicationCommandAutocomplete](autocomplete).pipe(
      Effect.provideService(Ix.Interaction, autocomplete),
    );
    expect(replies).toHaveLength(1);
    return Schema.decodeUnknownSync(
      Schema.Struct({
        type: Schema.Literal(InteractionResponseType.ApplicationCommandAutocompleteResult),
        data: Schema.Struct({ choices: Schema.Array(Schema.Unknown) }),
      }),
    )(replies[0]).data.choices;
  });

const invoke = (
  channelId: string,
  rows: Rooms,
  {
    authorized = true,
    userId = "400",
    nameUnavailable = false,
    revoked = false,
    dm = false,
    nestedGuild = "",
    nestedOnly = false,
    server = "",
    selectedRoom = "",
    roomMenu = "context-room",
    mode = "command",
    query = "",
    names = ["North", "North", "Secret"],
    ids = Array<string>(),
    stalled = Array<string>(),
    checkDelayMs = 0,
    checkDelays = new Map<string, number>(),
    directoryReady = Effect.void,
    stallDirectory = false,
    stallObservation = false,
    deniedServers = ["102"],
  } = {},
  retries?: Cache.Cache<string, string>,
) =>
  Effect.gen(function* () {
    const fixture = yield* Fixture;
    const { events } = fixture;
    const response = Layer.mock(InteractionResponse, {
      deferReply: (payload) =>
        Effect.sync(() => {
          events.push(payload);
          return true;
        }),
      editReply: ({ payload }) =>
        Effect.sync(() => {
          events.push(payload.content);
          if (payload.components) events.push(payload.components);
        }),
    });
    const { targets } = fixture;
    const reads: Reads = {
      retries: retries ?? (yield* makeSearchRetries),
      servers: stallDirectory
        ? Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                events.push("directory cancelled");
              }),
            ),
          )
        : Effect.gen(function* () {
            yield* directoryReady;
            return names.map((name, i) => ({ id: ids[i] ?? String(100 + i), name }));
          }),
      workflow: {
        authorizationLoadWorkspaceCapabilities: {
          enqueue: ({ workspaceId }) =>
            Effect.gen(function* () {
              const run = { ...reference };
              targets.set(run, workspaceId);
              const caller = yield* Effect.serviceOption(SheetWorkflowHttpRequestContext);
              events.push(["authorize", workspaceId, Option.getOrThrow(caller).discordUserId]);
              const delay = checkDelays.get(workspaceId) ?? checkDelayMs;
              if (delay > 0) yield* Effect.sleep(delay);
              if (stalled.includes(workspaceId)) yield* Effect.never;
              return run;
            }),
          get: () => Stream.never,
          list: () => Stream.never,
        },
      },
      observe: (user, observed) => {
        events.push(["observe", user, observed]);
        if (stallObservation) return Stream.never;
        const target = targets.get(observed);
        const value = Schema.decodeUnknownSync(AuthorizationLoadWorkspaceCapabilities.success)({
          workspaceId: target,
          capabilities:
            !deniedServers.includes(String(target)) && fixture.canManage ? ["manage"] : ["member"],
        });
        const now = new Date(0);
        return Stream.succeed(
          Option.some({
            reference,
            result: { _tag: "Success" as const, value, completedAt: now },
            submittedAt: now,
            updatedAt: now,
          }),
        );
      },
      serverName: (server) =>
        Effect.suspend(() => {
          events.push(["server", server]);
          if (revoked) fixture.canManage = false;
          return nameUnavailable ? Effect.fail("private lookup error") : Effect.succeed("North");
        }),
      channelNames: () => Effect.succeed(new Map([["201", "run-a"]])),
      conversations: (server) =>
        Effect.sync(() => {
          events.push(["rooms", server]);
          return rows;
        }),
    };
    const handler = contextHandler(reads);
    const ix = commandInteraction(channelId, userId, dm, server, selectedRoom);
    if (nestedGuild) ix.guild = { id: nestedGuild, features: [], locale: ix.locale };
    if (nestedOnly) delete ix.guild_id;
    if (mode === "rooms") {
      const choices = yield* dispatchRoomAutocomplete(reads, ix, server, query);
      return [...events, choices];
    }
    if (mode === "autocomplete") {
      const result = yield* contextAutocomplete(reads, query).pipe(
        Effect.provideService(Ix.Interaction, ix),
      );
      events.push(result);
      return events;
    }
    const action = commandAction(handler, mode, server, selectedRoom, roomMenu);
    yield* action.pipe(Effect.provide(response), Effect.provideService(Ix.Interaction, ix));
    return events;
  }).pipe(
    Effect.provide(
      Layer.sync(Fixture, () => ({
        events: [],
        canManage: authorized,
        targets: new Map<unknown, string>(),
        replies: [],
      })),
    ),
  );

const accessCheck = [
  ["authorize", "100", "400"],
  ["observe", "400", reference],
];
const permissionCheck = [{ flags: MessageFlags.Ephemeral }, ...accessCheck];
const authorizedReads = [...permissionCheck, ["server", "100"], ["rooms", "100"]];

it.effect("privately distinguishes the invocation from room action destinations", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room])).toEqual([
      ...authorizedReads,
      "Invocation server: North\nInvocation channel: <#200>\nInferred room: Room A\nRunning channel: <#200>\nCheck-in destination: <#300>\nFind commands for this task with /help.",
    ]);
  }),
);

it.effect("leaves arrival, unmapped, inactive, foreign and ambiguous mappings unresolved", () =>
  Effect.gen(function* () {
    for (const [channel, rows] of [
      ["300", [room]],
      ["999", [room]],
      ["200", [{ ...room, running: false }]],
      ["200", [{ ...room, workspaceId: "101" }]],
      ["200", [room, { ...room, name: "Room B" }]],
    ] as const) {
      const events = yield* invoke(channel, rows);
      expect(events.slice(0, authorizedReads.length)).toEqual(authorizedReads);
      expect(events[authorizedReads.length]).toContain(
        `Invocation server: North\nInvocation channel: <#${channel}>\nInferred room: Unresolved\nRunning channel: Unresolved\nCheck-in destination: Unresolved`,
      );
      const count = rows.filter((row) => row.running && row.workspaceId === "100").length;
      if (count) {
        expect(events.at(-2)).toContain("Choose a running room");
        expect(menuChoices(events)).toHaveLength(count);
      } else expect(events).toHaveLength(authorizedReads.length + 1);
    }
  }),
);

it.effect(
  "shows the running channel when check-ins have no override and leaves the mapping intact",
  () =>
    Effect.gen(function* () {
      const mapping = Object.freeze({ ...room, checkinConversationId: null });
      expect((yield* invoke("200", [mapping])).at(-1)).toContain("Check-in destination: <#200>");
      expect(mapping.checkinConversationId).toBeNull();
    }),
);

it.effect("denies privately before discovering any server or room details", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room], { authorized: false })).toEqual([
      ...permissionCheck,
      "I couldn’t access that selection. Check your selection or permissions.",
    ]);
  }),
);

it.effect("distinguishes an unnamed running room from an unresolved mapping", () =>
  Effect.gen(function* () {
    for (const name of [null, "   "]) {
      expect((yield* invoke("200", [{ ...room, name }])).at(-1)).toBe(
        "Invocation server: North\nInvocation channel: <#200>\nInferred room: Unnamed room\nRunning channel: <#200>\nCheck-in destination: <#300>\nFind commands for this task with /help.",
      );
    }
  }),
);

it.effect("uses the server ID privately after a failed name lookup and renewed access", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room], { nameUnavailable: true })).toEqual([
      ...permissionCheck,
      ["server", "100"],
      ...accessCheck,
      ["rooms", "100"],
      "Invocation server: 100\nInvocation channel: <#200>\nInferred room: Room A\nRunning channel: <#200>\nCheck-in destination: <#300>\nFind commands for this task with /help.",
    ]);
  }),
);

it.effect("stops before reading rooms if access was revoked during the name lookup", () =>
  Effect.gen(function* () {
    expect(yield* invoke("200", [room], { nameUnavailable: true, revoked: true })).toEqual([
      ...permissionCheck,
      ["server", "100"],
      ...accessCheck,
      "I couldn’t access that selection. Check your selection or permissions.",
    ]);
  }),
);

const choicesFrom = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })),
);
const menuFrom = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({
      components: Schema.Array(
        Schema.Struct({
          custom_id: Schema.String,
          options: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })),
        }),
      ),
    }),
  ),
);
const roomMenuId = (events: readonly unknown[]) =>
  Option.getOrThrow(Option.fromNullishOr(menuFrom(events.at(-1))[0]?.components[0]?.custom_id));
const menuChoices = (events: readonly unknown[]) =>
  menuFrom(events.at(-1)).flatMap((row) =>
    row.components.flatMap((component) => component.options),
  );

it.effect("offers only authorized, distinct private choices in DMs and rechecks selections", () =>
  Effect.gen(function* () {
    const events = yield* invoke("999", [room], { dm: true });
    expect(events[0]).toEqual({ flags: MessageFlags.Ephemeral });
    const choices = menuChoices(events);
    expect(choices).toHaveLength(2);
    expect(new Set(choices.map((c) => c.label)).size).toBe(2);
    expect(choices.map((c) => c.value)).not.toContain("100");
    expect(events).not.toContainEqual(["rooms", "100"]);
    const choice = Option.getOrThrow(Option.fromNullishOr(choices[1]));
    const options = { dm: true, mode: "pick", server: choice.value };
    const selected = yield* invoke("999", [room], options);
    expect(selected.slice(0, 2)).toEqual([
      { flags: MessageFlags.Ephemeral },
      ["authorize", "101", "400"],
    ]);
    const revoked = yield* invoke("999", [room], { ...options, authorized: false });
    expect(revoked.at(-1)).toBe(
      "I couldn’t access that selection. Check your selection or permissions.",
    );
    expect(revoked).not.toContainEqual(["rooms", "101"]);
    expect(selected.at(-1)).toContain(
      `Selected server: ${choice.label}\nInferred room: Unresolved`,
    );
  }),
);

it.effect("overrides a mapped invocation for one action and never falls back", () =>
  Effect.gen(function* () {
    const events = yield* invoke("200", [], { mode: "autocomplete" });
    const choice = Option.getOrThrow(Option.fromNullishOr(choicesFrom(events.at(-1))[1]));
    const result = yield* invoke("200", [room], { server: choice.value });
    expect(result.at(-1)).toContain(`Selected server: ${choice.name}\nInferred room: Unresolved`);
    expect(result).not.toContainEqual(["rooms", "100"]);
    for (const data of [
      { server: "101" },
      { server: "invalid" },
      { server: choice.value, authorized: false },
      { server: choice.value, names: ["North", "Renamed"] },
    ]) {
      const deniedEvents = yield* invoke("200", [room], data);
      expect(deniedEvents.at(-1)).toBe(
        "I couldn’t access that selection. Check your selection or permissions.",
      );
      expect(deniedEvents).not.toContainEqual(["rooms", "100"]);
    }
    expect((yield* invoke("200", [room])).at(-1)).toContain("Inferred room: Room A");
  }),
);

it.effect("keeps authorized labels distinct through collisions and Unicode truncation", () =>
  Effect.gen(function* () {
    const long = "A".repeat(100);
    const prefix = "a".repeat(71);
    const emoji = prefix + "😀xyz";
    const events = yield* invoke("200", [], {
      mode: "autocomplete",
      names: [
        "Team",
        "Team",
        "Secret",
        "Team (1)",
        long,
        long,
        long.slice(0, 96) + " (1)",
        emoji,
        emoji,
      ],
    });
    const labels = choicesFrom(events.at(-1)).map((choice) => choice.name);
    expect(new Set(labels).size).toBe(8);
    expect(labels.every((label) => label.length <= 100 && !/[\uD800-\uDFFF]/u.test(label))).toBe(
      true,
    );
    expect(labels.filter((label) => label.startsWith(prefix + " · "))).toHaveLength(2);
    expect(labels.some((label) => label.includes("Secret"))).toBe(false);
  }),
);

const completeBy = (
  action: ReturnType<typeof invoke>,
  deadline: "2 seconds" | "10 seconds" | "30 seconds" | "60 seconds",
) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(action);
    yield* TestClock.adjust(deadline);
    expect(fiber.pollUnsafe()).toBeDefined();
    return yield* Fiber.join(fiber);
  });

it.effect("stops at 25 authorized choices and keeps completed results at the deadline", () =>
  Effect.gen(function* () {
    const events = yield* invoke("200", [], {
      mode: "autocomplete",
      deniedServers: [],
      names: Array.from({ length: 40 }, (_, i) => "Server " + i),
    });
    expect(events.at(-1)).toHaveLength(25);
    expect(events).not.toContainEqual(["authorize", "125", "400"]);
    const partial = yield* completeBy(
      invoke("200", [], { mode: "autocomplete", stalled: ["101"] }),
      "2 seconds",
    );
    const choices = choicesFrom(partial.at(-1));
    expect(choices.map((c) => c.name)).toEqual([expect.stringMatching(/^North · /)]);
  }),
);

it.effect("returns completed private DM choices when another server stalls", () =>
  Effect.gen(function* () {
    const events = yield* completeBy(
      invoke("999", [], { dm: true, stalled: ["101"] }),
      "10 seconds",
    );
    expect(events[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(menuChoices(events).map((c) => c.label)).toEqual([expect.stringMatching(/^North · /)]);
  }),
);

it.effect("continues to later servers when an early authorization stalls", () =>
  Effect.gen(function* () {
    const options = {
      dm: true,
      stalled: ["100"],
      names: ["Slow", "North", "Secret", "East", "West", "A", "B", "C", "Later"],
    };
    const picker = yield* Effect.forkChild(invoke("999", [], options));
    const autocomplete = yield* Effect.forkChild(
      invoke("999", [], { ...options, mode: "autocomplete" }),
    );
    yield* TestClock.adjust("10 seconds");
    const labels = menuChoices(yield* Fiber.join(picker)).map((c) => c.label);
    expect(labels.map((label) => label.split(" · ")[0])).toEqual([
      "North",
      "East",
      "West",
      "A",
      "B",
      "C",
      "Later",
    ]);
    expect(choicesFrom((yield* Fiber.join(autocomplete)).at(-1)).map((c) => c.name)).toEqual(
      labels,
    );
  }),
);

const displayedTag = (label: string | undefined) => {
  const tag = Option.getOrThrow(Option.fromNullishOr(label?.split(" · ").at(-1)));
  expect(tag).toMatch(/^[a-f0-9]{12}$/);
  return tag;
};

it.effect(
  "pages authorized matches and can resume after a verified choice without scanning earlier matches",
  () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 27 }, () => "North");
      const options = { dm: true, mode: "autocomplete", names };
      const first = choicesFrom((yield* invoke("999", [], options)).at(-1));
      expect(first).toHaveLength(25);
      const tag = displayedTag(first.at(-1)?.name);
      const picker = yield* invoke("999", [], { dm: true, names });
      expect(picker.at(-2)).toContain(`after ${tag}`);
      const query = `after ${tag} North`;
      const page = yield* completeBy(
        invoke("999", [], { ...options, query, stalled: ["100"], checkDelayMs: 300 }),
        "2 seconds",
      );
      expect(page).not.toContainEqual(["authorize", "100", "400"]);
      const second = choicesFrom(page.at(-1));
      expect(second).toHaveLength(1);
      const target = Option.getOrThrow(Option.fromNullishOr(second[0]));
      const next = { ...options, query };
      const continued = yield* invoke("999", [], next);
      expect(continued.at(-1)).toEqual(second);
      expect(continued).not.toContainEqual(["authorize", "100", "400"]);
      expect((yield* invoke("999", [], { ...next, deniedServers: ["102", "125"] })).at(-1)).toEqual(
        [],
      );
      const selected = yield* invoke("999", [], {
        dm: true,
        names,
        server: target.value,
      });
      expect(selected).toContainEqual(["authorize", "126", "400"]);
      expect(selected.at(-1)).toContain(`Selected server: ${target.name}`);
    }),
);

it.effect("preserves a collision-safe choice when a peer stalls at confirmation", () =>
  Effect.gen(function* () {
    const names = ["Alpha (1)", "Alpha", "Secret", "Alpha"];
    const choices = choicesFrom(
      (yield* invoke("999", [], { dm: true, mode: "autocomplete", names })).at(-1),
    );
    expect(new Set(choices.map((c) => c.name)).size).toBe(3);
    const target = Option.getOrThrow(Option.fromNullishOr(choices[1]));
    const events = yield* completeBy(
      invoke("999", [], {
        dm: true,
        mode: "pick",
        names,
        server: target.value,
        stalled: ["103"],
      }),
      "10 seconds",
    );
    expect(events.at(-1)).toContain(`Selected server: ${target.name}`);
    expect(events).not.toContainEqual(["authorize", "103", "400"]);
  }),
);

it.effect("finds a managed server beyond an inaccessible first directory page in DMs", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 26 }, (_, i) => "Server " + i);
    const deniedServers = names.slice(0, 25).map((_, i) => String(100 + i));
    const events = yield* invoke("999", [], { dm: true, names, deniedServers });
    expect(menuChoices(events).map((c) => c.label)).toEqual([
      expect.stringMatching(/^Server 25 · /),
    ]);
  }),
);

it.effect(
  "hidden same-name and colliding servers cannot change choices, searches or page boundaries",
  () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 27 }, () => "North");
      const ids = names.map((_, i) => String(200 + i));
      const base = { dm: true, names, ids, deniedServers: ["500", "501", "502"] };
      const hidden = {
        ...base,
        names: ["North", "North (1)", ...names, "North"],
        ids: ["500", "501", ...ids, "502"],
      };
      const picker = yield* invoke("999", [], base);
      const tag = displayedTag(menuChoices(picker).at(-1)?.label);
      for (const query of ["North", "North (1)", `after ${tag} North`]) {
        const before = yield* invoke("999", [], { ...base, mode: "autocomplete", query });
        const after = yield* invoke("999", [], { ...hidden, mode: "autocomplete", query });
        expect(after.at(-1)).toEqual(before.at(-1));
      }
      expect((yield* invoke("999", [], hidden)).at(-1)).toEqual(picker.at(-1));
      const target = Option.getOrThrow(Option.fromNullishOr(menuChoices(picker)[0]));
      const confirmation = yield* invoke("999", [], {
        ...hidden,
        mode: "pick",
        server: target.value,
      });
      expect(confirmation.at(-1)).toContain(`Selected server: ${target.label}`);
      expect(confirmation).toContainEqual(["authorize", "200", "400"]);
    }),
);

it.effect("stalled hidden matches cannot serialize the final slot on a page", () =>
  Effect.gen(function* () {
    const names = Array.from({ length: 26 }, () => "North");
    const ids = names.map((_, i) => String(200 + i));
    const options = { mode: "autocomplete", names, ids };
    const before = choicesFrom((yield* invoke("999", [], options)).at(-1));
    const hidden = {
      ...options,
      names: [...names, "North", "North"],
      ids: [...ids.slice(0, 24), "500", "501", ...ids.slice(24)],
      stalled: ["500", "501"],
    };
    const page = yield* completeBy(invoke("999", [], hidden), "2 seconds");
    expect(page.at(-1)).toEqual(before);
    const tag = displayedTag(before[23]?.name);
    const query = `after ${tag} North`;
    const expected = yield* invoke("999", [], { ...options, query });
    const actual = yield* completeBy(invoke("999", [], { ...hidden, query }), "2 seconds");
    expect(actual.at(-1)).toEqual(expected.at(-1));
  }),
);

for (const mode of ["command", "pick"]) {
  it.effect(
    `cancels a stalled ${mode} directory lookup and denies privately without fallback`,
    () =>
      Effect.gen(function* () {
        const picker = yield* invoke("999", [], { dm: true });
        const choice = Option.getOrThrow(Option.fromNullishOr(menuChoices(picker)[1]));
        const events = yield* completeBy(
          invoke("200", [room], {
            dm: mode === "pick",
            mode,
            server: choice.value,
            stallDirectory: true,
          }),
          "10 seconds",
        );
        expect(events).toEqual([
          { flags: MessageFlags.Ephemeral },
          "directory cancelled",
          "I couldn’t access that selection. Check your selection or permissions.",
        ]);
      }),
  );

  it.effect(`denies a stalled ${mode} authorization at the workflow deadlines`, () =>
    Effect.gen(function* () {
      const picker = yield* invoke("999", [], { dm: true });
      const choice = Option.getOrThrow(Option.fromNullishOr(menuChoices(picker)[1]));
      const options = { dm: mode === "pick", mode, server: choice.value };
      const enqueue = yield* completeBy(
        invoke("200", [room], { ...options, stalled: ["101"] }),
        "30 seconds",
      );
      const observation = yield* completeBy(
        invoke("200", [room], { ...options, stallObservation: true }),
        "60 seconds",
      );
      const start = [{ flags: MessageFlags.Ephemeral }, ["authorize", "101", "400"]];
      const denial = "I couldn’t access that selection. Check your selection or permissions.";
      expect(enqueue).toEqual([...start, denial]);
      expect(observation).toEqual([...start, ["observe", "400", reference], denial]);
    }),
  );
}

it.effect(
  "retries a verified continuation past slow denials without exposing hidden positions",
  () =>
    Effect.gen(function* () {
      const retries = yield* makeSearchRetries;
      const names = Array.from({ length: 66 }, () => "North");
      const deniedServers = Array.from({ length: 40 }, (_, i) => String(125 + i));
      const options = { mode: "autocomplete", names, deniedServers, checkDelayMs: 300 };
      const first = yield* completeBy(invoke("999", [], options, retries), "2 seconds");
      const tag = displayedTag(choicesFrom(first.at(-1)).at(-1)?.name);
      const next = { ...options, query: `after ${tag} North` };
      const partial = yield* completeBy(invoke("999", [], next, retries), "2 seconds");
      expect(partial.at(-1)).toEqual([]);
      const other = yield* completeBy(
        invoke("999", [], { ...next, userId: "401" }, retries),
        "2 seconds",
      );
      expect(other.at(-1)).toEqual([]);
      expect(other).toContainEqual(["authorize", "125", "401"]);
      const revoked = yield* invoke(
        "999",
        [],
        { ...next, userId: "401", checkDelayMs: 0, deniedServers: [...deniedServers, "124"] },
        retries,
      );
      expect(revoked.at(-1)).toEqual([]);
      expect(revoked).not.toContainEqual(["authorize", "165", "401"]);
      const resumed = yield* completeBy(invoke("999", [], next, retries), "2 seconds");
      expect(resumed).toContainEqual(["authorize", "124", "400"]);
      expect(resumed.at(-1)).toHaveLength(1);
      const choice = Option.getOrThrow(Option.fromNullishOr(choicesFrom(resumed.at(-1))[0]));
      const selected = yield* invoke("999", [], { names, deniedServers, server: choice.value });
      expect(selected).toContainEqual(["authorize", "165", "400"]);
    }),
);

const delayedSearch = (
  options: NonNullable<Parameters<typeof invoke>[2]>,
  retries: Cache.Cache<string, string>,
  directoryMs: number,
) =>
  Effect.gen(function* () {
    const directory = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      invoke("999", [], { ...options, directoryReady: Deferred.await(directory) }, retries),
    );
    yield* TestClock.adjust(directoryMs);
    yield* Deferred.succeed(directory, undefined);
    yield* TestClock.adjust(2000 - directoryMs);
    return yield* Fiber.join(fiber);
  });

it.effect("rotates past interrupted checks on an empty retry and revisits them on wraparound", () =>
  Effect.gen(function* () {
    const retries = yield* makeSearchRetries;
    const names = Array.from({ length: 9 }, () => "North");
    const deniedServers = Array.from({ length: 8 }, (_, i) => String(100 + i));
    const options = {
      mode: "autocomplete",
      names,
      deniedServers,
      stalled: deniedServers,
    };
    const run = (query = "North") => delayedSearch({ ...options, query }, retries, 1200);
    const first = yield* run();
    expect(first.at(-1)).toEqual([]);
    expect(first).not.toContainEqual(["authorize", "108", "400"]);
    expect((yield* run("Nor")).at(-1)).toEqual([]);
    yield* TestClock.adjust("61 seconds");
    expect((yield* run()).at(-1)).toEqual([]);
    const retry = yield* run();
    expect(retry.at(-1)).toHaveLength(1);
    expect(retry).toContainEqual(["authorize", "108", "400"]);
    expect(retry).toContainEqual(["authorize", "100", "400"]);
  }),
);

it.effect("resumes interrupted checks before unattempted matches after partial progress", () =>
  Effect.gen(function* () {
    const retries = yield* makeSearchRetries;
    const names = Array.from({ length: 32 }, () => "North");
    const deniedServers = names.map((_, index) => String(100 + index)).filter((id) => id !== "108");
    const options = { mode: "autocomplete", names, deniedServers, checkDelayMs: 800 };
    const first = yield* delayedSearch(options, retries, 600);
    expect(first).toContainEqual(["authorize", "108", "400"]);
    expect(first.at(-1)).toEqual([]);
    const retry = yield* delayedSearch(options, retries, 600);
    expect(retry.at(-1)).toHaveLength(1);
    const choice = Option.getOrThrow(Option.fromNullishOr(choicesFrom(retry.at(-1))[0]));
    const selected = yield* invoke("999", [], { names, deniedServers, server: choice.value });
    expect(selected).toContainEqual(["authorize", "108", "400"]);
  }),
);

it.effect("retries an interrupted approval before a faster visible match", () =>
  Effect.gen(function* () {
    const retries = yield* makeSearchRetries;
    const names = Array.from({ length: 10 }, () => "North");
    const deniedServers = names.slice(0, 8).map((_, i) => String(100 + i));
    const options = {
      mode: "autocomplete",
      names,
      deniedServers,
      checkDelayMs: 800,
      checkDelays: new Map([
        ["108", 700],
        ["109", 100],
      ]),
    };
    const first = choicesFrom((yield* delayedSearch(options, retries, 800)).at(-1));
    expect(first).toHaveLength(1);
    const retry = choicesFrom((yield* delayedSearch(options, retries, 800)).at(-1));
    expect(retry).toHaveLength(2);
    expect(retry[1]).toEqual(first[0]);
    const choice = Option.getOrThrow(Option.fromNullishOr(retry[0]));
    const selected = yield* invoke("999", [], { names, deniedServers, server: choice.value });
    expect(selected).toContainEqual(["authorize", "108", "400"]);
  }),
);

it.effect(
  "advances through incomplete pages when rechecking the anchor consumes the remaining time",
  () =>
    Effect.gen(function* () {
      const retries = yield* makeSearchRetries;
      const names = Array.from({ length: 26 }, () => "North");
      const options = { mode: "autocomplete", names, deniedServers: [], checkDelayMs: 500 };
      const search = (query = "North") => delayedSearch({ ...options, query }, retries, 1200);
      const first = choicesFrom((yield* search()).at(-1));
      expect(first).toHaveLength(8);
      const tag = displayedTag(first.at(-1)?.name);
      const continuation = yield* search(`after ${tag} North`);
      expect(continuation).toContainEqual(["authorize", "107", "400"]);
      expect(continuation.at(-1)).toEqual([]);
      const seen = new Set(first.map((choice) => choice.value));
      for (let retry = 0; retry < 3; retry++) {
        const choices = choicesFrom((yield* search()).at(-1));
        for (const choice of choices) seen.add(choice.value);
      }
      expect(seen.size).toBe(26);
    }),
);

it.effect(
  "keeps a completed retry on a full page even when earlier matches finish out of order",
  () =>
    Effect.gen(function* () {
      const retries = yield* makeSearchRetries;
      const names = Array.from({ length: 26 }, () => "North");
      const options = {
        mode: "autocomplete",
        names,
        deniedServers: [],
        checkDelayMs: 190,
        checkDelays: new Map([["125", 720]]),
      };
      const search = (query = "North") => delayedSearch({ ...options, query }, retries, 1160);
      const first = choicesFrom((yield* search()).at(-1));
      expect(first).toHaveLength(25);
      const tag = displayedTag(first.at(-1)?.name);
      expect((yield* search(`after ${tag} North`)).at(-1)).toEqual([]);
      const retry = choicesFrom((yield* search()).at(-1));
      expect(retry).toHaveLength(25);
      expect(retry.slice(0, 24)).toEqual(first.slice(0, 24));
      const last = Option.getOrThrow(Option.fromNullishOr(retry.at(-1)));
      const selected = yield* invoke("999", [], { names, deniedServers: [], server: last.value });
      expect(selected).toContainEqual(["authorize", "125", "400"]);
    }),
);

it.effect(
  "resumes past a full page when a verified continuation cannot finish the last match",
  () =>
    Effect.gen(function* () {
      const retries = yield* makeSearchRetries;
      const names = Array.from({ length: 33 }, () => "North");
      const options = {
        mode: "autocomplete",
        names,
        deniedServers: [],
        checkDelayMs: 100,
        checkDelays: new Map([["132", 800]]),
      };
      const search = (query = "North") => delayedSearch({ ...options, query }, retries, 1160);
      const firstEvents = yield* search();
      const first = choicesFrom(firstEvents.at(-1));
      expect(first).toHaveLength(25);
      expect(firstEvents).not.toContainEqual(["authorize", "132", "400"]);
      const tag = displayedTag(first.at(-1)?.name);
      const continued = choicesFrom((yield* search(`after ${tag} North`)).at(-1));
      expect(continued).toHaveLength(7);
      const retry = choicesFrom((yield* search()).at(-1));
      expect(retry).toHaveLength(25);
      expect(new Set([...first, ...retry].map((choice) => choice.value)).size).toBe(33);
      const last = Option.getOrThrow(Option.fromNullishOr(retry.at(-1)));
      const selected = yield* invoke("999", [], { names, deniedServers: [], server: last.value });
      expect(selected).toContainEqual(["authorize", "132", "400"]);
    }),
);

const south = { ...room, workspaceId: "101", conversationId: "201", checkinConversationId: "301" };
const names = ["North", "South"];
const firstChoiceValue = (choices: readonly { readonly value: string }[]) =>
  Option.getOrThrow(Option.fromNullishOr(choices[0])).value;
const firstAutocompleteValue = (events: readonly unknown[]) =>
  firstChoiceValue(choicesFrom(events.at(-1)));
const southChoice = Effect.gen(function* () {
  const events = yield* invoke("200", [], { names, mode: "autocomplete", query: "South" });
  return firstAutocompleteValue(events);
});

it.effect("scopes room suggestions to the authorized server without sending a reply", () =>
  Effect.gen(function* () {
    const server = yield* southChoice;
    const rows = [room, south, { ...south, running: false, name: "Room Archive" }];
    const options = { names, server, mode: "rooms", query: "room" };
    const events = yield* invoke("200", rows, options);
    expect(events).toEqual([
      ["authorize", "101", "400"],
      ["observe", "400", reference],
      ["rooms", "101"],
      [{ name: expect.stringContaining("Room A · #run-a"), value: expect.any(String) }],
    ]);
    for (const invalid of [
      { authorized: false },
      { server: "invalid" },
      { server: "", dm: true },
    ]) {
      const denied = yield* invoke("200", rows, { ...options, ...invalid });
      expect(denied.at(-1)).toEqual([]);
      expect(denied).not.toContainEqual(["rooms", "101"]);
    }
  }),
);

it.effect("switches servers privately and requires a fresh room even for a matching channel", () =>
  Effect.gen(function* () {
    const server = yield* southChoice;
    const rows = [room, south];
    for (const options of [
      { mode: "command", dm: false },
      { mode: "pick", dm: true },
    ]) {
      const prompt = yield* invoke("201", rows, { names, server, ...options });
      expect(prompt[0]).toEqual({ flags: MessageFlags.Ephemeral });
      expect(prompt.at(-2)).toContain("Selected server: South");
      expect(prompt.at(-2)).toContain("Choose a running room");
      const choices = menuChoices(prompt);
      expect(choices).toHaveLength(1);
      const selectedRoom = firstChoiceValue(choices);
      const picked = {
        names,
        dm: options.dm,
        mode: "pickRoom",
        selectedRoom,
        roomMenu: roomMenuId(prompt),
      };
      const result = yield* invoke("201", rows, picked);
      expect(result.slice(0, -1)).toEqual([
        { flags: MessageFlags.Ephemeral },
        ["authorize", "101", "400"],
        ["observe", "400", reference],
        ["rooms", "101"],
      ]);
      expect(result.at(-1)).toContain(
        "Selected room: Room A\nRunning channel: <#201>\nCheck-in destination: <#301>",
      );
      for (const events of [
        yield* invoke("201", rows, { ...picked, authorized: false }),
        yield* invoke("201", [room, { ...south, checkinConversationId: "999" }], picked),
        yield* invoke("201", rows, { ...picked, selectedRoom: "invalid" }),
      ]) {
        expect(events[0]).toEqual({ flags: MessageFlags.Ephemeral });
        expect(events.at(-1)).toBe(
          "I couldn’t access that selection. Check your selection or permissions.",
        );
      }
    }
  }),
);

it.effect("accepts explicit rooms once and never falls back to an inferred room on rejection", () =>
  Effect.gen(function* () {
    const other = Object.freeze({
      ...room,
      name: "Room B",
      conversationId: "222",
      checkinConversationId: null,
    });
    const rows = [room, other, south];
    const suggestions = yield* invoke("200", rows, { mode: "rooms", query: "Room B" });
    const selectedRoom = firstAutocompleteValue(suggestions);
    const result = yield* invoke("200", rows, { selectedRoom });
    expect(result).toEqual([
      ...authorizedReads,
      "Invocation server: North\nInvocation channel: <#200>\nSelected room: Room B\nRunning channel: <#222>\nCheck-in destination: <#222>\nFind commands for this task with /help.",
    ]);
    const server = yield* southChoice;
    const remote = yield* invoke("200", rows, { names, server, mode: "rooms" });
    const remoteRoom = firstAutocompleteValue(remote);
    expect(
      (yield* invoke("200", rows, { names, server, selectedRoom: remoteRoom })).at(-1),
    ).toContain("Selected room: Room A\nRunning channel: <#201>");
    for (const events of [
      yield* invoke("200", rows, { names, server, selectedRoom }),
      yield* invoke("200", rows, { selectedRoom: remoteRoom }),
      yield* invoke("200", rows, { selectedRoom: "Room B" }),
      yield* invoke("200", [room, { ...other, running: false }], { selectedRoom }),
      yield* invoke("200", [room, { ...other, name: "Renamed" }], { selectedRoom }),
    ]) {
      expect(events[0]).toEqual({ flags: MessageFlags.Ephemeral });
      expect(events.at(-1)).toBe(
        "I couldn’t access that selection. Check your selection or permissions.",
      );
    }
    expect((yield* invoke("200", rows)).at(-1)).toContain("Inferred room: Room A");
  }),
);

it.effect("accepts a private room choice after the invocation server name lookup recovers", () =>
  Effect.gen(function* () {
    const prompt = yield* invoke("999", [room], { nameUnavailable: true });
    expect(prompt.at(-2)).toContain("Invocation server: 100");
    const selectedRoom = firstChoiceValue(menuChoices(prompt));
    const result = yield* invoke("999", [room], {
      mode: "pickRoom",
      selectedRoom,
      roomMenu: roomMenuId(prompt),
    });
    expect(result.slice(0, -1)).toEqual([...permissionCheck, ["rooms", "100"]]);
    expect(result.at(-1)).toContain("Selected server: North");
    expect(result.at(-1)).toContain(
      "Selected room: Room A\nRunning channel: <#200>\nCheck-in destination: <#300>\nFind commands for this task with /help.",
    );
  }),
);

it.effect(
  "rejects a valid North room submitted against a South menu before reading either server",
  () =>
    Effect.gen(function* () {
      const rows = [room, south];
      const server = yield* southChoice;
      const prompt = yield* invoke("999", rows, { names, server });
      const north = yield* invoke("999", rows, { names, mode: "rooms" });
      const result = yield* invoke("999", rows, {
        names,
        mode: "pickRoom",
        selectedRoom: firstAutocompleteValue(north),
        roomMenu: roomMenuId(prompt),
      });
      expect(result).toEqual([
        { flags: MessageFlags.Ephemeral },
        "I couldn’t access that selection. Check your selection or permissions.",
      ]);
    }),
);

it.effect(
  "uses the same invocation server for context and room suggestions with either guild representation",
  () =>
    Effect.gen(function* () {
      const rows = [room, south];
      for (const options of [
        { nestedOnly: true, nestedGuild: "100" },
        { nestedGuild: "101", nestedOnly: false },
      ]) {
        const local = yield* invoke("200", rows, options);
        expect(local).toContainEqual(["rooms", "100"]);
        expect(local.at(-1)).toContain("Inferred room: Room A");
        const unmapped = yield* invoke("999", rows, options);
        expect(unmapped).toContainEqual(["rooms", "100"]);
        expect(unmapped.at(-2)).toContain("Inferred room: Unresolved");
        const choices = yield* invoke("999", rows, { ...options, mode: "rooms" });
        expect(choices).toContainEqual(["rooms", "100"]);
        expect(choicesFrom(choices.at(-1))).toHaveLength(1);
        const remote = { ...options, names, server: yield* southChoice };
        const switched = yield* invoke("201", rows, remote);
        expect(switched.at(-2)).toContain("Selected server: South");
        expect(switched.at(-2)).toContain("Inferred room: Unresolved");
        const suggestions = yield* invoke("201", rows, { ...remote, mode: "rooms" });
        expect(suggestions).toContainEqual(["rooms", "101"]);
        expect(suggestions).not.toContainEqual(["rooms", "100"]);
      }
    }),
);
