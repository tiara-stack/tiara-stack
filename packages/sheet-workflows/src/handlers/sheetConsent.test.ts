import { ConfigProvider, Context, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { ReadOnlyWorkflowAuthorization } from "../workflows/readOnly/authorization";
import { WorkflowInvocationUnauthorized } from "effect-zero-workflow/contract/transport";
import { stageSheetConsent } from "../services/stageSheetConsent";
import { createHash } from "node:crypto";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { EffectivePrincipal } from "sheet-auth/identity";
import { SheetsVerifyMetadataInput, SheetsVerifyMetadata } from "sheet-workflow-contracts";
import { consentStore } from "../services/sheetConsent";
import {
  cancelConsent,
  makeConsentRoute,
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
      tabs: [],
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
  yield* sql`CREATE TABLE sheet_replacement_review(workspace_id text primary key,spreadsheet_id text,active_revision_id text,draft_version integer,fingerprint text,approved integer,total integer)`;
  yield* sql`CREATE TABLE sheet_connect_consent(ticket text primary key,discord_id text,workspace_id text,spreadsheet_id text,draft_version integer,active_revision_id text,expires_at text,preview_id text unique,preview_user_id text,state_hash text,probe_id text,stage_id text,review_fingerprint text,chat_preview text,chat_action text,verified boolean default false)`;
  yield* sql`CREATE TABLE sheet_db_config_workspace_sheet_revision(workspace_id text,revision_id text,spreadsheet_id text,configuration text,deleted_at integer)`;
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
  "rejects stale setup, another Discord account, stale live revision and legacy sources",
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
        recoverable: false,
        previewOnly: false,
      });
      expect(yield* Effect.isFailure(consentCandidate(sql, "ticket", "other"))).toBe(true);
      yield* sql`INSERT INTO sheet_db_config_workspace VALUES ('workspace',NULL,'legacy')`;
      expect(yield* Effect.isFailure(check)).toBe(true);
      yield* sql`DELETE FROM sheet_db_config_workspace`;
      yield* sql`INSERT INTO sheet_db_config_workspace_sheet VALUES ('workspace',NULL,0,NULL,'{"kind":"owned","revisionId":null}','{"spreadsheetId":"other"}')`;
      expect((yield* check).previewOnly).toBe(true);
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
    yield* sql`CREATE TABLE sheet_db_config_workspace_sheet(workspace_id text primary key,deleted_at integer,draft_version integer,active_revision_id text,source text,draft text,base_revision_id text,diagnostics text,created_at text,updated_at text)`;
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
const expectConsentDenied = Effect.fn("test.expectConsentDenied")(function* <A, E, R>(
  program: Effect.Effect<A, E, R>,
) {
  const exit = yield* Effect.exit(program);
  expect(Exit.findErrorOption(exit)).toMatchObject({
    _tag: "Some",
    value: { _tag: "AuthorizationRevoked", policy: "sheet.connect" },
  });
});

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
      yield* expectConsentDenied(stageSheetConsent(sql, { ...stage, ...patch }));
    }
    yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=4`;
    yield* expectConsentDenied(stageSheetConsent(sql, stage));
    yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=3`;
    yield* sql`UPDATE sheet_connect_consent SET expires_at=datetime('now','-1 minute')`;
    yield* expectConsentDenied(stageSheetConsent(sql, stage));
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

