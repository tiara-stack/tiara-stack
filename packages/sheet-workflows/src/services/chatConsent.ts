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

const permitted = (action: Action, { review }: typeof SheetConnectPreview.Type) =>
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

export const pendingChatAction = (sql: SqlClient.SqlClient, ticket: string, userId: string) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{
      chat_action: string;
      chat_preview: string;
    }>`SELECT chat_action,chat_preview FROM sheet_connect_consent WHERE ticket=${ticket} AND chat_action IS NOT NULL AND expires_at>CURRENT_TIMESTAMP`;
    if (!row) return;
    const stored = yield* Schema.decodeUnknownEffect(storedPreview)(row.chat_preview);
    if (stored.userId !== userId) return yield* unavailable();
    return {
      action: row.chat_action,
      review: stored.preview.review,
      title: stored.preview.title,
      tabNames: stored.preview.tabNames,
    };
  });

const validVersion = (version: number | undefined, probe: boolean | undefined): version is number =>
  version !== undefined && !probe;

// This prepares a one-use consent challenge only. All configuration writes
// still require a fresh Google code and execute in the existing consent route.
export const continueChatConsent = (
  sql: SqlClient.SqlClient,
  input: SheetsVerifyMetadataInput,
  owner: string,
  userId: string,
) =>
  Effect.gen(function* () {
    const { workspaceId, spreadsheetId, version, continuation } = input;
    if (!continuation || !validVersion(version, input.probe)) return yield* unavailable();
    const { ticket, action, nonce } = continuation;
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
    const stored = yield* Schema.decodeUnknownEffect(storedPreview)(row.chat_preview);
    const { preview } = stored;
    if (stored.userId !== userId || !permitted(action, preview)) return yield* unavailable();
    if (action === "resume") return { workspaceId, spreadsheetId, ticket, preview };
    if (nonce !== preview.nonce) return yield* unavailable();
    const claimed =
      yield* sql`UPDATE sheet_connect_consent SET chat_action=${action},state_hash=NULL
 WHERE ticket=${ticket} AND discord_id=${owner} AND draft_version=${version} AND chat_preview=${row.chat_preview}
 AND chat_action IS NULL AND probe_id IS NULL AND expires_at>CURRENT_TIMESTAMP AND stage_id IS NULL AND preview_id IS NULL RETURNING ticket`;
    if (!claimed.length) return yield* unavailable();
    return { workspaceId, spreadsheetId, ticket };
  });
