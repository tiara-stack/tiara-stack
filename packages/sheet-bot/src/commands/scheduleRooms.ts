import { Discord, Ix } from "dfx";
import { ComponentType, MessageFlags, InteractionType } from "discord-api-types/v10";
import { makeButton, makeMessageComponent, InteractionResponse } from "dfx-discord-utils/utils";
import { Cache, Cause, Exit, Match, Predicate, Option, Ref, Effect, Schema } from "effect";
import { WorkspaceId } from "sheet-workflow-contracts/values";
import { Interaction } from "dfx-discord-utils";
import { ScheduleRoomQuery } from "sheet-workflow-contracts";
import { SheetWorkflowHttpRequestContext } from "../services";
import { terminalRunFromSubscription } from "../utils/workflowObservation";
import { SheetZeroClient, SheetWorkflowHttpClient } from "../services";
import { resolveGuildId } from "../utils/commandHelpers";
import { loadInteractionWorkspaceCapabilities } from "./sheet";

type Room = {
  workspaceId: string;
  conversationId: string | null;
  name: string | null;
  running: boolean | null;
};
type Target = { workspaceId: WorkspaceId; conversationName?: string };
type Params = typeof ScheduleRoomQuery.Type;
export type LookupDeps<P extends Params, R, A> = {
  authorize: (server: string) => Effect.Effect<boolean, unknown, A>;
  conversations: (
    server: string,
    params: P,
  ) => Effect.Effect<readonly Room[], unknown, Ix.Interaction>;
  deliver: (input: P & Required<Target>) => Effect.Effect<unknown, unknown, R>;
};
export const scheduleRooms = (
  workspaceId: string,
  rows: readonly Room[],
  names: readonly string[],
) => {
  return [...names].flatMap((name): Room[] => {
    const mapped = rows.filter(
      (r) => r.workspaceId === workspaceId && r.running && r.name?.trim() === name,
    );
    return mapped.length ? mapped : [{ workspaceId, conversationId: null, name, running: false }];
  });
};
const missingSchedule = { _tag: "MissingSchedule" } as const;
export const lookupReads = Effect.gen(function* () {
  const workflow = yield* SheetWorkflowHttpClient;
  const zero = yield* SheetZeroClient;
  return {
    authorize: (server: string) =>
      loadInteractionWorkspaceCapabilities(
        workflow,
        zero.observeAuthorizationLoadWorkspaceCapabilities,
        server,
      ).pipe(
        Effect.map(
          (result) => result.workspaceId === server && result.capabilities.includes("monitor"),
        ),
      ),

    conversations: (server: string, params: Params) =>
      SheetWorkflowHttpRequestContext.asInteractionUser(() =>
        Effect.gen(function* () {
          const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(server);
          const query = yield* Schema.decodeUnknownEffect(ScheduleRoomQuery)(params);
          const ref = yield* workflow.enqueueSchedulesLoadRooms({ workspaceId, query });
          const user = yield* Interaction.user();
          const { result } = yield* terminalRunFromSubscription(() =>
            zero.observeSchedulesLoadRooms(user.id, ref),
          );
          const rooms = yield* Match.value(result).pipe(
            Match.when(
              {
                _tag: "Failure",
                failure: { _tag: "Declared", error: { _tag: "ConfigurationMissing" } },
              },
              () => Effect.fail(missingSchedule),
            ),
            Match.when({ _tag: "Success" }, ({ value }) =>
              value.workspaceId === workspaceId
                ? Effect.succeed(value.rooms)
                : Effect.fail(new Error("Unavailable room selection")),
            ),
            Match.orElse(() => Effect.fail(new Error("Unavailable room selection"))),
          );
          return scheduleRooms(
            workspaceId,
            yield* zero.getWorkspaceConversations(workspaceId),
            rooms,
          );
        }).pipe(Effect.timeout("30 seconds")),
      )(),
  };
});
type Choice = { label: string; value: string } & ({ room: Room } | { page: number });
type Pending<P> = {
  caller: string;
  request: P & Target;
  page: number;
  choices: readonly Choice[];
  claimed: Ref.Ref<boolean>;
};

const lookupCaller = (ix: Discord.APIInteraction) => ix.member?.user?.id ?? ix.user?.id;
const denied = "I couldn’t access that selection. Check your selection or permissions.";

// Only explicit Discord rejections prove the edit did not publish. A timeout,
// transport failure or unreadable response can follow a successful edit.
const rejectionStatus = Schema.is(Schema.Literals([400, 401, 403, 404, 405, 413, 415, 422, 429]));
const rejectedPageEdit = (error: unknown) =>
  (Predicate.isTagged(error, "ErrorResponse") ||
    Predicate.isTagged(error, "RatelimitedResponse")) &&
  Predicate.hasProperty(error, "response") &&
  Predicate.hasProperty(error.response, "status") &&
  rejectionStatus(error.response.status);

