import { Clock, DateTime, Effect, Equal, Layer, Match, Option, Predicate, Schema } from "effect";
import {
  maximumBotCollectionPageSize,
  type BotCollectionCursor,
  type BotOutboundMessage,
  type RespondReceipt,
  type SetMemberRoleReceipt,
  workspaceRefFrom,
} from "sheet-bot-api";
import type { SheetConfigurationSource } from "sheet-domain";
import {
  makeMemberKickRemovalDeliveryKey,
  MembersKick,
  type MembersKickInput,
} from "sheet-workflow-contracts";
import { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import { config } from "@/config";
import { SheetBotCacheClient } from "@/services/sheetBotCacheClient";
import { SheetBotDeliveryClient } from "@/services/sheetBotDeliveryClient";
import {
  type AuthoritativeSheetConfiguration,
  resolveAuthoritativeSheetConfigurationForWorkspace,
} from "@/services/authoritativeSheetConfiguration";
import {
  interactiveAuthorizationRevoked,
  interactiveConfigurationMissing,
  interactiveDeliveryRejected,
  interactiveExternalOperationRejected,
  interactiveInvalidRequest,
  interactiveResourceNotFound,
  mapBotCacheFailure,
  mapDeliveryFailure,
} from "../shared/interactive";
import { providerCauseKind } from "../shared/providerFailure";
import { ReadOnlyWorkflowAuthorization } from "../readOnly/authorization";
import { makeMemberKickSerializationKey } from "./keys";
import { MemberKickProvider, MemberKickProviderError } from "./provider";
import type { MemberKickContext } from "./schema";
import { MemberKickWorkflowOperations, MemberKickWorkflowOperationsError } from "./service";

const resolveOperation = "members.kick.resolve-member-kick-context";
const scheduleOperation = "members.kick.load-member-kick-schedule";
const discoverOperation = "members.kick.discover-member-kick-targets";
const removeOperation = "members.kick.remove-member-role";
const responseOperation = "members.kick.deliver-member-kick-result";
const maximumMemberPageCount = 10_000;
const receiptBudgetMs = 5_000;
const receiptConcurrency = 8;

// Once a read stalls, reserve at most one worker for slower healthy reads.
// The other workers share the remaining deadline across the entire queue.
const receiptReadTimeout = (normal: number, remaining: number, count: number) => {
  const batches = Math.ceil(count / (receiptConcurrency - 1));
  return Math.min(normal, Math.max(1, Math.floor(remaining / (batches + 2))));
};

const sourceIdentity = (source: SheetConfigurationSource) => ({
  kind: source.kind,
  revisionId: source.kind === "owned" ? source.revisionId : null,
});

const changed = () =>
  interactiveInvalidRequest(
    "SheetConfigurationChanged",
    "The authoritative spreadsheet or configuration changed before member cleanup",
  );
const targetOf = ({ spreadsheetId, source }: AuthoritativeSheetConfiguration) => ({
  spreadsheetId,
  source,
});
const matchesTarget = (
  target: MembersKickInput["admittedTarget"],
  active: AuthoritativeSheetConfiguration,
) => target === undefined || Equal.equals(target, targetOf(active));

const operationError = (operation: string, cause: unknown) =>
  new MemberKickWorkflowOperationsError({ operation, cause });

export const decodeMemberKickInput = (input: unknown) =>
  Schema.is(MembersKick.input)(input)
    ? Effect.succeed(input)
    : Schema.decodeUnknownEffect(MembersKick.input)(input).pipe(Effect.orDie);

export const validateMemberKickInput = (
  principalKind: "user" | "service",
  input: MembersKickInput,
) => {
  const hasConversationId = Predicate.isNotUndefined(input.conversationId);
  const hasConversationName = Predicate.isNotUndefined(input.conversationName);
  const hasResponse = Predicate.isNotUndefined(input.responseReference);
  const hasHour = Predicate.isNotUndefined(input.hour);
  const valid = Match.value(principalKind).pipe(
    Match.when(
      "user",
      () =>
        (input.preview ? !hasResponse && !input.reviewed : hasResponse) &&
        hasConversationId !== hasConversationName,
    ),
    Match.when(
      "service",
      () =>
        !input.recovery &&
        !input.requestNumber &&
        !input.preview &&
        !input.reviewed &&
        !hasResponse &&
        hasConversationId &&
        !hasConversationName &&
        hasHour,
    ),
    Match.exhaustive,
  );
  return valid
    ? Effect.void
    : Effect.fail(
        interactiveInvalidRequest(
          "InvalidMemberKickPrincipalInput",
          principalKind === "user"
            ? "Choose one conversation and provide a response only for confirmed cleanup"
            : "Autonomous member cleanup requires an immutable conversation id and explicit hour without a response",
        ),
      );
};

export const deriveMemberKickHour = (eventStartEpochMs: number, acceptedAt: number) =>
  Option.all({
    eventStart: DateTime.make(eventStartEpochMs),
    accepted: DateTime.make(acceptedAt),
  }).pipe(
    Option.map(({ accepted, eventStart }) => {
      const acceptedHour = DateTime.toEpochMillis(DateTime.startOf(accepted, "hour"));
      return Math.max(
        0,
        Math.floor((acceptedHour - DateTime.toEpochMillis(eventStart)) / 3_600_000) + 1,
      );
    }),
    Option.match({
      onNone: () =>
        Effect.fail(
          interactiveInvalidRequest(
            "InvalidMemberKickTime",
            "The accepted time or event start time is invalid",
          ),
        ),
      onSome: Effect.succeed,
    }),
  );

const canonicalSort = (values: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)); // oxlint-disable-line no-nested-ternary -- inherited master site

