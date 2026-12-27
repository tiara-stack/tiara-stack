import { createHash } from "node:crypto";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { EffectivePrincipal } from "sheet-auth/identity";
import { SheetsVerifyMetadataInput } from "sheet-workflow-contracts";
import { consentStore } from "../services/sheetConsent";
import { consentCandidate, completeConsent, claimConsent, verifyGoogleFile } from "./sheetConsent";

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
it.effect("binds stage to the verified invocation, exact file and version and expires access", () =>
  Effect.gen(function* () {
    const { sql, state, principal, input, store } = yield* setup;
    yield* sql`UPDATE sheet_connect_consent SET verified=true,stage_id='save'`;
    expect(yield* store.stage(input, 3, principal, "save")).toBe(true);
    expect(yield* store.stage(input, 2, principal, "save")).toBe(false);
    expect(yield* store.stage(input, 3, principal, "other")).toBe(false);
    expect(yield* store.stage({ ...input, spreadsheetId: "other" }, 3, principal, "save")).toBe(
      false,
    );
    yield* sql`UPDATE sheet_connect_consent SET expires_at=datetime('now','-1 minute')`;
    expect(yield* store.stage(input, 3, principal, "save")).toBe(false);
    yield* sql`UPDATE sheet_connect_consent SET stage_id=NULL`;
    expect(
      yield* Effect.isFailure(claimConsent(sql, "ticket", "123456789012345678", state, "preview")),
    ).toBe(true);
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
it.effect("only the current successful probe can issue one stage grant", () =>
  Effect.gen(function* () {
    const { sql, state, input, principal, store } = yield* setup;
    const owner = "123456789012345678";
    const probe = yield* claimConsent(sql, "ticket", owner, state, "preview");
    expect(yield* Effect.isFailure(completeConsent(sql, "ticket", owner, "spoof", "preview"))).toBe(
      true,
    );
    expect(yield* completeConsent(sql, "ticket", owner, probe, "preview")).toBeNull();
    expect(yield* store.stage(input, 3, principal, probe)).toBe(false);
    const next = crypto.randomUUID();
    yield* sql`UPDATE sheet_connect_consent SET state_hash=${createHash("sha256").update(next).digest("hex")}`;
    const fresh = yield* claimConsent(sql, "ticket", owner, next, "stage");
    const grant = yield* completeConsent(sql, "ticket", owner, fresh, "stage");
    expect(yield* store.stage(input, 3, principal, grant ?? "")).toBe(true);
    expect(yield* Effect.isFailure(completeConsent(sql, "ticket", owner, fresh, "stage"))).toBe(
      true,
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
