import { Cause, Clock, DateTime, Effect, Equal, Exit, Layer, Option, Predicate } from "effect";
import { conversationRefFrom, type SetMessagePinnedReceipt } from "sheet-bot-api";
import { publishedRoomOrderMessage } from "sheet-message-content/roomOrderMessage";
import { buildRoomOrderContent } from "sheet-message-content/roomOrderContent";
import { fillParticipantFromName } from "sheet-message-content/rendering";
import { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import {
  missingConfigurationKey,
  resolveAuthoritativeSheetConfigurationForWorkspace,
} from "@/services/authoritativeSheetConfiguration";
import type { InteractiveDeclaredFailure } from "sheet-workflow-contracts";
import { SheetBotDeliveryClient } from "@/services/sheetBotDeliveryClient";
import type { AuthorizedRoomOrderSendContext } from "../readOnly/authorization";
import {
  interactiveAuthorizationRevoked,
  interactiveConfigurationMissing,
  interactiveDeliveryRejected,
  interactiveExternalOperationRejected,
} from "../shared/interactive";
import { RoomOrderNavigationProvider, RoomOrderNavigationProviderError } from "./provider";
import {
  canonicalRoomOrderViewMatches,
  makeRoomOrderDeliveryFailure,
  rejectRoomOrderProvider,
  roomOrderBusyDetail,
  roomOrderContextFromRow,
  roomOrderMonitorHandoffFromSheet,
  roomOrderMessageKey,
} from "./helpers";
import { scheduleHourWindowFor } from "../shared/scheduleTime";
import { resolveRoomOrderScheduleTimeReference } from "./timing";
import type { RoomOrderSendCommit, RoomOrderSendRecordDisposition } from "./sendSchema";
import { RoomOrderSendOperations, RoomOrderSendOperationsError } from "./sendService";

const operationError = (operation: string, cause: unknown) =>
  new RoomOrderSendOperationsError({ operation, cause });

const rejectProvider = (error: RoomOrderNavigationProviderError) =>
  rejectRoomOrderProvider(error, "roomOrders.send.loadSendView");

const deliveryFailure = makeRoomOrderDeliveryFailure(operationError);

const sentBindingMatches = (
  row: { readonly sentMessageId: string | null; readonly sentConversationId: string | null },
  commit: RoomOrderSendCommit,
) =>
  row.sentMessageId === commit.sentMessage.messageId &&
  row.sentConversationId === commit.sentMessage.conversation.conversationId;

const rejectPin =
  (commit: RoomOrderSendCommit, policy: string) =>
  (
    error: unknown,
  ): Effect.Effect<
    {
      readonly commit: RoomOrderSendCommit;
      readonly status: "rejected";
      readonly receipt: null;
    },
    InteractiveDeclaredFailure | RoomOrderSendOperationsError
  > =>
    Predicate.isTagged("BotUnauthenticated")(error) || // oxlint-disable-line no-nested-ternary -- inherited master site
    Predicate.isTagged("BotAdmissionDenied")(error)
      ? Effect.fail(interactiveAuthorizationRevoked(policy))
      : Predicate.isTagged("BotResourceNotFound")(error) ||
          Predicate.isTagged("BotResponseExpired")(error) ||
          Predicate.isTagged("BotRequestRejected")(error)
        ? Effect.succeed({ commit, status: "rejected", receipt: null })
        : Effect.fail(operationError("roomOrders.send.pinSentRoomOrder", error));

export const roomOrderSendOperationsLayer = Layer.effect(
  RoomOrderSendOperations,
  Effect.gen(function* () {
    const persistence = yield* TrustedSheetPersistence;
    const provider = yield* RoomOrderNavigationProvider;
    const delivery = yield* SheetBotDeliveryClient;

    const loadCurrent = (context: AuthorizedRoomOrderSendContext, operation: string) =>
      persistence.roomOrderState.getMessageRoomOrder(roomOrderMessageKey(context)).pipe(
        Effect.timeout("30 seconds"),
        Effect.mapError((cause) => operationError(operation, cause)),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(operationError(operation, "Missing room-order record")),
            onSome: Effect.succeed,
          }),
        ),
      );

    const requireCanonical = (
      context: AuthorizedRoomOrderSendContext,
      policy: string,
      operation: string,
    ) =>
      loadCurrent(context, operation).pipe(
        Effect.filterOrFail(
          (current) => canonicalRoomOrderViewMatches(context, current),
          () => interactiveAuthorizationRevoked(policy),
        ),
      );

    const claim: typeof RoomOrderSendOperations.Service.claim = (context, claimId, policy) =>
      Effect.gen(function* () {
        const initial = yield* requireCanonical(context, policy, "roomOrders.send.claimSend.load");
        const initialContext = roomOrderContextFromRow(context, initial);
        if (initial.tentative) {
          return {
            context: initialContext,
            claimId,
            status: "denied" as const,
            detail: "cannot send a tentative room order.",
          };
        }
        if (
          Predicate.isNotNull(initial.sentMessageId) &&
          Predicate.isNotNull(initial.sentConversationId)
        ) {
          return {
            context: initialContext,
            claimId,
            status: "already-sent" as const,
            detail: null,
          };
        }
        if (Predicate.isNotNull(initial.tentativePinnedAt)) {
          return {
            context: initialContext,
            claimId,
            status: "denied" as const,
            detail: "tentative room order is already pinned.",
          };
        }
        if (initial.sendClaimId === claimId) {
          return { context: initialContext, claimId, status: "claimed" as const, detail: null };
        }
        const mutation = persistence.roomOrderState
          .claimMessageRoomOrderSend({ ...roomOrderMessageKey(context), claimId })
          .pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError((cause) => operationError("roomOrders.send.claimSend", cause)),
          );
        yield* mutation.pipe(
          Effect.catchCause((mutationCause) =>
            Cause.hasInterrupts(mutationCause)
              ? Effect.failCause(mutationCause)
              : Effect.uninterruptible(
                  requireCanonical(context, policy, "roomOrders.send.claimSend.reconcile").pipe(
                    Effect.flatMap((current) =>
                      current.sendClaimId === claimId
                        ? Effect.void
                        : Effect.failCause(mutationCause),
                    ),
                  ),
                ),
          ),
        );
        const current = yield* requireCanonical(
          context,
          policy,
          "roomOrders.send.claimSend.loadResult",
        );
        const currentContext = roomOrderContextFromRow(context, current);
        if (
          Predicate.isNotNull(current.sentMessageId) &&
          Predicate.isNotNull(current.sentConversationId)
        ) {
          return {
            context: currentContext,
            claimId,
            status: "already-sent" as const,
            detail: null,
          };
        }
        return current.sendClaimId === claimId
          ? { context: currentContext, claimId, status: "claimed" as const, detail: null }
          : {
              context: currentContext,
              claimId,
              status: "denied" as const,
              detail: roomOrderBusyDetail(current),
            };
      });

    const loadView: typeof RoomOrderSendOperations.Service.loadView = (claimed, policy) =>
      Effect.gen(function* () {
        const current = yield* requireCanonical(
          claimed.context,
          policy,
          "roomOrders.send.loadSendView",
        );
        if (current.sendClaimId !== claimed.claimId) {
          return yield* Effect.fail(interactiveAuthorizationRevoked(policy));
        }
        const workspace = yield* persistence.workspaces
          .getWorkspaceConfigByWorkspaceId({ workspaceId: claimed.context.workspaceId })
          .pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError((cause) =>
              operationError("roomOrders.send.loadSendView.workspace", cause),
            ),
          );
        const { entries, active, conversation } = yield* Effect.all(
          {
            entries: persistence.roomOrderState.getMessageRoomOrderEntry({
              ...roomOrderMessageKey(claimed.context),
              rank: current.rank,
            }),
            active: resolveAuthoritativeSheetConfigurationForWorkspace(
              persistence,
              claimed.context.workspaceId,
              workspace,
            ),
            conversation: persistence.workspaces.getWorkspaceConversationById({
              workspaceId: claimed.context.workspaceId,
              conversationId: claimed.context.conversationId,
            }),
          },
          { concurrency: "unbounded" },
        ).pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError((cause) =>
            operationError("roomOrders.send.loadSendView.persistence", cause),
          ),
        );
        if (Option.isNone(active)) {
          return yield* Effect.fail(
            interactiveConfigurationMissing(
              missingConfigurationKey(persistence, Option.getOrUndefined(workspace)?.sheetId),
            ),
          );
        }
        const scheduleTimeReference = yield* resolveRoomOrderScheduleTimeReference(
          active.value,
          Effect.gen(function* () {
            const eventStartEpochMs = yield* provider
              .loadEventStart(active.value.spreadsheetId, active.value.configuration)
              .pipe(Effect.catch(rejectProvider));
            const startTime = yield* Option.match(DateTime.make(eventStartEpochMs), {
              onNone: () =>
                Effect.fail(
                  interactiveExternalOperationRejected(
                    "roomOrders.send.loadSendView",
                    "InvalidProviderResponse",
                    "The room-order provider returned an invalid event start time",
                  ),
                ),
              onSome: Effect.succeed,
            });
            return yield* provider
              .loadLegacyScheduleTimeReference({
                spreadsheetId: active.value.spreadsheetId,
                referenceInstantEpochMs: DateTime.toEpochMillis(startTime),
                configuration: active.value.configuration,
              })
              .pipe(Effect.catch(rejectProvider));
          }),
        );
        if (scheduleTimeReference === undefined) {
          return yield* Effect.fail(
            interactiveConfigurationMissing("workspace.sheetScheduleConfiguration"),
          );
        }
        const { start, end } = scheduleHourWindowFor(scheduleTimeReference, current.hour);
        const monitorHandoff = yield* roomOrderMonitorHandoffFromSheet({
          currentMonitor: current.monitor,
          conversation,
          loadPreviousMonitor: (conversationName) =>
            provider.loadPreviousMonitor({
              spreadsheetId: active.value.spreadsheetId,
              conversationName,
              hour: current.hour,
              configuration: active.value.configuration,
            }),
        }).pipe(Effect.catch(rejectProvider));
        return {
          context: roomOrderContextFromRow(claimed.context, current),
          claimId: claimed.claimId,
          message: publishedRoomOrderMessage(
            buildRoomOrderContent(
              current.hour,
              start,
              end,
              monitorHandoff,
              current.previousFills.map(fillParticipantFromName),
              current.fills.map(fillParticipantFromName),
              entries,
            ),
          ),
        };
      });

    const send: typeof RoomOrderSendOperations.Service.send = (view, deliveryKey, policy) =>
      Effect.gen(function* () {
        const operation = "roomOrders.send.sendRoomOrderMessage";
        const current = yield* requireCanonical(view.context, policy, operation);
        if (current.sendClaimId !== view.claimId)
          return yield* Effect.fail(interactiveAuthorizationRevoked(policy));
        const payload = {
          conversation: conversationRefFrom(
            { platform: view.context.clientPlatform, clientId: view.context.clientId },
            view.context.workspaceId,
            view.context.conversationId,
          ),
          deliveryKey,
          message: view.message,
        };
        const eligible = persistence.workspaces
          .getWorkspaceConversationById({
            workspaceId: view.context.workspaceId,
            conversationId: view.context.conversationId,
            running: true,
          })
          .pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError((cause) => operationError("roomOrders.send.verifyDestination", cause)),
            Effect.filterOrFail(
              (row) =>
                Option.exists(
                  row,
                  (room) =>
                    room.workspaceId === view.context.workspaceId &&
                    room.conversationId === view.context.conversationId &&
                    room.running === true &&
                    room.deletedAt === null,
                ),
              () => interactiveAuthorizationRevoked(policy),
            ),
          );
        // A lost response may hide a completed send. An ineligible room can
        // recover only the bot's exact keyed receipt, never start a delivery.
        const sendReceipt = yield* eligible.pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              delivery
                .get()
                .delivery.findSentMessage({ payload })
                .pipe(
                  Effect.timeout("30 seconds"),
                  Effect.mapError((cause) =>
                    operationError("roomOrders.send.findSentMessage", cause),
                  ),
                  Effect.filterOrFail(Predicate.isNotNull, () => error),
                ),
            onSuccess: () =>
              delivery
                .get()
                .delivery.sendMessage({ payload })
                .pipe(
                  Effect.timeout("30 seconds"),
                  Effect.mapError(
                    deliveryFailure(
                      policy,
                      operation,
                      "room-order conversation",
                      "The room-order message delivery was rejected",
                      false,
                    ),
                  ),
                ),
          }),
        );
        const sentMessage = sendReceipt.target.message;
        if (
          sendReceipt.deliveryKey !== deliveryKey ||
          !Equal.equals(sentMessage.conversation, payload.conversation)
        ) {
          return yield* Effect.fail(
            interactiveDeliveryRejected(
              operation,
              "The room-order receipt did not match the requested delivery",
              true,
            ),
          );
        }
        return {
          context: view.context,
          claimId: view.claimId,
          source: "sent" as const,
          sentMessage,
          sendReceipt,
        };
      });

    const trackingDisposition = (
      commit: RoomOrderSendCommit,
      current: {
        readonly sendClaimId: string | null;
        readonly sentMessageId: string | null;
        readonly sentConversationId: string | null;
      },
    ): RoomOrderSendRecordDisposition => {
      if (sentBindingMatches(current, commit) && Predicate.isNull(current.sendClaimId)) {
        return { commit, status: "tracked", detail: null };
      }
      if (current.sendClaimId === commit.claimId) {
        return {
          commit,
          status: "recovery-required",
          detail: "sent room order, but tracking could not be confirmed; the claim was preserved.",
        };
      }
      return {
        commit,
        status: "inconsistent",
        detail: "sent room order, but failed to track it.",
      };
    };

    const record: typeof RoomOrderSendOperations.Service.record = (commit, policy) =>
      Effect.gen(function* () {
        if (commit.source === "already-sent") {
          return { commit, status: "not-required" as const, detail: null };
        }
        const before = yield* requireCanonical(
          commit.context,
          policy,
          "roomOrders.send.recordRoomOrderSend.load",
        );
        if (sentBindingMatches(before, commit) && Predicate.isNull(before.sendClaimId)) {
          return { commit, status: "tracked" as const, detail: null };
        }
        if (before.sendClaimId !== commit.claimId) {
          return trackingDisposition(commit, before);
        }
        const sentAt = yield* Clock.currentTimeMillis;
        const mutation = persistence.roomOrderState.completeMessageRoomOrderSend({
          ...roomOrderMessageKey(commit.context),
          claimId: commit.claimId,
          sentMessageId: commit.sentMessage.messageId,
          sentConversationId: commit.sentMessage.conversation.conversationId,
          sentAt,
        });
        const mutationExit = yield* Effect.exit(
          mutation.pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError((cause) =>
              operationError("roomOrders.send.recordRoomOrderSend", cause),
            ),
          ),
        );
        const mutationFailure = Exit.match(mutationExit, {
          onFailure: Cause.pretty,
          onSuccess: () => null,
        });
        const current = yield* requireCanonical(
          commit.context,
          policy,
          "roomOrders.send.recordRoomOrderSend.reconcile",
        ).pipe(
          Effect.map(Option.some),
          Effect.catch((error) =>
            Predicate.isTagged("AuthorizationRevoked")(error)
              ? Effect.fail(error)
              : Effect.succeedNone,
          ),
        );
        if (Option.isNone(current)) {
          yield* Effect.logWarning("Room-order send tracking requires recovery").pipe(
            Effect.annotateLogs({
              claimId: commit.claimId,
              sentMessageId: commit.sentMessage.messageId,
              mutationConfirmed: false,
              mutationFailure,
            }),
          );
          return {
            commit,
            status: "recovery-required" as const,
            detail:
              "sent room order, but tracking could not be confirmed; the claim was preserved.",
          };
        }
        const disposition = trackingDisposition(commit, current.value);
        if (disposition.status !== "tracked" || Exit.isFailure(mutationExit)) {
          yield* Effect.logWarning("Room-order send tracking requires recovery").pipe(
            Effect.annotateLogs({
              claimId: commit.claimId,
              sentMessageId: commit.sentMessage.messageId,
              trackingStatus: disposition.status,
              mutationFailure,
            }),
          );
        }
        return disposition;
      });

    const pin: typeof RoomOrderSendOperations.Service.pin = (commit, deliveryKey, policy) =>
      requireCanonical(commit.context, policy, "roomOrders.send.pinSentRoomOrder").pipe(
        Effect.filterOrFail(
          (current) =>
            current.sendClaimId === commit.claimId || sentBindingMatches(current, commit),
          () => interactiveAuthorizationRevoked(policy),
        ),
        Effect.flatMap(() =>
          delivery
            .get()
            .delivery.setMessagePinned({
              payload: {
                message: commit.sentMessage,
                deliveryKey,
                present: true,
              },
            })
            .pipe(
              Effect.timeout("30 seconds"),
              Effect.map(
                (
                  receipt,
                ): {
                  readonly commit: RoomOrderSendCommit;
                  readonly status: "pinned";
                  readonly receipt: SetMessagePinnedReceipt;
                } => ({ commit, status: "pinned", receipt }),
              ),
              Effect.catch(rejectPin(commit, policy)),
            ),
        ),
      );

    const respond: typeof RoomOrderSendOperations.Service.respond = (
      response,
      responseReference,
      deliveryKey,
      policy,
    ) => {
      const recoveryRequired = Predicate.isNotNull(response.commit);
      const committedReference = response.commit?.sentMessage.messageId;
      return delivery
        .get()
        .delivery.respond({
          payload: { responseReference, deliveryKey, message: response.message },
        })
        .pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError(
            deliveryFailure(
              policy,
              "roomOrders.send.respond",
              "response",
              "The room-order response was rejected",
              recoveryRequired,
              committedReference,
            ),
          ),
        );
    };

    const release: typeof RoomOrderSendOperations.Service.release = (claim) =>
      loadCurrent(claim.context, "roomOrders.send.releaseSendClaim.load").pipe(
        Effect.flatMap((current) =>
          current.sendClaimId !== claim.claimId
            ? Effect.void
            : persistence.roomOrderState.releaseMessageRoomOrderSendClaim({
                ...roomOrderMessageKey(claim.context),
                claimId: claim.claimId,
              }),
        ),
        Effect.timeout("30 seconds"),
        Effect.mapError((cause) => operationError("roomOrders.send.releaseSendClaim", cause)),
        Effect.andThen(
          loadCurrent(claim.context, "roomOrders.send.releaseSendClaim.verify").pipe(
            Effect.filterOrFail(
              (current) => current.sendClaimId !== claim.claimId,
              () => operationError("roomOrders.send.releaseSendClaim", "Claim remains owned"),
            ),
            Effect.asVoid,
          ),
        ),
      );

    return { claim, loadView, send, record, pin, respond, release };
  }),
);
