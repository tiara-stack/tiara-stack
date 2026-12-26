import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vitest";
import { Unstorage } from "./shared";

const redis = vi.hoisted(() => ({
  eval: vi.fn<() => Promise<number | string[]>>(async () => 1),
}));
vi.mock("unstorage/drivers/redis", () => ({
  default: () => ({ name: "redis", getInstance: () => redis }),
}));

it.effect("prefixes both Redis keys and pages below an exclusive lexical cursor", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    yield* Effect.promise(() => storage.addOrderedMember("history:{400}", "10", 60));
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("ZADD"),
      2,
      "base:bot:history:{400}",
      "base:bot:history:{400}:expiry",
      "10",
      60,
    );
    // First candidate page is entirely expired, second contains one live entry.
    redis.eval.mockResolvedValueOnce(["(10"]).mockResolvedValueOnce(["-", "09"]);
    expect(yield* Effect.promise(() => storage.orderedPage("history:{400}", undefined, 5))).toEqual(
      ["09"],
    );
    expect(redis.eval).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("ZREVRANGEBYLEX"),
      2,
      "base:bot:history:{400}",
      "base:bot:history:{400}:expiry",
      "+",
      5,
    );
    expect(redis.eval).toHaveBeenLastCalledWith(
      expect.stringContaining("ZSCORE"),
      2,
      "base:bot:history:{400}",
      "base:bot:history:{400}:expiry",
      "(10",
      5,
    );
  }).pipe(
    Effect.provide(
      Unstorage.prefixedLayer("bot").pipe(Layer.provide(Unstorage.redisLayer({ base: "base:" }))),
    ),
  ),
);

it.effect("keeps owner pages stable across concurrent inserts and repeated writes", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    yield* Effect.forEach(
      ["09", "10", "11", "10"],
      (member) => Effect.promise(() => storage.addOrderedMember("owner", member, 60)),
      { concurrency: "unbounded" },
    );
    expect(yield* Effect.promise(() => storage.orderedPage("owner", undefined, 2))).toEqual([
      "11",
      "10",
    ]);
    yield* Effect.promise(() => storage.addOrderedMember("owner", "12", 60));
    expect(yield* Effect.promise(() => storage.orderedPage("owner", "10", 2))).toEqual(["09"]);
    expect(yield* Effect.promise(() => storage.orderedPage("other", undefined, 2))).toEqual([]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("retains a longer-lived member after a later short-lived member expires", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const now = vi.spyOn(Date, "now").mockReturnValue(100000);
    try {
      yield* Effect.promise(() => storage.addOrderedMember("owner", "A", 60));
      now.mockReturnValue(101000);
      yield* Effect.promise(() => storage.addOrderedMember("owner", "B", 1));
      now.mockReturnValue(103000);
      expect(yield* Effect.promise(() => storage.orderedPage("owner", undefined, 5))).toEqual([
        "A",
      ]);
      now.mockReturnValue(160000);
      expect(yield* Effect.promise(() => storage.orderedPage("owner", undefined, 5))).toEqual([]);
    } finally {
      now.mockRestore();
    }
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);
