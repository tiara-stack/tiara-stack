import { InvocationId } from "effect-zero-workflow/contract";
import { RoomAssignment } from "./roomAssignment";
import { Schema } from "effect";
import {
  DeliveryKey,
  DeliveryReceipt,
  MessageRef,
  ResponseReference,
  ServerChannelDestination,
} from "sheet-bot-api";
import {
  SheetConfigurationDiagnostic,
  SheetConfigurationRevision,
  SheetConfigurationSource,
  LegacySourceBinding,
  ScheduleEncoding,
  ScheduleHour as DomainScheduleHour,
  ScheduleTimeReferenceMetadata,
  TeamSubmissionStatus,
  WebSheetConfiguration,
} from "sheet-domain";

export const WorkflowTeamSubmissionStatus = TeamSubmissionStatus.pipe(
  Schema.annotate({ identifier: "sheet-workflow-contracts/WorkflowTeamSubmissionStatus" }),
);

const Identifier = Schema.Trimmed.check(Schema.isNonEmpty());

export const WorkspaceId = Identifier.pipe(Schema.brand("sheet-workflow-contracts/WorkspaceId"));
export type WorkspaceId = Schema.Schema.Type<typeof WorkspaceId>;

export const SpreadsheetId = Identifier.pipe(
  Schema.brand("sheet-workflow-contracts/SpreadsheetId"),
);
export type SpreadsheetId = Schema.Schema.Type<typeof SpreadsheetId>;

export const SheetReference = Identifier.pipe(
  Schema.brand("sheet-workflow-contracts/SheetReference"),
);
export type SheetReference = Schema.Schema.Type<typeof SheetReference>;

const WorkspaceFields = { workspaceId: WorkspaceId } as const;
const ResponseFields = { responseReference: ResponseReference } as const;
const DeliveryEvidenceFields = {
  deliveryReceipts: Schema.Array(DeliveryReceipt),
} as const;

export const EmptyInput = Schema.Struct({});
export type EmptyInput = Schema.Schema.Type<typeof EmptyInput>;

export const SheetSnapshotReadPolicy = Schema.Literals(["cached", "fresh"]);
export type SheetSnapshotReadPolicy = Schema.Schema.Type<typeof SheetSnapshotReadPolicy>;

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const SnapshotRowCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }));
const SnapshotColumnCount = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }));

export const SheetSnapshotWindow = Schema.Struct({
  startRow: NonNegativeInt,
  startColumn: NonNegativeInt,
  rowCount: SnapshotRowCount,
  columnCount: SnapshotColumnCount,
});
export type SheetSnapshotWindow = Schema.Schema.Type<typeof SheetSnapshotWindow>;

export const SheetSnapshotTab = Schema.Struct({
  sheetId: NonNegativeInt,
  title: Schema.String,
  hidden: Schema.Boolean,
  sheetType: Schema.Literal("GRID"),
  rowCount: NonNegativeInt,
  columnCount: NonNegativeInt,
});
export type SheetSnapshotTab = Schema.Schema.Type<typeof SheetSnapshotTab>;

export const SheetSnapshotDimension = Schema.Struct({
  index: NonNegativeInt,
  hidden: Schema.optional(Schema.Boolean),
  pixelSize: Schema.optional(NonNegativeInt),
});
export type SheetSnapshotDimension = Schema.Schema.Type<typeof SheetSnapshotDimension>;

const SnapshotColorComponent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const SheetSnapshotColor = Schema.Struct({
  red: Schema.optional(SnapshotColorComponent),
  green: Schema.optional(SnapshotColorComponent),
  blue: Schema.optional(SnapshotColorComponent),
  alpha: Schema.optional(SnapshotColorComponent),
});
export type SheetSnapshotColor = Schema.Schema.Type<typeof SheetSnapshotColor>;

export const SheetSnapshotCell = Schema.Struct({
  row: NonNegativeInt,
  column: NonNegativeInt,
  formattedValue: Schema.String,
  textColor: Schema.optional(SheetSnapshotColor),
  backgroundColor: Schema.optional(SheetSnapshotColor),
  bold: Schema.optional(Schema.Boolean),
  italic: Schema.optional(Schema.Boolean),
  underline: Schema.optional(Schema.Boolean),
  strikethrough: Schema.optional(Schema.Boolean),
});
export type SheetSnapshotCell = Schema.Schema.Type<typeof SheetSnapshotCell>;

export const SheetSnapshotMerge = Schema.Struct({
  startRow: NonNegativeInt,
  endRow: NonNegativeInt,
  startColumn: NonNegativeInt,
  endColumn: NonNegativeInt,
}).check(
  Schema.makeFilter(({ endColumn, endRow, startColumn, startRow }) =>
    // Merge ranges use zero-based, half-open coordinates.
    endRow > startRow && endColumn > startColumn
      ? undefined
      : "Snapshot merge bounds must be ordered and non-empty",
  ),
);
export type SheetSnapshotMerge = Schema.Schema.Type<typeof SheetSnapshotMerge>;

// A candidate has no workspace binding yet. This operation cannot request cell data.
const connectNonce = Schema.String.check(Schema.isUUID());
export const SheetConnectContinuation = Schema.Struct({
  ticket: connectNonce,
  action: Schema.Literals(["resume", "stage", "replace", "approve", "cancel"]),
  nonce: Schema.optional(connectNonce),
});
export const SheetConnectPreview = Schema.Struct({
  nonce: connectNonce,
  title: Schema.String,
  verifiedAt: Schema.String,
  tabNames: Schema.Array(Schema.String),
  review: Schema.optional(
    Schema.Struct({
      liveId: Schema.NullOr(Schema.String),
      pendingId: Schema.NullOr(Schema.String),
      fingerprint: Schema.NonEmptyString,
      approved: NonNegativeInt,
      total: NonNegativeInt,
      staged: Schema.Boolean,
      path: Schema.String,
      liveRange: Schema.String,
      proposed: Schema.String,
      repair: Schema.Boolean,
    }),
  ),
});
export const SheetsVerifyMetadataInput = Schema.Struct({
  continuation: Schema.optional(SheetConnectContinuation),
  ...WorkspaceFields,
  version: Schema.optional(Schema.Int),
  probe: Schema.optional(Schema.Boolean),
  spreadsheetId: SpreadsheetId.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,160}$/)),
});
export type SheetsVerifyMetadataInput = typeof SheetsVerifyMetadataInput.Type;
export const SheetConnectCancellation = Schema.Literals([
  "cancelled",
  "stopped",
  "committed",
  "expired",
  "unknown",
]);
export const SheetsVerifyMetadataSuccess = Schema.Struct({
  cancellation: Schema.optional(SheetConnectCancellation),
  preview: Schema.optional(SheetConnectPreview),
  ...WorkspaceFields,
  spreadsheetId: SpreadsheetId,
  ticket: Schema.NullOr(Schema.String.check(Schema.isUUID())),
});
export type SheetsVerifyMetadataSuccess = typeof SheetsVerifyMetadataSuccess.Type;

