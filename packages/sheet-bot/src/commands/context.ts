import { createHash } from "node:crypto";
import { Discord, DiscordREST, Ix } from "dfx";
import { DiscordApplication, DiscordLayer } from "dfx-discord-utils/discord";
import { makeButton, makeMessageComponent } from "dfx-discord-utils/utils";
import { discordConfigLayer } from "../discord/config";
import { GuildsCache } from "dfx-discord-utils/discord/cache";
import { CommandHelper, InteractionResponse } from "dfx-discord-utils/utils";
import {
  ApplicationIntegrationType,
  ComponentType,
  InteractionType,
  ApplicationCommandType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Cache, Effect, Layer, Match, Option, Schema } from "effect";
import type { ConfigWorkspaceConversationRow } from "sheet-zero-api/rows";
import { cachesLayer } from "../discord/cache";
import { SheetWorkflowHttpClient, SheetZeroClient } from "../services";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { requireSheetConfigurationManageAccess } from "./sheet";

type Room = Pick<
  ConfigWorkspaceConversationRow,
  | "workspaceId"
  | "conversationId"
  | "running"
  | "name"
  | "checkinConversationId"
  | "moveInvocationId"
> & { readonly roleId?: string | null };

export const invocationGuildId = (ix: Discord.APIInteraction) => ix.guild_id ?? ix.guild?.id;

const contextCaller = (interaction: Discord.APIInteraction) =>
  interaction.member?.user ?? interaction.user;

export const denied = "I couldn’t access that selection. Check your selection or permissions.";

const roomDetails = (room: Room | undefined, selected: boolean) =>
  room
    ? [
        `${selected ? "Selected" : "Inferred"} room: ${room.name?.trim() || "Unnamed room"}`,
        `Running channel: <#${room.conversationId}>`,
        `Check-in destination: <#${room.checkinConversationId ?? room.conversationId}>`,
      ]
    : [
        "Inferred room: Unresolved",
        "Running channel: Unresolved",
        "Check-in destination: Unresolved",
      ];

type Access = Parameters<typeof requireSheetConfigurationManageAccess>;

type Server = { readonly id: string; readonly name: string };
// A retry hint is only a starting point. Never cache permissions or expose a hidden cursor.
export const makeSearchRetries = Cache.make<string, string>({
  capacity: 2048,
  timeToLive: "1 minute",
  lookup: () => Effect.succeed(""),
});

type Reads = {
  readonly requireAccess?: (server: string) => Effect.Effect<void, unknown, Ix.Interaction>;
  readonly retries: Cache.Cache<string, string>;
  readonly workflow: Access[0];
  readonly observe: Access[1];
  readonly servers: Effect.Effect<readonly Server[], unknown>;
  readonly serverName: (server: string) => Effect.Effect<string, unknown>;
  readonly channelNames: (server: string) => Effect.Effect<ReadonlyMap<string, string>, unknown>;
  readonly conversations: (server: string) => Effect.Effect<ReadonlyArray<Room>, unknown>;
};
const picker = { custom_id: "context-server" };
const roomPicker = { custom_id: "context-room:" };
const choiceLimit = 25;

const labelPrefix = (name: string, limit: number) =>
  name.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");

// A choice is bound to the exact server and name. Its value is not a permission grant.
export const choiceValue = ({ id, name }: Server) =>
  createHash("sha256")
    .update(JSON.stringify([id, name]))
    .digest("hex");
const isChoice = Schema.is(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)));
const choiceTag = (value: string) => value.slice(0, 12);
const serverTag = (server: Server) => choiceTag(choiceValue(server));

const serverLabel = (server: Server) => {
  // Discord snowflakes encode milliseconds since 2015 in their upper bits.
  const created = new Date(Number(BigInt(server.id) >> 22n) + Date.UTC(2015, 0, 1));
  const suffix = ` · ${created.toISOString().slice(0, 10)} · ${serverTag(server)}`;
  return labelPrefix(server.name, 100 - suffix.length) + suffix;
};

