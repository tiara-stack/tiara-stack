import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql";
import type { EffectivePrincipal } from "sheet-auth/identity";
import type { SheetsVerifyMetadataInput } from "sheet-workflow-contracts";

export const consentDenied = () =>
  Effect.fail({ _tag: "AuthorizationRevoked" as const, policy: "sheet.connect" });
export const discordOwner = (principal: EffectivePrincipal) =>
  principal.kind === "user" ? principal.discordAccount?.accountId : undefined;
type Candidate = { readonly workspaceId: string; readonly spreadsheetId: string };
export type ConsentRow = Candidate & { readonly version: number };
export const verifiedDraftVersion = (
  sql: SqlClient.SqlClient,
  { workspaceId, spreadsheetId }: Candidate,
) =>
  Effect.gen(function* () {
    const rows = yield* sql<{
      draft_version: number;
    }>`SELECT s.draft_version FROM sheet_verified_binding b JOIN sheet_db_config_workspace_sheet s ON b.workspace_id=s.workspace_id
 WHERE b.workspace_id=${workspaceId} AND b.spreadsheet_id=${spreadsheetId} AND s.deleted_at IS NULL
 AND s.draft->>'spreadsheetId'=b.spreadsheet_id`;
    return rows[0]?.draft_version;
  });
export const consentStore = Effect.gen(function* () {
  const maybe = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sql = Option.getOrUndefined(maybe);
  const trusted = (candidate: Candidate) =>
    sql
      ? verifiedDraftVersion(sql, candidate).pipe(
          Effect.map((version) => version !== undefined),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);
  const prepare = (
    input: SheetsVerifyMetadataInput,
    principal: EffectivePrincipal,
    invocation: string,
    probe: () => Effect.Effect<unknown, unknown>,
  ) =>
    Effect.gen(function* () {
      const owner = discordOwner(principal);
      if (!sql || !owner) return yield* consentDenied();
      const { workspaceId, spreadsheetId } = input;
      if (input.probe) {
        const rows =
          yield* sql`SELECT 1 FROM sheet_connect_consent WHERE probe_id=${invocation} AND discord_id=${owner} AND workspace_id=${workspaceId} AND spreadsheet_id=${spreadsheetId} AND expires_at>CURRENT_TIMESTAMP`;
        if (!rows.length) return yield* consentDenied();
        yield* probe();
        return { workspaceId, spreadsheetId, ticket: null };
      }
      // No new consent, draft revision or audit for an already verified pending file.
      if ((yield* verifiedDraftVersion(sql, input)) !== undefined)
        return { workspaceId, spreadsheetId, ticket: null };
      const ticket = crypto.randomUUID();
      yield* sql`DELETE FROM sheet_connect_consent WHERE expires_at<=CURRENT_TIMESTAMP`;
      yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,draft_version,active_revision_id)
 VALUES(${ticket},${owner},${workspaceId},${spreadsheetId},${input.version ?? 0},(SELECT active_revision_id FROM sheet_db_config_workspace_sheet WHERE workspace_id=${workspaceId} AND deleted_at IS NULL))`;
      return { workspaceId, spreadsheetId, ticket };
    }).pipe(Effect.catch(consentDenied));
  const needsReview = ({ workspaceId, spreadsheetId }: Candidate) =>
    Effect.gen(function* () {
      if (!sql) return false;
      const rows =
        yield* sql`SELECT 1 FROM sheet_verified_binding WHERE workspace_id=${workspaceId} AND spreadsheet_id=${spreadsheetId} AND review_required`;
      return rows.length > 0;
    }).pipe(Effect.orElseSucceed(() => true));
  return { trusted, prepare, needsReview };
});