export const SheetsDescribeInput = Schema.Struct({
  // History comparisons request a workspace-scoped rollback eligibility check.
  historyRevisionId: Schema.optional(Identifier),
  ...WorkspaceFields,
  // A local native draft may not be persisted yet. The web editor supplies this candidate
  // identity so preview reads do not accidentally fall back to the legacy source.
  spreadsheetId: Schema.optional(SpreadsheetId),
  readPolicy: SheetSnapshotReadPolicy,
});
export type SheetsDescribeInput = Schema.Schema.Type<typeof SheetsDescribeInput>;

// Captured before the provider call so a later grant cannot revive a previous result.
export const RecoveredPreviewScope = Schema.Struct({
  // Older persisted runs lack this field. Readers must hide those previews.
  expiresAtEpochMs: Schema.optional(Schema.Int),
  // Calculated on authorized observation, never reused from a stored result.
  remainingMs: Schema.optional(NonNegativeInt),
  id: Schema.NonEmptyString,
  version: Schema.Int,
  revision: Schema.NonEmptyString,
});
export const SheetsDescribeSuccess = Schema.Struct({
  // Older results and unverified revisions provide no evidence of prior activation.
  previouslyLiveRevisionId: Schema.optional(Identifier),
  recoveredPreview: Schema.optional(RecoveredPreviewScope),
  ...WorkspaceFields,
  spreadsheetId: SpreadsheetId,
  tabs: Schema.Array(SheetSnapshotTab),
  metadataFetchedAtEpochMs: Schema.Int,
});
export type SheetsDescribeSuccess = Schema.Schema.Type<typeof SheetsDescribeSuccess>;

export const SheetsReadSnapshotInput = Schema.Struct({
  ...WorkspaceFields,
  // Keep snapshot reads aligned with the metadata read for an unsaved native draft.
  spreadsheetId: Schema.optional(SpreadsheetId),
  sheetId: NonNegativeInt,
  window: SheetSnapshotWindow,
  readPolicy: SheetSnapshotReadPolicy,
});
export type SheetsReadSnapshotInput = Schema.Schema.Type<typeof SheetsReadSnapshotInput>;

export const SheetsReadSnapshotSuccess = Schema.Struct({
  recoveredPreview: Schema.optional(RecoveredPreviewScope),
  ...WorkspaceFields,
  spreadsheetId: SpreadsheetId,
  tab: SheetSnapshotTab,
  window: SheetSnapshotWindow,
  cells: Schema.Array(SheetSnapshotCell),
  rowMetadata: Schema.Array(SheetSnapshotDimension),
  columnMetadata: Schema.Array(SheetSnapshotDimension),
  merges: Schema.Array(SheetSnapshotMerge),
  metadataFetchedAtEpochMs: Schema.Int,
  windowFetchedAtEpochMs: Schema.Int,
});
export type SheetsReadSnapshotSuccess = Schema.Schema.Type<typeof SheetsReadSnapshotSuccess>;

export const SheetConfigurationImportLegacyInput = Schema.Struct({
  ...WorkspaceFields,
  attemptId: Identifier,
});
export type SheetConfigurationImportLegacyInput = Schema.Schema.Type<
  typeof SheetConfigurationImportLegacyInput
>;

export const SheetConfigurationImportLegacySuccess = Schema.Struct({
  ...WorkspaceFields,
  attemptId: Identifier,
  status: Schema.Literals(["succeeded", "needs-review"]),
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
  configuration: Schema.NullOr(WebSheetConfiguration),
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
  baselineDigest: Identifier,
});
export type SheetConfigurationImportLegacySuccess = Schema.Schema.Type<
  typeof SheetConfigurationImportLegacySuccess
>;

export const SheetConfigurationSaveDraftInput = Schema.Struct({
  // A reference to reviewed data, never a grant of spreadsheet access.
  historyCopy: Schema.optional(
    Schema.Struct({
      revisionId: Identifier,
      action: Schema.Literals(["copy", "replace"]),
      draftDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    }),
  ),
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  source: SheetConfigurationSource,
  legacyBinding: Schema.NullOr(LegacySourceBinding),
  baseRevisionId: Schema.NullOr(Identifier),
  baselineDigest: Schema.NullOr(Identifier),
  configuration: Schema.NullOr(WebSheetConfiguration),
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
});
export type SheetConfigurationSaveDraftInput = Schema.Schema.Type<
  typeof SheetConfigurationSaveDraftInput
>;

export const SheetConfigurationSaveDraftSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
  baseRevisionId: Schema.NullOr(Identifier),
  baselineDigest: Schema.NullOr(Identifier),
  configuration: Schema.NullOr(WebSheetConfiguration),
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
});
export type SheetConfigurationSaveDraftSuccess = Schema.Schema.Type<
  typeof SheetConfigurationSaveDraftSuccess
>;

export const SheetConfigurationScalarEdit = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("setSpreadsheetId"),
    value: SpreadsheetId,
  }),
  Schema.Struct({
    kind: Schema.Literal("setEventStartTime"),
    value: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("setTeamName"),
    entryId: Identifier,
    value: Schema.NullOr(Identifier),
  }),
  Schema.Struct({
    kind: Schema.Literal("setScheduleChannel"),
    entryId: Identifier,
    value: Identifier,
  }),
  Schema.Struct({
    kind: Schema.Literal("setScheduleDay"),
    entryId: Identifier,
    value: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal("setScheduleEncoding"),
    entryId: Identifier,
    value: ScheduleEncoding,
  }),
  Schema.Struct({
    kind: Schema.Literal("setRunnerName"),
    entryId: Identifier,
    value: Identifier,
  }),
  Schema.Struct({
    kind: Schema.Literal("setTeamTags"),
    entryId: Identifier,
    values: Schema.Array(Identifier),
  }),
]);
export type SheetConfigurationScalarEdit = Schema.Schema.Type<typeof SheetConfigurationScalarEdit>;

export const SheetConfigurationRangePath = Schema.Literals([
  "users.userIds",
  "users.userSheetNames",
  "users.userNotes",
  "users.monitors.ids",
  "users.monitors.names",
  "users.oshis",
  "teams.teamName",
  "teams.userNames",
  "teams.isv",
  "teams.isv.lead",
  "teams.isv.backline",
  "teams.isv.talent",
  "teams.tags",
  "teams.oshiRange",
  "schedules.hourRange",
  "schedules.breakRange",
  "schedules.monitorRange",
  "schedules.fillRange",
  "schedules.overfillRange",
  "schedules.standbyRange",
  "schedules.screenshotRange",
  "schedules.noteRange",
  "schedules.visibleCell",
]);
export type SheetConfigurationRangePath = Schema.Schema.Type<typeof SheetConfigurationRangePath>;

export const SheetConfigurationRangeEdit = Schema.Struct({
  // Older durable requests and direct range commands have no reviewed tab.
  expectedSheetId: Schema.optional(NonNegativeInt),
  kind: Schema.Literal("setRange"),
  path: SheetConfigurationRangePath,
  entryId: Schema.NullOr(Identifier),
  a1: Identifier,
});
export type SheetConfigurationRangeEdit = Schema.Schema.Type<typeof SheetConfigurationRangeEdit>;

export const SheetConfigurationEntryCollection = Schema.Literals(["teams", "schedules", "runners"]);
export type SheetConfigurationEntryCollection = Schema.Schema.Type<
  typeof SheetConfigurationEntryCollection
>;

