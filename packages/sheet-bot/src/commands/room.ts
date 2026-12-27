import { loadInteractionWorkspaceCapabilities } from "./sheet";
import { Discord, DiscordREST, Ix } from "dfx";
import {
  ApplicationIntegrationType,
  ChannelType,
  InteractionContextType,
  ApplicationCommandOptionType,
} from "discord-api-types/v10";
import { Data, Effect, Layer, Option, Predicate } from "effect";
import {
  CommandHelper,
  InteractionResponse,
  type StringOptionBuilder,
} from "dfx-discord-utils/utils";
import { fitsRoomName, maximumRoomNameLength } from "sheet-workflow-contracts";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  SheetZeroClient,
  type BotCapabilityStoreShape,
  type SheetWorkflowHttpClientShape,
  type ConversationsSetLockdownInput,
  type ConversationsUpdateConfigAndDeliverInput,
} from "../services";
import { decodeWorkflowWorkspaceId, deferEphemeralReply } from "../utils/commandHelpers";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";
import {
  contextAutocomplete,
  denied,
  makeReads,
  resolveServer,
  roomChoices,
  roomValue,
  targetingLayer,
} from "./context";

type Server = { id: string; name: string };
type Room = NonNullable<ConversationsUpdateConfigAndDeliverInput["expectedRoom"]> & {
  workspaceId: string;
};
type Directory = (server: string) => Effect.Effect<readonly Server[], unknown>;
type Services = {
  resolve: (explicit: unknown) => Effect.Effect<Server | undefined, unknown, Ix.Interaction>;
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  channels: Directory;
  roles: Directory;
  monitor: (server: string) => Effect.Effect<string | undefined, unknown>;
  capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">;
  workflowClient: Pick<
    SheetWorkflowHttpClientShape,
    "enqueueConversationsDeliverConfig" | "enqueueConversationsUpdateConfigAndDeliver"
  >;
};

export const requireLockdownAccess = (
  server: string,
  result: { readonly workspaceId: string; readonly capabilities: readonly string[] },
) =>
  result.workspaceId === server &&
  result.capabilities.some((c) => c === "monitor" || c === "manage")
    ? Effect.void
    : Effect.fail(new Error(denied));

const interactionSubcommand = Effect.gen(function* () {
  const ix = yield* Ix.Interaction;
  const data = "data" in ix ? ix.data : undefined;
  const sub = data && "options" in data ? data.options?.[0] : undefined;
  return sub?.type === ApplicationCommandOptionType.Subcommand ? sub : undefined;
});

export const requireCheckinAccess = (
  server: string,
  result: Parameters<typeof requireLockdownAccess>[1],
) =>
  Effect.gen(function* () {
    if ((yield* interactionSubcommand)?.name === "edit")
      return yield* requireLockdownAccess(server, result);
    // Send and its follow-up components require monitor access.
    if (result.workspaceId !== server || !result.capabilities.includes("monitor"))
      return yield* Effect.fail(new Error(denied));
  });

const roomChannelTypes = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const channelTypes: Record<"room" | "lockdown", readonly ChannelType[]> = {
  room: roomChannelTypes,
  lockdown: [
    ...roomChannelTypes,
    ChannelType.GuildVoice,
    ChannelType.GuildCategory,
    ChannelType.GuildStageVoice,
    ChannelType.GuildForum,
    ChannelType.GuildMedia,
  ],
};

export const physicalChannels = (
  command: "room" | "lockdown",
  server: string,
  rows: readonly {
    id: string;
    type: number;
    guild_id?: string | null | undefined;
    name?: string | null | undefined;
  }[],
) =>
  rows.flatMap((row) =>
    row.guild_id === server && channelTypes[command].includes(row.type)
      ? [{ id: row.id, name: row.name ?? row.id }]
      : [],
  );

