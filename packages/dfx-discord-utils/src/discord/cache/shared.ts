import { Context, Effect, Layer, Predicate, Schema } from "effect";
import {
  createStorage,
  joinKeys,
  prefixStorage,
  type CreateStorageOptions,
  type Storage,
  type StorageValue,
} from "unstorage";
import { default as memoryDriver } from "unstorage/drivers/memory";
import { default as redisDriver, type RedisOptions } from "unstorage/drivers/redis";

export interface ConditionalSetOptions {
  readonly ttl?: number;
}

export interface KeyScan {
  readonly cursor: string;
  readonly keys: ReadonlyArray<string>;
}

export interface AtomicStorage extends Storage {
  readonly setItemIfAbsent: (
    key: string,
    value: StorageValue,
    options?: ConditionalSetOptions,
  ) => Promise<boolean>;
  readonly compareAndSetItem: (
    key: string,
    expected: StorageValue,
    value: StorageValue,
    options?: ConditionalSetOptions,
  ) => Promise<boolean>;
  readonly compareAndRemoveItem: (key: string, expected: StorageValue) => Promise<boolean>;
  /** Add a unique ASCII member with a lifetime in seconds. */
  readonly addOrderedMember: (key: string, member: string, ttl: number) => Promise<void>;
  /** Descending lexicographic page, excluding the previous page's last member. */
  readonly orderedPage: (
    key: string,
    before: string | undefined,
    limit: number,
  ) => Promise<readonly string[]>;
  readonly scanKeys: (prefix: string, cursor: string, limit: number) => Promise<KeyScan>;
}

const escapeRedisGlobPattern = (value: string) => value.replace(/[*?[\]\\]/g, "\\$&");

const atomicMethods = [
  "setItemIfAbsent",
  "compareAndSetItem",
  "compareAndRemoveItem",
  "addOrderedMember",
  "orderedPage",
  "scanKeys",
] as const satisfies readonly (keyof AtomicStorage)[];

const isAtomicStorage = (storage: Storage): storage is AtomicStorage =>
  atomicMethods.every(
    (method) => Predicate.hasProperty(storage, method) && Predicate.isFunction(storage[method]),
  );