export const SheetConfigurationEntryEdit = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("addEntry"),
    collection: SheetConfigurationEntryCollection,
    entryId: Identifier,
    position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    kind: Schema.Literal("removeEntry"),
    collection: SheetConfigurationEntryCollection,
    entryId: Identifier,
    confirm: Schema.Literal(true),
  }),
  Schema.Struct({
    kind: Schema.Literal("reorderEntry"),
    collection: SheetConfigurationEntryCollection,
    entryId: Identifier,
    position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
]);
export type SheetConfigurationEntryEdit = Schema.Schema.Type<typeof SheetConfigurationEntryEdit>;

export const SheetConfigurationDraftEdit = Schema.Union([
  SheetConfigurationScalarEdit,
  SheetConfigurationRangeEdit,
  SheetConfigurationEntryEdit,
]);
export type SheetConfigurationDraftEdit = Schema.Schema.Type<typeof SheetConfigurationDraftEdit>;

export const SheetConfigurationEditDraftInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  edit: SheetConfigurationDraftEdit,
});
export type SheetConfigurationEditDraftInput = Schema.Schema.Type<
  typeof SheetConfigurationEditDraftInput
>;

export const SheetConfigurationEditDraftSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
  baseRevisionId: Schema.NullOr(Identifier),
  baselineDigest: Schema.NullOr(Identifier),
  configuration: WebSheetConfiguration,
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
});
export type SheetConfigurationEditDraftSuccess = Schema.Schema.Type<
  typeof SheetConfigurationEditDraftSuccess
>;

export const SheetConfigurationSaveRevisionInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  revisionId: Identifier,
  configuration: WebSheetConfiguration,
});
export type SheetConfigurationSaveRevisionInput = Schema.Schema.Type<
  typeof SheetConfigurationSaveRevisionInput
>;

export const SheetConfigurationSaveRevisionSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  revision: SheetConfigurationRevision,
});
export type SheetConfigurationSaveRevisionSuccess = Schema.Schema.Type<
  typeof SheetConfigurationSaveRevisionSuccess
>;

export const SheetConfigurationActivateInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  revisionId: Identifier,
  expectedBaselineDigest: Schema.NullOr(Identifier),
});
export type SheetConfigurationActivateInput = Schema.Schema.Type<
  typeof SheetConfigurationActivateInput
>;

export const SheetConfigurationActivateSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  activeRevisionId: Identifier,
  source: SheetConfigurationSource,
});
export type SheetConfigurationActivateSuccess = Schema.Schema.Type<
  typeof SheetConfigurationActivateSuccess
>;

export const SheetConfigurationRollbackInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  revisionId: Schema.NullOr(Identifier),
});
export type SheetConfigurationRollbackInput = Schema.Schema.Type<
  typeof SheetConfigurationRollbackInput
>;

export const SheetConfigurationRollbackSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  activeRevisionId: Schema.NullOr(Identifier),
  source: SheetConfigurationSource,
});
export type SheetConfigurationRollbackSuccess = Schema.Schema.Type<
  typeof SheetConfigurationRollbackSuccess
>;

export const SheetConfigurationDiscardDraftInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  // Original v1 requests omit this key. Preserve their exact shape for replay.
  // The workflow rejects missing evidence before executing a discard.
  expectedBaselineDigest: Schema.optionalKey(Schema.NullOr(Identifier)),
});
export type SheetConfigurationDiscardDraftInput = Schema.Schema.Type<
  typeof SheetConfigurationDiscardDraftInput
>;

export const SheetConfigurationDiscardDraftSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
});
export type SheetConfigurationDiscardDraftSuccess = Schema.Schema.Type<
  typeof SheetConfigurationDiscardDraftSuccess
>;

export const SheetConfigurationScheduleTimeReferenceMapping = Schema.Struct({
  hour: DomainScheduleHour,
  legacyStartEpochMs: Schema.Int,
  legacyEndEpochMs: Schema.Int,
  proposedStartEpochMs: Schema.Int,
  proposedEndEpochMs: Schema.Int,
});
export type SheetConfigurationScheduleTimeReferenceMapping = Schema.Schema.Type<
  typeof SheetConfigurationScheduleTimeReferenceMapping
>;

export const SheetConfigurationScheduleTimeReferencePreviewStatus = Schema.Literals([
  "ready",
  "already-established",
  "unresolved",
]);
export type SheetConfigurationScheduleTimeReferencePreviewStatus = Schema.Schema.Type<
  typeof SheetConfigurationScheduleTimeReferencePreviewStatus
>;

export const SheetConfigurationScheduleTimeReferencePreviewInput = Schema.Struct({
  ...WorkspaceFields,
});
export type SheetConfigurationScheduleTimeReferencePreviewInput = Schema.Schema.Type<
  typeof SheetConfigurationScheduleTimeReferencePreviewInput
>;

export const SheetConfigurationScheduleTimeReferencePreviewSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
  status: SheetConfigurationScheduleTimeReferencePreviewStatus,
  currentReference: Schema.NullOr(ScheduleTimeReferenceMetadata),
  proposedReference: Schema.NullOr(ScheduleTimeReferenceMetadata),
  baselineDigest: Identifier,
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
  mappings: Schema.Array(SheetConfigurationScheduleTimeReferenceMapping),
});
export type SheetConfigurationScheduleTimeReferencePreviewSuccess = Schema.Schema.Type<
  typeof SheetConfigurationScheduleTimeReferencePreviewSuccess
>;

export const SheetConfigurationScheduleTimeReferenceApplyInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  expectedBaselineDigest: Identifier,
  reference: ScheduleTimeReferenceMetadata,
});
export type SheetConfigurationScheduleTimeReferenceApplyInput = Schema.Schema.Type<
  typeof SheetConfigurationScheduleTimeReferenceApplyInput
>;

export const SheetConfigurationScheduleTimeReferenceApplySuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
  status: Schema.Literals(["applied", "already-applied"]),
  previousReference: Schema.NullOr(ScheduleTimeReferenceMetadata),
  reference: ScheduleTimeReferenceMetadata,
  baselineDigest: Identifier,
});
export type SheetConfigurationScheduleTimeReferenceApplySuccess = Schema.Schema.Type<
  typeof SheetConfigurationScheduleTimeReferenceApplySuccess
>;

export const SheetConfigurationDraftInput = Schema.Struct({
  ...WorkspaceFields,
  expectedDraftVersion: Schema.Int,
  source: SheetConfigurationSource,
  configuration: Schema.NullOr(WebSheetConfiguration),
});
export type SheetConfigurationDraftInput = Schema.Schema.Type<typeof SheetConfigurationDraftInput>;

export const SheetConfigurationDraftSuccess = Schema.Struct({
  ...WorkspaceFields,
  draftVersion: Schema.Int,
  source: SheetConfigurationSource,
  configuration: Schema.NullOr(WebSheetConfiguration),
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
  updatedAtEpochMs: Schema.Int,
});
export type SheetConfigurationDraftSuccess = Schema.Schema.Type<
  typeof SheetConfigurationDraftSuccess
>;

export const SheetConfigurationRevisionSuccess = Schema.Struct({
  ...WorkspaceFields,
  revision: SheetConfigurationRevision,
});
export type SheetConfigurationRevisionSuccess = Schema.Schema.Type<
  typeof SheetConfigurationRevisionSuccess
>;