const makeServices = (command: "room" | "lockdown" | "checkin") =>
  Effect.gen(function* () {
    const base = yield* makeReads;
    const reads =
      command === "room"
        ? base
        : {
            ...base,
            requireAccess: (server: string) =>
              loadInteractionWorkspaceCapabilities(base.workflow, base.observe, server).pipe(
                Effect.flatMap((result) =>
                  command === "checkin"
                    ? requireCheckinAccess(server, result)
                    : requireLockdownAccess(server, result),
                ),
              ),
          };
    const rest = yield* DiscordREST;
    const zero = yield* SheetZeroClient;
    return {
      servers: reads.servers,
      channelNames: reads.channelNames,
      search: (query: string) => contextAutocomplete(reads, query),
      resolve: (explicit: unknown) =>
        Effect.gen(function* () {
          const ix = yield* Ix.Interaction;
          return yield* resolveServer(reads, ix.guild_id ?? ix.guild?.id, explicit);
        }),
      rooms: zero.getWorkspaceConversations,
      channels: (server: string) =>
        rest
          .listGuildChannels(server)
          .pipe(
            Effect.map((rows) =>
              physicalChannels(command === "checkin" ? "room" : command, server, rows),
            ),
          ),
      roles: (server: string) =>
        rest
          .listGuildRoles(server)
          .pipe(Effect.map((rows) => rows.filter((role) => role.id !== server))),
      monitor: (server: string) =>
        zero
          .getWorkspaceConfig(server)
          .pipe(
            Effect.map(
              (config) => Option.getOrUndefined(config)?.monitorConversationId ?? undefined,
            ),
          ),
      capabilityStore: yield* BotCapabilityStore,
      workflowClient: yield* SheetWorkflowHttpClient,
    };
  });

export const checkinServices = makeServices("checkin");
const services = makeServices("room");
const lockdownServices = makeServices("lockdown");
const options = Effect.gen(function* () {
  const args = (yield* interactionSubcommand)?.options;
  return (key: string) => args?.find((o) => o.name === key)?.value;
});
const scopedRooms = (svc: Services, server: Server) =>
  svc
    .rooms(server.id)
    .pipe(Effect.map((rows) => rows.filter((row) => row.workspaceId === server.id)));

type Action = "status" | "set" | "unset";
type RoomOptions = Effect.Success<typeof options>;
type Selection = {
  server: Server;
  rows: readonly Room[];
  localChannel: string | undefined;
  option: RoomOptions;
};
type Assignment = NonNullable<ConversationsUpdateConfigAndDeliverInput["expectedRoom"]>;
type AssignmentPatch = Pick<Assignment, "conversationId"> &
  ConversationsUpdateConfigAndDeliverInput["patch"];
class InvalidSelection extends Data.TaggedError("InvalidSelection")<{ message: string }> {}
const invalid = (message: string) => Effect.fail(new InvalidSelection({ message }));

const resolveSelection = (svc: Services) =>
  Effect.gen(function* () {
    const option = yield* options;
    const server = yield* svc.resolve(option("server"));
    if (!server) return yield* invalid(denied);
    const ix = yield* Ix.Interaction;
    const local = (ix.guild_id ?? ix.guild?.id) === server.id;
    return {
      server,
      option,
      rows: yield* scopedRooms(svc, server),
      localChannel: local ? ix.channel_id : undefined,
    };
  });

const existingRoom = ({ option, server, rows, localChannel }: Selection) => {
  const selected = option("room");
  const matches =
    selected === undefined
      ? rows.filter((row) => row.running && row.conversationId === localChannel)
      : rows.filter((row) => roomValue(server, row) === selected);
  const room = matches[0];
  if (matches.length !== 1 || !room) return invalid("Choose a room in the target server.");
  return Effect.succeed(room);
};

const selectForSet = (selection: Selection) =>
  Effect.gen(function* () {
    const { option, rows } = selection;
    const name = option("name");
    if (name === undefined) return yield* existingRoom(selection);
    if (
      option("room") !== undefined ||
      typeof name !== "string" ||
      !name.trim() ||
      rows.some((row) => row.name === name.trim())
    ) {
      return yield* invalid("Choose an existing room or enter a unique new name in this server.");
    }
    if (!fitsRoomName(name.trim()))
      return yield* invalid(
        "Choose a shorter room name. Backticks count twice toward the " +
          maximumRoomNameLength +
          " character limit.",
      );
    return { name: name.trim(), roleId: null, checkinConversationId: null };
  });

const runningChannel = ({ option, localChannel }: Selection, source: Room | undefined) => {
  const localDefault =
    localChannel === undefined ? undefined : (source?.conversationId ?? localChannel);
  const channel = option("channel") ?? localDefault;
  if (typeof channel !== "string") return invalid("Choose a running channel in the target server.");
  return Effect.succeed(channel);
};

