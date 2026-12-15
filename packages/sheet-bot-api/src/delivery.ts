import { Schema } from "effect";
import {
  BotOutboundMessage,
  BotSemanticFileBinding,
  maximumBotFileEvidenceByteLength,
  maximumBotFileEvidenceTextLength,
  maximumBotOutboundFileCount,
} from "./message";
import {
  ConversationRef,
  ClientUserRef,
  DeliveryKey,
  MessageRef,
  ResponseReference,
  WorkspaceRef,
} from "./references";

export const BotDeliveryOperation = Schema.Literals([
  "respond",
  "sendMessage",
  "sendDirectMessage",
  "editMessage",
  "deleteMessage",
  "setMessagePinned",
  "setMessageReaction",
  "setMemberRole",
  "replaceConversationPermissionOverwrites",
]);
export type BotDeliveryOperation = Schema.Schema.Type<typeof BotDeliveryOperation>;

export const CheckinsOpenActionIdentity = Schema.Literals([
  "resolve-context",
  "deliver-checkin",
  "finalize-checkin",
  "deliver-primary",
  "finalize-primary",
  "deliver-participant-dm",
  "deliver-monitor-dm",
  "deliver-tentative-room-order",
  "cleanup-checkin",
  "cleanup-tentative-room-order",
]);
export type CheckinsOpenActionIdentity = Schema.Schema.Type<typeof CheckinsOpenActionIdentity>;

export const CheckinsOpenDeliveryActionIdentity = Schema.Literals([
  "deliver-checkin",
  "finalize-checkin",
  "deliver-primary",
  "finalize-primary",
  "deliver-participant-dm",
  "deliver-monitor-dm",
  "deliver-tentative-room-order",
  "cleanup-checkin",
  "cleanup-tentative-room-order",
]);
export type CheckinsOpenDeliveryActionIdentity = Schema.Schema.Type<
  typeof CheckinsOpenDeliveryActionIdentity
>;

export const checkinsOpenDeliveryKeyScope = Object.freeze({
  contractIdentity: "checkins.open",
  workflowDefinitionVersion: "1",
  actionVersion: "1",
  actions: CheckinsOpenDeliveryActionIdentity.literals,
});

export const servicesDeliverStatusDeliveryKeyScope = Object.freeze({
  contractIdentity: "services.deliverStatus",
  workflowDefinitionVersion: "1",
  actionIdentity: "deliver-service-status",
});

export const checkinsOpenDeliveryKeyPrefix = (
  workflowExecutionId: string,
  actionIdentity: CheckinsOpenActionIdentity,
) =>
  [
    checkinsOpenDeliveryKeyScope.contractIdentity,
    checkinsOpenDeliveryKeyScope.workflowDefinitionVersion,
    actionIdentity,
    checkinsOpenDeliveryKeyScope.actionVersion,
    workflowExecutionId,
  ].join(":");

export const makeCheckinsOpenDeliveryKey = (
  workflowExecutionId: string,
  actionIdentity: CheckinsOpenDeliveryActionIdentity,
): typeof DeliveryKey.Type =>
  Schema.decodeUnknownSync(DeliveryKey)(
    checkinsOpenDeliveryKeyPrefix(workflowExecutionId, actionIdentity),
  );

export const makeServicesDeliverStatusDeliveryKey = (
  workflowExecutionId: string,
): typeof DeliveryKey.Type =>
  Schema.decodeUnknownSync(DeliveryKey)(
    `${servicesDeliverStatusDeliveryKeyScope.contractIdentity}:${servicesDeliverStatusDeliveryKeyScope.workflowDefinitionVersion}:${workflowExecutionId}:${servicesDeliverStatusDeliveryKeyScope.actionIdentity}`,
  );

/** A single read-only inspection request is deliberately bounded. */
export const maximumDeliveryCohortInspectionSize = 500;
export const botDeliveryRecordRetentionSeconds = 60 * 60 * 24 * 30;

const Sha256Digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/));
const WorkflowExecutionId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
);

export const ServicesDeliverStatusCohortInspectionRequest = Schema.Struct({
  scope: Schema.Literal("services.deliverStatus"),
  cohortIdSha256: Sha256Digest,
  sourceRevisionSha256: Sha256Digest,
  manifestDigestSha256: Sha256Digest,
  cohortStartAtEpochMs: Schema.Number,
  acceptedAtCutoffEpochMs: Schema.Number,
  workflowExecutionIds: Schema.Array(WorkflowExecutionId)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(maximumDeliveryCohortInspectionSize)),
});
export type ServicesDeliverStatusCohortInspectionRequest = Schema.Schema.Type<
  typeof ServicesDeliverStatusCohortInspectionRequest
>;

