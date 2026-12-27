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
export const consentStore = Effect.gen(function* () {
  const maybe = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sql = Option.getOrUndefined(maybe);
  const trusted = ({ workspaceId, spreadsheetId }: Candidate) =>
    Effect.gen(function* () {
      if (!sql) return false;
      const rows =
        yield* sql`SELECT 1 FROM sheet_verified_binding b JOIN sheet_db_config_workspace_sheet s ON b.workspace_id=s.workspace_id
        WHERE b.workspace_id=${workspaceId} AND b.spreadsheet_id=${spreadsheetId} AND s.deleted_at IS NULL
        AND s.draft->>'spreadsheetId'=b.spreadsheet_id`;
      return rows.length === 1;
    }).pipe(Effect.orElseSucceed(() => false));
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
      const ticket = crypto.randomUUID();
      yield* sql`DELETE FROM sheet_connect_consent WHERE expires_at<=CURRENT_TIMESTAMP`;
      yield* sql`INSERT INTO sheet_connect_consent(ticket,discord_id,workspace_id,spreadsheet_id,draft_version)
 VALUES(${ticket},${owner},${workspaceId},${spreadsheetId},${input.version ?? 0})`;
      return { workspaceId, spreadsheetId, ticket };
    }).pipe(Effect.catch(consentDenied));
  const stage = (
    candidate: Candidate,
    version: number,
    principal: EffectivePrincipal,
    invocation: string,
  ) =>
    Effect.gen(function* () {
      const owner = discordOwner(principal);
      if (!sql || !owner) return false;
      const rows =
        yield* sql`SELECT 1 FROM sheet_connect_consent WHERE stage_id=${invocation} AND verified AND discord_id=${owner}
 AND workspace_id=${candidate.workspaceId} AND spreadsheet_id=${candidate.spreadsheetId} AND draft_version=${version} AND expires_at>CURRENT_TIMESTAMP`;
      return rows.length === 1;
    }).pipe(Effect.orElseSucceed(() => false));
  const remember = ({ workspaceId, spreadsheetId }: Candidate) =>
    Effect.gen(function* () {
      if (!sql) return yield* consentDenied();
      yield* sql`INSERT INTO sheet_verified_binding(workspace_id,spreadsheet_id) VALUES(${workspaceId},${spreadsheetId}) ON CONFLICT DO NOTHING`;
    }).pipe(Effect.catch(consentDenied));
  return { trusted, prepare, stage, remember };
});
