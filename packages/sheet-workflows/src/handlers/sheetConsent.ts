import { recoverDraftPreview } from "../services/draftPreview";
import { connectFields, connectMetadata } from "../workflows/shared/connectMetadata";
import { stageSheetConsent } from "../services/stageSheetConsent";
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
import { SheetsVerifyMetadata, SheetsVerifyMetadataInput } from "sheet-workflow-contracts";
import type { SheetWorkflowZeroContext } from "sheet-zero-server";
import { config } from "@/config";
import { discordOwner, consentDenied, type ConsentRow } from "@/services/sheetConsent";
import { ReadOnlyWorkflowAuthorization } from "@/workflows/readOnly/authorization";

const uuid = Schema.String.check(Schema.isUUID());
const body = Schema.Struct({
  ticket: uuid,
  action: Schema.Literals(["begin", "preview", "recover", "stage", "cancel"]),
  state: Schema.optional(uuid),
  code: Schema.optional(Schema.NonEmptyString),
});
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export const verifyGoogleFile = (id: string, read: () => Promise<unknown>) =>
  Effect.tryPromise(read).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(connectMetadata)),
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
          fields: connectFields,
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
    const rows = yield* sql<
      ConsentRow & { live: string | null; pending: string | null }
    >`SELECT c.workspace_id AS "workspaceId", c.spreadsheet_id AS "spreadsheetId", c.draft_version AS version,
 r.spreadsheet_id AS live,s.draft->>'spreadsheetId' AS pending
 FROM sheet_connect_consent c
 LEFT JOIN sheet_db_config_workspace_sheet s ON s.workspace_id=c.workspace_id AND s.deleted_at IS NULL
 LEFT JOIN sheet_db_config_workspace w ON w.workspace_id=c.workspace_id AND w.deleted_at IS NULL
 LEFT JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id AND r.revision_id=s.active_revision_id AND r.deleted_at IS NULL
 WHERE c.ticket=${ticket} AND c.discord_id=${owner} AND c.expires_at>CURRENT_TIMESTAMP AND c.preview_id IS NULL AND c.stage_id IS NULL AND coalesce(s.draft_version,0)=c.draft_version
 AND coalesce(s.active_revision_id,'')=coalesce(c.active_revision_id,'')
 AND ((s.workspace_id IS NULL AND coalesce(w.sheet_id,'')='') OR
 (s.source->>'kind'='owned' AND coalesce(s.source->>'revisionId','')=coalesce(s.active_revision_id,'')))
 AND (s.active_revision_id IS NULL OR (r.spreadsheet_id=r.configuration->>'spreadsheetId' AND r.spreadsheet_id<>c.spreadsheet_id))`;
    if (!rows[0]) return yield* consentDenied();
    const { live, pending, ...values } = rows[0];
    const input = yield* Schema.decodeUnknownEffect(SheetsVerifyMetadataInput)(values);
    return {
      ...input,
      recoverable: live !== null && pending === input.spreadsheetId,
      previewOnly: live !== null || (pending !== null && pending !== input.spreadsheetId),
    };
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
      yield* sql`UPDATE sheet_connect_consent SET state_hash=NULL,probe_id=${probe} WHERE ticket=${ticket} AND discord_id=${owner} AND state_hash=${hash(state)} AND expires_at>CURRENT_TIMESTAMP AND preview_id IS NULL AND stage_id IS NULL AND (verified OR ${action} = 'preview') RETURNING ticket`;
    if (!claimed.length) return yield* consentDenied();
    return probe;
  });
const noStore = { headers: { "cache-control": "no-store" } };
const json = (value: unknown) => HttpServerResponse.json(value, noStore);
const credentials = Effect.gen(function* () {
  const clientId = yield* Config.nonEmptyString("SHEET_CONNECT_GOOGLE_CLIENT_ID");
  const secret = yield* Config.redacted("SHEET_CONNECT_GOOGLE_CLIENT_SECRET");
  if (!Redacted.value(secret)) return yield* consentDenied();
  return { clientId, secret };
});
export const completePreview = (
  sql: SqlClient.SqlClient,
  ticket: string,
  owner: string,
  probe: string,
  previewOnly = false,
) =>
  Effect.gen(function* () {
    const updated =
      yield* sql`UPDATE sheet_connect_consent SET verified=(${previewOnly ? 1 : 0}=0),probe_id=NULL WHERE ticket=${ticket} AND discord_id=${owner} AND probe_id=${probe} AND expires_at>CURRENT_TIMESTAMP AND preview_id IS NULL AND stage_id IS NULL RETURNING ticket`;
    if (!updated.length) return yield* consentDenied();
  });