it.effect("does not reissue consent or churn a verified pending draft", () =>
  Effect.gen(function* () {
    const { sql, stage, store } = yield* stagingFixture(true);
    const request = {
      workspaceId: stage.workspaceId,
      spreadsheetId: stage.spreadsheetId,
      version: stage.version,
    };
    const prepare = () =>
      store.prepare(request, stage.principal, crypto.randomUUID(), () =>
        Effect.die("unexpected provider read"),
      );
    expect((yield* prepare()).ticket).not.toBeNull();
    yield* stageSheetConsent(sql, stage);
    const before = yield* sql`SELECT * FROM sheet_connect_consent`;
    expect(
      (yield* store.prepare({ ...request, version: 4 }, stage.principal, crypto.randomUUID(), () =>
        Effect.die("unexpected provider read"),
      )).ticket,
    ).toBeNull();
    expect(yield* sql`SELECT * FROM sheet_connect_consent`).toEqual(before);
    const probe = crypto.randomUUID();
    yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,draft_version,expires_at,probe_id,verified)
 SELECT 'preissued',discord_id,workspace_id,spreadsheet_id,4,expires_at,${probe},true FROM sheet_connect_consent WHERE ticket='ticket'`;
    yield* stageSheetConsent(sql, { ...stage, ticket: "preissued", version: 4, probe });
    expect(yield* sql`SELECT draft_version FROM sheet_db_config_workspace_sheet`).toEqual([
      { draft_version: 4 },
    ]);
    expect(yield* sql`SELECT event_id FROM sheet_db_audit_sheet_configuration`).toHaveLength(1);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const origin = "https://dashboard.example.org";
const privateInfo = { title: "Private event", tabNames: ["Roster", "Times"] };
const denials = ["personal", "runner", "revoked"] as const;
type Denial = (typeof denials)[number];
const ProbeState = Context.Service<{
  calls: string[];
  firstTab: number;
  duringProbe: Effect.Effect<void>;
  denied: Denial | undefined;
  revoked: boolean;
}>("test/sheetConsentProbe");
const routeFixture = Effect.gen(function* () {
  const { sql, stage } = yield* stagingFixture(false);
  const ticket = crypto.randomUUID();
  yield* sql`UPDATE sheet_connect_consent SET ticket=${ticket},probe_id=NULL,verified=false`;
  const probeState = yield* ProbeState;
  const { calls } = probeState;
  const auth = Layer.mock(ReadOnlyWorkflowAuthorization)({
    authorize: () =>
      Effect.suspend(() =>
        probeState.revoked
          ? Effect.fail(new WorkflowInvocationUnauthorized({ message: "revoked" }))
          : Effect.void,
      ),
  });
  const route = makeConsentRoute(
    () => Effect.succeed({ ownerKey: "user:user", principal: stage.principal }),
    (id) =>
      verifyGoogleFile(id, async () => {
        calls.push("personal:" + id);
        if (probeState.denied === "personal") throw new Error("private error");
        return {
          spreadsheetId: id,
          properties: { title: privateInfo.title },
          sheets: privateInfo.tabNames.map((title, i) => ({
            properties: {
              title,
              sheetId: probeState.firstTab + i,
              gridProperties: { rowCount: 20, columnCount: 10 },
            },
          })),
        };
      }),
    (_, input, probe) =>
      Effect.gen(function* () {
        calls.push("runner:" + input.spreadsheetId);
        yield* probeState.duringProbe;
        if (probeState.denied === "runner") return yield* Effect.fail("private error");
        if (probeState.denied === "revoked") probeState.revoked = true;
        expect(probe).toBeTruthy();
      }),
  );
  const handler = yield* HttpRouter.toHttpEffect(route.pipe(Layer.provide(HttpRouter.layer)));
  const send = (action: string, state?: string, review?: object) =>
    handler.pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(
          new Request(origin + "/sheet-connect", {
            method: "POST",
            headers: { origin, "content-type": "application/json" },
            body: JSON.stringify({ action, ticket, state, code: "simulated", ...review }),
          }),
        ),
      ),
      Effect.provide(auth),
      Effect.map((response) => HttpServerResponse.toWeb(response)),
    );
  const submit = (action: string, review?: object, link = ticket) =>
    Effect.gen(function* () {
      const begin = yield* send("begin", undefined, { ticket: link });
      const { state } = yield* Effect.tryPromise(() => begin.json()).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ state: Schema.String }))),
      );
      const response = yield* send(action, state, { ...review, ticket: link });
      const body = yield* Effect.tryPromise(() => response.text());
      return { status: response.status, body };
    });
  return {
    submit,
    ticket,
    principal: stage.principal,
    send,
    sql,
    calls,
    onProbe: (effect: Effect.Effect<void>) => {
      probeState.duringProbe = effect;
    },
    changeTab: (id: number) => {
      probeState.firstTab = id;
    },
    deny: (value: Denial) => {
      probeState.denied = value;
    },
  };
});
const routeLayers = Layer.mergeAll(
  Layer.sync(ProbeState, () => ({
    calls: [],
    firstTab: 7,
    duringProbe: Effect.void,
    denied: undefined,
    revoked: false,
  })),
  SqliteClient.layer({ filename: ":memory:" }),
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({
      SHEET_WEB_BASE_URL: origin,
      SHEET_CONNECT_GOOGLE_CLIENT_ID: "simulated",
      SHEET_CONNECT_GOOGLE_CLIENT_SECRET: "simulated",
    }),
  ),
);
for (const action of ["preview", "stage"]) {
  for (const denial of denials) {
    it.effect(action + " fails privately on " + denial + " denial", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { submit, sql, calls, deny } = yield* routeFixture;
          if (action === "stage") expect((yield* submit("preview")).status).toBe(200);
          calls.length = 0;
          deny(denial);
          expect(yield* submit(action)).toEqual({ status: 403, body: "" });
          expect(calls).toEqual(
            denial === "personal" ? ["personal:sheet-a"] : ["personal:sheet-a", "runner:sheet-a"],
          );
          expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual([]);
          expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([]);
          expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
        }),
      ).pipe(Effect.provide(routeLayers)),
    );
  }
}
it.effect("checks both readers for preview and again before explicit staging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { submit, sql, calls } = yield* routeFixture;
      const preview = yield* submit("preview");
      expect(preview.status).toBe(200);
      expect(JSON.parse(preview.body)).toEqual({
        ...privateInfo,
        previewOnly: false,
        spreadsheetId: "sheet-a",
        verifiedAt: expect.any(String),
      });
      expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual([]);
      expect(yield* submit("stage")).toEqual({ status: 200, body: '{"staged":true}' });
      expect(calls).toEqual([
        "personal:sheet-a",
        "runner:sheet-a",
        "personal:sheet-a",
        "runner:sheet-a",
      ]);
      expect(
        yield* sql`SELECT draft_version,active_revision_id FROM sheet_db_config_workspace_sheet`,
      ).toEqual([{ draft_version: 1, active_revision_id: null }]);
    }),
  ).pipe(Effect.provide(routeLayers)),
);

const replacementFixture = (mode: "active" | "pending" | "both") =>
  Effect.gen(function* () {
    const fixture = yield* routeFixture;
    const { sql } = fixture;
    const live = mode === "pending" ? null : "r1";
    const source = JSON.stringify({ kind: "owned", revisionId: live });
    const ids = { sheetId: 7, startRow: 0, endRow: 4, startColumn: 0, endColumn: 1 };
    const configuration = {
      schemaVersion: 1,
      spreadsheetId: "original",
      users: { userIds: ids, userSheetNames: { ...ids, startColumn: 1, endColumn: 2 } },
      teams: [],
      event: { startTimeEpochMs: 123 },
      schedules: [],
      runners: [],
    };
    const pending =
      mode === "active"
        ? null
        : { ...configuration, spreadsheetId: "pending", event: { startTimeEpochMs: 456 } };
    if (live)
      yield* sql`INSERT INTO sheet_db_config_workspace_sheet_revision VALUES ('workspace','r1','original',${JSON.stringify(configuration)},NULL)`;
    yield* sql`INSERT INTO sheet_db_config_workspace_sheet(workspace_id,draft_version,source,active_revision_id,draft,diagnostics) VALUES ('workspace',3,${source},${live},${pending ? JSON.stringify(pending) : null},'[]')`;
    yield* sql`UPDATE sheet_connect_consent SET active_revision_id=${live},draft_version=3`;
    return { ...fixture, configuration, pending, live };
  });
for (const mode of ["active", "pending", "both"] as const) {
  it.effect("allows private preview but rejects unreviewed replacement writes for " + mode, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, submit, send, calls } = yield* replacementFixture(mode);
        yield* sql`INSERT INTO sheet_verified_binding VALUES ('workspace','original')`;
        const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
        const revisions = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet_revision`;
        const begin = yield* send("begin");
        expect(yield* Effect.tryPromise(() => begin.json())).toMatchObject({ previewOnly: true });
        expect(calls).toEqual([]);
        expect((yield* submit("replace")).status).toBe(403);
        const preview = yield* submit("preview");
        expect(preview.status).toBe(200);
        expect(JSON.parse(preview.body)).toMatchObject({ ...privateInfo, previewOnly: true });
        expect(yield* sql`SELECT ticket FROM sheet_connect_consent WHERE verified`).toEqual([]);
        expect((yield* submit("stage")).status).toBe(403);
        expect((yield* submit("replace")).status).toBe(403);
        expect(calls).toEqual(["personal:sheet-a", "runner:sheet-a"]);
        expect((yield* send("cancel")).status).toBe(200);
        expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
        expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet_revision`).toEqual(
          revisions,
        );
        expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([
          { workspace_id: "workspace", spreadsheet_id: "original" },
        ]);
        expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
      }),
    ).pipe(Effect.provide(routeLayers)),
  );
}
for (const failure of ["cancel", "stale", "source", ...denials] as const) {
  it.effect("leaves replacement unpublished and pending edits intact on " + failure, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, deny, submit, send } = yield* replacementFixture("both");
        expect((yield* submit("preview")).status).toBe(200);
        if (failure === "stale")
          yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=4`;
        if (failure === "source")
          yield* sql`UPDATE sheet_db_config_workspace_sheet SET active_revision_id=NULL`;
        const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
        if (failure === "cancel") expect((yield* send("cancel")).status).toBe(200);
        if (failure === "stale" || failure === "source" || failure === "cancel")
          expect((yield* send("begin")).status).toBe(403);
        else {
          deny(failure);
          expect((yield* submit("preview")).status).toBe(403);
        }
        expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
        expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([]);
        expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
      }),
    ).pipe(Effect.provide(routeLayers)),
  );
}

