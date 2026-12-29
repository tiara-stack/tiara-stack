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
    const { processId, processGroupId, bindingDigest } = target;
    const processBirthIdentity = yield* sample(reader, target);
    const processStartedAt = yield* reader.startedAt(processId, processGroupId);
    if (!Number.isSafeInteger(processStartedAt) || processStartedAt <= 0) return yield* fail();
    if ((yield* sample(reader, target)) !== processBirthIdentity) return yield* fail();
    // Fixed canonical key order from ownedWorkflowHostApiProcessIdentityDigest.
    const encoded = JSON.stringify({
      bindingDigest,
      processBirthIdentity,
      processGroupId,
      processId,
      processStartedAt,
    });
    return {
      processId,
      processGroupId,
      processStartedAt,
      processBirthIdentity,
      identityDigest: createHash("sha256").update(encoded).digest("hex"),
    };
  });
// Only for a leader independently known to belong to this binding. A missed
// read is uncertainty, never evidence of group exit or permission to act.
export const captureApiLeader = (input: Target, source: Reader = linux) => {
  const target = { ...input };
  const reader = { ...source };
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
