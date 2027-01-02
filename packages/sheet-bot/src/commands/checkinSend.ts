import { Ix } from "dfx";
import { Effect, Option, Predicate } from "effect";
import {
  type WorkspaceId,
  type CheckinReview,
  type CheckinsOpenInput,
} from "sheet-workflow-contracts";
import type { CheckinTarget } from "../utils/requestReceipt";
import { denied, choiceValue, roomValue } from "./context";
import type { checkinServices } from "./room";

import {
  reviewButtons,
  beginRoomReview,
  reply,
  type Room,
  rejectReview,
  reviewWithAccess,
  resolveReviewRoom,
  makeRoomConfirmation,
} from "./roomConfirmation";

type Target = typeof CheckinTarget.Type;
// A local send may have used the workspace ID as its display name.
// Rebuild the explicit choice from the current guild before reviewing a retry.
export const currentCheckinTarget = (
  workspaceId: string,
  target: Target,
  servers: readonly Parameters<typeof choiceValue>[0][],
) => {
  const server = servers.find((candidate) => candidate.id === workspaceId);
  return server ? { ...target, server: choiceValue(server) } : undefined;
};

type Request = {
  retryNumber?: string;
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
  recover?: (number: string) => Effect.Effect<Target | undefined, unknown, Ix.Interaction>;
  send: (
    input: Omit<CheckinsOpenInput, "responseReference">,
    target: Target,
    retryNumber?: string,
  ) => Effect.Effect<unknown, unknown, R>;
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
      reviewWithAccess(deps.resolve(request.server), (server) =>
        Effect.gen(function* () {
          const resolved = yield* resolveReviewRoom(server, deps, request);
          if (!resolved) return;
          const { workspaceId, room, local, ix } = resolved;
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
              retryNumber: request.retryNumber,
              target: {
                server: choiceValue(server),
                room: roomValue(server, room),
                destination,
                ...overrides(request),
              },
              workflow: {
                workspaceId,
                conversationId: room.conversationId,
                reviewed,
                ...overrides(request),
              },
            },
          };
        }),
      );
    const send = (input: NonNullable<Effect.Success<ReturnType<typeof resolve>>>["input"]) =>
      deps.send(input.workflow, input.target, input.retryNumber);
    const { deliver, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/checkin send",
      cancelled: "Cancelled. No check-in sent.",
      retry,
      resolve,
      send,
    });
    const start = (review: Effect.Success<typeof beginRoomReview>, request: Request) =>
      Effect.gen(function* () {
        const { response, ix, user } = review;
        if (!user) return yield* reply(denied);
        const target = yield* resolve(request);
        if (!target) return yield* rejectReview(target, retry);
        if (target.local && !request.retryNumber) return yield* send(target.input);
        yield* deliver(
          ix.id,
          user,
          request,
          target,
          response.editReply({
            payload: {
              content: `Send check-in to ${target.label}? Confirm within five minutes.`,
              components: [reviewButtons(prefix, ix.id)],
            },
          }),
        );
      });
    const submit = (command: {
      optionValueOptional: (name: Exclude<keyof Request, "retryNumber">) => Option.Option<unknown>;
    }) =>
      Effect.gen(function* () {
        const review = yield* beginRoomReview;
        const read = (key: Exclude<keyof Request, "retryNumber">) =>
          Option.getOrUndefined(command.optionValueOptional(key));
        const hour = read("hour");
        const template = read("template");
        if (
          (hour !== undefined && !Predicate.isNumber(hour)) ||
          (template !== undefined && !Predicate.isString(template))
        )
          return yield* reply(denied);
        return yield* start(review, { server: read("server"), room: read("room"), hour, template });
      });
    const followUp = Effect.gen(function* () {
      const id = (yield* Ix.MessageComponentData).custom_id;
      const number = /^checkin-send:retry:(\d{1,20})$/.exec(id)?.[1];
      if (!number || !deps.recover) return yield* select;
      const review = yield* beginRoomReview;
      if (!review.user) return yield* reply(denied);
      const target = yield* deps.recover(number).pipe(
        Effect.timeout("10 seconds"),
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (!target) {
        return yield* reply(denied);
      }
      return yield* start(review, {
        server: target.server,
        room: target.room,
        hour: target.hour,
        template: target.template,
        retryNumber: number,
      });
    });
    return { submit, select: followUp, prefix };
  });