const setAssignment = (svc: Services, selection: Selection) =>
  Effect.gen(function* () {
    const room = yield* selectForSet(selection);
    if (!room.name?.trim()) return yield* invalid("Check your room settings.");
    const source = "conversationId" in room ? room : undefined;
    const { option } = selection;
    const conversationId = yield* runningChannel(selection, source);
    const roleId = option("role") ?? room.roleId;
    const checkinConversationId = option("checkin_channel") ?? room.checkinConversationId;
    if (!validDestination(roleId) || !validDestination(checkinConversationId))
      return yield* invalid("Check your room settings.");
    const assignment = {
      conversationId,
      name: room.name,
      running: true,
      roleId,
      checkinConversationId,
    };
    yield* validateAssignment(svc, selection, source, assignment);
    return { source, assignment };
  });
const validDestination = Predicate.or(Predicate.isNull, Predicate.isString);

const unsetAssignment = (selection: Selection) =>
  Effect.gen(function* () {
    const source = yield* existingRoom(selection);
    const { option } = selection;
    const channel = option("channel");
    const checkin = option("checkin_channel");
    const role = option("role");
    const flags = [channel, checkin, role];
    const stop = flags.every(Predicate.isUndefined) || channel === true;
    if (!stop && !flags.includes(true)) return yield* invalid("Select a setting to clear.");
    return {
      source,
      assignment: {
        conversationId: source.conversationId,
        name: source.name,
        // The full snapshot guards against stale changes. Only submit requested clears.
        ...(stop ? { running: false } : {}),
        ...(role === true ? { roleId: null } : {}),
        ...(checkin === true ? { checkinConversationId: null } : {}),
      },
    };
  });

const validateChannels = (svc: Services, server: string, assignment: AssignmentPatch) =>
  Effect.gen(function* () {
    const { conversationId, checkinConversationId } = assignment;
    const channels = yield* svc.channels(server);
    if (
      !channels.some((c) => c.id === conversationId) ||
      (Predicate.isString(checkinConversationId) &&
        !channels.some((c) => c.id === checkinConversationId)) ||
      conversationId === (yield* svc.monitor(server))
    ) {
      return yield* invalid(
        "Choose valid running and check-in channels in the target server. The monitor channel cannot run a room.",
      );
    }
  });

const validateAssignment = (
  svc: Services,
  selection: Selection,
  source: Room | undefined,
  assignment: AssignmentPatch,
) =>
  Effect.gen(function* () {
    const { server, rows } = selection;
    yield* validateChannels(svc, server.id, assignment);
    if (rows.some((row) => row.conversationId === assignment.conversationId && row !== source)) {
      return yield* invalid("That channel is already assigned. Choose another channel.");
    }
    const { roleId } = assignment;
    if (
      Predicate.isString(roleId) &&
      (roleId === server.id || !(yield* svc.roles(server.id)).some((role) => role.id === roleId))
    ) {
      return yield* invalid("Choose a role in the target server.");
    }
  });

const snapshot = (room: Room): Assignment => {
  const { conversationId, name, running, roleId, checkinConversationId } = room;
  return {
    conversationId,
    name,
    running,
    roleId,
    checkinConversationId,
    moveInvocationId: room.moveInvocationId,
  };
};