it.effect(
  "direct staging cannot replace a pending or active spreadsheet even with a verified ticket",
  () =>
    Effect.gen(function* () {
      const { sql, stage } = yield* stagingFixture(true);
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft='{"spreadsheetId":"other","edits":42}'`;
      yield* expectConsentDenied(stageSheetConsent(sql, stage));
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=NULL,active_revision_id='r1',source='{"kind":"owned","revisionId":"r1"}'`;
      yield* expectConsentDenied(stageSheetConsent(sql, stage));
      expect(
        yield* sql`SELECT draft_version,active_revision_id FROM sheet_db_config_workspace_sheet`,
      ).toEqual([{ draft_version: 3, active_revision_id: "r1" }]);
      expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([]);
      expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const migratedDraft = Effect.gen(function* () {
  const fixture = yield* replacementFixture("both");
  yield* fixture.sql`UPDATE sheet_connect_consent SET spreadsheet_id='pending'`;
  return fixture;
});
it.effect(
  "recovers only the requesting manager's exact pre-migration draft preview without trusting it for writes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, principal, send, submit, calls } = yield* migratedDraft;
        const store = yield* consentStore;
        const candidate = { workspaceId: "workspace", spreadsheetId: "pending", version: 3 };
        const check = store.preview(candidate, "r1", principal);
        const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
        expect(yield* check).toBe(false);
        expect((yield* submit("preview")).status).toBe(200);
        expect(yield* check).toBe(false);
        expect((yield* submit("stage")).status).toBe(403);
        const begin = yield* send("begin");
        expect(yield* Effect.tryPromise(() => begin.json())).toMatchObject({
          previewOnly: true,
          recoverable: true,
        });
        calls.length = 0;
        expect((yield* submit("recover")).status).toBe(200);
        expect(calls).toEqual(["personal:pending", "runner:pending"]);
        expect(yield* check).toMatchObject({ id: expect.any(String), version: 3, revision: "r1" });
        expect(yield* store.trusted(candidate)).toBe(false);
        const other = Schema.decodeUnknownSync(EffectivePrincipal)({
          kind: "user",
          userId: "other",
          discordAccount: { accountId: "123456789012345679" },
        });
        expect(yield* store.preview(candidate, "r1", other)).toBe(false);
        expect(yield* store.preview({ ...candidate, workspaceId: "other" }, "r1", principal)).toBe(
          false,
        );
        expect(
          yield* store.preview({ ...candidate, spreadsheetId: "other" }, "r1", principal),
        ).toBe(false);
        expect(yield* store.preview({ ...candidate, version: 4 }, "r1", principal)).toBe(false);
        expect(yield* store.preview(candidate, "r2", principal)).toBe(false);
        expect((yield* send("begin")).status).toBe(403);
        expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
        expect(yield* sql`SELECT * FROM sheet_verified_binding`).toEqual([]);
        expect(
          yield* sql`SELECT operation,metadata FROM sheet_db_audit_sheet_configuration`,
        ).toEqual([{ operation: "recoverDraftPreview", metadata: '{"draftVersion":3}' }]);
        yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=4`;
        expect(yield* check).toBe(false);
        yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft_version=3,active_revision_id='r2'`;
        expect(yield* check).toBe(false);
        yield* sql`UPDATE sheet_db_config_workspace_sheet SET active_revision_id='r1'`;
        yield* sql`UPDATE sheet_connect_consent SET expires_at=datetime('now','-1 minute')`;
        expect(yield* check).toBe(false);
      }),
    ).pipe(Effect.provide(routeLayers)),
);
for (const failure of [...denials, "audit"] as const) {
  it.effect("denies draft recovery and rolls back on " + failure, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, deny, submit } = yield* migratedDraft;
        if (failure === "audit")
          yield* sql`CREATE TRIGGER reject_audit BEFORE INSERT ON sheet_db_audit_sheet_configuration BEGIN SELECT RAISE(ABORT,'injected failure'); END`;
        else deny(failure);
        expect(yield* submit("recover")).toEqual({ status: 403, body: "" });
        expect(
          yield* sql`SELECT ticket FROM sheet_connect_consent WHERE preview_id IS NOT NULL`,
        ).toEqual([]);
        expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
      }),
    ).pipe(Effect.provide(routeLayers)),
  );
}

