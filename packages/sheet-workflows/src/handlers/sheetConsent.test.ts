import { stageSheetConsent } from "../services/stageSheetConsent";
import { createHash } from "node:crypto";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { EffectivePrincipal } from "sheet-auth/identity";
import { SheetsVerifyMetadataInput } from "sheet-workflow-contracts";
import { consentStore } from "../services/sheetConsent";
import {
  cancelConsent,
  consentCandidate,
  completePreview,
  claimConsent,
  verifyGoogleFile,
} from "./sheetConsent";

it.effect("accepts exact Viewer metadata and never returns cell data", () =>
  Effect.gen(function* () {
    const read = async () => ({
      spreadsheetId: "sheet-a",
      properties: { title: "Event" },
      sheets: [{ properties: { title: "Roster" }, data: ["private"] }],
    });
    expect(yield* verifyGoogleFile("sheet-a", read)).toEqual({
      title: "Event",
      tabNames: ["Roster"],
    });
    expect(yield* Effect.isFailure(verifyGoogleFile("sheet-b", read))).toBe(true);
    expect(
      yield* Effect.isFailure(
        verifyGoogleFile("sheet-a", () => Promise.reject(new Error("revoked"))),
      ),
    ).toBe(true);
  }),
);
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE sheet_connect_consent(ticket text primary key,discord_id text,workspace_id text,spreadsheet_id text,draft_version integer,expires_at text,state_hash text,probe_id text,stage_id text,verified boolean default false)`;
  const state = crypto.randomUUID();
  const digest = createHash("sha256").update(state).digest("hex");
  yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,draft_version,expires_at,state_hash) VALUES ('ticket','123456789012345678','workspace','sheet-a',3,datetime('now','+5 minutes'),${digest})`;
  const principal = Schema.decodeUnknownSync(EffectivePrincipal)({
    kind: "user",
    userId: "user",
    discordAccount: { accountId: "123456789012345678" },
  });
  const input = Schema.decodeUnknownSync(SheetsVerifyMetadataInput)({
    workspaceId: "workspace",
    spreadsheetId: "sheet-a",
    probe: true,
  });
  const store = yield* consentStore;
  return { sql, state, principal, input, store };
});
it.effect("claims once and rejects foreign users, spoofed state and early staging", () =>
  Effect.gen(function* () {
    const { sql, state, principal, input, store } = yield* setup;
    const claim = (nonce: string, owner = "123456789012345678") =>
      claimConsent(sql, "ticket", owner, nonce, "preview");
    expect(yield* Effect.isFailure(claim(state, "other"))).toBe(true);
    expect(yield* Effect.isFailure(claim("spoof"))).toBe(true);
    expect(
      yield* Effect.isFailure(claimConsent(sql, "ticket", "123456789012345678", state, "stage")),
    ).toBe(true);
    const probe = yield* claim(state);
    expect(yield* Effect.isFailure(claim(state))).toBe(true);
    let reads = 0;
    const read = () =>
      Effect.sync(() => {
        reads++;
      });
    const foreign = Schema.decodeUnknownSync(SheetsVerifyMetadataInput)({
      ...input,
      workspaceId: "other",
    });
    expect(yield* Effect.isFailure(store.prepare(foreign, principal, probe, read))).toBe(true);
    expect(yield* Effect.isFailure(store.prepare(input, principal, "other", read))).toBe(true);
    expect(reads).toBe(0);
    expect(yield* store.prepare(input, principal, probe, read)).toEqual({
      workspaceId: "workspace",
      spreadsheetId: "sheet-a",
      ticket: null,
    });
    expect(reads).toBe(1);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
it.effect(
  "rejects stale setup, another Discord account, conflicting drafts, active and legacy sources",
  () =>
    Effect.gen(function* () {
      const { sql } = yield* setup;
      yield* sql`CREATE TABLE sheet_db_config_workspace_sheet(workspace_id text,deleted_at integer,draft_version integer,active_revision_id text,source text,draft text)`;
      yield* sql`CREATE TABLE sheet_db_config_workspace(workspace_id text,deleted_at integer,sheet_id text)`;
      const check = consentCandidate(sql, "ticket", "123456789012345678");
      expect(yield* Effect.isFailure(check)).toBe(true);
      yield* sql`UPDATE sheet_connect_consent SET draft_version=0`;
      expect(yield* check).toEqual({
        workspaceId: "workspace",
        spreadsheetId: "sheet-a",
        version: 0,
      });
      expect(yield* Effect.isFailure(consentCandidate(sql, "ticket", "other"))).toBe(true);
      yield* sql`INSERT INTO sheet_db_config_workspace VALUES ('workspace',NULL,'legacy')`;
      expect(yield* Effect.isFailure(check)).toBe(true);
      yield* sql`DELETE FROM sheet_db_config_workspace`;
      yield* sql`INSERT INTO sheet_db_config_workspace_sheet VALUES ('workspace',NULL,0,NULL,'{"kind":"owned","revisionId":null}','{"spreadsheetId":"other"}')`;
      expect(yield* Effect.isFailure(check)).toBe(true);
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft='{"spreadsheetId":"sheet-a"}'`;
      expect(yield* Effect.isSuccess(check)).toBe(true);
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET active_revision_id='live'`;
      expect(yield* Effect.isFailure(check)).toBe(true);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
const stagingFixture = (resume: boolean) =>
  Effect.gen(function* () {
    const { sql, state, principal, store, input } = yield* setup;
    yield* sql`CREATE TABLE sheet_db_config_workspace(workspace_id text,deleted_at integer,sheet_id text)`;
    yield* sql`CREATE TABLE sheet_db_config_workspace_sheet(workspace_id text primary key,deleted_at integer,draft_version integer,active_revision_id text,source text,draft text,diagnostics text,created_at text,updated_at text)`;
    yield* sql`CREATE TABLE sheet_verified_binding(workspace_id text,spreadsheet_id text,primary key(workspace_id,spreadsheet_id))`;
    yield* sql`CREATE TABLE sheet_db_audit_sheet_configuration(event_id text primary key,workspace_id text,operation text,outcome text,invocation_id text,effective_principal text,metadata text,created_at text,updated_at text)`;
    const range = JSON.stringify({
      spreadsheetId: "sheet-a",
      users: { userIds: { startColumn: 17 } },
    });
    if (resume)
      yield* sql`INSERT INTO sheet_db_config_workspace_sheet(workspace_id,draft_version,source,draft,diagnostics) VALUES ('workspace',3,'{"kind":"owned","revisionId":null}',${range},'[]')`;
    else yield* sql`UPDATE sheet_connect_consent SET draft_version=0`;
    const owner = "123456789012345678";
    const preview = yield* claimConsent(sql, "ticket", owner, state, "preview");
    expect(yield* Effect.isFailure(completePreview(sql, "ticket", owner, "spoof"))).toBe(true);
    yield* completePreview(sql, "ticket", owner, preview);
    const next = crypto.randomUUID();
    yield* sql`UPDATE sheet_connect_consent SET state_hash=${createHash("sha256").update(next).digest("hex")}`;
    const probe = yield* claimConsent(sql, "ticket", owner, next, "stage");
    const stage = { ...input, principal, ticket: "ticket", probe, version: resume ? 3 : 0 };
    return { sql, stage, range, store };
  });

for (const resume of [false, true]) {
  it.effect(
    "rolls back proof and audit failures and stages once on replay, resume=" + String(resume),
    () =>
      Effect.gen(function* () {
        const { sql, stage, range, store } = yield* stagingFixture(resume);
        const commit = stageSheetConsent(sql, stage);
        const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
        for (const table of ["sheet_verified_binding", "sheet_db_audit_sheet_configuration"]) {
          yield* sql`CREATE TRIGGER inject_failure BEFORE INSERT ON ${sql(table)} BEGIN SELECT RAISE(ABORT,'injected failure'); END`;
          expect(yield* Effect.isFailure(commit)).toBe(true);
          expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
          expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([]);
          expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
          expect(yield* sql`SELECT probe_id,stage_id FROM sheet_connect_consent`).toEqual([
            { probe_id: stage.probe, stage_id: null },
          ]);
          yield* sql`DROP TRIGGER inject_failure`;
        }
        yield* commit;
        yield* commit;
        expect(yield* store.trusted(stage)).toBe(true);
        const rows = yield* sql<{
          draft: string;
          diagnostics: string;
        }>`SELECT draft,diagnostics,draft_version,active_revision_id FROM sheet_db_config_workspace_sheet`;
        expect(rows).toMatchObject([
          { draft_version: stage.version + 1, active_revision_id: null },
        ]);
        if (resume) expect(rows[0]?.draft).toBe(range);
        else expect(rows[0]?.diagnostics).toContain("InvalidRange");
        expect(
          yield* sql`SELECT invocation_id,effective_principal,metadata,operation,outcome FROM sheet_db_audit_sheet_configuration`,
        ).toEqual([
          {
            invocation_id: stage.probe,
            effective_principal: JSON.stringify({ kind: "user", id: "user" }),
            metadata: JSON.stringify({ draftVersion: stage.version + 1 }),
            operation: "connect",
            outcome: "succeeded",
          },
        ]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
}
it.effect("denies wrong owner, stale version, conflicting files and expired stage requests", () =>
  Effect.gen(function* () {
    const { sql, stage } = yield* stagingFixture(true);
    const other = Schema.decodeUnknownSync(EffectivePrincipal)({
      kind: "user",
      userId: "other",
      discordAccount: { accountId: "123456789012345679" },
    });
    for (const patch of [
      { principal: other },
      { workspaceId: "other" },
      { spreadsheetId: "other" },
      { version: 4 },
      { probe: "other" },
    ]) {
      expect(yield* Effect.isFailure(stageSheetConsent(sql, { ...stage, ...patch }))).toBe(true);
    }
    yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=4`;
    expect(yield* Effect.isFailure(stageSheetConsent(sql, stage))).toBe(true);
    yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=3`;
    yield* sql`UPDATE sheet_connect_consent SET expires_at=datetime('now','-1 minute')`;
    expect(yield* Effect.isFailure(stageSheetConsent(sql, stage))).toBe(true);
    expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("only one competing ticket can advance a pending setup version", () =>
  Effect.gen(function* () {
    const { sql, stage } = yield* stagingFixture(true);
    const second = { ...stage, ticket: "second", probe: crypto.randomUUID() };
    yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,draft_version,expires_at,probe_id,verified)
 SELECT ${second.ticket},discord_id,workspace_id,spreadsheet_id,draft_version,expires_at,${second.probe},verified FROM sheet_connect_consent`;
    const winners = yield* Effect.forEach(
      [stage, second],
      (request) => Effect.isSuccess(stageSheetConsent(sql, request)),
      { concurrency: 2 },
    );
    expect(winners.filter(Boolean)).toHaveLength(1);
    expect(yield* sql`SELECT draft_version FROM sheet_db_config_workspace_sheet`).toEqual([
      { draft_version: 4 },
    ]);
    expect(yield* sql`SELECT invocation_id FROM sheet_db_audit_sheet_configuration`).toHaveLength(
      1,
    );
    expect(
      yield* sql`SELECT stage_id FROM sheet_connect_consent WHERE stage_id IS NOT NULL`,
    ).toHaveLength(1);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "cancels only the owner's pending ticket and reports a completed stage without undoing it",
  () =>
    Effect.gen(function* () {
      const { sql, stage, store } = yield* stagingFixture(false);
      const owner = "123456789012345678";
      expect(yield* Effect.isFailure(cancelConsent(sql, stage.ticket, "other"))).toBe(true);
      yield* stageSheetConsent(sql, stage);
      expect(yield* cancelConsent(sql, stage.ticket, owner)).toEqual({ cancelled: false });
      expect(yield* store.trusted(stage)).toBe(true);
      yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id) VALUES ('pending',${owner})`;
      expect(yield* cancelConsent(sql, "pending", owner)).toEqual({ cancelled: true });
      expect(yield* Effect.isFailure(cancelConsent(sql, "pending", owner))).toBe(true);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
