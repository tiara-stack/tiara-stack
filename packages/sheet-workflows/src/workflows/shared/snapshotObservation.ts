import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  WorkflowObservationUnauthorized,
  type WorkflowTransportHandler,
} from "effect-zero-workflow/contract/transport";
import type { AnyWorkflowContract } from "effect-zero-workflow/contract";
import {
  SheetsDescribe,
  SheetsReadSnapshot,
  WorkspaceId,
  SpreadsheetId,
  RecoveredPreviewScope,
} from "sheet-workflow-contracts";
import type { SheetWorkflowZeroContext } from "sheet-zero-server";
import { consentStore } from "../../services/sheetConsent";
import { ReadOnlyWorkflowAuthorization } from "../readOnly/authorization";

type Handler = WorkflowTransportHandler<SheetWorkflowZeroContext, ReadOnlyWorkflowAuthorization>;
const scope = Schema.Struct({
  workspaceId: WorkspaceId,
  spreadsheetId: SpreadsheetId,
  recoveredPreview: Schema.optional(RecoveredPreviewScope),
});
const protectedContract = (contract: AnyWorkflowContract) =>
  contract.identity === SheetsDescribe.identity ||
  contract.identity === SheetsReadSnapshot.identity;
const denied = () =>
  new WorkflowObservationUnauthorized({ message: "Workflow observation is unauthorized" });

// Old, unscoped results must still match a current authoritative or verified
// initial binding. A recovered file can never use this fallback.
const currentBinding = (
  sql: SqlClient.SqlClient,
  { workspaceId, spreadsheetId }: typeof scope.Type,
) =>
  Effect.gen(function* () {
    const rows = yield* sql`SELECT 1 FROM sheet_db_config_workspace_sheet s
 LEFT JOIN sheet_db_config_workspace_sheet_revision r ON r.workspace_id=s.workspace_id AND r.revision_id=s.active_revision_id AND r.deleted_at IS NULL
 LEFT JOIN sheet_db_config_workspace w ON w.workspace_id=s.workspace_id AND w.deleted_at IS NULL
 WHERE s.workspace_id=${workspaceId} AND s.deleted_at IS NULL AND (
 (s.source->>'kind'='owned' AND s.source->>'revisionId'=s.active_revision_id AND r.spreadsheet_id=${spreadsheetId} AND r.configuration->>'spreadsheetId'=r.spreadsheet_id)
 OR (s.source->>'kind'='legacy' AND coalesce(s.source->'binding'->>'spreadsheetId',w.sheet_id)=${spreadsheetId}))
 UNION ALL SELECT 1 FROM sheet_db_config_workspace w WHERE w.workspace_id=${workspaceId} AND w.deleted_at IS NULL AND w.sheet_id=${spreadsheetId}
 AND NOT EXISTS(SELECT 1 FROM sheet_db_config_workspace_sheet s WHERE s.workspace_id=w.workspace_id AND s.deleted_at IS NULL)`;
    return rows.length > 0;
  });

export const guardSnapshotObservations = (handler: Handler) =>
  Effect.gen(function* () {
    const db = yield* Effect.serviceOption(SqlClient.SqlClient);
    const consent = yield* consentStore;
    const allowed = (
      contract: AnyWorkflowContract,
      context: SheetWorkflowZeroContext,
      result: { readonly _tag: string; readonly value?: unknown },
    ) =>
      Effect.gen(function* () {
        if (!protectedContract(contract) || result._tag !== "Success") return true;
        if (Option.isNone(db) || context.principal.kind !== "user") return false;
        const value = yield* Schema.decodeUnknownEffect(scope)(result.value);
        const authorization = yield* ReadOnlyWorkflowAuthorization;
        yield* authorization.authorize(contract, context.principal, value);
        const grant = value.recoveredPreview;
        if (!grant)
          return (yield* consent.trusted(value)) || (yield* currentBinding(db.value, value));
        const current = yield* consent.preview(
          { ...value, version: grant.version },
          grant.revision,
          context.principal,
        );
        return typeof current === "object" && current.id === grant.id;
      }).pipe(Effect.catchCause(() => Effect.succeed(false)));
    const guarded: Handler = {
      enqueue: handler.enqueue,
      get: (contract, context, id) =>
        handler
          .get(contract, context, id)
          .pipe(
            Effect.flatMap((run) =>
              run === undefined
                ? Effect.succeed(undefined)
                : allowed(contract, context, run.result).pipe(
                    Effect.filterOrFail(Boolean, denied),
                    Effect.as(run),
                  ),
            ),
          ),
      list: (contract, context, filter) =>
        handler
          .list(contract, context, filter)
          .pipe(
            Effect.flatMap((runs) =>
              Effect.filter(runs, (run) => allowed(contract, context, run.result)),
            ),
          ),
    };
    return guarded;
  });