const decodeReview = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      review: Schema.Struct({
        liveId: Schema.NullOr(Schema.String),
        pendingId: Schema.NullOr(Schema.String),
        approved: Schema.Int,
        total: Schema.Int,
        path: Schema.String,
        staged: Schema.Boolean,
        fingerprint: Schema.NonEmptyString,
        repair: Schema.Boolean,
        proposed: Schema.String,
      }),
    }),
  ),
);
const readReview = (response: { status: number; body: string }) => {
  expect(response.status).toBe(200);
  return decodeReview(response.body).review;
};

it.effect("stages without approving, then requires each matching range and rejects replay", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, submit } = yield* replacementFixture("both");
      const preview = readReview(yield* submit("preview"));
      expect(preview).toMatchObject({
        liveId: "original",
        pendingId: "pending",
        approved: 0,
        total: 2,
        staged: false,
      });
      const staged = readReview(yield* submit("replace", preview));
      expect(staged).toMatchObject({
        pendingId: "sheet-a",
        liveId: "original",
        approved: 0,
        staged: true,
        path: "users.userIds",
      });
      const first = readReview(yield* submit("approve", staged));
      expect(first).toMatchObject({ approved: 1, total: 2, path: "users.userSheetNames" });
      expect((yield* submit("approve", staged)).status).toBe(403);
      expect(readReview(yield* submit("approve", first))).toMatchObject({
        approved: 2,
        pendingId: "sheet-a",
      });
      expect(
        yield* sql`SELECT active_revision_id,draft->>'spreadsheetId' AS file,draft->'event'->>'startTimeEpochMs' AS time FROM sheet_db_config_workspace_sheet`,
      ).toEqual([{ active_revision_id: "r1", file: "sheet-a", time: 456 }]);
      const audits = yield* sql`SELECT metadata FROM sheet_db_audit_sheet_configuration`;
      expect(audits).toHaveLength(3);
      expect(JSON.stringify(audits)).not.toMatch(/Roster|sheet-a|original|456/);
    }),
  ).pipe(Effect.provide(routeLayers)),
);

