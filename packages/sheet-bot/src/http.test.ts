import { describe, expect, it } from "@effect/vitest";
import { NodeFileSystem, NodeHttpPlatform, NodePath } from "@effect/platform-node";
import { DiscordREST, Ix } from "dfx";
import { InteractionResponse, provideInteractionToken } from "dfx-discord-utils/utils";
import { ComponentType, MessageFlags } from "discord-api-types/v10";
import { requestHandlers } from "./commands/requests";
import { TestClock } from "effect/testing";
import {
  WorkflowTransportUnavailable,
  type WorkflowInvocationId,
  workflowInvocationIdFromString,
} from "sheet-workflow-http-client";
import { enqueueStatus } from "./commands/status";
import { enqueueSlotList } from "./commands/slot";
import { enqueueKick } from "./commands/kick";
import { makeKickHandler } from "./commands/kickReview";
import { enqueueCheckin } from "./commands/checkin";
import { makeSendHandler } from "./commands/checkinSend";
import { roomValue } from "./commands/context";
import { interaction } from "./commands/commandFixture";
import type * as Discord from "dfx/types";
import { Cause, ConfigProvider, Context, Effect, Exit, Layer, Option, Schema } from "effect";
import * as Etag from "effect/unstable/http/Etag";
import { HttpApiTest } from "effect/unstable/httpapi";
import {
  conversationRefFrom,
  DeliveryKey,
  ResponseReference,
  SemanticFileIdentity,
} from "sheet-bot-api";
import {
  MembersKick,
  ServicesDeliverStatus,
  SlotsDeliverList,
  WorkspaceId,
  type MembersKickInput,
  lockdownReply,
  manualCheckinReceipt,
  type CheckinsOpenInput,
} from "sheet-workflow-contracts";
import * as HttpClient from "effect/unstable/http/HttpClient";
import { SheetBotApi } from "sheet-bot-api/http";
import {
  botCapabilityDeliveryHandlersLayer,
  discordInteractionMessageToRef,
  validateResponseWorkspaceBinding,
} from "./http";
import { deliveryStoreInput } from "./services/botDeliveryBinding";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { BotCapabilityStore, makeBotCapabilityStore } from "./services/botCapabilityStore";

const client = { platform: "discord", clientId: "discord-main" } as const;

const unexpected = () => Effect.die("Unexpected Discord request");
const noDiscordRequests = {
  httpClient: HttpClient.make(unexpected),
  withFormData: () => unexpected,
  withFiles: () => unexpected,
};

const makeDeliveryHttpClient = (
  rest: Layer.Layer<DiscordREST>,
  store: typeof BotCapabilityStore.Service,
) =>
  HttpApiTest.groups(SheetBotApi, ["delivery"]).pipe(
    Effect.provide(botCapabilityDeliveryHandlersLayer),
    Effect.provide(rest),
    Effect.provide(BotCapabilityStore.testLayer(store)),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: client.clientId })),
    ),
    Effect.provide(NodeFileSystem.layer),
    Effect.provide(NodeHttpPlatform.layer),
    Effect.provide(NodePath.layer),
    Effect.provide(Etag.layer),
    Effect.scoped,
  );

it.effect(
  "only returns an existing send receipt for the exact delivery without contacting Discord",
  () =>
    Effect.gen(function* () {
      const store = yield* makeBotCapabilityStore;
      const http = yield* makeDeliveryHttpClient(Layer.mock(DiscordREST, noDiscordRequests), store);
      const conversation = {
        workspace: { client, workspaceId: "guild-1" },
        conversationId: "channel-1",
      };
      const deliveryKey = Schema.decodeUnknownSync(DeliveryKey)("receipt-1");
      const payload = {
        deliveryKey,
        conversation,
        message: { content: [{ type: "text" as const, text: "reviewed" }] },
      };
      const receipt = {
        deliveryKey,
        operation: "sendMessage" as const,
        target: { _tag: "Message" as const, message: { conversation, messageId: "accepted" } },
      };
      const lookup = () => http.delivery.findSentMessage({ payload });
      expect(yield* lookup()).toBeNull();
      expect(yield* store.inspectDelivery(deliveryKey)).toMatchObject({ outcome: "notFound" });
      yield* store.executeDelivery({
        operation: "sendMessage",
        deliveryKey,
        encodedInput: payload,
        effect: Effect.succeed(receipt),
        isDefinitiveFailure: () => false,
      });
      expect(yield* lookup()).toEqual(receipt);
      for (const mismatch of [
        { ...payload, message: { content: [] } },
        { ...payload, conversation: { ...conversation, conversationId: "other" } },
      ]) {
        const exit = yield* Effect.exit(http.delivery.findSentMessage({ payload: mismatch }));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit))
          expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "BotRequestRejected" });
      }
      expect(yield* lookup()).toEqual(receipt);
    }).pipe(
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
          }),
        ),
      ),
    ),
);

