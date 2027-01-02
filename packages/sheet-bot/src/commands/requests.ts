import { denied } from "../utils/commandHelpers";
import { makeKickProgress, observeWithKickAttempts } from "../utils/kickAttempts";
import { Ix } from "dfx";
import { Interaction } from "dfx-discord-utils";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import {
  CommandHelper,
  InteractionResponse,
  makeButton,
  makeMessageComponent,
} from "dfx-discord-utils/utils";
import {
  ApplicationIntegrationType,
  ButtonStyle,
  ComponentType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Cache, Clock, Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import { formatKickReport, type WorkspaceCapabilities } from "sheet-workflow-contracts";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  SheetWorkflowHttpRequestContext,
  SheetZeroClient,
} from "../services";
import {
  registerGlobalAutocompleteLayer,
  registerGlobalCommandLayer,
} from "../utils/registerGlobalCommandLayer";
import { safeCheckinRetry, type Outcome } from "../utils/requestObservation";
import {
  RequestRecord,
  requestIndexKey,
  requestKey,
  retryClaimKey,
  RetryClaim,
  requestPrefix,
  statusButton,
} from "../utils/requestReceipt";
import { loadInteractionWorkspaceCapabilities } from "./sheet";

type Reference = typeof RequestRecord.Type.reference;

const isIndexedNumber = Schema.is(Schema.String.check(Schema.isPattern(/^\d{20}$/)));
const decodeRequestNumber = Schema.decodeUnknownEffect(
  Schema.String.check(Schema.isPattern(/^#?\d{1,20}$/)),
);
const replyTimeoutMs = 15_000;
const observationTimeoutMs = 10_000;
const denial = { content: denied };
const revisionDetails = (value: {
  workspaceId: string;
  revision?: { revisionId: string };
  activeRevisionId?: string | null;
}) => {
  if (value.revision)
    return ` Saved revision ${value.revision.revisionId}. Live unchanged. Use /sheet review revision_id:${value.revision.revisionId} server:${value.workspaceId}`;
  if (value.activeRevisionId !== undefined)
    return ` Active revision: ${value.activeRevisionId ?? "none"}.`;
  return "";
};
const checkinReply = (
  number: string,
  title: string,
  record: typeof RequestRecord.Type,
  result: Outcome,
) => {
  const target = record.checkin;
  if (!target) return denial;
  const sent = { content: `${title} · Sent to <#${target.destination}>.` };
  const pending = {
    content: `${title} · Delivery unconfirmed. Check status before sending again.`,
    components: statusButton(number),
  };
  return Match.value(result).pipe(
    Match.tagsExhaustive({
      Success: ({ value }) => {
        if (!("checkinMessageId" in value) || value.checkinConversationId !== target.destination)
          return denial;
        return value.checkinMessageId
          ? sent
          : { content: `${title} · No check-in message was needed.` };
      },
      Pending: () => pending,
      Failure: (outcome) => {
        if (outcome.failure._tag !== "Declared") return pending;
        const error = outcome.failure.error;
        if (error._tag === "AuthorizationRevoked") return denial;
        if (
          error._tag === "DeliveryRejected" &&
          error.operation === "checkins.open.deliver-primary" &&
          error.committedReference
        )
          return sent;
        if (!safeCheckinRetry(outcome)) return pending;
        return {
          content: `${title} · No message sent. Retry to review the check-in again.`,
          components: statusButton(number, true),
        };
      },
    }),
  );
};

const activationConfirmation = (title: string, revisionId: string) => {
  const literal = title + " · Activated revision `" + revisionId + "`.";
  if (literal.length <= 2000 && !/[`\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(revisionId))
    return literal;
  const fallback = title + " · Revision activated.";
  return fallback.length <= 2000 ? fallback : "Revision activated.";
};

const activationReply = (title: string, value: Extract<Outcome, { _tag: "Success" }>["value"]) => {
  if (!("activeRevisionId" in value) || !value.activeRevisionId) return denial;
  return {
    content: activationConfirmation(title, value.activeRevisionId),
    allowed_mentions: { parse: [] },
  };
};

const outcomeReply = (number: string, record: typeof RequestRecord.Type, result: Outcome) => {
  const title = `Request #${number} · Server ${record.workspaceId}\n${record.operation}`;
  if (record.reference.contractIdentity === "checkins.open")
    return checkinReply(number, title, record, result);
  return Match.value(result).pipe(
    Match.tagsExhaustive({
      Pending: ({ phase }) => ({
        content: `${title} · ${phase}`,
        components: statusButton(number),
      }),
      Failure: ({ failure }) =>
        Match.value(failure).pipe(
          Match.when({ _tag: "Declared", error: { _tag: "AuthorizationRevoked" } }, () => denial),
          Match.when({ _tag: "Declared", error: { _tag: "DeliveryRejected" } }, ({ error }) => {
            if (
              record.reference.contractIdentity === "members.kick" &&
              error.kickReport?.workspaceId === record.workspaceId
            )
              return {
                content: formatKickReport(error.kickReport, number),
                allowed_mentions: { parse: [] },
              };
            return {
              content: `${title} · Delivery failed. Check the server before repeating any changes.`,
            };
          }),
          Match.orElse(() => ({ content: `${title} · Failed.` })),
        ),
      Success: ({ value }) => {
        if ("checkinMessageId" in value) return denial;
        if (value.workspaceId !== record.workspaceId) return denial;
        if (record.reference.contractIdentity === "sheetConfiguration.activate") {
          return activationReply(title, value);
        }
        if (Predicate.hasProperty(value, "removedMemberIds"))
          return {
            content: title + " · " + value.removedMemberIds.length + " lockdown roles removed.",
          };
        if (Predicate.hasProperty(value, "flagName")) {
          const destination =
            value.announcementConversationId && value.announcementMessageId
              ? `Announcement sent to <#${value.announcementConversationId}>.`
              : "No announcement delivered.";
          return {
            content: `${title} · ${value.flagName} ${value.enabled ? "enabled" : "disabled"}. ${destination}`,
          };
        }
        return {
          content: `${title} · Completed. Draft version ${value.draftVersion}.${revisionDetails(value)}`,
        };
      },
    }),
  );
};

export const requestHandlers = (deps: {
  findMemberRoleReceipt?: typeof BotCapabilityStore.Service.findMemberRoleReceipt;
  access: (server: string) => Effect.Effect<WorkspaceCapabilities, unknown, Ix.Interaction>;
  observe: (reference: Reference) => Effect.Effect<Option.Option<Outcome>, unknown>;
}) =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const progress = yield* makeKickProgress;
    const accessibleRecord = (owner: string, number: string, accessFor = deps.access) =>
      Effect.gen(function* () {
        const raw = yield* Effect.tryPromise(() => storage.getItem(requestKey(owner, number)));
        const decoded = Schema.decodeUnknownOption(RequestRecord)(raw);
        if (Option.isNone(decoded)) return Option.none();
        const record = decoded.value;
        const access = yield* accessFor(record.workspaceId);
        const capability = Match.value(record.reference.contractIdentity).pipe(
          Match.when("checkins.open", () => "monitor" as const),
          Match.when("members.kick", () => "monitor" as const),
          Match.when("workspaces.featureFlags.setAndDeliver", () => "app_owner" as const),
          Match.orElse(() => "manage" as const),
        );
        if (access.workspaceId !== record.workspaceId || !access.capabilities.includes(capability))
          return Option.none();
        return Option.some(record);
      });
    const recent = Effect.gen(function* () {
      const owner = yield* Interaction.user();
      // Each listing owns its cache. Button selection always authorizes again.
      const capabilities = yield* Cache.make({
        lookup: deps.access,
        capacity: Number.POSITIVE_INFINITY,
      });
      const components = [];
      const pageSize = 32;
      let before: string | undefined;
      while (components.length < 5) {
        const page = yield* Effect.tryPromise(() =>
          storage.orderedPage(requestIndexKey(owner.id), before, pageSize),
        );
        for (const member of page) {
          if (!isIndexedNumber(member)) continue;
          const number = member.replace(/^0+(?=\d)/, "");
          const entry = yield* accessibleRecord(owner.id, number, (server) =>
            Cache.get(capabilities, server),
          );
          if (Option.isNone(entry)) continue;
          const { operation, workspaceId } = entry.value;
          const suffix = " · Server " + workspaceId;
          components.push({
            type: ComponentType.ActionRow as const,
            components: [
              {
                type: ComponentType.Button as const,
                style: ButtonStyle.Secondary as const,
                custom_id: requestPrefix + number,
                label: ("#" + number + " · " + operation).slice(0, 80 - suffix.length) + suffix,
              },
            ],
          });
          if (components.length === 5) break;
        }
        if (page.length < pageSize) break;
        before = page[page.length - 1];
      }
      return components.length
        ? { content: "My requests", components }
        : { content: "No recent requests available." };
    });
    const retryStatus = (owner: string, number: string, record: typeof RequestRecord.Type) =>
      Effect.gen(function* () {
        const next = yield* Effect.tryPromise(() => storage.getItem(retryClaimKey(owner, number)));
        if (next === null) return;
        const pending = {
          content: `Request #${number} · Retry unconfirmed. Check status again.`,
          components: statusButton(number),
        };
        const claim = Schema.decodeUnknownOption(RetryClaim)(next);
        if (Option.isNone(claim)) return pending;
        const { number: nextNumber, invocationId } = claim.value;
        const receipt = yield* Effect.tryPromise(() =>
          storage.getItem(requestKey(owner, nextNumber)),
        );
        const child = Schema.decodeUnknownOption(RequestRecord)(receipt);
        if (
          Option.isNone(child) ||
          child.value.workspaceId !== record.workspaceId ||
          child.value.reference.contractIdentity !== "checkins.open"
        )
          return pending;
        if (invocationId !== undefined && invocationId !== child.value.reference.invocationId)
          return pending;
        return {
          content: `Request #${number} was retried. Check status on request #${nextNumber}.`,
          components: statusButton(nextNumber),
        };
      });
    const show = (input: Option.Option<unknown>) =>
      Effect.gen(function* () {
        const response = yield* InteractionResponse;
        yield* response.deferReply({ flags: MessageFlags.Ephemeral });
        const payload = yield* Effect.gen(function* () {
          if (Option.isNone(input)) return yield* recent;
          const replyDeadline = (yield* Clock.currentTimeMillis) + replyTimeoutMs;
          const number = (yield* decodeRequestNumber(input.value)).replace(/^#/, "");
          const owner = yield* Interaction.user();
          const entry = yield* accessibleRecord(owner.id, number);
          if (Option.isNone(entry)) return denial;
          const record = entry.value;
          if (record.reference.contractIdentity === "checkins.open") {
            const redirect = yield* retryStatus(owner.id, number, record);
            if (redirect) return redirect;
          }
          const observationDeadline = (yield* Clock.currentTimeMillis) + observationTimeoutMs;
          const result = yield* SheetWorkflowHttpRequestContext.asInteractionUser(() =>
            observeWithKickAttempts(
              storage,
              owner.id,
              number,
              record,
              deps.observe,
              deps.findMemberRoleReceipt,
              { kind: "status", deadline: Math.min(replyDeadline, observationDeadline) },
              progress,
            ),
          )().pipe(
            Effect.timeout(observationTimeoutMs),
            Effect.catch(() => Effect.succeed(Option.none<Outcome>())),
          );
          if (Option.isNone(result) && record.reference.contractIdentity === "checkins.open")
            return outcomeReply(number, record, { _tag: "Pending", phase: "Unknown" });
          return Option.isNone(result) ? denial : outcomeReply(number, record, result.value);
        }).pipe(
          Effect.timeout(replyTimeoutMs),
          Effect.catch(() => Effect.succeed(denial)),
        );
        yield* response.editReply({ payload });
      });
    const byNumber = (input: unknown) => show(Option.some(input));
    const button = Effect.flatMap(Ix.MessageComponentData, (data) =>
      byNumber(data.custom_id.slice(requestPrefix.length)),
    );
    return { byNumber, button, show };
  });

const makeHandlers = Effect.gen(function* () {
  const workflow = yield* SheetWorkflowHttpClient;
  const zero = yield* SheetZeroClient;
  return yield* requestHandlers({
    access: (server) =>
      loadInteractionWorkspaceCapabilities(
        workflow,
        zero.observeAuthorizationLoadWorkspaceCapabilities,
        server,
      ),
    observe: workflow.observeRequest,
    findMemberRoleReceipt: (yield* BotCapabilityStore).findMemberRoleReceipt,
  });
});

export const makeRequests = Effect.gen(function* () {
  const handlers = yield* makeHandlers;
  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("requests")
        .setDescription("Browse My requests or check a request privately")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.Guild,
          InteractionContextType.BotDM,
          InteractionContextType.PrivateChannel,
        )
        .addStringOption((option) =>
          option
            .setName("number")
            .setDescription("Request number from the queued receipt")
            .setRequired(false),
        ),
    (command) => handlers.show(command.optionValueOptional("number")),
  );
});
const makeCheckStatus = Effect.gen(function* () {
  const handlers = yield* makeHandlers;
  const component = yield* makeButton({ custom_id: requestPrefix }, handlers.button);
  return Ix.messageComponent(
    Ix.idStartsWith(requestPrefix),
    makeMessageComponent(component.data, component.handler).handle,
  );
});
export const requestsCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeRequests),
  registerGlobalAutocompleteLayer(makeCheckStatus),
).pipe(
  Layer.provide([
    SheetWorkflowHttpClient.layer,
    SheetZeroClient.layer,
    prefixedUnstorageLayer,
    BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
  ]),
);