it.effect(
  "requires repair after a matching tab is recreated and hides details on access loss",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, submit, changeTab, deny } = yield* replacementFixture("active");
        const preview = readReview(yield* submit("preview"));
        expect(preview.pendingId).toBeNull();
        const staged = readReview(yield* submit("replace", preview));
        expect(staged.pendingId).toBe("sheet-a");
        const first = readReview(yield* submit("approve", staged));
        changeTab(17);
        expect(yield* submit("approve", first)).toEqual({ status: 403, body: "" });
        const changed = readReview(yield* submit("preview"));
        expect(changed).toMatchObject({ approved: 0, repair: true, staged: false });
        const missing = readReview(yield* submit("replace", changed));
        expect(yield* submit("approve", missing)).toEqual({ status: 403, body: "" });
        const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
        deny("revoked");
        expect(yield* submit("preview")).toEqual({ status: 403, body: "" });
        expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
        expect(yield* sql`SELECT approved FROM sheet_replacement_review`).toEqual([
          { approved: 0 },
        ]);
      }),
    ).pipe(Effect.provide(routeLayers)),
);

it.effect("rolls back replacement staging and trust when the audit fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, submit } = yield* replacementFixture("pending");
      const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
      const preview = readReview(yield* submit("preview"));
      yield* sql`CREATE TRIGGER reject_audit BEFORE INSERT ON sheet_db_audit_sheet_configuration BEGIN SELECT RAISE(ABORT,'injected failure'); END`;
      expect(yield* submit("replace", preview)).toEqual({ status: 403, body: "" });
      expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
      expect(yield* sql`SELECT * FROM sheet_replacement_review`).toEqual([]);
      yield* sql`DROP TRIGGER reject_audit`;
      const staged = readReview(yield* submit("replace", preview));
      expect(staged).toMatchObject({ liveId: null, approved: 0, staged: true });
      expect((yield* submit("stage")).status).toBe(403);
      expect(readReview(yield* submit("approve", staged)).approved).toBe(1);
    }),
  ).pipe(Effect.provide(routeLayers)),
);