export const DiscordProfileUser = Schema.Struct({
  id: Schema.String,
  username: Schema.String,
  displayName: Schema.NullOr(Schema.String),
  avatar: Schema.NullOr(Schema.String),
});
export type DiscordProfileUser = Schema.Schema.Type<typeof DiscordProfileUser>;

export const DiscordProfileWorkspace = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  icon: Schema.NullOr(Schema.String),
  ownerId: Schema.String,
});
export type DiscordProfileWorkspace = Schema.Schema.Type<typeof DiscordProfileWorkspace>;

export const DiscordLoadProfileSuccess = Schema.Struct({
  user: DiscordProfileUser,
  guilds: Schema.Array(DiscordProfileWorkspace),
});
export type DiscordLoadProfileSuccess = Schema.Schema.Type<typeof DiscordLoadProfileSuccess>;

export const WorkspaceInput = Schema.Struct(WorkspaceFields);
export type WorkspaceInput = Schema.Schema.Type<typeof WorkspaceInput>;

export const DiscordChannel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.Int,
  parentId: Schema.NullOr(Schema.String),
  position: Schema.Int,
});
export type DiscordChannel = Schema.Schema.Type<typeof DiscordChannel>;

export const DiscordRole = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  position: Schema.Int,
  color: Schema.Int,
  managed: Schema.Boolean,
});
export type DiscordRole = Schema.Schema.Type<typeof DiscordRole>;

export const DiscordLoadWorkspaceChannelsSuccess = Schema.Array(DiscordChannel);
export type DiscordLoadWorkspaceChannelsSuccess = Schema.Schema.Type<
  typeof DiscordLoadWorkspaceChannelsSuccess
>;

export const DiscordLoadWorkspaceRolesSuccess = Schema.Array(DiscordRole);
export type DiscordLoadWorkspaceRolesSuccess = Schema.Schema.Type<
  typeof DiscordLoadWorkspaceRolesSuccess
>;

export const WorkspaceCapability = Schema.Literals([
  "member",
  "monitor",
  "manage",
  "participant",
  "app_owner",
]);
export type WorkspaceCapability = Schema.Schema.Type<typeof WorkspaceCapability>;

export const WorkspaceCapabilities = Schema.Struct({
  workspaceId: WorkspaceId,
  capabilities: Schema.Array(WorkspaceCapability),
});
export type WorkspaceCapabilities = Schema.Schema.Type<typeof WorkspaceCapabilities>;

export const PopulatedScheduleSummary = Schema.Struct({
  conversationName: Schema.String,
  day: Schema.Number,
  visible: Schema.Boolean,
  hour: Schema.NullOr(Schema.Number),
  // Optional while rolling out explicit break preservation. Older workflow
  // responses remain readable while new responses carry the source row state.
  break: Schema.optional(Schema.Boolean),
  playerNames: Schema.Array(Schema.String),
  // Optional while rolling out the identity-preserving schedule projection. Older workflow
  // responses remain readable, but new responses include null for ambiguous or unknown names.
  playerAccountIds: Schema.optional(Schema.Array(Schema.NullOr(Schema.String))),
  monitorName: Schema.NullOr(Schema.String),
  // Optional for compatibility with schedule responses produced before stable monitor identity.
  monitorAccountId: Schema.optional(Schema.String),
});
export type PopulatedScheduleSummary = Schema.Schema.Type<typeof PopulatedScheduleSummary>;

export const SchedulesLoadWorkspaceSuccess = Schema.Struct({
  eventConfig: Schema.Struct({
    startTimeEpochMs: Schema.Number,
    // Optional while older schedule workflow responses remain readable. New responses expose
    // the active source's established timing meaning or its workspace-wide compatibility projection.
    scheduleTimeReference: Schema.optional(ScheduleTimeReferenceMetadata),
  }),
  populatedSchedules: Schema.Array(PopulatedScheduleSummary),
});
export type SchedulesLoadWorkspaceSuccess = Schema.Schema.Type<
  typeof SchedulesLoadWorkspaceSuccess
>;

export const CheckinMessageSetGeneration = PositiveInt.pipe(
  Schema.brand("sheet-workflow-contracts/CheckinMessageSetGeneration"),
);
export type CheckinMessageSetGeneration = Schema.Schema.Type<typeof CheckinMessageSetGeneration>;

export const CheckinMessageRowVersion = PositiveInt.pipe(
  Schema.brand("sheet-workflow-contracts/CheckinMessageRowVersion"),
);
export type CheckinMessageRowVersion = Schema.Schema.Type<typeof CheckinMessageRowVersion>;

export const CheckinMessageExpectedVersion = NonNegativeInt.pipe(
  Schema.brand("sheet-workflow-contracts/CheckinMessageExpectedVersion"),
);
export type CheckinMessageExpectedVersion = Schema.Schema.Type<
  typeof CheckinMessageExpectedVersion
>;

export const CheckinMessageScheduleHour = NonNegativeInt.pipe(
  Schema.brand("sheet-workflow-contracts/CheckinMessageScheduleHour"),
);
export type CheckinMessageScheduleHour = Schema.Schema.Type<typeof CheckinMessageScheduleHour>;

export const CheckinMessageSetBinding = Schema.Struct({
  eventStartEpochMs: Schema.Int,
  messageSetGeneration: CheckinMessageSetGeneration,
});
export type CheckinMessageSetBinding = Schema.Schema.Type<typeof CheckinMessageSetBinding>;

export const HourlyCheckinMessage = Schema.Struct({
  hour: CheckinMessageScheduleHour,
  template: Schema.NullOr(Schema.String),
  version: CheckinMessageRowVersion,
});
export type HourlyCheckinMessage = Schema.Schema.Type<typeof HourlyCheckinMessage>;

const CheckinMessagesLoadByIdInput = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Identifier,
});
const CheckinMessagesLoadByNameInput = Schema.Struct({
  ...WorkspaceFields,
  conversationName: Identifier,
});

export const CheckinMessagesLoadInput = Schema.Union([
  CheckinMessagesLoadByIdInput,
  CheckinMessagesLoadByNameInput,
]);
export type CheckinMessagesLoadInput = Schema.Schema.Type<typeof CheckinMessagesLoadInput>;

export const CheckinMessagesLoadSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Identifier,
  conversationName: Schema.NullOr(Schema.String),
  binding: CheckinMessageSetBinding,
  messages: Schema.Array(HourlyCheckinMessage),
});
export type CheckinMessagesLoadSuccess = Schema.Schema.Type<typeof CheckinMessagesLoadSuccess>;

export const CheckinMessagesSaveInput = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Identifier,
  binding: CheckinMessageSetBinding,
  hour: CheckinMessageScheduleHour,
  template: Schema.NullOr(Schema.String),
  expectedVersion: CheckinMessageExpectedVersion,
  responseReference: Schema.optional(ResponseReference),
});
export type CheckinMessagesSaveInput = Schema.Schema.Type<typeof CheckinMessagesSaveInput>;

export const CheckinMessagesSaveSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Identifier,
  binding: CheckinMessageSetBinding,
  message: HourlyCheckinMessage,
});
export type CheckinMessagesSaveSuccess = Schema.Schema.Type<typeof CheckinMessagesSaveSuccess>;

export const NotificationPlatform = Identifier;
export type NotificationPlatform = Schema.Schema.Type<typeof NotificationPlatform>;

