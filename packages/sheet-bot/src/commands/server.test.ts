import { resolveWorkspaceId } from "../utils/commandHelpers";
import { expect, it } from "@effect/vitest";
import { DiscordREST, Ix } from "dfx";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import type { APIChatInputApplicationCommandInteraction } from "dfx/types";
import {
  InteractionResponse,
  InteractionToken,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandOptionType as Type,
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  InteractionType,
  Locale,
  MessageFlags,
  MessageType,
  type APIMessageComponentInteraction,
  RoleFlags,
} from "discord-api-types/v10";
import { Context, Effect, ConfigProvider, Deferred, Layer, Schema } from "effect";
import { HttpClient } from "effect/unstable/http";
import { ResponseReference, serverChannelControls } from "sheet-bot-api";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { toDiscordMessagePayload } from "../discord/renderSheetMessage";
import { makeClearServerChannelComponent, makeServerCommand } from "./server";

it.effect("registers direct server settings and groups monitor role changes", () =>
  Effect.gen(function* () {
    const command = yield* makeServerCommand({
      resolve: resolveWorkspaceId,
      capabilityStore: { issueResponseReference: () => Effect.die("unexpected reference") },
      workflowClient: {
        enqueueWorkspacesDeliverConfig: () => Effect.die("unexpected read"),
        enqueueWorkspacesUpdateConfigAndDeliver: () => Effect.die("unexpected update"),
        enqueueWorkspacesSetMonitorRoleAndDeliver: () => Effect.die("unexpected role"),
      },
    });
    expect(command.data.options.map((option) => option.name)).toEqual([
      "status",
      "monitor",
      "checkin",
      "monitor-channel",
      "announcement-channel",
    ]);
    expect(command.data.options[1].options.map((option) => option.name)).toEqual(["add", "remove"]);
  }),
);

const guild = "123456789012345680";
const other = "123456789012345682";
const id = "123456789012345683";
const responseReference = Schema.decodeUnknownSync(ResponseReference)("opaque-response-reference");
const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");
const resolved: NonNullable<APIChatInputApplicationCommandInteraction["data"]["resolved"]> = {
  channels: {
    [id]: {
      id,
      permissions: "0",
      type: ChannelType.GuildText,
      name: "staff",
    },
  },
  roles: {
    [id]: {
      id,
      name: "monitor",
      permissions: "0",
      position: 1,
      color: 0,
      colors: { primary_color: 0, secondary_color: null, tertiary_color: null },
      hoist: false,
      managed: false,
      mentionable: false,
      icon: null,
      unicode_emoji: null,
      flags: RoleFlags.InPrompt,
    },
  },
};

