import { Ix } from "dfx";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Equal, Option, Predicate } from "effect";
import {
  type KickRecovery,
  type KickReport,
  type WorkspaceId,
  type KickReview,
  type MembersKickInput,
} from "sheet-workflow-contracts";
import { denied, roomValue } from "./context";
import type { checkinServices } from "./room";

import {
  beginRoomReview,
  reply,
  type Room,
  rejectReview,
  reviewWithAccess,
  resolveReviewRoom,
  makeRoomConfirmation,
} from "./roomConfirmation";

type Request = {
  retry: string | undefined;
  server: unknown;
  room: unknown;
  hour: number | undefined;
};
type ReviewRequest = Request & { previewIds?: readonly string[] };
type ReviewAttempt = ReviewRequest & { verifyingReceipt: boolean };
type Dependencies<R> = Pick<Effect.Success<typeof checkinServices>, "resolve"> & {
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  recover?: (
    number: string,
    matchesTarget: (report: KickReport) => boolean,
  ) => Effect.Effect<
    { invocationId: KickRecovery["invocationId"]; report: KickReport } | undefined,
    unknown,
    Ix.Interaction
  >;
  review: (
    target: { workspaceId: WorkspaceId; conversationId: string },
    hour: number | undefined,
    recovery?: KickRecovery,
  ) => Effect.Effect<KickReview | "missingRole" | "tooEarly" | undefined, unknown, Ix.Interaction>;
  send: (input: Omit<MembersKickInput, "responseReference">) => Effect.Effect<unknown, unknown, R>;
};
const prefix = "kick-review:";
const retry = "Check monitor access, the running room and the schedule, then review /kick again.";
const resolveCleanup =
  <R>(deps: Dependencies<R>) =>
  (request: ReviewRequest) =>
    Effect.gen(function* () {
      // The same deadline covers server discovery, receipt lookup and preview.
      // Classify even an outer timeout using only this attempt's ownership check.
      const attempt = { ...request, verifyingReceipt: false };
      const result = yield* reviewWithAccess(deps.resolve(request.server), (server, deadline) =>
        Effect.gen(function* () {
          const resolved = yield* resolveReviewRoom(server, deps, request);
          if (!resolved) return;
          return yield* reviewRoom(
            deps,
            attempt,
            server,
            resolved.workspaceId,
            resolved.room,
            deadline,
          );
        }),
      );
      return attempt.verifyingReceipt ? undefined : result;
    });

const matchesCleanup = (reviewed: KickReview, room: Room, hour: number | undefined) =>
  reviewed.roleId === room.roleId &&
  reviewed.room === room.name &&
  (hour === undefined || hour === reviewed.hour);

const reviewRoom = <R>(
  deps: Dependencies<R>,
  request: ReviewAttempt,
  server: Parameters<typeof roomValue>[0],
  workspaceId: WorkspaceId,
  room: Room,
  deadline: number,
) =>
  Effect.gen(function* () {
    const label =
      server.name + " (" + server.id + ") · " + room.name + " (<#" + room.conversationId + ">)";
    if (!room.roleId)
      return { notice: label + " · No lockdown role configured. No roles removed." };
    const target = { workspaceId, conversationId: room.conversationId };
    const scope = yield* cleanupScope(deps, request, workspaceId, room);
    if (!scope) return;
    const { hour, recovery, report } = scope;
    const reviewed = yield* deps.review(
      target,
      hour,
      recovery ? { ...recovery, receiptDeadline: deadline } : undefined,
    );
    if (!reviewed) return;
    if (reviewed === "tooEarly")
      return { notice: "Cleanup is unavailable until the next hour. No roles removed." };
    if (reviewed === "missingRole")
      return { notice: label + " · No lockdown role configured. No roles removed." };
    if (!matchesCleanup(reviewed, room, request.hour)) return;
    if (!matchesRecovery(reviewed, report, recovery)) return;
    return describeReview(server, room, label, { ...target, reviewed }, scope, request.retry);
  });

