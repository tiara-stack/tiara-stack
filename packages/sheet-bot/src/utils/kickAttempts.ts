import type { SheetWorkflowHttpClientShape } from "../services/sheetWorkflowHttp";
import type { Unstorage } from "dfx-discord-utils/discord/cache";
import { Cache, Clock, Effect, Match, Option, Predicate, Schema } from "effect";
import { BotDependencyUnavailable, workspaceRefFrom } from "sheet-bot-api";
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

const attemptTtl = 30 * 24 * 60 * 60;
const dispatchKey = (key: string, id: string) => key + ":dispatch:" + id;

type ObservationMode =
  | { kind: "status"; deadline: number }
  | {
      kind: "retry";
      matchesTarget: (report: KickReport) => boolean;
      reservePreview?: SheetWorkflowHttpClientShape["enqueueMembersKick"] | undefined;
    };

// A dispatch claim can commit just before a crash. Only an accepted preview
// with the SAME invocation ID proves a removal cannot have won that race:
// the workflow store rejects reuse with a different payload. An absent run,
// conflict, denied reservation or lost acknowledgement alone proves nothing.
const reserveUnusedInvocation = (mode: ObservationMode, report: KickReport, id: string) =>
  Effect.gen(function* () {
    if (mode.kind !== "retry" || !mode.reservePreview) return false;
    const invocationId = yield* decodeWorkflowInvocationId(id);
    const ref = yield* mode.reservePreview(
      {
        workspaceId: report.workspaceId,
        conversationId: report.conversationId,
        hour: report.reviewed.hour,
        preview: true,
      },
      { invocationId },
    );
    return ref.invocationId === invocationId && ref.contractIdentity === "members.kick";
  });

const observeAttempt = (
  storage: Storage,
  key: string,
  reference: Reference,
  observe: Observe,
  mode: ObservationMode,
  report: KickReport,
  attempt: AttemptOutcome,
) =>
  Effect.gen(function* () {
    const dispatch = dispatchKey(key, attempt.invocationId);
    const state = yield* Effect.tryPromise(() => storage.getItem(dispatch));
    if (state === "cancelled") return "cancelled";
    if (mode.kind === "retry" && state === "prepared") {
      const cancelled = yield* Effect.tryPromise(() =>
        storage.compareAndSetItem(dispatch, "prepared", "cancelled", { ttl: attemptTtl }),
      );
      if (cancelled) return "cancelled";
    }
    const value = yield* observe({ ...reference, invocationId: attempt.invocationId });
    if (Option.isSome(value)) return value.value;
    if (
      state === "dispatching" &&
      (yield* reserveUnusedInvocation(mode, report, attempt.invocationId))
    ) {
      yield* Effect.tryPromise(() =>
        storage.compareAndSetItem(dispatch, "dispatching", "cancelled", { ttl: attemptTtl }),
      );
      return "cancelled";
    }
  });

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
    const key = attemptKey(owner, number, root);
    const dispatch = dispatchKey(key, invocationId);
    const prepared = yield* Effect.tryPromise(() =>
      storage.setItemIfAbsent(dispatch, "prepared", { ttl: attemptTtl }),
    );
    if (!prepared)
      return yield* new BotDependencyUnavailable({ message: "Retry already recorded" });
    const append = (value: readonly string[] | "rejected") =>
      Schema.encodeEffect(Attempt)([confirmation.padStart(20, "0"), invocationId, value]).pipe(
        Effect.flatMap((entry) =>
          Effect.tryPromise(() => storage.addOrderedMember(key, entry, attemptTtl)),
        ),
      );
    // A lost save acknowledgement can leave an entry even though dispatch
    // never started. The marker is idempotent and scoped to this invocation.
    const reject = append("rejected").pipe(
      Effect.retry({ times: 2 }),
      Effect.ignore({ log: true }),
    );
    yield* append(ids).pipe(Effect.onError(() => reject));
    const claimed = yield* Effect.tryPromise(() =>
      storage.compareAndSetItem(dispatch, "prepared", "dispatching", { ttl: attemptTtl }),
    ).pipe(Effect.onError(() => reject));
    if (!claimed)
      return yield* new BotDependencyUnavailable({
        message: "Retry preparation expired or cancelled",
      });
    return { reject };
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

const isTerminal = (result: Outcome | undefined) =>
  Predicate.isNotUndefined(result) && !Predicate.isTagged("Pending")(result);

const unresolvedMembers = (report: KickReport, attempts: readonly AttemptOutcome[] | undefined) => {
  // An unreadable index cannot prove that any outstanding member is safe.
  if (!attempts) return new Set([...report.failedMemberIds, ...report.uncertainMemberIds]);
  return new Set(attempts.flatMap(({ result, ids }) => (isTerminal(result) ? [] : ids)));
};