it.effect("keeps the staged draft on cancellation and requires fresh approvals after repair", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, submit, send } = yield* replacementFixture("both");
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=json_set(draft,'$.users.userSheetNames.sheetId',77)`;
      const preview = readReview(yield* submit("preview"));
      const staged = readReview(yield* submit("replace", preview));
      const broken = readReview(yield* submit("approve", staged));
      expect(broken).toMatchObject({ approved: 1, path: "users.userSheetNames", repair: true });
      expect(yield* submit("approve", broken)).toEqual({ status: 403, body: "" });
      const before = yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`;
      expect((yield* send("cancel")).status).toBe(200);
      expect((yield* send("begin")).status).toBe(403);
      expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual(before);
      // Simulate the editor saving the repaired tab ID and /sheet connect issuing a fresh ticket.
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=json_set(draft,'$.users.userSheetNames.sheetId',7),draft_version=draft_version+1`;
      const link = crypto.randomUUID();
      yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,draft_version,active_revision_id,expires_at)
    SELECT ${link},'123456789012345678',workspace_id,draft->>'spreadsheetId',draft_version,active_revision_id,datetime('now','+5 minutes') FROM sheet_db_config_workspace_sheet`;
      const resume = (action: string, review?: object) =>
        submit(action, review, link).pipe(Effect.map(readReview));
      const corrected = yield* resume("preview");
      expect(corrected).toMatchObject({ approved: 0, staged: false, pendingId: "sheet-a" });
      expect(corrected.fingerprint).not.toBe(broken.fingerprint);
      const first = yield* resume("replace", corrected);
      const second = yield* resume("approve", first);
      expect(second).toMatchObject({ approved: 1, path: "users.userSheetNames", repair: false });
      expect(yield* resume("approve", second)).toMatchObject({ approved: 2, total: 2, path: "" });
      expect(
        yield* sql`SELECT active_revision_id,draft->>'spreadsheetId' AS pending FROM sheet_db_config_workspace_sheet`,
      ).toEqual([{ active_revision_id: "r1", pending: "sheet-a" }]);
    }),
  ).pipe(Effect.provide(routeLayers)),
);

it.effect(
  "binds a Discord replacement to fresh Google consent and advances just one of two same-title mappings",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, ticket, principal, submit, send } = yield* replacementFixture("active");
        const store = yield* consentStore;
        const turn = (action: string, version: number, nonce?: string) =>
          store.prepare(
            Schema.decodeUnknownSync(SheetsVerifyMetadataInput)({
              workspaceId: "workspace",
              spreadsheetId: "sheet-a",
              version,
              continuation: { ticket, action, ...(nonce ? { nonce } : {}) },
            }),
            principal,
            crypto.randomUUID(),
            () => Effect.die("Only Google callbacks may issue a runner probe"),
          );
        yield* expectConsentDenied(turn("resume", 3));
        expect((yield* submit("preview")).status).toBe(200);
        const next = Effect.fnUntraced(function* (version: number) {
          const result = yield* turn("resume", version);
          if (!("preview" in result) || !result.preview?.review)
            return yield* Effect.die("missing chat preview");
          expect(result.preview.title).toBe(privateInfo.title);
          return { nonce: result.preview.nonce, review: result.preview.review };
        });
        const initial = yield* next(3);
        expect(initial.review).toMatchObject({
          liveId: "original",
          approved: 0,
          total: 2,
          staged: false,
        });
        yield* expectConsentDenied(turn("approve", 3, initial.nonce));
        yield* turn("replace", 3, initial.nonce);
        expect(
          (yield* sql`SELECT count(*) AS count FROM sheet_replacement_review`)[0],
        ).toMatchObject({ count: 0 });
        expect((yield* send("begin")).status).toBe(200);
        expect((yield* submit("replace", initial.review)).status).toBe(200);
        const staged = yield* next(4);
        expect(staged.review).toMatchObject({ staged: true, approved: 0, path: "users.userIds" });
        yield* expectConsentDenied(turn("approve", 4, initial.nonce));
        yield* turn("approve", 4, staged.nonce);
        yield* expectConsentDenied(turn("approve", 4, staged.nonce));
        const begin = yield* send("begin");
        const { chat } = yield* Effect.tryPromise(() => begin.json()).pipe(
          Effect.flatMap(
            Schema.decodeUnknownEffect(
              Schema.Struct({ chat: Schema.Struct({ action: Schema.String }) }),
            ),
          ),
        );
        expect(chat.action).toBe("approve");
        expect((yield* submit("approve", staged.review)).status).toBe(200);
        const first = yield* next(5);
        expect(first.review).toMatchObject({ approved: 1, total: 2, path: "users.userSheetNames" });
        expect(yield* sql`SELECT approved,total FROM sheet_replacement_review`).toEqual([
          { approved: 1, total: 2 },
        ]);
        expect(
          yield* sql`SELECT active_revision_id,diagnostics->0->>'message' AS blocker FROM sheet_db_config_workspace_sheet`,
        ).toEqual([
          {
            active_revision_id: "r1",
            blocker: "Replacement review: 1 of 2 approved. Resume with /sheet connect.",
          },
        ]);
        yield* expectConsentDenied(turn("approve", 5, staged.nonce));
      }),
    ).pipe(Effect.provide(routeLayers)),
);

