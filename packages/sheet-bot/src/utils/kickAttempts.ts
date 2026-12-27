import type { Unstorage } from "dfx-discord-utils/discord/cache";
import { Cache, Clock, Effect, Match, Option, Predicate, Schema } from "effect";
import { workspaceRefFrom } from "sheet-bot-api";
import { decodeWorkflowInvocationId } from "sheet-workflow-http-client";
import { config } from "../config";
import type { BotCapabilityStoreShape } from "../services/botCapabilityStore";
import { makeMemberKickRemovalDeliveryKey, type KickReport } from "sheet-workflow-contracts";
import type { Outcome } from "./requestObservation";
import type { RequestRecord } from "./requestReceipt";

type Storage = typeof Unstorage.Service;
type Reference = typeof RequestRecord.Type.reference;
type Observe = (reference: Reference) => Effect.Effect<Option.Option<Outcome>, unknown>;
const attemptKey = (owner: string, number: string, root: string) =>
  `lockdown-attempts:{${owner}:${number}}:${root}`;

// One ordered entry per confirmation. Concurrent attempts cannot overwrite each other.
const Attempt = Schema.fromJsonString(
  Schema.Tuple([
    Schema.String,
    Schema.String.check(Schema.isUUID()),
    Schema.Union([Schema.Array(Schema.String), Schema.Literal("rejected")]),
  ]),
);
export const recordKickAttempt = (
  storage: Storage,
  {
    owner,
    number,
    root,
    confirmation,
    invocationId,
    ids,
  }: {
    owner: string;
    number: string;
    root: string;
    confirmation: string;
    invocationId: string;
    ids: readonly string[];
  },
) =>
  Effect.gen(function* () {
    const append = (value: readonly string[] | "rejected") =>
      Schema.encodeEffect(Attempt)([confirmation.padStart(20, "0"), invocationId, value]).pipe(
        Effect.flatMap((entry) =>
          Effect.tryPromise(() =>
            storage.addOrderedMember(attemptKey(owner, number, root), entry, 30 * 24 * 60 * 60),
          ),
        ),
      );
    yield* append(ids);
    // Append a marker for this invocation only. Never remove another concurrent attempt.
    return { reject: append("rejected") };
  });

const readAttempts = (storage: Storage, key: string) =>
  Effect.gen(function* () {
    const entries: string[] = [];
    let before: string | undefined;
    while (true) {
      const page = yield* Effect.tryPromise(() => storage.orderedPage(key, before, 32));
      entries.push(...page);
      if (page.length < 32) break;
      before = page.at(-1);
    }
    const decoded = yield* Effect.forEach(entries.reverse(), (entry) =>
      Schema.decodeUnknownEffect(Attempt)(entry),
    );
    const rejected = new Set(
      decoded.filter(([, , value]) => value === "rejected").map(([, id]) => id),
    );
    return decoded.flatMap(([, invocationId, ids]) =>
      ids === "rejected" || rejected.has(invocationId) ? [] : [{ invocationId, ids }],
    );
  });

export const kickFailure = (result: Outcome | undefined, workspaceId: string) =>
  Match.value(result).pipe(
    Match.when(
      { _tag: "Failure", failure: { _tag: "Declared", error: { _tag: "DeliveryRejected" } } },
      ({ failure }) => {
        const report = failure.error.kickReport;
        if (report?.workspaceId === workspaceId) return { error: failure.error, report };
      },
    ),
    Match.orElse(() => undefined),
  );

const successfulKick = (result: Outcome | undefined) =>
  Match.value(result).pipe(
    Match.when({ _tag: "Success" }, ({ value }) =>
      Predicate.hasProperty(value, "removedMemberIds") ? value : undefined,
    ),
    Match.orElse(() => undefined),
  );

const attemptResult = (result: Outcome | undefined, workspaceId: string) => {
  const value = successfulKick(result);
  if (!value) return kickFailure(result, workspaceId)?.report;
  if (value.status !== "removed") return "skipped" as const;
  return {
    workspaceId: value.workspaceId,
    conversationId: value.runningConversationId,
    reviewed: value,
    removedMemberIds: value.removedMemberIds,
    failedMemberIds: Array<string>(),
  };
};