export const NotificationsLoadSupportedClientsInput = Schema.Struct({
  platform: NotificationPlatform,
});
export type NotificationsLoadSupportedClientsInput = Schema.Schema.Type<
  typeof NotificationsLoadSupportedClientsInput
>;

export const NotificationClient = Schema.Struct({
  platform: NotificationPlatform,
  clientId: Schema.String,
});
export type NotificationClient = Schema.Schema.Type<typeof NotificationClient>;

export const NotificationsLoadSupportedClientsSuccess = Schema.Array(NotificationClient);
export type NotificationsLoadSupportedClientsSuccess = Schema.Schema.Type<
  typeof NotificationsLoadSupportedClientsSuccess
>;

export const CheckinReview = Schema.Struct({
  room: Schema.String,
  runningConversationId: Identifier,
  checkinConversationId: Identifier,
  hour: Schema.Number,
  roster: Schema.String,
});
export type CheckinReview = typeof CheckinReview.Type;

export const CheckinsOpenInput = Schema.Struct({
  reviewed: Schema.optional(CheckinReview),
  ...WorkspaceFields,
  responseReference: Schema.optional(ResponseReference),
  conversationId: Schema.optional(Schema.String),
  conversationName: Schema.optional(Schema.String),
  hour: Schema.optional(Schema.Number),
  template: Schema.optional(Schema.String),
});
export type CheckinsOpenInput = Schema.Schema.Type<typeof CheckinsOpenInput>;

export const CheckinsOpenSuccess = Schema.Struct({
  hour: Schema.Number,
  runningConversationId: Schema.String,
  checkinConversationId: Schema.String,
  checkinMessageId: Schema.NullOr(Schema.String),
  primaryMessageId: Schema.String,
  tentativeRoomOrderMessageId: Schema.NullOr(Schema.String),
  ...DeliveryEvidenceFields,
});
export type CheckinsOpenSuccess = Schema.Schema.Type<typeof CheckinsOpenSuccess>;

export const autoCheckinTestHour = 1;

export const CheckinsTestAutoInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  anchorConversationId: Schema.String,
  // Previously queued tests have no review snapshot.
  reviewedRoutes: Schema.optional(
    Schema.Array(
      Schema.Struct({
        conversationName: Schema.String,
        runningConversationId: Schema.String,
        checkinConversationId: Schema.String,
        monitorConversationId: Schema.String,
      }),
    ),
  ),
  hour: Schema.optional(Schema.Int),
});
export type CheckinsTestAutoInput = Schema.Schema.Type<typeof CheckinsTestAutoInput>;

export const CheckinsTestAutoConversationResult = Schema.Struct({
  conversationName: Schema.String,
  runningConversationId: Schema.NullOr(Schema.String),
  checkinConversationId: Schema.NullOr(Schema.String),
  hour: Schema.Number,
  status: Schema.Literals(["sent", "skipped", "failed"]),
  error: Schema.NullOr(Schema.String),
});
export type CheckinsTestAutoConversationResult = Schema.Schema.Type<
  typeof CheckinsTestAutoConversationResult
>;

export const CheckinsTestAutoSuccess = Schema.Struct({
  ...WorkspaceFields,
  hour: Schema.Number,
  conversationCount: Schema.Number,
  sentCount: Schema.Number,
  skippedCount: Schema.Number,
  failedCount: Schema.Number,
  conversations: Schema.Array(CheckinsTestAutoConversationResult),
  ...DeliveryEvidenceFields,
});
export type CheckinsTestAutoSuccess = Schema.Schema.Type<typeof CheckinsTestAutoSuccess>;

export const CheckinsRespondInput = Schema.Struct({
  ...ResponseFields,
  messageId: Schema.String,
});
export type CheckinsRespondInput = Schema.Schema.Type<typeof CheckinsRespondInput>;

export const CheckinsRespondSuccess = Schema.Struct({
  messageId: Schema.String,
  messageConversationId: Schema.String,
  checkedInMemberId: Schema.String,
  ...DeliveryEvidenceFields,
});
export type CheckinsRespondSuccess = Schema.Schema.Type<typeof CheckinsRespondSuccess>;

export const RoomOrdersCreateInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  conversationId: Schema.optional(Schema.String),
  conversationName: Schema.optional(Schema.String),
  hour: Schema.optional(Schema.Number),
  healNeeded: Schema.optional(Schema.Number),
});
export type RoomOrdersCreateInput = Schema.Schema.Type<typeof RoomOrdersCreateInput>;

export const RoomOrdersCreateSuccess = Schema.Struct({
  messageId: Schema.String,
  messageConversationId: Schema.String,
  hour: Schema.Number,
  runningConversationId: Schema.String,
  rank: Schema.Number,
  ...DeliveryEvidenceFields,
});
export type RoomOrdersCreateSuccess = Schema.Schema.Type<typeof RoomOrdersCreateSuccess>;

const RoomOrderMessageFields = {
  ...WorkspaceFields,
  ...ResponseFields,
  messageId: Schema.String,
  messageConversationId: Schema.String,
  messageContent: Schema.optional(Schema.NullOr(Schema.String)),
} as const;

export const RoomOrdersNavigateInput = Schema.Struct({
  ...RoomOrderMessageFields,
  direction: Schema.Literals(["previous", "next"]),
});
export type RoomOrdersNavigateInput = Schema.Schema.Type<typeof RoomOrdersNavigateInput>;

export const RoomOrdersSendInput = Schema.Struct(RoomOrderMessageFields);
export type RoomOrdersSendInput = Schema.Schema.Type<typeof RoomOrdersSendInput>;

export const RoomOrdersPinTentativeInput = Schema.Struct(RoomOrderMessageFields);
export type RoomOrdersPinTentativeInput = Schema.Schema.Type<typeof RoomOrdersPinTentativeInput>;

export const RoomOrderOperationSuccess = Schema.Struct({
  messageId: Schema.String,
  messageConversationId: Schema.String,
  status: Schema.Literals(["updated", "sent", "pinned", "partial", "denied", "failed"]),
  detail: Schema.NullOr(Schema.String),
  ...DeliveryEvidenceFields,
});
export type RoomOrderOperationSuccess = Schema.Schema.Type<typeof RoomOrderOperationSuccess>;

export const SlotListMessageType = Schema.Literals(["persistent", "ephemeral"]);
export type SlotListMessageType = Schema.Schema.Type<typeof SlotListMessageType>;

export const SlotsDeliverListInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  day: Schema.Number,
  messageType: SlotListMessageType,
});
export type SlotsDeliverListInput = Schema.Schema.Type<typeof SlotsDeliverListInput>;

export const SlotsDeliverListSuccess = Schema.Struct({
  ...WorkspaceFields,
  day: Schema.Number,
  messageType: SlotListMessageType,
  ...DeliveryEvidenceFields,
});
export type SlotsDeliverListSuccess = Schema.Schema.Type<typeof SlotsDeliverListSuccess>;

export const SlotsPublishButtonInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  conversationId: Schema.String,
  day: Schema.Number,
});
export type SlotsPublishButtonInput = Schema.Schema.Type<typeof SlotsPublishButtonInput>;