for (const revoked of [false, true])
  it.effect(
    "requires fresh Google consent for Discord staging with access " +
      (revoked ? "revoked" : "retained"),
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sql, ticket, principal, submit, deny } = yield* routeFixture;
          const store = yield* consentStore;
          const stage = (nonce: string) =>
            store.prepare(
              Schema.decodeUnknownSync(SheetsVerifyMetadataInput)({
                workspaceId: "workspace",
                spreadsheetId: "sheet-a",
                version: 0,
                continuation: { ticket, action: "stage", nonce },
              }),
              principal,
              crypto.randomUUID(),
              () => Effect.die("Unexpected read"),
            );
          yield* expectConsentDenied(stage(crypto.randomUUID()));
          expect((yield* submit("preview")).status).toBe(200);
          const result = yield* store.prepare(
            Schema.decodeUnknownSync(SheetsVerifyMetadataInput)({
              workspaceId: "workspace",
              spreadsheetId: "sheet-a",
              version: 0,
              continuation: { ticket, action: "resume" },
            }),
            principal,
            crypto.randomUUID(),
            () => Effect.die("Unexpected read"),
          );
          if (!("preview" in result) || !result.preview)
            return yield* Effect.die("missing setup preview");
          yield* stage(result.preview.nonce);
          expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual([]);
          if (!revoked) {
            expect((yield* submit("stage")).status).toBe(200);
            const rows = yield* sql<{
              draft: string;
            }>`SELECT draft FROM sheet_db_config_workspace_sheet`;
            expect(rows).toHaveLength(1);
            expect(
              Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown))(rows[0]!.draft),
            ).toMatchObject({ spreadsheetId: "sheet-a", schedules: [], runners: [], teams: [] });
            expect(yield* sql`SELECT operation FROM sheet_db_audit_sheet_configuration`).toEqual([
              { operation: "connect" },
            ]);
            yield* expectConsentDenied(stage(result.preview.nonce));
            return;
          }
          deny("revoked");
          expect((yield* submit("stage")).status).toBe(403);
          expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual([]);
          expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
        }),
      ).pipe(Effect.provide(routeLayers)),
  );

const cancelFromChat = (
  ticket: string,
  principal: typeof EffectivePrincipal.Type,
  workspaceId = "workspace",
  spreadsheetId = "sheet-a",
) =>
  Effect.gen(function* () {
    const store = yield* consentStore;
    const result = yield* store.prepare(
      Schema.decodeUnknownSync(SheetsVerifyMetadataInput)({
        workspaceId,
        spreadsheetId,
        continuation: { action: "cancel", ticket },
      }),
      principal,
      crypto.randomUUID(),
      () => Effect.die("Cancellation must not probe Google"),
    );
    return Schema.decodeUnknownSync(SheetsVerifyMetadata.success)(result).cancellation;
  });