it.effect(
  "looks up an exact role delivery without reserving the key or repeating the Discord change",
  () =>
    Effect.gen(function* () {
      const store = yield* makeBotCapabilityStore;
      const removed: unknown[] = [];
      const http = yield* makeDeliveryHttpClient(
        Layer.mock(DiscordREST, {
          ...noDiscordRequests,
          deleteGuildMemberRole: (guild, user, role) =>
            Effect.sync(() => {
              removed.push([guild, user, role]);
            }),
        }),
        store,
      );
      const deliveryKey = Schema.decodeUnknownSync(DeliveryKey)("role-receipt-1");
      const payload = {
        workspace: { client, workspaceId: "guild-1" },
        deliveryKey,
        userId: "member-a",
        roleId: "cleanup",
        present: false,
      };
      const lookup = () => http.delivery.findMemberRoleReceipt({ payload });
      expect(yield* lookup()).toBeNull();
      expect(yield* store.inspectDelivery(deliveryKey)).toMatchObject({ outcome: "notFound" });
      const receipt = yield* http.delivery.setMemberRole({ payload });
      expect(yield* lookup()).toEqual(receipt);
      for (const change of [
        { present: true },
        { roleId: "other" },
        { userId: "other" },
        { workspace: { client, workspaceId: "guild-2" } },
      ]) {
        const error = yield* Effect.flip(
          http.delivery.findMemberRoleReceipt({ payload: { ...payload, ...change } }),
        );
        expect(error).toMatchObject({ _tag: "BotRequestRejected" });
      }
      expect(removed).toEqual([["guild-1", "member-a", "cleanup"]]);
    }).pipe(
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
          }),
        ),
      ),
    ),
);