// This fallback serializes writes only inside one process. Multi-process and replicated
// deployments must use a natively atomic backend such as the Redis layer below.
const withInProcessAtomicStorage = (storage: Storage): AtomicStorage => {
  if (isAtomicStorage(storage)) return storage;
  const members = async (key: string) => {
    const values = await storage.getItem<Array<{ member: string; expires: number }>>(key);
    const now = Date.now();
    return (values ?? []).filter((entry) => entry.expires > now);
  };
  // Reads intentionally remain outside this queue; only conditional operations require
  // read-compare-write serialization, while ordinary reads may observe between batch writes.
  let mutationQueue = Promise.resolve();
  const enqueue = <A>(operation: () => Promise<A>) => {
    const queued = mutationQueue.then(operation);
    mutationQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  };
  return {
    ...storage,
    setItem: (...args: Parameters<Storage["setItem"]>) => enqueue(() => storage.setItem(...args)),
    set: (...args: Parameters<Storage["set"]>) => enqueue(() => storage.set(...args)),
    setItems: (...args: Parameters<Storage["setItems"]>) =>
      enqueue(() => storage.setItems(...args)),
    setItemRaw: (...args: Parameters<Storage["setItemRaw"]>) =>
      enqueue(() => storage.setItemRaw(...args)),
    removeItem: (...args: Parameters<Storage["removeItem"]>) =>
      enqueue(() => storage.removeItem(...args)),
    remove: (...args: Parameters<Storage["remove"]>) => enqueue(() => storage.remove(...args)),
    del: (...args: Parameters<Storage["del"]>) => enqueue(() => storage.del(...args)),
    setMeta: (...args: Parameters<Storage["setMeta"]>) => enqueue(() => storage.setMeta(...args)),
    removeMeta: (...args: Parameters<Storage["removeMeta"]>) =>
      enqueue(() => storage.removeMeta(...args)),
    clear: (...args: Parameters<Storage["clear"]>) => enqueue(() => storage.clear(...args)),
    setItemIfAbsent: (key: string, value: StorageValue, options?: ConditionalSetOptions) =>
      enqueue(async () => {
        if (await storage.hasItem(key)) return false;
        await storage.setItem(key, value, options);
        return true;
      }),
    compareAndSetItem: (key, expected, value, options) =>
      enqueue(async () => {
        const current = await storage.getItem(key);
        if (Predicate.isNull(current)) return false;
        if (serializeStorageValue(current) !== serializeStorageValue(expected)) return false;
        await storage.setItem(key, value, options);
        return true;
      }),
    compareAndRemoveItem: (key, expected) =>
      enqueue(async () => {
        const current = await storage.getItem(key);
        if (Predicate.isNull(current)) return false;
        if (serializeStorageValue(current) !== serializeStorageValue(expected)) return false;
        await storage.removeItem(key);
        return true;
      }),
    addOrderedMember: (key, member, ttl) =>
      enqueue(async () => {
        const entries = (await members(key)).filter((entry) => entry.member !== member);
        entries.push({ member, expires: Date.now() + ttl * 1000 });
        await storage.setItem(key, entries);
      }),
    orderedPage: async (key, before, limit) =>
      (await members(key))
        .map((entry) => entry.member)
        .filter((member) => before === undefined || member < before)
        .sort()
        .reverse()
        .slice(0, limit),
    // Offset paging is a single-process/test fallback. Concurrent key changes before the
    // cursor can skip or duplicate a key; production backends should provide native scans.
    scanKeys: async (prefix, cursor, limit) => {
      const keys = await storage.getKeys(prefix);
      const parsedCursor = Number.parseInt(cursor, 10);
      const offset = Number.isSafeInteger(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;
      const nextOffset = offset + limit;
      return {
        cursor: nextOffset < keys.length ? String(nextOffset) : "0",
        keys: keys.slice(offset, nextOffset),
      };
    },
  };
};

const canonicalizeStorageValue = (
  value: unknown,
  ancestors: WeakSet<object> = new WeakSet(),
): unknown => {
  if (!Array.isArray(value) && !Predicate.isObject(value)) return value;
  if (ancestors.has(value)) throw new Error("Cannot serialize a cyclic storage value");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeStorageValue(item, ancestors));
    }
    if (Predicate.hasProperty(value, "toJSON") && Predicate.isFunction(value.toJSON)) {
      return canonicalizeStorageValue(value.toJSON(), ancestors);
    }
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)) // oxlint-disable-line no-nested-ternary -- inherited master site
        .map(([key, nested]) => [key, canonicalizeStorageValue(nested, ancestors)]),
    );
  } finally {
    ancestors.delete(value);
  }
};

const serializeStorageValue = (value: unknown) =>
  Predicate.isString(value) ? value : JSON.stringify(canonicalizeStorageValue(value));

const serializeLegacyStorageValue = (value: unknown) =>
  Predicate.isString(value) ? value : JSON.stringify(value);

const compareAndSetScript = `
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] and current ~= ARGV[2] then
  return 0
end
if ARGV[4] == "" then
  redis.call("SET", KEYS[1], ARGV[3], "KEEPTTL")
elseif tonumber(ARGV[4]) > 0 then
  redis.call("SET", KEYS[1], ARGV[3], "EX", ARGV[4])
else
  redis.call("SET", KEYS[1], ARGV[3])
end
return 1
`;

const compareAndRemoveScript = `
local current = redis.call("GET", KEYS[1])
if current ~= ARGV[1] and current ~= ARGV[2] then
  return 0
end
redis.call("UNLINK", KEYS[1])
return 1
`;