export const DeliveryCohortInspectionOutcome = Schema.Literals([
  "confirmed",
  "unresolved",
  "retryable",
  "notFound",
  "receiptMismatch",
]);
export type DeliveryCohortInspectionOutcome = Schema.Schema.Type<
  typeof DeliveryCohortInspectionOutcome
>;

/** Internal correlation uses a digest so callers never receive a raw Delivery Key. */
export const DeliveryCohortInspectionItem = Schema.Struct({
  workflowExecutionIdSha256: Sha256Digest,
  deliveryKeyDigest: Sha256Digest,
  outcome: DeliveryCohortInspectionOutcome,
  operation: Schema.optional(BotDeliveryOperation),
  receiptMatchesKey: Schema.Boolean,
});
export type DeliveryCohortInspectionItem = Schema.Schema.Type<typeof DeliveryCohortInspectionItem>;

export const DeliveryCohortInspectionResponse = Schema.Struct({
  scope: Schema.Literal("services.deliverStatus"),
  cohortIdSha256: Sha256Digest,
  workflowExecutionSetSha256: Sha256Digest,
  observedAtEpochMs: Schema.Number,
  retentionStartAtEpochMs: Schema.Number,
  requestedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  inspectedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  items: Schema.Array(DeliveryCohortInspectionItem).check(
    Schema.isMaxLength(maximumDeliveryCohortInspectionSize),
  ),
});
export type DeliveryCohortInspectionResponse = Schema.Schema.Type<
  typeof DeliveryCohortInspectionResponse
>;
const CheckinsOpenExecutionId = WorkflowExecutionId;

/**
 * An authenticated operator's read-only cutover snapshot attestation. The snapshot digest,
 * completeness claim, observation time, release pair, and cutoff are included in the cohort ID.
 * The caller must retain the source snapshot whose digest is supplied here.
 */
export const CheckinsOpenCohortFence = Schema.Struct({
  scope: Schema.Literal("checkins.open"),
  cohortIdSha256: Sha256Digest,
  cohortStartAtEpochMs: Schema.Number,
  acceptedAtCutoffEpochMs: Schema.Number,
  legacySourceRevisionSha256: Sha256Digest,
  legacyManifestDigestSha256: Sha256Digest,
  boundSourceRevisionSha256: Sha256Digest,
  boundManifestDigestSha256: Sha256Digest,
  operatorSnapshotSha256: Sha256Digest,
  operatorSnapshotComplete: Schema.Boolean,
  operatorSnapshotObservedAtEpochMs: Schema.Number,
});
export type CheckinsOpenCohortFence = Schema.Schema.Type<typeof CheckinsOpenCohortFence>;

export const WorkflowReceiptBindingSha256 = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{43}$/),
);

export const CheckinsOpenRequiredDeliveryReceipt = Schema.Struct({
  workflowExecutionId: CheckinsOpenExecutionId,
  actionIdentity: CheckinsOpenDeliveryActionIdentity,
  deliveryKey: DeliveryKey,
  operation: BotDeliveryOperation,
  receiptSha256: Sha256Digest,
  workflowReceiptBindingSha256: Schema.optional(WorkflowReceiptBindingSha256),
});
export type CheckinsOpenRequiredDeliveryReceipt = Schema.Schema.Type<
  typeof CheckinsOpenRequiredDeliveryReceipt
>;

export const CheckinsOpenCohortInspectionRequest = Schema.Struct({
  fence: CheckinsOpenCohortFence,
  workflowExecutionIds: Schema.Array(CheckinsOpenExecutionId)
    .check(Schema.isMinLength(1))
    .check(Schema.isMaxLength(250)),
  requiredReceipts: Schema.Array(CheckinsOpenRequiredDeliveryReceipt).check(
    Schema.isMaxLength(5_000),
  ),
});
export type CheckinsOpenCohortInspectionRequest = Schema.Schema.Type<
  typeof CheckinsOpenCohortInspectionRequest
>;

export const CheckinsOpenCohortDeliveryOutcome = Schema.Literals([
  "confirmed",
  "unresolved",
  "retryable",
  "notFound",
  "receiptMismatch",
  "unavailable",
]);
export type CheckinsOpenCohortDeliveryOutcome = Schema.Schema.Type<
  typeof CheckinsOpenCohortDeliveryOutcome
>;

const reconciledDeliveryOutcome = {
  unresolved: "unresolved",
  safeRetry: "retryable",
  notFound: "notFound",
} as const;

export const checkinsOpenDeliveryOutcomeFromInspection = (
  outcome: "confirmed" | "unresolved" | "safeRetry" | "notFound",
  receiptMatchesKey: boolean,
): Exclude<typeof CheckinsOpenCohortDeliveryOutcome.Type, "unavailable"> => {
  if (outcome === "confirmed") return receiptMatchesKey ? "confirmed" : "receiptMismatch";
  return reconciledDeliveryOutcome[outcome];
};

