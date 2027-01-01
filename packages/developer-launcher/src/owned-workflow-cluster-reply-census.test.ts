import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Stream } from "effect";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, SqlError, Statement } from "effect/unstable/sql";
import type { Connection } from "effect/unstable/sql/SqlConnection";
import { inspectClusterReplies } from "./owned-workflow-cluster-reply-census";

const store = "w" + "a".repeat(24) + "_cluster";
const terminal = {
  rowid: "1",
  id: "201",
  kind: 0,
  request_id: "101",
  payload: JSON.stringify({ _tag: "Success", value: "result" }),
  sequence: null,
  acked: false,
  request_row_count: 1,
  request_id_from_message: "101",
  request_kind: 0,
  request_processed: true,
  request_last_reply_id: "201",
  request_message_id: "owned:request:101",
  request_shard_id: "shard:fixture",
  request_entity_type: "fixture.workflow",
  request_entity_id: "execution:fixture",
  request_tag: "run",
  request_payload: JSON.stringify({ value: "input" }),
  request_headers: "{}",
  terminal_reply_count: 1,
  ack_link_count: 0,
  acknowledged_chunk_message_count: 0,
};
const chunk = {
  ...terminal,
  kind: null,
  sequence: 0,
  acked: true,
  payload: "[1]",
  ack_link_count: 1,
  acknowledged_chunk_message_count: 1,
  terminal_reply_count: 0,
  request_processed: false,
};
const fixture = Effect.fnUntraced(function* (
  rows: ReadonlyArray<object>,
  failure?: "interrupt" | "error",
) {
  const commands: string[] = [];
  const execute: Connection["execute"] = (text, params) => {
    commands.push(text);
    expect(params).toEqual([4097]);
    if (failure === "interrupt") return Effect.interrupt;
    if (failure === "error")
      return Effect.fail(
        new SqlError.SqlError({ reason: new SqlError.UnknownError({ cause: "private" }) }),
      );
    return Effect.succeed(rows);
  };
  const connection: Connection = {
    execute,
    executeUnprepared: execute,
    executeRaw: (q, p) => execute(q, p, undefined),
    executeValues: () => Effect.die("unexpected"),
    executeStream: () => Stream.empty,
  };
  const sql = yield* SqlClient.make({
    acquirer: Effect.succeed(connection),
    compiler: Statement.makeCompilerSqlite(),
    spanAttributes: [],
  }).pipe(Effect.provide(Reactivity.layer));
  return { commands, read: inspectClusterReplies(sql, store), sql };
});
const inspect = Effect.fnUntraced(function* (rows: ReadonlyArray<object>) {
  return yield* (yield* fixture(rows)).read;
});
it.effect("projects a bounded ordered snapshot with exact request and acknowledgement joins", () =>
  Effect.gen(function* () {
    const f = yield* fixture([]);
    expect(yield* f.read).toMatchObject({ complete: true, rowCount: 0 });
    expect(f.commands).toHaveLength(1);
    const query = f.commands[0];
    for (const part of [
      store + "_messages",
      store + "_replies",
      "request_row.id=replies.request_id",
      "original_request.request_id=replies.request_id",
      "acknowledgement.request_id=replies.request_id",
      "acknowledgement.reply_id=replies.id",
      "acknowledgement.processed=TRUE",
      "ORDER BY replies.rowid ASC",
      "LIMIT ?",
    ])
      expect(query).toContain(part);
    expect(query).not.toMatch(/insert|delete|update/i);
    expect(yield* inspect([terminal])).toMatchObject({
      complete: true,
      retainedTerminalReplyCount: 1,
    });
    expect(yield* inspect([chunk])).toMatchObject({
      complete: true,
      acknowledgedChunkReplyCount: 1,
    });
    expect(
      yield* inspect([
        { ...chunk, id: "200", request_processed: true, terminal_reply_count: 1 },
        { ...terminal, rowid: "2" },
      ]),
    ).toEqual({
      complete: true,
      rowCount: 2,
      retainedTerminalReplyCount: 1,
      acknowledgedChunkReplyCount: 1,
      unresolvedReplyCount: 0,
    });
  }),
);
it.effect("holds incomplete exits and chunks and never adopts smoke from reply data", () =>
  Effect.gen(function* () {
    for (const patch of [
      { request_id_from_message: "102" },
      { request_row_count: 0 },
      { request_row_count: 2 },
      { request_kind: 1 },
      { request_processed: false },
      { request_last_reply_id: "9" },
      { terminal_reply_count: 2 },
      { acked: true },
      { sequence: 0 },
      { payload: "{}" },
      { payload: '{"_tag":"Success","value":1,"value":2}' },
      { kind: 2 },
      { request_headers: "private" },
      { request_payload: "null" },
    ]) {
      expect((yield* inspect([{ ...terminal, ...patch }])).unresolvedReplyCount).toBe(1);
    }
    for (const patch of [
      { sequence: 1 },
      { sequence: null },
      { acked: false },
      { acknowledged_chunk_message_count: 0 },
      { acknowledged_chunk_message_count: 2 },
      { payload: "[]" },
      { request_last_reply_id: null },
      { request_processed: true },
    ]) {
      expect((yield* inspect([{ ...chunk, ...patch }])).complete).toBe(false);
    }
    for (const row of [terminal, chunk]) {
      for (const receipt of [
        undefined,
        {},
        { executionId: "other", terminalStatus: "succeeded" },
      ]) {
        const smoke = {
          ...row,
          request_entity_type: "Workflow/smoke.echo",
          request_payload: JSON.stringify({ receipt }),
        };
        expect((yield* inspect([smoke])).complete).toBe(false);
      }
    }
  }),
);
it.effect(
  "rejects overflow, ambiguous identities and malformed projections without exposing data",
  () =>
    Effect.gen(function* () {
      const rows = Array.from({ length: 4096 }, (_, i) => ({
        ...terminal,
        id: String(i + 1),
        rowid: String(i + 1),
        request_last_reply_id: String(i + 1),
        request_id: String(i + 5000),
        request_id_from_message: String(i + 5000),
      }));
      expect((yield* inspect(rows)).retainedTerminalReplyCount).toBe(4096);
      for (const bad of [
        [...rows, terminal],
        [terminal, terminal],
        [terminal, { ...terminal, rowid: "2" }],
        [{ ...terminal, id: "private" }],
        [{ ...terminal, kind: "private" }],
      ]) {
        expect(yield* Effect.flip(inspect(bad))).toBe("cluster-reply-census-unavailable");
      }
      const f = yield* fixture([], "error");
      expect(yield* Effect.flip(inspectClusterReplies(f.sql, "private"))).toBe(
        "cluster-reply-census-unavailable",
      );
      expect(f.commands).toHaveLength(0);
      expect(yield* Effect.flip(f.read)).toBe("cluster-reply-census-unavailable");
      const exit = yield* Effect.exit((yield* fixture([], "interrupt")).read);
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }),
);

