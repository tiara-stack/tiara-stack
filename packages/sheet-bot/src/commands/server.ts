import { InteractionsRegistry } from "dfx/gateway";
import { DiscordREST, Ix } from "dfx/index";
import {
  ApplicationIntegrationType,
  ChannelType,
  InteractionContextType,
} from "discord-api-types/v10";
import { Effect, Layer, Option, Predicate, Schema } from "effect";
import {
  CommandHelper,
  InteractionResponse,
  makeForkedMessageComponentHandler,
  provideInteractionResponse,
  provideInteractionToken,
} from "dfx-discord-utils/utils";
import { ClearServerChannelId, clearServerChannelPrefix } from "sheet-bot-api";
import { discordGatewayLayer } from "../discord/gateway";
import { discordApplicationLayer } from "../discord/application";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  BotCapabilityStore,
  SheetWorkflowHttpClient,
  type BotCapabilityStoreShape,
  type SheetWorkflowHttpClientShape,
  type WorkspacesDeliverConfigInput,
  type WorkspacesSetMonitorRoleAndDeliverInput,
  type WorkspacesUpdateConfigAndDeliverInput,
} from "../services";
import {
  serverOption,
  deferEphemeralReply,
  requireResolvedId,
  resolveWorkspaceId,
} from "../utils/commandHelpers";
import {
  beginServerCommand,
  makeServerResolver,
  serverAutocomplete,
  type ServerResolver,
} from "./serverTargets";
import { targetingLayer, invocationGuildId } from "./context";
import { enqueueSheetWorkflow } from "../utils/sheetWorkflowMigration";

type ServerServices = {
  readonly resolve: ServerResolver;
  readonly capabilityStore: Pick<BotCapabilityStoreShape, "issueResponseReference">;
  readonly workflowClient: Pick<
    SheetWorkflowHttpClientShape,
    | "enqueueWorkspacesDeliverConfig"
    | "enqueueWorkspacesSetMonitorRoleAndDeliver"
    | "enqueueWorkspacesUpdateConfigAndDeliver"
  >;
};
type WorkspaceId = WorkspacesDeliverConfigInput["workspaceId"];
type Destination = NonNullable<WorkspacesDeliverConfigInput["inspectChannel"]>;

const makeServerWorkflowOptions = (services: ServerServices, workspaceId: WorkspaceId) =>
  Effect.gen(function* () {
    const response = yield* InteractionResponse;
    return {
      response,
      workspaceId,
      capabilityStore: services.capabilityStore,
      clientOwnsInvocationId: true,
      rejectedMessage: "I couldn't update the server configuration. Please try again.",
      unauthorizedMessage: "You aren't allowed to manage that server.",
      pendingMessage:
        "The server configuration request is still processing. I'll update this message when it finishes.",
    };
  });

const inspect = (
  services: ServerServices,
  workspaceId: WorkspaceId,
  inspectChannel?: Destination,
) =>
  Effect.gen(function* () {
    yield* enqueueSheetWorkflow({
      ...(yield* makeServerWorkflowOptions(services, workspaceId)),
      operation: "the server config list",
      makeInput: (responseReference): WorkspacesDeliverConfigInput => ({
        workspaceId,
        responseReference,
        ...(inspectChannel === undefined ? {} : { inspectChannel }),
      }),
      enqueue: services.workflowClient.enqueueWorkspacesDeliverConfig,
    });
  });

const update = (
  services: ServerServices,
  workspaceId: WorkspaceId,
  patch: WorkspacesUpdateConfigAndDeliverInput["patch"],
) =>
  Effect.gen(function* () {
    yield* enqueueSheetWorkflow({
      ...(yield* makeServerWorkflowOptions(services, workspaceId)),
      operation: "the server configuration update",
      makeInput: (responseReference) => ({ workspaceId, responseReference, patch }),
      enqueue: services.workflowClient.enqueueWorkspacesUpdateConfigAndDeliver,
    });
  });

const channelPatch = {
  monitor: (monitorConversationId) => ({ monitorConversationId }),
  announcement: (announcementConversationId) => ({ announcementConversationId }),
} satisfies Record<
  Destination,
  (id: string | null) => WorkspacesUpdateConfigAndDeliverInput["patch"]