const validateRoleReceipt = (
  receipt: SetMemberRoleReceipt,
  expected: {
    readonly clientId: string;
    readonly workspaceId: string;
    readonly memberId: string;
    readonly roleId: string;
    readonly deliveryKey: SetMemberRoleReceipt["deliveryKey"];
  },
) =>
  receipt.deliveryKey === expected.deliveryKey &&
  receipt.target.workspace.client.platform === "discord" &&
  receipt.target.workspace.client.clientId === expected.clientId &&
  receipt.target.workspace.workspaceId === expected.workspaceId &&
  receipt.target.userId === expected.memberId &&
  receipt.target.roleId === expected.roleId;

const validateResponseReceipt = (
  receipt: RespondReceipt,
  deliveryKey: RespondReceipt["deliveryKey"],
  responseReference: string,
) => receipt.deliveryKey === deliveryKey && receipt.target.responseReference === responseReference;

const providerRejected = (error: MemberKickProviderError) =>
  Effect.logWarning("The Sheets provider rejected the member cleanup read").pipe(
    Effect.annotateLogs({
      providerOperation: error.operation,
      providerCauseKind: providerCauseKind(error.cause),
    }),
    Effect.andThen(
      Effect.fail(
        interactiveExternalOperationRejected(
          scheduleOperation,
          "ProviderRejected",
          "The Sheets provider rejected the member cleanup read",
        ),
      ),
    ),
  );

