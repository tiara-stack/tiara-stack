import { continueChatConsent } from "./chatConsent";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/unstable/sql";
import type { EffectivePrincipal } from "sheet-auth/identity";
import type { SheetsVerifyMetadataInput, RecoveredPreviewScope } from "sheet-workflow-contracts";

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
 AND coalesce(s.diagnostics->0->>'path','')<>'historyCopy'
 AND s.active_revision_id IS NULL AND s.draft->>'spreadsheetId'=b.spreadsheet_id`;
    return rows[0]?.draft_version;
  });
// Preview rights expire with the consent ticket. They must never satisfy
// configuration write checks or outlive the exact pending/live pair.
export const currentPreviews = (
  sql: SqlClient.SqlClient,
  principal: EffectivePrincipal,
  workspaces: readonly string[],
) =>
  Effect.gen(function* () {
    const owner = discordOwner(principal);
    if (!owner || principal.kind !== "user" || workspaces.length === 0) return [];
    const expiry = sql.onDialectOrElse({
      sqlite: () => sql`unixepoch(c.expires_at) * 1000`,
      orElse: () => sql`floor(extract(epoch from c.expires_at) * 1000)::double precision`,
    });
    const observed = sql.onDialectOrElse({
      sqlite: () => sql`ceil(unixepoch('now','subsec') * 1000)`,
      orElse: () => sql`ceil(extract(epoch from clock_timestamp()) * 1000)::double precision`,
    });
    const rows = yield* sql<{
      observed_ms: number;
      expires_at_ms: number;
      preview_id: string;
      workspace_id: string;
      spreadsheet_id: string;
      draft_version: number;
      active_revision_id: string;
    }>`SELECT ${observed} AS observed_ms,${expiry} AS expires_at_ms,c.preview_id,c.workspace_id,c.spreadsheet_id,c.draft_version,c.active_revision_id FROM sheet_connect_consent c
 JOIN sheet_db_config_workspace_sheet s ON s.workspace_id=c.workspace_id
 JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id AND r.revision_id=s.active_revision_id
 WHERE c.preview_id IS NOT NULL AND c.preview_user_id=${principal.userId} AND c.discord_id=${owner}
 AND c.workspace_id IN ${sql.in(workspaces)}
 AND c.expires_at>CURRENT_TIMESTAMP AND c.stage_id IS NULL
 AND s.deleted_at IS NULL AND s.draft_version=c.draft_version AND s.active_revision_id=c.active_revision_id
 AND s.source->>'kind'='owned' AND s.source->>'revisionId'=s.active_revision_id
 AND s.draft->>'spreadsheetId'=c.spreadsheet_id AND r.deleted_at IS NULL
 AND r.spreadsheet_id=r.configuration->>'spreadsheetId' AND r.spreadsheet_id<>c.spreadsheet_id ORDER BY c.expires_at DESC,c.preview_id DESC`;
    return rows;
  }).pipe(Effect.orElseSucceed(() => []));

export const previewFor = (
  rows: Effect.Success<ReturnType<typeof currentPreviews>>,
  draft: ConsentRow & { revision: string },
  disclosure = false,
) => {
  const row = rows.find((item) => item.workspace_id === draft.workspaceId);
  if (
    !row ||
    row.spreadsheet_id !== draft.spreadsheetId ||
    row.draft_version !== draft.version ||
    row.active_revision_id !== draft.revision
  )
    return false as const;
  const id = row.preview_id;
  if (!id || row.expires_at_ms <= row.observed_ms) return false as const;
  return {
    id,
    expiresAtEpochMs: row.expires_at_ms,
    ...(disclosure ? { remainingMs: row.expires_at_ms - row.observed_ms } : {}),
    version: draft.version,
    revision: draft.revision,
  };
};

export const consentStore = Effect.gen(function* () {
  const maybe = yield* Effect.serviceOption(SqlClient.SqlClient);
  const sql = Option.getOrUndefined(maybe);
  // Reject unpublished revisions before contacting the spreadsheet provider.
  // The rollback transaction independently checks the same history before writing.
  const wasLive = (workspaceId: string, revisionId: string) => {
    if (!sql) return Effect.succeed(false);
    return sql`SELECT 1 FROM sheet_db_audit_sheet_configuration
      WHERE workspace_id=${workspaceId} AND operation IN ('activate','rollback')
      AND outcome='succeeded' AND deleted_at IS NULL AND metadata->>'revisionId'=${revisionId}
      LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );
  };
  // Metadata only. A successful transition proves the revision was live, while the
  // retained row binds it to the exact file. Neither grants ordinary snapshot access.
  const historicalBinding = ({ workspaceId, spreadsheetId }: Candidate, revisionId: string) => {
    if (!sql) return Effect.succeed(false);
    return sql`SELECT 1 FROM sheet_db_config_workspace_sheet s
      JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id
      JOIN sheet_db_audit_sheet_configuration a ON a.workspace_id=r.workspace_id
        AND a.metadata->>'revisionId'=r.revision_id
      WHERE s.workspace_id=${workspaceId} AND s.deleted_at IS NULL
        AND s.source->>'kind'='owned' AND s.source->>'revisionId'=s.active_revision_id
        AND r.revision_id=${revisionId} AND r.deleted_at IS NULL
        AND r.spreadsheet_id=${spreadsheetId} AND r.configuration->>'spreadsheetId'=r.spreadsheet_id
        AND a.operation IN ('activate','rollback') AND a.outcome='succeeded' AND a.deleted_at IS NULL
      LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.orElseSucceed(() => false),
    );
  };
  // Copying a retained file can match an old review for the same live/file pair.
  // Only a new connect review may replace the leading historyCopy diagnostic.
  const replacement = ({ workspaceId, spreadsheetId }: Candidate) => {
    if (!sql) return Effect.succeed(undefined);
    return sql<{ fingerprint: string; approved: number; total: number; draft_version: number }>`
      SELECT a.fingerprint,a.approved,a.total,a.draft_version FROM sheet_replacement_review a
      JOIN sheet_db_config_workspace_sheet s ON a.workspace_id=s.workspace_id
      WHERE s.workspace_id=${workspaceId} AND s.deleted_at IS NULL AND s.source->>'kind'='owned'
      AND coalesce(s.diagnostics->0->>'path','')<>'historyCopy'
      AND a.spreadsheet_id=${spreadsheetId} AND s.draft->>'spreadsheetId'=a.spreadsheet_id
      AND coalesce(a.active_revision_id,'')=coalesce(s.active_revision_id,'')
      AND coalesce(s.source->>'revisionId','')=coalesce(s.active_revision_id,'')`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.orElseSucceed(() => undefined),
    );
  };
  const initial = (candidate: Candidate) =>
    sql
      ? verifiedDraftVersion(sql, candidate).pipe(
          Effect.map((version) => version !== undefined),
          Effect.orElseSucceed(() => false),
        )
      : Effect.succeed(false);
  const trusted = (candidate: Candidate) =>
    initial(candidate).pipe(
      Effect.flatMap((ok) =>
        ok ? Effect.succeed(true) : replacement(candidate).pipe(Effect.map((r) => r !== undefined)),
      ),
    );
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
      if (input.continuation) {
        if (principal.kind !== "user") return yield* consentDenied();
        return yield* continueChatConsent(sql, input, owner, principal.userId);
      }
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
  const preview = (
    candidate: ConsentRow,
    revision: string | null,
    principal: EffectivePrincipal,
  ): Effect.Effect<boolean | typeof RecoveredPreviewScope.Type> => {
    if (revision === null) return trusted(candidate);
    if (!sql) return Effect.succeed(false);
    return Effect.gen(function* () {
      if (yield* replacement(candidate)) return true;
      return previewFor(yield* currentPreviews(sql, principal, [candidate.workspaceId]), {
        ...candidate,
        revision,
      });
    });
  };
  return { trusted, initial, replacement, prepare, preview, wasLive, historicalBinding };
});
