import { rememberChatPreview, pendingChatAction } from "../services/chatConsent";
import { reviewReplacement } from "../services/sheetReplacement";
import { recoverDraftPreview } from "../services/draftPreview";
import { connectFields, connectMetadata } from "../workflows/shared/connectMetadata";
import { stageSheetConsent } from "../services/stageSheetConsent";
import { createHash } from "node:crypto";
import { Config, Effect, Equal, Match, Option, Redacted, Schedule, Schema, Stream } from "effect";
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
  action: Schema.Literals(["begin", "preview", "recover", "stage", "cancel", "replace", "approve"]),
  state: Schema.optional(uuid),
  fingerprint: Schema.optional(Schema.String),
  approved: Schema.optional(Schema.Int),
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
      tabs: data.sheets.flatMap(({ properties: p }) =>
        p.sheetId === undefined || !p.gridProperties
          ? []
          : [{ sheetId: p.sheetId, title: p.title, ...p.gridProperties }],
      ),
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
    const reviewing =
      live === null &&
      pending === input.spreadsheetId &&
      (yield* sql`SELECT 1 FROM sheet_replacement_review WHERE workspace_id=${input.workspaceId} AND spreadsheet_id=${pending} AND active_revision_id IS NULL`)
        .length > 0;
    return {
      ...input,
      recoverable: live !== null && pending === input.spreadsheetId,
      previewOnly:
        reviewing || live !== null || (pending !== null && pending !== input.spreadsheetId),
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
  userId: string,
) =>
  Effect.gen(function* () {
    const nonce = crypto.randomUUID();
    const rows =
      yield* sql`UPDATE sheet_connect_consent SET state_hash=${hash(nonce)} WHERE ticket=${ticket} AND discord_id=${owner} AND preview_id IS NULL AND stage_id IS NULL RETURNING ticket`;
    if (!rows.length) return yield* consentDenied();
    const chat = yield* pendingChatAction(sql, ticket, userId);
    return yield* json({ state: nonce, clientId, previewOnly, recoverable, chat });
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
const reviewAction = Schema.is(Schema.Literals(["preview", "replace", "approve"]));
const reviewWrite = Schema.is(
  Schema.Struct({
    action: Schema.Literals(["replace", "approve"]),
    fingerprint: Schema.NonEmptyString,
    approved: Schema.Int,
  }),
);
const claimMode = (request: typeof body.Type, previewOnly: boolean, recoverable: boolean) => {
  return Match.value({
    action: request.action,
    previewOnly,
    recoverable,
    review: reviewWrite(request),
  }).pipe(
    Match.when({ action: "preview" }, () => "preview" as const),
    Match.when({ action: "stage", previewOnly: false }, () => "stage" as const),
    Match.when({ action: "recover", recoverable: true }, () => "preview" as const),
    Match.when({ previewOnly: true, review: true }, () => "preview" as const),
    Match.orElse(() => undefined),
  );
};
const claimAction = (
  sql: SqlClient.SqlClient,
  owner: string,
  request: typeof body.Type,
  previewOnly: boolean,
  recoverable: boolean,
) =>
  Effect.gen(function* () {
    const { ticket, state, code } = request;
    const mode = claimMode(request, previewOnly, recoverable);
    if (!state || !code || !mode) return yield* consentDenied();
    const probe = yield* claimConsent(sql, ticket, owner, state, mode);
    return { probe, code };
  });
type Authenticate = (
  req: HttpServerRequest.HttpServerRequest,
) => Effect.Effect<SheetWorkflowZeroContext, unknown>;
const authenticateConsent = Effect.fn("sheetConsent.authenticate")(function* (
  authenticate: Authenticate,
) {
  const req = yield* HttpServerRequest.HttpServerRequest;
  const origin = (yield* config.sheetWebBaseUrl).origin;
  if (req.headers.origin !== origin) return yield* consentDenied();
  const context = yield* authenticate(req);
  const owner = discordOwner(context.principal);
  if (!owner) return yield* consentDenied();
  return { origin, context, owner };
});
export const consentRoute = <R>(
  authenticate: Authenticate,
  executor: WorkflowHttpServerExecutor<SheetWorkflowZeroContext, R>,
) =>
  makeConsentRoute(authenticate, readGoogle, (context, input, probe) =>
    run(executor, context, SheetsVerifyMetadata, { ...input, probe: true }, probe),
  );

type ChatAction = Effect.Success<ReturnType<typeof pendingChatAction>>;
const matchesChatAction = (chat: ChatAction, request: typeof body.Type) =>
  !chat ||
  (chat.action === request.action &&
    chat.review?.fingerprint === request.fingerprint &&
    chat.review?.approved === request.approved);
const matchesChatFile = (chat: ChatAction, info: { title: string; tabNames: readonly string[] }) =>
  !chat || (chat.title === info.title && Equal.equals(chat.tabNames, info.tabNames));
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
      const { origin, context, owner } = yield* authenticateConsent(authenticate);
      const request = yield* HttpServerRequest.schemaBodyJson(body);
      const { action, ticket, fingerprint, approved } = request;
      const sql = yield* SqlClient.SqlClient;
      if (action === "cancel") return yield* json(yield* cancelConsent(sql, ticket, owner));
      const { clientId, secret } = yield* credentials;
      const { previewOnly, recoverable, ...input } = yield* consentCandidate(sql, ticket, owner);
      const version = input.version ?? 0;
      const auth = yield* ReadOnlyWorkflowAuthorization;
      const authorize = auth.authorize(SheetsVerifyMetadata, context.principal, input);
      yield* authorize;
      if (context.principal.kind !== "user") return yield* consentDenied();
      const userId = context.principal.userId;
      if (action === "begin")
        return yield* beginConsent(sql, ticket, owner, clientId, previewOnly, recoverable, userId);
      const chat = yield* pendingChatAction(sql, ticket, userId);
      if (!matchesChatAction(chat, request)) return yield* consentDenied();
      const proof = yield* claimAction(sql, owner, request, previewOnly, recoverable);
      const probe = proof.probe;
      const { tabs, ...info } = yield* personal(
        input.spreadsheetId,
        clientId,
        secret,
        origin,
        proof.code,
      );
      if (!matchesChatFile(chat, info)) return yield* consentDenied();
      yield* runner(context, input, probe);
      yield* consentCandidate(sql, ticket, owner);
      yield* authorize;
      const verifiedAt = new Date().toISOString();
      if (action !== "stage")
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            if (previewOnly && reviewAction(action)) {
              const review = yield* reviewReplacement(sql, {
                ticket,
                probe,
                principal: context.principal,
                tabs,
                action,
                fingerprint,
                approved,
                workspaceId: input.workspaceId,
                spreadsheetId: input.spreadsheetId,
                version,
              });
              yield* rememberChatPreview(sql, ticket, userId, { ...info, verifiedAt, review });
              return yield* json({
                ...info,
                previewOnly,
                review,
                spreadsheetId: input.spreadsheetId,
                verifiedAt,
              });
            }
            if (action === "recover")
              yield* recoverDraftPreview(sql, context.principal, ticket, probe);
            else {
              yield* completePreview(sql, ticket, owner, probe, previewOnly);
              yield* rememberChatPreview(sql, ticket, userId, { ...info, verifiedAt });
            }
            return yield* json({
              ...info,
              previewOnly,
              spreadsheetId: input.spreadsheetId,
              verifiedAt,
            });
          }),
        );
      yield* stageSheetConsent(sql, {
        ticket,
        probe,
        principal: context.principal,
        workspaceId: input.workspaceId,
        spreadsheetId: input.spreadsheetId,
        version,
      });
      return yield* json({ staged: true });
    }).pipe(
      Effect.catchCause(() =>
        Effect.succeed(HttpServerResponse.empty({ ...noStore, status: 403 })),
      ),
    ),
  );