export const memberKickWorkflowOperationsLayer = Layer.effect(
  MemberKickWorkflowOperations,
  Effect.gen(function* () {
    const persistence = yield* TrustedSheetPersistence;
    const provider = yield* MemberKickProvider;
    const cache = yield* SheetBotCacheClient;
    const delivery = yield* SheetBotDeliveryClient;
    const authorization = yield* ReadOnlyWorkflowAuthorization;
    const clientId = yield* config.sheetBotClientId;
    const client = { platform: "discord", clientId } as const;

    const reauthorize = (
      execution: {
        readonly principal: Parameters<typeof authorization.authorize>[1];
        readonly input: unknown;
      },
      operation: string,
    ) =>
      authorization
        .authorize(MembersKick, execution.principal, execution.input)
        .pipe(
          Effect.mapError((error) =>
            Predicate.isTagged("WorkflowInvocationUnauthorized")(error)
              ? interactiveAuthorizationRevoked(MembersKick.authorizationPolicy.policy)
              : operationError(`${operation}.authorize`, error),
          ),
        );

    const resolve: typeof MemberKickWorkflowOperations.Service.resolve = (execution) =>
      // Resolution keeps all reauthorization boundaries adjacent to the reads they guard.
      // fallow-ignore-next-line complexity
      Effect.gen(function* () {
        const input = yield* decodeMemberKickInput(execution.input);
        yield* validateMemberKickInput(execution.principal.kind, input);
        yield* reauthorize(execution, resolveOperation);
        if (execution.principal.kind === "user") {
          const accepted = yield* Option.match(DateTime.make(execution.acceptedAt), {
            onNone: () =>
              Effect.fail(
                interactiveInvalidRequest("InvalidAcceptedAt", "The accepted time is invalid"),
              ),
            onSome: Effect.succeed,
          });
          if (DateTime.getPart(accepted, "minute") >= 40) {
            return {
              clientPlatform: client.platform,
              clientId: client.clientId,
              workspaceId: input.workspaceId,
              spreadsheetId: null,
              source: null,
              runningConversationId: input.conversationId ?? "",
              conversationName: input.conversationName ?? null,
              roleId: null,
              acceptedAt: execution.acceptedAt,
              hour: input.hour ?? 0,
              status: "tooEarly" as const,
              principalKind: execution.principal.kind,
            };
          }
        }

        yield* reauthorize(execution, `${resolveOperation}.conversation`);
        const conversation = yield* (
          Predicate.isNotUndefined(input.conversationName)
            ? persistence.workspaces.getWorkspaceConversationByName({
                workspaceId: input.workspaceId,
                conversationName: input.conversationName,
                running: true,
              })
            : persistence.workspaces.getWorkspaceConversationById({
                workspaceId: input.workspaceId,
                conversationId: input.conversationId ?? "",
                running: true,
              })
        ).pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError((cause) => operationError(`${resolveOperation}.conversation`, cause)),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  interactiveResourceNotFound(
                    "running conversation",
                    input.conversationId ?? input.conversationName,
                  ),
                ),
              onSome: Effect.succeed,
            }),
          ),
        );
        const conversationIsCanonical =
          conversation.workspaceId === input.workspaceId &&
          conversation.running === true &&
          Predicate.isNull(conversation.deletedAt) &&
          (Predicate.isNotUndefined(input.conversationName)
            ? conversation.name === input.conversationName
            : conversation.conversationId === input.conversationId);
        if (!conversationIsCanonical) {
          return yield* Effect.fail(
            interactiveInvalidRequest(
              "NonCanonicalMemberKickConversation",
              "Trusted persistence returned a non-canonical running conversation",
            ),
          );
        }
        if (Predicate.isNull(conversation.name)) {
          return yield* Effect.fail(
            interactiveResourceNotFound("running conversation name", conversation.conversationId),
          );
        }
        yield* reauthorize(execution, `${resolveOperation}.workspace`);
        const workspace = yield* persistence.workspaces
          .getWorkspaceConfigByWorkspaceId({ workspaceId: input.workspaceId })
          .pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError((cause) => operationError(`${resolveOperation}.workspace`, cause)),
            Effect.flatMap(
              Option.match({
                onNone: () =>
                  Effect.fail(interactiveResourceNotFound("workspace", input.workspaceId)),
                onSome: Effect.succeed,
              }),
            ),
          );
        if (
          workspace.workspaceId !== input.workspaceId ||
          Predicate.isNotNull(workspace.deletedAt)
        ) {
          return yield* Effect.fail(
            interactiveInvalidRequest(
              "NonCanonicalMemberKickWorkspace",
              "Trusted persistence returned a non-canonical workspace",
            ),
          );
        }
        const active = yield* resolveAuthoritativeSheetConfigurationForWorkspace(
          persistence,
          input.workspaceId,
          Option.some(workspace),
          true,
        ).pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError((cause) => operationError(`${resolveOperation}.source`, cause)),
        );
        if (Option.isNone(active)) {
          return yield* Effect.fail(
            interactiveConfigurationMissing("workspace.sheetConfiguration"),
          );
        }
        if (!matchesTarget(input.admittedTarget, active.value))
          return yield* Effect.fail(changed());
        const admittedTarget = structuredClone(targetOf(active.value));
        const spreadsheetId = active.value.spreadsheetId;
        const hour = Predicate.isNotUndefined(input.hour)
          ? input.hour
          : yield* reauthorize(execution, `${resolveOperation}.event`).pipe(
              Effect.andThen(provider.loadEventStart(spreadsheetId, active.value.configuration)),
              Effect.catchTag("MemberKickProviderError", providerRejected),
              Effect.flatMap((eventStart) =>
                deriveMemberKickHour(eventStart, execution.acceptedAt),
              ),
            );
        if (Predicate.isNull(conversation.roleId)) {
          return {
            clientPlatform: client.platform,
            clientId: client.clientId,
            workspaceId: input.workspaceId,
            spreadsheetId,
            source: sourceIdentity(admittedTarget.source),
            admittedTarget,
            runningConversationId: conversation.conversationId,
            conversationName: conversation.name,
            roleId: null,
            acceptedAt: execution.acceptedAt,
            hour,
            status: "missingRole" as const,
            principalKind: execution.principal.kind,
          };
        }
        return {
          clientPlatform: client.platform,
          clientId: client.clientId,
          workspaceId: input.workspaceId,
          spreadsheetId,
          source: sourceIdentity(admittedTarget.source),
          admittedTarget,
          runningConversationId: conversation.conversationId,
          conversationName: conversation.name,
          roleId: conversation.roleId,
          acceptedAt: execution.acceptedAt,
          hour,
          status: "ready" as const,
          principalKind: execution.principal.kind,
        };
      });

    const currentTarget = Effect.fnUntraced(function* (
      execution: Parameters<typeof MemberKickWorkflowOperations.Service.loadSchedule>[0],
      operation: string,
    ) {
      const { context } = execution;
      const input = yield* decodeMemberKickInput(execution.input);
      if (
        context.workspaceId !== input.workspaceId ||
        context.clientId !== clientId ||
        context.principalKind !== execution.principal.kind ||
        context.status !== "ready"
      )
        return yield* Effect.fail(changed());
      const active = yield* persistence.workspaces
        .getWorkspaceConfigByWorkspaceId({ workspaceId: input.workspaceId })
        .pipe(
          Effect.flatMap((workspace) =>
            resolveAuthoritativeSheetConfigurationForWorkspace(
              persistence,
              input.workspaceId,
              workspace,
              true,
            ),
          ),
          Effect.timeout("30 seconds"),
          Effect.mapError((cause) => operationError(operation + ".source", cause)),
        );
      if (Option.isNone(active))
        return yield* Effect.fail(interactiveConfigurationMissing("workspace.sheetConfiguration"));
      const value = active.value;
      if (
        ![
          context.spreadsheetId === value.spreadsheetId,
          Equal.equals(context.source, sourceIdentity(value.source)),
          matchesTarget(input.admittedTarget, value),
          matchesTarget(context.admittedTarget, value),
        ].every(Boolean)
      )
        return yield* Effect.fail(changed());
      return value;
    });
    const loadSchedule: typeof MemberKickWorkflowOperations.Service.loadSchedule = (execution) =>
      Effect.gen(function* () {
        yield* reauthorize(execution, scheduleOperation);
        const { context } = execution;
        if (Predicate.isNull(context.spreadsheetId) || Predicate.isNull(context.conversationName)) {
          return yield* Effect.fail(
            operationError(scheduleOperation, "Resolved member cleanup context is incomplete"),
          );
        }
        const active = yield* currentTarget(execution, scheduleOperation);
        const schedule = yield* provider
          .loadSchedule(
            context.spreadsheetId,
            context.conversationName,
            context.hour,
            active.configuration,
          )
          .pipe(
            Effect.catchTag("MemberKickProviderError", providerRejected),
            Effect.map(({ scheduleFound, scheduledMemberIds }) => ({
              scheduleFound,
              scheduledMemberIds: canonicalSort([...new Set(scheduledMemberIds)]),
            })),
          );
        yield* currentTarget(execution, scheduleOperation);
        return schedule;
      });

    const roomStillMatches = (context: MemberKickContext, operation: string) =>
      persistence.workspaces
        .getWorkspaceConversationById({
          workspaceId: context.workspaceId,
          conversationId: context.runningConversationId,
          running: true,
        })
        .pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError((cause) => operationError(`${operation}.conversation`, cause)),
          Effect.map(
            Option.exists(
              (room) =>
                room.workspaceId === context.workspaceId &&
                room.conversationId === context.runningConversationId &&
                room.running === true &&
                room.deletedAt === null &&
                room.name === context.conversationName &&
                room.roleId === context.roleId,
            ),
          ),
        );

    const discoverTargets: typeof MemberKickWorkflowOperations.Service.discoverTargets = (
      execution,
      schedule,
    ) =>
      // The cursor loop keeps validation and per-page reauthorization in one auditable boundary.
      // fallow-ignore-next-line complexity
      Effect.gen(function* () {
        const { context } = execution;
        if (Predicate.isNull(context.roleId)) {
          return yield* Effect.fail(
            operationError(discoverOperation, "Resolved member cleanup role is missing"),
          );
        }
        const scheduledIds = new Set(schedule.scheduledMemberIds);
        const targetIds: Array<string> = [];
        const seenMemberIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: BotCollectionCursor | undefined;
        let pageCount = 0;
        while (true) {
          if (pageCount >= maximumMemberPageCount) {
            return yield* Effect.fail(
              operationError(discoverOperation, "The bot cache returned too many member pages"),
            );
          }
          pageCount += 1;
          yield* reauthorize(execution, `${discoverOperation}.page`);
          yield* currentTarget(execution, discoverOperation);
          const page = yield* cache
            .get()
            .cache.listMembers({
              params: { ...client, workspaceId: context.workspaceId },
              query: {
                limit: maximumBotCollectionPageSize,
                ...(Predicate.isUndefined(cursor) ? {} : { cursor }),
              },
            })
            .pipe(
              Effect.timeout("30 seconds"),
              Effect.mapError(
                mapBotCacheFailure(
                  MembersKick.authorizationPolicy.policy,
                  "workspace members",
                  discoverOperation,
                  operationError,
                ),
              ),
            );
          yield* currentTarget(execution, discoverOperation);
          if (
            page.items.length > maximumBotCollectionPageSize ||
            (page.items.length === 0 && Predicate.isNotUndefined(page.nextCursor))
          ) {
            return yield* Effect.fail(
              operationError(
                discoverOperation,
                "The bot cache returned an inconsistent member page",
              ),
            );
          }
          for (const member of page.items) {
            if (seenMemberIds.has(member.userId)) {
              return yield* Effect.fail(
                operationError(discoverOperation, "The bot cache returned a duplicate member"),
              );
            }
            seenMemberIds.add(member.userId);
            if (member.roleIds.includes(context.roleId) && !scheduledIds.has(member.userId)) {
              targetIds.push(member.userId);
            }
          }
          if (Predicate.isUndefined(page.nextCursor)) {
            // Resolution precedes the entity queue. Validate the assignment again after paging.
            if (
              execution.principal.kind === "user" &&
              !(yield* roomStillMatches(context, discoverOperation))
            ) {
              return { memberIds: [] };
            }
            const { recovery, preview, reviewed } = yield* decodeMemberKickInput(execution.input);
            if (!recovery) {
              yield* currentTarget(execution, discoverOperation);
              return { memberIds: canonicalSort(targetIds) };
            }
            const outstanding = new Set(recovery.memberIds);
            const roleId = context.roleId;
            // Reserve time for workflow completion and the private reply. Older
            // previews and confirmed executions also have a bounded receipt pass.
            const deadline = preview ? recovery.receiptDeadline : undefined;
            const budget =
              deadline === undefined
                ? receiptBudgetMs
                : Math.min(receiptBudgetMs, deadline - (yield* Clock.currentTimeMillis) - 1_000);
            if (budget <= 0) return { memberIds: [] };
            // Older submissions can contain a wider recovery list than the
            // approved subset. Revalidate that subset without expanding it.
            const approved = preview ? undefined : new Set(reviewed?.memberIds);
            const candidates = targetIds.filter(
              (id) => outstanding.has(id) && (!approved || approved.has(id)),
            );
            // A large roster alone does not imply stalled reads. Keep a useful
            // timeout until a read stalls, then share the time left across batches.
            const started = yield* Clock.currentTimeMillis;
            const normalTimeout = Math.max(1, Math.min(1_000, Math.floor(budget / 3)));
            let stalled = false;
            let slowReadActive = false;
            const safe: string[] = [];
            yield* Effect.forEach(
              candidates,
              (userId, index) =>
                Effect.gen(function* () {
                  const remaining = started + budget - (yield* Clock.currentTimeMillis);
                  if (remaining <= 0) return;
                  const reserve = stalled && !slowReadActive;
                  if (reserve) slowReadActive = true;
                  const timeout =
                    stalled && !reserve
                      ? receiptReadTimeout(normalTimeout, remaining, candidates.length - index)
                      : normalTimeout;
                  yield* delivery
                    .get()
                    .delivery.findMemberRoleReceipt({
                      payload: {
                        workspace: workspaceRefFrom(client, context.workspaceId),
                        roleId,
                        userId,
                        present: false,
                        deliveryKey: makeMemberKickRemovalDeliveryKey(
                          recovery.invocationId,
                          userId,
                        ),
                      },
                    })
                    .pipe(
                      Effect.timeoutOption(timeout),
                      Effect.tap((receipt) =>
                        Effect.sync(() => {
                          if (Option.isNone(receipt)) stalled = true;
                          // Only missing or explicitly retryable reservations are safe.
                          else if (receipt.value === null) safe.push(userId);
                        }),
                      ),
                      Effect.catch(() => Effect.void),
                    );
                  if (reserve) slowReadActive = false;
                }),
              { concurrency: receiptConcurrency, discard: true },
            ).pipe(
              Effect.timeoutOrElse({
                duration: budget,
                orElse: () => Effect.void,
              }),
            );
            yield* currentTarget(execution, discoverOperation);
            return { memberIds: canonicalSort(safe) };
          }
          if (seenCursors.has(page.nextCursor)) {
            return yield* Effect.fail(
              operationError(discoverOperation, "The bot cache returned a repeated member cursor"),
            );
          }
          seenCursors.add(page.nextCursor);
          cursor = page.nextCursor;
        }
      });

    // Pin the checked source across the second lookup, including for old
    // durable contexts that only recorded the spreadsheet and revision.
    const refreshHour = Effect.fnUntraced(function* (
      execution: Parameters<typeof loadSchedule>[0],
    ) {
      const active = yield* currentTarget(execution, scheduleOperation);
      const input = yield* decodeMemberKickInput(execution.input);
      return yield* resolve({
        ...execution,
        input: { ...input, admittedTarget: targetOf(active) },
        acceptedAt: yield* Clock.currentTimeMillis,
      });
    });

    const validateCurrentSchedule = Effect.fnUntraced(function* (
      execution: Parameters<typeof loadSchedule>[0],
      memberId: string,
      hourOverride: number | undefined,
      review: NonNullable<MembersKickInput["reviewed"]>,
    ) {
      const { context } = execution;
      const current =
        hourOverride === undefined
          ? yield* refreshHour(execution)
          : { status: "ready", hour: hourOverride };
      if (
        current.status !== "ready" ||
        current.hour !== context.hour ||
        review.hour !== current.hour
      ) {
        return yield* Effect.fail(
          interactiveInvalidRequest(
            "MemberKickHourChanged",
            "The cleanup hour changed. Review /kick manual again.",
          ),
        );
      }
      const schedule = yield* loadSchedule(execution);
      if (
        !schedule.scheduleFound ||
        schedule.scheduledMemberIds.includes(memberId) ||
        !Equal.equals(schedule.scheduledMemberIds, review.scheduledMemberIds)
      ) {
        return yield* Effect.fail(
          interactiveInvalidRequest(
            "MemberKickScheduleChanged",
            "The schedule changed. Review /kick manual again.",
          ),
        );
      }
    });

    // Durable discovery and schedule actions can both have finished before recovery.
    // Refresh at the delivery boundary without rerunning any completed removal.
    const validateManualRemoval = Effect.fnUntraced(function* (
      execution: Parameters<typeof loadSchedule>[0],
      memberId: string,
      roleId: string,
    ) {
      const { context } = execution;
      const input = yield* decodeMemberKickInput(execution.input);
      const review = input.reviewed;
      if (!review?.memberIds.includes(memberId)) {
        return yield* Effect.fail(
          interactiveInvalidRequest(
            "MemberKickApprovalMissing",
            "Review /kick manual before removing this role.",
          ),
        );
      }
      yield* validateCurrentSchedule(execution, memberId, input.hour, review);
      const member = yield* cache
        .get()
        .cache.getMember({
          params: { ...client, workspaceId: context.workspaceId, userId: memberId },
        })
        .pipe(
          Effect.timeout("30 seconds"),
          Effect.mapError(
            mapBotCacheFailure(
              MembersKick.authorizationPolicy.policy,
              "workspace member",
              removeOperation,
              operationError,
            ),
          ),
        );
      if (
        review.room !== context.conversationName ||
        review.roleId !== roleId ||
        member.userId !== memberId ||
        !member.roleIds.includes(roleId) ||
        !(yield* roomStillMatches(context, removeOperation))
      ) {
        return yield* Effect.fail(
          interactiveInvalidRequest(
            "MemberKickAssignmentChanged",
            "The running room or lockdown role changed. Review /kick manual again.",
          ),
        );
      }
    });

    const removeRole: typeof MemberKickWorkflowOperations.Service.removeRole = (
      execution,
      memberId,
      attemptKey,
    ) =>
      Effect.gen(function* () {
        const { context } = execution;
        const { recovery, workspaceId } = yield* decodeMemberKickInput(execution.input);
        if (
          workspaceId !== context.workspaceId ||
          context.principalKind !== execution.principal.kind ||
          context.clientId !== clientId
        )
          return yield* Effect.fail(changed());
        const deliveryKey = recovery
          ? makeMemberKickRemovalDeliveryKey(recovery.invocationId, memberId)
          : attemptKey;
        if (Predicate.isNull(context.roleId)) {
          return yield* Effect.fail(
            operationError(removeOperation, "Resolved member cleanup role is missing"),
          );
        }
        const payload = {
          workspace: workspaceRefFrom(client, context.workspaceId),
          userId: memberId,
          roleId: context.roleId,
          present: false,
          deliveryKey,
        };
        const manual = execution.principal.kind === "user";
        const mapError = mapDeliveryFailure(
          MembersKick.authorizationPolicy.policy,
          removeOperation,
          "member role",
          false,
          "The member role removal was rejected",
          operationError,
        );
        // A delivery can commit before the durable action records its result. Only a
        // read-only lookup is safe until the current membership has been checked.
        const lookup = () =>
          reauthorize(execution, removeOperation).pipe(
            Effect.andThen(() =>
              delivery
                .get()
                .delivery.findMemberRoleReceipt({ payload })
                .pipe(Effect.timeout("30 seconds"), Effect.mapError(mapError)),
            ),
          );
        // A confirmed original delivery is evidence only. A missing receipt
        // still requires all applicable checks against the current target.
        let receipt = yield* lookup();
        if (receipt === null) {
          if (manual) yield* validateManualRemoval(execution, memberId, context.roleId);
          yield* reauthorize(execution, removeOperation);
          yield* currentTarget(execution, removeOperation);
          receipt = yield* delivery
            .get()
            .delivery.setMemberRole({ payload })
            .pipe(
              Effect.timeout("30 seconds"),
              Effect.mapError(mapError),
              Effect.catch((error) =>
                Effect.gen(function* () {
                  if (!manual) return yield* Effect.fail(error);
                  // A failed read cannot turn a lost write into a definite rejection.
                  const recovered = yield* lookup().pipe(Effect.catch(() => Effect.succeed(null)));
                  if (recovered) return recovered;
                  if (Predicate.isTagged("MemberKickWorkflowOperationsError")(error))
                    return yield* Effect.fail(
                      interactiveDeliveryRejected(removeOperation, "Removal outcome unknown", true),
                    );
                  return yield* Effect.fail(error);
                }),
              ),
            );
        }
        return validateRoleReceipt(receipt, {
          clientId,
          workspaceId: context.workspaceId,
          memberId,
          roleId: context.roleId,
          deliveryKey,
        })
          ? receipt
          : yield* Effect.fail(
              interactiveDeliveryRejected(
                removeOperation,
                "The member role removal receipt conflicted with the request",
                true,
              ),
            );
      });

    const respond: typeof MemberKickWorkflowOperations.Service.respond = (
      execution,
      message,
      deliveryKey,
      recoveryRequired,
    ) =>
      Effect.gen(function* () {
        yield* reauthorize(execution, responseOperation);
        const committedReference = recoveryRequired
          ? makeMemberKickSerializationKey(
              execution.context.clientId,
              execution.context.workspaceId,
              execution.context.runningConversationId,
              execution.context.hour,
              execution.context.roleId,
            )
          : undefined;
        const input = yield* decodeMemberKickInput(execution.input);
        if (Predicate.isUndefined(input.responseReference)) {
          return yield* Effect.fail(
            interactiveInvalidRequest(
              "MissingMemberKickResponse",
              "User member cleanup requires a response reference",
            ),
          );
        }
        if (execution.context.status === "ready")
          yield* currentTarget(execution, responseOperation).pipe(
            Effect.catch((error) =>
              Effect.fail(
                recoveryRequired
                  ? interactiveDeliveryRejected(
                      responseOperation,
                      "Cleanup response target could not be verified",
                      true,
                      committedReference,
                    )
                  : error,
              ),
            ),
          );
        const receipt = yield* delivery
          .get()
          .delivery.respond({
            payload: { responseReference: input.responseReference, deliveryKey, message },
          })
          .pipe(
            Effect.timeout("30 seconds"),
            Effect.mapError(
              mapDeliveryFailure(
                MembersKick.authorizationPolicy.policy,
                responseOperation,
                "response",
                recoveryRequired,
                "The member cleanup response was rejected",
                operationError,
                committedReference,
              ),
            ),
          );
        return validateResponseReceipt(receipt, deliveryKey, input.responseReference)
          ? receipt
          : yield* Effect.fail(
              interactiveDeliveryRejected(
                responseOperation,
                "The member cleanup response receipt conflicted with the request",
                recoveryRequired,
                committedReference,
              ),
            );
      });

    return { discoverTargets, loadSchedule, removeRole, resolve, respond };
  }),
);

