import { createHash } from "node:crypto";
import { Config, Effect, Option, Redacted, Schedule, Schema, Stream } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { OAuth2Client } from "google-auth-library";
import { sheets } from "@googleapis/sheets";
import {
  InvocationId,
  type AnyWorkflowContract,
  type WorkflowContractInput,
} from "effect-zero-workflow/contract";
import type { WorkflowHttpServerExecutor } from "effect-zero-workflow/contract/http/server";
import {
  SheetConfigurationSaveDraft,
  SheetsVerifyMetadata,
  SheetsVerifyMetadataInput,
} from "sheet-workflow-contracts";
import type { SheetWorkflowZeroContext } from "sheet-zero-server";
import { config } from "@/config";
import { discordOwner, consentDenied, type ConsentRow } from "@/services/sheetConsent";
import { ReadOnlyWorkflowAuthorization } from "@/workflows/readOnly/authorization";

const uuid = Schema.String.check(Schema.isUUID());
const body = Schema.Struct({
  ticket: uuid,
  action: Schema.Literals(["begin", "preview", "stage", "cancel"]),
  state: Schema.optional(uuid),
  code: Schema.optional(Schema.NonEmptyString),
});
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const metadata = Schema.Struct({
  spreadsheetId: Schema.String,
  properties: Schema.Struct({ title: Schema.NonEmptyString }),
  sheets: Schema.NonEmptyArray(
    Schema.Struct({ properties: Schema.Struct({ title: Schema.NonEmptyString }) }),
  ),
});
export const verifyGoogleFile = (id: string, read: () => Promise<unknown>) =>
  Effect.tryPromise(read).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(metadata)),
    Effect.filterOrFail(
      (data) => data.spreadsheetId === id,
      () => new Error("File mismatch"),
    ),
    Effect.map((data) => ({
      title: data.properties.title,
      tabNames: data.sheets.map((tab) => tab.properties.title),
    })),
  );
const readGoogle = (
  id: string,
  clientId: string,
  secret: Redacted.Redacted<string>,
  origin: string,
  code: string,
) =>
  verifyGoogleFile(id, async () => {
    const auth = new OAuth2Client(clientId, Redacted.value(secret), origin);
    const { tokens } = await auth.getToken(code);
    if (!tokens.access_token) throw new Error("No access");
    auth.setCredentials({ access_token: tokens.access_token });
    return (
      await sheets({ version: "v4", auth }).spreadsheets.get(
        {
          spreadsheetId: id,
          includeGridData: false,
          fields: "spreadsheetId,properties(title),sheets(properties(title))",
        },
        { timeout: 10000 },
      )
    ).data;
  }).pipe(Effect.timeout("20 seconds"));

const run = <R, C extends AnyWorkflowContract>(
  executor: WorkflowHttpServerExecutor<SheetWorkflowZeroContext, R>,
  context: SheetWorkflowZeroContext,
  contract: C,
  input: WorkflowContractInput<C>,
  invocationId: typeof InvocationId.Type,
) =>
  Effect.gen(function* () {
    yield* executor.enqueue(contract, context, { input, invocationId });
    const result = yield* Stream.suspend(() => executor.get(contract, context, invocationId)).pipe(
      Stream.repeat(Schedule.spaced("500 millis")),
      Stream.filter(Option.isSome),
      Stream.map((x) => x.value),
      Stream.filter((x) => x.result._tag !== "Pending"),
      Stream.runHead,
      Effect.timeout("45 seconds"),
    );
    if (Option.isNone(result) || result.value.result._tag !== "Success")
      return yield* consentDenied();
  });
export const consentCandidate = (sql: SqlClient.SqlClient, ticket: string, owner: string) =>
  Effect.gen(function* () {
    const rows =
      yield* sql<ConsentRow>`SELECT c.workspace_id AS "workspaceId", c.spreadsheet_id AS "spreadsheetId", c.draft_version AS version
 FROM sheet_connect_consent c LEFT JOIN sheet_db_config_workspace_sheet s ON s.workspace_id=c.workspace_id AND s.deleted_at IS NULL
 LEFT JOIN sheet_db_config_workspace w ON w.workspace_id=c.workspace_id AND w.deleted_at IS NULL
 WHERE c.ticket=${ticket} AND c.discord_id=${owner} AND c.expires_at>CURRENT_TIMESTAMP AND c.stage_id IS NULL
 AND coalesce(s.draft_version,0)=c.draft_version AND s.active_revision_id IS NULL
 AND ((s.workspace_id IS NULL AND coalesce(w.sheet_id,'')='') OR (s.source->>'kind'='owned' AND s.source->>'revisionId' IS NULL))
 AND (s.draft IS NULL OR s.draft->>'spreadsheetId'=c.spreadsheet_id)`;
    if (!rows[0]) return yield* consentDenied();
    return yield* Schema.decodeUnknownEffect(SheetsVerifyMetadataInput)(rows[0]);
  });
const newId = () => Schema.decodeUnknownSync(InvocationId)(crypto.randomUUID());
export const claimConsent = (
  sql: SqlClient.SqlClient,
  ticket: string,
  owner: string,
  state: string,
  action: "stage" | "preview",
) =>
  Effect.gen(function* () {
    const probe = newId();
    const claimed =
      yield* sql`UPDATE sheet_connect_consent SET state_hash=NULL,probe_id=${probe} WHERE ticket=${ticket} AND discord_id=${owner} AND state_hash=${hash(state)} AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL AND (verified OR ${action} = 'preview') RETURNING ticket`;
    if (!claimed.length) return yield* consentDenied();
    return probe;
  });
