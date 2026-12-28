import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import {
  WebSheetConfiguration,
  configurationBindingDiagnostics,
  formatSheetRangeOption,
  sheetConfigurationRanges,
  validateDecodedWebSheetConfiguration,
} from "sheet-domain";
import type { EffectivePrincipal } from "sheet-auth/identity";
import { consentDenied, discordOwner, type ConsentRow } from "./sheetConsent";

type Tab = { sheetId: number; title: string; rowCount: number; columnCount: number };
export const mappingFingerprint = (configuration: WebSheetConfiguration, tabs: readonly Tab[]) => {
  const mappings = sheetConfigurationRanges(configuration).map(([path, range]) => {
    const tab = tabs.find((item) => item.sheetId === range.sheetId);
    return [
      path,
      range.sheetId,
      range.startRow,
      range.endRow,
      range.startColumn,
      range.endColumn,
      tab?.title,
      tab?.rowCount,
      tab?.columnCount,
    ];
  });
  return createHash("sha256")
    .update(
      JSON.stringify([
        configuration.spreadsheetId,
        configuration.teams.map((t) => t.entryId),
        configuration.schedules.map((s) => s.entryId),
        mappings,
      ]),
    )
    .digest("hex");
};

// Indices are local to each version. Follow the same entry across a pending reorder.
const correspondingPath = (
  path: string,
  draft: WebSheetConfiguration,
  live: WebSheetConfiguration,
) => {
  const match = /^(teams|schedules)\[(\d+)\]/u.exec(path);
  if (!match) return path;
  const section = match[1] === "teams" ? "teams" : "schedules";
  const id = draft[section][Number(match[2])]?.entryId;
  const index = live[section].findIndex((entry) => entry.entryId === id);
  return index < 0 ? undefined : path.replace(match[0], section + "[" + index + "]");
};

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(WebSheetConfiguration), {
  onExcessProperty: "error",
});
type Request = ConsentRow & {
  ticket: string;
  probe: string;
  principal: EffectivePrincipal;
  tabs: readonly Tab[];
  action: "preview" | "replace" | "approve";
  fingerprint: string | undefined;
  approved: number | undefined;
};

const loadCandidate = Effect.fn("replacement.loadCandidate")(function* (
  sql: SqlClient.SqlClient,
  { workspaceId, spreadsheetId, version }: Request,
) {
  const rows = yield* sql<{
    draft: string | null;
    live: string | null;
    revision: string | null;
    fingerprint: string | null;
    approved: number | null;
    reviewed: number | null;
  }>`
      SELECT CAST(s.draft AS text) AS draft, CAST(r.configuration AS text) AS live,
      s.active_revision_id AS revision, a.fingerprint, a.approved, a.draft_version AS reviewed
      FROM sheet_db_config_workspace_sheet s
      LEFT JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id
        AND r.revision_id=s.active_revision_id AND r.deleted_at IS NULL
      LEFT JOIN sheet_replacement_review a ON a.workspace_id=s.workspace_id AND a.spreadsheet_id=${spreadsheetId}
        AND coalesce(a.active_revision_id,'')=coalesce(s.active_revision_id,'')
      WHERE s.workspace_id=${workspaceId} AND s.deleted_at IS NULL AND s.draft_version=${version}
      AND s.source->>'kind'='owned' AND coalesce(s.source->>'revisionId','')=coalesce(s.active_revision_id,'')`;
  const row = rows[0];
  if (!row) return yield* consentDenied();
  const live = row.live ? yield* decode(row.live) : null;
  const pending = row.draft ? yield* decode(row.draft) : null;
  const base = pending ?? live;
  if (!base || (row.revision && !live)) return yield* consentDenied();
  const configuration = { ...base, spreadsheetId };
  return { live, pending, configuration, row };
});