export const makeMemberKickResultMessage = (
  context: MemberKickContext,
  removedMemberIds: ReadonlyArray<string>,
  failedCount: number,
): typeof BotOutboundMessage.Type => {
  const content = Match.value(context.status).pipe(
    Match.when("tooEarly", () => [
      { type: "text" as const, text: "Cannot kick out until next hour starts" },
    ]),
    Match.when("missingRole", () => [
      { type: "text" as const, text: "No lockdown role configured. No roles removed." },
    ]),
    Match.when("ready", () => {
      if (removedMemberIds.length > 75)
        return [
          {
            type: "text" as const,
            text: `Removed the lockdown role from ${removedMemberIds.length} members. ${failedCount} removals failed.`,
          },
        ];
      const removalSummary =
        removedMemberIds.length === 0
          ? [{ type: "text" as const, text: "No lockdown roles removed" }]
          : [
              { type: "text" as const, text: "Removed the lockdown role from " },
              ...removedMemberIds.flatMap((userId, index) => [
                ...(index === 0 ? [] : [{ type: "text" as const, text: " " }]),
                { type: "userMention" as const, userId },
              ]),
            ];
      return failedCount === 0
        ? removalSummary
        : [
            ...removalSummary,
            { type: "text" as const, text: `; ${failedCount} role removal(s) failed` },
          ];
    }),
    Match.exhaustive,
  );
  return { content, allowedMentions: "none" };
};

export const makeMissingScheduleMemberKickMessage = (): typeof BotOutboundMessage.Type => ({
  content: "No schedule found for this conversation and hour; no roles removed",
  allowedMentions: "none",
});
