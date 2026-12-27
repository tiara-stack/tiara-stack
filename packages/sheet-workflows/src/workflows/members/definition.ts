import { Array as Arr, Cause, Effect, Equal, Exit, Match, Option } from "effect";
import { ClusterSchema } from "effect/unstable/cluster";
import { Workflow } from "effect/unstable/workflow";
import { makeAction } from "effect-zero-workflow";
import { workflowContractKey } from "effect-zero-workflow/contract";
import {
  DeliveryReceipt,
  RespondReceipt,
  SetMemberRoleReceipt,
  type BotOutboundMessage,
} from "sheet-bot-api";
import {
  InteractiveDeclaredFailure,
  MembersKick,
  type KickReport,
  formatKickReport,
  makeMemberKickRemovalDeliveryKey,
} from "sheet-workflow-contracts";
import { config } from "@/config";
import { MemberKickEntity } from "@/entities/memberKick";
import {
  interactiveDeliveryRejected,
  preserveInteractiveDeclaredFailure as preserveDeclaredFailure,
} from "../shared/interactive";
import { memberSheetWorkflowDefinitionVersion } from "./catalog";
import {
  makeMemberKickActionKey,
  makeMemberKickResponseDeliveryKey,
  makeMemberKickSerializationKey,
} from "./keys";
import {
  decodeMemberKickInput,
  makeMemberKickResultMessage,
  makeMissingScheduleMemberKickMessage,
} from "./operations";
import {
  MemberKickContext,
  MemberKickExecution,
  MemberKickRemovalExecution,
  MemberKickResolvedExecution,
  MemberKickResponseExecution,
  MemberKickSchedule,
  MemberKickScheduleExecution,
  MemberKickTargets,
} from "./schema";
import { MemberKickWorkflowOperations } from "./service";

const name = workflowContractKey(MembersKick);
const actionName = MembersKick.identity;

const executeResolveAction = (execution: typeof MemberKickExecution.Type) =>
  Effect.gen(function* () {
    const operations = yield* MemberKickWorkflowOperations;
    return yield* preserveDeclaredFailure(operations.resolve(execution));
  });

const executeLoadScheduleAction = (execution: typeof MemberKickResolvedExecution.Type) =>
  Effect.gen(function* () {
    const operations = yield* MemberKickWorkflowOperations;
    return yield* preserveDeclaredFailure(operations.loadSchedule(execution));
  });

const executeDiscoverTargetsAction = (execution: typeof MemberKickScheduleExecution.Type) =>
  Effect.gen(function* () {
    const operations = yield* MemberKickWorkflowOperations;
    return yield* preserveDeclaredFailure(
      operations.discoverTargets(execution, execution.schedule),
    );
  });

const executeRemoveRoleAction = (execution: typeof MemberKickRemovalExecution.Type) =>
  Effect.gen(function* () {
    const operations = yield* MemberKickWorkflowOperations;
    return yield* preserveDeclaredFailure(
      operations
        .removeRole(
          execution,
          execution.memberId,
          makeMemberKickRemovalDeliveryKey(execution.invocationId, execution.memberId),
        )
        .pipe(
          Effect.catchTag("MemberKickWorkflowOperationsError", (error) =>
            execution.principal.kind === "user"
              ? Effect.fail(
                  interactiveDeliveryRejected(
                    "members.kick.remove-member-role",
                    "Removal outcome unknown",
                    true,
                  ),
                )
              : Effect.die(error),
          ),
        ),
    );
  });

const executeRespondAction = (execution: typeof MemberKickResponseExecution.Type) =>
  Effect.gen(function* () {
    const operations = yield* MemberKickWorkflowOperations;
    return yield* preserveDeclaredFailure(
      operations.respond(
        execution,
        execution.message,
        makeMemberKickResponseDeliveryKey(execution.invocationId),
        execution.recoveryRequired,
      ),
    );
  });

