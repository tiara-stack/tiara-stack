import type { Unstorage } from "dfx-discord-utils/discord/cache";
import { Effect, Option, Schema } from "effect";
import type { KickReport } from "sheet-workflow-contracts";
import type { Outcome } from "./requestObservation";
import type { RequestRecord } from "./requestReceipt";

type Storage = typeof Unstorage.Service;
type Reference = typeof RequestRecord.Type.reference;
type Observe = (reference: Reference) => Effect.Effect<Option.Option<Outcome>, unknown>;
const attemptKey = (owner: string, number: string, root: string) =>
  `lockdown-attempts:{${owner}:${number}}:${root}`;

// One ordered entry per confirmation. Concurrent attempts cannot overwrite each other.
const Attempt = Schema.fromJsonString(
  Schema.Tuple([Schema.String, Schema.String.check(Schema.isUUID()), Schema.Array(Schema.String)]),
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
    const entry = yield* Schema.encodeEffect(Attempt)([
      confirmation.padStart(20, "0"),
      invocationId,
      ids,
    ]);
    yield* Effect.tryPromise(() =>
      storage.addOrderedMember(attemptKey(owner, number, root), entry, 30 * 24 * 60 * 60),
    );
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
    return yield* Effect.forEach(entries.reverse(), (entry) =>
      Schema.decodeUnknownEffect(Attempt)(entry),
    );
  });

const attemptResult = (result: Outcome | undefined) => {
  if (result?._tag === "Success" && "removedMemberIds" in result.value) {
    const value = result.value;
    return {
      workspaceId: value.workspaceId,
      conversationId: value.runningConversationId,
      reviewed: value,
      removedMemberIds: value.removedMemberIds,
      failedMemberIds: Array<string>(),
    };
  }
  if (result?._tag === "Failure" && result.failure._tag === "Declared")
    return result.failure.error.kickReport;
};

const dispositions = (result: Outcome | undefined, original: KickReport) => {
  const outcome = attemptResult(result);
  if (
    outcome &&
    outcome.workspaceId === original.workspaceId &&
    outcome.conversationId === original.conversationId &&
    outcome.reviewed.hour === original.reviewed.hour &&
    outcome.reviewed.roleId === original.reviewed.roleId
  )
    return outcome;
};

const reconcile = (
  report: KickReport,
  attempts: readonly { ids: readonly string[]; result: Outcome | undefined }[],
): KickReport => {
  const done = new Set(report.removedMemberIds);
  const failed = new Set(report.failedMemberIds);
  for (const { ids, result } of attempts) {
    const outcome = dispositions(result, report);
    for (const id of ids) {
      if (outcome?.removedMemberIds.includes(id)) done.add(id);
      if (outcome?.failedMemberIds.includes(id)) failed.add(id);
      else failed.delete(id);
    }
  }
  // An earlier success remains final even if a concurrent retry has no response.
  const outstanding = report.reviewed.memberIds.filter((id) => !done.has(id));
  return {
    ...report,
    removedMemberIds: report.reviewed.memberIds.filter((id) => done.has(id)),
    failedMemberIds: outstanding.filter((id) => failed.has(id)),
    uncertainMemberIds: outstanding.filter((id) => !failed.has(id)),
  };
};

export const observeWithKickAttempts = (
  storage: Storage,
  owner: string,
  number: string,
  record: typeof RequestRecord.Type,
  observe: Observe,
) =>
  Effect.gen(function* () {
    const original = yield* observe(record.reference);
    if (record.reference.contractIdentity !== "members.kick" || Option.isNone(original))
      return original;
    const result = original.value;
    if (result._tag !== "Failure" || result.failure._tag !== "Declared") return original;
    const { error } = result.failure;
    const report = error.kickReport;
    if (!report || report.workspaceId !== record.workspaceId) return original;
    const attempts = yield* readAttempts(
      storage,
      attemptKey(owner, number, record.reference.invocationId),
    );
    if (!attempts.length) return original;
    const outcomes = yield* Effect.forEach(
      attempts,
      ([, invocationId, ids]) =>
        observe({ ...record.reference, invocationId }).pipe(
          Effect.catch(() => Effect.succeed(Option.none<Outcome>())),
          Effect.map((value) => ({ ids, result: Option.getOrUndefined(value) })),
        ),
      { concurrency: 4 },
    );
    return Option.some<Outcome>({
      _tag: "Failure",
      failure: { _tag: "Declared", error: { ...error, kickReport: reconcile(report, outcomes) } },
    });
  });