const beginConsent = (
  sql: SqlClient.SqlClient,
  ticket: string,
  owner: string,
  clientId: string,
  previewOnly: boolean,
  recoverable: boolean,
) =>
  Effect.gen(function* () {
    const nonce = crypto.randomUUID();
    const rows =
      yield* sql`UPDATE sheet_connect_consent SET state_hash=${hash(nonce)} WHERE ticket=${ticket} AND discord_id=${owner} AND preview_id IS NULL AND stage_id IS NULL RETURNING ticket`;
    if (!rows.length) return yield* consentDenied();
    return yield* json({ state: nonce, clientId, previewOnly, recoverable });
  });
export const cancelConsent = (sql: SqlClient.SqlClient, ticket: string, owner: string) =>
  Effect.gen(function* () {
    const removed =
      yield* sql`DELETE FROM sheet_connect_consent WHERE ticket=${ticket} AND discord_id=${owner} AND preview_id IS NULL AND stage_id IS NULL RETURNING ticket`;
    if (removed.length) return { cancelled: true };
    const completed =
      yield* sql`SELECT 1 FROM sheet_connect_consent WHERE ticket=${ticket} AND discord_id=${owner} AND stage_id IS NOT NULL`;
    if (completed.length) return { cancelled: false };
    return yield* consentDenied();
  });
const claimAction = (
  sql: SqlClient.SqlClient,
  owner: string,
  request: typeof body.Type,
  previewOnly: boolean,
  recoverable: boolean,
) =>
  Effect.gen(function* () {
    const { ticket, action, state, code } = request;
    if (!state || !code) return yield* consentDenied();
    if (action === "recover" && recoverable)
      return { probe: yield* claimConsent(sql, ticket, owner, state, "preview"), code };
    if (action !== "preview" && (action !== "stage" || previewOnly)) return yield* consentDenied();
    const probe = yield* claimConsent(sql, ticket, owner, state, action);
    return { probe, code };
  });
type Authenticate = (
  req: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<SheetWorkflowZeroContext, unknown>;
export const consentRoute = <R>(
  authenticate: Authenticate,
  executor: WorkflowHttpServerExecutor<SheetWorkflowZeroContext, R>,
) =>
  makeConsentRoute(authenticate, readGoogle, (context, input, probe) =>
    run(executor, context, SheetsVerifyMetadata, { ...input, probe: true }, probe),
  );

export const makeConsentRoute = <R>(
  authenticate: Authenticate,
  personal: typeof readGoogle,
  runner: (
    context: SheetWorkflowZeroContext,
    input: SheetsVerifyMetadataInput,
    probe: typeof InvocationId.Type,
  ) => Effect.Effect<void, unknown, R>,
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
      if (action === "cancel") return yield* json(yield* cancelConsent(sql, ticket, owner));
      const { clientId, secret } = yield* credentials;
      const { previewOnly, recoverable, ...input } = yield* consentCandidate(sql, ticket, owner);
      const auth = yield* ReadOnlyWorkflowAuthorization;
      const authorize = auth.authorize(SheetsVerifyMetadata, context.principal, input);
      yield* authorize;
      if (action === "begin")
        return yield* beginConsent(sql, ticket, owner, clientId, previewOnly, recoverable);
      const proof = yield* claimAction(
        sql,
        owner,
        { ticket, state, code, action },
        previewOnly,
        recoverable,
      );
      const probe = proof.probe;
      const info = yield* personal(input.spreadsheetId, clientId, secret, origin, proof.code);
      yield* runner(context, input, probe);
      yield* consentCandidate(sql, ticket, owner);
      yield* authorize;
      if (action !== "stage") {
        if (action === "recover") yield* recoverDraftPreview(sql, context.principal, ticket, probe);
        else yield* completePreview(sql, ticket, owner, probe, previewOnly);
        return yield* json({
          ...info,
          previewOnly,
          spreadsheetId: input.spreadsheetId,
          verifiedAt: new Date().toISOString(),
        });
      }
      yield* stageSheetConsent(sql, {
        ticket,
        probe,
        principal: context.principal,
        workspaceId: input.workspaceId,
        spreadsheetId: input.spreadsheetId,
        version: input.version ?? 0,
      });
      return yield* json({ staged: true });
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed(HttpServerResponse.empty({ ...noStore, status: 403 })),
      ),
    ),
  );