const ResolveMemberKickContextAction = makeAction({
  name: `${actionName}.resolve-member-kick-context`,
  version: memberSheetWorkflowDefinitionVersion,
  shardGroup: "dispatch",
  input: MemberKickExecution,
  success: MemberKickContext,
  error: InteractiveDeclaredFailure,
  idempotencyKey: ({ invocationId }) =>
    makeMemberKickActionKey(invocationId, "resolve-member-kick-context"),
  execute: executeResolveAction,
});

const LoadMemberKickScheduleAction = makeAction({
  name: `${actionName}.load-member-kick-schedule`,
  version: memberSheetWorkflowDefinitionVersion,
  shardGroup: "dispatch",
  input: MemberKickResolvedExecution,
  success: MemberKickSchedule,
  error: InteractiveDeclaredFailure,
  idempotencyKey: ({ invocationId }) =>
    makeMemberKickActionKey(invocationId, "load-member-kick-schedule"),
  execute: executeLoadScheduleAction,
});

const DiscoverMemberKickTargetsAction = makeAction({
  name: `${actionName}.discover-member-kick-targets`,
  version: memberSheetWorkflowDefinitionVersion,
  shardGroup: "dispatch",
  input: MemberKickScheduleExecution,
  success: MemberKickTargets,
  error: InteractiveDeclaredFailure,
  idempotencyKey: ({ invocationId }) =>
    makeMemberKickActionKey(invocationId, "discover-member-kick-targets"),
  execute: executeDiscoverTargetsAction,
});

const RemoveMemberRoleAction = makeAction({
  name: `${actionName}.remove-member-role`,
  version: memberSheetWorkflowDefinitionVersion,
  shardGroup: "dispatch",
  input: MemberKickRemovalExecution,
  success: SetMemberRoleReceipt,
  error: InteractiveDeclaredFailure,
  idempotencyKey: ({ invocationId, memberId }) =>
    makeMemberKickActionKey(invocationId, "remove-member-role", memberId),
  execute: executeRemoveRoleAction,
});

const DeliverMemberKickResultAction = makeAction({
  name: `${actionName}.deliver-member-kick-result`,
  version: memberSheetWorkflowDefinitionVersion,
  shardGroup: "dispatch",
  input: MemberKickResponseExecution,
  success: RespondReceipt,
  error: InteractiveDeclaredFailure,
  idempotencyKey: ({ invocationId }) =>
    makeMemberKickActionKey(invocationId, "deliver-member-kick-result"),
  execute: executeRespondAction,
});

export const MembersKickWorkflow = Workflow.make({
  name,
  payload: MemberKickExecution,
  success: MembersKick.success,
  error: InteractiveDeclaredFailure,
  idempotencyKey: ({ invocationId }) => invocationId,
}).annotate(ClusterSchema.ShardGroup, () => "dispatch");

type DeclaredFailure = typeof InteractiveDeclaredFailure.Type;

// Failure extraction and public receipt assembly follow the established post-commit audit shape.
// fallow-ignore-next-line code-duplication
const failureFrom = (exit: Exit.Exit<unknown, DeclaredFailure>) =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

const publicResult = (
  context: typeof MemberKickContext.Type,
  status: "removed" | "empty" | "tooEarly" | "missingRole",
  removedMemberIds: ReadonlyArray<string>,
  deliveryReceipts: ReadonlyArray<typeof DeliveryReceipt.Type>,
): typeof MembersKick.success.Type => ({
  workspaceId: context.workspaceId,
  runningConversationId: context.runningConversationId,
  hour: context.hour,
  roleId: context.roleId,
  removedMemberIds,
  status,
  deliveryReceipts,
});

const responseMessageFor = (
  context: typeof MemberKickContext.Type,
  scheduleFound: boolean,
  removedMemberIds: ReadonlyArray<string>,
  failedCount: number,
): typeof BotOutboundMessage.Type =>
  context.status === "ready" && !scheduleFound
    ? makeMissingScheduleMemberKickMessage()
    : makeMemberKickResultMessage(context, removedMemberIds, failedCount);

