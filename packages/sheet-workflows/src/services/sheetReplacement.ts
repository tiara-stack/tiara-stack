import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import {
  sheetConfigurationRanges,
  validateDecodedWebSheetConfiguration,
  WebSheetConfiguration,
} from "sheet-domain";
import { consentDenied } from "./sheetConsent";

type PendingSource = {
  readonly revision: string | null;
  readonly live: string | null;
  readonly pending: string | null;
  readonly configuration: string | null;
};

// Resolve the exact version selected when the ticket was created. A missing
// active revision must never silently turn replacement into initial setup.
export const replacementSource = (sql: SqlClient.SqlClient, ticket: string) =>
  Effect.gen(function* () {
    const rows =
      yield* sql<PendingSource>`SELECT s.active_revision_id AS revision,r.spreadsheet_id AS live,
 s.draft->>'spreadsheetId' AS pending, CAST(coalesce(s.draft,r.configuration) AS TEXT) AS configuration
 FROM sheet_connect_consent c
 LEFT JOIN sheet_db_config_workspace_sheet s ON s.workspace_id=c.workspace_id AND s.deleted_at IS NULL
 LEFT JOIN sheet_db_config_workspace w ON w.workspace_id=c.workspace_id AND w.deleted_at IS NULL
 LEFT JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id AND r.revision_id=s.active_revision_id AND r.deleted_at IS NULL
 WHERE c.ticket=${ticket} AND coalesce(s.draft_version,0)=c.draft_version
 AND coalesce(s.active_revision_id,'')=coalesce(c.active_revision_id,'')
 AND ((s.workspace_id IS NULL AND coalesce(w.sheet_id,'')='') OR
 (s.source->>'kind'='owned' AND coalesce(s.source->>'revisionId','')=coalesce(s.active_revision_id,'')))
 AND (s.active_revision_id IS NULL OR (r.spreadsheet_id=r.configuration->>'spreadsheetId' AND r.spreadsheet_id<>c.spreadsheet_id))`;
    if (!rows[0]) return yield* consentDenied();
    return rows[0];
  });
export const replacementDiagnostics = (configuration: WebSheetConfiguration) => [
  {
    code: "Conflict" as const,
    path: "spreadsheetId",
    severity: "error" as const,
    message: "Replacement mappings require individual review.",
  },
  ...sheetConfigurationRanges(configuration).map(([path]) => ({
    path,
    code: "InvalidRange" as const,
    severity: "error" as const,
    message: "Review this mapping for the replacement spreadsheet before publication.",
  })),
];
export const saveReplacement = Effect.fn("sheetConsent.saveReplacement")(function* (
  sql: SqlClient.SqlClient,
  stage: { ticket: string; workspaceId: string; spreadsheetId: string; version: number },
) {
  const source = yield* replacementSource(sql, stage.ticket);
  if (!source.configuration) return yield* consentDenied();
  const prior = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(WebSheetConfiguration))(
    source.configuration,
  );
  if (prior.spreadsheetId !== (source.pending ?? source.live)) return yield* consentDenied();
  const draft = { ...prior, spreadsheetId: stage.spreadsheetId };
  const diagnostics = [
    ...validateDecodedWebSheetConfiguration(draft),
    ...replacementDiagnostics(draft),
  ];
  const changed = yield* sql`UPDATE sheet_db_config_workspace_sheet
 SET draft_version=draft_version+1,draft=${JSON.stringify(draft)},diagnostics=${JSON.stringify(diagnostics)},
 base_revision_id=coalesce(base_revision_id,active_revision_id),updated_at=CURRENT_TIMESTAMP
 WHERE workspace_id=${stage.workspaceId} AND draft_version=${stage.version} AND deleted_at IS NULL
 AND source->>'kind'='owned' AND coalesce(active_revision_id,'')=${source.revision ?? ""}
 AND coalesce(source->>'revisionId','')=${source.revision ?? ""} RETURNING workspace_id`;
  if (!changed.length) return yield* consentDenied();
});
