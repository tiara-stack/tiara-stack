import { Effect, Match, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql/SqlClient";
import { parseJsonWithoutDuplicateKeys } from "./owned-workflow-postgres-infisical";
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NullableText = Schema.NullOr(Schema.String);

/** SQL projection for one Effect Cluster reply and its exact originating request. */
const OwnedWorkflowClusterReplyCensusRowSchema = Schema.Struct({
  rowid: Schema.String,
  id: Schema.String,
  kind: Schema.NullOr(Schema.Int),
  request_id: Schema.String,
  payload: NullableText,
  sequence: Schema.NullOr(Schema.Int),
  acked: Schema.NullOr(Schema.Boolean),
  request_row_count: Count,
  request_id_from_message: NullableText,
  request_kind: Schema.NullOr(Schema.Int),
  request_processed: Schema.NullOr(Schema.Boolean),
  request_last_reply_id: NullableText,
  request_message_id: NullableText,
  request_shard_id: NullableText,
  request_entity_type: NullableText,
  request_entity_id: NullableText,
  request_tag: NullableText,
  request_payload: NullableText,
  request_headers: NullableText,
  terminal_reply_count: Count,
  ack_link_count: Count,
  acknowledged_chunk_message_count: Count,
});
type OwnedWorkflowClusterReplyCensusRow = typeof OwnedWorkflowClusterReplyCensusRowSchema.Type;
const OwnedWorkflowClusterReplyCensusMaximumRows = 4_096;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const parseJson = (value: string | null) => {
  if (value === null) return undefined;
  try {
    return parseJsonWithoutDuplicateKeys(value);
  } catch {
    return undefined;
  }
};
const isJsonObject = (value: unknown): value is Record<string, unknown> => isRecord(value);

const exitPayloadIsValid = (encoded: string | null) => {
  const value = parseJson(encoded);
  if (!isRecord(value)) return false;
  if (value._tag === "Success") return exactKeys(value, ["_tag", "value"]);
  if (
    value._tag !== "Failure" ||
    !exactKeys(value, ["_tag", "cause"]) ||
    !Array.isArray(value.cause)
  )
    return false;
  return (
    value.cause.length > 0 &&
    value.cause.every((cause) => {
      if (!isRecord(cause)) return false;
      return Match.value(cause._tag).pipe(
        Match.when("Fail", () => exactKeys(cause, ["_tag", "error"])),
        Match.when("Die", () => exactKeys(cause, ["_tag", "defect"])),
        Match.when(
          "Interrupt",
          () =>
            exactKeys(cause, ["_tag"]) ||
            (exactKeys(cause, ["_tag", "fiberId"]) &&
              (cause.fiberId === undefined || typeof cause.fiberId === "number")),
        ),
        Match.orElse(() => false),
      );
    })
  );
};

const requestRowIdentityIsBound = (row: OwnedWorkflowClusterReplyCensusRow) =>
  row.request_row_count === 1 &&
  row.request_id_from_message === row.request_id &&
  row.request_kind === 0;

const requestRowFieldsArePresent = (row: OwnedWorkflowClusterReplyCensusRow) =>
  row.request_entity_type !== null &&
  row.request_entity_type.length > 0 &&
  row.request_entity_id !== null &&
  row.request_entity_id.length > 0 &&
  row.request_shard_id !== null &&
  row.request_shard_id.length > 0 &&
  row.request_tag !== null &&
  row.request_tag.length > 0;

const requestEnvelopeIsReadable = (row: OwnedWorkflowClusterReplyCensusRow) =>
  isJsonObject(parseJson(row.request_payload)) && isJsonObject(parseJson(row.request_headers));

const requestRowIsBound = (row: OwnedWorkflowClusterReplyCensusRow) =>
  requestRowIdentityIsBound(row) &&
  requestRowFieldsArePresent(row) &&
  requestEnvelopeIsReadable(row);
const terminalReplyRowIsBound = (row: OwnedWorkflowClusterReplyCensusRow) =>
  row.acked === false &&
  row.sequence === null &&
  row.request_processed === true &&
  row.request_last_reply_id === row.id &&
  row.terminal_reply_count === 1 &&
  row.ack_link_count === 0 &&
  row.acknowledged_chunk_message_count === 0 &&
  exitPayloadIsValid(row.payload) &&
  requestRowIsBound(row);

type Row = OwnedWorkflowClusterReplyCensusRow;
const validId = (id: string) => /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;

const chunk = (row: Row, index: number) => {
  const payload = parseJson(row.payload);
  return (
    row.kind === null &&
    row.sequence === index &&
    row.acked === true &&
    row.ack_link_count === 1 &&
    row.acknowledged_chunk_message_count === 1 &&
    Array.isArray(payload) &&
    payload.length > 0
  );
};

const sameRequest = (row: Row, last: Row) =>
  row.request_entity_type === last.request_entity_type &&
  row.request_entity_id === last.request_entity_id &&
  row.request_message_id === last.request_message_id &&
  row.request_tag === last.request_tag &&
  row.request_shard_id === last.request_shard_id &&
  row.request_payload === last.request_payload &&
  row.request_headers === last.request_headers;

const consistent = (row: Row, last: Row, terminal: boolean) =>
  requestRowIsBound(row) &&
  row.request_entity_type !== "Workflow/smoke.echo" &&
  row.request_last_reply_id === last.id &&
  row.request_processed === terminal &&
  row.terminal_reply_count === Number(terminal) &&
  sameRequest(row, last);

const classifyRequest = (rows: ReadonlyArray<Row>) => {
  const last = rows.at(-1);
  if (!last) return undefined;
  // The same original message is joined to every reply in a single snapshot.
  const terminal = last.kind === 0;
  const chunks = terminal ? rows.slice(0, -1) : rows;
  if (!chunks.every(chunk) || (terminal && !terminalReplyRowIsBound(last))) return undefined;
  if (!rows.every((row) => consistent(row, last, terminal))) return undefined;
  return { terminals: Number(terminal), chunks: chunks.length };
};
const invalid = "cluster-reply-census-unavailable";
const groupReplies = (rows: ReadonlyArray<Row>) => {
  const ids = new Set<string>();
  const requests = new Map<string, Row[]>();
  let previous = 0n;
  for (const row of rows) {
    if (
      !validId(row.rowid) ||
      BigInt(row.rowid) <= previous ||
      !validId(row.id) ||
      !validId(row.request_id) ||
      ids.has(row.id)
    )
      return undefined;
    previous = BigInt(row.rowid);
    ids.add(row.id);
    const group = requests.get(row.request_id) ?? [];
    group.push(row);
    requests.set(row.request_id, group);
  }
  return requests;
};
const classify = (rows: ReadonlyArray<Row>) => {
  const requests = groupReplies(rows);
  if (!requests) return Effect.fail(invalid);
  let retainedTerminalReplyCount = 0;
  let acknowledgedChunkReplyCount = 0;
  for (const group of requests.values()) {
    const counts = classifyRequest(group);
    if (!counts) continue;
    retainedTerminalReplyCount += counts.terminals;
    acknowledgedChunkReplyCount += counts.chunks;
  }
  const unresolvedReplyCount =
    rows.length - retainedTerminalReplyCount - acknowledgedChunkReplyCount;
  return Effect.succeed({
    rowCount: rows.length,
    complete: unresolvedReplyCount === 0,
    retainedTerminalReplyCount,
    acknowledgedChunkReplyCount,
    unresolvedReplyCount,
  });
};

// Caller authenticates the isolated store and supplies its read-only snapshot.
// Even a complete reply census says nothing about outstanding requests or cessation.
// Smoke rows stay unresolved until independent authenticated receipt history exists.
export const inspectClusterReplies = (sql: SqlClient, clusterStore: string) =>
  Effect.gen(function* () {
    if (!/^w[a-f0-9]{24}_cluster$/.test(clusterStore)) return yield* Effect.fail(invalid);
    const messages = sql(clusterStore + "_messages");
    const replies = sql(clusterStore + "_replies");
    const raw = yield* sql`
    SELECT CAST(replies.rowid AS TEXT) AS rowid,
      CAST(replies.id AS TEXT) AS id,
      replies.kind,
      CAST(replies.request_id AS TEXT) AS request_id,
      replies.payload,
      replies.sequence,
      replies.acked,
      (SELECT COUNT(*)::int FROM ${messages} AS original_request
        WHERE original_request.id=replies.request_id
          AND original_request.kind=0
          AND original_request.request_id=replies.request_id) AS request_row_count,
      CAST(request_row.request_id AS TEXT) AS request_id_from_message,
      request_row.kind AS request_kind,
      request_row.processed AS request_processed,
      CAST(request_row.last_reply_id AS TEXT) AS request_last_reply_id,
      request_row.message_id AS request_message_id,
      request_row.shard_id AS request_shard_id,
      request_row.entity_type AS request_entity_type,
      request_row.entity_id AS request_entity_id,
      request_row.tag AS request_tag,
      request_row.payload AS request_payload,
      request_row.headers AS request_headers,
      (SELECT COUNT(*)::int FROM ${replies} AS terminal_reply
        WHERE terminal_reply.request_id=replies.request_id
          AND terminal_reply.kind=0) AS terminal_reply_count,
      (SELECT COUNT(*)::int FROM ${messages} AS link
        WHERE link.kind=1 AND link.reply_id=replies.id) AS ack_link_count,
      (SELECT COUNT(*)::int FROM ${messages} AS acknowledgement
        WHERE acknowledgement.kind=1
          AND acknowledgement.request_id=replies.request_id
          AND acknowledgement.reply_id=replies.id
          AND acknowledgement.shard_id=request_row.shard_id AND acknowledgement.entity_type=request_row.entity_type AND acknowledgement.entity_id=request_row.entity_id AND acknowledgement.processed=TRUE) AS acknowledged_chunk_message_count
    FROM ${replies} AS replies
    LEFT JOIN ${messages} AS request_row ON request_row.id=replies.request_id
    ORDER BY replies.rowid ASC
    LIMIT ${OwnedWorkflowClusterReplyCensusMaximumRows + 1}`;
    if (raw.length > OwnedWorkflowClusterReplyCensusMaximumRows) return yield* Effect.fail(invalid);
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Array(OwnedWorkflowClusterReplyCensusRowSchema),
    )(raw);
    return yield* classify(rows);
  }).pipe(Effect.mapError(() => invalid));
