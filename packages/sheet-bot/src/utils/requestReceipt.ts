import { Ix } from "dfx";
import { Interaction } from "dfx-discord-utils";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Predicate, Schema } from "effect";
import { makeWorkflowInvocationId, type WorkflowInvocationId } from "sheet-workflow-http-client";
import { SheetWorkflowHttpRequestContext } from "../services/sheetWorkflowHttp";
import { type CheckinReview, type KickReview, WorkspaceId } from "sheet-workflow-contracts";

export const requestPrefix = "request:";
export const CheckinTarget = Schema.Struct({
  server: Schema.String,
  room: Schema.String,
  destination: Schema.String,
  hour: Schema.optional(Schema.Number),
  template: Schema.optional(Schema.String),
});
export const RequestRecord = Schema.Struct({
  workspaceId: WorkspaceId,
  operation: Schema.String,
  checkin: Schema.optional(CheckinTarget),
  reference: Schema.Struct({
    contractIdentity: Schema.Literals([
      "checkins.open",
      "members.kick",
      "sheetConfiguration.saveDraft",
      "sheetConfiguration.editDraft",
      "sheetConfiguration.saveRevision",
      "sheetConfiguration.activate",
      "sheetConfiguration.rollback",
      "sheetConfiguration.discardDraft",
      "workspaces.featureFlags.setAndDeliver",
    ]),
    invocationId: Schema.String,
    wireVersion: Schema.Literal("1"),
  }),
});

export const requestKey = (owner: string, number: string) => `requests:${owner}:${number}`;

export const retryClaimKey = (owner: string, number: string) =>
  requestKey(owner, number) + ":retry";
export const RetryClaim = Schema.Struct({
  number: Schema.String.check(Schema.isPattern(/^\d{1,20}$/)),
  invocationId: Schema.optional(Schema.String),
});

// Redis Cluster must place the ordered set and its expiry set in the same slot.
export const requestIndexKey = (owner: string) => `request-history:{${owner}}`;
const receiptTtl = 30 * 24 * 60 * 60;

export const statusButton = (number: string, retry = false) => [
  {
    type: ComponentType.ActionRow as const,
    components: [
      {
        type: ComponentType.Button as const,
        style: ButtonStyle.Secondary as const,
        custom_id: (retry ? "checkin-send:retry:" : requestPrefix) + number,
        label: retry ? "Retry" : "Check status",
      },
    ],
  },
];

const saveReceipt = (record: typeof RequestRecord.Type) =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const owner = yield* Interaction.user();
    const number = (yield* Ix.Interaction).id;
    const saved = yield* Effect.tryPromise(() =>
      storage.setItem(requestKey(owner.id, number), record, { ttl: receiptTtl }),
    ).pipe(Effect.isSuccess);
    // A failed secondary index must not invalidate a saved direct lookup.
    const indexed =
      saved &&
      (yield* Effect.tryPromise(() =>
        storage.addOrderedMember(requestIndexKey(owner.id), number.padStart(20, "0"), receiptTtl),
      ).pipe(Effect.isSuccess));
    return { number, saved, indexed };
  });

const receiptPayload = (
  workspaceId: typeof WorkspaceId.Type,
  { number, saved, indexed }: { number: string; saved: boolean; indexed?: boolean },
  heading: string,
  details?: string,
) => {
  const content = [
    heading,
    details,
    `Request #${number} · Server ${workspaceId}`,
    saved && indexed === false ? "This request may be missing from My requests." : undefined,
    saved
      ? "Use /requests with this number to check later."
      : "Status lookup is unavailable. Do not repeat this request.",
  ]
    .filter(Boolean)
    .join("\n");
  return saved ? { content, components: statusButton(number) } : { content };
};

export const queuedReceipt = (
  record: typeof RequestRecord.Type,
  details?: string,
  state: "queued" | "uncertain" = "queued",
) =>
  Effect.map(saveReceipt(record), (receipt) =>
    receiptPayload(
      record.workspaceId,
      receipt,
      state === "queued"
        ? `${record.operation} queued.`
        : `I couldn't confirm whether ${record.operation} was queued. Check status before repeating this request.`,
      details,
    ),
  );

// Keep unbounded names on one line. The verified channel ID remains
// visible even if the label needs shortening.
export const receiptLabel = (name: string) => {
  const label = JSON.stringify(name.slice(0, 120))
    .slice(1, -1)
    .replaceAll(/[\\*_`~|[\]()<>]/gu, "\\$&")
    .replaceAll(/[\u0085\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replaceAll("@", "\\u0040");
  return name.length > 120 ? label + "…" : label;
};

const roomDetails = (reviewed: CheckinReview | KickReview, running: string | undefined) => {
  const room = receiptLabel(reviewed.room ?? "Room") + " · hour " + reviewed.hour;
  if ("checkinConversationId" in reviewed)
    return `${room} · Running <#${reviewed.runningConversationId}> · Check-in <#${reviewed.checkinConversationId}>`;
  return [room, running && `Running <#${running}>`, reviewed.roleId && `Role ${reviewed.roleId}`]
    .filter(Boolean)
    .join(" · ");
};

export const roomSubmissionPending = "Submission unconfirmed. Check status before trying again.";

// Publish before dispatch. A late enqueue acknowledgement must never replace
// a workflow's final reply. A cleanup retry continues the original request.
export const startingRoomReceipt = (
  record: typeof RequestRecord.Type,
  input: { reviewed?: CheckinReview | KickReview | undefined; conversationId?: string | undefined },
  originalNumber?: string,
) =>
  Effect.gen(function* () {
    const receipt = originalNumber
      ? { number: originalNumber, saved: true }
      : yield* saveReceipt(record);
    const heading = `Starting ${record.operation.toLowerCase()}.\n${roomSubmissionPending}`;
    const details = input.reviewed && roomDetails(input.reviewed, input.conversationId);
    return {
      ...receiptPayload(record.workspaceId, receipt, heading, details),
      allowed_mentions: { parse: [] },
    };
  });

type Reference = typeof RequestRecord.Type.reference;

// Allocate the ID before dispatch so a lost acknowledgement can still be observed.
export const enqueueWithReceipt = <const Identity extends Reference["contractIdentity"], E>(
  workspaceId: typeof WorkspaceId.Type,
  operation: string,
  contractIdentity: Identity,
  enqueue: (options: {
    invocationId: WorkflowInvocationId;
  }) => Effect.Effect<Reference & { contractIdentity: NoInfer<Identity> }, E>,
  details?: string,
) =>
  Effect.gen(function* () {
    const invocationId = yield* makeWorkflowInvocationId();
    return yield* SheetWorkflowHttpRequestContext.asInteractionUser(() =>
      enqueue({ invocationId }),
    )().pipe(
      Effect.matchEffect({
        onSuccess: (reference) => queuedReceipt({ workspaceId, operation, reference }, details),
        onFailure: (error) =>
          Predicate.isTagged("WorkflowTransportUnavailable")(error)
            ? queuedReceipt(
                {
                  workspaceId,
                  operation,
                  reference: { invocationId, contractIdentity, wireVersion: "1" },
                },
                details,
                "uncertain",
              )
            : Effect.fail(error),
      }),
    );
  });