const ServerTranscript = Context.Service<{
  calls: unknown[];
  controls: string[];
  replies: unknown[];
}>("test/ServerTranscript");
const serverTranscriptLayer = Layer.sync(ServerTranscript, () => ({
  calls: [],
  controls: [],
  replies: [],
}));
const run = (
  options: NonNullable<APIChatInputApplicationCommandInteraction["data"]["options"]>,
  customId?: string,
  selection = resolved,
) =>
  Effect.gen(function* () {
    const interaction: APIChatInputApplicationCommandInteraction = {
      id: "123456789012345678",
      application_id: "application-1",
      type: InteractionType.ApplicationCommand,
      data: {
        id: "command-1",
        name: "server",
        type: ApplicationCommandType.ChatInput,
        options,
        resolved: selection,
      },
      user: {
        id: "123456789012345679",
        username: "test-user",
        discriminator: "0001",
        global_name: "test-user",
        avatar: null,
      },
      channel_id: "123456789012345681",
      channel: { id: "123456789012345681", type: ChannelType.GuildText },
      token: "interaction-token",
      version: 1,
      app_permissions: "0",
      locale: Locale.EnglishUS,
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 8000000,
      guild: { id: guild, features: [], locale: Locale.EnglishUS },
    };
    const done = yield* Deferred.make<void>();
    const { calls, controls, replies } = yield* ServerTranscript;
    const capture = <const Identity extends string>(contractIdentity: Identity, input: unknown) =>
      Effect.gen(function* () {
        calls.push(input);
        yield* Deferred.succeed(done, undefined);
        return { invocationId, contractIdentity, wireVersion: "1" as const };
      });
    const services: Parameters<typeof makeServerCommand>[0] = {
      resolve: resolveWorkspaceId,
      capabilityStore: {
        issueResponseReference: ({ workspaceId, permittedOperations }) => {
          calls.push({ workspaceId, permittedOperations });
          return Effect.succeed(responseReference);
        },
      },
      workflowClient: {
        enqueueWorkspacesDeliverConfig: (input) => {
          if (input.inspectChannel) {
            const message = toDiscordMessagePayload({
              components: serverChannelControls(input.workspaceId, input.inspectChannel, id),
            });
            const row = message.components?.[0];
            const button = row && "components" in row ? row.components[0] : undefined;
            if (!button || button.type !== ComponentType.Button || !button.custom_id) {
              return Effect.die("Missing Clear button");
            }
            expect(button.label).toBe(`Clear ${input.inspectChannel} channel`);
            expect(button.disabled).toBe(false);
            controls.push(button.custom_id);
          }
          return capture("workspaces.deliverConfig", input);
        },
        enqueueWorkspacesUpdateConfigAndDeliver: (input) =>
          capture("workspaces.updateConfigAndDeliver", input),
        enqueueWorkspacesSetMonitorRoleAndDeliver: (input) =>
          capture("workspaces.setMonitorRoleAndDeliver", input),
      },
    };
    const unexpected = () => Effect.die("unexpected interaction response");
    const response: CommandInteractionResponseContext = {
      getAcknowledgementState: Effect.succeed("deferred-reply"),
      reply: unexpected,
      showModal: unexpected,
      replyWithFiles: unexpected,
      deferReply: (payload) =>
        Effect.sync(() => {
          replies.push(payload);
          return true;
        }),
      followUp: unexpected,
      editReply: ({ payload }) => {
        replies.push(payload);
        return Deferred.succeed(done, undefined);
      },
      editReplyWithFiles: unexpected,
      respondWithError: (error) => Deferred.die(done, error),
      awaitInitialResponse: Deferred.await(done).pipe(
        Effect.as({ files: [], payload: { type: 5 as const } }),
      ),
    };
    const command = yield* makeServerCommand(services);
    yield* Effect.gen(function* () {
      if (customId === undefined) return yield* command.handler(new CommandHelper(interaction));
      const click = {
        ...interaction,
        type: InteractionType.MessageComponent,
        data: { component_type: ComponentType.Button, custom_id: customId },
        message: {
          id: "123456789012345684",
          channel_id: interaction.channel_id,
          author: {
            id: "123456789012345685",
            username: "TiaraBot",
            discriminator: "0001",
            global_name: null,
            avatar: null,
            bot: true,
          },
          type: MessageType.Default,
          timestamp: "2026-01-01T00:00:00Z",
          edited_timestamp: null,
          content: "",
          tts: false,
          mention_everyone: false,
          mentions: [],
          mention_roles: [],
          attachments: [],
          embeds: [],
          pinned: false,
          flags: MessageFlags.Ephemeral,
        },
      } satisfies APIMessageComponentInteraction;
      const component = yield* makeClearServerChannelComponent(services).pipe(
        Effect.provide(
          Layer.mock(DiscordREST, {
            httpClient: HttpClient.make(unexpected),
            withFormData: () => unexpected,
            withFiles: () => unexpected,
            updateOriginalWebhookMessage: (_applicationId, _token, edit) =>
              Effect.gen(function* () {
                replies.push(edit.payload);
                yield* Deferred.succeed(done, undefined);
                return {
                  ...click.message,
                  components: [],
                  author: {
                    ...click.message.author,
                    public_flags: 0,
                    flags: 0,
                    primary_guild: null,
                  },
                };
              }),
          }),
        ),
      );
      expect(component.predicate(customId)).toBe(true);
      const initial = yield* component.handle.pipe(
        Effect.provideService(Ix.Interaction, click),
        Effect.provideService(Ix.MessageComponentData, click.data),
      );
      expect(initial).toMatchObject({ type: 5, data: { flags: MessageFlags.Ephemeral } });
      if ("data" in initial) replies.unshift(initial.data);
      yield* Deferred.await(done);
    }).pipe(
      Effect.provideService(InteractionResponse, response),
      Effect.provideService(Ix.Interaction, interaction),
      Effect.provide(
        InteractionToken.testLayer({
          applicationId: interaction.application_id,
          token: interaction.token,
        }),
      ),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
      ),
    );
    expect(replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
    return { calls, replies, controls };
  }).pipe(Effect.provide(serverTranscriptLayer));