const run = (svc: Services, action: Action) =>
  Effect.gen(function* () {
    const response = yield* deferEphemeralReply;
    const selection = yield* resolveSelection(svc);
    const workspaceId = yield* decodeWorkflowWorkspaceId(selection.server.id);
    const common = {
      response,
      workspaceId,
      capabilityStore: svc.capabilityStore,
      clientOwnsInvocationId: true,
      operation: "room configuration",
      rejectedMessage: "I couldn't complete the room request. Check your selections.",
      unauthorizedMessage: denied,
      pendingMessage: "The room request is still processing.",
    };
    if (action === "status") {
      const room = yield* existingRoom(selection);
      return yield* enqueueSheetWorkflow({
        ...common,
        makeInput: (responseReference) => ({
          workspaceId,
          conversationId: room.conversationId,
          expectedRoom: snapshot(room),
          responseReference,
        }),
        enqueue: svc.workflowClient.enqueueConversationsDeliverConfig,
      });
    }
    const { source, assignment } = yield* action === "set"
      ? setAssignment(svc, selection)
      : unsetAssignment(selection);
    const { conversationId, ...patch } = assignment;
    yield* enqueueSheetWorkflow({
      ...common,
      makeInput: (responseReference): ConversationsUpdateConfigAndDeliverInput => ({
        workspaceId,
        conversationId,
        responseReference,
        expectedRoom: source ? snapshot(source) : null,
        patch,
      }),
      enqueue: svc.workflowClient.enqueueConversationsUpdateConfigAndDeliver,
    });
  }).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const response = yield* InteractionResponse;
        yield* response.editReply({
          payload: { content: error instanceof InvalidSelection ? error.message : denied },
        });
      }),
    ),
  );

export const makeRoomCommand = (svc: Services) =>
  Effect.gen(function* () {
    const status = yield* CommandHelper.makeSubCommand(
      (b) =>
        b
          .setName("status")
          .setDescription("Inspect a room privately")
          .addStringOption(roomServerOption)
          .addStringOption(roomOption),
      () => run(svc, "status"),
    );
    const set = yield* CommandHelper.makeSubCommand(
      (b) =>
        b
          .setName("set")
          .setDescription("Create or move a running room")
          .addStringOption(roomServerOption)
          .addStringOption(roomOption)
          .addStringOption((o) =>
            o
              .setName("name")
              .setMaxLength(maximumRoomNameLength)
              .setDescription("New room name only. To move a room, select it instead."),
          )
          .addStringOption((o) =>
            o
              .setName("channel")
              .setDescription("Running channel, required for remote setup")
              .setAutocomplete(true),
          )
          .addStringOption((o) =>
            o
              .setName("checkin_channel")
              .setDescription("Check-in destination")
              .setAutocomplete(true),
          )
          .addStringOption((o) =>
            o.setName("role").setDescription("Lockdown role").setAutocomplete(true),
          ),
      () => run(svc, "set"),
    );
    const unset = yield* CommandHelper.makeSubCommand(
      (b) =>
        b
          .setName("unset")
          .setDescription("Stop running a room or clear individual settings")
          .addStringOption(roomServerOption)
          .addStringOption(roomOption)
          .addBooleanOption((o) =>
            o
              .setName("channel")
              .setDescription("Stop running here. Default when no settings are selected."),
          )
          .addBooleanOption((o) =>
            o.setName("checkin_channel").setDescription("Use the running channel for check-ins"),
          )
          .addBooleanOption((o) => o.setName("role").setDescription("Clear the lockdown role")),
      () => run(svc, "unset"),
    );
    return yield* CommandHelper.makeCommand(
      (b) =>
        b
          .setName("room")
          .setDescription("Manage running rooms")
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.Guild,
            InteractionContextType.BotDM,
            InteractionContextType.PrivateChannel,
          )
          .addSubcommand(() => status.data)
          .addSubcommand(() => set.data)
          .addSubcommand(() => unset.data),
      (command) =>
        command.subCommands({ status: status.handler, set: set.handler, unset: unset.handler }),
    );
  });

export const roomServerOption = (o: StringOptionBuilder) =>
  o.setName("server").setDescription("Search servers by name").setAutocomplete(true);
export const runningRoomOption = (o: StringOptionBuilder) =>
  o.setName("room").setDescription("Choose a running room").setAutocomplete(true);
const roomOption = (o: StringOptionBuilder) =>
  o.setName("room").setDescription("Select an existing room in this server").setAutocomplete(true);

