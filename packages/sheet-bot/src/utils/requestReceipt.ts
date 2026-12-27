import { Ix } from "dfx";
import { Interaction } from "dfx-discord-utils";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Predicate, Schema } from "effect";
import { makeWorkflowInvocationId, type WorkflowInvocationId } from "sheet-workflow-http-client";
import { SheetWorkflowHttpRequestContext } from "../services/sheetWorkflowHttp";
import { WorkspaceId } from "sheet-workflow-contracts";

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

export const queuedReceipt = (
  record: typeof RequestRecord.Type,
  details?: string,
  state: "queued" | "starting" | "uncertain" = "queued",
) =>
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
    const heading = {
      starting: "Starting check-in. Check status before sending again.",
      queued: `${record.operation} queued.`,
      uncertain: `I couldn't confirm whether ${record.operation} was queued. Check status before repeating this request.`,
    }[state];
    const content = [
      heading,
      details,
      `Request #${number} · Server ${record.workspaceId}`,
      saved && !indexed ? "This request may be missing from My requests." : undefined,
      saved
        ? "Use /requests with this number to check later."
        : "Status lookup is unavailable. Do not repeat this request.",
    ]
      .filter(Boolean)
      .join("\n");
    return saved ? { content, components: statusButton(number) } : { content };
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