it.effect("rejects cancellation outside the ticket scope and stops a claimed callback", () =>
  Effect.gen(function* () {
    const { sql, stage } = yield* stagingFixture(false);
    const ticket = crypto.randomUUID();
    yield* sql`UPDATE sheet_connect_consent SET ticket=${ticket}`;
    const other = Schema.decodeUnknownSync(EffectivePrincipal)({
      kind: "user",
      userId: "other",
      discordAccount: { accountId: "other" },
    });
    expect(yield* cancelFromChat(ticket, other)).toBe("unknown");
    expect(yield* cancelFromChat(ticket, stage.principal, "other")).toBe("unknown");
    expect(yield* cancelFromChat(ticket, stage.principal, "workspace", "another-file")).toBe(
      "unknown",
    );
    expect(yield* cancelFromChat(ticket, stage.principal)).toBe("cancelled");
    yield* expectConsentDenied(stageSheetConsent(sql, { ...stage, ticket }));
    expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toEqual([]);
    expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "cancelling an outstanding replacement callback stops the write and every later use of its link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { sql, ticket, principal, submit, send, onProbe } =
          yield* replacementFixture("active");
        const review = readReview(yield* submit("preview"));
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        onProbe(Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))));
        const callback = yield* submit("replace", review).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        expect(yield* cancelFromChat(ticket, principal)).toBe("cancelled");
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(callback)).toEqual({ status: 403, body: "" });
        expect((yield* send("begin")).status).toBe(403);
        expect(
          yield* sql`SELECT draft_version,active_revision_id FROM sheet_db_config_workspace_sheet`,
        ).toEqual([{ draft_version: 3, active_revision_id: "r1" }]);
        expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toEqual([]);
      }),
    ).pipe(Effect.provide(routeLayers)),
);

it.effect("reports an already committed stage and keeps the original receipt", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, ticket, principal, submit } = yield* routeFixture;
      expect((yield* submit("preview")).status).toBe(200);
      expect((yield* submit("stage")).status).toBe(200);
      expect(yield* cancelFromChat(ticket, principal)).toBe("committed");
      expect(yield* sql`SELECT draft_version FROM sheet_db_config_workspace_sheet`).toEqual([
        { draft_version: 1 },
      ]);
      expect(yield* sql`SELECT operation FROM sheet_db_audit_sheet_configuration`).toEqual([
        { operation: "connect" },
      ]);
    }),
  ).pipe(Effect.provide(routeLayers)),
);

it.effect("allows exactly one winner when stage and Discord cancellation race", () =>
  Effect.gen(function* () {
    const { sql, stage } = yield* stagingFixture(false);
    const ticket = crypto.randomUUID();
    yield* sql`UPDATE sheet_connect_consent SET ticket=${ticket}`;
    const [committed, outcome] = yield* Effect.all(
      [
        Effect.isSuccess(stageSheetConsent(sql, { ...stage, ticket })),
        cancelFromChat(ticket, stage.principal),
      ],
      { concurrency: 2 },
    );
    expect(outcome).toBe(committed ? "committed" : "cancelled");
    expect(yield* sql`SELECT * FROM sheet_db_config_workspace_sheet`).toHaveLength(
      committed ? 1 : 0,
    );
    expect(yield* sql`SELECT * FROM sheet_db_audit_sheet_configuration`).toHaveLength(
      committed ? 1 : 0,
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("distinguishes expired, foreign and partially staged consent without undoing edits", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, ticket, principal, submit, send } = yield* replacementFixture("active");
      const preview = readReview(yield* submit("preview"));
      const foreign = Schema.decodeUnknownSync(EffectivePrincipal)({
        ...principal,
        userId: "other",
      });
      expect(yield* cancelFromChat(ticket, foreign)).toBe("unknown");
      const staged = readReview(yield* submit("replace", preview));
      expect(readReview(yield* submit("approve", staged)).approved).toBe(1);
      expect(yield* cancelFromChat(ticket, principal)).toBe("stopped");
      expect((yield* send("begin")).status).toBe(403);
      expect(yield* sql`SELECT approved,total FROM sheet_replacement_review`).toEqual([
        { approved: 1, total: 2 },
      ]);
      const expired = crypto.randomUUID();
      yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,expires_at) VALUES (${expired},'123456789012345678','workspace','sheet-a',datetime('now','-1 minute'))`;
      expect(yield* cancelFromChat(expired, principal)).toBe("expired");
      expect(yield* cancelFromChat(expired, principal, "other")).toBe("unknown");
    }),
  ).pipe(Effect.provide(routeLayers)),
);