const roleRemovalFailure = (
  context: typeof MemberKickContext.Type,
  removedMemberIds: ReadonlyArray<string>,
): DeclaredFailure =>
  interactiveDeliveryRejected(
    "members.kick.remove-member-role",
    "Failed to remove the cleanup role from some members",
    removedMemberIds.length > 0,
    removedMemberIds.length > 0
      ? makeMemberKickSerializationKey(
          context.clientId,
          context.workspaceId,
          context.runningConversationId,
          context.hour,
          context.roleId,
        )
      : undefined,
  );

const respondIfUser = <RRespond>(
  execution: typeof MemberKickResolvedExecution.Type,
  message: typeof BotOutboundMessage.Type,
  recoveryRequired: boolean,
  respond: (
    execution: typeof MemberKickResponseExecution.Type,
  ) => Effect.Effect<typeof RespondReceipt.Type, DeclaredFailure, RRespond>,
) =>
  execution.context.principalKind === "user"
    ? Effect.map(Effect.exit(respond({ ...execution, message, recoveryRequired })), (exit) => ({
        attempted: true as const,
        exit,
      }))
    : Effect.succeed({ attempted: false as const });

type RemovalExit = Exit.Exit<typeof SetMemberRoleReceipt.Type, DeclaredFailure>;

// Polling the original action ID reads the journal without starting a new removal.
const completedRemoval = Effect.fnUntraced(function* (
  execution: typeof MemberKickRemovalExecution.Type,
) {
  const workflow = RemoveMemberRoleAction.workflow;
  const result = yield* workflow.poll(yield* workflow.executionId(execution));
  if (Option.isNone(result) || result.value._tag !== "Complete") return Option.none();
  return Option.some(result.value.exit);
});

export const makeMembersKickSerializedWorkflowBody = <
  RLoad,
  RDiscover,
  RRemove,
  RRespond,
  RCompleted,