describe("discordInteractionMessageToRef", () => {
  it("uses guild_id when Discord includes it", () => {
    expect(
      discordInteractionMessageToRef(client, {
        channel_id: "channel-1",
        guild_id: "guild-1",
        id: "message-1",
      }),
    ).toEqual({
      conversation: {
        conversationId: "channel-1",
        workspace: {
          client,
          workspaceId: "guild-1",
        },
      },
      messageId: "message-1",
    });
  });

  it("allows interaction webhook responses without guild_id", () => {
    expect(
      discordInteractionMessageToRef(client, {
        channel_id: "channel-1",
        id: "message-1",
      }),
    ).toEqual({
      conversation: {
        conversationId: "channel-1",
        workspace: {
          client,
          workspaceId: "",
        },
      },
      messageId: "message-1",
    });
  });

  it.effect("uses the authorized workspace for a valid interaction anchor receipt", () =>
    Effect.gen(function* () {
      const responseReference = Schema.decodeUnknownSync(ResponseReference)("response-1");
      const deliveryKey = Schema.decodeUnknownSync(DeliveryKey)("delivery-1");

      const rest = Layer.succeed(
        DiscordREST,
        {
          updateOriginalWebhookMessage: () =>
            Effect.succeed(
              {
                id: "message-1",
                channel_id: "channel-1",
              } /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Discord.MessageResponse /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
            ),
          withFiles:
            () =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect,
        } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof DiscordREST.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
      );

      const store = {
        resolveResponseReference: () =>
          Effect.succeed({
            applicationId: "application-1",
            client,
            interactionToken: "interaction-token",
            permittedOperations: ["respond"],
            expiresAt: Number.MAX_SAFE_INTEGER,
            workspaceId: "guild-1",
          }),
        executeDelivery: ({
          effect,
        }: {
          readonly effect: Effect.Effect<unknown, unknown, never>;
        }) => effect,
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof BotCapabilityStore.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const httpClient = yield* makeDeliveryHttpClient(rest, store);

      const receipt = yield* httpClient.delivery.respond({
        payload: {
          responseReference,
          deliveryKey,
          message: { content: "hello" },
        },
      });

      expect(receipt).toMatchObject({
        deliveryKey,
        operation: "respond",
        target: {
          _tag: "Response",
          responseReference,
          message: {
            conversation: {
              conversationId: "channel-1",
              workspace: { client, workspaceId: "guild-1" },
            },
            messageId: "message-1",
          },
        },
      });
    }),
  );
});

const webhookReceipt = (flags: number): Discord.MessageResponse => ({
  id: "message-1",
  channel_id: "channel-1",
  type: 0,
  content: "",
  mentions: [],
  mention_roles: [],
  attachments: [],
  embeds: [],
  timestamp: "2026-01-01T00:00:00Z",
  edited_timestamp: null,
  flags,
  components: [],
  pinned: false,
  mention_everyone: false,
  tts: false,
  author: {
    id: "bot",
    username: "bot",
    avatar: null,
    discriminator: "0",
    public_flags: 0,
    flags: 0,
    global_name: null,
    primary_guild: null,
  },
});

it.effect("anchors a confirmed test in a public follow-up and returns its receipt", () =>
  Effect.gen(function* () {
    const store = yield* makeBotCapabilityStore;
    const responseReference = yield* store.issueResponseReference({
      applicationId: "app",
      client,
      interactionToken: "test-token",
      workspaceId: "guild-1",
      permittedOperations: ["respond"],
      publicFollowUp: true,
      expiresAt: Number.MAX_SAFE_INTEGER,
    });
    const rest = Layer.mock(DiscordREST, {
      ...noDiscordRequests,
      executeWebhook: (app, token, options) =>
        Effect.sync(() => {
          expect([app, token]).toEqual(["app", "test-token"]);
          expect(options).toMatchObject({
            params: { wait: true },
            payload: { content: "TEST RUN", flags: undefined },
          });
          return webhookReceipt(0);
        }),
    });
    const http = yield* makeDeliveryHttpClient(rest, store);
    const receipt = yield* http.delivery.respond({
      payload: {
        responseReference,
        workspace: { client, workspaceId: "guild-1" },
        deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("test-anchor"),
        message: { content: "TEST RUN" },
      },
    });
    expect(receipt.target.message).toMatchObject({
      messageId: "message-1",
      conversation: { conversationId: "channel-1" },
    });
  }).pipe(
    Effect.provide(Unstorage.memoryLayer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
        }),
      ),
    ),
  ),
);

it.effect(
  "shares only the authorized readiness result after the private status acknowledgement",
  () =>
    Effect.gen(function* () {
      const store = yield* makeBotCapabilityStore;
      const events: unknown[] = [];
      const invoke = interaction("channel-1", "400", "status");
      const http = yield* makeDeliveryHttpClient(
        Layer.mock(DiscordREST, {
          ...noDiscordRequests,
          executeWebhook: (app, token, options) =>
            Effect.sync(() => {
              events.push([app, token, options?.payload?.content, options?.payload?.flags]);
              return webhookReceipt(0);
            }),
        }),
        store,
      );
      yield* enqueueStatus(
        {
          deferReply: (flags) =>
            Effect.sync(() => {
              events.push(flags);
              return true;
            }),
          editReply: ({ payload }) =>
            Effect.sync(() => {
              events.push(payload.content);
            }),
        },
        {
          enqueueServicesDeliverStatus: ({ responseReference }) =>
            Effect.gen(function* () {
              const payload = {
                responseReference,
                deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("status-public"),
                message: { content: "Ready" },
              };
              const receipt = yield* http.delivery.respond({ payload }).pipe(Effect.orDie);
              expect(yield* http.delivery.respond({ payload }).pipe(Effect.orDie)).toEqual(receipt);
              return {
                invocationId: workflowInvocationIdFromString(
                  "123e4567-e89b-42d3-a456-426614174000",
                ),
                contractIdentity: ServicesDeliverStatus.identity,
                wireVersion: ServicesDeliverStatus.wireVersion,
              };
            }),
        },
        store,
      ).pipe(provideInteractionToken, Effect.provideService(Ix.Interaction, invoke));
      expect(events).toEqual([
        { flags: MessageFlags.Ephemeral },
        expect.stringContaining("if authorized"),
        [invoke.application_id, invoke.token, "Ready", undefined],
      ]);
    }).pipe(
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
            SHEET_BOT_CLIENT_ID: client.clientId,
          }),
        ),
      ),
    ),
);