const server = { type: Type.String, name: "server", value: other } as const;
const channel = { type: Type.Channel, name: "channel", value: id } as const;
const role = { type: Type.Role, name: "role", value: id } as const;
const expected = (input: object, workspaceId = guild) => [
  { workspaceId, permittedOperations: ["respond"] },
  { workspaceId, responseReference, ...input },
];

for (const destination of ["monitor", "announcement"] as const) {
  const name = `${destination}-channel`;
  it.effect(`inspects ${name} without a write and only clears via Clear`, () =>
    Effect.gen(function* () {
      const read = yield* run([{ type: Type.Subcommand, name, options: [server] }]);
      expect(read.calls).toEqual(expected({ inspectChannel: destination }, other));
      expect(read.controls).toHaveLength(1);
      const clear = yield* run([], read.controls[0]);
      expect(clear.calls).toEqual(
        expected({ patch: { [`${destination}ConversationId`]: null } }, other),
      );
    }),
  );
  it.effect(`sets a resolved ${name} and rejects foreign or unresolved channels`, () =>
    Effect.gen(function* () {
      const set = yield* run([{ type: Type.Subcommand, name, options: [channel] }]);
      expect(set.calls).toEqual(expected({ patch: { [`${destination}ConversationId`]: id } }));
      for (const rejected of [
        yield* run([{ type: Type.Subcommand, name, options: [channel, server] }]),
        yield* run([{ type: Type.Subcommand, name, options: [channel] }], undefined, {}),
      ]) {
        expect(rejected.calls).toEqual([]);
        expect(rejected.replies[1]).toEqual({
          content: "Choose a text or announcement channel from the target server.",
        });
      }
    }),
  );
}
it.effect("routes status and preserves false for automatic check-in", () =>
  Effect.gen(function* () {
    expect((yield* run([{ type: Type.Subcommand, name: "status" }])).calls).toEqual(expected({}));
    expect(
      (yield* run([
        {
          type: Type.Subcommand,
          name: "checkin",
          options: [{ type: Type.Boolean, name: "auto_checkin", value: false }],
        },
      ])).calls,
    ).toEqual(expected({ patch: { autoCheckin: false } }));
  }),
);
for (const name of ["add", "remove"]) {
  it.effect(`allows monitor ${name} only for a role in the target server`, () =>
    Effect.gen(function* () {
      const monitor = (foreign: boolean) =>
        run([
          {
            type: Type.SubcommandGroup,
            name: "monitor",
            options: [{ type: Type.Subcommand, name, options: foreign ? [role, server] : [role] }],
          },
        ]);
      expect((yield* monitor(false)).calls).toEqual(
        expected({ roleId: id, enabled: name === "add" }),
      );
      const rejected = yield* monitor(true);
      expect(rejected.calls).toEqual([]);
      expect(rejected.replies[1]).toEqual({ content: "Choose a role from the target server." });
    }),
  );
}
it.effect("rejects an invalid Clear control without issuing a capability", () =>
  Effect.gen(function* () {
    const rejected = yield* run([], `server:clear:unknown:${guild}`);
    expect(rejected.calls).toEqual([]);
    expect(rejected.replies[1]).toEqual({
      content: "Invalid channel control. Inspect the server setting again.",
    });
  }),
);
