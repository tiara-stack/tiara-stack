import { type Discord, Ix } from "dfx";
import type { ConfigWorkspaceConversationRow } from "sheet-zero-api/rows";
import { loadInteractionWorkspaceCapabilities } from "./sheet";
import {
  ComponentType,
  MessageFlags,
  ApplicationIntegrationType,
  InteractionContextType,
} from "discord-api-types/v10";
import { MembersCache } from "dfx-discord-utils/discord/cache";
import {
  CommandHelper,
  makeButton,
  makeMessageComponent,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Cache, Cause, Exit, Match, Predicate, Option, Ref, Effect, Layer, Schema } from "effect";
import { WorkspaceId } from "sheet-workflow-contracts/values";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type ScreenshotsCaptureAndDeliverInput,
  type SheetWorkflowHttpClientShape,
  SheetZeroClient,
} from "../services";
import { prefixedUnstorageLayer } from "../discord/cache";
import { discordConfigLayer } from "../discord/config";
import {
  optionalStringValue,
  requireNumber,
  requiredDayOption,
  resolveGuildId,
  serverIdOption,
} from "../utils/commandHelpers";
import { registerGlobalCommandLayer } from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";
import { channelNameOption, makeChannelNameAutocomplete } from "../utils/channelNameAutocomplete";
import { registerGlobalAutocompleteLayer } from "../utils/registerGlobalCommandLayer";

const screenshotEnqueueRejectedMessage = "I couldn't start the screenshot. Please try again.";
const screenshotEnqueueUnauthorizedMessage = "You aren't allowed to capture screenshots.";
const screenshotEnqueuePendingMessage =
  "The screenshot is still processing. I'll update this message when it finishes.";
export const enqueueScreenshot = Effect.fn("screenshot.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueScreenshotsCaptureAndDeliver">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: Omit<ScreenshotsCaptureAndDeliverInput, "responseReference">,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "screenshot",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueScreenshotsCaptureAndDeliver,
    clientOwnsInvocationId: true,
    rejectedMessage: screenshotEnqueueRejectedMessage,
    unauthorizedMessage: screenshotEnqueueUnauthorizedMessage,
    pendingMessage: screenshotEnqueuePendingMessage,
  });
});

type Request = { workspaceId: WorkspaceId; day: number; conversationName?: string };
type Room = Pick<
  ConfigWorkspaceConversationRow,
  "workspaceId" | "conversationId" | "name" | "running"
>;
type Choice = { label: string; value: string } & ({ room: Room } | { page: number });
type Pending = {
  caller: string;
  request: Request;
  page: number;
  choices: readonly Choice[];
  claimed: Ref.Ref<boolean>;
};
const prefix = "screenshot-room:";
const screenshotCaller = (ix: Discord.APIInteraction) => ix.member?.user?.id ?? ix.user?.id;
const denied = "I couldn’t access that selection. Check your selection or permissions.";

// Only explicit Discord rejections prove the edit did not publish. A timeout,
// transport failure or unreadable response can follow a successful edit.
const rejectionStatus = Schema.is(Schema.Literals([400, 401, 403, 404, 405, 413, 415, 422, 429]));
const rejectedPageEdit = (error: unknown) =>
  (Predicate.isTagged(error, "ErrorResponse") ||
    Predicate.isTagged(error, "RatelimitedResponse")) &&
  Predicate.hasProperty(error, "response") &&
  Predicate.hasProperty(error.response, "status") &&
  rejectionStatus(error.response.status);

const settlePage =
  (pending: Cache.Cache<string, Pending>, id: string, replacement: Pending, previous?: Pending) =>
  (exit: Exit.Exit<unknown, unknown>) => {
    if (
      Exit.isFailure(exit) &&
      Option.exists(Cause.findErrorOption(exit.cause), rejectedPageEdit)
    ) {
      return previous ? Ref.set(previous.claimed, false) : Effect.void;
    }
    // The old picker stays claimed. Only a potentially visible replacement can be used.
    return Cache.set(pending, id, replacement);
  };

const roomPage = (rows: readonly Room[], target: number, id: string) => {
  // Reserve two of Discord's 25 options for navigation on multi-page menus.
  const size = rows.length > 25 ? 23 : 25;
  const count = Math.ceil(rows.length / size);
  const page = Math.min(target, count - 1);
  const start = page * size;
  const choices: Choice[] = rows.slice(start, start + size).map((room, i) => ({
    room,
    label: (room.name ?? "")
      .trim()
      .slice(0, 100)
      .replace(/[\uD800-\uDBFF]$/u, ""),
    value: id + ":" + i,
  }));
  if (page > 0) choices.push({ label: "Previous page", value: id + ":previous", page: page - 1 });
  if (page + 1 < count) choices.push({ label: "Next page", value: id + ":next", page: page + 1 });
  return { page, count, choices };
};