const searchOptions = (query?: string) => {
  if (query === undefined)
    return {
      needle: "",
      after: undefined,
      checkTimeout: "3 seconds",
      deadline: "10 seconds",
    } as const;
  const prefix = /^after ([a-f0-9]{12})(?:\s+|$)/i.exec(query);
  return {
    needle: query.slice(prefix?.[0].length ?? 0).toLowerCase(),
    after: prefix?.[1]?.toLowerCase(),
    checkTimeout: "1 second",
    deadline: "2 seconds",
  } as const;
};

type SearchOptions = ReturnType<typeof searchOptions>;
const checkServerAccess = (reads: Reads, server: string) =>
  reads.requireAccess?.(server) ??
  requireSheetConfigurationManageAccess(reads.workflow, reads.observe, server);

const canChoose = (reads: Reads, server: Server, options: SearchOptions) =>
  Effect.isSuccess(checkServerAccess(reads, server.id).pipe(Effect.timeout(options.checkTimeout)));

const searchCandidates = (reads: Reads, options: SearchOptions) =>
  Effect.gen(function* () {
    const servers = yield* reads.servers;
    const matches = servers.filter((server) => server.name.toLowerCase().includes(options.needle));
    if (!options.after) return matches;
    // Only an authorized result can serve as a continuation, never a guessed directory position.
    const anchor = matches.findIndex((server) => serverTag(server) === options.after);
    const previous = matches[anchor];
    if (!previous || !(yield* canChoose(reads, previous, options))) return [];
    return matches.slice(anchor + 1);
  });

type Candidate = { readonly server: Server; readonly position: number };

const retryCandidate = (
  candidates: readonly Candidate[],
  served: ReadonlySet<number>,
  attempted: number,
) => {
  // If nothing finished, rotate past the attempted group to avoid repeating it forever.
  if (!served.size) return candidates[attempted];
  // Follow scheduling order through both earlier gaps and the unfinished tail.
  // A partial page may not leave enough time to recheck an anchor and another match.
  return candidates.find((_, index) => index > 0 && !served.has(index));
};

const authorizedServers = (reads: Reads, query?: string) =>
  Effect.gen(function* () {
    const options = searchOptions(query);
    const interaction = yield* Ix.Interaction;
    const caller = interaction.member?.user?.id ?? interaction.user?.id;
    if (!caller) return [];
    const key = JSON.stringify([caller, query]);
    const resume = Option.getOrUndefined(yield* Cache.getOption(reads.retries, key));
    const approved = new Set<number>();
    const served = new Set<number>();
    let candidates: readonly Candidate[] = [];
    let attempted = 0;
    const search = Effect.gen(function* () {
      // Verify the anchor on every request, including retries after a deadline.
      const matches = yield* searchCandidates(reads, options);
      const ordered = matches.map((server, position) => ({ server, position }));
      const start = resume ? matches.findIndex((server) => choiceValue(server) === resume) : 0;
      // Rotate scheduling only. A retry can revisit interrupted checks without changing display order.
      candidates = start > 0 ? [...ordered.slice(start), ...ordered.slice(0, start)] : ordered;
      yield* Effect.forEach(
        candidates,
        ({ server }, index) =>
          Effect.gen(function* () {
            if (approved.size >= choiceLimit) return;
            attempted = Math.max(attempted, index + 1);
            if (yield* canChoose(reads, server, options)) approved.add(index);
            else served.add(index);
          }),
        { concurrency: 8, discard: true },
      );
    });
    yield* search.pipe(
      Effect.timeoutOrElse({ duration: options.deadline, orElse: () => Effect.void }),
    );
    // A finished scan may still have skipped candidates at the cap. Only denials
    // and approvals actually displayed on this page are settled for this pass.
    const admitted = [...approved].sort((a, b) => a - b).slice(0, choiceLimit);
    for (const index of admitted) served.add(index);
    const next = retryCandidate(candidates, served, attempted);
    if (next) {
      yield* Cache.set(reads.retries, key, choiceValue(next.server));
    } else {
      yield* Cache.invalidate(reads.retries, key);
    }
    return candidates
      .filter((_, index) => approved.has(index) && served.has(index))
      .sort((a, b) => a.position - b.position)
      .map(({ server }) => ({
        label: serverLabel(server),
        value: choiceValue(server),
      }));
  });

