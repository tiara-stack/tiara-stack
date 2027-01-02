import { Discord, DiscordREST, Ix } from "dfx";
import { Effect, Predicate } from "effect";
import type { WorkspaceId } from "sheet-workflow-contracts";
import { isDiscordSnowflakeId } from "../utils/commandHelpers";

type Server = { id: string; name: string; unavailable?: boolean | undefined };
export type FeatureDirectory = {
  application: () => Effect.Effect<
    {
      id: string;
      owner?: { id: string } | undefined;
      team?: { owner_user_id: string } | null | undefined;
    },
    unknown
  >;
  list: (after: string | undefined) => Effect.Effect<readonly Server[], unknown>;
  get: (id: string) => Effect.Effect<Server, unknown>;
};

const pageSize = 200;
export const featureDirectory = DiscordREST.pipe(
  Effect.map(
    (rest): FeatureDirectory => ({
      application: () => rest.getMyApplication(),
      list: (after) => rest.listMyGuilds({ after, limit: pageSize }),
      get: (id) => rest.getGuild(id, {}),
    }),
  ),
);

// Read ownership afresh on every search and submission. Never enumerate
// servers when the application or its owner cannot be verified.
const verifiedOwner = (
  app: Effect.Success<ReturnType<FeatureDirectory["application"]>>,
  caller: string,
) => {
  if (app.team && app.team.owner_user_id !== caller) return false;
  return (app.owner?.id ?? app.team?.owner_user_id) === caller;
};
const isOwner = (directory: FeatureDirectory) =>
  Effect.gen(function* () {
    const ix = yield* Ix.Interaction;
    const caller = ix.member?.user?.id ?? ix.user?.id;
    if (!caller) return false;
    const app = yield* directory.application();
    return app.id === ix.application_id && verifiedOwner(app, caller);
  });

// Discord snowflakes are unsigned 64-bit integers. Do not coerce or
// normalize a malformed explicit selection into a different server ID.
export const isFeatureServerId = (value: unknown): value is string =>
  Predicate.isString(value) &&
  isDiscordSnowflakeId(value) &&
  !value.startsWith("0") &&
  BigInt(value) < 1n << 64n;

const available = (server: Server) =>
  !server.unavailable &&
  isFeatureServerId(server.id) &&
  Predicate.isString(server.name) &&
  server.name.trim().length > 0;

const matchingChoice = (server: Server, needle: string) => {
  if (!available(server)) return;
  const { id, name } = server;
  if (!id.includes(needle) && !name.toLowerCase().includes(needle)) return;
  const suffix = " · " + id;
  return {
    name: name.slice(0, 100 - suffix.length).replace(/[\uD800-\uDBFF]$/u, "") + suffix,
    value: id,
  };
};
type Choice = { name: string; value: string };
const collectPage = (choices: Map<string, Choice>, page: readonly Server[], needle: string) => {
  for (const server of page) {
    const choice = matchingChoice(server, needle);
    if (choice) choices.set(server.id, choice);
    if (choices.size === 25) return true;
  }
  return page.length < pageSize;
};

const featureChoices = (directory: FeatureDirectory, query: string) =>
  Effect.gen(function* () {
    if (!(yield* isOwner(directory))) return [];
    const needle = query.trim().toLowerCase();
    const choices = new Map<string, Choice>();
    const cursors = new Set<string>();
    let after: string | undefined;
    while (true) {
      const page = yield* directory.list(after);
      if (collectPage(choices, page, needle)) return [...choices.values()];
      const cursor = page.at(-1)?.id;
      if (!cursor || cursors.has(cursor)) return [];
      cursors.add(cursor);
      after = cursor;
    }
  });

export const featureServerAutocomplete = (directory: FeatureDirectory) =>
  Ix.autocomplete(
    Ix.option("feature", "server"),
    Effect.gen(function* () {
      const query = yield* Ix.focusedOptionValue;
      const choices = yield* featureChoices(directory, String(query)).pipe(
        Effect.timeout("2 seconds"),
        Effect.catch(() => Effect.succeed([])),
      );
      return Ix.response({
        type: Discord.InteractionCallbackTypes.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
        data: { choices },
      });
    }),
  );

// Typed IDs and selected suggestions have the same wire value. Recheck the
// exact server on submission and again on confirmation, including in DMs.
export const featureAccess = (
  directory: FeatureDirectory,
  authorized: (id: WorkspaceId) => Effect.Effect<boolean, unknown, Ix.Interaction>,
) =>
  Effect.fn("featureFlag.access")(function* (id: WorkspaceId) {
    if (!(yield* isOwner(directory))) return false;
    const server = yield* directory.get(id);
    if (server.id !== id || !available(server)) return false;
    return yield* authorized(id);
  });
