import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { workflowHttpServerExecutorFromHandler } from "effect-zero-workflow/contract/http/server";
import { WorkflowInvocationUnauthorized } from "effect-zero-workflow/contract/transport";
import { SheetsDescribe, SheetsReadSnapshot } from "sheet-workflow-contracts";
import { ReadOnlyWorkflowAuthorization } from "../readOnly/authorization";
import { makeReadOnlyWorkflowTransportHandler } from "../readOnly/registry";
import {
  workflowTestContext as context,
  workflowTestInvocationId as invocationId,
} from "./testHelpers";

const tab = {
  sheetId: 0,
  title: "private roster",
  sheetType: "GRID",
  hidden: false,
  rowCount: 10,
  columnCount: 5,
};
const fixture = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE sheet_verified_binding(workspace_id text,spreadsheet_id text)`;
  yield* sql`CREATE TABLE sheet_db_config_workspace(workspace_id text,sheet_id text,deleted_at integer)`;
  yield* sql`CREATE TABLE sheet_db_config_workspace_sheet(workspace_id text,draft_version integer,deleted_at integer,draft text,active_revision_id text,source text,diagnostics text)`;
  yield* sql`INSERT INTO sheet_db_config_workspace_sheet VALUES ('w',3,NULL,'{"spreadsheetId":"pending"}','r1','{"kind":"owned","revisionId":"r1"}','[]')`;
  yield* sql`CREATE TABLE sheet_db_config_workspace_sheet_revision(workspace_id text,revision_id text,spreadsheet_id text,configuration text,deleted_at integer)`;
  yield* sql`INSERT INTO sheet_db_config_workspace_sheet_revision VALUES ('w','r1','live','{"spreadsheetId":"live"}',NULL)`;
  yield* sql`CREATE TABLE sheet_connect_consent(preview_id text,preview_user_id text,discord_id text,workspace_id text,spreadsheet_id text,draft_version integer,active_revision_id text,expires_at text,stage_id text)`;
  yield* sql`INSERT INTO sheet_connect_consent VALUES ('proof','user-1','discord-1','w','pending',3,'r1',datetime('now','+5 minutes'),NULL)`;
  return sql;
});
const scenarios = [
  "expired",
  "revoked",
  "before first observation",
  "draft",
  "revision",
  "new proof",
  "other file",
  "unavailable",
  "other owner",
] as const;
const changeGrant = (change: (typeof scenarios)[number]) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    if (change === "draft") yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=4`;
    if (change === "revision")
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET active_revision_id='r2'`;
    if (change === "other file")
      yield* sql`UPDATE sheet_connect_consent SET spreadsheet_id='another'`;
    if (change === "other owner")
      yield* sql`UPDATE sheet_connect_consent SET preview_user_id='another'`;
    if (change === "expired")
      yield* sql`UPDATE sheet_connect_consent SET expires_at=datetime('now','-1 second')`;
    if (change === "unavailable") yield* sql`DROP TABLE sheet_connect_consent`;
    if (change === "new proof") yield* sql`UPDATE sheet_connect_consent SET preview_id='renewed'`;
  });
const observe = (
  contract: typeof SheetsDescribe | typeof SheetsReadSnapshot,
  change: (typeof scenarios)[number],
) =>
  Effect.gen(function* () {
    yield* fixture;
    let revoked = false;
    const auth = Layer.mock(ReadOnlyWorkflowAuthorization)({
      authorize: () =>
        Effect.suspend(() =>
          revoked
            ? Effect.fail(new WorkflowInvocationUnauthorized({ message: "revoked" }))
            : Effect.void,
        ),
    });
    const contents =
      contract === SheetsDescribe
        ? { tabs: [tab] }
        : {
            tab,
            window: { startRow: 0, startColumn: 0, rowCount: 1, columnCount: 1 },
            cells: [{ row: 0, column: 0, formattedValue: "private cell" }],
            rowMetadata: [],
            columnMetadata: [],
            merges: [],
            windowFetchedAtEpochMs: 1,
          };
    const value = {
      ...contents,
      workspaceId: "w",
      spreadsheetId: "pending",
      metadataFetchedAtEpochMs: 1,
      recoveredPreview: { id: "proof", version: 3, revision: "r1", remainingMs: 999999 },
    };
    const row = {
      runId: invocationId,
      status: "succeeded" as const,
      result: value,
      createdAt: 1,
      updatedAt: 1,
      completedAt: 1,
      error: null,
    };
    const history =
      change === "expired"
        ? [
            {
              ...row,
              runId: "123e4567-e89b-42d3-a456-426614174001",
              result: {
                ...contents,
                workspaceId: "w",
                spreadsheetId: "live",
                metadataFetchedAtEpochMs: 1,
              },
            },
          ]
        : [];
    const handler = yield* makeReadOnlyWorkflowTransportHandler({
      enqueue: () => Effect.die("must not enqueue"),
      get: () => Effect.succeed(row),
      list: () => Effect.succeed([row, ...history]),
    });
    const http = workflowHttpServerExecutorFromHandler(handler);
    const get = http
      .get(contract, context, invocationId)
      .pipe(Stream.runHead, Effect.provide(auth));
    const list = http
      .list(contract, context, { limit: 10 })
      .pipe(Stream.runHead, Effect.provide(auth));
    if (change !== "before first observation") {
      const observed = yield* get;
      expect(observed).toMatchObject({
        value: {
          value: {
            result: {
              _tag: "Success",
              value: {
                ...value,
                recoveredPreview: { ...value.recoveredPreview, remainingMs: expect.any(Number) },
              },
            },
          },
        },
      });
      expect(observed).not.toMatchObject({ value: { value: { result: { value } } } });
      const listed = Option.getOrThrow(yield* list);
      expect(listed).toHaveLength(1 + history.length);
      expect(listed[0]).toMatchObject({
        result: { value: { recoveredPreview: { id: "proof", remainingMs: expect.any(Number) } } },
      });
      expect(listed[0]).not.toMatchObject({
        result: { value: { recoveredPreview: { remainingMs: 999999 } } },
      });
      expect(row.result.recoveredPreview.remainingMs).toBe(999999);
    }
    if (change === "revoked" || change === "before first observation") revoked = true;
    yield* changeGrant(change);
    const denied = yield* Effect.exit(get);
    expect(Exit.findErrorOption(denied)).toMatchObject({
      _tag: "Some",
      value: { _tag: "WorkflowObservationUnauthorized" },
    });
    expect(Option.getOrThrow(yield* list)).toMatchObject(
      history.map(({ result }) => ({ result: { _tag: "Success", value: result } })),
    );
  });
for (const contract of [SheetsDescribe, SheetsReadSnapshot] as const) {
  for (const change of scenarios)
    it.effect(contract.identity + " denies stored get/list after " + change, () =>
      observe(contract, change).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    );
}

const previewRow = (index: number, workspaceId: string, id: string) => ({
  runId: "123e4567-e89b-42d3-a456-42661417400" + index,
  status: "succeeded" as const,
  result: {
    tabs: [tab],
    workspaceId,
    spreadsheetId: "pending",
    metadataFetchedAtEpochMs: index,
    recoveredPreview: { id, version: 3, revision: "r1" },
  },
  createdAt: 1,
  updatedAt: 1,
  completedAt: 1,
  error: null,
});

for (const loss of ["management", "expiry", "none"] as const) {
  it.effect("decides all rows together when list assembly encounters " + loss, () =>
    Effect.gen(function* () {
      const sql = yield* fixture;
      yield* sql`INSERT INTO sheet_db_config_workspace_sheet SELECT 'x',draft_version,NULL,draft,active_revision_id,source,diagnostics FROM sheet_db_config_workspace_sheet`;
      yield* sql`INSERT INTO sheet_db_config_workspace_sheet_revision SELECT 'x',revision_id,spreadsheet_id,configuration,NULL FROM sheet_db_config_workspace_sheet_revision`;
      yield* sql`INSERT INTO sheet_connect_consent SELECT 'other',preview_user_id,discord_id,'x',spreadsheet_id,draft_version,active_revision_id,expires_at,NULL FROM sheet_connect_consent`;
      let checks = 0;
      const auth = Layer.mock(ReadOnlyWorkflowAuthorization)({
        authorize: (_contract, _principal, input) =>
          Effect.gen(function* () {
            if (!Schema.is(Schema.Struct({ workspaceId: Schema.Literal("w") }))(input)) return;
            if (++checks < 2) return;
            if (loss === "management")
              return yield* Effect.fail(new WorkflowInvocationUnauthorized({ message: "revoked" }));
            if (loss === "expiry")
              yield* sql`UPDATE sheet_connect_consent SET expires_at=datetime('now','-1 second') WHERE workspace_id='w'`.pipe(
                Effect.orDie,
              );
          }),
      });
      const rows = [
        previewRow(1, "w", "proof"),
        previewRow(2, "x", "other"),
        previewRow(3, "w", "proof"),
        previewRow(4, "x", "proof"),
        previewRow(5, "x", "other"),
      ];
      const handler = yield* makeReadOnlyWorkflowTransportHandler({
        enqueue: () => Effect.die("unexpected enqueue"),
        get: () => Effect.die("unexpected get"),
        list: () => Effect.succeed(rows),
      });
      const result = yield* workflowHttpServerExecutorFromHandler(handler)
        .list(SheetsDescribe, context, { limit: 10 })
        .pipe(Stream.runHead, Effect.provide(auth));
      expect(Option.getOrThrow(result)).toMatchObject(
        (loss === "none" ? [1, 2, 3, 5] : [2, 5]).map((metadataFetchedAtEpochMs) => ({
          result: { value: { metadataFetchedAtEpochMs } },
        })),
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
}

it.effect(
  "pages past expired previews and resumes from the last visible run at equal timestamps",
  () =>
    Effect.gen(function* () {
      const sql = yield* fixture;
      yield* sql`INSERT INTO sheet_connect_consent SELECT 'expired',preview_user_id,discord_id,workspace_id,spreadsheet_id,draft_version,active_revision_id,datetime('now','-1 second'),NULL FROM sheet_connect_consent`;
      const rows = [6, 5, 4, 3, 2, 1].map((index) =>
        previewRow(index, "w", [6, 5, 3].includes(index) ? "expired" : "proof"),
      );
      const cursors: string[] = [];
      const handler = yield* makeReadOnlyWorkflowTransportHandler({
        enqueue: () => Effect.die("unexpected enqueue"),
        get: () => Effect.die("unexpected get"),
        list: (_, __, { cursor, limit }) => {
          if (cursor) {
            expect(cursor.submittedAt.getTime()).toBe(1);
            cursors.push(cursor.invocationId);
          }
          return Effect.succeed(
            rows.filter((row) => !cursor || row.runId < cursor.invocationId).slice(0, limit),
          );
        },
      });
      const auth = Layer.mock(ReadOnlyWorkflowAuthorization)({ authorize: () => Effect.void });
      const first = yield* handler
        .list(SheetsDescribe, context, { limit: 2 })
        .pipe(Effect.provide(auth));
      expect(first.map((run) => run.reference.invocationId)).toEqual([
        rows[2]?.runId,
        rows[4]?.runId,
      ]);
      const last = first.at(-1);
      if (!last) return yield* Effect.die("missing first page");
      const second = yield* handler
        .list(SheetsDescribe, context, {
          limit: 2,
          cursor: { submittedAt: last.submittedAt, invocationId: last.reference.invocationId },
        })
        .pipe(Effect.provide(auth));
      expect(second.map((run) => run.reference.invocationId)).toEqual([rows[5]?.runId]);
      expect(cursors[0]).toBe(rows[1]?.runId);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("drops retained previews when consent expires during a refill", () =>
  Effect.gen(function* () {
    const sql = yield* fixture;
    const handler = yield* makeReadOnlyWorkflowTransportHandler({
      enqueue: () => Effect.die("unexpected enqueue"),
      get: () => Effect.die("unexpected get"),
      list: (_, __, { cursor }) =>
        cursor
          ? changeGrant("expired").pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.orDie,
              Effect.as([previewRow(1, "w", "proof")]),
            )
          : Effect.succeed([previewRow(3, "w", "proof"), previewRow(2, "w", "obsolete")]),
    });
    const auth = Layer.mock(ReadOnlyWorkflowAuthorization)({ authorize: () => Effect.void });
    const runs = yield* handler
      .list(SheetsDescribe, context, { limit: 2 })
      .pipe(Effect.provide(auth));
    expect(runs).toEqual([]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rechecks historical spreadsheet identity and activation on get and list", () =>
  Effect.gen(function* () {
    const sql = yield* fixture;
    yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=NULL`;
    yield* sql`INSERT INTO sheet_db_config_workspace_sheet_revision VALUES ('w','previous','old','{"spreadsheetId":"old"}',NULL)`;
    yield* sql`CREATE TABLE sheet_db_audit_sheet_configuration(workspace_id text, operation text, outcome text, deleted_at integer, metadata text)`;
    yield* sql`INSERT INTO sheet_db_audit_sheet_configuration VALUES ('w','activate','succeeded',NULL,'{"revisionId":"previous"}')`;
    const row = {
      ...previewRow(1, "w", "unused"),
      runId: invocationId,
      result: {
        tabs: [tab],
        workspaceId: "w",
        spreadsheetId: "old",
        previouslyLiveRevisionId: "previous",
        metadataFetchedAtEpochMs: 1,
      },
    };
    const handler = yield* makeReadOnlyWorkflowTransportHandler({
      enqueue: () => Effect.die("unexpected enqueue"),
      get: () => Effect.succeed(row),
      list: () => Effect.succeed([row]),
    });
    const get = handler.get(SheetsDescribe, context, invocationId);
    const list = handler.list(SheetsDescribe, context, { limit: 10 });
    expect(yield* get).toBeDefined();
    expect(yield* list).toHaveLength(1);
    yield* sql`UPDATE sheet_db_config_workspace_sheet_revision SET spreadsheet_id='other' WHERE revision_id='previous'`;
    expect(Exit.findErrorOption(yield* Effect.exit(get))).toMatchObject({
      _tag: "Some",
      value: { _tag: "WorkflowObservationUnauthorized" },
    });
    expect(yield* list).toHaveLength(0);
    yield* sql`UPDATE sheet_db_config_workspace_sheet_revision SET spreadsheet_id='old' WHERE revision_id='previous'`;
    yield* sql`UPDATE sheet_db_audit_sheet_configuration SET workspace_id='other'`;
    expect(Exit.findErrorOption(yield* Effect.exit(get))).toMatchObject({
      _tag: "Some",
      value: { _tag: "WorkflowObservationUnauthorized" },
    });
    expect(yield* list).toHaveLength(0);
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
    Effect.provide(Layer.mock(ReadOnlyWorkflowAuthorization)({ authorize: () => Effect.void })),
  ),
);