export const SlotsPublishButtonSuccess = Schema.Struct({
  messageId: Schema.String,
  messageConversationId: Schema.String,
  day: Schema.Number,
  ...DeliveryEvidenceFields,
});
export type SlotsPublishButtonSuccess = Schema.Schema.Type<typeof SlotsPublishButtonSuccess>;

export const SlotsRemoveButtonInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  conversationId: Schema.String,
});
export type SlotsRemoveButtonInput = Schema.Schema.Type<typeof SlotsRemoveButtonInput>;

export const SlotsRemoveButtonSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Schema.String,
  status: Schema.Literals(["removed", "skipped"]),
  messageId: Schema.NullOr(Schema.String),
  ...DeliveryEvidenceFields,
});
export type SlotsRemoveButtonSuccess = Schema.Schema.Type<typeof SlotsRemoveButtonSuccess>;

export const SlotsRefreshButtonInput = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Schema.String,
  triggerMessageId: Schema.String,
});
export type SlotsRefreshButtonInput = Schema.Schema.Type<typeof SlotsRefreshButtonInput>;

export const SlotsRefreshButtonSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Schema.String,
  status: Schema.Literals(["refreshed", "skipped"]),
  messageId: Schema.NullOr(Schema.String),
  day: Schema.NullOr(Schema.Number),
  ...DeliveryEvidenceFields,
});
export type SlotsRefreshButtonSuccess = Schema.Schema.Type<typeof SlotsRefreshButtonSuccess>;

export const SlotsOpenInput = Schema.Struct({
  ...ResponseFields,
  messageId: Schema.String,
});
export type SlotsOpenInput = Schema.Schema.Type<typeof SlotsOpenInput>;

export const SlotsOpenSuccess = Schema.Struct({
  messageId: Schema.String,
  ...WorkspaceFields,
  day: Schema.Number,
  ...DeliveryEvidenceFields,
});
export type SlotsOpenSuccess = Schema.Schema.Type<typeof SlotsOpenSuccess>;

export const KickReview = Schema.Struct({
  room: Schema.NullOr(Schema.String),
  hour: Schema.Number,
  roleId: Schema.NullOr(Schema.String),
  scheduledMemberIds: Schema.Array(Schema.String),
  memberIds: Schema.Array(Schema.String),
});
export type KickReview = typeof KickReview.Type;

// Persisted v1 identity shared by the workflow writer and private status lookup.
// A retry always uses the original invocation, even after a workflow upgrade.
export const makeMemberKickRemovalDeliveryKey = (
  invocationId: typeof InvocationId.Type,
  memberId: string,
) =>
  Schema.decodeUnknownSync(DeliveryKey)(
    `members.kick:1:${invocationId}:remove-member-role:${memberId}`,
  );

export const KickRecovery = Schema.Struct({
  // Absolute preview deadline in epoch milliseconds. Never reused for confirmed removals.
  receiptDeadline: Schema.optional(Schema.Int),
  invocationId: InvocationId,
  memberIds: Schema.Array(Schema.String),
});
export type KickRecovery = typeof KickRecovery.Type;
export const KickReport = Schema.Struct({
  workspaceId: WorkspaceId,
  conversationId: Schema.String,
  reviewed: KickReview,
  hour: Schema.optional(Schema.Number),
  removedMemberIds: Schema.Array(Schema.String),
  failedMemberIds: Schema.Array(Schema.String),
  uncertainMemberIds: Schema.Array(Schema.String),
});
export type KickReport = typeof KickReport.Type;
export const formatKickReport = (
  report: KickReport,
  number: string,
  scope: "request" | "retry" = "request",
) => {
  const groups = [
    ["Succeeded", report.removedMemberIds],
    ["Failed", report.failedMemberIds],
    ["Uncertain", report.uncertainMemberIds],
  ] as const;
  const nextStep = () => {
    if (scope === "retry")
      return `Check /requests number:${number} for all removals, including any skipped by this retry.`;
    return report.failedMemberIds.length + report.uncertainMemberIds.length === 0
      ? "All removals confirmed."
      : `Use /kick retry:${number} in the same room to check outstanding removals before confirming again.`;
  };
  const summary = (details: boolean) =>
    [
      `${scope === "retry" ? "Retry for lockdown request" : "Lockdown request"} #${number} · <#${report.conversationId}> · hour ${report.reviewed.hour}`,
      ...groups.map(
        ([label, ids]) =>
          label +
          " (" +
          ids.length +
          ")" +
          (details ? " " + ids.map((id) => "<@" + id + ">").join(" ") : ""),
      ),
      nextStep(),
    ].join("\n");
  const full = summary(true);
  return full.length <= 1900 ? full : summary(false);
};
export const MembersKickInput = Schema.Struct({
  requestNumber: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{1,20}$/))),
  recovery: Schema.optional(KickRecovery),
  preview: Schema.optional(Schema.Boolean),
  reviewed: Schema.optional(KickReview),
  ...WorkspaceFields,
  responseReference: Schema.optional(ResponseReference),
  conversationId: Schema.optional(Schema.String),
  conversationName: Schema.optional(Schema.String),
  hour: Schema.optional(Schema.Number),
});
export type MembersKickInput = Schema.Schema.Type<typeof MembersKickInput>;

export const MembersKickSuccess = Schema.Struct({
  review: Schema.optional(KickReview),
  ...WorkspaceFields,
  runningConversationId: Schema.String,
  hour: Schema.Number,
  roleId: Schema.NullOr(Schema.String),
  removedMemberIds: Schema.Array(Schema.String),
  status: Schema.Literals(["removed", "empty", "tooEarly", "missingRole"]),
  ...DeliveryEvidenceFields,
});
export type MembersKickSuccess = Schema.Schema.Type<typeof MembersKickSuccess>;

export const PreferenceKind = Schema.Literals(["checkin", "monitor"]);
export type PreferenceKind = Schema.Schema.Type<typeof PreferenceKind>;

export const PreferencesDeliverStatusInput = Schema.Struct({
  ...ResponseFields,
  kind: PreferenceKind,
  platform: Schema.optional(NotificationPlatform),
});
export type PreferencesDeliverStatusInput = Schema.Schema.Type<
  typeof PreferencesDeliverStatusInput
>;