export const contextAutocomplete = (reads: Reads, query: string) =>
  authorizedServers(reads, query).pipe(
    Effect.map((choices) => choices.map(({ label, value }) => ({ name: label, value }))),
    Effect.catch(() => Effect.succeed([])),
  );

const serverPicker = (reads: Reads) =>
  Effect.gen(function* () {
    const choices = yield* authorizedServers(reads);
    const last = choices.at(-1);
    if (!last) return { content: denied };
    return {
      content: `Choose a server for this action. In the /context server option, search by name or type “after ${choiceTag(last.value)}” to continue this list.`,
      components: [
        {
          type: ComponentType.ActionRow as const,
          components: [
            {
              type: ComponentType.StringSelect as const,
              ...picker,
              options: choices,
            },
          ],
        },
      ],
    };
  });

// A room can be offered while the invocation server's display name is unavailable.
const roomServerKey = ({ id }: Server) => createHash("sha256").update(id).digest("hex");

export const resolveServer = (
  reads: Reads,
  invocation: string | undefined,
  explicit: unknown,
  key = choiceValue,
) =>
  Effect.gen(function* () {
    if (explicit !== undefined) {
      if (!isChoice(explicit)) return;
      const servers = yield* reads.servers.pipe(Effect.timeout("10 seconds"));
      const selected = servers.find((s) => key(s) === explicit);
      if (!selected) return;
      yield* checkServerAccess(reads, selected.id);
      return selected;
    }
    if (!invocation) return;
    const checkAccess = checkServerAccess(reads, invocation);
    yield* checkAccess;
    const name = yield* reads
      .serverName(invocation)
      .pipe(Effect.catch(() => checkAccess.pipe(Effect.as(invocation))));
    return { id: invocation, name };
  });

const runningRooms = (reads: Reads, server: Server) =>
  reads
    .conversations(server.id)
    .pipe(
      Effect.map((rows) =>
        rows.filter((row) => row.workspaceId === server.id && row.running === true),
      ),
    );

// The server prefix lets a private menu resume without saving a default. Recheck both
// the server and the current destination mapping before accepting any selection.
export const roomValue = (server: Server, room: Room) =>
  roomServerKey(server) +
  createHash("sha256")
    .update(
      JSON.stringify([
        room.workspaceId,
        room.conversationId,
        room.name,
        room.checkinConversationId,
        room.running,
        room.roleId,
        room.moveInvocationId,
      ]),
    )
    .digest("hex")
    .slice(0, 32);

export const roomChoices = (
  reads: Pick<Reads, "channelNames">,
  server: Server,
  rows: readonly Room[],
  query = "",
) =>
  Effect.gen(function* () {
    const channels = yield* reads.channelNames(server.id).pipe(
      Effect.timeout("1 second"),
      Effect.catch(() => Effect.succeed(new Map<string, string>())),
    );
    const needle = query.toLowerCase();
    const choices = [];
    for (const row of rows) {
      const name = row.name?.trim() || "Unnamed room";
      const channel = channels.get(row.conversationId) ?? row.conversationId;
      const value = roomValue(server, row);
      const tag = value.slice(-12);
      if (
        ![name, channel, row.conversationId, tag].some((part) =>
          part.toLowerCase().includes(needle),
        )
      )
        continue;
      const suffix = ` · #${labelPrefix(channel, 38)} · ${tag}`;
      choices.push({ label: labelPrefix(name, 100 - suffix.length) + suffix, value });
      if (choices.length === choiceLimit) break;
    }
    return choices;
  });

const roomAutocomplete = (reads: Reads, query: string) =>
  Effect.gen(function* () {
    const interaction = yield* Ix.Interaction;
    if (!contextCaller(interaction)) return [];
    const server = yield* resolveServer(
      reads,
      invocationGuildId(interaction),
      commandOption(interaction, "server"),
    );
    if (!server) return [];
    const rows = yield* runningRooms(reads, server);
    const choices = yield* roomChoices(reads, server, rows, query);
    return choices.map(({ label, value }) => ({ name: label, value }));
  }).pipe(
    Effect.timeout("2 seconds"),
    Effect.catch(() => Effect.succeed([])),
  );

