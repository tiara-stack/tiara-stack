import { expect, it } from "@effect/vitest";
import { type Discord, DiscordREST } from "dfx";
import { InteractionsRegistry } from "dfx/gateway";
import { HttpClient } from "effect/unstable/http";
import { ConfigProvider, Context, Effect, Layer, Match } from "effect";
import { vi } from "vitest";
import { commandLayers } from "./layers";
import { interaction } from "./commandFixture";
import { ApplicationCommandOptionType } from "discord-api-types/v10";

vi.mock("dfx-discord-utils/discord", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dfx-discord-utils/discord")>();
  const { Layer } = await import("effect");

  return { ...actual, DiscordApplication: { restLayer: Layer.empty }, DiscordLayer: Layer.empty };
});
vi.mock("dfx-discord-utils/discord/cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dfx-discord-utils/discord/cache")>();
  const { Layer } = await import("effect");
  return {
    ...actual,
    MembersCache: class extends actual.MembersCache {
      static override layer = Layer.mock(actual.MembersCache, {});
    },
  };
});
vi.mock("../discord/gateway", async () => ({
  discordGatewayLayer: (await import("effect")).Layer.empty,
}));
vi.mock("../discord/application", async () => ({
  discordApplicationLayer: (await import("effect")).Layer.empty,
}));
vi.mock("../discord/cache", async () => {
  const { Layer } = await import("effect");
  const { GuildsCache, Unstorage, MembersCache, ChannelsCache, RolesCache } =
    await import("dfx-discord-utils/discord/cache");
  return {
    prefixedUnstorageLayer: Unstorage.memoryLayer,
    cachesLayer: Layer.mergeAll(
      Layer.mock(GuildsCache, {}),
      Layer.mock(MembersCache, {}),
      Layer.mock(ChannelsCache, {}),
      Layer.mock(RolesCache, {}),
    ),
  };
});
vi.mock("../services", async (importOriginal) => {
  const services = await importOriginal<typeof import("../services")>();
  const { Layer } = await import("effect");
  const { SheetZeroClient, SheetWorkflowHttpClient, BotCapabilityStore } = services;
  const { Effect, Stream } = await import("effect");
  const unused = {
    enqueue: () => Effect.die("unexpected submission"),
    get: () => Stream.never,
    list: () => Stream.never,
  };
  return {
    ...services,
    SheetZeroClient: class extends SheetZeroClient {
      static override readonly layer = Layer.mock(SheetZeroClient, {});
    },
    SheetWorkflowHttpClient: class extends SheetWorkflowHttpClient {
      static override layer = Layer.mock(SheetWorkflowHttpClient, {
        sheetsVerifyMetadata: unused,
        authorizationLoadWorkspaceCapabilities: unused,
        checkinMessagesLoad: unused,
        checkinMessagesSave: unused,
      });
    },
    BotCapabilityStore: class extends BotCapabilityStore {
      static override layer = Layer.mock(BotCapabilityStore, {});
    },
  };
});

const RegisteredCommands = Context.Service<{
  commands: Discord.ApplicationCommandCreateRequest[];
  featureButtons: string[];
  featureSearches: boolean[];
}>("test/registeredCommands");
it.effect("registers the complete release vocabulary", () =>
  Effect.gen(function* () {
    const { commands, featureButtons, featureSearches } = yield* RegisteredCommands;
    const unexpected = () => Effect.die("Registration must be offline");
    const httpClient = HttpClient.make(unexpected);
    yield* Layer.build(Layer.mergeAll(...commandLayers)).pipe(
      Effect.provideService(InteractionsRegistry, {
        register: (builder) =>
          Effect.sync(() => {
            for (const [d] of builder.definitions) {
              Match.value(d).pipe(
                Match.tag("GlobalApplicationCommand", ({ command }) => {
                  commands.push(command);
                }),
                Match.tag("Autocomplete", ({ predicate }) => {
                  const ix = interaction("100", "200", "feature");
                  if (
                    predicate(ix.data, {
                      type: ApplicationCommandOptionType.String,
                      name: "server",
                      value: "",
                      focused: true,
                    })
                  )
                    featureSearches.push(true);
                }),
                Match.tag("MessageComponent", ({ predicate }) => {
                  for (const action of ["confirm", "cancel"]) {
                    if (predicate("feature-review:" + action + ":123")) featureButtons.push(action);
                  }
                }),
                Match.orElse(() => undefined),
              );
            }
          }),
      }),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(DiscordREST, {
            httpClient,
            withFormData: () => unexpected,
            withFiles: () => unexpected,
          }),
          Layer.succeed(HttpClient.HttpClient, httpClient),
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              DISCORD_TOKEN: "test",
              SHEET_WEB_BASE_URL: "https://host/sheetweb",
              SHEET_BOT_CLIENT_ID: "test",
            }),
          ),
        ),
      ),
      Effect.scoped,
    );
    expect(featureSearches).toEqual([true]);
    expect(featureButtons.sort()).toEqual(["cancel", "confirm"]);
    const actual: Record<string, string> = {};
    for (const command of commands) {
      expect(command.type).toBe(1);
      expect(command.default_member_permissions).toBeUndefined();
      expect(command.dm_permission).toBeUndefined();
      expect([...(command.contexts ?? [])].sort((a, b) => a - b)).toEqual([0, 1, 2]);
      expect([...(command.integration_types ?? [])].sort((a, b) => a - b)).toEqual([0, 1]);
      collect(actual, command.name, command.options ?? []);
    }
    expect(actual).toEqual(release);
  }).pipe(
    Effect.provide(
      Layer.sync(RegisteredCommands, () => ({
        commands: [],
        featureButtons: [],
        featureSearches: [],
      })),
    ),
  ),
);

