import type { KickReport, MembersKickSuccess } from "sheet-workflow-contracts";
import { Effect, Match, Option, Predicate, Stream } from "effect";
import {
  decodeWorkflowInvocationId,
  type SheetWorkflowHttpClients,
} from "sheet-workflow-http-client";
import type { RequestRecord } from "./requestReceipt";
type Reference = typeof RequestRecord.Type.reference;
export type Outcome =
  | { _tag: "Pending"; phase: string }
  | {
      _tag: "Failure";
      failure:
        | { _tag: "System" }
        | {
            _tag: "Declared";
            error: {
              _tag: string;
              kickReport?: KickReport | undefined;
              operation?: string;
              committedReference?: string | undefined;
              recoveryRequired?: boolean;
            };
          };
    }
  | {
      _tag: "Success";
      value:
        | MembersKickSuccess
        | { checkinConversationId: string; checkinMessageId: string | null }
        | ({ workspaceId: string } & (
            | {
                draftVersion: number;
                activeRevisionId?: string | null;
                revision?: { revisionId: string };
              }
            | {
                flagName: string;
                enabled: boolean;
                announcementConversationId: string | null;
                announcementMessageId: string | null;
              }
          ));
    };

export const makeRequestObserver = (clients: SheetWorkflowHttpClients) => (reference: Reference) =>
  Effect.gen(function* () {
    const sheet = clients.sheetConfiguration;
    const feature = clients.workspaces.featureFlags.setAndDeliver;
    const invocationId = yield* decodeWorkflowInvocationId(reference.invocationId);
    const base = { invocationId, wireVersion: reference.wireVersion };
    const stream: Stream.Stream<
      Option.Option<{ reference: Reference; result: Outcome }>,
      unknown
    > = Match.value(reference.contractIdentity).pipe(
      Match.when("members.kick", (contractIdentity) =>
        clients.members.kick.get({ ...base, contractIdentity }),
      ),
      Match.when("sheetConfiguration.saveDraft", (contractIdentity) =>
        sheet.saveDraft.get({ ...base, contractIdentity }),
      ),
      Match.when("sheetConfiguration.editDraft", (contractIdentity) =>
        sheet.editDraft.get({ ...base, contractIdentity }),
      ),
      Match.when("sheetConfiguration.discardDraft", (contractIdentity) =>
        sheet.discardDraft.get({ ...base, contractIdentity }),
      ),
      Match.when("sheetConfiguration.saveRevision", (contractIdentity) =>
        sheet.saveRevision.get({ ...base, contractIdentity }),
      ),
      Match.when("sheetConfiguration.activate", (contractIdentity) =>
        sheet.activate.get({ ...base, contractIdentity }),
      ),
      Match.when("sheetConfiguration.rollback", (contractIdentity) =>
        sheet.rollback.get({ ...base, contractIdentity }),
      ),
      Match.when("workspaces.featureFlags.setAndDeliver", (contractIdentity) =>
        feature.get({ ...base, contractIdentity }),
      ),
      Match.when("checkins.open", (contractIdentity) =>
        clients.checkins.open.get({ ...base, contractIdentity }),
      ),
      Match.exhaustive,
    );
    const run = Option.flatten(yield* Stream.runHead(stream));
    if (
      Option.isNone(run) ||
      run.value.reference.invocationId !== invocationId ||
      run.value.reference.contractIdentity !== reference.contractIdentity
    )
      return Option.none<Outcome>();
    return Option.some(run.value.result);
  });

export const safeCheckinRetry = (result: Outcome) =>
  Predicate.isTagged("Failure")(result) &&
  Predicate.isTagged("Declared")(result.failure) &&
  result.failure.error.operation === "checkins.open.deliver-checkin" &&
  result.failure.error.recoveryRequired === false &&
  result.failure.error.committedReference === undefined &&
  Predicate.isTagged("DeliveryRejected")(result.failure.error);
