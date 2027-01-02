import { Match, Predicate, Schema } from "effect";
import type {
  DefaultSchema as RocicorpSchema,
  ReadonlyJSONValue as ZeroReadonlyJSONValue,
  Transaction,
} from "@rocicorp/zero";
import { ZeroApiEndpoint, ZeroApiGroup } from "typhoon-zero/zeroApi";
import { makeArgumentError } from "typhoon-core/error";
import { ReadonlyJSONValue as ReadonlyJSONValueSchema } from "typhoon-zero/schema";
import {
  CurrentWebSheetConfiguration,
  decodeCurrentWebSheetConfiguration,
  LegacySourceBinding,
  migrateLegacySource,
  migrateLegacySourceBinding,
  SheetConfigurationAuditOutcome,
  sheetPublicationDiagnostics,
  configurationPublicationDiagnostics,
  SheetConfigurationImportAttemptStatus,
  SheetConfigurationSource,
  ScheduleTimeReferenceMetadata,
  scheduleTimeReferenceBaselineDigestForSource,
  scheduleTimeReferenceForDraft,
  scheduleTimeReferenceMetadataForEventIfAnchored,
  scheduleTimeReferenceMetadataForSource,
  validateDecodedWebSheetConfiguration,
  validateStoredSheetConfigurationRevision,
} from "sheet-domain";
import { zeroTableAccess } from "../accessors";
import { activeRecord } from "../timestamps";
import type { SheetZeroApiSuccessSchemas } from "./successSchemas";

const sheetConfigurationVersionConflictCode = "SHEET_CONFIGURATION_VERSION_CONFLICT";

type SheetConfigurationTransaction = Transaction<RocicorpSchema, unknown>;

const WorkspaceId = Schema.String;
const RevisionId = Schema.String;
const webSheetConfigurationEquivalence = Schema.toEquivalence(CurrentWebSheetConfiguration);
const readonlyJsonValueEquivalence = Schema.toEquivalence(ReadonlyJSONValueSchema);
const scheduleTimeReferenceEquivalence = Schema.toEquivalence(ScheduleTimeReferenceMetadata);

// These attribution fields remain in the wire request for compatibility with older workflow
// callers. The service derives audit attribution from the verified Zero context instead of
// trusting either request field.
const configurationDraftRequest = Schema.Struct({
  workspaceId: WorkspaceId,
  expectedDraftVersion: Schema.Int,
  source: ReadonlyJSONValueSchema,
  legacyBinding: Schema.NullOr(ReadonlyJSONValueSchema),
  baseRevisionId: Schema.NullOr(RevisionId),
  baselineDigest: Schema.NullOr(Schema.String),
  draft: Schema.NullOr(ReadonlyJSONValueSchema),
  diagnostics: Schema.Array(ReadonlyJSONValueSchema),
  invocationId: Schema.String,
  effectivePrincipal: ReadonlyJSONValueSchema,
  actorProvenance: Schema.NullOr(ReadonlyJSONValueSchema),
});

// Compatibility-only attribution fields: writeAudit deliberately ignores these values and uses
// auditContext(ctx), which is derived from the verified dispatch identity.
const auditRequestFields = {
  invocationId: Schema.String,
  effectivePrincipal: ReadonlyJSONValueSchema,
  actorProvenance: Schema.NullOr(ReadonlyJSONValueSchema),
} as const;

const scheduleTimeReferenceRequest = Schema.Struct({
  workspaceId: WorkspaceId,
  expectedDraftVersion: Schema.Int,
  expectedBaselineDigest: Schema.String,
  source: ReadonlyJSONValueSchema,
  ...auditRequestFields,
});

const auditMetadata = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Null, Schema.String, Schema.Boolean, Schema.Number]),
);

const importAuditOutcomes = {
  succeeded: "succeeded",
  "needs-review": "invalid",
  failed: "failed",
} satisfies Record<
  Exclude<typeof SheetConfigurationImportAttemptStatus.Type, "running">,
  typeof SheetConfigurationAuditOutcome.Type
>;

const importAuditReasons = {
  succeeded: null,
  "needs-review": "The legacy source was imported but requires configuration review.",
  failed: "The legacy import failed.",
} satisfies Record<
  Exclude<typeof SheetConfigurationImportAttemptStatus.Type, "running">,
  string | null
>;

const actorField = (ctx: unknown, field: string): string | undefined =>
  Predicate.isObject(ctx) && Predicate.hasProperty(ctx, field) && Predicate.isString(ctx[field])
    ? ctx[field]
    : undefined;

const auditContext = (ctx: unknown) => ({
  // The request carries attribution for workflow compatibility, but it is not trusted here.
  // Zero dispatch has already derived these fields from the verified OAuth token.
  effectivePrincipal: {
    kind: actorField(ctx, "visibilityKey")?.startsWith("service:") === true ? "service" : "user",
    id: actorField(ctx, "principalId") ?? "unknown",
  },
  actorProvenance: null,
});

const auditId = (
  operation: string,
  workspaceId: string,
  invocationId: string,
  metadata: ZeroReadonlyJSONValue,
) => {
  const status =
    Predicate.isObject(metadata) &&
    Predicate.hasProperty(metadata, "status") &&
    Predicate.isString(metadata.status)
      ? metadata.status
      : undefined;
  const parts = [operation, workspaceId, invocationId];
  if (Predicate.isString(status)) parts.push(status);
  return parts.map((part) => encodeURIComponent(part)).join(":");
};

