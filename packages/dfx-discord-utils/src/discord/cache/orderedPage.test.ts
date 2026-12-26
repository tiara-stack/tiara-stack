import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vitest";
import { Unstorage } from "./shared";

const redis = vi.hoisted(() => ({
  eval: vi.fn(async () => 1),
  zrevrangebylex: vi.fn(async () => ["09"]),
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
    yield* Effect.promise(() => storage.orderedPage("history:{400}", undefined, 5));
    expect(redis.zrevrangebylex).toHaveBeenCalledWith(
      "base:bot:history:{400}",
      "+",
      "-",
      "LIMIT",
      0,
      5,
    );
    expect(yield* Effect.promise(() => storage.orderedPage("history:{400}", "10", 5))).toEqual([
      "09",
    ]);
    expect(redis.zrevrangebylex).toHaveBeenLastCalledWith(
      "base:bot:history:{400}",
      "(10",
      "-",
      "LIMIT",
      0,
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