const dispositions = (result: Outcome | undefined, original: KickReport) => {
  const outcome = attemptResult(result, original.workspaceId);
  if (outcome === "skipped") return outcome;
  if (
    outcome &&
    outcome.workspaceId === original.workspaceId &&
    outcome.conversationId === original.conversationId &&
    outcome.reviewed.hour === original.reviewed.hour &&
    outcome.reviewed.roleId === original.reviewed.roleId
  )
    return outcome;
};

type AttemptOutcome = { invocationId: string; ids: readonly string[]; result: Outcome | undefined };

const unresolvedMembers = (report: KickReport, attempts: readonly AttemptOutcome[] | undefined) => {
  // An unreadable index cannot prove that any outstanding member is safe.
  if (!attempts) return new Set([...report.failedMemberIds, ...report.uncertainMemberIds]);
  return new Set(
    attempts.flatMap(({ result, ids }) => (!result || result._tag === "Pending" ? ids : [])),
  );
};

const reconcile = (
  report: KickReport,
  attempts: readonly AttemptOutcome[] | undefined,
  retry: boolean,
): KickReport => {
  const done = new Set(report.removedMemberIds);
  const failed = new Set(report.failedMemberIds);
  const unresolved = unresolvedMembers(report, attempts);
  for (const { ids, result } of attempts ?? []) {
    const outcome = dispositions(result, report);
    if (outcome === "skipped") continue;
    for (const id of ids) {
      if (outcome?.removedMemberIds.includes(id)) done.add(id);
      if (outcome?.failedMemberIds.includes(id)) failed.add(id);
      else failed.delete(id);
    }
  }
  // An earlier success remains final even if a concurrent retry has no response.
  for (const id of unresolved) failed.delete(id);
  const outstanding = report.reviewed.memberIds.filter(
    (id) => !done.has(id) && !(retry && unresolved.has(id)),
  );
  return {
    ...report,
    removedMemberIds: report.reviewed.memberIds.filter((id) => done.has(id)),
    failedMemberIds: outstanding.filter((id) => failed.has(id)),
    uncertainMemberIds: outstanding.filter((id) => !failed.has(id)),
  };
};

type Lookup = BotCapabilityStoreShape["findMemberRoleReceipt"];

// The store can acquire a completed receipt after the original workflow has
// finished, including when there was never another confirmation.
const confirmedRemovals = (report: KickReport, root: string, lookup: Lookup, duration: number) =>
  Effect.gen(function* () {
    const roleId = report.reviewed.roleId;
    if (!roleId) return [];
    const invocationId = yield* decodeWorkflowInvocationId(root);
    const clientId = yield* config.sheetBotClientId;
    const workspace = workspaceRefFrom({ platform: "discord", clientId }, report.workspaceId);
    const outstanding = [...report.failedMemberIds, ...report.uncertainMemberIds];
    // Keep completed lookups when the shared deadline interrupts the remaining reads.
    const confirmed = new Set<string>();
    yield* Effect.forEach(
      outstanding,
      (userId) => {
        const deliveryKey = makeMemberKickRemovalDeliveryKey(invocationId, userId);
        return lookup({ workspace, userId, roleId, deliveryKey, present: false }).pipe(
          Effect.map(
            (receipt) =>
              receipt?.deliveryKey === deliveryKey &&
              receipt.target.userId === userId &&
              receipt.target.roleId === roleId &&
              receipt.target.workspace.workspaceId === report.workspaceId &&
              receipt.target.workspace.client.platform === workspace.client.platform &&
              receipt.target.workspace.client.clientId === clientId,
          ),
          Effect.tap((matches) =>
            Effect.sync(() => {
              if (matches) confirmed.add(userId);
            }),
          ),
          Effect.catch(() => Effect.void),
        );
      },
      { concurrency: 8, discard: true },
    ).pipe(Effect.timeoutOrElse({ duration, orElse: () => Effect.void }));
    return outstanding.filter((id) => confirmed.has(id));
  });