// Only successful state transitions establish rollback history. The generic
// audit endpoint must not be able to manufacture that evidence.
const liveOperations = ["activate", "rollback"] as const;
const requireRollbackHistory = async (
  tx: SheetConfigurationTransaction,
  workspaceId: string,
  revisionId: string,
) => {
  const history = await tx.run(
    zeroTableAccess.auditSheetConfiguration.table
      .where("workspaceId", "=", workspaceId)
      .where("operation", "IN", liveOperations)
      .where("outcome", "=", "succeeded"),
  );
  const match = Schema.is(Schema.Struct({ revisionId: Schema.Literal(revisionId) }));
  if (!history.some((event) => activeRecord(event) !== undefined && match(event.metadata)))
    throw makeArgumentError("Rollback requires a previously active Sheet Configuration revision.");
};

const writeAudit = async (options: {
  readonly tx: SheetConfigurationTransaction;
  readonly ctx: unknown;
  readonly workspaceId: string;
  readonly operation: string;
  readonly invocationId: string;
  readonly metadata: ZeroReadonlyJSONValue;
  readonly outcome?: typeof SheetConfigurationAuditOutcome.Type;
  readonly reason?: string | null;
}) => {
  const eventId = auditId(
    options.operation,
    options.workspaceId,
    options.invocationId,
    options.metadata,
  );
  // Audit events are append-only application records. A retry of the same event is idempotent,
  // including when a Zero tombstone for the event is still present.
  const existing = await options.tx.run(
    zeroTableAccess.auditSheetConfiguration.table.where("eventId", "=", eventId).one(),
  );
  if (existing !== undefined) return;
  await options.tx.mutate.auditSheetConfiguration.upsert(
    zeroTableAccess.auditSheetConfiguration.upsertWithTimestamps(
      {
        eventId,
        workspaceId: options.workspaceId,
        operation: options.operation,
        outcome: options.outcome ?? "succeeded",
        invocationId: options.invocationId,
        ...auditContext(options.ctx),
        metadata: options.metadata,
        reason: options.reason ?? null,
        deletedAt: null,
      },
      undefined,
    ),
  );
};

const isWorkflowPersistence = Schema.is(
  Schema.Struct({
    trustedWorkflowPersistence: Schema.Literal(true),
    visibilityKey: Schema.Literal("service:sheet-workflows"),
    principalId: Schema.Literal("sheet-workflows"),
  }),
);

