import { Discord, Ix } from "dfx";
import { ApplicationCommandOptionType as Type, InteractionType } from "discord-api-types/v10";
import { Effect, Match, Option } from "effect";
import { Interaction } from "dfx-discord-utils";
import type { WorkspaceCapability } from "sheet-workflow-contracts";
import {
  decodeWorkflowWorkspaceId,
  deferEphemeralReply,
  isDiscordSnowflakeId,
  resolveTargetUserIdentity,
} from "../utils/commandHelpers";
import {
  commandOption,
  contextAutocompleteDefinition,
  denied,
  invocationGuildId,
  makeReads,
  resolveServer,
} from "./context";
import { loadInteractionWorkspaceCapabilities } from "./sheet";

type Command = "team" | "schedule" | "server" | "slot";
type Policy = "member" | "self" | "other" | "manage" | "monitor";
type Reads = Parameters<typeof resolveServer>[0];
const permitted = (policy: Policy, capabilities: readonly WorkspaceCapability[]) =>
  Match.value(policy).pipe(
    Match.when(
      "other",
      () => capabilities.includes("monitor") || capabilities.includes("app_owner"),
    ),
    Match.when("self", () => capabilities.includes("member") || capabilities.includes("app_owner")),
    Match.orElse((permission) => capabilities.includes(permission)),
  );
const requireAccess = (base: Reads, id: string, policy: Policy) =>
  loadInteractionWorkspaceCapabilities(base.workflow, base.observe, id).pipe(
    Effect.filterOrFail(
      (result) => result.workspaceId === id && permitted(policy, result.capabilities),
      () => new Error(denied),
    ),
    Effect.asVoid,
  );

const userPolicy = (user: unknown, caller: string): Policy =>
  user === undefined || user === caller ? "self" : "other";
type Autocomplete = Extract<
  Discord.APIInteraction,
  { type: InteractionType.ApplicationCommandAutocomplete }
>;
type Scope = { policy: Policy; localOnly: boolean };
const userScope = (ix: Autocomplete): Scope | undefined => {
  const caller = ix.member?.user?.id ?? ix.user?.id;
  if (!caller) return;
  return { policy: userPolicy(commandOption(ix, "user"), caller), localOnly: false };
};
const settingsScope = (ix: Autocomplete): Scope | undefined => {
  const sub = ix.data.options?.[0];
  if (!sub) return;
  // Discord resolves roles and channels only in the invoking guild.
  const localOnly =
    sub.name === "monitor" ||
    (sub.type === Type.Subcommand && sub.options?.some((o) => o.name === "channel") === true);
  return { policy: "manage", localOnly };
};
const slotScope = (ix: Autocomplete): Scope | undefined => {
  const sub = ix.data.options?.[0];
  if (sub?.type !== Type.Subcommand) return;
  const visibility = sub.options?.find((o) => o.name === "visibility")?.value;
  const localOnly = sub.name !== "list" || visibility === "public";
  return { policy: localOnly ? "monitor" : "member", localOnly };
};
const autocompleteScopes = {
  team: userScope,
  schedule: userScope,
  server: settingsScope,
  slot: slotScope,
};
export const serverAutocomplete = (command: Command) =>
  makeReads.pipe(
    Effect.map((base) =>
      contextAutocompleteDefinition(
        {
          ...base,
          requireAccess: (id) =>
            Effect.gen(function* () {
              const ix = yield* Ix.Interaction;
              if (ix.type !== InteractionType.ApplicationCommandAutocomplete)
                return yield* Effect.fail(new Error(denied));
              const scope = autocompleteScopes[command](ix);
              if (!scope || (scope.localOnly && invocationGuildId(ix) !== id))
                return yield* Effect.fail(new Error(denied));
              yield* requireAccess(base, id, scope.policy);
            }),
        },
        "server",
        command,
      ),
    ),
  );

// A self lookup can use the invoking server directly. Only /team also
// supports a known ID without directory access for the caller’s own data.
const needsIdAccess = (ix: Discord.APIInteraction, policy: Policy, explicit: boolean) =>
  policy !== "self" ||
  (explicit && ix.type === InteractionType.ApplicationCommand && ix.data.name === "schedule");

// Suggestions bind both ID and current name. Never retry a bad explicit value
// against the invoking server. The workflow independently authorizes enqueue.
export const makeServerResolver = makeReads.pipe(
  Effect.map((base) =>
    Effect.fn("resolveCommandServer")(function* (server: Option.Option<string>, policy: Policy) {
      const ix = yield* Ix.Interaction;
      const value = Option.getOrElse(server, () => invocationGuildId(ix));
      if (!value) return;
      const reads = { ...base, requireAccess: (id: string) => requireAccess(base, id, policy) };
      if (isDiscordSnowflakeId(value)) {
        if (needsIdAccess(ix, policy, Option.isSome(server))) yield* reads.requireAccess(value);
        return yield* decodeWorkflowWorkspaceId(value);
      }
      const selected = yield* resolveServer(reads, undefined, value);
      if (!selected || !isDiscordSnowflakeId(selected.id)) return;
      return yield* decodeWorkflowWorkspaceId(selected.id);
    }),
  ),
);
export type ServerResolver = Effect.Success<typeof makeServerResolver>;
type ServerOption = { optionValueOptional(name: "server"): Option.Option<string> };
export const beginServerCommand = Effect.fn("beginServerCommand")(function* (
  command: ServerOption,
  resolve: ServerResolver,
) {
  const response = yield* deferEphemeralReply;
  const workspaceId = yield* resolve(command.optionValueOptional("server"), "manage").pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (!workspaceId) {
    yield* response.editReply({ payload: { content: denied } });
    return;
  }
  return { response, workspaceId };
});
export const beginUserLookup = Effect.fn("beginUserLookup")(function* (
  command: ServerOption & {
    optionUserValueOptional(name: "user"): Parameters<typeof resolveTargetUserIdentity>[0];
  },
  resolve: ServerResolver,
) {
  const response = yield* deferEphemeralReply;
  const ix = yield* Ix.Interaction;
  const user = commandOption(ix, "user");
  const caller = yield* Interaction.user();
  const targetUser = yield* resolveTargetUserIdentity(command.optionUserValueOptional("user"));
  const workspaceId = yield* resolve(
    command.optionValueOptional("server"),
    userPolicy(targetUser.id, caller.id),
  ).pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (!workspaceId || (user !== undefined && targetUser.id !== user)) {
    yield* response.editReply({ payload: { content: denied } });
    return;
  }
  return { response, workspaceId, targetUser };
});
