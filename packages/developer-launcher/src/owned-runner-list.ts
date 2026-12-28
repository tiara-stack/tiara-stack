import { Effect, Schema } from "effect";
export type Read = (
  method: "GET",
  path: string,
) => Effect.Effect<{ readonly status: number; readonly body: unknown }, Error>;
class EvidenceError extends Schema.TaggedErrorClass<EvidenceError>()("RunnerInventoryError", {
  reason: Schema.String,
}) {}
const invalid = (reason: string) => Effect.fail(new EvidenceError({ reason }));
export const get = (read: Read, path: string) =>
  Effect.flatMap(read("GET", path).pipe(Effect.timeout("30 seconds")), (response) =>
    response.status === 200 ? Effect.succeed(response.body) : invalid("unavailable"),
  );
const pageSchema = Schema.Struct({
  apiVersion: Schema.String,
  kind: Schema.String,
  metadata: Schema.Struct({
    resourceVersion: Schema.NonEmptyString,
    continue: Schema.optionalKey(Schema.String),
    remainingItemCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  items: Schema.Array(Schema.Unknown),
});
export const hpa = Schema.Struct({
  apiVersion: Schema.Literal("autoscaling/v2"),
  kind: Schema.Literal("HorizontalPodAutoscaler"),
  metadata: Schema.Struct({
    namespace: Schema.NonEmptyString,
  }),
  spec: Schema.Struct({
    scaleTargetRef: Schema.Struct({
      apiVersion: Schema.NonEmptyString,
      kind: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
    }),
  }),
});
const validContinuation = (token: string, seen: ReadonlySet<string>) =>
  token.trim().length > 0 && !seen.has(token);

type ListKind = "ReplicaSet" | "Pod" | "HorizontalPodAutoscaler";
const routes = {
  ReplicaSet: ["apps/v1", "/apis/apps/v1", "replicasets"],
  Pod: ["v1", "/api/v1", "pods"],
  HorizontalPodAutoscaler: ["autoscaling/v2", "/apis/autoscaling/v2", "horizontalpodautoscalers"],
} as const;
export const readRunnerList = (
  read: Read,
  namespace: string,
  kind: ListKind,
  stopOnFirst = false,
) =>
  Effect.gen(function* () {
    const [api, prefix, plural] = routes[kind];
    const path =
      prefix + "/namespaces/" + encodeURIComponent(namespace) + "/" + plural + "?limit=500";
    const items: unknown[] = [];
    const seen = new Set<string>();
    let suffix = "";
    let version: string | undefined;
    let remaining: number | undefined;
    for (let page = 0; page < 20; page++) {
      const body = yield* get(read, path + suffix);
      const decoded = yield* decodePage(body, api, kind, version);
      const { metadata } = decoded;
      version = metadata.resourceVersion;
      items.push(...decoded.items);
      if (stopOnFirst && items.length) return { items, resourceVersion: version };
      if (stopOnFirst && metadata.remainingItemCount) return yield* invalid("incomplete");

      remaining = yield* checkRemaining(
        remaining,
        metadata.remainingItemCount,
        decoded.items.length,
      );
      const next = yield* continuation(metadata.continue, remaining, seen);
      if (next === undefined) return { items, resourceVersion: version };
      suffix = next;
    }
    return yield* invalid("page-limit");
  });
const checkRemaining = (
  previous: number | undefined,
  current: number | undefined,
  size: number,
) => {
  if (previous === undefined) return Effect.succeed(current);
  const expected = previous - size;
  if (expected < 0 || (current !== undefined && current !== expected))
    return invalid("inconsistent-count");
  return Effect.succeed(expected);
};

const continuation = (
  token: string | undefined,
  remaining: number | undefined,
  seen: Set<string>,
) =>
  Effect.gen(function* () {
    if (!token) {
      if (remaining) return yield* invalid("incomplete");
      return undefined;
    }
    if (!validContinuation(token, seen) || remaining === 0) return yield* invalid("continuation");
    seen.add(token);
    return yield* Effect.try({
      try: () => "&continue=" + encodeURIComponent(token),
      catch: () => new EvidenceError({ reason: "continuation" }),
    });
  });
const pageMatches = (page: typeof pageSchema.Type, api: string, kind: ListKind) =>
  page.apiVersion === api && page.kind === kind + "List";

const decodePage = (body: unknown, api: string, kind: ListKind, version: string | undefined) =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeUnknownEffect(pageSchema)(body);
    if (!pageMatches(decoded, api, kind)) return yield* invalid("list-kind");
    const rv = decoded.metadata.resourceVersion;
    if (!rv.trim() || (version !== undefined && version !== rv)) return yield* invalid("snapshot");
    if (decoded.items.length > 500) return yield* invalid("page-size");
    // Typed Kubernetes lists may omit TypeMeta on individual items. Apply
    // route defaults only after validating the envelope. Explicit fields win.
    const items = decoded.items.map((item) =>
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? { apiVersion: api, kind, ...item }
        : item,
    );
    return { metadata: decoded.metadata, items };
  });