>(actions: {
  readonly loadSchedule: (
    execution: typeof MemberKickResolvedExecution.Type,
  ) => Effect.Effect<typeof MemberKickSchedule.Type, DeclaredFailure, RLoad>;
  readonly discoverTargets: (
    execution: typeof MemberKickScheduleExecution.Type,
  ) => Effect.Effect<typeof MemberKickTargets.Type, DeclaredFailure, RDiscover>;
  readonly completedRemoval: (
    execution: typeof MemberKickRemovalExecution.Type,
  ) => Effect.Effect<Option.Option<RemovalExit>, never, RCompleted>;
  readonly removeRole: (
    execution: typeof MemberKickRemovalExecution.Type,
  ) => Effect.Effect<typeof SetMemberRoleReceipt.Type, DeclaredFailure, RRemove>;
  readonly respond: (
    execution: typeof MemberKickResponseExecution.Type,
  ) => Effect.Effect<typeof RespondReceipt.Type, DeclaredFailure, RRespond>;
  readonly removalConcurrency: number;
}) =>
  // CollectAll failure precedence is easier to audit as one serialized workflow transaction.
  // fallow-ignore-next-line complexity
  Effect.fnUntraced(function* (execution: typeof MemberKickResolvedExecution.Type) {
    const { context } = execution;
    const input = yield* decodeMemberKickInput(execution.input);
    if (context.status !== "ready") {
      if (input.preview) return publicResult(context, context.status, [], []);
      const message = responseMessageFor(context, false, [], 0);
      const response = yield* respondIfUser(execution, message, false, actions.respond);
      if (response.attempted && Exit.isFailure(response.exit)) {
        return yield* Effect.failCause(response.exit.cause);
      }
      const receipts =
        response.attempted && Exit.isSuccess(response.exit) ? [response.exit.value] : [];
      return publicResult(context, context.status, [], receipts);
    }

    const schedule = yield* actions.loadSchedule(execution);
    const targets = schedule.scheduleFound
      ? yield* actions.discoverTargets({ ...execution, schedule })
      : { memberIds: [] };
    let recorded: ReadonlyArray<{ memberId: string; exit: RemovalExit }> | undefined;
    if (execution.principal.kind === "user") {
      const review = {
        room: context.conversationName,
        hour: context.hour,
        roleId: context.roleId,
        scheduledMemberIds: schedule.scheduledMemberIds,
        memberIds: targets.memberIds,
      };
      if (input.preview) return { ...publicResult(context, "empty", [], []), review };
      if (!Equal.equals(input.reviewed, review)) {
        // Older invocations may have finished only some actions. Never start missing ones.
        recorded =
          input.reviewed === undefined
            ? Arr.getSomes(
                yield* Effect.forEach(
                  targets.memberIds,
                  (memberId) =>
                    actions
                      .completedRemoval({ ...execution, memberId })
                      .pipe(Effect.map(Option.map((exit) => ({ memberId, exit })))),
                  { concurrency: actions.removalConcurrency },
                ),
              )
            : [];
        if (recorded.length === 0) {
          const receipt = yield* actions.respond({
            ...execution,
            message: {
              content:
                "Cleanup details changed or approval is missing. No new removals started. Review /kick manual again.",
              allowedMentions: "none",
            },
            recoveryRequired: false,
          });
          return publicResult(context, "empty", [], [receipt]);
        }
      }
    }
    const removals =
      recorded ??
      (yield* Effect.forEach(
        targets.memberIds,
        (memberId) =>
          Effect.exit(actions.removeRole({ ...execution, memberId })).pipe(
            Effect.map((exit) => ({ memberId, exit })),
          ),
        { concurrency: actions.removalConcurrency },
      ));
    const removalReceipts = removals.flatMap(({ exit }) =>
      Exit.isSuccess(exit) ? [exit.value] : [],
    );
    const removedMemberIds = removalReceipts.map((receipt) => receipt.target.userId);
    const failedCount = removals.length - removalReceipts.length;
    const failedMemberIds: string[] = [];
    const uncertainMemberIds: string[] = [];
    for (const { memberId, exit } of removals) {
      if (Exit.isSuccess(exit)) continue;
      const error = failureFrom(exit);
      if (!error || (error._tag === "DeliveryRejected" && error.recoveryRequired))
        uncertainMemberIds.push(memberId);
      else failedMemberIds.push(memberId);
    }
    const report: KickReport | undefined =
      input.reviewed && removals.length > 0
        ? {
            workspaceId: context.workspaceId,
            conversationId: context.runningConversationId,
            reviewed: input.reviewed,
            ...(input.hour === undefined ? {} : { hour: input.hour }),
            removedMemberIds,
            failedMemberIds,
            uncertainMemberIds,
          }
        : undefined;
    const message =
      report && input.requestNumber
        ? {
            content: formatKickReport(
              report,
              input.requestNumber,
              input.recovery ? "retry" : "request",
            ),
            allowedMentions: "none" as const,
          }
        : responseMessageFor(context, schedule.scheduleFound, removedMemberIds, failedCount);
    const response = yield* respondIfUser(
      execution,
      message,
      removedMemberIds.length > 0 || uncertainMemberIds.length > 0,
      actions.respond,
    );

    if (failedCount > 0) {
      yield* Effect.logWarning("Member cleanup completed with failed role removals").pipe(
        Effect.annotateLogs({
          workspaceId: context.workspaceId,
          runningConversationId: context.runningConversationId,
          removedMemberIds,
          dispositions: removals.map(({ exit, memberId }) => ({
            memberId,
            status: Exit.match(exit, {
              onSuccess: () => "confirmed",
              onFailure: () => (uncertainMemberIds.includes(memberId) ? "uncertain" : "failed"),
            }),
            ...(Exit.isFailure(exit) ? { failureTag: failureFrom(exit)?._tag ?? "Defect" } : {}),
          })),
          responseStatus: response.attempted
            ? Exit.match(response.exit, {
                onSuccess: () => "confirmed",
                onFailure: (cause) =>
                  Option.getOrUndefined(Cause.findErrorOption(cause))?._tag ?? "Defect",
              })
            : "not-applicable",
        }),
      );
      const failure = roleRemovalFailure(context, removedMemberIds);
      if (report && failure._tag === "DeliveryRejected")
        return yield* Effect.fail({
          ...failure,
          recoveryRequired: failure.recoveryRequired || uncertainMemberIds.length > 0,
          kickReport: report,
        });
      return yield* Effect.fail(failure);
    }

    if (response.attempted && Exit.isFailure(response.exit)) {
      const failure = failureFrom(response.exit);
      if (report && failure?._tag === "DeliveryRejected")
        return yield* Effect.fail({ ...failure, kickReport: report });
      if (
        report &&
        failure?._tag !== "AuthorizationRevoked" &&
        (failure || Cause.hasDies(response.exit.cause))
      )
        return yield* Effect.fail({
          _tag: "DeliveryRejected" as const,
          operation: "members.kick.deliver-member-kick-result",
          message: "Cleanup finished but the private response was not confirmed",
          recoveryRequired: true,
          kickReport: report,
        });
      return yield* Effect.failCause(response.exit.cause);
    }
    const responseReceipts =
      response.attempted && Exit.isSuccess(response.exit) ? [response.exit.value] : [];
    return publicResult(
      context,
      removedMemberIds.length > 0 ? "removed" : "empty",
      removedMemberIds,
      [...removalReceipts, ...responseReceipts],
    );
  });

