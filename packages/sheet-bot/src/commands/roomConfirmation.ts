import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ButtonStyle, ComponentType, MessageFlags } from "discord-api-types/v10";
import { WorkspaceId } from "sheet-workflow-contracts";
import { Schema, Cache, Clock, Duration, Effect, Equal, Match, Option, Ref } from "effect";
import { denied, roomValue } from "./context";

export const reviewButtons = (prefix: string, id: string) => ({
  type: ComponentType.ActionRow as const,
  components: [
    {
      type: ComponentType.Button as const,
      style: ButtonStyle.Primary as const,
      label: "Confirm",
      custom_id: prefix + "confirm:" + id,
    },
    {
      type: ComponentType.Button as const,
      style: ButtonStyle.Secondary as const,
      label: "Cancel",
      custom_id: prefix + "cancel:" + id,
    },
  ],
});

const parseAction = (prefix: string, id: string) => {
  if (!id.startsWith(prefix)) return;
  const match = /^(confirm|cancel):(\d+)$/.exec(id.slice(prefix.length));
  if (match?.[2]) return { id: match[2], action: match[1] };
};

const reviewLifetime = Duration.minutes(5);
const caller = (ix: typeof Ix.Interaction.Service) => ix.member?.user.id ?? ix.user?.id;
export const reply = (content: string) =>
  Effect.flatMap(InteractionResponse, (r) => r.editReply({ payload: { content } }));

export type Room = Parameters<typeof roomValue>[1];
const selectRoom = (
  rows: readonly Room[],
  server: Parameters<typeof roomValue>[0],
  selection: unknown,
  localChannel: string | undefined,
) => {
  const matches = rows.filter(
    (row) =>
      row.workspaceId === server.id &&
      row.running &&
      (selection === undefined
        ? row.conversationId === localChannel
        : roomValue(server, row) === selection),
  );
  const room = matches[0];
  if (matches.length !== 1 || !room?.name?.trim()) return;
  return room;
};

export const beginRoomReview = Effect.gen(function* () {
  const response = yield* InteractionResponse;
  yield* response.deferReply({ flags: MessageFlags.Ephemeral });
  const ix = yield* Ix.Interaction;
  return { response, ix, user: caller(ix) };
});

const accessFailure = (error: unknown) =>
  Match.value(error).pipe(
    Match.when(denied, () => true),
    Match.when({ _tag: "WorkflowInvocationUnauthorized" }, () => true),
    Match.when({ _tag: "AuthorizationRevoked" }, () => true),
    Match.when({ _tag: "Declared", error: { _tag: "AuthorizationRevoked" } }, () => true),
    Match.orElse(() => false),
  );

// Undefined means access was never established or was revoked. Null means
// the authorized caller needs to correct the target or retry the operation.
export const reviewWithAccess = <A, T>(
  access: Effect.Effect<A | undefined, unknown, Ix.Interaction>,
  review: (
    authorized: A,
    deadline: number,
  ) => Effect.Effect<T | undefined, unknown, Ix.Interaction>,
) =>
  Effect.gen(function* () {
    if (!caller(yield* Ix.Interaction)) return;
    const deadline = (yield* Clock.currentTimeMillis) + 30_000;
    const authorized = yield* access.pipe(Effect.timeout("30 seconds"));
    if (!authorized) return;
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return null;
    return yield* review(authorized, deadline).pipe(
      Effect.timeout(remaining),
      Effect.map((target) => target ?? null),
      Effect.catch((error) => Effect.succeed(accessFailure(error) ? undefined : null)),
    );
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

export const rejectReview = (target: null | undefined, retry: string) =>
  reply(target === undefined ? denied : retry);

export const resolveReviewRoom = (
  server: Parameters<typeof roomValue>[0],
  deps: {
    rooms: (id: string) => Effect.Effect<readonly Room[], unknown>;
  },
  request: { server: unknown; room: unknown },
) =>
  Effect.gen(function* () {
    const ix = yield* Ix.Interaction;
    const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(server.id);
    const local = (ix.guild_id ?? ix.guild?.id) === server.id;
    const room = selectRoom(
      yield* deps.rooms(server.id),
      server,
      request.room,
      local ? ix.channel_id : undefined,
    );
    if (!room) return;
    return { server, workspaceId, room, local, ix };
  });

export const makeRoomConfirmation = <Request, Input, R>(options: {
  prefix: string;
  command: string;
  cancelled: string;
  retry: string;
  resolve: (request: Request) => Effect.Effect<unknown, unknown, Ix.Interaction>;
  matchesLocation?: (input: Input, ix: typeof Ix.Interaction.Service) => boolean;
  send: (input: Input) => Effect.Effect<unknown, unknown, R>;
}) =>
  Effect.gen(function* () {
    type Pending = {
      caller: string;
      request: Request;
      target: { readonly input: Input };
      claimed: Ref.Ref<boolean>;
      delivered: boolean;
      expires: number;
    };
    const pending = yield* Cache.make<string, Pending>({
      capacity: 2048,
      timeToLive: reviewLifetime,
      lookup: () => Effect.die("Unknown review"),
    });
    const deliver = (
      id: string,
      user: string,
      request: Request,
      target: Pending["target"],
      sendReview: Effect.Effect<unknown, unknown>,
    ) =>
      Effect.gen(function* () {
        const entry: Pending = {
          caller: user,
          request,
          target,
          delivered: false,
          claimed: yield* Ref.make(false),
          expires: (yield* Clock.currentTimeMillis) + Duration.toMillis(reviewLifetime),
        };
        yield* Cache.set(pending, id, entry);
        yield* sendReview;
        // Eviction, expiry or replacement detaches this exact reservation.
        entry.delivered = true;
      });
    const claim = (id: string) =>
      Effect.gen(function* () {
        const match = parseAction(options.prefix, id);
        if (!match) return;
        const entry = Option.getOrUndefined(yield* Cache.getOption(pending, match.id));
        const ix = yield* Ix.Interaction;
        if (!entry || entry.caller !== caller(ix)) return;
        if (options.matchesLocation && !options.matchesLocation(entry.target.input, ix)) return;
        if (!entry.delivered && match.action === "confirm") return;
        if (yield* Ref.getAndSet(entry.claimed, true)) return;
        return { entry, action: match.action };
      });
    const rejection = (entry: Pending) =>
      Effect.gen(function* () {
        const current = yield* options.resolve(entry.request);
        if (current === undefined) return denied;
        if (
          !Equal.equals(current, entry.target) ||
          (yield* Clock.currentTimeMillis) >= entry.expires
        )
          return options.retry;
      });
    const select = Effect.gen(function* () {
      const response = yield* InteractionResponse;
      const claimed = yield* claim((yield* Ix.MessageComponentData).custom_id);
      yield* response.deferReply({ flags: MessageFlags.Ephemeral });
      if (!claimed)
        return yield* reply(`This review is unavailable or expired. Run ${options.command} again.`);
      const { entry, action } = claimed;
      if (action === "cancel") return yield* reply(options.cancelled);
      const reason = yield* rejection(entry);
      if (reason !== undefined) return yield* reply(reason);
      yield* options.send(entry.target.input);
    });
    return { deliver, select };
  });
