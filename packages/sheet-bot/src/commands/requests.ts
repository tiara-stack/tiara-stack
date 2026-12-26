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
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import type { WorkspaceCapabilities } from "sheet-workflow-contracts";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  SheetWorkflowHttpClient,
  SheetWorkflowHttpRequestContext,
  SheetZeroClient,
} from "../services";
import {
  registerGlobalAutocompleteLayer,
  registerGlobalCommandLayer,
} from "../utils/registerGlobalCommandLayer";
import type { Outcome } from "../utils/requestObservation";
import { RequestRecord, requestKey, requestPrefix, statusButton } from "../utils/requestReceipt";
import { loadInteractionWorkspaceCapabilities } from "./sheet";

type Reference = typeof RequestRecord.Type.reference;

const decodeRequestNumber = Schema.decodeUnknownEffect(
  Schema.String.check(Schema.isPattern(/^#?\d{1,20}$/)),
);
const denial = { content: "This request is unavailable." };
const outcomeReply = (number: string, record: typeof RequestRecord.Type, result: Outcome) => {
  const title = `Request #${number} · Server ${record.workspaceId}\n${record.operation}`;
  return Match.value(result).pipe(
    Match.tagsExhaustive({
      Pending: ({ phase }) => ({
        content: `${title} · ${phase}`,
        components: statusButton(number),
      }),
      Failure: ({ failure }) =>
        Match.value(failure).pipe(
          Match.when({ _tag: "Declared", error: { _tag: "AuthorizationRevoked" } }, () => denial),
          Match.when({ _tag: "Declared", error: { _tag: "DeliveryRejected" } }, () => ({
            content: `${title} · Delivery failed. Check the server before repeating any changes.`,
          })),
          Match.orElse(() => ({ content: `${title} · Failed.` })),
        ),
      Success: ({ value }) => {
        if (value.workspaceId !== record.workspaceId) return denial;
        if (Predicate.hasProperty(value, "flagName")) {
          const destination =
            value.announcementConversationId && value.announcementMessageId
              ? `Announcement sent to <#${value.announcementConversationId}>.`
              : "No announcement delivered.";
          return {
            content: `${title} · ${value.flagName} ${value.enabled ? "enabled" : "disabled"}. ${destination}`,
          };
        }
        let revision = "";
        if (value.revision) revision = ` Saved revision ${value.revision.revisionId}.`;
        else if (value.activeRevisionId !== undefined)
          revision = ` Active revision: ${value.activeRevisionId ?? "none"}.`;
        return { content: `${title} · Completed. Draft version ${value.draftVersion}.${revision}` };
      },
    }),
  );
};

export const requestHandlers = (deps: {
  access: (server: string) => Effect.Effect<WorkspaceCapabilities, unknown, Ix.Interaction>;
  observe: (reference: Reference) => Effect.Effect<Option.Option<Outcome>, unknown>;
}) =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const byNumber = (input: unknown) =>
      Effect.gen(function* () {
        const response = yield* InteractionResponse;
        yield* response.deferReply({ flags: MessageFlags.Ephemeral });
        const payload = yield* Effect.gen(function* () {
          const number = (yield* decodeRequestNumber(input)).replace(/^#/, "");
          const owner = yield* Interaction.user();
          const record = yield* Effect.tryPromise(() =>
            storage.getItem(requestKey(owner.id, number)),
          ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(RequestRecord)));
          const access = yield* deps.access(record.workspaceId);
          const capability =
            record.reference.contractIdentity === "workspaces.featureFlags.setAndDeliver"
              ? "app_owner"
              : "manage";
          if (
            access.workspaceId !== record.workspaceId ||
            !access.capabilities.includes(capability)
          )
            return denial;
          const result = yield* SheetWorkflowHttpRequestContext.asInteractionUser(() =>
            deps.observe(record.reference),
          )();
          return Option.isNone(result) ? denial : outcomeReply(number, record, result.value);
        }).pipe(
          Effect.timeout("15 seconds"),
          Effect.catch(() => Effect.succeed(denial)),
        );
        yield* response.editReply({ payload });
      });
    const button = Effect.flatMap(Ix.MessageComponentData, (data) =>
      byNumber(data.custom_id.slice(requestPrefix.length)),
    );
    return { byNumber, button };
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
  });
});

export const makeRequests = Effect.gen(function* () {
  const handlers = yield* makeHandlers;
  return yield* CommandHelper.makeCommand(
    (builder) =>
      builder
        .setName("requests")
        .setDescription("Check a queued request privately")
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
            .setRequired(true),
        ),
    (command) => handlers.byNumber(command.optionValue("number")),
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
  Layer.provide([SheetWorkflowHttpClient.layer, SheetZeroClient.layer, prefixedUnstorageLayer]),
);
