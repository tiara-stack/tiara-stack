import { saveReplacement } from "./sheetReplacement";
import { Effect } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import { validateDecodedWebSheetConfiguration } from "sheet-domain";
import type { EffectivePrincipal } from "sheet-auth/identity";
import { verifiedDraftVersion, consentDenied, discordOwner, type ConsentRow } from "./sheetConsent";

type Stage = ConsentRow & {
  readonly replacement?: boolean;
  readonly ticket: string;
  readonly probe: string;
  readonly principal: EffectivePrincipal;
};

const savePending = Effect.fn("sheetConsent.savePending")(function* (
  sql: SqlClient.SqlClient,
  stage: Stage,
) {
  const { workspaceId, spreadsheetId, version } = stage;
  const range = {
    sheetId: 0,
    startRow: 7,
    endRow: "sheet-end",
    startColumn: 0,
    endColumn: 0,
  } as const;
  const starter = {
    schemaVersion: 1 as const,
    spreadsheetId,
    users: { userIds: range, userSheetNames: range },
    teams: [],
    schedules: [],
    runners: [],
    event: { startTimeEpochMs: 0 },
  };
  const draft = JSON.stringify(starter);
  const diagnostics = JSON.stringify(validateDecodedWebSheetConfiguration(starter));
  // CAS on the configuration row serializes independent tickets for the same setup.
  // A matching pending draft keeps its content and diagnostics.
  const updated = yield* sql`UPDATE sheet_db_config_workspace_sheet SET
 draft_version=draft_version+1,updated_at=CURRENT_TIMESTAMP,
 diagnostics=CASE WHEN draft IS NULL THEN ${diagnostics} ELSE diagnostics END,
 draft=coalesce(draft,${draft})
 WHERE workspace_id=${workspaceId} AND draft_version=${version} AND deleted_at IS NULL
 AND source->>'kind'='owned' AND source->>'revisionId' IS NULL AND active_revision_id IS NULL
 AND (draft IS NULL OR draft->>'spreadsheetId'=${spreadsheetId}) RETURNING workspace_id`;
  if (updated.length) return;
  if (version !== 0) return yield* consentDenied();
  const created = yield* sql`INSERT INTO sheet_db_config_workspace_sheet
 (workspace_id,source,draft_version,draft,diagnostics,created_at,updated_at)
 SELECT ${workspaceId},'{"kind":"owned","revisionId":null}',1,${draft},${diagnostics},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
 WHERE NOT EXISTS (SELECT 1 FROM sheet_db_config_workspace WHERE workspace_id=${workspaceId}
 AND deleted_at IS NULL AND coalesce(sheet_id,'')<>'')
 ON CONFLICT(workspace_id) DO NOTHING RETURNING workspace_id`;
  if (!created.length) return yield* consentDenied();
});

/** The runner probe is the authenticated invocation. Its ticket doubles as a
 * short-lived commit receipt. Replays acknowledge it without touching the draft. */
export const stageSheetConsent = (sql: SqlClient.SqlClient, stage: Stage) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const { ticket, workspaceId, spreadsheetId, version, probe, principal } = stage;
      const owner = discordOwner(principal);
      if (!owner || principal.kind !== "user") return yield* consentDenied();
      const claimed =
        yield* sql`UPDATE sheet_connect_consent SET stage_id=${probe},probe_id=NULL,state_hash=NULL
 WHERE ticket=${ticket} AND discord_id=${owner} AND workspace_id=${workspaceId}
 AND spreadsheet_id=${spreadsheetId} AND draft_version=${version} AND verified
 AND expires_at>CURRENT_TIMESTAMP AND probe_id=${probe} AND stage_id IS NULL RETURNING ticket`;
      if (!claimed.length) {
        const receipt =
          yield* sql`SELECT 1 FROM sheet_connect_consent WHERE ticket=${ticket} AND discord_id=${owner}
 AND workspace_id=${workspaceId} AND spreadsheet_id=${spreadsheetId} AND draft_version=${version}
 AND verified AND stage_id=${probe} AND expires_at>CURRENT_TIMESTAMP`;
        if (receipt.length) return;
        return yield* consentDenied();
      }
      // A ticket issued before another tab verified this version cannot restage it.
      if ((yield* verifiedDraftVersion(sql, stage)) === version) return;
      if (stage.replacement) yield* saveReplacement(sql, stage);
      else yield* savePending(sql, stage);
      yield* sql`INSERT INTO sheet_verified_binding(workspace_id,spreadsheet_id,review_required) VALUES(${workspaceId},${spreadsheetId},${stage.replacement ? 1 : 0}=1) ON CONFLICT(workspace_id,spreadsheet_id) DO UPDATE SET review_required=sheet_verified_binding.review_required OR excluded.review_required`;
      const eventId = ["connect", workspaceId, probe].map(encodeURIComponent).join(":");
      const actor = JSON.stringify({ kind: "user", id: principal.userId });
      yield* sql`INSERT INTO sheet_db_audit_sheet_configuration
 (event_id,workspace_id,operation,outcome,invocation_id,effective_principal,metadata,created_at,updated_at)
 VALUES(${eventId},${workspaceId},'connect','succeeded',${probe},${actor},${JSON.stringify({ draftVersion: version + 1 })},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
    }),
  );
