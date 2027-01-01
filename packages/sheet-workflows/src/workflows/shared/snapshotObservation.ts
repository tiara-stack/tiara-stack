import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  WorkflowObservationUnauthorized,
  type WorkflowTransportHandler,
} from "effect-zero-workflow/contract/transport";
import {
  defaultWorkflowRunListLimit,
  type AnyWorkflowContract,
} from "effect-zero-workflow/contract";
import {
  SheetsDescribe,
  SheetsReadSnapshot,
  WorkspaceId,
  SpreadsheetId,
  RecoveredPreviewScope,
} from "sheet-workflow-contracts";
import type { SheetWorkflowZeroContext } from "sheet-zero-server";
import { consentStore, currentPreviews, previewFor } from "../../services/sheetConsent";
import { ReadOnlyWorkflowAuthorization } from "../readOnly/authorization";

type Handler = WorkflowTransportHandler<SheetWorkflowZeroContext, ReadOnlyWorkflowAuthorization>;
const scope = Schema.Struct({
  workspaceId: WorkspaceId,
  spreadsheetId: SpreadsheetId,
  recoveredPreview: Schema.optional(RecoveredPreviewScope),
  previouslyLiveRevisionId: Schema.optional(Schema.NonEmptyString),
});
type ObservedRun = { readonly result: { readonly _tag: string; readonly value?: unknown } };
// Never mutate persisted runs or replay the lifetime from a previous disclosure.
const withCurrentPreview = <T extends ObservedRun>(
  run: T,
  recoveredPreview: typeof RecoveredPreviewScope.Type,
) => {
  const value = Object.assign({}, run.result.value, { recoveredPreview });
  return { ...run, result: { ...run.result, value } };
};

const decodeScopes = <T extends ObservedRun>(runs: readonly T[]) => {
  const scopes = new Map<T, typeof scope.Type>();
  for (const run of runs) {
    if (run.result._tag !== "Success") continue;
    const decoded = Schema.decodeUnknownOption(scope)(run.result.value);
    if (Option.isSome(decoded)) scopes.set(run, decoded.value);
  }
  return scopes;
};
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
    const bindingAllowed = (
      contract: AnyWorkflowContract,
      sql: SqlClient.SqlClient,
      value: typeof scope.Type,
    ) =>
      Effect.gen(function* () {
        if (value.previouslyLiveRevisionId !== undefined)
          return (
            contract.identity === SheetsDescribe.identity &&
            (yield* consent.historicalBinding(value, value.previouslyLiveRevisionId))
          );
        return (yield* consent.trusted(value)) || (yield* currentBinding(sql, value));
      }).pipe(Effect.catchCause(() => Effect.succeed(false)));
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
        if (!grant) return yield* bindingAllowed(contract, db.value, value);
        if (value.previouslyLiveRevisionId !== undefined) return false;
        const grants = yield* currentPreviews(db.value, context.principal, [value.workspaceId]);
        const current = previewFor(
          grants,
          { ...value, version: grant.version, revision: grant.revision },
          true,
        );
        return current && current.id === grant.id ? current : false;
      }).pipe(Effect.catchCause(() => Effect.succeed(false)));
    const visible = <T extends ObservedRun>(
      contract: AnyWorkflowContract,
      context: SheetWorkflowZeroContext,
      runs: readonly T[],
    ) =>
      Effect.gen(function* () {
        const scopes = decodeScopes(runs);
        const unrestricted = (run: T) => run.result._tag !== "Success";
        if (Option.isNone(db) || context.principal.kind !== "user")
          return runs.filter(unrestricted);
        const authorization = yield* ReadOnlyWorkflowAuthorization;
        const manages = (workspaceId: typeof WorkspaceId.Type) =>
          authorization.authorize(contract, context.principal, { workspaceId }).pipe(
            Effect.as(true),
            Effect.catchCause(() => Effect.succeed(false)),
          );
        const workspaces = new Set(Array.from(scopes.values(), (value) => value.workspaceId));
        const initial = yield* Effect.filter(workspaces, manages);
        const trusted = new Set<T>();
        for (const [run, value] of scopes) {
          if (value.recoveredPreview || !initial.includes(value.workspaceId)) continue;
          if (yield* bindingAllowed(contract, db.value, value)) trusted.add(run);
        }
        // Finish all asynchronous checks before selecting any rows for this response.
        const managed = yield* Effect.filter(initial, manages);
        const grants = yield* currentPreviews(db.value, context.principal, managed);
        return runs.flatMap((run) => {
          const value = scopes.get(run);
          if (!value) return unrestricted(run) ? [run] : [];
          if (!managed.includes(value.workspaceId)) return [];
          const grant = value.recoveredPreview;
          if (!grant) return trusted.has(run) ? [run] : [];
          if (value.previouslyLiveRevisionId !== undefined) return [];
          const current = previewFor(
            grants,
            {
              ...value,
              version: grant.version,
              revision: grant.revision,
            },
            true,
          );
          return current && current.id === grant.id ? [withCurrentPreview(run, current)] : [];
        });
      });
    const guarded: Handler = {
      enqueue: handler.enqueue,
      get: (contract, context, id) =>
        handler.get(contract, context, id).pipe(
          Effect.flatMap((run) =>
            run === undefined
              ? Effect.succeed(undefined)
              : allowed(contract, context, run.result).pipe(
                  Effect.filterOrFail(Boolean, denied),
                  Effect.map((permission) => {
                    if (typeof permission !== "object" || run.result._tag !== "Success") return run;
                    return withCurrentPreview(run, permission);
                  }),
                ),
          ),
        ),
      list: (contract, context, filter) => {
        if (!protectedContract(contract)) return handler.list(contract, context, filter);
        return Effect.gen(function* () {
          const limit = filter?.limit ?? defaultWorkflowRunListLimit;
          let batchSize = limit;
          let page = yield* handler.list(contract, context, filter);
          let allowedRuns = yield* visible(contract, context, page);
          while (allowedRuns.length < limit && page.length === batchSize) {
            const last = page.at(-1);
            if (!last) break;
            // Advance past hidden rows too. A small client limit should not force
            // one database round trip per expired preview.
            batchSize = Math.max(limit, defaultWorkflowRunListLimit);
            page = yield* handler.list(contract, context, {
              ...filter,
              limit: batchSize,
              cursor: { submittedAt: last.submittedAt, invocationId: last.reference.invocationId },
            });
            // Recheck retained rows together in case access changed during the fetch.
            allowedRuns = yield* visible(contract, context, [...allowedRuns, ...page]);
          }
          return allowedRuns.slice(0, limit);
        });
      },
    };
    return guarded;
  });
