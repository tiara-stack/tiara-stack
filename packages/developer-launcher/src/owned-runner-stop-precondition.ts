import { isDeepStrictEqual as same } from "node:util";
import { Effect, Schema } from "effect";
import { observeRunnerDeployment } from "./owned-runner-deployment";
import { runnerAutoscalingBlockReason } from "./owned-runner-autoscaling";
import { WorkflowDatabaseOid } from "./owned-workflow-postgres-credential-binding";
import type { Read } from "./owned-runner-list";

const name = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,62}$/));
const storeScope = Schema.Struct({
  databaseOid: WorkflowDatabaseOid,
  executionDatabaseIdentity: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  groupDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  runStore: name,
  commandStore: name,
});
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const zero = Schema.Literal(0);
const settled = Schema.Struct({
  ...storeScope.fields,
  observedAt: count,
  runStatuses: Schema.Struct({
    pending: zero,
    running: zero,
    succeeded: count,
    failed: count,
    cancelled: count,
  }),
  commandStatuses: Schema.Struct({
    pending: zero,
    delivering: zero,
    delivered: count,
    failed: zero,
    cancelled: count,
  }),
  delayedRuns: zero,
  delayedCommands: zero,
  activeCommandLeases: zero,
  unresolvedRunCount: zero,
  unresolvedCommandCount: zero,
  readOnlySnapshot: Schema.Literal(true),
  providerCessationProven: Schema.Literal(false),
});
type Scope = typeof storeScope.Type;
type Snapshot = Effect.Success<ReturnType<typeof observeRunnerDeployment>>;
type Target = Parameters<typeof observeRunnerDeployment>[1];
type Inspect = (scope: Scope) => Effect.Effect<unknown, Error>;
class Blocked extends Schema.TaggedErrorClass<Blocked>()("RunnerStopPreconditionError", {
  reason: Schema.Literals(["store", "inventory", "changed", "autoscaling", "stale"]),
}) {}
const refuse = (reason: Blocked["reason"]) => Effect.fail(new Blocked({ reason }));
const fresh = (at: number, now: number) =>
  Number.isSafeInteger(now) && now >= 0 && at <= now + 1000 && now - at <= 15000;
const readStore = (scope: Scope, inspect: Inspect, now: () => number) =>
  Effect.gen(function* () {
    const value = yield* inspect({ ...scope }).pipe(Effect.timeout("5 seconds"));
    const { observedAt, ...evidence } = yield* Schema.decodeUnknownEffect(settled)(value, {
      onExcessProperty: "error",
    });
    if (
      !fresh(observedAt, now()) ||
      !Object.entries(scope).every(([key, value]) => Reflect.get(evidence, key) === value)
    )
      return yield* refuse("store");
    return { observedAt, evidence };
  }).pipe(Effect.mapError(() => new Blocked({ reason: "store" })));
const ready = (s: Snapshot) =>
  [
    s.completeEnumeration,
    s.matchingHpaCount === 0,
    s.namespaceHpaCount === 0,
    s.foreignControllerCount === 0,
    s.desiredReplicas === 1,
    s.replicas === 1,
    s.updatedReplicas === 1,
    s.readyReplicas === 1,
    s.availableReplicas === 1,
    s.unavailableReplicas === 0,
    s.terminatingReplicas === 0,
  ].every(Boolean);
const childrenReady = (s: Snapshot) => {
  const live = s.pods.filter((p) => !p.terminal);
  const active = s.replicaSets.filter((r) => r.desiredReplicas !== 0 || r.replicas !== 0);
  return [
    s.replicaSets.every((r) => r.terminatingReplicas === 0),
    active.length === 1,
    active[0]?.desiredReplicas === 1,
    active[0]?.replicas === 1,
    live.length === 1,
    live[0]?.phase === "Running",
    live[0]?.replicaSetUid === active[0]?.uid,
  ].every(Boolean);
};
// Collection versions can change for unrelated resources. Compare exact sorted
// members, including each opaque resourceVersion, against the same pinned plan.
const inventory = (s: Snapshot) => ({
  generation: s.deploymentGeneration,
  version: s.deploymentResourceVersion,
  sets: s.replicaSets,
  pods: s.pods,
});
const capture = (read: Read, target: Target, now: () => number) =>
  Effect.gen(function* () {
    const snapshot = yield* observeRunnerDeployment(read, target, now).pipe(
      Effect.mapError(() => new Blocked({ reason: "inventory" })),
    );
    if (!ready(snapshot) || !childrenReady(snapshot)) return yield* refuse("inventory");
    return snapshot;
  });
const withinWindow = (
  start: number,
  initial: number,
  first: number,
  second: number,
  last: number,
  end: number,
) =>
  [
    Number.isSafeInteger(start),
    start >= 0,
    start <= initial,
    initial <= second,
    second <= end,
    first <= last,
    [start, first, last].every((t) => fresh(t, end)),
  ].every(Boolean);

// Trusted composition must pin the store and deployment together and supply
// coherent read-only store observations. Sequential GETs cannot exclude ABA,
// prove cessation or grant authority for a later operation.
export const runnerStopPrecondition = (input: {
  readonly read: Read;
  readonly target: Target;
  readonly store: Scope;
  readonly inspect?: Inspect;
  readonly now: () => number;
}) => {
  const { read, inspect, now } = input;
  const { target, store: expected } = structuredClone({ target: input.target, store: input.store });
  return Effect.gen(function* () {
    const store = yield* Schema.decodeUnknownEffect(storeScope)(expected, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => new Blocked({ reason: "store" })));
    if (typeof inspect !== "function" || store.runStore === store.commandStore)
      return yield* refuse("store");
    const start = now();
    const initial = yield* capture(read, target, now);
    const first = yield* readStore(store, inspect, now);
    const second = yield* capture(read, target, now);
    if (!same(inventory(initial), inventory(second))) return yield* refuse("changed");
    const last = yield* readStore(store, inspect, now);
    if (!same(first.evidence, last.evidence)) return yield* refuse("changed");
    const block = yield* runnerAutoscalingBlockReason({
      read,
      namespace: second.namespace,
      namespaceUid: second.namespaceUid,
    });
    if (block !== undefined) return yield* refuse("autoscaling");
    const observedAt = now();
    if (
      !withinWindow(
        start,
        initial.observedAt,
        first.observedAt,
        second.observedAt,
        last.observedAt,
        observedAt,
      )
    )
      return yield* refuse("stale");
    return { observedAt, providerCessationProven: false as const };
  });
};
