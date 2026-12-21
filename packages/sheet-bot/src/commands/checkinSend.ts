import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ButtonStyle, ComponentType, MessageFlags } from "discord-api-types/v10";
import { Cache, Clock, Duration, Effect, Equal, Option, Predicate, Ref, Schema } from "effect";
import { WorkspaceId, type CheckinReview, type CheckinsOpenInput } from "sheet-workflow-contracts";
import { roomValue } from "./context";
import type { checkinServices } from "./room";

type Request = {
  server: unknown;
  room: unknown;
  hour: number | undefined;
  template: string | undefined;
};
type Dependencies<R> = Pick<Effect.Success<typeof checkinServices>, "resolve" | "channels"> & {
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  review: (
    server: WorkspaceId,
    room: string,
    hour: number | undefined,
  ) => Effect.Effect<CheckinReview, unknown, Ix.Interaction>;
  send: (input: Omit<CheckinsOpenInput, "responseReference">) => Effect.Effect<unknown, unknown, R>;
};
const reviewLifetime = Duration.minutes(5);
const prefix = "checkin-send:";
const retry =
  "Check monitor access, the running room and check-in settings, then review /checkin send again.";
const caller = (ix: typeof Ix.Interaction.Service) => ix.member?.user.id ?? ix.user?.id;
const reply = (content: string) =>
  Effect.flatMap(InteractionResponse, (r) => r.editReply({ payload: { content } }));

type Room = Parameters<typeof roomValue>[1];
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

const destinationFor = (room: Room, channels: readonly { id: string; name: string }[]) => {
  if (!channels.some((c) => c.id === room.conversationId)) return;
  const destination = room.checkinConversationId ?? room.conversationId;
  return channels.find((c) => c.id === destination);
};

const overrides = ({ hour, template }: Request) => ({
  ...(hour === undefined ? {} : { hour }),
  ...(template === undefined ? {} : { template }),
});

const matchesReview = (room: Room, destination: string, reviewed: CheckinReview) =>
  reviewed.room === room.name?.trim() &&
  reviewed.runningConversationId === room.conversationId &&
  reviewed.checkinConversationId === destination;

export const makeSendHandler = <R>(deps: Dependencies<R>) =>
  Effect.gen(function* () {
    const resolve = (request: Request) =>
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
        const channel = destinationFor(room, yield* deps.channels(server.id));
        if (!channel) return;
        const destination = channel.id;
        const reviewed = yield* deps.review(workspaceId, room.conversationId, request.hour);
        if (!matchesReview(room, destination, reviewed)) return;
        return {
          local: local && destination === ix.channel_id,
          label: `${server.name} · ${reviewed.room} · hour ${reviewed.hour} → #${channel.name} (${destination})`,
          key: roomValue(server, room),
          input: {
            workspaceId,
            conversationId: room.conversationId,
            reviewed,
            ...overrides(request),
          },
        };
      }).pipe(
        Effect.timeout("30 seconds"),
        Effect.catch(() => Effect.succeed(undefined)),
      );
    type Pending = {
      caller: string;
      request: Request;
      target: NonNullable<Effect.Success<ReturnType<typeof resolve>>>;
      claimed: Ref.Ref<boolean>;
      expires: number;
    };
    const pending = yield* Cache.make<string, Pending>({
      capacity: 2048,
      timeToLive: reviewLifetime,
      lookup: () => Effect.die("Unknown check-in"),
    });
    const submit = (command: {
      optionValueOptional: (name: keyof Request) => Option.Option<unknown>;
    }) =>
      Effect.gen(function* () {
        const response = yield* InteractionResponse;
        yield* response.deferReply({ flags: MessageFlags.Ephemeral });
        const ix = yield* Ix.Interaction;
        const user = caller(ix);
        const read = (key: keyof Request) =>
          Option.getOrUndefined(command.optionValueOptional(key));
        const hour = read("hour");
        const template = read("template");
        if (
          !user ||
          (hour !== undefined && !Predicate.isNumber(hour)) ||
          (template !== undefined && !Predicate.isString(template))
        )
          return yield* reply(retry);
        const request = { server: read("server"), room: read("room"), hour, template };
        const target = yield* resolve(request);
        if (!target) return yield* reply(retry);
        if (target.local) return yield* deps.send(target.input);
        yield* Cache.set(pending, ix.id, {
          caller: user,
          request,
          target,
          claimed: yield* Ref.make(false),
          expires: (yield* Clock.currentTimeMillis) + Duration.toMillis(reviewLifetime),
        });
        yield* response.editReply({
          payload: {
            content: `Send check-in to ${target.label}? Confirm within five minutes.`,
            components: [
              {
                type: ComponentType.ActionRow,
                components: [
                  {
                    type: ComponentType.Button,
                    style: ButtonStyle.Primary,
                    label: "Confirm",
                    custom_id: prefix + "confirm:" + ix.id,
                  },
                  {
                    type: ComponentType.Button,
                    style: ButtonStyle.Secondary,
                    label: "Cancel",
                    custom_id: prefix + "cancel:" + ix.id,
                  },
                ],
              },
            ],
          },
        });
      });
    const claim = (id: string) =>
      Effect.gen(function* () {
        const match = /^checkin-send:(confirm|cancel):(\d+)$/.exec(id);
        if (!match) return;
        const [, action, key] = match;
        if (!key) return;
        const entry = Option.getOrUndefined(yield* Cache.getOption(pending, key));
        if (!entry || entry.caller !== caller(yield* Ix.Interaction)) return;
        if (yield* Ref.getAndSet(entry.claimed, true)) return;
        return { entry, action };
      });
    const select = Effect.gen(function* () {
      const response = yield* InteractionResponse;
      yield* response.deferReply({ flags: MessageFlags.Ephemeral });
      const data = yield* Ix.MessageComponentData;
      const claimed = yield* claim(data.custom_id);
      if (!claimed)
        return yield* reply("This review is unavailable or expired. Run /checkin send again.");
      const { entry, action } = claimed;
      if (action === "cancel") return yield* reply("Cancelled. No check-in sent.");
      const current = yield* resolve(entry.request);
      if (
        !current ||
        !Equal.equals(current, entry.target) ||
        (yield* Clock.currentTimeMillis) >= entry.expires
      )
        return yield* reply(retry);
      yield* deps.send(current.input);
    });
    return { submit, select, prefix };
  });