it.effect(
  "delivers an authorized slot list once as a public follow-up after the private acknowledgement",
  () =>
    Effect.gen(function* () {
      const store = yield* makeBotCapabilityStore;
      const events: unknown[] = [];
      const rest = Layer.mock(DiscordREST, {
        ...noDiscordRequests,
        executeWebhook: (application, token, options) =>
          Effect.sync(() => {
            events.push({
              application,
              token,
              content: options?.payload?.content,
              flags: options?.payload?.flags,
            });
            return webhookReceipt(0);
          }),
      });
      const http = yield* makeDeliveryHttpClient(rest, store);
      const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("100");
      const invoke = interaction("channel-1", "400", "slot");
      yield* enqueueSlotList(
        {
          editReply: ({ payload }) =>
            Effect.sync(() => {
              events.push(payload.content);
            }),
        },
        {
          enqueueSlotsDeliverList: ({ responseReference }) =>
            Effect.gen(function* () {
              const payload = {
                responseReference,
                deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("slot-public"),
                message: { content: "Open slots" },
              };
              const receipt = yield* http.delivery.respond({ payload }).pipe(Effect.orDie);
              expect(receipt.target.message?.conversation.conversationId).toBe("channel-1");
              expect(yield* http.delivery.respond({ payload }).pipe(Effect.orDie)).toEqual(receipt);
              return {
                invocationId: workflowInvocationIdFromString(
                  "123e4567-e89b-42d3-a456-426614174000",
                ),
                contractIdentity: SlotsDeliverList.identity,
                wireVersion: SlotsDeliverList.wireVersion,
              };
            }),
        },
        store,
        { workspaceId, day: 2, messageType: "persistent" },
      ).pipe(provideInteractionToken, Effect.provideService(Ix.Interaction, invoke));
      expect(events).toEqual([
        "Checking slots. The list will appear in this channel if authorized.",
        {
          application: invoke.application_id,
          token: invoke.token,
          content: "Open slots",
          flags: undefined,
        },
      ]);
    }).pipe(
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
            SHEET_BOT_CLIENT_ID: client.clientId,
          }),
        ),
      ),
    ),
);

const recordPrivateEdits = (edits: unknown[], sends?: string[]) =>
  Layer.mock(DiscordREST, {
    ...noDiscordRequests,
    createMessage: (channel) =>
      Effect.sync(() => {
        if (!sends) throw new Error("Unexpected room send");
        sends.push(channel);
        return { ...webhookReceipt(0), id: "500", channel_id: channel };
      }),
    updateOriginalWebhookMessage: (application, token, edit) =>
      Effect.sync(() => {
        edits.push([application, token, edit]);
        return webhookReceipt(64);
      }),
  });

class ConfirmationTranscript extends Context.Service<
  ConfirmationTranscript,
  {
    messages: string[];
    edits: unknown[];
    replies: unknown[];
    queued: (CheckinsOpenInput | MembersKickInput)[];
  }
>()("test/ConfirmationTranscript") {}