export const commandOption = (interaction: Discord.APIInteraction, name: string) => {
  if (
    interaction.type !== InteractionType.ApplicationCommandAutocomplete &&
    (interaction.type !== InteractionType.ApplicationCommand ||
      interaction.data.type !== ApplicationCommandType.ChatInput)
  )
    return undefined;
  if (!("options" in interaction.data)) return undefined;
  const option = interaction.data.options?.find((o) => o.name === name);
  if (!option) return undefined;
  return "value" in option ? option.value : "";
};

const resolvedContext = (
  reads: Reads,
  server: Server,
  invocation: string | undefined,
  channel: string,
  explicitServer: boolean,
  override: unknown,
) =>
  Effect.gen(function* () {
    const rows = yield* runningRooms(reads, server);
    const matches = rows.filter((row) =>
      override !== undefined
        ? roomValue(server, row) === override
        : server.id === invocation && row.conversationId === channel,
    );
    const room = matches.length === 1 ? matches[0] : undefined;
    if (override !== undefined && !room) return { content: denied };
    const origin = invocation ? `Invocation channel: <#${channel}>` : "Invocation: Direct message";
    const content = [
      ...(!explicitServer
        ? [`Invocation server: ${server.name}`, origin]
        : [origin, `Selected server: ${serverLabel(server)}`]),
      ...roomDetails(room, override !== undefined),
      "Find commands for this task with /help.",
    ].join("\n");
    if (room || !rows.length) return { content };
    const options = yield* roomChoices(reads, server, rows);
    return {
      content: content + "\nChoose a running room for this lookup or search with /context room.",
      components: [
        {
          type: ComponentType.ActionRow as const,
          components: [
            {
              type: ComponentType.StringSelect as const,
              custom_id: roomPicker.custom_id + roomServerKey(server),
              options,
            },
          ],
        },
      ],
    };
  });

type Picked = { server: string; room?: string };
const contextOptions = (interaction: Discord.APIInteraction, picked?: Picked) => {
  if (picked)
    return {
      explicit: picked.server,
      override: picked.room,
      key: picked.room === undefined ? choiceValue : roomServerKey,
    };
  return {
    explicit: commandOption(interaction, "server"),
    override: commandOption(interaction, "room"),
    key: choiceValue,
  };
};

const contextPayload = (reads: Reads, interaction: Discord.APIInteraction, picked?: Picked) =>
  Effect.gen(function* () {
    const invocation = invocationGuildId(interaction);
    const channel = interaction.channel?.id;
    if (!channel || !contextCaller(interaction)) return { content: denied };
    const { explicit, override, key } = contextOptions(interaction, picked);
    if (!invocation && explicit === undefined && override === undefined)
      return yield* serverPicker(reads);
    const server = yield* resolveServer(reads, invocation, explicit, key);
    if (!server) return { content: denied };
    return yield* resolvedContext(
      reads,
      server,
      invocation,
      channel,
      explicit !== undefined,
      override,
    );
  });

export const contextHandler = (reads: Reads) =>
  Effect.fn("context")(function* (picked?: Picked) {
    const response = yield* InteractionResponse;
    const interaction = yield* Ix.Interaction;
    yield* response.deferReply({ flags: MessageFlags.Ephemeral });
    const payload = yield* contextPayload(reads, interaction, picked).pipe(
      Effect.catch(() => Effect.succeed({ content: denied })),
    );
    yield* response.editReply({ payload: { ...payload, allowed_mentions: { parse: [] } } });
  });