const VerifiedGrid = Schema.Struct({
  spreadsheetId: Schema.NonEmptyString,
  tabs: Schema.Array(
    Schema.Struct({
      sheetId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
      rowCount: Schema.Int.check(Schema.isGreaterThan(0)),
      columnCount: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
});
const verifiedDimensions = (
  configuration: typeof CurrentWebSheetConfiguration.Type,
  grid: typeof VerifiedGrid.Type | undefined,
) => {
  if (!grid || grid.spreadsheetId !== configuration.spreadsheetId) return false;
  if (new Set(grid.tabs.map((t) => t.sheetId)).size !== grid.tabs.length) return false;
  return (
    configurationPublicationDiagnostics(
      configuration,
      grid.tabs.map((tab) => ({ ...tab, title: String(tab.sheetId) })),
    ).length === 0
  );
};

// The caller also checks the stored version and candidate equality in this transaction.
// An older provider-only receipt cannot attest to grid dimensions.
const publicationDiagnostics = (
  configuration: typeof CurrentWebSheetConfiguration.Type,
  value: unknown,
  ctx: unknown,
  args: {
    readonly expectedDraftVersion: number;
    readonly verifiedDraftVersion?: number | undefined;
    readonly verifiedGrid?: typeof VerifiedGrid.Type | undefined;
  },
) => {
  const verified =
    args.verifiedDraftVersion === args.expectedDraftVersion && isWorkflowPersistence(ctx);
  const gridVerified = verified && verifiedDimensions(configuration, args.verifiedGrid);
  if (args.verifiedGrid !== undefined && !gridVerified) return undefined;
  return sheetPublicationDiagnostics(value, verified, gridVerified);
};

type SheetConfigurationSourceValue = typeof SheetConfigurationSource.Type;

const sameLegacyBindingIdentity = (
  left: typeof LegacySourceBinding.Type,
  right: typeof LegacySourceBinding.Type,
): boolean => {
  if (left.status !== right.status || left.expectedTitle !== right.expectedTitle) return false;
  return Match.value(left).pipe(
    Match.when({ status: "unresolved" }, () => true),
    Match.when({ status: "bound" }, (leftBinding) =>
      Match.value(right).pipe(
        Match.when({ status: "unresolved" }, () => false),
        Match.when(
          { status: "bound" },
          (rightBinding) =>
            leftBinding.spreadsheetId === rightBinding.spreadsheetId &&
            leftBinding.sheetId === rightBinding.sheetId &&
            leftBinding.layoutVersion === rightBinding.layoutVersion,
        ),
        Match.exhaustive,
      ),
    ),
    Match.exhaustive,
  );
};

export const makeSheetConfigurationGroup = <
  const SuccessSchemas extends SheetZeroApiSuccessSchemas,
>(
  success: SuccessSchemas,
) =>
  ZeroApiGroup.make("sheetConfiguration").add(
    ZeroApiEndpoint.query("getSheetConfiguration", {
      request: Schema.Struct({ workspaceId: WorkspaceId }),
      success: success.sheetConfiguration.getSheetConfiguration,
      query: ({ args: { workspaceId } }) =>
        zeroTableAccess.configWorkspaceSheet.getActiveByPrimaryKey(
          zeroTableAccess.configWorkspaceSheet.table,
          { workspaceId },
        ),
    }),
    ZeroApiEndpoint.query("getSheetConfigurationRevisions", {
      request: Schema.Struct({ workspaceId: WorkspaceId }),
      success: success.sheetConfiguration.getSheetConfigurationRevisions,
      query: ({ args: { workspaceId } }) =>
        zeroTableAccess.configWorkspaceSheetRevision.listActiveWhere(
          zeroTableAccess.configWorkspaceSheetRevision.table.where("workspaceId", "=", workspaceId),
        ),
    }),
    ZeroApiEndpoint.query("getSheetConfigurationRevisionById", {
      visibility: "service",
      request: Schema.Struct({ workspaceId: WorkspaceId, revisionId: RevisionId }),
      success: success.sheetConfiguration.getSheetConfigurationRevisionById,
      query: ({ args: { workspaceId, revisionId } }) =>
        zeroTableAccess.configWorkspaceSheetRevision
          .listActiveWhere(
            zeroTableAccess.configWorkspaceSheetRevision.table
              .where("workspaceId", "=", workspaceId)
              .where("revisionId", "=", revisionId),
          )
          .one(),
    }),
    ZeroApiEndpoint.query("getSheetConfigurationRevisionsBySpreadsheetId", {
      visibility: "service",
      request: Schema.Struct({ spreadsheetId: Schema.String }),
      success: success.sheetConfiguration.getSheetConfigurationRevisionsBySpreadsheetId,
      query: ({ args: { spreadsheetId } }) =>
        zeroTableAccess.configWorkspaceSheetRevision.listActiveWhere(
          zeroTableAccess.configWorkspaceSheetRevision.table.where(
            "spreadsheetId",
            "=",
            spreadsheetId,
          ),
        ),
    }),
    ZeroApiEndpoint.query("getSheetConfigurationImportAttempt", {
      request: Schema.Struct({ workspaceId: WorkspaceId, attemptId: Schema.String }),
      success: success.sheetConfiguration.getSheetConfigurationImportAttempt,
      query: ({ args: { workspaceId, attemptId } }) =>
        zeroTableAccess.configWorkspaceSheetImportAttempt
          .listActiveWhere(
            zeroTableAccess.configWorkspaceSheetImportAttempt.table
              .where("workspaceId", "=", workspaceId)
              .where("attemptId", "=", attemptId),
          )
          .one(),
    }),
    ZeroApiEndpoint.mutator("recordSheetConfigurationAudit", {
      visibility: "service",
      request: Schema.Struct({
        workspaceId: WorkspaceId,
        operation: Schema.String,
        outcome: SheetConfigurationAuditOutcome,
        metadata: auditMetadata,
        reason: Schema.NullOr(Schema.String),
        ...auditRequestFields,
      }),
      mutator: async ({ tx, args, ctx }) => {
        if (
          args.outcome === "succeeded" &&
          liveOperations.some((operation) => operation === args.operation)
        )
          throw makeArgumentError(
            "Successful publication audits are reserved for state transitions.",
          );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: args.operation,
          invocationId: args.invocationId,
          metadata: args.metadata,
          outcome: args.outcome,
          reason: args.reason,
        });
      },
    }),
    ZeroApiEndpoint.mutator("upsertSheetConfigurationDraft", {
      visibility: "service",
      request: configurationDraftRequest,
      // This mutator validates the source transition and draft CAS before writing the row.
      // fallow-ignore-next-line complexity
      mutator: async ({ tx, args, ctx }) => {
        const existing = await tx.run(
          zeroTableAccess.configWorkspaceSheet.table
            .where("workspaceId", "=", args.workspaceId)
            .one(),
        );
        const active = activeRecord(existing);
        const currentVersion = active?.draftVersion ?? 0;
        if (active === undefined && args.expectedDraftVersion !== 0) {
          throw makeArgumentError("There is no Sheet Configuration draft");
        }
        if (active !== undefined && args.expectedDraftVersion !== currentVersion) {
          throw makeArgumentError("The Sheet Configuration draft changed in another session", {
            code: sheetConfigurationVersionConflictCode,
          });
        }
        let requestedSource: typeof SheetConfigurationSource.Type;
        try {
          requestedSource = Schema.decodeUnknownSync(SheetConfigurationSource)(
            migrateLegacySource(args.source),
            { onExcessProperty: "error" },
          );
        } catch {
          throw makeArgumentError("The Sheet Configuration source is not valid");
        }
        if (
          active === undefined &&
          requestedSource.kind === "owned" &&
          requestedSource.revisionId !== null
        ) {
          throw makeArgumentError(
            "A new Sheet Configuration draft must use an unresolved or bound legacy source, or an uninitialized owned source",
          );
        }
        let source = requestedSource;
        if (active !== undefined) {
          let currentSource: typeof SheetConfigurationSource.Type;
          try {
            currentSource = Schema.decodeUnknownSync(SheetConfigurationSource)(
              migrateLegacySource(active.source),
              { onExcessProperty: "error" },
            );
          } catch {
            throw makeArgumentError("The current Sheet Configuration source is not valid");
          }
          if (currentSource.kind !== requestedSource.kind) {
            throw makeArgumentError("The active Sheet Configuration source cannot be changed here");
          }
          if (currentSource.kind === "legacy") {
            if (requestedSource.kind !== "legacy") {
              throw makeArgumentError(
                "The active Sheet Configuration source cannot be changed here",
              );
            }
            const currentReference = scheduleTimeReferenceMetadataForSource(currentSource);
            const requestedReference = scheduleTimeReferenceMetadataForSource(requestedSource);
            if (
              currentReference !== undefined &&
              requestedReference !== undefined &&
              !scheduleTimeReferenceEquivalence(currentReference, requestedReference)
            ) {
              throw makeArgumentError(
                "The established Sheet Configuration timing reference cannot be changed here",
              );
            }
            if (currentReference === undefined && requestedReference !== undefined) {
              throw makeArgumentError(
                "Establish the Sheet Configuration timing reference through its own transition",
              );
            }
            if (currentReference !== undefined && requestedSource.binding.status !== "bound") {
              throw makeArgumentError(
                "The established Sheet Configuration timing reference requires a bound legacy source",
              );
            }
            source =
              currentReference === undefined
                ? requestedSource
                : Match.value(requestedSource.binding).pipe(
                    Match.when({ status: "bound" }, (requestedBinding) => ({
                      ...requestedSource,
                      binding: {
                        ...requestedBinding,
                        scheduleTimeReference: currentReference,
                        ...(currentSource.binding.status === "bound" &&
                        currentSource.binding.scheduleTimeReferenceBaselineDigest !== undefined
                          ? {
                              scheduleTimeReferenceBaselineDigest:
                                currentSource.binding.scheduleTimeReferenceBaselineDigest,
                            }
                          : {}),
                      },
                    })),
                    Match.when({ status: "unresolved" }, () => requestedSource),
                    Match.exhaustive,
                  );
          } else {
            source = currentSource;
          }
        }
        let draft: typeof CurrentWebSheetConfiguration.Type | null;
        try {
          draft = args.draft === null ? null : decodeCurrentWebSheetConfiguration(args.draft);
        } catch {
          throw makeArgumentError("The Sheet Configuration draft is not valid");
        }
        await tx.mutate.configWorkspaceSheet.upsert(
          zeroTableAccess.configWorkspaceSheet.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              source,
              legacyBinding:
                source.kind === "legacy"
                  ? source.binding
                  : (active?.legacyBinding ?? args.legacyBinding),
              draftVersion: currentVersion + 1,
              baseRevisionId: args.baseRevisionId,
              baselineDigest: args.baselineDigest,
              draft,
              diagnostics: args.diagnostics,
              activeRevisionId: active?.activeRevisionId ?? null,
              updatedBy: null,
              deletedAt: null,
            },
            active,
          ),
        );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "saveDraft",
          invocationId: args.invocationId,
          metadata: {
            draftVersion: currentVersion + 1,
            diagnosticCount: args.diagnostics.length,
          },
        });
      },
    }),
    ZeroApiEndpoint.mutator("establishSheetConfigurationScheduleTimeReference", {
      visibility: "service",
      request: scheduleTimeReferenceRequest,
      // The transition changes only source metadata. Draft, revision, and active-source fields
      // are preserved from the current row (with legacy draft decoding at this boundary), so
      // representation changes cannot rotate event identity.
      // fallow-ignore-next-line complexity
      mutator: async ({ tx, args, ctx }) => {
        let requestedSource: SheetConfigurationSourceValue;
        try {
          requestedSource = Schema.decodeUnknownSync(SheetConfigurationSource)(
            migrateLegacySource(args.source),
            { onExcessProperty: "error" },
          );
        } catch {
          throw makeArgumentError("The Sheet Configuration source is not valid");
        }
        const requestedReference = scheduleTimeReferenceMetadataForSource(requestedSource);
        if (requestedReference === undefined) {
          throw makeArgumentError("The Sheet Configuration timing reference is not established");
        }
        if (
          scheduleTimeReferenceBaselineDigestForSource(requestedSource) !==
          args.expectedBaselineDigest
        ) {
          throw makeArgumentError(
            "The Sheet Configuration timing reference evidence changed before persistence",
          );
        }
        if (requestedSource.kind === "legacy" && requestedSource.binding.status !== "bound") {
          throw makeArgumentError("The legacy Sheet Configuration source is unresolved");
        }

        const existing = await tx.run(
          zeroTableAccess.configWorkspaceSheet.table
            .where("workspaceId", "=", args.workspaceId)
            .one(),
        );
        const active = activeRecord(existing);
        const currentVersion = active?.draftVersion ?? 0;
        let currentSource: SheetConfigurationSourceValue | undefined;
        if (active !== undefined) {
          try {
            currentSource = Schema.decodeUnknownSync(SheetConfigurationSource)(
              migrateLegacySource(active.source),
              { onExcessProperty: "error" },
            );
          } catch {
            throw makeArgumentError("The current Sheet Configuration source is not valid");
          }
          if (currentSource.kind !== requestedSource.kind) {
            throw makeArgumentError("The active Sheet Configuration source cannot be changed here");
          }
          if (
            currentSource.kind === "owned" &&
            (currentSource.revisionId === null ||
              requestedSource.kind !== "owned" ||
              requestedSource.revisionId !== currentSource.revisionId)
          ) {
            throw makeArgumentError(
              "The active Sheet Configuration revision cannot be changed here",
            );
          }
          if (
            currentSource.kind === "legacy" &&
            requestedSource.kind === "legacy" &&
            (currentSource.binding.status !== "bound" ||
              !sameLegacyBindingIdentity(currentSource.binding, requestedSource.binding))
          ) {
            throw makeArgumentError(
              "The active legacy Sheet Configuration binding cannot be changed here",
            );
          }
          const currentReference = scheduleTimeReferenceMetadataForSource(currentSource);
          if (currentReference !== undefined) {
            if (scheduleTimeReferenceEquivalence(currentReference, requestedReference)) {
              const currentSourceBaselineDigest =
                scheduleTimeReferenceBaselineDigestForSource(currentSource);
              if (
                (args.expectedDraftVersion !== currentVersion &&
                  (args.expectedDraftVersion + 1 !== currentVersion ||
                    currentSourceBaselineDigest !== args.expectedBaselineDigest)) ||
                (currentSourceBaselineDigest !== undefined &&
                  currentSourceBaselineDigest !== args.expectedBaselineDigest)
              ) {
                throw makeArgumentError(
                  "The Sheet Configuration timing reference apply request is stale",
                  { code: sheetConfigurationVersionConflictCode },
                );
              }
              await writeAudit({
                tx,
                ctx,
                workspaceId: args.workspaceId,
                operation: "establishScheduleTimeReference",
                invocationId: args.invocationId,
                metadata: {
                  expectedBaselineDigest: args.expectedBaselineDigest,
                  referenceKind: requestedReference.kind,
                  referenceHour: requestedReference.hour,
                  draftVersion: currentVersion,
                  status: "already-applied",
                },
              });
              return;
            }
            throw makeArgumentError(
              "The established Sheet Configuration Schedule Time Reference cannot be changed here",
            );
          }
          if (args.expectedDraftVersion !== currentVersion) {
            throw makeArgumentError("The Sheet Configuration draft changed in another session", {
              code: sheetConfigurationVersionConflictCode,
            });
          }
        } else if (args.expectedDraftVersion !== 0) {
          throw makeArgumentError("There is no Sheet Configuration draft");
        } else if (
          (requestedSource.kind === "legacy" && requestedSource.binding.status !== "bound") ||
          (requestedSource.kind === "owned" && requestedSource.revisionId !== null)
        ) {
          throw makeArgumentError(
            "A new Sheet Configuration row must use a bound legacy source or an uninitialized owned source",
          );
        }
        let draft: typeof CurrentWebSheetConfiguration.Type | null;
        try {
          draft =
            active?.draft === null || active?.draft === undefined
              ? null
              : decodeCurrentWebSheetConfiguration(active.draft);
        } catch {
          throw makeArgumentError("The current Sheet Configuration draft is not valid");
        }

        await tx.mutate.configWorkspaceSheet.upsert(
          zeroTableAccess.configWorkspaceSheet.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              source: requestedSource,
              legacyBinding:
                requestedSource.kind === "legacy"
                  ? requestedSource.binding
                  : (active?.legacyBinding ?? null),
              draftVersion: currentVersion + 1,
              baseRevisionId: active?.baseRevisionId ?? null,
              baselineDigest: active?.baselineDigest ?? null,
              draft,
              diagnostics: active?.diagnostics ?? [],
              activeRevisionId: active?.activeRevisionId ?? null,
              updatedBy: null,
              deletedAt: null,
            },
            active,
          ),
        );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "establishScheduleTimeReference",
          invocationId: args.invocationId,
          metadata: {
            expectedBaselineDigest: args.expectedBaselineDigest,
            referenceKind: requestedReference.kind,
            referenceHour: requestedReference.hour,
            draftVersion: currentVersion + 1,
          },
        });
      },
    }),
    ZeroApiEndpoint.mutator("saveSheetConfigurationRevision", {
      visibility: "service",
      request: Schema.Struct({
        workspaceId: WorkspaceId,
        verifiedDraftVersion: Schema.optional(Schema.Int),
        verifiedGrid: Schema.optional(VerifiedGrid),
        expectedDraftVersion: Schema.Int,
        revisionId: RevisionId,
        createdAtEpochMs: Schema.Int,
        createdBy: Schema.String,
        configuration: ReadonlyJSONValueSchema,
        ...auditRequestFields,
      }),
      // Revision writes validate the current draft, source anchor, and schema migration together.
      // fallow-ignore-next-line complexity
      mutator: async ({ tx, args, ctx }) => {
        const workspace = activeRecord(
          await tx.run(
            zeroTableAccess.configWorkspaceSheet.table
              .where("workspaceId", "=", args.workspaceId)
              .one(),
          ),
        );
        if (workspace === undefined) {
          throw makeArgumentError("There is no Sheet Configuration draft");
        }
        if (workspace.draftVersion !== args.expectedDraftVersion) {
          throw makeArgumentError("The Sheet Configuration draft changed in another session", {
            code: sheetConfigurationVersionConflictCode,
          });
        }
        let configuration: typeof CurrentWebSheetConfiguration.Type;
        try {
          configuration = decodeCurrentWebSheetConfiguration(args.configuration);
        } catch {
          throw makeArgumentError("The Sheet Configuration is not valid");
        }
        if (
          validateDecodedWebSheetConfiguration(configuration).some(
            ({ severity }) => severity === "error",
          )
        ) {
          throw makeArgumentError("The Sheet Configuration is not valid");
        }
        if (publicationDiagnostics(configuration, workspace.diagnostics, ctx, args) === undefined) {
          throw makeArgumentError("Resolve Sheet Configuration diagnostics before saving");
        }
        if (workspace.draft === null) {
          throw makeArgumentError("There is no Sheet Configuration draft to save");
        }
        let draft: typeof CurrentWebSheetConfiguration.Type;
        try {
          draft = decodeCurrentWebSheetConfiguration(workspace.draft);
        } catch {
          throw makeArgumentError("The current Sheet Configuration draft is not valid");
        }
        let source: typeof SheetConfigurationSource.Type;
        try {
          source = Schema.decodeUnknownSync(SheetConfigurationSource)(
            migrateLegacySource(workspace.source),
            { onExcessProperty: "error" },
          );
        } catch {
          throw makeArgumentError("The current Sheet Configuration source is not valid");
        }
        const scheduleTimeReference = scheduleTimeReferenceForDraft(configuration.event, source);
        if (scheduleTimeReference === undefined) {
          throw makeArgumentError(
            "Establish the Sheet Configuration Schedule Time Reference before saving",
          );
        }
        configuration = {
          ...configuration,
          schemaVersion: 2,
          event: {
            ...configuration.event,
            scheduleTimeReference,
          },
        };
        const draftScheduleTimeReference = scheduleTimeReferenceForDraft(draft.event, source);
        const draftForComparison =
          draftScheduleTimeReference === undefined
            ? draft
            : {
                ...draft,
                schemaVersion: 2 as const,
                event: {
                  ...draft.event,
                  scheduleTimeReference: draftScheduleTimeReference,
                },
              };
        if (!webSheetConfigurationEquivalence(draftForComparison, configuration)) {
          throw makeArgumentError("Save the current Sheet Configuration draft before publishing");
        }
        const existingRevision = await tx.run(
          zeroTableAccess.configWorkspaceSheetRevision.table
            .where("workspaceId", "=", args.workspaceId)
            .where("revisionId", "=", args.revisionId)
            .one(),
        );
        if (existingRevision !== undefined) {
          throw makeArgumentError("The Sheet Configuration revision already exists");
        }
        await tx.mutate.configWorkspaceSheetRevision.upsert(
          zeroTableAccess.configWorkspaceSheetRevision.upsertWithTimestamps({
            workspaceId: args.workspaceId,
            revisionId: args.revisionId,
            spreadsheetId: configuration.spreadsheetId,
            configuration,
            createdBy: args.createdBy,
            createdAt: args.createdAtEpochMs,
            deletedAt: null,
          }),
        );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "saveRevision",
          invocationId: args.invocationId,
          metadata: { revisionId: args.revisionId, draftVersion: args.expectedDraftVersion },
        });
      },
    }),
    ZeroApiEndpoint.mutator("activateSheetConfigurationRevision", {
      visibility: "service",
      request: Schema.Struct({
        workspaceId: WorkspaceId,
        revisionId: RevisionId,
        verifiedDraftVersion: Schema.optional(Schema.Int),
        verifiedGrid: Schema.optional(VerifiedGrid),
        expectedDraftVersion: Schema.Int,
        expectedBaselineDigest: Schema.NullOr(Schema.String),
        ...auditRequestFields,
      }),
      // Activation checks both draft and legacy baselines before changing the active revision.
      // fallow-ignore-next-line complexity
      mutator: async ({ tx, args, ctx }) => {
        const existing = await tx.run(
          zeroTableAccess.configWorkspaceSheet.table
            .where("workspaceId", "=", args.workspaceId)
            .one(),
        );
        const active = activeRecord(existing);
        if (active === undefined) {
          throw makeArgumentError("There is no Sheet Configuration draft");
        }
        if (active.draftVersion !== args.expectedDraftVersion) {
          throw makeArgumentError("The Sheet Configuration draft changed in another session", {
            code: sheetConfigurationVersionConflictCode,
          });
        }
        if (active.baselineDigest !== args.expectedBaselineDigest) {
          throw makeArgumentError("The legacy Sheet Configuration changed since it was imported");
        }
        const revision = activeRecord(
          await tx.run(
            zeroTableAccess.configWorkspaceSheetRevision.table
              .where("workspaceId", "=", args.workspaceId)
              .where("revisionId", "=", args.revisionId)
              .one(),
          ),
        );
        if (revision === undefined)
          throw makeArgumentError("The Sheet Configuration revision was not found");
        if (active.draft === null) {
          throw makeArgumentError(
            "The revision is not the current Sheet Configuration activation candidate",
          );
        }
        let source: typeof SheetConfigurationSource.Type;
        try {
          source = Schema.decodeUnknownSync(SheetConfigurationSource)(
            migrateLegacySource(active.source),
            { onExcessProperty: "error" },
          );
        } catch {
          throw makeArgumentError("The current Sheet Configuration source is not valid");
        }
        let draft: typeof CurrentWebSheetConfiguration.Type;
        let candidate: typeof CurrentWebSheetConfiguration.Type;
        try {
          draft = decodeCurrentWebSheetConfiguration(active.draft);
          candidate = decodeCurrentWebSheetConfiguration(revision.configuration);
        } catch {
          throw makeArgumentError(
            "The current Sheet Configuration activation candidate is not valid",
          );
        }
        if (
          validateStoredSheetConfigurationRevision(candidate).some(
            ({ severity }) => severity === "error",
          )
        ) {
          throw makeArgumentError("The Sheet Configuration activation revision is not valid");
        }
        const scheduleTimeReference = scheduleTimeReferenceForDraft(draft.event, source);
        if (scheduleTimeReference === undefined) {
          throw makeArgumentError(
            "Establish the Sheet Configuration Schedule Time Reference before activating",
          );
        }
        const draftForComparison = {
          ...draft,
          schemaVersion: 2 as const,
          event: { ...draft.event, scheduleTimeReference },
        };
        if (!webSheetConfigurationEquivalence(draftForComparison, candidate)) {
          throw makeArgumentError(
            "The revision is not the current Sheet Configuration activation candidate",
          );
        }
        if (args.expectedBaselineDigest !== null && source.kind !== "legacy") {
          throw makeArgumentError("The legacy Sheet Configuration is no longer active");
        }
        if (args.expectedBaselineDigest === null && source.kind === "legacy") {
          throw makeArgumentError("Import the active legacy Sheet Configuration before activating");
        }
        if (
          source.kind === "legacy" &&
          scheduleTimeReferenceMetadataForSource(source) === undefined
        ) {
          throw makeArgumentError(
            "Establish the active legacy Sheet Configuration timing reference before activating",
          );
        }
        const diagnostics = publicationDiagnostics(candidate, active.diagnostics, ctx, args);
        if (diagnostics === undefined) {
          throw makeArgumentError("Resolve Sheet Configuration diagnostics before activating");
        }
        await tx.mutate.configWorkspaceSheet.upsert(
          zeroTableAccess.configWorkspaceSheet.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              source: {
                kind: "owned",
                revisionId: args.revisionId,
                scheduleTimeReference,
              },
              legacyBinding: active.legacyBinding,
              draftVersion: active.draftVersion + 1,
              baseRevisionId: args.revisionId,
              baselineDigest: null,
              draft,
              diagnostics,
              activeRevisionId: args.revisionId,
              updatedBy: null,
              deletedAt: null,
            },
            active,
          ),
        );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "activate",
          invocationId: args.invocationId,
          metadata: { revisionId: args.revisionId, draftVersion: args.expectedDraftVersion },
        });
      },
    }),
    ZeroApiEndpoint.mutator("rollbackSheetConfiguration", {
      visibility: "service",
      request: Schema.Struct({
        workspaceId: WorkspaceId,
        revisionId: Schema.NullOr(RevisionId),
        expectedDraftVersion: Schema.Int,
        scheduleTimeReference: Schema.optional(Schema.NullOr(ScheduleTimeReferenceMetadata)),
        ...auditRequestFields,
      }),
      // Rollback validates stored schema, source authority, and target reference before mutation.
      // fallow-ignore-next-line complexity
      mutator: async ({ tx, args, ctx }) => {
        const existing = await tx.run(
          zeroTableAccess.configWorkspaceSheet.table
            .where("workspaceId", "=", args.workspaceId)
            .one(),
        );
        const active = activeRecord(existing);
        if (active === undefined) {
          throw makeArgumentError("There is no Sheet Configuration draft");
        }
        if (active.draftVersion !== args.expectedDraftVersion) {
          throw makeArgumentError("The Sheet Configuration draft changed in another session", {
            code: sheetConfigurationVersionConflictCode,
          });
        }
        let source: typeof SheetConfigurationSource.Type;
        try {
          source = Schema.decodeUnknownSync(SheetConfigurationSource)(
            migrateLegacySource(active.source),
            { onExcessProperty: "error" },
          );
        } catch {
          throw makeArgumentError("The current Sheet Configuration source is not valid");
        }
        if (source.kind !== "owned") {
          throw makeArgumentError("Rollback is available only for an owned Sheet Configuration");
        }
        if (args.revisionId === null) {
          let legacyBinding: typeof LegacySourceBinding.Type;
          try {
            legacyBinding = Schema.decodeUnknownSync(LegacySourceBinding)(
              migrateLegacySourceBinding(active.legacyBinding),
              { onExcessProperty: "error" },
            );
          } catch {
            throw makeArgumentError(
              "The retained legacy Sheet Configuration binding was not found",
            );
          }
          await tx.mutate.configWorkspaceSheet.upsert(
            zeroTableAccess.configWorkspaceSheet.upsertWithTimestamps(
              {
                workspaceId: args.workspaceId,
                source: { kind: "legacy", binding: legacyBinding },
                legacyBinding,
                draftVersion: active.draftVersion + 1,
                baseRevisionId: null,
                baselineDigest: null,
                draft: null,
                diagnostics: [],
                activeRevisionId: null,
                updatedBy: null,
                deletedAt: null,
              },
              active,
            ),
          );
          await writeAudit({
            tx,
            ctx,
            workspaceId: args.workspaceId,
            operation: "rollback",
            invocationId: args.invocationId,
            metadata: { revisionId: null, draftVersion: active.draftVersion + 1 },
          });
          return;
        }
        const revision = activeRecord(
          await tx.run(
            zeroTableAccess.configWorkspaceSheetRevision.table
              .where("workspaceId", "=", args.workspaceId)
              .where("revisionId", "=", args.revisionId)
              .one(),
          ),
        );
        if (revision === undefined)
          throw makeArgumentError("The Sheet Configuration revision was not found");
        let revisionConfiguration: typeof CurrentWebSheetConfiguration.Type;
        try {
          revisionConfiguration = decodeCurrentWebSheetConfiguration(revision.configuration);
        } catch {
          throw makeArgumentError("The Sheet Configuration rollback revision is not valid");
        }
        if (
          validateStoredSheetConfigurationRevision(revisionConfiguration).some(
            ({ severity }) => severity === "error",
          )
        ) {
          throw makeArgumentError(
            "The Sheet Configuration rollback revision has invalid configuration diagnostics",
          );
        }
        if (args.revisionId !== active.activeRevisionId || args.revisionId !== source.revisionId)
          await requireRollbackHistory(tx, args.workspaceId, args.revisionId);
        const sourceScheduleTimeReference = scheduleTimeReferenceMetadataForSource(source);
        const requestedScheduleTimeReference = args.scheduleTimeReference ?? undefined;
        const revisionScheduleTimeReference = revisionConfiguration.event.scheduleTimeReference;
        const scheduleTimeReference = scheduleTimeReferenceMetadataForEventIfAnchored(
          revisionConfiguration.event,
          requestedScheduleTimeReference ??
            revisionScheduleTimeReference ??
            sourceScheduleTimeReference,
        );
        if (scheduleTimeReference === undefined) {
          throw makeArgumentError(
            "The rollback revision has no established Schedule Time Reference",
          );
        }
        if (
          revisionScheduleTimeReference !== undefined &&
          !scheduleTimeReferenceEquivalence(scheduleTimeReference, revisionScheduleTimeReference)
        ) {
          throw makeArgumentError(
            "The rollback Schedule Time Reference does not match the selected revision",
          );
        }
        if (
          requestedScheduleTimeReference !== undefined &&
          !scheduleTimeReferenceEquivalence(scheduleTimeReference, requestedScheduleTimeReference)
        ) {
          throw makeArgumentError(
            "The rollback Schedule Time Reference does not match the selected revision",
          );
        }
        await tx.mutate.configWorkspaceSheet.upsert(
          zeroTableAccess.configWorkspaceSheet.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              source: {
                kind: "owned",
                revisionId: args.revisionId,
                scheduleTimeReference,
              },
              legacyBinding: active.legacyBinding,
              draftVersion: active.draftVersion + 1,
              baseRevisionId: args.revisionId,
              baselineDigest: null,
              draft: revisionConfiguration,
              diagnostics: [],
              activeRevisionId: args.revisionId,
              updatedBy: null,
              deletedAt: null,
            },
            active,
          ),
        );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "rollback",
          invocationId: args.invocationId,
          metadata: { revisionId: args.revisionId, draftVersion: active.draftVersion + 1 },
        });
      },
    }),
    ZeroApiEndpoint.mutator("discardSheetConfigurationDraft", {
      visibility: "service",
      request: Schema.Struct({
        workspaceId: WorkspaceId,
        expectedDraftVersion: Schema.Int,
        expectedBaselineDigest: Schema.NullOr(Schema.String),
        ...auditRequestFields,
      }),
      mutator: async ({ tx, args, ctx }) => {
        const existing = await tx.run(
          zeroTableAccess.configWorkspaceSheet.table
            .where("workspaceId", "=", args.workspaceId)
            .one(),
        );
        const active = activeRecord(existing);
        if (active === undefined) {
          throw makeArgumentError("There is no Sheet Configuration draft");
        }
        if (
          active.draftVersion !== args.expectedDraftVersion ||
          active.baselineDigest !== args.expectedBaselineDigest
        ) {
          throw makeArgumentError("The Sheet Configuration draft changed in another session", {
            code: sheetConfigurationVersionConflictCode,
          });
        }
        await tx.mutate.configWorkspaceSheet.upsert(
          zeroTableAccess.configWorkspaceSheet.upsertWithTimestamps(
            {
              workspaceId: args.workspaceId,
              source: active.source,
              legacyBinding: active.legacyBinding,
              draftVersion: active.draftVersion + 1,
              baseRevisionId: null,
              baselineDigest: null,
              draft: null,
              diagnostics: [],
              activeRevisionId: active.activeRevisionId,
              updatedBy: null,
              deletedAt: null,
            },
            active,
          ),
        );
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "discardDraft",
          invocationId: args.invocationId,
          metadata: { draftVersion: active.draftVersion + 1 },
        });
      },
    }),
    ZeroApiEndpoint.mutator("upsertSheetConfigurationImportAttempt", {
      visibility: "service",
      request: Schema.Struct({
        attemptId: RevisionId,
        workspaceId: WorkspaceId,
        status: SheetConfigurationImportAttemptStatus,
        sourceBinding: ReadonlyJSONValueSchema,
        baselineDigest: Schema.String,
        result: Schema.NullOr(ReadonlyJSONValueSchema),
        createdBy: Schema.String,
        ...auditRequestFields,
      }),
      // Import-attempt writes reconcile idempotency, workspace ownership, and audit provenance.
      // fallow-ignore-next-line complexity
      mutator: async ({ tx, args, ctx }) => {
        const existing = activeRecord(
          await tx.run(
            zeroTableAccess.configWorkspaceSheetImportAttempt.table
              .where("attemptId", "=", args.attemptId)
              .one(),
          ),
        );
        if (existing !== undefined && existing.workspaceId !== args.workspaceId) {
          throw makeArgumentError(
            "The Sheet Configuration import attempt belongs to another workspace",
          );
        }
        if (existing !== undefined) {
          const sameAttempt =
            existing.status === args.status &&
            existing.baselineDigest === args.baselineDigest &&
            existing.createdBy === args.createdBy &&
            readonlyJsonValueEquivalence(existing.sourceBinding, args.sourceBinding) &&
            readonlyJsonValueEquivalence(existing.result, args.result);
          if (existing.status !== "running" && !sameAttempt) {
            throw makeArgumentError("The Sheet Configuration import attempt is already complete");
          }
          if (existing.status === "running" && args.status === "running" && !sameAttempt) {
            throw makeArgumentError(
              "The Sheet Configuration import attempt is already in progress",
            );
          }
          if (sameAttempt) return;
        }
        await tx.mutate.configWorkspaceSheetImportAttempt.upsert(
          zeroTableAccess.configWorkspaceSheetImportAttempt.upsertWithTimestamps(
            {
              attemptId: args.attemptId,
              workspaceId: args.workspaceId,
              status: args.status,
              sourceBinding: args.sourceBinding,
              baselineDigest: args.baselineDigest,
              result: args.result,
              createdBy: args.createdBy,
              deletedAt: null,
            },
            existing,
          ),
        );
        if (args.status === "running") return;
        await writeAudit({
          tx,
          ctx,
          workspaceId: args.workspaceId,
          operation: "import",
          invocationId: args.invocationId,
          metadata: { attemptId: args.attemptId, status: args.status },
          outcome: importAuditOutcomes[args.status],
          reason: importAuditReasons[args.status],
        });
      },
    }),
  );

export type SheetConfigurationGroup<SuccessSchemas extends SheetZeroApiSuccessSchemas> = ReturnType<
  typeof makeSheetConfigurationGroup<SuccessSchemas>
>;