export const PreferencesUpdateAndDeliverInput = Schema.Struct({
  ...ResponseFields,
  platform: NotificationPlatform,
  checkinDmEnabled: Schema.optional(Schema.Boolean),
  monitorDmEnabled: Schema.optional(Schema.Boolean),
  defaultClientId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PreferencesUpdateAndDeliverInput = Schema.Schema.Type<
  typeof PreferencesUpdateAndDeliverInput
>;

export const PreferencesDeliverySuccess = Schema.Struct({
  platform: NotificationPlatform,
  checkinDmEnabled: Schema.Boolean,
  monitorDmEnabled: Schema.Boolean,
  defaultClientId: Schema.NullOr(Schema.String),
  ...DeliveryEvidenceFields,
});
export type PreferencesDeliverySuccess = Schema.Schema.Type<typeof PreferencesDeliverySuccess>;

export const WorkspacesDeliverConfigInput = Schema.Struct({
  inspectChannel: Schema.optional(ServerChannelDestination),
  ...WorkspaceFields,
  ...ResponseFields,
});
export type WorkspacesDeliverConfigInput = Schema.Schema.Type<typeof WorkspacesDeliverConfigInput>;

export const WorkspaceConfigDeliverySuccess = Schema.Struct({
  ...WorkspaceFields,
  monitorRoleCount: Schema.Number,
  ...DeliveryEvidenceFields,
});
export type WorkspaceConfigDeliverySuccess = Schema.Schema.Type<
  typeof WorkspaceConfigDeliverySuccess
>;

export const WorkspacesUpdateConfigAndDeliverInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  patch: Schema.Struct({
    spreadsheetId: Schema.optional(Schema.NullOr(SpreadsheetId)),
    autoCheckin: Schema.optional(Schema.Boolean),
    monitorConversationId: Schema.optional(Schema.NullOr(Schema.String)),
    announcementConversationId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
export type WorkspacesUpdateConfigAndDeliverInput = Schema.Schema.Type<
  typeof WorkspacesUpdateConfigAndDeliverInput
>;

export const WorkspacesSetMonitorRoleAndDeliverInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  roleId: Schema.String,
  enabled: Schema.Boolean,
});
export type WorkspacesSetMonitorRoleAndDeliverInput = Schema.Schema.Type<
  typeof WorkspacesSetMonitorRoleAndDeliverInput
>;

export const MonitorRoleDeliverySuccess = Schema.Struct({
  ...WorkspaceFields,
  roleId: Schema.String,
  enabled: Schema.Boolean,
  ...DeliveryEvidenceFields,
});
export type MonitorRoleDeliverySuccess = Schema.Schema.Type<typeof MonitorRoleDeliverySuccess>;

export const WorkspacesDeliverWelcomeInput = Schema.Struct({
  ...WorkspaceFields,
  workspaceName: Schema.String,
  joinedAt: Schema.DateFromString,
  systemConversationId: Schema.optional(Schema.String),
});
export type WorkspacesDeliverWelcomeInput = Schema.Schema.Type<
  typeof WorkspacesDeliverWelcomeInput
>;

export const WorkspacesDeliverWelcomeSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Schema.String,
  messageId: Schema.String,
  ...DeliveryEvidenceFields,
});
export type WorkspacesDeliverWelcomeSuccess = Schema.Schema.Type<
  typeof WorkspacesDeliverWelcomeSuccess
>;

export const FeatureFlagName = Identifier;
export type FeatureFlagName = Schema.Schema.Type<typeof FeatureFlagName>;

export const WorkspacesFeatureFlagsSetAndDeliverInput = Schema.Struct({
  ...WorkspaceFields,
  responseReference: Schema.optional(ResponseReference),
  flagName: FeatureFlagName,
  enabled: Schema.Boolean,
  // Null means no sendable channel. Legacy executions without a review also fail closed.
  reviewedConversationId: Schema.optional(Schema.NullOr(Identifier)),
  systemConversationId: Schema.optional(Schema.String),
});
export type WorkspacesFeatureFlagsSetAndDeliverInput = Schema.Schema.Type<
  typeof WorkspacesFeatureFlagsSetAndDeliverInput
>;

export const WorkspacesFeatureFlagsSetAndDeliverSuccess = Schema.Struct({
  ...WorkspaceFields,
  flagName: FeatureFlagName,
  enabled: Schema.Boolean,
  announcementConversationId: Schema.NullOr(Schema.String),
  announcementMessageId: Schema.NullOr(Schema.String),
  ...DeliveryEvidenceFields,
});
export type WorkspacesFeatureFlagsSetAndDeliverSuccess = Schema.Schema.Type<
  typeof WorkspacesFeatureFlagsSetAndDeliverSuccess
>;

export const ConversationsDeliverConfigInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  expectedRoom: Schema.optional(RoomAssignment),
  conversationId: Schema.String,
});
export type ConversationsDeliverConfigInput = Schema.Schema.Type<
  typeof ConversationsDeliverConfigInput
>;

export const ConversationConfigDeliverySuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Schema.String,
  ...DeliveryEvidenceFields,
});
export type ConversationConfigDeliverySuccess = Schema.Schema.Type<
  typeof ConversationConfigDeliverySuccess
>;

export const ConversationsUpdateConfigAndDeliverInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  expectedRoom: Schema.optional(Schema.NullOr(RoomAssignment)),
  conversationId: Schema.String,
  patch: Schema.Struct({
    running: Schema.optional(Schema.NullOr(Schema.Boolean)),
    name: Schema.optional(Schema.NullOr(Schema.String)),
    roleId: Schema.optional(Schema.NullOr(Schema.String)),
    checkinConversationId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
export type ConversationsUpdateConfigAndDeliverInput = Schema.Schema.Type<
  typeof ConversationsUpdateConfigAndDeliverInput
>;

export const ConversationsSetLockdownInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  conversationId: Schema.String,
  enabled: Schema.Boolean,
});
export type ConversationsSetLockdownInput = Schema.Schema.Type<
  typeof ConversationsSetLockdownInput
>;

export const ConversationsSetLockdownSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationId: Schema.String,
  enabled: Schema.Boolean,
  ...DeliveryEvidenceFields,
});
export type ConversationsSetLockdownSuccess = Schema.Schema.Type<
  typeof ConversationsSetLockdownSuccess
>;

export const TeamsDeliverListInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  targetUserId: Schema.String,
  targetUsername: Schema.String,
});
export type TeamsDeliverListInput = Schema.Schema.Type<typeof TeamsDeliverListInput>;

export const TeamsDeliverListSuccess = Schema.Struct({
  ...WorkspaceFields,
  targetUserId: Schema.String,
  teamCount: Schema.Number,
  ...DeliveryEvidenceFields,
});
export type TeamsDeliverListSuccess = Schema.Schema.Type<typeof TeamsDeliverListSuccess>;

export const SchedulesDeliverUserScheduleInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  day: Schema.Number,
  targetUserId: Schema.String,
  targetUsername: Schema.String,
});
export type SchedulesDeliverUserScheduleInput = Schema.Schema.Type<
  typeof SchedulesDeliverUserScheduleInput
>;

export const SchedulesDeliverUserScheduleSuccess = Schema.Struct({
  ...WorkspaceFields,
  day: Schema.Number,
  targetUserId: Schema.String,
  invisible: Schema.Boolean,
  ...DeliveryEvidenceFields,
});
export type SchedulesDeliverUserScheduleSuccess = Schema.Schema.Type<
  typeof SchedulesDeliverUserScheduleSuccess
>;

const ScheduleHour = Schema.Int;
export const ScheduleRoomQuery = Schema.Union([
  Schema.Struct({ day: Schema.Number }),
  Schema.Struct({ startHour: ScheduleHour, finishHour: ScheduleHour }).check(
    Schema.makeFilter(({ startHour, finishHour }) =>
      startHour <= finishHour ? undefined : "Invalid hour range",
    ),
  ),
]);
export const SchedulesLoadRoomsInput = Schema.Struct({
  ...WorkspaceFields,
  query: Schema.Union([
    ScheduleRoomQuery,
    Schema.Struct({
      runningConversationId: Identifier,
      hour: Schema.optional(Schema.Number),
    }),
  ]),
});
export type SchedulesLoadRoomsInput = typeof SchedulesLoadRoomsInput.Type;
export const SchedulesLoadRoomsSuccess = Schema.Struct({
  checkin: Schema.optional(CheckinReview),
  ...WorkspaceFields,
  rooms: Schema.Array(Schema.NonEmptyString),
});

export const SchedulesDeliverChannelFillersInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  conversationName: Schema.Trimmed.check(Schema.isNonEmpty()),
  startHour: ScheduleHour,
  finishHour: ScheduleHour,
}).check(
  Schema.makeFilter(({ finishHour, startHour }) =>
    startHour <= finishHour
      ? undefined
      : "The start hour must be less than or equal to the finish hour",
  ),
);
export type SchedulesDeliverChannelFillersInput = Schema.Schema.Type<
  typeof SchedulesDeliverChannelFillersInput
>;

export const SchedulesDeliverChannelFillersSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationName: Schema.String,
  startHour: ScheduleHour,
  finishHour: ScheduleHour,
  fillerCount: Schema.Int,
  ...DeliveryEvidenceFields,
});
export type SchedulesDeliverChannelFillersSuccess = Schema.Schema.Type<
  typeof SchedulesDeliverChannelFillersSuccess
>;

export const ScreenshotsCaptureAndDeliverInput = Schema.Struct({
  ...WorkspaceFields,
  ...ResponseFields,
  conversationName: Schema.String,
  day: Schema.Number,
});
export type ScreenshotsCaptureAndDeliverInput = Schema.Schema.Type<
  typeof ScreenshotsCaptureAndDeliverInput
>;

export const ScreenshotsCaptureAndDeliverSuccess = Schema.Struct({
  ...WorkspaceFields,
  conversationName: Schema.String,
  day: Schema.Number,
  byteLength: Schema.Number,
  ...DeliveryEvidenceFields,
});
export type ScreenshotsCaptureAndDeliverSuccess = Schema.Schema.Type<
  typeof ScreenshotsCaptureAndDeliverSuccess
>;

export const ServicesDeliverStatusInput = Schema.Struct(ResponseFields);
export type ServicesDeliverStatusInput = Schema.Schema.Type<typeof ServicesDeliverStatusInput>;

export const ServiceDisposition = Schema.Struct({
  service: Schema.String,
  status: Schema.Literals(["ok", "down"]),
});
export type ServiceDisposition = Schema.Schema.Type<typeof ServiceDisposition>;

export const ServicesDeliverStatusSuccess = Schema.Struct({
  overallStatus: Schema.Literals(["ok", "degraded"]),
  okCount: Schema.Number,
  downCount: Schema.Number,
  services: Schema.Array(ServiceDisposition),
  ...DeliveryEvidenceFields,
});
export type ServicesDeliverStatusSuccess = Schema.Schema.Type<typeof ServicesDeliverStatusSuccess>;

export const TeamSubmissionsProcessInput = Schema.Struct({
  sourceMessage: MessageRef,
  authorId: Schema.String,
  authorDisplayName: Schema.String,
  content: Schema.String,
  editedAt: Schema.optional(Schema.NullOr(Schema.DateFromString)),
});
export type TeamSubmissionsProcessInput = Schema.Schema.Type<typeof TeamSubmissionsProcessInput>;

export const TeamSubmissionsProcessSuccess = Schema.Struct({
  sourceMessage: MessageRef,
  confirmationMessage: Schema.NullOr(MessageRef),
  parsedTeamCount: Schema.Number,
  skippedTeamCount: Schema.Number,
  status: TeamSubmissionStatus,
  ...DeliveryEvidenceFields,
});
export type TeamSubmissionsProcessSuccess = Schema.Schema.Type<
  typeof TeamSubmissionsProcessSuccess
>;

export const TeamSubmissionDecision = Schema.Literals(["confirm", "reject"]);
export type TeamSubmissionDecision = Schema.Schema.Type<typeof TeamSubmissionDecision>;

export const TeamSubmissionsDecideInput = Schema.Struct({
  ...ResponseFields,
  sourceMessage: MessageRef,
  confirmationMessage: MessageRef,
  decision: TeamSubmissionDecision,
});
export type TeamSubmissionsDecideInput = Schema.Schema.Type<typeof TeamSubmissionsDecideInput>;

export const TeamSubmissionsDecideSuccess = Schema.Struct({
  sourceMessage: MessageRef,
  status: Schema.Literals(["confirmed", "rejected", "rollbackFailed"]),
  ...DeliveryEvidenceFields,
});
export type TeamSubmissionsDecideSuccess = Schema.Schema.Type<typeof TeamSubmissionsDecideSuccess>;

export const Announcement = Schema.Struct({
  id: Schema.String,
  publishedAt: Schema.DateFromString,
  title: Schema.String,
  description: Schema.String,
  color: Schema.optional(Schema.Number),
});
export type Announcement = Schema.Schema.Type<typeof Announcement>;

export const AnnouncementsDeliverUpdateInput = Schema.Struct({
  ...WorkspaceFields,
  workspaceName: Schema.String,
  joinedAt: Schema.DateFromString,
  systemConversationId: Schema.optional(Schema.String),
  announcement: Announcement,
});
export type AnnouncementsDeliverUpdateInput = Schema.Schema.Type<
  typeof AnnouncementsDeliverUpdateInput
>;

export const AnnouncementsDeliverUpdateSuccess = Schema.Struct({
  ...WorkspaceFields,
  announcementId: Schema.String,
  status: Schema.Literals([
    "sent",
    "skipped_not_gated",
    "skipped_already_claimed",
    "skipped_already_delivered",
  ]),
  announcementConversationId: Schema.NullOr(Schema.String),
  announcementMessageId: Schema.NullOr(Schema.String),
  ...DeliveryEvidenceFields,
});
export type AnnouncementsDeliverUpdateSuccess = Schema.Schema.Type<
  typeof AnnouncementsDeliverUpdateSuccess
>;

export const CalculationConfig = Schema.Struct({
  cc: Schema.Boolean,
  considerEnc: Schema.Boolean,
  healNeeded: Schema.Number,
});
export type CalculationConfig = Schema.Schema.Type<typeof CalculationConfig>;

export const CalculationPlayer = Schema.Struct({
  name: Schema.String,
  encable: Schema.Boolean,
});
export type CalculationPlayer = Schema.Schema.Type<typeof CalculationPlayer>;

export const CalculationFixedTeam = Schema.Struct({
  name: Schema.String,
  heal: Schema.Boolean,
});
export type CalculationFixedTeam = Schema.Schema.Type<typeof CalculationFixedTeam>;

export const CalculationsRecalculateSheetInput = Schema.Struct({
  spreadsheetId: SpreadsheetId,
  sheetRef: SheetReference,
  hour: Schema.Number,
  config: CalculationConfig,
  players: Schema.Array(CalculationPlayer).check(Schema.isLengthBetween(5, 5)),
  fixedTeams: Schema.Array(CalculationFixedTeam),
});
export type CalculationsRecalculateSheetInput = Schema.Schema.Type<
  typeof CalculationsRecalculateSheetInput
>;

export const CalculationsRecalculateSheetSuccess = Schema.Struct({
  spreadsheetId: SpreadsheetId,
  sheetRef: SheetReference,
  hour: Schema.Number,
  outputRange: Schema.String,
  roomCount: Schema.Number,
});
export type CalculationsRecalculateSheetSuccess = Schema.Schema.Type<
  typeof CalculationsRecalculateSheetSuccess
>;
