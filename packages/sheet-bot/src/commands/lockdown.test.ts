import { expect, it } from "@effect/vitest";
import { handlers } from "dfx/Interactions/handlers";
import type { APIApplicationCommandAutocompleteInteraction } from "dfx/types";
import { Ix } from "dfx";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import {
  InteractionResponse,
  InteractionToken,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandOptionType as Type,
  ChannelType,
  InteractionType,
  MessageFlags,
} from "discord-api-types/v10";
import { Context, Layer, Effect, ConfigProvider, Deferred, Schema } from "effect";
import { interaction as fixture } from "./commandFixture";
import {
  makeLockdownCommand,
  requireLockdownAccess,
  physicalChannels,
  roomAutocompleteDefinition,
} from "./room";
import { denied } from "./context";
import { ResponseReference } from "sheet-bot-api";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
const responseReference = Schema.decodeUnknownSync(ResponseReference)("opaque-response-reference");
const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");

class LockdownTranscript extends Context.Service<
  LockdownTranscript,
  { calls: unknown[]; replies: unknown[] }
>()("test/LockdownTranscript") {}
const transcriptLayer = Layer.sync(LockdownTranscript, () => ({ calls: [], replies: [] }));

const guildChannels = [
  { id: "300", name: "text", type: ChannelType.GuildText },
  { id: "301", name: "voice", type: ChannelType.GuildVoice },
  { id: "302", name: "category", type: ChannelType.GuildCategory },
  { id: "303", name: "announcement", type: ChannelType.GuildAnnouncement },
  { id: "304", name: "stage", type: ChannelType.GuildStageVoice },
  { id: "305", name: "forum", type: ChannelType.GuildForum },
  { id: "306", name: "media", type: ChannelType.GuildMedia },
  { id: "307", name: "thread", type: ChannelType.PublicThread },
].map((row) => ({ ...row, guild_id: "200" }));
const rows = [
  ...guildChannels,
  { id: "308", name: "foreign", type: ChannelType.GuildVoice, guild_id: "100" },
];

const run = (
  sub: string,
  channel: string | undefined,
  capability = "monitor",
  workspaceId = "200",
) =>
  Effect.gen(function* () {
    const interaction = fixture("invocation", "monitor", "lockdown");
    interaction.data.options = [
      {
        type: Type.Subcommand,
        name: sub,
        options: [
          { type: Type.String, name: "server", value: "North" },
          ...(channel === undefined
            ? []
            : [{ type: Type.String as const, name: "channel", value: channel }]),
        ],
      },
    ];
    const done = yield* Deferred.make<void>();
    const { calls, replies } = yield* LockdownTranscript;
    const command = yield* makeLockdownCommand({
      resolve: (explicit) =>
        requireLockdownAccess("200", { workspaceId, capabilities: [capability] }).pipe(
          Effect.as(explicit === "North" ? { id: "200", name: "North" } : undefined),
        ),
      channels: (server) => Effect.succeed(physicalChannels("lockdown", server, rows)),
      capabilityStore: {
        issueResponseReference: (input) => {
          calls.push(input);
          return Effect.succeed(responseReference);
        },
      },
      workflowClient: {
        enqueueConversationsSetLockdown: (input) =>
          Effect.gen(function* () {
            calls.push(input);
            yield* Deferred.succeed(done, undefined);
            return {
              invocationId,
              contractIdentity: "conversations.setLockdown" as const,
              wireVersion: "1" as const,
            };
          }),
      },
    });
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

    yield* command.handler(new CommandHelper(interaction)).pipe(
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

    return { calls, replies };
  }).pipe(Effect.provide(transcriptLayer));
for (const sub of ["setup", "undo"]) {
  for (const capability of ["monitor", "manage"])
    it.effect(
      sub + " targets the selected server and physical channel privately for " + capability,
      () =>
        Effect.gen(function* () {
          const { calls, replies } = yield* run(sub, "300", capability);
          expect(calls).toEqual([
            expect.objectContaining({ workspaceId: "200", interactionToken: "interaction-token" }),
            {
              workspaceId: "200",
              conversationId: "300",
              enabled: sub === "setup",
              responseReference,
            },
          ]);
          expect(replies).toHaveLength(1);
        }),
    );
  it.effect(sub + " rejects denied, foreign and absent channels before issuing capabilities", () =>
    Effect.gen(function* () {
      for (const result of [
        yield* run(sub, "300", "member"),
        yield* run(sub, "300", "manage", "100"),
        yield* run(sub, "invocation"),
        yield* run(sub, "307"),
        yield* run(sub, "308"),
        yield* run(sub, "302", "member"),
        yield* run(sub, undefined),
      ]) {
        expect(result.calls).toEqual([]);
        expect(result.replies).toEqual([{ flags: MessageFlags.Ephemeral }, { content: denied }]);
      }
    }),
  );
}

for (const sub of ["setup", "undo"]) {
  it.effect(sub + " accepts explicit non-text overwrite targets privately", () =>
    Effect.gen(function* () {
      for (const conversationId of ["301", "302", "304", "305", "306"]) {
        const { calls, replies } = yield* run(sub, conversationId);
        expect(calls).toEqual([
          expect.objectContaining({ workspaceId: "200" }),
          { workspaceId: "200", conversationId, enabled: sub === "setup", responseReference },
        ]);
        expect(replies).toEqual([{ flags: MessageFlags.Ephemeral }]);
      }
    }),
  );
}
for (const name of ["room", "lockdown"] as const) {
  it.effect(name + " autocomplete lists only eligible channels in the selected server", () =>
    Effect.gen(function* () {
      const ix = fixture("invocation", "monitor", name);
      const autocomplete: APIApplicationCommandAutocompleteInteraction = {
        ...ix,
        type: InteractionType.ApplicationCommandAutocomplete,
        data: {
          id: ix.data.id,
          type: ix.data.type,
          name,
          options: [
            {
              type: Type.Subcommand,
              name: name === "room" ? "set" : "undo",
              options: [
                { type: Type.String, name: "server", value: "North" },
                { type: Type.String, name: "channel", value: "", focused: true },
              ],
            },
          ],
        },
      };
      const unexpected = () => Effect.die("Unexpected room inference or mutation");
      const definition = roomAutocompleteDefinition(
        {
          resolve: (explicit) =>
            Effect.succeed(explicit === "North" ? { id: "200", name: "North" } : undefined),
          channels: (server) => Effect.succeed(physicalChannels(name, server, rows)),
          rooms: unexpected,
          roles: unexpected,
          monitor: unexpected,
          search: unexpected,
          channelNames: unexpected,
          capabilityStore: { issueResponseReference: unexpected },
          workflowClient: {
            enqueueConversationsDeliverConfig: unexpected,
            enqueueConversationsUpdateConfigAndDeliver: unexpected,
          },
        },
        "channel",
        name,
      );
      const { replies } = yield* LockdownTranscript;
      const dispatch = handlers(Ix.builder.add(definition).definitions, (_, response) =>
        Effect.sync(() => {
          replies.push(response);
        }),
      );
      yield* dispatch[InteractionType.ApplicationCommandAutocomplete](autocomplete).pipe(
        Effect.provideService(Ix.Interaction, autocomplete),
      );
      const ids =
        name === "room" ? ["300", "303"] : ["300", "301", "302", "303", "304", "305", "306"];
      expect(replies).toMatchObject([{ data: { choices: ids.map((value) => ({ value })) } }]);
    }).pipe(Effect.provide(transcriptLayer)),
  );
}
