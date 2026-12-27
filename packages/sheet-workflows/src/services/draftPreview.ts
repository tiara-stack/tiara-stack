import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import type { EffectivePrincipal } from "sheet-auth/identity";
import { consentDenied, discordOwner } from "./sheetConsent";

export const recoverDraftPreview = (
  sql: SqlClient.SqlClient,
  principal: EffectivePrincipal,
  ticket: string,
  probe: string,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const owner = discordOwner(principal);
      if (!owner || principal.kind !== "user") return yield* consentDenied();
      const [grant] = yield* sql<{
        workspace_id: string;
        draft_version: number;
      }>`UPDATE sheet_connect_consent SET preview_id=${probe},preview_user_id=${principal.userId},probe_id=NULL,state_hash=NULL,verified=false
 WHERE ticket=${ticket} AND discord_id=${owner} AND probe_id=${probe} AND preview_id IS NULL
 AND stage_id IS NULL AND expires_at>CURRENT_TIMESTAMP AND EXISTS (
 SELECT 1 FROM sheet_db_config_workspace_sheet s
 JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id AND r.revision_id=s.active_revision_id
 WHERE s.workspace_id=sheet_connect_consent.workspace_id AND s.deleted_at IS NULL AND s.source->>'kind'='owned'
 AND s.source->>'revisionId'=s.active_revision_id AND s.active_revision_id=sheet_connect_consent.active_revision_id
 AND s.draft_version=sheet_connect_consent.draft_version AND s.draft->>'spreadsheetId'=sheet_connect_consent.spreadsheet_id
 AND r.deleted_at IS NULL AND r.spreadsheet_id=r.configuration->>'spreadsheetId' AND r.spreadsheet_id<>sheet_connect_consent.spreadsheet_id)
 RETURNING workspace_id,draft_version`;
      if (!grant) return yield* consentDenied();
      const eventId = ["recoverDraftPreview", grant.workspace_id, probe]
        .map(encodeURIComponent)
        .join(":");
      const actor = JSON.stringify({ kind: "user", id: principal.userId });
      const metadata = JSON.stringify({ draftVersion: grant.draft_version });
      yield* sql`INSERT INTO sheet_db_audit_sheet_configuration(event_id,workspace_id,operation,outcome,invocation_id,effective_principal,metadata,created_at,updated_at)
 VALUES(${eventId},${grant.workspace_id},'recoverDraftPreview','succeeded',${probe},${actor},${metadata},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
    }),
  );
