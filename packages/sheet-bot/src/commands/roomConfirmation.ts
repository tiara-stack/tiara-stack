import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { MessageFlags } from "discord-api-types/v10";
import { WorkspaceId } from "sheet-workflow-contracts";
import type { checkinServices } from "./room";
import { Schema, Cache, Clock, Duration, Effect, Equal, Option, Ref } from "effect";
import { roomValue } from "./context";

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

export const resolveReviewRoom = (
  deps: Pick<Effect.Success<typeof checkinServices>, "resolve"> & {
    rooms: (id: string) => Effect.Effect<readonly Room[], unknown>;
  },
  request: { server: unknown; room: unknown },
) =>
  Effect.gen(function* () {
    const ix = yield* Ix.Interaction;
    const server = yield* deps.resolve(request.server);
    if (!server) return;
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
  publicConfirmation?: (input: Input, ix: typeof Ix.Interaction.Service) => boolean;
  send: (input: Input) => Effect.Effect<unknown, unknown, R>;
}) =>
  Effect.gen(function* () {
    type Pending = {
      caller: string;
      request: Request;
      target: { readonly input: Input };
      claimed: Ref.Ref<boolean>;
      expires: number;
    };
    const pending = yield* Cache.make<string, Pending>({
      capacity: 2048,
      timeToLive: reviewLifetime,
      lookup: () => Effect.die("Unknown review"),
    });
    const save = (id: string, user: string, request: Request, target: Pending["target"]) =>
      Effect.gen(function* () {
        yield* Cache.set(pending, id, {
          caller: user,
          request,
          target,
          claimed: yield* Ref.make(false),
          expires: (yield* Clock.currentTimeMillis) + Duration.toMillis(reviewLifetime),
        });
      });
    const claim = (id: string) =>
      Effect.gen(function* () {
        if (!id.startsWith(options.prefix)) return;
        const match = /^(confirm|cancel):(\d+)$/.exec(id.slice(options.prefix.length));
        if (!match?.[2]) return;
        const entry = Option.getOrUndefined(yield* Cache.getOption(pending, match[2]));
        if (!entry || entry.caller !== caller(yield* Ix.Interaction)) return;
        if (yield* Ref.getAndSet(entry.claimed, true)) return;
        return { entry, action: match[1] };
      });
    const select = Effect.gen(function* () {
      const response = yield* InteractionResponse;
      const claimed = yield* claim((yield* Ix.MessageComponentData).custom_id);
      const publish =
        claimed?.action === "confirm" &&
        options.publicConfirmation?.(claimed.entry.target.input, yield* Ix.Interaction);
      yield* response.deferReply(publish ? {} : { flags: MessageFlags.Ephemeral });
      if (!claimed || (options.publicConfirmation && claimed.action === "confirm" && !publish))
        return yield* reply(`This review is unavailable or expired. Run ${options.command} again.`);
      const { entry, action } = claimed;
      if (action === "cancel") return yield* reply(options.cancelled);
      const current = yield* options.resolve(entry.request);
      if (!Equal.equals(current, entry.target) || (yield* Clock.currentTimeMillis) >= entry.expires)
        return yield* reply(options.retry);
      yield* options.send(entry.target.input);
    });
    return { save, select };
  });
