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
import { Cache, Effect, Layer, Match, Option, Predicate, Schema } from "effect";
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
    const accessibleRecord = (owner: string, number: string, accessFor = deps.access) =>
      Effect.gen(function* () {
        const raw = yield* Effect.tryPromise(() => storage.getItem(requestKey(owner, number)));
        const decoded = Schema.decodeUnknownOption(RequestRecord)(raw);
        if (Option.isNone(decoded)) return Option.none();
        const record = decoded.value;
        const access = yield* accessFor(record.workspaceId);
        const capability =
          record.reference.contractIdentity === "workspaces.featureFlags.setAndDeliver"
            ? "app_owner"
            : "manage";
        if (access.workspaceId !== record.workspaceId || !access.capabilities.includes(capability))
          return Option.none();
        return Option.some(record);
      });
    const recent = Effect.gen(function* () {
      const owner = yield* Interaction.user();
      const prefix = requestKey(owner.id, "");
      const numbers = new Set<string>();
      let cursor = "0";
      do {
        const page = yield* Effect.tryPromise(() => storage.scanKeys(prefix, cursor, 500));
        for (const key of page.keys) {
          const number = key.slice(prefix.length);
          if (key.startsWith(prefix) && /^\d{1,20}$/.test(number)) numbers.add(number);
        }
        cursor = page.cursor;
      } while (cursor !== "0");
      // Share capability checks only within this listing. Selection always authorizes again.
      const capabilities = yield* Cache.make({
        lookup: deps.access,
        capacity: Math.max(1, numbers.size),
      });
      // Discord interaction snowflakes sort chronologically without losing integer precision.
      const components = [];
      for (const number of [...numbers].sort((a, b) => b.length - a.length || b.localeCompare(a))) {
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
      return components.length
        ? { content: "My requests", components }
        : { content: "No recent requests available." };
    });
    const show = (input: Option.Option<unknown>) =>
      Effect.gen(function* () {
        const response = yield* InteractionResponse;
        yield* response.deferReply({ flags: MessageFlags.Ephemeral });
        const payload = yield* Effect.gen(function* () {
          if (Option.isNone(input)) return yield* recent;
          const number = (yield* decodeRequestNumber(input.value)).replace(/^#/, "");
          const owner = yield* Interaction.user();
          const entry = yield* accessibleRecord(owner.id, number);
          if (Option.isNone(entry)) return denial;
          const record = entry.value;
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
  Layer.provide([SheetWorkflowHttpClient.layer, SheetZeroClient.layer, prefixedUnstorageLayer]),
);