>;

const monitorActions = {
  add: { description: "Add a monitor role", enabled: true },
  remove: { description: "Remove a monitor role", enabled: false },
} as const;

// Discord resolves native channel and role options in the invoking guild.
const isLocalSelection = (workspaceId: WorkspaceId, selection: unknown, rawId: unknown) =>
  Effect.gen(function* () {
    const interaction = yield* Ix.Interaction;
    return (
      invocationGuildId(interaction) === workspaceId &&
      Predicate.hasProperty(selection, "id") &&
      selection.id === rawId &&
      (!Predicate.hasProperty(selection, "guild_id") || selection.guild_id === workspaceId)
    );
  });

const monitorRole = <const Name extends keyof typeof monitorActions>(
  services: ServerServices,
  name: Name,
) =>
  CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName(name)
        .setDescription(monitorActions[name].description)
        .addRoleOption((option) =>
          option.setName("role").setDescription("Monitor role").setRequired(true),
        )
        .addStringOption(serverOption),
    Effect.fn(`server.monitor.${name}`)(function* (command) {
      const target = yield* beginServerCommand(command, services.resolve);
      if (!target) return;
      const { response, workspaceId } = target;
      const role = Option.getOrUndefined(command.optionRoleValueOptional("role"));
      if (
        !(yield* isLocalSelection(
          workspaceId,
          role,
          Option.getOrUndefined(command.optionValueOptional("role")),
        ))
      ) {
        return yield* response.editReply({
          payload: { content: "Choose a role from the target server." },
        });
      }
      const roleId = yield* requireResolvedId(role, "role");
      yield* enqueueSheetWorkflow({
        ...(yield* makeServerWorkflowOptions(services, workspaceId)),
        operation: "the monitor role update",
        makeInput: (responseReference): WorkspacesSetMonitorRoleAndDeliverInput => ({
          workspaceId,
          responseReference,
          roleId,
          enabled: monitorActions[name].enabled,
        }),
        enqueue: services.workflowClient.enqueueWorkspacesSetMonitorRoleAndDeliver,
      });
    }),
  );

const channelCommand = <const Name extends Destination>(services: ServerServices, name: Name) =>
  CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName(`${name}-channel` as const)
        .setDescription(`Inspect, set or clear the ${name} channel`)
        .addChannelOption((option) =>
          option
            .setName("channel")
            .setDescription("Choose a destination or omit to inspect")
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
        )
        .addStringOption(serverOption),
    Effect.fn(`server.${name}-channel`)(function* (command) {
      const target = yield* beginServerCommand(command, services.resolve);
      if (!target) return;
      const selected = command.optionValueOptional("channel");
      if (Option.isNone(selected)) return yield* inspect(services, target.workspaceId, name);
      const channel = Option.getOrUndefined(command.optionChannelValueOptional("channel"));
      if (
        !channel ||
        (channel.type !== ChannelType.GuildText &&
          channel.type !== ChannelType.GuildAnnouncement) ||
        !(yield* isLocalSelection(target.workspaceId, channel, selected.value))
      ) {
        return yield* target.response.editReply({
          payload: { content: "Choose a text or announcement channel from the target server." },
        });
      }
      yield* update(
        services,
        target.workspaceId,
        channelPatch[name](yield* requireResolvedId(channel, "channel")),
      );
    }),
  );

