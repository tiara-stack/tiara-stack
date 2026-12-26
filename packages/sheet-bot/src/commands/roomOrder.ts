import { Ix } from "dfx";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Effect, Layer, Predicate, Schema } from "effect";
import { WorkspaceId } from "sheet-workflow-contracts/values";
import {
  BotCapabilityStore,
  type RoomOrdersCreateInput,
  type SheetWorkflowHttpClientShape,
} from "../services";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";
import {
  commandOption,
  contextAutocompleteDefinition,
  makeReads,
  resolveServer,
  roomValue,
  targetingLayer,
} from "./context";
import { loadInteractionWorkspaceCapabilities } from "./sheet";

const roomOrderEnqueueRejectedMessage = "I couldn't start the room order. Please try again.";
const roomOrderEnqueueUnauthorizedMessage = "You aren't allowed to create a room order.";
const roomOrderEnqueuePendingMessage =
  "The room order is still processing. I'll update this message when it finishes.";
export const enqueueRoomOrder = Effect.fn("roomOrder.enqueueWorkflow")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueRoomOrdersCreate">,
  capabilityStore: Pick<typeof BotCapabilityStore.Service, "issueResponseReference">,
  input: Omit<RoomOrdersCreateInput, "responseReference">,
) {
  yield* enqueueSheetWorkflow({
    response,
    operation: "room order",
    workspaceId: input.workspaceId,
    capabilityStore,
    makeInput: (responseReference) => ({ ...input, responseReference }),
    enqueue: workflowClient.enqueueRoomOrdersCreate,
    clientOwnsInvocationId: true,
    rejectedMessage: roomOrderEnqueueRejectedMessage,
    unauthorizedMessage: roomOrderEnqueueUnauthorizedMessage,
    pendingMessage: roomOrderEnqueuePendingMessage,
  });
});

export const requireOrderMonitor = (
  server: string,
  result: { workspaceId: string; capabilities: readonly string[] },
) =>
  result.workspaceId === server && result.capabilities.includes("monitor")
    ? Effect.void
    : Effect.fail(new Error(roomOrderEnqueueUnauthorizedMessage));

const reads = Effect.gen(function* () {
  const base = yield* makeReads;
  return {
    ...base,
    requireAccess: (server: string) =>
      loadInteractionWorkspaceCapabilities(base.workflow, base.observe, server).pipe(
        Effect.flatMap((result) => requireOrderMonitor(server, result)),
      ),
  };
});

type Server = Parameters<typeof roomValue>[0];
type Room = Parameters<typeof roomValue>[1];
const selectOrderRoom = (
  server: Server,
  rows: readonly Room[],
  ix: typeof Ix.Interaction.Service,
  override: unknown,
) => {
  const local = (ix.guild_id ?? ix.guild?.id) === server.id;
  const matches = rows.filter(
    (row) =>
      row.workspaceId === server.id &&
      row.running === true &&
      (override === undefined
        ? local && row.conversationId === ix.channel_id
        : roomValue(server, row) === override),
  );
  return matches.length === 1 ? matches[0] : undefined;
};
const orderOptions = (hour: unknown, healers: unknown) => {
  if (
    (hour !== undefined && !Predicate.isNumber(hour)) ||
    (healers !== undefined && !Predicate.isNumber(healers))
  )
    return;
  return {
    ...(hour === undefined ? {} : { hour }),
    ...(healers === undefined ? {} : { healNeeded: healers }),
  };
};
export const orderHandler = <R>(deps: {
  resolve: (server: unknown) => Effect.Effect<Server | undefined, unknown, Ix.Interaction>;
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  channels: (server: string) => Effect.Effect<ReadonlyMap<string, string>, unknown>;
  submit: (
    input: Omit<RoomOrdersCreateInput, "responseReference">,
  ) => Effect.Effect<unknown, unknown, R>;
}) =>
  Effect.gen(function* () {
    const response = yield* InteractionResponse;
    yield* response.deferReply({ flags: MessageFlags.Ephemeral });
    const ix = yield* Ix.Interaction;
    const option = (name: string) => commandOption(ix, name);
    const input = yield* Effect.gen(function* () {
      const server = yield* deps.resolve(option("server"));
      if (!server) return;
      const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(server.id);
      const room = selectOrderRoom(server, yield* deps.rooms(server.id), ix, option("room"));
      const overrides = orderOptions(option("hour"), option("healers"));
      if (
        !overrides ||
        !room?.name?.trim() ||
        !(yield* deps.channels(server.id)).has(room.conversationId)
      )
        return;
      return {
        workspaceId,
        conversationId: room.conversationId,
        conversationName: room.name.trim(),
        ...overrides,
      };
    }).pipe(
      Effect.timeout("30 seconds"),
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (!input)
      return yield* response.editReply({
        payload: {
          content:
            "Check monitor access and select a running room in the chosen server with /order.",
        },
      });
    return yield* deps.submit(input);
  });

const makeOrder = Effect.gen(function* () {
  const base = yield* reads;
  const store = yield* BotCapabilityStore;
  const handler = orderHandler({
    resolve: (explicit) =>
      Effect.flatMap(Ix.Interaction, (ix) =>
        resolveServer(base, ix.guild_id ?? ix.guild?.id, explicit),
      ),
    rooms: base.conversations,
    channels: base.channelNames,
    submit: (input) =>
      Effect.flatMap(InteractionResponse, (response) =>
        enqueueRoomOrder(response, base.workflow, store, input),
      ),
  });
  return yield* CommandHelper.makeCommand(
    (b) =>
      b
        .setName("order")
        .setDescription("Review a room order before sending it")
        .setIntegrationTypes(
          ApplicationIntegrationType.GuildInstall,
          ApplicationIntegrationType.UserInstall,
        )
        .setContexts(
          InteractionContextType.Guild,
          InteractionContextType.BotDM,
          InteractionContextType.PrivateChannel,
        )
        .addStringOption((o) =>
          o.setName("server").setDescription("Search servers by name").setAutocomplete(true),
        )
        .addStringOption((o) =>
          o
            .setName("room")
            .setDescription("Search running rooms in the selected server")
            .setAutocomplete(true),
        )
        .addNumberOption((o) => o.setName("hour").setDescription("Schedule hour"))
        .addNumberOption((o) => o.setName("healers").setDescription("Number of healers needed")),
    () => handler,
  );
});
export const roomOrderCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(makeOrder),
  ...(["server", "room"] as const).map((key) =>
    registerGlobalAutocompleteLayer(
      reads.pipe(Effect.map((base) => contextAutocompleteDefinition(base, key, "order"))),
    ),
  ),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      targetingLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