it.effect("requires a single processed acknowledgement across all links to a reply", () =>
  Effect.gen(function* () {
    const db = yield* SqlClient.SqlClient;
    const f = yield* fixture([]);
    yield* f.read;
    const [query] = f.commands;
    if (!query) return yield* Effect.die("missing census query");
    // Execute the generated projection with SQLite VALUES tables. The SQLite
    // compiler already supplies ? placeholders. Only remove PostgreSQL int casts.
    const select = query.replaceAll("::int", "");
    const read = (extra: string, processed = 1) =>
      db.unsafe<{ acked: number; request_processed: number }>(
        `
      WITH ${store}_messages(id,request_id,kind,processed,last_reply_id,message_id,shard_id,entity_type,entity_id,tag,payload,headers,reply_id) AS (
        VALUES (101,101,0,1,202,NULL,'s','t','e','run','{}','{}',NULL),
        (301,101,1,?,202,NULL,'s','t','e',NULL,NULL,NULL,201)
        ${extra}
      ), ${store}_replies(rowid,id,kind,request_id,payload,sequence,acked) AS (
        VALUES (1,201,NULL,101,'[1]',0,1),(2,202,0,101,'{"_tag":"Success","value":1}',NULL,0)
      ) ${select}`,
        [processed, 4097],
      );
    const second = (state: number, shard = "s", reply = 201) =>
      `,(302,101,1,${state},NULL,NULL,'${shard}','t','e',NULL,NULL,NULL,${reply})`;
    for (const [extra, state, complete] of [
      ["", 1, true],
      ["", 0, false],
      [second(0), 1, false],
      [second(1), 0, false],
      [second(1), 1, false],
      [second(1, "other"), 1, false],
      [second(0, "s", 202), 1, false],
      [second(1, "s", 999), 1, true],
    ] as const) {
      const rows = yield* read(extra, state);
      expect(rows).toHaveLength(2);
      const result = yield* inspect(
        rows.map((row) => ({
          ...row,
          acked: row.acked === 1,
          request_processed: row.request_processed === 1,
        })),
      );
      expect(result.complete).toBe(complete);
    }
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