export const CheckinsOpenCohortInspectionItem = Schema.Struct({
  workflowExecutionIdSha256: Sha256Digest,
  actionIdentity: CheckinsOpenDeliveryActionIdentity,
  deliveryKeySha256: Sha256Digest,
  outcome: CheckinsOpenCohortDeliveryOutcome,
  operation: Schema.optional(BotDeliveryOperation),
  receiptMatchesKey: Schema.Boolean,
  workflowReceiptMatches: Schema.Boolean,
  workflowReceiptBindingRecorded: Schema.Boolean,
  workflowReceiptBindingMatches: Schema.Boolean,
});
export type CheckinsOpenCohortInspectionItem = Schema.Schema.Type<
  typeof CheckinsOpenCohortInspectionItem
>;

export const CheckinsOpenCohortInspectionResponse = Schema.Struct({
  scope: Schema.Literal("checkins.open"),
  cohortIdSha256: Sha256Digest,
  workflowExecutionSetSha256: Sha256Digest,
  observedAtEpochMs: Schema.Number,
  retentionStartAtEpochMs: Schema.Number,
  requestedExecutionCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  inspectedExecutionCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  requestedReceiptCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  inspectedRecordCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  enumerationComplete: Schema.Boolean,
  items: Schema.Array(CheckinsOpenCohortInspectionItem).check(Schema.isMaxLength(5_000)),
});
export type CheckinsOpenCohortInspectionResponse = Schema.Schema.Type<
  typeof CheckinsOpenCohortInspectionResponse
>;

export const BotEmoji = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
});
export type BotEmoji = Schema.Schema.Type<typeof BotEmoji>;

export const BotPermissionOverwrite = Schema.Struct({
  targetId: Schema.String,
  targetKind: Schema.Literals(["role", "member"]),
  allow: Schema.String.check(Schema.isPattern(/^\d+$/)),
  deny: Schema.String.check(Schema.isPattern(/^\d+$/)),
});
export type BotPermissionOverwrite = Schema.Schema.Type<typeof BotPermissionOverwrite>;

const ResponseTarget = Schema.TaggedStruct("Response", {
  responseReference: ResponseReference,
  message: Schema.optional(MessageRef),
});

const MessageTarget = Schema.TaggedStruct("Message", { message: MessageRef });

const DirectMessageTarget = Schema.TaggedStruct("DirectMessage", {
  recipient: ClientUserRef,
  message: MessageRef,
});

const ConversationTarget = Schema.TaggedStruct("Conversation", {
  conversation: ConversationRef,
});

const MemberRoleTarget = Schema.TaggedStruct("MemberRole", {
  workspace: WorkspaceRef,
  userId: Schema.String,
  roleId: Schema.String,
});

const BoundedFileEvidenceText = Schema.String.check(
  Schema.isMaxLength(maximumBotFileEvidenceTextLength),
);
const BoundedFileEvidenceByteLength = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: maximumBotFileEvidenceByteLength }),
);

export const BotDeliveredFileEvidence = Schema.Struct({
  name: BoundedFileEvidenceText,
  contentType: BoundedFileEvidenceText,
  byteLength: BoundedFileEvidenceByteLength,
  deliveryBinding: Schema.optional(BotSemanticFileBinding),
});
export type BotDeliveredFileEvidence = Schema.Schema.Type<typeof BotDeliveredFileEvidence>;

export const BotDeliveryTarget = Schema.Union([
  ResponseTarget,
  MessageTarget,
  DirectMessageTarget,
  ConversationTarget,
  MemberRoleTarget,
]);
export type BotDeliveryTarget = Schema.Schema.Type<typeof BotDeliveryTarget>;

export const RespondReceipt = Schema.Struct({
  deliveryKey: DeliveryKey,
  operation: Schema.Literal("respond"),
  target: ResponseTarget,
  files: Schema.optional(
    Schema.Array(BotDeliveredFileEvidence).check(Schema.isMaxLength(maximumBotOutboundFileCount)),
  ),
});
export type RespondReceipt = Schema.Schema.Type<typeof RespondReceipt>;

const makeMessageReceipt = <
  Operation extends Exclude<
    BotDeliveryOperation,
    "respond" | "setMemberRole" | "replaceConversationPermissionOverwrites"
  >,
>(
  operation: Operation,
) =>
  Schema.Struct({
    deliveryKey: DeliveryKey,
    operation: Schema.Literal(operation),
    target: MessageTarget,
  });

export const SendMessageReceipt = makeMessageReceipt("sendMessage");
export type SendMessageReceipt = Schema.Schema.Type<typeof SendMessageReceipt>;

