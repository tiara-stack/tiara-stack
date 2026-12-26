import { Ix } from "dfx";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Option, Predicate } from "effect";
import { type WorkspaceId, type KickReview, type MembersKickInput } from "sheet-workflow-contracts";
import { roomValue } from "./context";
import type { checkinServices } from "./room";

import {
  beginRoomReview,
  reply,
  type Room,
  resolveReviewRoom,
  makeRoomConfirmation,
} from "./roomConfirmation";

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
const prefix = "kick-review:";
const retry =
  "Check monitor access, the running room and the schedule, then review /kick manual again.";
const resolveCleanup =
  <R>(deps: Dependencies<R>) =>
  (request: Request) =>
    Effect.gen(function* () {
      const resolved = yield* resolveReviewRoom(deps, request);
      if (!resolved) return;
      const { server, workspaceId, room } = resolved;
      return yield* reviewRoom(deps, request, server, workspaceId, room);
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch(() => Effect.succeed(undefined)),
    );

const matchesCleanup = (reviewed: KickReview, room: Room, hour: number | undefined) =>
  reviewed.roleId === room.roleId &&
  reviewed.room === room.name &&
  (hour === undefined || hour === reviewed.hour);

const reviewRoom = <R>(
  deps: Dependencies<R>,
  request: Request,
  server: Parameters<typeof roomValue>[0],
  workspaceId: WorkspaceId,
  room: Room,
) =>
  Effect.gen(function* () {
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
    if (!matchesCleanup(reviewed, room, request.hour)) return;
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
  });
export const makeKickHandler = <R>(deps: Dependencies<R>) =>
  Effect.gen(function* () {
    const resolve = resolveCleanup(deps);
    const { save, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/kick manual",
      cancelled: "Cancelled. No roles removed.",
      retry,
      resolve,
      send: deps.send,
    });
    const submit = Effect.fn("kick.review")(function* (command: {
      optionValueOptional: (name: keyof Request) => Option.Option<unknown>;
    }) {
      const { response, ix, user } = yield* beginRoomReview;
      const hour = Option.getOrUndefined(command.optionValueOptional("hour"));

      if (!user || (hour !== undefined && !Predicate.isNumber(hour))) return yield* reply(retry);
      const request = {
        server: Option.getOrUndefined(command.optionValueOptional("server")),
        room: Option.getOrUndefined(command.optionValueOptional("room")),
        hour,
      };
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
      yield* save(ix.id, user, request, target);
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
    return { submit, select, prefix };
  });