// All members have score zero for exact lexicographic paging. A second set
// tracks expiry independently of sort order. Bound cleanup work per insertion.
const addOrderedMemberScript = `
local clock = redis.call("TIME")
local now = tonumber(clock[1]) + math.floor(tonumber(clock[2]) / 1000) / 1000
local expired = redis.call("ZRANGEBYSCORE", KEYS[2], "-inf", now, "LIMIT", 0, 128)
for _, member in ipairs(expired) do
  redis.call("ZREM", KEYS[1], member)
  redis.call("ZREM", KEYS[2], member)
end
redis.call("ZADD", KEYS[1], 0, ARGV[1])
redis.call("ZADD", KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
-- A shorter-lived insertion must not truncate another member's lifetime.
local latest = redis.call("ZREVRANGE", KEYS[2], 0, 0, "WITHSCORES")[2]
local deadline = math.floor(tonumber(latest) * 1000 + 0.5)
redis.call("PEXPIREAT", KEYS[1], deadline)
redis.call("PEXPIREAT", KEYS[2], deadline)
return 1
`;

// Bound each script to one candidate page. Advance past expired entries even
// when none are live, so a short result never hides older live members.
const orderedPageScript = `
local limit = tonumber(ARGV[2])
local members = redis.call("ZREVRANGEBYLEX", KEYS[1], ARGV[1], "-", "LIMIT", 0, limit)
local clock = redis.call("TIME")
local now = tonumber(clock[1]) + math.floor(tonumber(clock[2]) / 1000) / 1000
local result = {"-"}
if #members == limit then result[1] = "(" .. members[#members] end
for _, member in ipairs(members) do
  local expires = redis.call("ZSCORE", KEYS[2], member)
  if expires and tonumber(expires) > now then
    table.insert(result, member)
  else
    -- The cursor is already captured. Prune atomically so a later browse
    -- does not traverse the same expired or orphaned members again.
    redis.call("ZREM", KEYS[1], member)
    redis.call("ZREM", KEYS[2], member)
  end
end
return result
`;

const decodeOrderedPage = Schema.decodeUnknownSync(Schema.Array(Schema.String));

const makeRedisStorage = (options: RedisOptions): AtomicStorage => {
  const driver = redisDriver(options);
  const storage = createStorage({ driver });
  return {
    ...storage,
    setItemIfAbsent: async (
      key: string,
      value: StorageValue,
      conditionalOptions?: ConditionalSetOptions,
    ) => {
      const redis = driver.getInstance?.();
      if (redis === undefined) throw new Error("Redis driver instance is unavailable");
      const redisKey = joinKeys(options.base ?? "", key);
      const serialized = serializeStorageValue(value);
      const result = conditionalOptions?.ttl
        ? await redis.set(redisKey, serialized, "EX", conditionalOptions.ttl, "NX")
        : await redis.set(redisKey, serialized, "NX");
      return result === "OK";
    },
    compareAndSetItem: async (key, expected, value, conditionalOptions) => {
      const redis = driver.getInstance?.();
      if (redis === undefined) throw new Error("Redis driver instance is unavailable");
      const result = await redis.eval(
        compareAndSetScript,
        1,
        joinKeys(options.base ?? "", key),
        serializeStorageValue(expected),
        serializeLegacyStorageValue(expected),
        serializeStorageValue(value),
        conditionalOptions?.ttl?.toString() ?? "",
      );
      return String(result) === "1";
    },
    compareAndRemoveItem: async (key, expected) => {
      const redis = driver.getInstance?.();
      if (redis === undefined) throw new Error("Redis driver instance is unavailable");
      const result = await redis.eval(
        compareAndRemoveScript,
        1,
        joinKeys(options.base ?? "", key),
        serializeStorageValue(expected),
        serializeLegacyStorageValue(expected),
      );
      return String(result) === "1";
    },
    addOrderedMember: async (key, member, ttl) => {
      const redis = driver.getInstance?.();
      if (redis === undefined) throw new Error("Redis driver instance is unavailable");
      const index = joinKeys(options.base ?? "", key);
      await redis.eval(addOrderedMemberScript, 2, index, index + ":expiry", member, ttl);
    },
    orderedPage: async (key, before, limit) => {
      const redis = driver.getInstance?.();
      if (redis === undefined) throw new Error("Redis driver instance is unavailable");
      const index = joinKeys(options.base ?? "", key);
      const members: string[] = [];
      let upper = before === undefined ? "+" : "(" + before;
      while (members.length < limit && upper !== "-") {
        const [next, ...live] = decodeOrderedPage(
          await redis.eval(
            orderedPageScript,
            2,
            index,
            index + ":expiry",
            upper,
            limit - members.length,
          ),
        );
        if (!next || next === upper) throw new Error("Invalid ordered page cursor");
        members.push(...live);
        upper = next;
      }
      return members;
    },
    scanKeys: async (prefix, cursor, limit) => {
      const redis = driver.getInstance?.();
      if (redis === undefined) throw new Error("Redis driver instance is unavailable");
      const redisBase = (options.base ?? "").replace(/:$/, "");
      const storagePrefix = joinKeys(redisBase, prefix);
      const pattern =
        storagePrefix.length === 0 ? "*" : `${escapeRedisGlobPattern(storagePrefix)}:*`;
      const [nextCursor, keys] = await redis.scan(cursor, "MATCH", pattern, "COUNT", limit);
      const basePrefix = redisBase.length === 0 ? "" : `${redisBase}:`;
      return {
        cursor: nextCursor,
        keys: keys.map((key) => (basePrefix.length === 0 ? key : key.slice(basePrefix.length))),
      };
    },
  };
};

