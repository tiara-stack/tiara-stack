import { Ix } from "dfx";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Option, Predicate } from "effect";
import {
  type WorkspaceId,
  type CheckinReview,
  type CheckinsOpenInput,
} from "sheet-workflow-contracts";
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
const prefix = "checkin-send:";
const retry =
  "Check monitor access, the running room and check-in settings, then review /checkin send again.";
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
        const resolved = yield* resolveReviewRoom(deps, request);
        if (!resolved) return;
        const { server, workspaceId, room, local, ix } = resolved;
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
    const { save, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/checkin send",
      cancelled: "Cancelled. No check-in sent.",
      retry,
      resolve,
      send: deps.send,
    });
    const submit = (command: {
      optionValueOptional: (name: keyof Request) => Option.Option<unknown>;
    }) =>
      Effect.gen(function* () {
        const { response, ix, user } = yield* beginRoomReview;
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
        yield* save(ix.id, user, request, target);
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
    return { submit, select, prefix };
  });
