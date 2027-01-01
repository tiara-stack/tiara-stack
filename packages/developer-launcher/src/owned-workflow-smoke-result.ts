import { createHash } from "node:crypto";
import { ownedWorkflowPostgresIdentityForPlan } from "./owned-workflow-postgres";
import { WorkflowDatabaseOid } from "./owned-workflow-postgres-credential-binding";
import {
  RepositoryOwnedWorkflowProviderPlanSchema,
  repositoryOwnedWorkflowProviderPlanMatchesAttempt,
} from "./owned-workflow-provider-plan";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import {
  PreviewSmokeWorkflowExecutionBinding as Binding,
  PreviewSmokeWorkflowTerminalReceipt as Receipt,
} from "sheet-workflow-contracts";
import type { OwnedWorkflowPostgresIdentity } from "./owned-workflow-postgres";

const scope = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.NonEmptyString,
  sourceRevision: Schema.NonEmptyString,
  clusterStore: Schema.String.check(Schema.isPattern(/^w[a-f0-9]{24}_cluster$/)),
  executionDatabaseIdentity: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  storeIdentityDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  shard: Schema.String.check(Schema.isPattern(/^dispatch:[1-9][0-9]{0,8}$/)),
});
type Pin = Pick<
  OwnedWorkflowPostgresIdentity,
  | "sessionId"
  | "generation"
  | "attemptId"
  | "sourceRevision"
  | "clusterStore"
  | "executionDatabaseIdentity"
> & { readonly storeIdentityDigest: string; readonly shard: string };
const fresh = (start: number, end: number) =>
  Number.isSafeInteger(end) && end >= start && end - start < 5000;
type Evidence = { binding: Binding; request: string; terminal: string; observedAt: number };
class Unverified extends Schema.TaggedErrorClass<Unverified>()("SmokeResultUnverified", {}) {}
const deny = () => Effect.fail(new Unverified({}));
const strict = { onExcessProperty: "error" } as const;
const id = Schema.String.check(
  Schema.isPattern(/^[1-9][0-9]{0,18}$/),
  Schema.makeFilter((value) => value.length < 19 || value <= "9223372036854775807"),
);
const linked = Schema.Tuple([
  Schema.Struct({
    request_id: id,
    reply_id: id,
    request: Schema.NonEmptyString,
    terminal: Schema.NonEmptyString,
  }),
]);

const read = Effect.fnUntraced(function* (sql: SqlClient, pin: Pin, binding: Binding, now: number) {
  const messages = sql(pin.clusterStore + "_messages");
  const replies = sql(pin.clusterStore + "_replies");
  const key = `Workflow/smoke.echo/${binding.executionId}/run/`;
  // Check cardinality before filtering invalid rows. No activity, retry,
  // parent or multi-reply histories are supported by this observer.
  const rows = yield* sql`WITH candidates AS (
 SELECT id,request_id,reply_id,last_reply_id,message_id,entity_type,entity_id,shard_id,kind,tag,processed,deliver_at,rowid,payload FROM ${messages}
 WHERE message_id=${key} OR (entity_type='Workflow/smoke.echo' AND entity_id=${binding.executionId} AND tag='run')
 LIMIT 2
 )
 SELECT CAST(m.id AS TEXT) AS request_id, CAST(r.id AS TEXT) AS reply_id,
 m.payload AS request,r.payload AS terminal
 FROM candidates m JOIN ${replies} r ON r.request_id=m.id AND r.id=m.last_reply_id
 WHERE (SELECT COUNT(*) FROM candidates)=1
 AND m.message_id=${key} AND m.entity_type='Workflow/smoke.echo' AND m.entity_id=${binding.executionId}
 AND m.shard_id=${pin.shard} AND m.kind=0 AND m.tag='run' AND m.processed=TRUE
 AND m.id=m.request_id AND m.reply_id IS NULL AND m.deliver_at IS NULL
 AND m.rowid>0 AND r.rowid>0 AND m.id<>r.id
 AND r.kind=0 AND r.sequence IS NULL AND r.acked=FALSE
 AND (SELECT COUNT(*) FROM ${messages} x WHERE x.request_id=m.id OR x.reply_id=r.id)=1
 AND (SELECT COUNT(*) FROM ${replies} y WHERE y.request_id=m.id OR y.id=r.id)=1
 AND length(m.payload) BETWEEN 1 AND 65536 AND length(r.payload) BETWEEN 1 AND 65536
 LIMIT 2`;
  const [row] = yield* Schema.decodeUnknownEffect(linked)(rows, strict);
  return { binding, request: row.request, terminal: row.terminal, observedAt: now };
});

const matches = (pin: Pin, b: Binding) =>
  [
    pin.sessionId === b.sessionId,
    pin.generation === b.generation,
    pin.attemptId === b.attemptId,
    pin.sourceRevision === b.sourceRevision,
    pin.storeIdentityDigest === b.storeIdentityDigest,
    b.workId === "owned-smoke:" + b.runId,
    /^[a-f0-9]{32}$/.test(b.executionId),
  ].every(Boolean);

