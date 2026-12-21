import { Ix } from "dfx";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ButtonStyle, ComponentType, MessageFlags } from "discord-api-types/v10";
import { Cache, Clock, Duration, Effect, Equal, Option, Predicate, Ref, Schema } from "effect";
import { WorkspaceId, type KickReview, type MembersKickInput } from "sheet-workflow-contracts";
import { roomValue } from "./context";
import type { checkinServices } from "./room";

type Request = {
  server: unknown;
  room: unknown;
  hour: number | undefined;
};
type Dependencies<R> = Pick<Effect.Success<typeof checkinServices>, "resolve"> & {
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  review: (
    target: { workspaceId: WorkspaceId; conversationId: string },
    hour: number | undefined,
  ) => Effect.Effect<KickReview | "missingRole" | "tooEarly" | undefined, unknown, Ix.Interaction>;
  send: (input: Omit<MembersKickInput, "responseReference">) => Effect.Effect<unknown, unknown, R>;
};
const reviewLifetime = Duration.minutes(5);
const prefix = "kick-review:";
const retry =
  "Check monitor access, the running room and the schedule, then review /kick manual again.";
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

export const makeKickHandler = <R>(deps: Dependencies<R>) =>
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
        const label =
          server.name + " (" + server.id + ") · " + room.name + " (<#" + room.conversationId + ">)";
        if (!room.roleId)
          return { notice: label + " · No lockdown role configured. No roles removed." };
        const target = { workspaceId, conversationId: room.conversationId };
        const reviewed = yield* deps.review(target, request.hour);
        if (!reviewed) return;
        if (reviewed === "tooEarly")
          return { notice: "Cleanup is unavailable until the next hour. No roles removed." };
        if (reviewed === "missingRole")
          return { notice: label + " · No lockdown role configured. No roles removed." };
        if (
          reviewed.roleId !== room.roleId ||
          reviewed.room !== room.name ||
          (request.hour !== undefined && request.hour !== reviewed.hour)
        )
          return;
        const summary = label + " · hour " + reviewed.hour + " · <@&" + reviewed.roleId + ">";
        if (!reviewed.memberIds.length)
          return { notice: summary + " · No members to remove. No roles changed." };
        return {
          label: summary,
          key: roomValue(server, room),
          input: {
            ...target,
            reviewed,
            ...(request.hour === undefined ? {} : { hour: request.hour }),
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
      lookup: () => Effect.die("Unknown cleanup"),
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

        if (!user || (hour !== undefined && !Predicate.isNumber(hour))) return yield* reply(retry);
        const request = { server: read("server"), room: read("room"), hour };
        const target = yield* resolve(request);
        if (!target) return yield* reply(retry);
        if (target.notice !== undefined) return yield* reply(target.notice);
        const members = target.input.reviewed.memberIds.map((id) => "<@" + id + ">").join(" ");
        const content =
          "Remove lockdown role? " +
          target.label +
          " · " +
          members +
          " · Confirm within five minutes.";
        const ids = target.input.reviewed.memberIds;
        const attachment =
          content.length > 2000
            ? new File([ids.join("\n")], "lockdown-members.txt", { type: "text/plain" })
            : undefined;
        yield* Cache.set(pending, ix.id, {
          caller: user,
          request,
          target,
          claimed: yield* Ref.make(false),
          expires: (yield* Clock.currentTimeMillis) + Duration.toMillis(reviewLifetime),
        });
        const payload: Parameters<typeof response.editReply>[0]["payload"] = {
          content: attachment
            ? `Remove lockdown role? ${target.label} · Review ${ids.length} members in lockdown-members.txt. Confirm within five minutes.`
            : content,
          allowed_mentions: { parse: [] },
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.Button,
                  style: ButtonStyle.Danger,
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
        };
        yield* attachment
          ? response.editReplyWithFiles([attachment], { payload })
          : response.editReply({ payload });
      });
    const claim = (id: string) =>
      Effect.gen(function* () {
        const match = /^kick-review:(confirm|cancel):(\d+)$/.exec(id);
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
        return yield* reply("This review is unavailable or expired. Run /kick manual again.");
      const { entry, action } = claimed;
      if (action === "cancel") return yield* reply("Cancelled. No roles removed.");
      const current = yield* resolve(entry.request);
      if (
        !current ||
        current.notice !== undefined ||
        !Equal.equals(current, entry.target) ||
        (yield* Clock.currentTimeMillis) >= entry.expires
      )
        return yield* reply(retry);
      yield* deps.send(current.input);
    });
    return { submit, select, prefix };
  });
