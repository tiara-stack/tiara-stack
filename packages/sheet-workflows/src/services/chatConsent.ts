import { Effect, Match, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import { SheetConnectPreview, type SheetsVerifyMetadataInput } from "sheet-workflow-contracts";

const storedPreview = Schema.fromJsonString(
  Schema.Struct({
    userId: Schema.String,
    preview: SheetConnectPreview,
  }),
);
const unavailable = () =>
  Effect.fail({ _tag: "AuthorizationRevoked" as const, policy: "sheet.connect" });
type Action = NonNullable<SheetsVerifyMetadataInput["continuation"]>["action"];

const permitted = (
  action: Exclude<Action, "cancel">,
  { review }: typeof SheetConnectPreview.Type,
) =>
  Match.value(action).pipe(
    Match.when("resume", () => true),
    Match.when("stage", () => !review),
    Match.when("replace", () => review !== undefined && !review.staged),
    Match.when(
      "approve",
      () =>
        review !== undefined &&
        review.staged &&
        !review.repair &&
        !!review.path &&
        review.approved < review.total,
    ),
    Match.exhaustive,
  );

// Only a successful personal and runner verification may issue the next turn.
// Store metadata for the lifetime of this ticket, never an OAuth code or token.
export const rememberChatPreview = (
  sql: SqlClient.SqlClient,
  ticket: string,
  userId: string,
  preview: Omit<typeof SheetConnectPreview.Type, "nonce">,
) =>
  Effect.gen(function* () {
    const stored = yield* Schema.encodeEffect(storedPreview)({
      userId,
      preview: { ...preview, nonce: crypto.randomUUID() },
    });
    yield* sql`UPDATE sheet_connect_consent SET chat_preview=${stored},chat_action=NULL
 WHERE ticket=${ticket} AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL AND preview_id IS NULL`;
  });

const decodeOwnedPreview = Effect.fn("sheetConsent.decodeOwnedPreview")(function* (
  raw: string,
  userId: string,
) {
  const stored = yield* Schema.decodeUnknownEffect(storedPreview)(raw);
  if (stored.userId !== userId) return yield* unavailable();
  return stored.preview;
});

export const pendingChatAction = (sql: SqlClient.SqlClient, ticket: string, userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      chat_action: string;
      chat_preview: string;
    }>`SELECT chat_action,chat_preview FROM sheet_connect_consent WHERE ticket=${ticket} AND chat_action IS NOT NULL AND expires_at>CURRENT_TIMESTAMP`;
    if (!row) return;
    const preview = yield* decodeOwnedPreview(row.chat_preview, userId);
    return {
      action: row.chat_action,
      review: preview.review,
      title: preview.title,
      tabNames: preview.tabNames,
    };
  });

// The DELETE and the stage/replacement claim contend on the same row. A
// winning commit keeps its receipt. A winning cancellation removes even a
// claimed probe before it can write. Never undo a previously staged draft.
const cancelChatTicket = Effect.fn("sheetConsent.cancelChatTicket")(function* (
  sql: SqlClient.SqlClient,
  ticket: string,
  owner: string,
  userId: string,
  input: SheetsVerifyMetadataInput,
) {
  const subject = sql.onDialectOrElse({
    sqlite: () => sql`chat_preview->>'userId'`,
    orElse: () => sql`CAST(chat_preview AS jsonb)->>'userId'`,
  });
  const scope = sql`ticket=${ticket} AND discord_id=${owner} AND workspace_id=${input.workspaceId}
 AND spreadsheet_id=${input.spreadsheetId} AND (chat_preview IS NULL OR ${subject}=${userId})`;
  const [removed] = yield* sql<{
    chat_preview: string | null;
  }>`DELETE FROM sheet_connect_consent WHERE ${scope}
 AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL AND preview_id IS NULL RETURNING chat_preview`;
  if (removed) {
    const saved = removed.chat_preview
      ? yield* Schema.decodeUnknownEffect(storedPreview)(removed.chat_preview)
      : undefined;
    return saved?.preview.review?.staged ? ("stopped" as const) : ("cancelled" as const);
  }
  const [receipt] = yield* sql<{ status: string }>`SELECT CASE
 WHEN stage_id IS NOT NULL OR preview_id IS NOT NULL THEN 'committed'
 WHEN expires_at<=CURRENT_TIMESTAMP THEN 'expired' ELSE 'unknown' END AS status
 FROM sheet_connect_consent WHERE ${scope}`;
  return yield* Schema.decodeUnknownEffect(Schema.Literals(["committed", "expired", "unknown"]))(
    receipt?.status ?? "unknown",
  );
});

const readChatPreview = Effect.fn("sheetConsent.readChatPreview")(function* (
  sql: SqlClient.SqlClient,
  owner: string,
  ticket: string,
  input: SheetsVerifyMetadataInput,
) {
  const { workspaceId, spreadsheetId, version } = input;
  if (version === undefined) return yield* unavailable();
  const [row] = yield* sql<{
    chat_preview: string;
  }>`SELECT c.chat_preview FROM sheet_connect_consent c
 LEFT JOIN sheet_db_config_workspace_sheet s ON s.workspace_id=c.workspace_id AND s.deleted_at IS NULL
 WHERE c.ticket=${ticket} AND c.discord_id=${owner} AND c.workspace_id=${workspaceId}
 AND c.spreadsheet_id=${spreadsheetId} AND c.draft_version=${version} AND coalesce(s.draft_version,0)=c.draft_version
 AND coalesce(s.active_revision_id,'')=coalesce(c.active_revision_id,'')
 AND c.expires_at>CURRENT_TIMESTAMP AND c.stage_id IS NULL AND c.preview_id IS NULL
 AND c.probe_id IS NULL AND c.chat_preview IS NOT NULL AND c.chat_action IS NULL`;
  if (!row) return yield* unavailable();
  return { raw: row.chat_preview, version };
});

// This prepares a one-use consent challenge only. All configuration writes
// still require a fresh Google code and execute in the existing consent route.
export const continueChatConsent = (
  sql: SqlClient.SqlClient,
  input: SheetsVerifyMetadataInput,
  owner: string,
  userId: string,
) =>
  Effect.gen(function* () {
    const { workspaceId, spreadsheetId, continuation } = input;
    if (!continuation || input.probe) return yield* unavailable();
    const { ticket, action, nonce } = continuation;
    if (action === "cancel")
      return {
        workspaceId,
        spreadsheetId,
        ticket,
        cancellation: yield* cancelChatTicket(sql, ticket, owner, userId, input),
      };
    const { raw, version } = yield* readChatPreview(sql, owner, ticket, input);
    const preview = yield* decodeOwnedPreview(raw, userId);
    if (!permitted(action, preview)) return yield* unavailable();
    if (action === "resume") return { workspaceId, spreadsheetId, ticket, preview };
    if (nonce !== preview.nonce) return yield* unavailable();
    const claimed =
      yield* sql`UPDATE sheet_connect_consent SET chat_action=${action},state_hash=NULL
 WHERE ticket=${ticket} AND discord_id=${owner} AND draft_version=${version} AND chat_preview=${raw}
 AND chat_action IS NULL AND probe_id IS NULL AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL AND preview_id IS NULL RETURNING ticket`;
    if (!claimed.length) return yield* unavailable();
    return { workspaceId, spreadsheetId, ticket };
  });