const confirmationReceipt = (command: "kick" | "checkin", serverId: string) =>
  [
    command === "kick" ? "Starting lockdown cleanup." : "Starting check-in.",
    "Submission unconfirmed. Check status before trying again.",
    command === "kick"
      ? "Room A · hour 3 · Running <#200> · Role 700"
      : "Room A · hour 3 · Running <#200> · Check-in <#300>",
    "Request #123456789012345679 · Server " + serverId,
    "Use /requests with this number to check later.",
  ].join("\n");

for (const command of ["kick", "checkin"] as const)
  it.effect(
    `routes the ${command} receipt to the private confirmation in South for North’s room`,
    () =>
      Effect.gen(function* () {
        const server = { id: "123456789012345680", name: "North" };
        const room = {
          workspaceId: server.id,
          conversationId: "200",
          name: "Room A",
          running: true,
          roleId: command === "kick" ? "700" : null,
          checkinConversationId: "300",
        };
        const { messages, edits, replies, queued } = yield* ConfirmationTranscript;
        const store = yield* makeBotCapabilityStore;
        const http = yield* makeDeliveryHttpClient(recordPrivateEdits(edits, messages), store);
        const response = Layer.mock(InteractionResponse, {
          deferReply: (flags) =>
            Effect.sync(() => {
              replies.push(flags);
              return true;
            }),
          editReply: ({ payload }) =>
            Effect.sync(() => {
              replies.push(payload);
            }),
        });
        let invocationId: WorkflowInvocationId | undefined;
        const workflow = {
          enqueueMembersKick: (request: MembersKickInput) =>
            Effect.sync(() => {
              queued.push(request);
              return {
                invocationId: workflowInvocationIdFromString(
                  "123e4567-e89b-42d3-a456-426614174000",
                ),
                contractIdentity: MembersKick.identity,
                wireVersion: MembersKick.wireVersion,
              };
            }),
          enqueueCheckinsOpen: (
            request: CheckinsOpenInput,
            options?: { readonly invocationId?: WorkflowInvocationId },
          ) =>
            Effect.gen(function* () {
              queued.push(request);
              invocationId = options?.invocationId;
              return yield* Effect.fail(
                new WorkflowTransportUnavailable({
                  operation: "Enqueue",
                  retryable: true,
                  message: "timeout after acceptance",
                }),
              );
            }),
        };
        const handler = yield* command === "kick"
          ? makeKickHandler({
              resolve: () => Effect.succeed(server),
              rooms: () => Effect.succeed([room]),
              review: () =>
                Effect.succeed({
                  room: "Room A",
                  hour: 3,
                  roleId: "700",
                  memberIds: ["800"],
                  scheduledMemberIds: [],
                }),
              send: (input) =>
                Effect.flatMap(InteractionResponse, (response) =>
                  enqueueKick(response, workflow, store, input),
                ),
            })
          : makeSendHandler({
              resolve: () => Effect.succeed(server),
              rooms: () => Effect.succeed([room]),
              channels: () =>
                Effect.succeed([
                  { id: "200", name: "running" },
                  { id: "300", name: "arrival" },
                ]),
              review: () =>
                Effect.succeed({
                  room: "Room A",
                  runningConversationId: "200",
                  checkinConversationId: "300",
                  hour: 3,
                  roster: "first",
                }),
              send: (input, target) =>
                Effect.flatMap(InteractionResponse, (response) =>
                  enqueueCheckin(response, workflow, store, input, target),
                ),
            });
        const south = interaction("500", "400", command);
        yield* handler
          .submit({
            optionValueOptional: (key: "server" | "room" | "hour" | "template" | "retry") =>
              Option.fromNullishOr(
                {
                  server: "north",
                  room: roomValue(server, room),
                  hour: undefined,
                  template: undefined,
                  retry: undefined,
                }[key],
              ),
          })
          .pipe(
            provideInteractionToken,
            Effect.provideService(Ix.Interaction, south),
            Effect.provide(response),
          );
        expect(edits).toEqual([]);
        expect(queued).toEqual([]);
        const preview = Schema.decodeUnknownSync(
          Schema.Struct({
            components: Schema.Array(
              Schema.Struct({
                components: Schema.Array(Schema.Struct({ custom_id: Schema.String })),
              }),
            ),
          }),
        )(replies[1]);
        yield* handler.select.pipe(
          provideInteractionToken,
          Effect.provideService(Ix.Interaction, {
            ...south,
            id: "123456789012345679",
            token: "confirmation-token",
          }),
          Effect.provideService(Ix.MessageComponentData, {
            component_type: ComponentType.Button,
            custom_id: preview.components[0]!.components[0]!.custom_id,
          }),
          Effect.provide(response),
        );
        expect(replies).toEqual([
          { flags: MessageFlags.Ephemeral },
          expect.objectContaining({
            content: expect.stringContaining(command === "kick" ? "<@800>" : "#arrival"),
          }),
          { flags: MessageFlags.Ephemeral },
          expect.objectContaining({
            allowed_mentions: { parse: [] },
            content: confirmationReceipt(command, server.id),
            components: [
              {
                type: 1,
                components: [
                  expect.objectContaining({
                    label: "Check status",
                    custom_id: "request:123456789012345679",
                  }),
                ],
              },
            ],
          }),
        ]);
        expect(queued).toHaveLength(1);
        const { workspaceId, reviewed, responseReference } = queued[0]!;
        if (!reviewed || !responseReference)
          return yield* Effect.die("Missing reviewed target or private response");
        expect(workspaceId).toBe(server.id);
        if ("memberIds" in reviewed) {
          expect(command).toBe("kick");
          expect(reviewed.memberIds).toEqual(["800"]);
          yield* http.delivery.respond({
            payload: {
              deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("cleanup-summary"),
              responseReference,
              workspace: { client, workspaceId },
              message: {
                allowedMentions: "none",
                content: [
                  { type: "text", text: "Removed the lockdown role from " },
                  { type: "userMention", userId: "800" },
                ],
              },
            },
          });
          expect(edits).toMatchObject([
            [
              "application-1",
              "confirmation-token",
              {
                payload: {
                  content: "Removed the lockdown role from <@800>",
                  allowed_mentions: { parse: [] },
                },
              },
            ],
          ]);
          return;
        }
        expect(invocationId).toBeDefined();
        let delivered: { checkinMessageId: string; checkinConversationId: string } | undefined;
        const handlers = yield* requestHandlers({
          access: () => Effect.succeed({ workspaceId, capabilities: ["monitor"] }),
          observe: (ref) => {
            expect(ref).toEqual({
              invocationId,
              contractIdentity: "checkins.open",
              wireVersion: "1",
            });
            return Effect.succeed(
              Option.some(
                !delivered
                  ? { _tag: "Pending" as const, phase: "Running" }
                  : {
                      _tag: "Success" as const,
                      value: delivered,
                    },
              ),
            );
          },
        });
        const status = handlers.button.pipe(
          Effect.provideService(Ix.MessageComponentData, {
            component_type: ComponentType.Button,
            custom_id: "request:123456789012345679",
          }),
          Effect.provideService(Ix.Interaction, { ...south, id: "999", token: "fresh" }),
          Effect.provide(response),
        );
        yield* status;
        expect(replies.at(-1)).toMatchObject({
          components: [{ components: [{ label: "Check status" }] }],
        });
        expect(messages).toEqual([]);
        expect(command).toBe("checkin");
        const destination = conversationRefFrom(
          client,
          workspaceId,
          reviewed.checkinConversationId,
        );
        // Replay the same room delivery after losing its acknowledgement.
        const send = http.delivery.sendMessage({
          payload: {
            deliveryKey: Schema.decodeUnknownSync(DeliveryKey)(invocationId + "-deliver-checkin"),
            conversation: destination,
            message: { content: "Opening check-in" },
          },
        });
        const receipt = yield* send;
        expect(yield* send).toEqual(receipt);
        delivered = {
          checkinConversationId: receipt.target.message.conversation.conversationId,
          checkinMessageId: receipt.target.message.messageId,
        };
        expect(messages).toEqual(["300"]);
        // Simulate the workflow callback through the bot's actual delivery endpoint.
        yield* http.delivery.respond({
          payload: {
            deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("manual-summary"),
            responseReference,
            workspace: { client, workspaceId },
            message: {
              allowedMentions: "none",
              embeds: [{ description: manualCheckinReceipt(reviewed.hour, destination) }],
            },
          },
        });
        expect(edits).toMatchObject([
          [
            "application-1",
            "confirmation-token",
            {
              payload: {
                embeds: [{ description: "Sent hour 3 to <#300>" }],
                allowed_mentions: { parse: [] },
              },
            },
          ],
        ]);
        yield* TestClock.adjust("16 minutes");
        for (let i = 0; i < 2; i++) {
          yield* status;
          expect(replies.at(-1)).toEqual({ content: expect.stringContaining("Sent to <#300>") });
        }
        expect(messages).toEqual(["300"]);
        expect(queued).toHaveLength(1);
      }).pipe(
        Effect.provide(
          Layer.sync(ConfirmationTranscript, () => ({
            messages: [],
            edits: [],
            replies: [],
            queued: [],
          })),
        ),
        Effect.provide(Unstorage.memoryLayer),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              SHEET_BOT_CLIENT_ID: client.clientId,
              SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
            }),
          ),
        ),
      ),
  );