// Discord exposes all paths in guilds and private conversations. The interaction
// suites exercise the role and workspace checks behind those paths. A bang marks
// required input, a tilde marks autocomplete, and untyped options are strings.
const release = {
  "checkin send": "server~ room~ hour:number template",
  "checkin edit": "hour!:integer room~ server~",
  "checkin test": "hour:integer",
  context: "server~ room~",
  help: "",
  "lockdown setup": "channel!~ server~",
  "lockdown undo": "channel!~ server~",
  "room status": "server~ room~",
  "room set": "server~ room~ name channel~ checkin_channel~ role~",
  "room unset": "server~ room~ channel:boolean checkin_channel:boolean role:boolean",
  "feature enable": "flag_name! server!~",
  "feature disable": "flag_name! server!~",
  fillers: "start_hour!:integer end_hour!:integer room~ server~",
  kick: "server~ room~ retry hour:number",
  "dm checkin status": "platform=discord",
  "dm checkin enable": "platform=discord client_id",
  "dm checkin disable": "platform=discord",
  "dm monitor status": "platform=discord",
  "dm monitor enable": "platform=discord client_id",
  "dm monitor disable": "platform=discord",
  "dm client": "client_id! platform=discord",
  order: "server~ room~ hour:number healers:number",
  screenshot: "day!:number room~ server~",
  schedule: "day!:number user:user server~",
  "sheet check":
    "action=live focus=schedules,users,teams,runners,event,fill,hours,break,monitor,overfill,standby,screenshot,note,visible,ids,names,notes,monitor_ids,monitor_names,oshis room room_key day:integer server~",
  "sheet connect":
    "spreadsheet! action=preview,cancel,resume,stage,replace,approve approval server~",
  "sheet status": "server~",
  "sheet export": "source=live,draft,previous revision_id server~",
  "sheet import": "file:attachment action=preview,save,cancel,export,replace approval server~",
  "sheet review":
    "action=save,activate,discard,apply_now,apply_all revision_id approval confirm cancel:boolean server~",
  "sheet history": "revision_id revision_json action=compare,copy,replace,restore approval server~",
  "sheet edit":
    "server~ group=schedules,event,users,teams,runners name copy_from rename users team_name isv tags tags_json oshi resume:boolean page:integer choice:integer local_start time_zone current_zone room day:integer tab hours field=fill,hours,break,monitor,overfill,standby,screenshot,note,visible,encoding,room,day,tab,ids,names,notes,monitor_ids,monitor_names,oshis,before,after,remove,add,move,label range save_to_draft cancel:boolean",
  requests: "number",
  "server status": "server~",
  "server monitor add": "role!:role server~",
  "server monitor remove": "role!:role server~",
  "server checkin": "auto_checkin!:boolean server~",
  "server monitor-channel": "channel:channel server~",
  "server announcement-channel": "channel:channel server~",
  "slot list": "day!:number server~ visibility=public,private",
  "slot post": "day!:number server~",
  "slot remove": "server~",
  status: "",
  team: "user:user server~",
};
type Options = NonNullable<Discord.ApplicationCommandCreateRequest["options"]>;
const types: Record<number, string> = {
  3: "",
  4: ":integer",
  5: ":boolean",
  6: ":user",
  7: ":channel",
  8: ":role",
  10: ":number",
  11: ":attachment",
};
const collect = (actual: Record<string, string>, path: string, options: Options): void => {
  if (path === "sheet check") {
    expect(options.find((o) => o.name === "room")).toMatchObject({ max_length: 100 });
    expect(options.find((o) => o.name === "room_key")).toMatchObject({
      min_length: 64,
      max_length: 64,
    });
  }
  expect(options.length).toBeLessThanOrEqual(25);
  const inputs: string[] = [];
  for (const option of options) {
    if (option.type === 1 || option.type === 2) {
      collect(actual, path + " " + option.name, option.options ?? []);
      continue;
    }
    inputs.push(describeInput(option));
  }
  if (options.length === 0 || inputs.length) {
    expect(Object.hasOwn(actual, path)).toBe(false);
    actual[path] = inputs.join(" ");
  }
};

const describeInput = (option: Exclude<Options[number], { type: 1 | 2 }>) => {
  const required = option.required ? "!" : "";
  const search = "autocomplete" in option && option.autocomplete ? "~" : "";
  const values = "choices" in option ? (option.choices ?? []) : [];
  expect(values.length).toBeLessThanOrEqual(25);
  const choices = values.length ? "=" + values.map((c) => c.value).join(",") : "";
  return option.name + required + search + types[option.type] + choices;
};