const resolveRoom = (
  rows: readonly Room[],
  request: Request,
  channel: string | undefined,
  choice?: Choice,
) => {
  if (choice && "page" in choice) return;
  if (choice) {
    // The schedule is keyed by name and day, but multiple channels can map to it.
    const current = rows.find((row) => row.conversationId === choice.room.conversationId);
    const selected = choice.room.name?.trim();
    return current?.name?.trim() === selected ? selected : undefined;
  }
  const name = request.conversationName;
  const matches = rows.filter((r) =>
    name === undefined ? r.conversationId === channel : r.name?.trim() === name,
  );
  const room = matches.length === 1 ? matches[0] : undefined;
  return room?.name?.trim();
};

export const makeScreenshotHandler = <R, A>(deps: {
  authorize: (server: string) => Effect.Effect<boolean, unknown, A>;
  conversations: (server: string) => Effect.Effect<readonly Room[], unknown>;
  capture: (input: Required<Request>) => Effect.Effect<unknown, unknown, R>;
}) =>
  Effect.gen(function* () {
    const pending = yield* Cache.make<string, Pending>({
      capacity: 2048,
      timeToLive: "10 minutes",
      lookup: () => Effect.die("Unknown screenshot picker"),
    });
    const showPage = Effect.fn("screenshot.showPage")(function* (
      request: Request,
      caller: string,
      rows: readonly Room[],
      previous?: Pending,
      choice?: Choice,
    ) {
      const response = yield* InteractionResponse;
      const ix = yield* Ix.Interaction;
      const { workspaceId, day } = request;
      const custom_id = prefix + ix.id;
      const navigating = choice && "page" in choice;
      const { page, count, choices } = roomPage(
        rows,
        navigating ? choice.page : (previous?.page ?? 0),
        ix.id,
      );
      const stale = !navigating && (choice !== undefined || request.conversationName !== undefined);
      const replacement = {
        caller,
        request,
        page,
        choices,
        claimed: yield* Ref.make(false),
      };
      yield* response
        .editReply({
          payload: {
            content: `${stale ? "That room selection is no longer valid. " : ""}Choose a room to complete your private Day ${day} screenshot lookup immediately in server ${workspaceId}.${count > 1 ? ` Page ${page + 1} of ${count}.` : ""}`,
            components: [
              {
                type: ComponentType.ActionRow,
                components: [
                  {
                    type: ComponentType.StringSelect,
                    custom_id,
                    options: choices.map((option) => ({
                      label: option.label,
                      value: option.value,
                      ...("room" in option
                        ? { description: `Running channel ID ${option.room.conversationId}` }
                        : {}),
                    })),
                  },
                ],
              },
            ],
          },
        })
        .pipe(Effect.onExit(settlePage(pending, custom_id, replacement, previous)));
    });
    const availableRooms = (workspaceId: WorkspaceId, entry?: Pending) =>
      Effect.gen(function* () {
        if (!(yield* deps.authorize(workspaceId))) return;
        const rows = (yield* deps.conversations(workspaceId)).filter(
          (r) => r.workspaceId === workspaceId && r.running && r.name?.trim(),
        );
        // A failed read leaves the menu usable. Only one successful reader can
        // advance the page or enqueue, even if the enqueue outcome is unknown.
        if (entry && rows.length && (yield* Ref.getAndSet(entry.claimed, true))) return;
        return rows;
      }).pipe(Effect.catch(() => Effect.succeed(undefined)));
    const handle = Effect.fn("screenshot.lookup")(function* (
      request?: Request,
      choice?: Choice,
      entry?: Pending,
    ) {
      const response = yield* InteractionResponse;
      const ix = yield* Ix.Interaction;
      const caller = screenshotCaller(ix);
      const reject = () => response.editReply({ payload: { content: denied } });
      if (!caller || !request) return yield* reject();
      const { workspaceId, day } = request;
      const rows = yield* availableRooms(workspaceId, entry);
      if (!rows) return yield* reject();
      const name = resolveRoom(
        rows,
        request,
        ix.guild_id === workspaceId ? ix.channel?.id : undefined,
        choice,
      );
      if (name) return yield* deps.capture({ workspaceId, day, conversationName: name });
      if (!rows.length)
        return yield* response.editReply({
          payload: {
            content: "No running rooms are available. Check the server and try /screenshot again.",
          },
        });
      yield* showPage(request, caller, rows, entry, choice);
    });
    const select = Effect.gen(function* () {
      const response = yield* InteractionResponse;
      yield* response.deferReply({ flags: MessageFlags.Ephemeral });
      const ix = yield* Ix.Interaction;
      const data = yield* Ix.MessageComponentData;
      const entry = Option.getOrUndefined(yield* Cache.getOption(pending, data.custom_id));
      if (!entry || entry.caller !== screenshotCaller(ix)) return yield* handle();
      const value = Match.value(data).pipe(
        Match.when({ component_type: ComponentType.StringSelect }, (d) =>
          d.values.length === 1 ? d.values[0] : undefined,
        ),
        Match.orElse(() => undefined),
      );
      const choice = entry.choices.find((c) => c.value === value);
      if (!choice || (yield* Ref.get(entry.claimed))) return yield* handle();
      return yield* handle(entry.request, choice, entry);
    });
    return {
      submit: (command: {
        optionValue(name: "day"): number;
        optionValueOptional(name: "server_id" | "channel_name"): Option.Option<string>;
      }) =>
        Effect.gen(function* () {
          const response = yield* InteractionResponse;
          yield* response.deferReply({ flags: MessageFlags.Ephemeral });
          const request = yield* Effect.gen(function* () {
            const ix = yield* Ix.Interaction;
            const server = yield* resolveGuildId(
              Option.orElse(command.optionValueOptional("server_id"), () =>
                Option.fromNullishOr(ix.guild_id),
              ),
            );
            const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(server);
            const day = yield* requireNumber(command.optionValue("day"), "day");
            const conversationName = Option.getOrUndefined(
              optionalStringValue(command.optionValueOptional("channel_name")),
            )?.trim();
            return conversationName === undefined
              ? { workspaceId, day }
              : { workspaceId, day, conversationName };
          }).pipe(Effect.catch(() => Effect.succeed(undefined)));
          yield* handle(request);
        }),
      select,
    };
  });