class LockdownEdits extends Context.Service<LockdownEdits, unknown[]>()("test/LockdownEdits") {}

it.effect("edits the original interaction for lockdown setup and undo", () =>
  Effect.gen(function* () {
    const responseReference = Schema.decodeUnknownSync(ResponseReference)("lockdown-response");
    const edits = yield* LockdownEdits;
    const rest = recordPrivateEdits(edits);
    const store = yield* BotCapabilityStore.pipe(
      Effect.provide(
        Layer.mock(BotCapabilityStore, {
          resolveResponseReference: (reference) =>
            Effect.sync(() => {
              expect(reference).toBe(responseReference);
              return {
                applicationId: "application-1",
                client,
                interactionToken: "interaction-token",
                permittedOperations: ["respond"] as const,
                expiresAt: Number.MAX_SAFE_INTEGER,
                workspaceId: "guild-1",
              };
            }),
          executeDelivery: ({ effect }) => effect,
        }),
      ),
    );
    const httpClient = yield* makeDeliveryHttpClient(rest, store);
    for (const enabled of [true, false]) {
      const deliveryKey = Schema.decodeUnknownSync(DeliveryKey)(enabled ? "setup" : "undo");
      const receipt = yield* httpClient.delivery.respond({
        payload: {
          responseReference,
          deliveryKey,
          message: lockdownReply(client, {
            workspaceId: "guild-1",
            conversationId: "300",
            enabled,
          }),
        },
      });
      expect(receipt).toMatchObject({
        deliveryKey,
        operation: "respond",
        target: {
          _tag: "Response",
          responseReference,
          message: {
            conversation: {
              conversationId: "channel-1",
              workspace: { client, workspaceId: "guild-1" },
            },
            messageId: "message-1",
          },
        },
      });
    }
    expect(edits).toEqual(
      ["set up", "removed"].map((action) => [
        "application-1",
        "interaction-token",
        {
          payload: {
            flags: undefined,
            embeds: [
              { title: "Success!", description: `Lockdown permissions ${action} for <#300>` },
            ],
          },
        },
      ]),
    );
  }).pipe(Effect.provide(Layer.sync(LockdownEdits, () => []))),
);