// Trusted composition authenticates a fresh plan, shard, store digest, clock
// and independent prepared readback. Keep the dedicated read-only snapshot
// open throughout, with verified table visibility, OID and bounded cancellation.
// This observation grants no authority to persist a receipt or settle work.
export const observeSmokeResult = ({
  expected,
  expectedBinding,
  snapshot,
  prepared,
  now,
}: {
  expected: Pin;
  expectedBinding: Binding;
  snapshot: { identity: Pin; sql: SqlClient };
  prepared: { binding: Binding; readback: (evidence: Evidence) => Effect.Effect<Receipt, unknown> };
  now: () => number;
}) =>
  Effect.gen(function* () {
    const pin = yield* Schema.decodeUnknownEffect(scope)(expected, strict);
    const actual = yield* Schema.decodeUnknownEffect(scope)(snapshot.identity, strict);
    const binding = Object.freeze(
      yield* Schema.decodeUnknownEffect(Binding)(prepared.binding, strict),
    );
    if (!Schema.toEquivalence(scope)(pin, actual) || !matches(pin, binding)) return yield* deny();
    const trusted = yield* Schema.decodeUnknownEffect(Binding)(expectedBinding, strict);
    if (!Schema.toEquivalence(Binding)(binding, trusted)) return yield* deny();
    const start = now();
    if (!Schema.is(Schema.Int.check(Schema.isGreaterThan(0)))(start)) return yield* deny();
    const evidence = yield* read(snapshot.sql, pin, binding, start);
    const verified = yield* Schema.decodeUnknownEffect(Receipt)(
      yield* prepared.readback(evidence),
      strict,
    );
    const end = now();
    if (
      !Schema.toEquivalence(Binding)(binding, verified.binding) ||
      verified.observedAt !== start ||
      !fresh(start, end)
    )
      return yield* deny();
    return { resultDigest: verified.resultDigest, observedAt: start };
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.mapError(() => new Unverified({})),
  );

type Plan = typeof RepositoryOwnedWorkflowProviderPlanSchema.Type;
type Observer = Parameters<typeof observeSmokeResult>[0];
type ScopeRequest = Pick<
  Pin,
  "sessionId" | "generation" | "attemptId" | "sourceRevision" | "storeIdentityDigest"
> & { owner: string; targetIds: readonly ["smoke.echo"] };
type Authority = {
  configuration: Parameters<typeof ownedWorkflowPostgresIdentityForPlan>[0];
  plan: Plan;
  attempt: Plan["attempt"];
  resources: Plan["resourceBindings"];
  databaseOid: string;
  shard: string;
  accepted: Binding;
};

const derive = Effect.fnUntraced(function* (pins: Authority) {
  const plan = yield* Schema.decodeUnknownEffect(RepositoryOwnedWorkflowProviderPlanSchema)(
    pins.plan,
    strict,
  );
  const runtime = plan.workflowRuntime.runtimeBindings;
  if (!repositoryOwnedWorkflowProviderPlanMatchesAttempt(plan, pins.attempt, pins.resources))
    return yield* deny();
  if (
    !runtime.smokeEnabled ||
    !runtime.ownedInertSmokeTarget ||
    runtime.smokeTargets.length ||
    runtime.triggers.length
  )
    return yield* deny();
  const id = yield* ownedWorkflowPostgresIdentityForPlan(pins.configuration, plan);
  const storeIdentityDigest = createHash("sha256")
    .update(
      JSON.stringify([
        id.clusterStore,
        plan.workflowRuntime.workflowGroupTarget,
        id.executionDatabaseIdentity,
        id.groupDigest,
      ]),
    )
    .digest("hex");
  const {
    sessionId,
    generation,
    attemptId,
    sourceRevision,
    clusterStore,
    executionDatabaseIdentity,
  } = id;
  const expected = yield* Schema.decodeUnknownEffect(scope)({
    sessionId,
    generation,
    attemptId,
    sourceRevision,
    clusterStore,
    executionDatabaseIdentity,
    storeIdentityDigest,
    shard: pins.shard,
  });
  const accepted = yield* Schema.decodeUnknownEffect(Binding)(pins.accepted, strict);
  if (!matches(expected, accepted)) return yield* deny();
  const request: ScopeRequest = {
    sessionId,
    generation,
    attemptId,
    sourceRevision,
    storeIdentityDigest,
    owner: sessionId,
    targetIds: ["smoke.echo"],
  };
  return { expected, accepted, request };
});

const boundedClock = (now: () => number, start: number) => {
  let previous = start;
  return () => {
    const current = now();
    if (!fresh(start, current) || current < previous) return NaN;
    previous = current;
    return current;
  };
};

// The caller authenticates the plan, independent accepted work, attempt, resource,
// OID and shard. Keep a dedicated isolated read-only snapshot of the verified
// tables open and current throughout. Preparation is a trusted pure capability,
// never a verifier supplied by the observed store.
export const observePlannedSmoke = ({
  authority,
  snapshot,
  prepare,
  now,
}: {
  authority: Authority;
  snapshot: Observer["snapshot"] & { databaseOid: string };
  prepare: (request: ScopeRequest) => Effect.Effect<Observer["prepared"], unknown>;
  now: () => number;
}) =>
  Effect.gen(function* () {
    const start = now();
    if (!Schema.is(Schema.Int.check(Schema.isGreaterThan(0)))(start)) return yield* deny();
    const pins = yield* Effect.try({
      try: () => structuredClone(authority),
      catch: () => new Unverified({}),
    });
    const { identity, sql, databaseOid } = snapshot;
    const actual = yield* Schema.decodeUnknownEffect(scope)(identity, strict);
    if (!Schema.is(WorkflowDatabaseOid)(databaseOid) || pins.databaseOid !== databaseOid)
      return yield* deny();
    const { expected, accepted, request } = yield* derive(pins);
    if (!Schema.toEquivalence(scope)(expected, actual)) return yield* deny();
    const prepared = yield* prepare(request);
    return yield* observeSmokeResult({
      expected,
      expectedBinding: accepted,
      snapshot: { identity: actual, sql },
      prepared,
      now: boundedClock(now, start),
    });
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.mapError(() => new Unverified({})),
  );