const reconcile = (
  report: KickReport,
  attempts: readonly AttemptOutcome[] | undefined,
  retry: boolean,
  confirmed: Set<string>,
): KickReport => {
  const failed = new Set(report.failedMemberIds);
  const unresolved = unresolvedMembers(report, attempts);
  for (const { ids, result } of attempts ?? []) {
    const outcome = dispositions(result, report);
    if (outcome === "skipped") continue;
    for (const id of ids) {
      // A later index failure can hide even cached terminal attempts.
      if (outcome?.removedMemberIds.includes(id)) confirmed.add(id);
      if (outcome?.failedMemberIds.includes(id)) failed.add(id);
      else failed.delete(id);
    }
  }
  // An earlier success remains final even if a concurrent retry has no response.
  for (const id of unresolved) failed.delete(id);
  const done = new Set([...report.removedMemberIds, ...confirmed]);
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
const confirmedRemovals = (
  report: KickReport,
  root: string,
  lookup: Lookup,
  duration: number,
  state: RequestProgress,
) =>
  Effect.gen(function* () {
    const roleId = report.reviewed.roleId;
    if (!roleId) return [];
    const invocationId = yield* decodeWorkflowInvocationId(root);
    const clientId = yield* config.sheetBotClientId;
    const workspace = workspaceRefFrom({ platform: "discord", clientId }, report.workspaceId);
    const outstanding = [...report.failedMemberIds, ...report.uncertainMemberIds];
    // Keep completed lookups when the shared deadline interrupts the remaining reads.
    const confirmed = state.confirmed;
    yield* Effect.forEach(
      readOrder(outstanding, state.nextReceipt),
      ({ value: userId, index }) => {
        state.nextReceipt = (index + 1) % outstanding.length;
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

const readOrder = <A>(items: readonly A[], next: number) => {
  const queue = items.map((value, index) => ({ value, index }));
  return [...queue.slice(next), ...queue.slice(0, next)];
};

type RequestProgress = {
  next: number;
  nextReceipt: number;
  terminal: Map<string, Outcome>;
  confirmed: Set<string>;
};

// Retain terminal observations in memory only. Every lookup still verifies the
// original request, authorizes the caller and reads the latest attempt list.
export const makeKickProgress = Cache.make({
  capacity: 128,
  timeToLive: "10 minutes",
  lookup: (_key: string) =>
    Effect.sync(
      (): RequestProgress => ({
        next: 0,
        nextReceipt: 0,
        terminal: new Map(),
        confirmed: new Set(),
      }),
    ),
});
type Progress = Effect.Success<typeof makeKickProgress>;

const observeAttempts = (
  storage: Storage,
  key: string,
  reference: Reference,
  observe: Observe,
  deadline: number,
  state: RequestProgress,
  mode: ObservationMode,
  report: KickReport,
) =>
  Effect.gen(function* () {
    // Fill slots in confirmation order. A timed-out or unstarted observation
    // retains its member IDs and cannot erase a success in another slot.
    let outcomes: AttemptOutcome[] | undefined;
    const collect = Effect.gen(function* () {
      const attempts = yield* readAttempts(storage, key);
      outcomes = attempts.map(({ invocationId, ids }) => ({
        invocationId,
        ids,
        result: state.terminal.get(invocationId),
      }));
      // Rotate only the read order. Reconciliation always uses confirmation order.
      const ordered = readOrder(outcomes, state.next).filter(({ value }) => !value.result);
      yield* Effect.forEach(
        ordered,
        ({ value: attempt, index }) => {
          state.next = (index + 1) % attempts.length;
          return Effect.gen(function* () {
            const result = yield* observeAttempt(
              storage,
              key,
              reference,
              observe,
              mode,
              report,
              attempt,
            );
            if (result === "cancelled") {
              attempt.ids = [];
              return;
            }
            attempt.result = result;
            if (isTerminal(attempt.result))
              state.terminal.set(attempt.invocationId, attempt.result);
          }).pipe(Effect.catch(() => Effect.void));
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
  mode: ObservationMode,
  progress: Progress,
) =>
  Effect.gen(function* () {
    const original = yield* observe(record.reference);
    if (record.reference.contractIdentity !== "members.kick" || Option.isNone(original))
      return original;
    const failure = kickFailure(original.value, record.workspaceId);
    if (!failure) return original;
    const { error, report } = failure;
    // Recovery can cancel a prepared send or reserve its invocation before dispatch.
    if (mode.kind === "retry" && !mode.matchesTarget(report)) return Option.none<Outcome>();
    // Both optional phases must finish before the outer response timeout.
    const now = yield* Clock.currentTimeMillis;
    const { deadline, retry } = Match.value(mode).pipe(
      Match.discriminatorsExhaustive("kind")({
        status: ({ deadline }) => ({ deadline: deadline - 500, retry: false }),
        retry: () => ({ deadline: now + 7_000, retry: true }),
      }),
    );
    const key = attemptKey(owner, number, record.reference.invocationId);
    const state = yield* Cache.get(progress, key);
    const outcomes = yield* observeAttempts(
      storage,
      key,
      record.reference,
      observe,
      deadline,
      state,
      mode,
      report,
    );
    const latest = reconcile(report, outcomes, retry, state.confirmed);
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    const confirmed =
      lookup && remaining > 0
        ? yield* confirmedRemovals(
            latest,
            record.reference.invocationId,
            lookup,
            Math.min(remaining, 2_000),
            state,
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