// Retain terminal observations in memory only. Every lookup still verifies the
// original request, authorizes the caller and reads the latest attempt list.
export const makeKickProgress = Cache.make({
  capacity: 128,
  timeToLive: "10 minutes",
  lookup: (_key: string) => Effect.sync(() => ({ next: 0, terminal: new Map<string, Outcome>() })),
});
type Progress = Effect.Success<typeof makeKickProgress>;

const observeAttempts = (
  storage: Storage,
  key: string,
  reference: Reference,
  observe: Observe,
  deadline: number,
  progress: Progress,
) =>
  Effect.gen(function* () {
    // Fill slots in confirmation order. A timed-out or unstarted observation
    // retains its member IDs and cannot erase a success in another slot.
    let outcomes: AttemptOutcome[] | undefined;
    const collect = Effect.gen(function* () {
      const attempts = yield* readAttempts(storage, key);
      const state = yield* Cache.get(progress, key);
      outcomes = attempts.map(({ invocationId, ids }) => ({
        invocationId,
        ids,
        result: state.terminal.get(invocationId),
      }));
      // Rotate only the read order. Reconciliation always uses confirmation order.
      const queue = outcomes
        .map((attempt, index) => ({ attempt, index }))
        .filter(({ attempt }) => !attempt.result);
      const pivot = queue.findIndex(({ index }) => index >= state.next);
      const ordered = pivot > 0 ? [...queue.slice(pivot), ...queue.slice(0, pivot)] : queue;
      yield* Effect.forEach(
        ordered,
        ({ attempt, index }) => {
          state.next = (index + 1) % attempts.length;
          return observe({ ...reference, invocationId: attempt.invocationId }).pipe(
            Effect.tap((value) =>
              Effect.sync(() => {
                attempt.result = Option.getOrUndefined(value);
                if (attempt.result && attempt.result._tag !== "Pending")
                  state.terminal.set(attempt.invocationId, attempt.result);
              }),
            ),
            Effect.catch(() => Effect.void),
          );
        },
        { concurrency: 4, discard: true },
      );
    });
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining > 0)
      yield* collect.pipe(
        Effect.timeoutOrElse({ duration: Math.min(remaining, 5_000), orElse: () => Effect.void }),
        Effect.catch(() => Effect.void),
      );
    return outcomes;
  });

export const observeWithKickAttempts = (
  storage: Storage,
  owner: string,
  number: string,
  record: typeof RequestRecord.Type,
  observe: Observe,
  lookup: Lookup | undefined,
  mode: { kind: "status"; deadline: number } | { kind: "retry" },
  progress: Progress,
) =>
  Effect.gen(function* () {
    const original = yield* observe(record.reference);
    if (record.reference.contractIdentity !== "members.kick" || Option.isNone(original))
      return original;
    const failure = kickFailure(original.value, record.workspaceId);
    if (!failure) return original;
    const { error, report } = failure;
    // Both optional phases must finish before the outer response timeout.
    const deadline =
      mode.kind === "status" ? mode.deadline - 500 : (yield* Clock.currentTimeMillis) + 7_000;
    const outcomes = yield* observeAttempts(
      storage,
      attemptKey(owner, number, record.reference.invocationId),
      record.reference,
      observe,
      deadline,
      progress,
    );
    const latest = reconcile(report, outcomes, mode.kind === "retry");
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    const confirmed =
      lookup && remaining > 0
        ? yield* confirmedRemovals(
            latest,
            record.reference.invocationId,
            lookup,
            Math.min(remaining, 2_000),
          )
        : [];
    const updated = confirmed.length
      ? {
          ...latest,
          removedMemberIds: [...latest.removedMemberIds, ...confirmed],
          failedMemberIds: latest.failedMemberIds.filter((id) => !confirmed.includes(id)),
          uncertainMemberIds: latest.uncertainMemberIds.filter((id) => !confirmed.includes(id)),
        }
      : latest;
    return Option.some<Outcome>({
      _tag: "Failure",
      failure: { _tag: "Declared", error: { ...error, kickReport: updated } },
    });
  });
