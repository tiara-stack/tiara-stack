import { Ix } from "dfx";
import { Interaction } from "dfx-discord-utils";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Schema } from "effect";
import { WorkspaceId } from "sheet-workflow-contracts";

export const requestPrefix = "request:";
export const RequestRecord = Schema.Struct({
  workspaceId: WorkspaceId,
  operation: Schema.String,
  reference: Schema.Struct({
    contractIdentity: Schema.Literals([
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

export const statusButton = (number: string) => [
  {
    type: ComponentType.ActionRow as const,
    components: [
      {
        type: ComponentType.Button as const,
        style: ButtonStyle.Secondary as const,
        custom_id: requestPrefix + number,
        label: "Check status",
      },
    ],
  },
];

export const queuedReceipt = (record: typeof RequestRecord.Type, details?: string) =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const owner = yield* Interaction.user();
    const number = (yield* Ix.Interaction).id;
    const saved = yield* Effect.tryPromise(() =>
      storage.setItem(requestKey(owner.id, number), record, { ttl: 30 * 24 * 60 * 60 }),
    ).pipe(Effect.isSuccess);
    const content = [
      `${record.operation} queued.`,
      details,
      `Request #${number} · Server ${record.workspaceId}`,
      saved
        ? "Use /requests with this number to check later."
        : "Status lookup is unavailable. Do not repeat this request.",
    ]
      .filter(Boolean)
      .join("\n");
    return saved ? { content, components: statusButton(number) } : { content };
  });