describe("SheetBotApi permission-overwrite delivery", () => {
  const conversation = {
    conversationId: "channel-1",
    workspace: { client, workspaceId: "guild-1" },
  } as const;

  const permissionOverwrites = [
    { targetId: "role-1", targetKind: "role", allow: "1024", deny: "2048" },
    { targetId: "member-1", targetKind: "member", allow: "4096", deny: "8192" },
  ] as const;

  const makeStore = () =>
    ({
      executeDelivery: ({ effect }: { readonly effect: Effect.Effect<unknown, unknown, never> }) =>
        effect,
    }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof BotCapabilityStore.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

  it.effect("forwards permission overwrites with Discord target types", () =>
    Effect.gen(function* () {
      const updates: Array<unknown> = [];
      const rest = Layer.sync(DiscordREST)(
        () =>
          ({
            updateChannel: (channelId: string, payload: unknown) =>
              Effect.sync(() => {
                updates.push({ channelId, payload });
                return {};
              }),
          }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof DiscordREST.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
      );
      const httpClient = yield* makeDeliveryHttpClient(rest, makeStore());

      const receipt = yield* httpClient.delivery.replaceConversationPermissionOverwrites({
        payload: {
          conversation,
          deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("delivery-1"),
          permissionOverwrites,
        },
      });

      expect(updates).toEqual([
        {
          channelId: "channel-1",
          payload: {
            permission_overwrites: [
              { id: "role-1", type: 0, allow: "1024", deny: "2048" },
              { id: "member-1", type: 1, allow: "4096", deny: "8192" },
            ],
          },
        },
      ]);
      expect(receipt).toMatchObject({
        deliveryKey: "delivery-1",
        operation: "replaceConversationPermissionOverwrites",
        target: { _tag: "Conversation", conversation },
      });
    }),
  );

  it.effect("rejects an unconfigured Discord client before calling REST", () =>
    Effect.gen(function* () {
      const updates: Array<unknown> = [];
      const rest = Layer.sync(DiscordREST)(
        () =>
          ({
            updateChannel: () =>
              Effect.sync(() => {
                updates.push("unexpected update");
                return {};
              }),
          }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof DiscordREST.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
      );
      const httpClient = yield* makeDeliveryHttpClient(rest, makeStore());
      const exit = yield* Effect.exit(
        httpClient.delivery.replaceConversationPermissionOverwrites({
          payload: {
            conversation: {
              ...conversation,
              workspace: {
                ...conversation.workspace,
                client: {
                  ...conversation.workspace.client,
                  clientId: "discord-unconfigured",
                },
              },
            },
            deliveryKey: Schema.decodeUnknownSync(DeliveryKey)("delivery-2"),
            permissionOverwrites,
          },
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) return;
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "BotResourceNotFound",
        resource: "client",
      });
      expect(updates).toEqual([]);
    }),
  );
});

describe("deliveryStoreInput", () => {
  const content = new Uint8Array([1, 2, 3]);

  it("preserves strict raw-byte binding unless a file opts into semantic identity", () => {
    const payload = {
      message: {
        files: [{ name: "strict.bin", contentType: "application/octet-stream", content }],
      },
    };

    expect(deliveryStoreInput(payload)).toBe(payload);
  });

  it("removes only opted-in file bytes while retaining the strict logical binding", () => {
    const semanticIdentity = Schema.decodeUnknownSync(SemanticFileIdentity)("semantic-file-1");
    const strict = { name: "strict.bin", contentType: "application/octet-stream", content };
    const semantic = {
      name: "screenshot.png",
      contentType: "image/png",
      content: new Uint8Array([9, 8, 7]),
      deliveryBinding: {
        semanticIdentity,
        logicalRequest: '["workspace-1","alpha",2]',
      },
    };

    expect(deliveryStoreInput({ message: { files: [strict, semantic] } })).toEqual({
      message: {
        files: [
          strict,
          {
            name: semantic.name,
            contentType: semantic.contentType,
            deliveryBinding: semantic.deliveryBinding,
          },
        ],
      },
    });
  });
});

describe("validateResponseWorkspaceBinding", () => {
  it.effect("accepts unbound responses and exact workspace bindings", () =>
    Effect.gen(function* () {
      yield* validateResponseWorkspaceBinding({}, undefined);
      yield* validateResponseWorkspaceBinding(
        { workspaceId: "workspace-1" },
        { workspaceId: "workspace-1" },
      );
    }),
  );

  it.effect("rejects missing and foreign response workspace bindings", () =>
    Effect.gen(function* () {
      for (const response of [{}, { workspaceId: "workspace-2" }]) {
        const exit = yield* Effect.exit(
          validateResponseWorkspaceBinding(response, { workspaceId: "workspace-1" }),
        );
        const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none();

        expect(Option.getOrNull(error)).toMatchObject({
          _tag: "BotRequestRejected",
          message: "Response Reference does not match the requested workspace",
        });
      }
    }),
  );
});