const noStore = { headers: { "cache-control": "no-store" } };
const json = (value: unknown) => HttpServerResponse.json(value, noStore);
const starterRange = {
  sheetId: 0,
  startRow: 7,
  endRow: "sheet-end",
  startColumn: 0,
  endColumn: 0,
} as const;

const credentials = Effect.gen(function* () {
  const clientId = yield* Config.nonEmptyString("SHEET_CONNECT_GOOGLE_CLIENT_ID");
  const secret = yield* Config.redacted("SHEET_CONNECT_GOOGLE_CLIENT_SECRET");
  if (!Redacted.value(secret)) return yield* consentDenied();
  return { clientId, secret };
});
export const completeConsent = (
  sql: SqlClient.SqlClient,
  ticket: string,
  owner: string,
  probe: string,
  action: "stage" | "preview",
) =>
  Effect.gen(function* () {
    const stage = action === "stage" ? newId() : null;
    const updated =
      yield* sql`UPDATE sheet_connect_consent SET verified=true,probe_id=NULL,stage_id=${stage} WHERE ticket=${ticket} AND discord_id=${owner} AND probe_id=${probe} AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL RETURNING ticket`;
    if (!updated.length) return yield* consentDenied();
    return stage;
  });
const stageDraft = <R>(
  sql: SqlClient.SqlClient,
  executor: WorkflowHttpServerExecutor<SheetWorkflowZeroContext, R>,
  context: SheetWorkflowZeroContext,
  input: SheetsVerifyMetadataInput,
  stage: typeof InvocationId.Type,
) =>
  Effect.gen(function* () {
    // Reauthorizing an old pending draft must never reset its ranges.
    const resumed = yield* sql`INSERT INTO sheet_verified_binding(workspace_id,spreadsheet_id)
 SELECT workspace_id,draft->>'spreadsheetId' FROM sheet_db_config_workspace_sheet
 WHERE workspace_id=${input.workspaceId} AND draft_version=${input.version ?? 0} AND deleted_at IS NULL AND active_revision_id IS NULL AND draft->>'spreadsheetId'=${input.spreadsheetId}
 ON CONFLICT(workspace_id,spreadsheet_id) DO UPDATE SET spreadsheet_id=excluded.spreadsheet_id RETURNING workspace_id`;
    if (resumed.length) return yield* json({ staged: true });
    yield* run(
      executor,
      context,
      SheetConfigurationSaveDraft,
      {
        workspaceId: input.workspaceId,
        expectedDraftVersion: input.version ?? 0,
        source: { kind: "owned", revisionId: null },
        legacyBinding: null,
        baseRevisionId: null,
        baselineDigest: null,
        configuration: {
          schemaVersion: 1,
          spreadsheetId: input.spreadsheetId,
          users: { userIds: starterRange, userSheetNames: starterRange },
          teams: [],
          schedules: [],
          runners: [],
          event: { startTimeEpochMs: 0 },
        },
        diagnostics: [],
      },
      stage,
    );
    return yield* json({ staged: true });
  });
export const consentRoute = <R>(
  authenticate: (
    req: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<SheetWorkflowZeroContext, unknown>,
  executor: WorkflowHttpServerExecutor<SheetWorkflowZeroContext, R>,
) =>
  HttpRouter.add(
    "POST",
    "/sheet-connect",
    Effect.gen(function* () {
      const req = yield* HttpServerRequest.HttpServerRequest;
      const origin = (yield* config.sheetWebBaseUrl).origin;
      if (req.headers.origin !== origin) return yield* consentDenied();
      const context = yield* authenticate(req);
      const owner = discordOwner(context.principal);
      if (!owner) return yield* consentDenied();
      const { action, ticket, state, code } = yield* HttpServerRequest.schemaBodyJson(body);
      const sql = yield* SqlClient.SqlClient;
      if (action === "cancel") {
        yield* sql`DELETE FROM sheet_connect_consent WHERE ticket=${ticket} AND discord_id=${owner} AND stage_id IS NULL`;
        return yield* json({ cancelled: true });
      }
      const { clientId, secret } = yield* credentials;
      const input = yield* consentCandidate(sql, ticket, owner);
      const auth = yield* ReadOnlyWorkflowAuthorization;
      const authorize = auth.authorize(SheetsVerifyMetadata, context.principal, input);
      yield* authorize;
      if (action === "begin") {
        const nonce = crypto.randomUUID();
        const rows =
          yield* sql`UPDATE sheet_connect_consent SET state_hash=${hash(nonce)} WHERE ticket=${ticket} AND discord_id=${owner} AND stage_id IS NULL RETURNING ticket`;
        if (!rows.length) return yield* consentDenied();
        return yield* json({ state: nonce, clientId });
      }
      if (!state || !code) return yield* consentDenied();
      const probe = yield* claimConsent(sql, ticket, owner, state, action);
      const info = yield* readGoogle(input.spreadsheetId, clientId, secret, origin, code);
      yield* run(executor, context, SheetsVerifyMetadata, { ...input, probe: true }, probe);
      yield* consentCandidate(sql, ticket, owner);
      yield* authorize;
      const stage = yield* completeConsent(sql, ticket, owner, probe, action);
      if (stage === null)
        return yield* json({
          ...info,
          spreadsheetId: input.spreadsheetId,
          verifiedAt: new Date().toISOString(),
        });
      return yield* stageDraft(sql, executor, context, input, stage);
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed(HttpServerResponse.empty({ ...noStore, status: 403 })),
      ),
    ),
  );