const makeHandlers = Effect.gen(function* () {
  const workflow = yield* SheetWorkflowHttpClient;
  const store = yield* BotCapabilityStore;
  const zero = yield* SheetZeroClient;
  return yield* makeScreenshotHandler({
    authorize: (server) =>
      loadInteractionWorkspaceCapabilities(
        workflow,
        zero.observeAuthorizationLoadWorkspaceCapabilities,
        server,
      ).pipe(
        Effect.map(
          (result) => result.workspaceId === server && result.capabilities.includes("monitor"),
        ),
      ),
    conversations: zero.getWorkspaceConversations,
    capture: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueScreenshot(response, workflow, store, input),
      ),
  });
});
type Handlers = Effect.Success<typeof makeHandlers>;
export const makeScreenshotPicker = (handler: Handlers) =>
  Effect.gen(function* () {
    const component = yield* makeButton({ custom_id: prefix }, handler.select);
    return Ix.messageComponent(
      Ix.idStartsWith(prefix),
      makeMessageComponent(component.data, component.handler).handle,
    );
  });
const makeScreenshotCommand = (handler: Handlers) =>
  Effect.gen(function* () {
    return yield* CommandHelper.makeCommand(
      (builder) =>
        builder
          .setName("screenshot")
          .setDescription("Day screenshot command")
          .addNumberOption(requiredDayOption("The day to capture"))
          .addStringOption(channelNameOption("Room to capture instead of the current running room"))
          .addStringOption(serverIdOption("The server to capture"))
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.BotDM,
            InteractionContextType.Guild,
            InteractionContextType.PrivateChannel,
          ),
      handler.submit,
    );
  });

export const screenshotCommandLayer = Layer.unwrap(
  makeHandlers.pipe(
    Effect.map((handler) =>
      Layer.mergeAll(
        registerGlobalCommandLayer(makeScreenshotCommand(handler)),
        registerGlobalAutocompleteLayer(makeScreenshotPicker(handler)),
        registerGlobalAutocompleteLayer(makeChannelNameAutocomplete("screenshot")),
      ),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      SheetWorkflowHttpClient.layer,
      SheetZeroClient.layer,
      MembersCache.layer.pipe(Layer.provide([prefixedUnstorageLayer, discordConfigLayer])),
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