const settlePage =
  <P>(
    pending: Cache.Cache<string, Pending<P>>,
    id: string,
    replacement: Pending<P>,
    previous?: Pending<P>,
  ) =>
  (exit: Exit.Exit<unknown, unknown>) => {
    if (
      Exit.isFailure(exit) &&
      Option.exists(Cause.findErrorOption(exit.cause), rejectedPageEdit)
    ) {
      return previous ? Ref.set(previous.claimed, false) : Effect.void;
    }
    // The old picker stays claimed. Only a potentially visible replacement can be used.
    return Cache.set(pending, id, replacement);
  };

const roomPage = (rows: readonly Room[], target: number, id: string) => {
  // Reserve two of Discord's 25 options for navigation on multi-page menus.
  const size = rows.length > 25 ? 23 : 25;
  const count = Math.ceil(rows.length / size);
  const page = Math.min(target, count - 1);
  const start = page * size;
  const choices: Choice[] = rows.slice(start, start + size).map((room, i) => ({
    room,
    label: (room.name ?? "")
      .trim()
      .slice(0, 100)
      .replace(/[\uD800-\uDBFF]$/u, ""),
    value: id + ":" + i,
  }));
  if (page > 0) choices.push({ label: "Previous page", value: id + ":previous", page: page - 1 });
  if (page + 1 < count) choices.push({ label: "Next page", value: id + ":next", page: page + 1 });
  return { page, count, choices };
};

const roomOption = (option: Choice) => {
  const { label, value } = option;
  if ("room" in option && option.room.running && option.room.conversationId)
    return { label, value, description: `Running channel ID ${option.room.conversationId}` };
  return { label, value };
};
const lookupDescription = (params: Params) =>
  Match.value(params).pipe(
    Match.when({ day: Match.number }, ({ day }) => `Day ${day} screenshot`),
    Match.orElse(({ startHour, finishHour }) => `fillers for hours ${startHour}–${finishHour}`),
  );

const resolveRoom = (
  rows: readonly Room[],
  request: Target,
  channel: string | undefined,
  choice?: Choice,
) => {
  if (choice && "page" in choice) return;
  if (choice) {
    // The schedule is keyed by name and day, but multiple channels can map to it.
    const current = rows.find(
      (row) =>
        row.conversationId === choice.room.conversationId &&
        row.name?.trim() === choice.room.name?.trim(),
    );
    const selected = choice.room.name?.trim();
    return current?.name?.trim() === selected ? selected : undefined;
  }
  const name = request.conversationName;
  const matches = rows.filter((r) =>
    name === undefined ? r.running && r.conversationId === channel : r.name?.trim() === name,
  );
  if (name !== undefined && matches.length) return name;
  const room = matches.length === 1 ? matches[0] : undefined;
  return room?.name?.trim();
};