const describeReview = (
  server: Parameters<typeof roomValue>[0],
  room: Room,
  label: string,
  target: { workspaceId: WorkspaceId; conversationId: string; reviewed: KickReview },
  { hour, recovery }: { hour: number | undefined; recovery: KickRecovery | undefined },
  number: string | undefined,
) => {
  const { reviewed } = target;
  if (number && !reviewed.memberIds.length)
    return {
      notice:
        "No safe outstanding removals for request #" +
        number +
        ". Completed or unresolved deliveries were skipped.",
    };
  const summary =
    (number ? "Request #" + number + " · " : "") +
    label +
    " · hour " +
    reviewed.hour +
    " · <@&" +
    reviewed.roleId +
    ">";
  if (!reviewed.memberIds.length)
    return { notice: summary + " · No members to remove. No roles changed." };
  return {
    label: summary,
    key: roomValue(server, room),
    input: {
      ...target,
      ...(hour === undefined ? {} : { hour }),
      ...(recovery
        ? { recovery: { ...recovery, memberIds: reviewed.memberIds }, requestNumber: number }
        : {}),
    },
  };
};

const matchesOriginalRequest = (
  report: KickReport,
  workspaceId: WorkspaceId,
  room: Room,
  hour: number | undefined,
) =>
  report.workspaceId === workspaceId &&
  report.conversationId === room.conversationId &&
  matchesCleanup(report.reviewed, room, hour);

const cleanupScope = <R>(
  deps: Dependencies<R>,
  request: ReviewAttempt,
  workspaceId: WorkspaceId,
  room: Room,
) =>
  Effect.gen(function* () {
    if (!request.retry) return { hour: request.hour, report: undefined, recovery: undefined };
    if (!deps.recover) return yield* Effect.fail(denied);
    // A mismatched target on the caller's own report permits correction.
    // A missing or foreign report proves no access to the request.
    request.verifyingReceipt = true;
    let matches: boolean | undefined;
    const original = yield* deps.recover(request.retry, (report) => {
      request.verifyingReceipt = false;
      matches = matchesOriginalRequest(report, workspaceId, room, request.hour);
      return matches;
    });
    if (matches === false) return;
    if (!matches || !original) return yield* Effect.fail(denied);
    const { report, invocationId } = original;
    // A fresh receipt can make additional members safe, but the approval only
    // covers the members shown on the original confirmation screen.
    const outstanding = [...report.failedMemberIds, ...report.uncertainMemberIds];
    if (request.previewIds?.some((id) => !outstanding.includes(id))) return;
    return {
      hour: request.hour ?? report.hour,
      report,
      recovery: {
        invocationId,
        memberIds: request.previewIds ?? outstanding,
      },
    };
  });

const matchesRecovery = (
  reviewed: KickReview,
  report: KickReport | undefined,
  recovery: KickRecovery | undefined,
) => {
  if (!report || !recovery) return !report && !recovery;
  return (
    reviewed.hour === report.reviewed.hour &&
    Equal.equals(reviewed.scheduledMemberIds, report.reviewed.scheduledMemberIds) &&
    reviewed.memberIds.every(
      (id) =>
        recovery.memberIds.includes(id) &&
        !report.removedMemberIds.includes(id) &&
        report.reviewed.memberIds.includes(id),
    )
  );
};

type Command = { optionValueOptional: (name: keyof Request) => Option.Option<unknown> };
const parseRequest = (command: Command): Request | undefined => {
  const hour = Option.getOrUndefined(command.optionValueOptional("hour"));
  const number = Option.getOrUndefined(command.optionValueOptional("retry"));
  if (hour !== undefined && !Predicate.isNumber(hour)) return;
  if (number !== undefined && (!Predicate.isString(number) || !/^#?\d{1,20}$/.test(number))) return;
  return {
    retry: number?.replace(/^#/, ""),
    server: Option.getOrUndefined(command.optionValueOptional("server")),
    room: Option.getOrUndefined(command.optionValueOptional("room")),
    hour,
  };
};
export const makeKickHandler = <R>(deps: Dependencies<R>) =>
  Effect.gen(function* () {
    const resolve = resolveCleanup(deps);
    const { deliver, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/kick",
      cancelled: "Cancelled. No roles removed.",
      retry,
      resolve,
      send: deps.send,
    });
    const submit = Effect.fn("kick.review")(function* (command: Command) {
      const { response, ix, user } = yield* beginRoomReview;
      const request = parseRequest(command);
      if (!user || !request) return yield* reply(denied);
      const target = yield* resolve(request);
      if (!target) return yield* rejectReview(target, retry);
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
      yield* deliver(
        ix.id,
        user,
        request.retry ? { ...request, previewIds: ids } : request,
        target,
        attachment
          ? response.editReplyWithFiles([attachment], { payload })
          : response.editReply({ payload }),
      );
    });
    return { submit, select, prefix };
  });