type SearchServices = Services & Pick<Effect.Success<typeof services>, "search" | "channelNames">;
export const roomAutocompleteDefinition = (
  svc: SearchServices,
  key: "room" | "server" | "channel" | "checkin_channel" | "role",
  command: "room" | "lockdown" | "checkin" | "kick" = "room",
) =>
  Ix.autocomplete(
    Ix.option(command, key),
    Effect.gen(function* () {
      const query = String(yield* Ix.focusedOptionValue);
      const choices = yield* Effect.gen(function* () {
        if (key === "server") return yield* svc.search(query);
        const server = yield* svc.resolve((yield* options)("server"));
        if (!server) return [];
        if (key === "room") {
          const rows = yield* scopedRooms(svc, server);
          const items = yield* roomChoices(
            svc,
            server,
            command === "checkin" || command === "kick" ? rows.filter((r) => r.running) : rows,
            query,
          );
          return items.map(({ label, value }) => ({ name: label, value }));
        }
        const items = yield* (key === "role" ? svc.roles : svc.channels)(server.id);
        return items
          .filter((row) => row.name.toLowerCase().includes(query.toLowerCase()))
          .slice(0, 25)
          .map((row) => ({ name: row.name.slice(0, 74) + " · " + row.id, value: row.id }));
      }).pipe(
        Effect.timeout("2 seconds"),
        Effect.catch(() => Effect.succeed([])),
      );
      return Ix.response({
        type: Discord.InteractionCallbackTypes.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
        data: { choices },
      });
    }),
  );

const lockdownActions = {
  setup: { description: "Set up lockdown permissions", enabled: true },
  undo: { description: "Remove all channel permission overwrites", enabled: false },
} as const;

type LockdownServices = Pick<Services, "resolve" | "channels" | "capabilityStore"> & {
  workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueConversationsSetLockdown">;
};
export const makeLockdownCommand = (svc: LockdownServices) =>
  Effect.gen(function* () {
    const action = (name: keyof typeof lockdownActions) =>
      CommandHelper.makeSubCommand(
        (b) =>
          b
            .setName(name)
            .setDescription(lockdownActions[name].description)
            .addStringOption((o) =>
              o
                .setName("channel")
                .setDescription("Physical channel to update")
                .setRequired(true)
                .setAutocomplete(true),
            )
            .addStringOption(roomServerOption),
        () =>
          Effect.gen(function* () {
            const response = yield* deferEphemeralReply;
            const option = yield* options;
            const server = yield* svc.resolve(option("server"));
            const conversationId = option("channel");
            if (
              !server ||
              typeof conversationId !== "string" ||
              !(yield* svc.channels(server.id)).some((c) => c.id === conversationId)
            ) {
              return yield* invalid(denied);
            }
            const workspaceId = yield* decodeWorkflowWorkspaceId(server.id);
            yield* enqueueSheetWorkflow({
              response,
              workspaceId,
              capabilityStore: svc.capabilityStore,
              clientOwnsInvocationId: true,
              operation: "channel lockdown",
              rejectedMessage: "I couldn't update channel permissions.",
              unauthorizedMessage: denied,
              pendingMessage: "The lockdown request is still processing.",
              makeInput: (responseReference): ConversationsSetLockdownInput => ({
                workspaceId,
                conversationId,
                enabled: lockdownActions[name].enabled,
                responseReference,
              }),
              enqueue: svc.workflowClient.enqueueConversationsSetLockdown,
            });
          }).pipe(
            Effect.catch(() =>
              Effect.gen(function* () {
                const response = yield* InteractionResponse;
                yield* response.editReply({ payload: { content: denied } });
              }),
            ),
          ),
      );
    const setup = yield* action("setup");
    const undo = yield* action("undo");
    return yield* CommandHelper.makeCommand(
      (b) =>
        b
          .setName("lockdown")
          .setDescription("Manage channel lockdown")
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.Guild,
            InteractionContextType.BotDM,
            InteractionContextType.PrivateChannel,
          )
          .addSubcommand(() => setup.data)
          .addSubcommand(() => undo.data),
      (command) => command.subCommands({ setup: setup.handler, undo: undo.handler }),
    );
  });
export const roomCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(lockdownServices.pipe(Effect.flatMap(makeLockdownCommand))),
  ...(["server", "channel"] as const).map((key) =>
    registerGlobalAutocompleteLayer(
      lockdownServices.pipe(Effect.map((svc) => roomAutocompleteDefinition(svc, key, "lockdown"))),
    ),
  ),
  registerGlobalCommandLayer(services.pipe(Effect.flatMap(makeRoomCommand))),
  ...(["server", "room", "channel", "checkin_channel", "role"] as const).map((key) =>
    registerGlobalAutocompleteLayer(
      services.pipe(Effect.map((svc) => roomAutocompleteDefinition(svc, key))),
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