export class Unstorage extends Context.Service<Unstorage, AtomicStorage>()("Unstorage") {
  static layer = (storage: AtomicStorage) => Layer.succeed(Unstorage, storage);

  static createInProcessLayer = (opts?: CreateStorageOptions) =>
    Unstorage.layer(withInProcessAtomicStorage(createStorage(opts)));

  static redisLayer = (opts: RedisOptions) =>
    Layer.effect(Unstorage)(
      Effect.acquireRelease(
        Effect.sync(() => makeRedisStorage(opts)),
        (storage) => Effect.promise(() => storage.dispose()),
      ),
    );

  static get memoryLayer() {
    return Unstorage.createInProcessLayer({ driver: memoryDriver() });
  }

  static prefixed = Effect.fn("Unstorage.prefixed")(function* (prefix: string) {
    const storage = yield* Unstorage;
    const normalizedPrefix = joinKeys(prefix);
    const basePrefix = normalizedPrefix.length === 0 ? "" : `${normalizedPrefix}:`;
    return {
      ...prefixStorage(storage, prefix),
      setItemIfAbsent: (key: string, value: StorageValue, options?: ConditionalSetOptions) =>
        storage.setItemIfAbsent(joinKeys(prefix, key), value, options),
      compareAndSetItem: (
        key: string,
        expected: StorageValue,
        value: StorageValue,
        options?: ConditionalSetOptions,
      ) => storage.compareAndSetItem(joinKeys(prefix, key), expected, value, options),
      compareAndRemoveItem: (key: string, expected: StorageValue) =>
        storage.compareAndRemoveItem(joinKeys(prefix, key), expected),
      addOrderedMember: (key: string, member: string, ttl: number) =>
        storage.addOrderedMember(joinKeys(prefix, key), member, ttl),
      orderedPage: (key: string, before: string | undefined, limit: number) =>
        storage.orderedPage(joinKeys(prefix, key), before, limit),
      scanKeys: async (key: string, cursor: string, limit: number) => {
        const page = await storage.scanKeys(joinKeys(prefix, key), cursor, limit);
        return {
          cursor: page.cursor,
          keys: page.keys.map((scannedKey) =>
            basePrefix.length === 0 || !scannedKey.startsWith(basePrefix)
              ? scannedKey
              : scannedKey.slice(basePrefix.length),
          ),
        };
      },
    };
  });

  static prefixedLayer = (prefix: string) =>
    Layer.effectContext(
      Effect.gen(function* () {
        const storage = yield* Unstorage.prefixed(prefix);
        return Context.make(Unstorage, storage);
      }),
    );
}
