import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";
import { processGroupLeaderStartedAt } from "./preview-web-runtime";

const pid = Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2147483647));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const targetSchema = Schema.Struct({ processId: pid, processGroupId: pid, bindingDigest: digest });
type Target = typeof targetSchema.Type;
type Reader = {
  readonly platform: string;
  readonly stat: (id: number) => Effect.Effect<string, unknown>;
  readonly boot: () => Effect.Effect<string, unknown>;
  readonly startedAt: (id: number, group: number) => Effect.Effect<number, unknown>;
};
const file = (path: string) =>
  Effect.tryPromise((signal) => readFile(path, { encoding: "utf8", signal }));
const linux: Reader = {
  platform: process.platform,
  stat: (id) => file(`/proc/${id}/stat`),
  boot: () => file("/proc/sys/kernel/random/boot_id"),
  startedAt: processGroupLeaderStartedAt,
};
class Unproved extends Schema.TaggedErrorClass<Unproved>()("ApiLeaderUnproved", {}) {}
const fail = () => Effect.fail(new Unproved({}));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
// comm may contain spaces, newlines and parentheses. Field 5 is the
// leader's own group membership. No enumeration of unrelated PIDs.
const birth = (raw: string, boot: string, id: number) => {
  const end = raw.lastIndexOf(")");
  const fields = raw
    .slice(end + 2)
    .trim()
    .split(/\s+/);
  const ticks = fields[19] ?? "";
  if (
    ![
      raw.startsWith(id + " ("),
      end > raw.indexOf("(") + 1,
      fields.length >= 50,
      raw[end + 1] === " ",
      /^[RSDTtIP]$/.test(fields[0] ?? ""),
      fields[2] === String(id),
      fields.slice(1).every((v) => /^-?\d+$/.test(v)),
      /^[1-9]\d{0,19}$/.test(ticks),
      uuid.test(boot),
    ].every(Boolean)
  )
    return undefined;
  if (BigInt(ticks) > 18446744073709551615n) return undefined;
  return boot + ":" + ticks;
};
// Canonical order from ownedWorkflowHostApiProcessIdentityDigest.
const identityDigest = (
  { bindingDigest, processGroupId, processId }: Target,
  processBirthIdentity: string,
  processStartedAt: number,
) =>
  createHash("sha256")
    .update(
      JSON.stringify({
        bindingDigest,
        processBirthIdentity,
        processGroupId,
        processId,
        processStartedAt,
      }),
    )
    .digest("hex");

const sample = (reader: Reader, target: Target) =>
  Effect.gen(function* () {
    const boot = yield* reader.boot();
    const raw = yield* reader.stat(target.processId);
    if (typeof raw !== "string" || typeof boot !== "string") return yield* fail();
    const value = birth(raw, boot.trim(), target.processId);
    if (!value) return yield* fail();
    return value;
  });
const capture = (reader: Reader, target: Target) =>
  Effect.gen(function* () {
    const { processId, processGroupId } = target;
    const processBirthIdentity = yield* sample(reader, target);
    const processStartedAt = yield* reader.startedAt(processId, processGroupId);
    if (!Number.isSafeInteger(processStartedAt) || processStartedAt <= 0) return yield* fail();
    if ((yield* sample(reader, target)) !== processBirthIdentity) return yield* fail();
    return {
      processId,
      processGroupId,
      processStartedAt,
      processBirthIdentity,
      identityDigest: identityDigest(target, processBirthIdentity, processStartedAt),
    };
  });
// Only for a leader independently known to belong to this binding. A missed
// read is uncertainty, never evidence of group exit or permission to act.
export const captureApiLeader = (input: Target, source: Reader = linux) => {
  const target = { ...input };
  const reader = {
    platform: source.platform,
    boot: source.boot.bind(source),
    stat: source.stat.bind(source),
    startedAt: source.startedAt.bind(source),
  };
  const observe = () =>
    Effect.gen(function* () {
      const first = yield* capture(reader, target);
      const second = yield* capture(reader, target);
      if (!isDeepStrictEqual(first, second)) return yield* fail();
      return first;
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError(() => new Unproved({})),
    );
  return Effect.gen(function* () {
    if (
      reader.platform !== "linux" ||
      !Schema.is(targetSchema)(target) ||
      target.processId !== target.processGroupId
    )
      return yield* fail();
    const initial = yield* observe();

    return {
      identity: { ...initial },
      recheck: (expected: Target) => {
        const pinned = { ...expected };
        return Effect.gen(function* () {
          if (!isDeepStrictEqual(target, pinned)) return yield* fail();
          const next = yield* observe();
          if (!isDeepStrictEqual(initial, next)) return yield* fail();
          return { ...next };
        });
      },
    };
  });
};

const recordedIdentity = Schema.Struct({
  processId: pid,
  processGroupId: pid,
  processStartedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  processBirthIdentity: Schema.String,
  identityDigest: digest,
});
const validBirth = (value: string) => {
  const [boot, ticks, ...extra] = value.split(":");
  return (
    extra.length === 0 &&
    boot !== undefined &&
    uuid.test(boot) &&
    ticks !== undefined &&
    /^[1-9]\d{0,19}$/.test(ticks) &&
    BigInt(ticks) <= 18446744073709551615n
  );
};

// The host authenticates the stored record and target independently. The
// digest checks consistency only. Only the trusted target selects a leader.
export const recheckRecordedApiLeader = (input: Target, record: unknown, source: Reader) => {
  try {
    const target = { ...input };
    const stored = Schema.decodeUnknownSync(recordedIdentity)(record, {
      onExcessProperty: "error",
    });
    if (
      !Schema.is(targetSchema)(target) ||
      stored.processId !== target.processId ||
      stored.processGroupId !== target.processGroupId ||
      !validBirth(stored.processBirthIdentity) ||
      stored.identityDigest !==
        identityDigest(target, stored.processBirthIdentity, stored.processStartedAt)
    )
      return fail();
    return captureApiLeader(target, source).pipe(
      Effect.flatMap(({ identity }) =>
        isDeepStrictEqual(identity, stored) ? Effect.succeed(identity) : fail(),
      ),
    );
  } catch {
    return fail();
  }
};