export const makeRoomHandler = <P extends Params, K extends string, R, A>(
  deps: LookupDeps<P, R, A>,
  commandName: string,
  parse: (read: (name: K) => number) => Effect.Effect<P, unknown>,
) =>
  Effect.gen(function* () {
    const prefix = commandName + "-room:";
    type Request = P & Target;
    const pending = yield* Cache.make<string, Pending<P>>({
      capacity: 2048,
      timeToLive: "10 minutes",
      lookup: () => Effect.die("Unknown room picker"),
    });
    const showPage = Effect.fn("room.showPage")(function* (
      request: Request,
      caller: string,
      rows: readonly Room[],
      previous?: Pending<P>,
      choice?: Choice,
    ) {
      const response = yield* InteractionResponse;
      const ix = yield* Ix.Interaction;
      const { workspaceId } = request;
      const custom_id = prefix + ix.id;
      const navigating = choice && "page" in choice;
      const { page, count, choices } = roomPage(
        rows,
        navigating ? choice.page : (previous?.page ?? 0),
        ix.id,
      );
      const stale = !navigating && (choice !== undefined || request.conversationName !== undefined);
      const replacement = {
        caller,
        request,
        page,
        choices,
        claimed: yield* Ref.make(false),
      };
      yield* response
        .editReply({
          payload: {
            content: `${stale ? "That room selection is no longer valid. " : ""}Choose a room to complete your private ${lookupDescription(request)} lookup immediately in server ${workspaceId}.${count > 1 ? ` Page ${page + 1} of ${count}.` : ""}`,
            components: [
              {
                type: ComponentType.ActionRow,
                components: [
                  {
                    type: ComponentType.StringSelect,
                    custom_id,
                    options: choices.map(roomOption),
                  },
                ],
              },
            ],
          },
        })
        .pipe(Effect.onExit(settlePage(pending, custom_id, replacement, previous)));
    });
    const availableRooms = (request: Request, entry?: Pending<P>) =>
      Effect.gen(function* () {
        const { workspaceId } = request;
        if (!(yield* deps.authorize(workspaceId))) return;
        const rows = (yield* deps.conversations(workspaceId, request)).filter(
          (r) => r.workspaceId === workspaceId && r.name?.trim(),
        );
        // A failed read leaves the menu usable. Only one successful reader can
        // advance the page or enqueue, even if the enqueue outcome is unknown.
        if (entry && rows.length && (yield* Ref.getAndSet(entry.claimed, true))) return;
        return rows;
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(error === missingSchedule ? missingSchedule : undefined),
        ),
      );
    const handle = Effect.fn("room.lookup")(function* (
      request?: Request,
      choice?: Choice,
      entry?: Pending<P>,
    ) {
      const response = yield* InteractionResponse;
      const ix = yield* Ix.Interaction;
      const caller = lookupCaller(ix);
      const reject = () => response.editReply({ payload: { content: denied } });
      if (!caller || !request) return yield* reject();
      const { workspaceId } = request;
      const rows = yield* availableRooms(request, entry);
      if (!rows) return yield* reject();
      if ("_tag" in rows)
        return yield* response.editReply({
          payload: {
            content:
              "No active schedule is configured for this server. Ask a manager to configure the sheet.",
          },
        });
      const name = resolveRoom(
        rows,
        request,
        ix.guild_id === workspaceId ? ix.channel?.id : undefined,
        choice,
      );
      if (name) return yield* deps.deliver({ ...request, conversationName: name });
      if (!rows.length)
        return yield* response.editReply({
          payload: {
            content: `No scheduled rooms are available. Check the server and try /${commandName} again.`,
          },
        });
      yield* showPage(request, caller, rows, entry, choice);
    });
    const select = Effect.gen(function* () {
      const response = yield* InteractionResponse;
      yield* response.deferReply({ flags: MessageFlags.Ephemeral });
      const ix = yield* Ix.Interaction;
      const data = yield* Ix.MessageComponentData;
      const entry = Option.getOrUndefined(yield* Cache.getOption(pending, data.custom_id));
      if (!entry || entry.caller !== lookupCaller(ix)) return yield* handle();
      const value = Match.value(data).pipe(
        Match.when({ component_type: ComponentType.StringSelect }, (d) =>
          d.values.length === 1 ? d.values[0] : undefined,
        ),
        Match.orElse(() => undefined),
      );
      const choice = entry.choices.find((c) => c.value === value);
      if (!choice || (yield* Ref.get(entry.claimed))) return yield* handle();
      return yield* handle(entry.request, choice, entry);
    });
    return {
      submit: (command: {
        optionValue(name: K): number;
        optionValueOptional(name: "server" | "room"): Option.Option<string>;
      }) =>
        Effect.gen(function* () {
          const response = yield* InteractionResponse;
          yield* response.deferReply({ flags: MessageFlags.Ephemeral });
          const request = yield* Effect.gen(function* () {
            const ix = yield* Ix.Interaction;
            const server = yield* resolveGuildId(
              Option.orElse(command.optionValueOptional("server"), () =>
                Option.fromNullishOr(ix.guild_id),
              ),
            );
            const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(server);
            const params = yield* parse((name) => command.optionValue(name));
            const conversationName = Option.getOrUndefined(
              command.optionValueOptional("room"),
            )?.trim();
            return conversationName === undefined
              ? { ...params, workspaceId }
              : { ...params, workspaceId, conversationName };
          }).pipe(Effect.catch(() => Effect.succeed(undefined)));
          yield* handle(request);
        }),
      select,
      prefix,
    };
  });

export const makeRoomPicker = <R, E>(handler: {
  prefix: string;
  select: Effect.Effect<unknown, E, R>;
}) =>
  Effect.gen(function* () {
    const component = yield* makeButton({ custom_id: handler.prefix }, handler.select);
    return Ix.messageComponent(
      Ix.idStartsWith(handler.prefix),
      makeMessageComponent(component.data, component.handler).handle,
    );
  });

export const makeRoomAutocomplete = (name: "screenshot" | "fillers") =>
  Effect.gen(function* () {
    const reads = yield* lookupReads;
    const choices = Effect.gen(function* () {
      const ix = yield* Ix.Interaction;
      if (ix.type !== InteractionType.ApplicationCommandAutocomplete) return [];
      const option = (key: string) => {
        const field = ix.data.options?.find((o) => o.name === key);
        return field && "value" in field ? field.value : undefined;
      };
      const server = yield* Schema.decodeUnknownEffect(WorkspaceId)(
        option("server") ?? ix.guild_id,
      );
      const params = yield* Schema.decodeUnknownEffect(ScheduleRoomQuery)(
        {
          screenshot: () => ({ day: option("day") }),
          fillers: () => ({ startHour: option("start_hour"), finishHour: option("end_hour") }),
        }[name](),
      );
      if (!(yield* reads.authorize(server))) return [];
      const rows = yield* reads.conversations(server, params);
      const query = String(yield* Ix.focusedOptionValue)
        .trim()
        .toLowerCase();
      return [...new Set(rows.map((row) => row.name?.trim()).filter(Predicate.isString))]
        .filter((room) => room.length <= 100 && room.toLowerCase().includes(query))
        .slice(0, 25)
        .map((room) => ({ name: room, value: room }));
    }).pipe(
      Effect.timeout("2 seconds"),
      Effect.catchCause(() => Effect.succeed([])),
    );
    return Ix.autocomplete(
      Ix.option(name, "room"),
      Effect.map(choices, (choices) =>
        Ix.response({
          type: Discord.InteractionCallbackTypes.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
          data: { choices },
        }),
      ),
    );
  });