export const runMembersKickSerialized = (execution: typeof MemberKickResolvedExecution.Type) =>
  Effect.gen(function* () {
    const removalConcurrency = yield* preserveDeclaredFailure(config.autoKickConcurrency);
    return yield* makeMembersKickSerializedWorkflowBody({
      loadSchedule: (input) => LoadMemberKickScheduleAction.await(input),
      discoverTargets: (input) => DiscoverMemberKickTargetsAction.await(input),
      completedRemoval,
      removeRole: (input) => RemoveMemberRoleAction.await(input),
      respond: (input) => DeliverMemberKickResultAction.await(input),
      removalConcurrency,
    })(execution);
  });

const runThroughEntity = (execution: typeof MemberKickResolvedExecution.Type) =>
  Effect.gen(function* () {
    const clientFor = yield* MemberKickEntity.client;
    return yield* clientFor(
      makeMemberKickSerializationKey(
        execution.context.clientId,
        execution.context.workspaceId,
        execution.context.runningConversationId,
        execution.context.hour,
        execution.context.roleId,
      ),
    ).run(execution);
  }).pipe(preserveDeclaredFailure);

export const makeMembersKickWorkflowBody = <RResolve, RReady, RTerminal>(actions: {
  readonly resolve: (
    execution: typeof MemberKickExecution.Type,
  ) => Effect.Effect<typeof MemberKickContext.Type, DeclaredFailure, RResolve>;
  readonly runReady: (
    execution: typeof MemberKickResolvedExecution.Type,
  ) => Effect.Effect<typeof MembersKick.success.Type, DeclaredFailure, RReady>;
  readonly runTerminal: (
    execution: typeof MemberKickResolvedExecution.Type,
  ) => Effect.Effect<typeof MembersKick.success.Type, DeclaredFailure, RTerminal>;
}) =>
  Effect.fnUntraced(function* (execution: typeof MemberKickExecution.Type) {
    const context = yield* actions.resolve(execution);
    const resolvedExecution = { ...execution, context };
    return yield* Match.value(context.status).pipe(
      Match.when("ready", () => actions.runReady(resolvedExecution)),
      Match.when("tooEarly", () => actions.runTerminal(resolvedExecution)),
      Match.when("missingRole", () => actions.runTerminal(resolvedExecution)),
      Match.exhaustive,
    );
  });

export const makeMembersKickDefinition = () => ({
  contract: MembersKick,
  workflow: MembersKickWorkflow,
  actions: [
    ResolveMemberKickContextAction,
    LoadMemberKickScheduleAction,
    DiscoverMemberKickTargetsAction,
    RemoveMemberRoleAction,
    DeliverMemberKickResultAction,
  ] as const,
  workflowLayer: MembersKickWorkflow.toLayer(
    makeMembersKickWorkflowBody({
      resolve: (execution) => ResolveMemberKickContextAction.await(execution),
      runReady: runThroughEntity,
      runTerminal: runMembersKickSerialized,
    }),
  ),
});
