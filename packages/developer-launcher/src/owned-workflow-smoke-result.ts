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