type Candidate = Effect.Success<ReturnType<typeof loadCandidate>>;
const inspectMappings = (
  { configuration, pending, row }: Candidate,
  { tabs, spreadsheetId, version }: Request,
) => {
  const fingerprint = mappingFingerprint(configuration, tabs);
  const ranges = sheetConfigurationRanges(configuration);
  const diagnostics = [
    ...validateDecodedWebSheetConfiguration(configuration),
    ...configurationBindingDiagnostics(configuration, tabs),
  ];
  const needsRepair = (path: string) =>
    diagnostics.some((d) => d.severity === "error" && d.path === path);
  const staged =
    pending?.spreadsheetId === spreadsheetId &&
    row.fingerprint === fingerprint &&
    row.reviewed === version;
  return {
    ranges,
    diagnostics,
    needsRepair,
    staged,
    fingerprint,
    approved: staged ? (row.approved ?? 0) : 0,
  };
};
type Mappings = ReturnType<typeof inspectMappings>;
const advance = Effect.fn("replacement.advance")(function* (
  request: Request,
  { approved, staged, fingerprint, ranges, needsRepair }: Mappings,
) {
  if (request.action === "preview") return approved;
  if (request.fingerprint !== fingerprint || request.approved !== approved)
    return yield* consentDenied();
  if (request.action === "replace") {
    if (staged) return yield* consentDenied();
    return 0;
  }
  const current = ranges[approved];
  if (!staged || !current || needsRepair(current[0])) return yield* consentDenied();
  return approved + 1;
});
const liveLabel = (path: string, { live, configuration }: Candidate) => {
  if (!live) return "None";
  const livePath = correspondingPath(path, configuration, live);
  const old = sheetConfigurationRanges(live).find(([key]) => key === livePath);
  if (!old) return "None";
  return formatSheetRangeOption("tab " + old[1].sheetId, old[1]) ?? "Invalid";
};
const describeRange = (
  candidate: Candidate,
  tabs: readonly Tab[],
  { ranges, needsRepair }: Mappings,
  approved: number,
) => {
  const next = ranges[approved];
  if (!next) return { path: "", liveRange: "None", proposed: "", repair: false };
  const [path, range] = next;
  const tab = tabs.find((t) => t.sheetId === range.sheetId);
  const label = formatSheetRangeOption(tab?.title ?? "Missing", range) ?? "Invalid range";
  return {
    path,
    liveRange: liveLabel(path, candidate),
    proposed: label + " (tab " + range.sheetId + ")",
    repair: needsRepair(path),
  };
};
const reviewSummary = (
  candidate: Candidate,
  request: Request,
  mappings: Mappings,
  approved: number,
) => ({
  liveId: candidate.live?.spreadsheetId ?? null,
  pendingId:
    request.action === "preview"
      ? (candidate.pending?.spreadsheetId ?? null)
      : candidate.configuration.spreadsheetId,
  fingerprint: mappings.fingerprint,
  approved,
  total: mappings.ranges.length,
  staged: mappings.staged || request.action !== "preview",
  ...describeRange(candidate, request.tabs, mappings, approved),
});
export const reviewReplacement = (sql: SqlClient.SqlClient, request: Request) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const { workspaceId, spreadsheetId, version, ticket, probe, principal, action } = request;
      const owner = discordOwner(principal);
      if (!owner || principal.kind !== "user") return yield* consentDenied();
      const candidate = yield* loadCandidate(sql, request);
      const { configuration, row } = candidate;
      const mappings = inspectMappings(candidate, request);
      const { fingerprint, ranges, diagnostics } = mappings;
      const approved = yield* advance(request, mappings);
      const writing = action !== "preview";
      const total = ranges.length;
      const nextVersion = version + Number(writing);
      const complete = approved === total;
      const claimed =
        yield* sql`UPDATE sheet_connect_consent SET probe_id=NULL,review_fingerprint=${fingerprint}, draft_version=${nextVersion},
      stage_id=${complete ? probe : null}, verified=false
      WHERE ticket=${ticket} AND discord_id=${owner} AND workspace_id=${workspaceId} AND spreadsheet_id=${spreadsheetId}
      AND draft_version=${version} AND coalesce(active_revision_id,'')=coalesce(${row.revision},'')
      AND (${action}='preview' OR review_fingerprint=${fingerprint})
      AND probe_id=${probe} AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL RETURNING ticket`;
      if (!claimed.length) return yield* consentDenied();
      if (writing) {
        // A past initial setup for this ID cannot confer approval on its replacement.
        yield* sql`DELETE FROM sheet_verified_binding WHERE workspace_id=${workspaceId} AND spreadsheet_id=${spreadsheetId}`;
        if (!complete)
          diagnostics.push({
            code: "Conflict",
            severity: "error",
            path: "spreadsheetId",
            message: `Replacement review: ${approved} of ${total} approved. Resume with /sheet connect.`,
          });
        const changed =
          yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=${JSON.stringify(configuration)},
        draft_version=${nextVersion}, base_revision_id=coalesce(base_revision_id,active_revision_id),
        diagnostics=${JSON.stringify(diagnostics)}, updated_at=CURRENT_TIMESTAMP
        WHERE workspace_id=${workspaceId} AND draft_version=${version} AND deleted_at IS NULL
        AND source->>'kind'='owned' AND coalesce(active_revision_id,'')=coalesce(${row.revision},'') RETURNING workspace_id`;
        if (!changed.length) return yield* consentDenied();
        yield* sql`INSERT INTO sheet_replacement_review(workspace_id,spreadsheet_id,active_revision_id,draft_version,fingerprint,approved,total)
        VALUES(${workspaceId},${spreadsheetId},${row.revision},${nextVersion},${fingerprint},${approved},${total})
        ON CONFLICT(workspace_id) DO UPDATE SET spreadsheet_id=excluded.spreadsheet_id,active_revision_id=excluded.active_revision_id,
        draft_version=excluded.draft_version,fingerprint=excluded.fingerprint,approved=excluded.approved,total=excluded.total`;
        const actor = JSON.stringify({ kind: "user", id: principal.userId });
        yield* sql`INSERT INTO sheet_db_audit_sheet_configuration
        (event_id,workspace_id,operation,outcome,invocation_id,effective_principal,metadata,created_at,updated_at)
        VALUES(${"replacement:" + probe},${workspaceId},${action},'succeeded',${probe},${actor},
        ${JSON.stringify({ draftVersion: nextVersion, approved, total })},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
      }
      return reviewSummary(candidate, request, mappings, approved);
    }),
  );