export const SendDirectMessageReceipt = Schema.Struct({
  deliveryKey: DeliveryKey,
  operation: Schema.Literal("sendDirectMessage"),
  target: DirectMessageTarget,
});
export type SendDirectMessageReceipt = Schema.Schema.Type<typeof SendDirectMessageReceipt>;

export const EditMessageReceipt = makeMessageReceipt("editMessage");
export type EditMessageReceipt = Schema.Schema.Type<typeof EditMessageReceipt>;

export const DeleteMessageReceipt = makeMessageReceipt("deleteMessage");
export type DeleteMessageReceipt = Schema.Schema.Type<typeof DeleteMessageReceipt>;

export const SetMessagePinnedReceipt = makeMessageReceipt("setMessagePinned");
export type SetMessagePinnedReceipt = Schema.Schema.Type<typeof SetMessagePinnedReceipt>;

export const SetMessageReactionReceipt = makeMessageReceipt("setMessageReaction");
export type SetMessageReactionReceipt = Schema.Schema.Type<typeof SetMessageReactionReceipt>;

export const SetMemberRoleReceipt = Schema.Struct({
  deliveryKey: DeliveryKey,
  operation: Schema.Literal("setMemberRole"),
  target: MemberRoleTarget,
});
export type SetMemberRoleReceipt = Schema.Schema.Type<typeof SetMemberRoleReceipt>;

export const ReplaceConversationPermissionOverwritesReceipt = Schema.Struct({
  deliveryKey: DeliveryKey,
  operation: Schema.Literal("replaceConversationPermissionOverwrites"),
  target: ConversationTarget,
});
export type ReplaceConversationPermissionOverwritesReceipt = Schema.Schema.Type<
  typeof ReplaceConversationPermissionOverwritesReceipt
>;

export const DeliveryReceipt = Schema.Union([
  RespondReceipt,
  SendMessageReceipt,
  SendDirectMessageReceipt,
  EditMessageReceipt,
  DeleteMessageReceipt,
  SetMessagePinnedReceipt,
  SetMessageReactionReceipt,
  SetMemberRoleReceipt,
  ReplaceConversationPermissionOverwritesReceipt,
]);
export type DeliveryReceipt = Schema.Schema.Type<typeof DeliveryReceipt>;

export const RespondInput = Schema.Struct({
  responseReference: ResponseReference,
  deliveryKey: DeliveryKey,
  message: BotOutboundMessage,
  workspace: Schema.optional(WorkspaceRef),
});
export type RespondInput = Schema.Schema.Type<typeof RespondInput>;

export const SendMessageInput = Schema.Struct({
  conversation: ConversationRef,
  deliveryKey: DeliveryKey,
  message: BotOutboundMessage,
});
export type SendMessageInput = Schema.Schema.Type<typeof SendMessageInput>;

export const SendDirectMessageInput = Schema.Struct({
  recipient: ClientUserRef,
  deliveryKey: DeliveryKey,
  message: BotOutboundMessage,
});
export type SendDirectMessageInput = Schema.Schema.Type<typeof SendDirectMessageInput>;

export const EditMessageInput = Schema.Struct({
  message: MessageRef,
  deliveryKey: DeliveryKey,
  content: BotOutboundMessage,
});
export type EditMessageInput = Schema.Schema.Type<typeof EditMessageInput>;

export const DeleteMessageInput = Schema.Struct({
  message: MessageRef,
  deliveryKey: DeliveryKey,
});
export type DeleteMessageInput = Schema.Schema.Type<typeof DeleteMessageInput>;

export const SetMessagePinnedInput = Schema.Struct({
  message: MessageRef,
  deliveryKey: DeliveryKey,
  present: Schema.Boolean,
});
export type SetMessagePinnedInput = Schema.Schema.Type<typeof SetMessagePinnedInput>;

export const SetMessageReactionInput = Schema.Struct({
  message: MessageRef,
  deliveryKey: DeliveryKey,
  emoji: BotEmoji,
  present: Schema.Boolean,
});
export type SetMessageReactionInput = Schema.Schema.Type<typeof SetMessageReactionInput>;

export const SetMemberRoleInput = Schema.Struct({
  workspace: WorkspaceRef,
  deliveryKey: DeliveryKey,
  userId: Schema.String,
  roleId: Schema.String,
  present: Schema.Boolean,
});
export type SetMemberRoleInput = Schema.Schema.Type<typeof SetMemberRoleInput>;

export const ReplaceConversationPermissionOverwritesInput = Schema.Struct({
  conversation: ConversationRef,
  deliveryKey: DeliveryKey,
  permissionOverwrites: Schema.Array(BotPermissionOverwrite),
});
export type ReplaceConversationPermissionOverwritesInput = Schema.Schema.Type<
  typeof ReplaceConversationPermissionOverwritesInput
>;