export const contextSelectionHandler = (handler: ReturnType<typeof contextHandler>) =>
  Effect.gen(function* () {
    const data = yield* Ix.MessageComponentData;
    const value = Match.value(data).pipe(
      Match.when({ component_type: ComponentType.StringSelect }, ({ values }) =>
        values.length === 1 ? (values[0] ?? "") : "",
      ),
      Match.orElse(() => ""),
    );
    if (data.custom_id === picker.custom_id) return yield* handler({ server: value });
    const server = data.custom_id.slice(roomPicker.custom_id.length);
    if (
      !data.custom_id.startsWith(roomPicker.custom_id) ||
      !isChoice(server) ||
      !value.startsWith(server)
    )
      return yield* handler({ server: "" });
    yield* handler({ server, room: value });
  });

export const makeReads = Effect.gen(function* () {
  const retries = yield* makeSearchRetries;
  const workflow = yield* SheetWorkflowHttpClient;
  const guilds = yield* GuildsCache;
  const zero = yield* SheetZeroClient;
  const rest = yield* DiscordREST;
  const servers = Effect.gen(function* () {
    const result: Server[] = [];
    while (true) {
      const page = yield* rest.listMyGuilds({ after: result.at(-1)?.id, limit: 200 });
      result.push(...page);
      if (page.length < 200) return result;
    }
  });
  return {
    retries,
    workflow,
    servers,
    observe: zero.observeAuthorizationLoadWorkspaceCapabilities,
    serverName: (server: string) => guilds.get(server).pipe(Effect.map((guild) => guild.name)),
    channelNames: (server: string) =>
      rest
        .listGuildChannels(server)
        .pipe(
          Effect.map(
            (channels) =>
              new Map(
                channels.flatMap((c) => ("name" in c && c.name ? [[c.id, c.name] as const] : [])),
              ),
          ),
        ),
    conversations: zero.getWorkspaceConversations,
  };
});
const makeContextCommand = Effect.gen(function* () {
  const handler = contextHandler(yield* makeReads);
  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("context")
        .setDescription("Privately inspect this server, channel and room destinations")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.Guild,
          InteractionContextType.BotDM,
          InteractionContextType.PrivateChannel,
        )
        .addStringOption((o) =>
          o
            .setName("server")
            .setDescription(
              "Search by name. For more, type “after <last tag> <search>”. Repeat the search to resume.",
            )
            .setAutocomplete(true),
        )
        .addStringOption((o) =>
          o
            .setName("room")
            .setDescription("Search running rooms by name or channel in the selected server")
            .setAutocomplete(true),
        ),
    () => handler(),
  );
});
const makePicker = (target: typeof picker) =>
  Effect.gen(function* () {
    const component = yield* makeButton(
      target,
      contextSelectionHandler(contextHandler(yield* makeReads)),
    );
    const registered = makeMessageComponent(component.data, component.handler);
    return target.custom_id === roomPicker.custom_id
      ? Ix.messageComponent(Ix.idStartsWith(roomPicker.custom_id), registered.handle)
      : registered;
  });
const autocompleteHandlers = { server: contextAutocomplete, room: roomAutocomplete };
export const contextAutocompleteDefinition = (
  reads: Reads,
  option: keyof typeof autocompleteHandlers,
  command = "context",
) =>
  Ix.autocomplete(
    Ix.option(command, option),
    Effect.gen(function* () {
      const query = yield* Ix.focusedOptionValue;
      const choices = yield* autocompleteHandlers[option](reads, String(query));
      return Ix.response({
        type: Discord.InteractionCallbackTypes.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
        data: { choices },
      });
    }),
  );
const makeAutocomplete = (option: keyof typeof autocompleteHandlers) =>
  makeReads.pipe(Effect.map((reads) => contextAutocompleteDefinition(reads, option)));
export const targetingLayer = Layer.mergeAll(
  cachesLayer,
  SheetZeroClient.layer,
  SheetWorkflowHttpClient.layer,
  DiscordApplication.restLayer.pipe(Layer.provide(DiscordLayer), Layer.provide(discordConfigLayer)),
);
export const contextCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeContextCommand),
  registerGlobalAutocompleteLayer(makeAutocomplete("server")),
  registerGlobalAutocompleteLayer(makeAutocomplete("room")),
  registerGlobalAutocompleteLayer(makePicker(picker)),
  registerGlobalAutocompleteLayer(makePicker(roomPicker)),
).pipe(Layer.provide(targetingLayer));