export const makeServerCommand = (services: ServerServices) =>
  Effect.gen(function* () {
    const status = yield* CommandHelper.makeSubCommand(
      (builder) =>
        builder
          .setName("status")
          .setDescription("Show the server configuration")
          .addStringOption(serverOption),
      Effect.fn("server.status")(function* (command) {
        const target = yield* beginServerCommand(command, services.resolve);
        if (!target) return;
        const { workspaceId } = target;
        yield* inspect(services, workspaceId);
      }),
    );
    const add = yield* monitorRole(services, "add");
    const remove = yield* monitorRole(services, "remove");
    const monitor = yield* CommandHelper.makeSubCommandGroup(
      (builder) =>
        builder
          .setName("monitor")
          .setDescription("Manage monitor roles")
          .addSubcommand(() => add.data)
          .addSubcommand(() => remove.data),
      (command) => command.subCommands({ add: add.handler, remove: remove.handler }),
    );
    const checkin = yield* CommandHelper.makeSubCommand(
      (builder) =>
        builder
          .setName("checkin")
          .setDescription("Set whether automatic check-in is enabled")
          .addBooleanOption((option) =>
            option
              .setName("auto_checkin")
              .setDescription("Enable automatic check-in")
              .setRequired(true),
          )
          .addStringOption(serverOption),
      Effect.fn("server.checkin")(function* (command) {
        const target = yield* beginServerCommand(command, services.resolve);
        if (!target) return;
        const { workspaceId } = target;
        yield* update(services, workspaceId, {
          autoCheckin: command.optionValue("auto_checkin"),
        });
      }),
    );
    const monitorChannel = yield* channelCommand(services, "monitor");
    const announcementChannel = yield* channelCommand(services, "announcement");
    return yield* CommandHelper.makeCommand(
      (builder) =>
        builder
          .setName("server")
          .setDescription("Server commands")
          .addSubcommand(() => status.data)
          .addSubcommandGroup(() => monitor.data)
          .addSubcommand(() => checkin.data)
          .addSubcommand(() => monitorChannel.data)
          .addSubcommand(() => announcementChannel.data)
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.BotDM,
            InteractionContextType.Guild,
            InteractionContextType.PrivateChannel,
          ),
      (command) =>
        command.subCommands({
          status: status.handler,
          monitor: monitor.handler,
          checkin: checkin.handler,
          "monitor-channel": monitorChannel.handler,
          "announcement-channel": announcementChannel.handler,
        }),
    );
  });

const clearServerChannel = (services: ServerServices) =>
  Effect.gen(function* () {
    const response = yield* deferEphemeralReply;
    const { custom_id: customId } = yield* Ix.MessageComponentData;
    const control = Schema.decodeUnknownOption(ClearServerChannelId)(customId);
    if (Option.isNone(control)) {
      return yield* response.editReply({
        payload: { content: "Invalid channel control. Inspect the server setting again." },
      });
    }
    const [, destination, , server] = control.value;
    yield* update(
      services,
      yield* resolveWorkspaceId(Option.some(server)),
      channelPatch[destination](null),
    );
  });

const serverServices = Effect.gen(function* () {
  return {
    resolve: yield* makeServerResolver,
    workflowClient: yield* SheetWorkflowHttpClient,
    capabilityStore: yield* BotCapabilityStore,
  };
});

const makeGlobalServerCommand = Effect.gen(function* () {
  const serverCommand = yield* makeServerCommand(yield* serverServices);

  return CommandHelper.makeGlobalCommand(
    serverCommand.data,
    serverCommand.handler /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as never /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
  );
});

export const makeClearServerChannelComponent = (services: ServerServices) =>
  Effect.gen(function* () {
    const runClear = yield* makeForkedMessageComponentHandler(clearServerChannel(services));
    const rest = yield* DiscordREST;
    return Ix.messageComponent(
      Ix.idStartsWith(clearServerChannelPrefix),
      provideInteractionToken(
        provideInteractionResponse(
          "command",
          Effect.gen(function* () {
            const response = yield* InteractionResponse;
            yield* runClear();
            const initial = yield* response.awaitInitialResponse;
            return { files: initial.files, ...initial.payload };
          }),
        ),
      ).pipe(Effect.provideService(DiscordREST, rest)),
    );
  });

export const serverCommandLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* InteractionsRegistry;
    const command = yield* makeGlobalServerCommand;
    const clear = yield* makeClearServerChannelComponent(yield* serverServices);
    const autocomplete = yield* serverAutocomplete("server");
    yield* registry.register(
      Ix.builder.add(command).add(clear).add(autocomplete).catchAllCause(Effect.log),
    );
  }),
).pipe(
  Layer.provide(
    Layer.mergeAll(
      discordGatewayLayer,
      discordApplicationLayer,
      targetingLayer,
      BotCapabilityStore.layer.pipe(Layer.provide(prefixedUnstorageLayer)),
    ),
  ),
);
