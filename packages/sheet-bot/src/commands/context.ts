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
  "workspaceId" | "conversationId" | "running" | "name" | "checkinConversationId"
>;

const denied = "I couldn’t access that selection. Check your selection or permissions.";

const uniqueRunningRoom = (rows: readonly Room[], server: string, channel: string) => {
  const matches = rows.filter(
    (row) => row.workspaceId === server && row.running === true && row.conversationId === channel,
  );
  return matches.length === 1 ? matches[0] : undefined;
};

const roomDetails = (room: Room | undefined) =>
  room
    ? [
        `Inferred room: ${room.name?.trim() || "Unnamed room"}`,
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
  readonly retries: Cache.Cache<string, string>;
  readonly workflow: Access[0];
  readonly observe: Access[1];
  readonly servers: Effect.Effect<readonly Server[], unknown>;
  readonly serverName: (server: string) => Effect.Effect<string, unknown>;
  readonly conversations: (server: string) => Effect.Effect<ReadonlyArray<Room>, unknown>;
};
const picker = { custom_id: "context-server" };
const choiceLimit = 25;

const labelPrefix = (name: string, limit: number) =>
  name.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");

// A choice is bound to the exact server and name. Its value is not a permission grant.
const choiceValue = ({ id, name }: Server) =>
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
const canChoose = (reads: Reads, server: Server, options: SearchOptions) =>
  Effect.isSuccess(
    requireSheetConfigurationManageAccess(reads.workflow, reads.observe, server.id).pipe(
      Effect.timeout(options.checkTimeout),
    ),
  );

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

const selectedContext = (
  reads: Reads,
  explicit: unknown,
  server: string | undefined,
  channel: string,
) =>
  Effect.gen(function* () {
    if (!isChoice(explicit)) return { content: denied };
    const servers = yield* reads.servers.pipe(Effect.timeout("10 seconds"));
    const selected = servers.find((s) => choiceValue(s) === explicit);
    if (!selected) return { content: denied };
    yield* requireSheetConfigurationManageAccess(reads.workflow, reads.observe, selected.id);
    return {
      content: [
        server ? `Invocation channel: <#${channel}>` : "Invocation: Direct message",
        `Selected server: ${serverLabel(selected)}`,
        ...roomDetails(undefined),
      ].join("\n"),
    };
  });

const invocationContext = (reads: Reads, server: string, channel: string) =>
  Effect.gen(function* () {
    const checkAccess = requireSheetConfigurationManageAccess(
      reads.workflow,
      reads.observe,
      server,
    );
    yield* checkAccess;
    const name = yield* reads
      .serverName(server)
      .pipe(Effect.catch(() => checkAccess.pipe(Effect.as(server))));
    const rows = yield* reads.conversations(server);
    return {
      content: [
        `Invocation server: ${name}`,
        `Invocation channel: <#${channel}>`,
        ...roomDetails(uniqueRunningRoom(rows, server, channel)),
      ].join("\n"),
    };
  });

const serverOption = (interaction: Discord.APIInteraction) => {
  if (
    interaction.type !== InteractionType.ApplicationCommand ||
    interaction.data.type !== ApplicationCommandType.ChatInput
  )
    return undefined;
  const option = interaction.data.options?.find((o) => o.name === "server");
  if (!option) return undefined;
  return "value" in option ? option.value : "";
};

const contextPayload = (reads: Reads, interaction: Discord.APIInteraction, picked?: string) =>
  Effect.gen(function* () {
    const server = interaction.guild_id;
    const channel = interaction.channel?.id;
    if (!channel || !(interaction.member?.user ?? interaction.user)) return { content: denied };
    const explicit = picked ?? serverOption(interaction);
    if (explicit !== undefined) return yield* selectedContext(reads, explicit, server, channel);
    if (!server) return yield* serverPicker(reads);
    return yield* invocationContext(reads, server, channel);
  });

export const contextHandler = (reads: Reads) =>
  Effect.fn("context")(function* (picked?: string) {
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
    yield* handler(
      Match.value(data).pipe(
        Match.when({ component_type: ComponentType.StringSelect }, ({ values }) =>
          values.length === 1 ? (values[0] ?? "") : "",
        ),
        Match.orElse(() => ""),
      ),
    );
  });

const makeReads = Effect.gen(function* () {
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
        ),
    () => handler(),
  );
});
const makePicker = Effect.gen(function* () {
  const component = yield* makeButton(
    picker,
    contextSelectionHandler(contextHandler(yield* makeReads)),
  );
  return makeMessageComponent(component.data, component.handler);
});
const makeAutocomplete = Effect.gen(function* () {
  const reads = yield* makeReads;
  return Ix.autocomplete(
    Ix.option("context", "server"),
    Effect.gen(function* () {
      const query = yield* Ix.focusedOptionValue;
      const choices = yield* contextAutocomplete(reads, String(query));
      return Ix.response({
        type: Discord.InteractionCallbackTypes.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
        data: { choices },
      });
    }),
  );
});
export const contextCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeContextCommand),
  registerGlobalAutocompleteLayer(makeAutocomplete),
  registerGlobalAutocompleteLayer(makePicker),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      cachesLayer,
      SheetZeroClient.layer,
      SheetWorkflowHttpClient.layer,
      DiscordApplication.restLayer.pipe(
        Layer.provide(DiscordLayer),
        Layer.provide(discordConfigLayer),
      ),
    ),
  ),
);
