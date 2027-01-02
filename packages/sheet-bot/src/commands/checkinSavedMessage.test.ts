import { selectionDenied } from "./commandFixture";
import { DiscordREST, Ix } from "dfx";
import { ModalSubmitData } from "dfx/Interactions/context";
import { CommandHelper as DfxCommandHelper } from "dfx/Interactions/commandHelper";
import type { APIChatInputApplicationCommandInteraction, APIModalSubmission } from "dfx/types";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
  SubCommandBuilder,
} from "dfx-discord-utils/utils";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  InteractionType,
  InteractionResponseType,
  Locale,
  MessageFlags,
} from "discord-api-types/v10";
import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { HttpClient } from "effect/unstable/http";
import { TestClock } from "effect/testing";
import type { CheckinMessagesLoadWorkflow, CheckinMessagesSaveWorkflow } from "../services";
import {
  type CheckinMessagesDeclaredFailure,
  CheckinMessagesLoad,
  CheckinMessagesSave,
} from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import {
  makeSavedMessageEditButtonDefinition,
  makeSavedMessageSubCommandData,
  makeSavedMessageSubCommandWithClient,
  decodeSavedMessageEditButtonId,
  makeSavedMessageModalOperation,
  saveSavedMessage,
} from "./checkinSavedMessage";
import { terminalRunFromSubscription } from "../utils/workflowObservation";
import { roomValue, denied } from "./context";
import { requireCheckinAccess } from "./room";

const server = { id: "123456789012345680", name: "Server" };
const room = {
  workspaceId: server.id,
  conversationId: "123456789012345681",
  name: "g1",
  running: true,
  roleId: null,
  checkinConversationId: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
};
const targets = { resolve: () => Effect.succeed(server), rooms: () => Effect.succeed([room]) };

const interaction: APIChatInputApplicationCommandInteraction = {
  id: "123456789012345678",
  application_id: "application-1",
  type: InteractionType.ApplicationCommand,
  data: {
    id: "command-1",
    name: "checkin",
    type: ApplicationCommandType.ChatInput,
    options: [
      {
        type: ApplicationCommandOptionType.Subcommand,
        name: "edit",
        options: [
          {
            type: ApplicationCommandOptionType.Integer,
            name: "hour",
            value: 49,
          },
          {
            type: ApplicationCommandOptionType.String,
            name: "room",
            value: roomValue(server, room),
          },
        ],
      },
    ],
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
  attachment_size_limit: 8_000_000,
  guild: { id: "123456789012345680", features: [], locale: Locale.EnglishUS },
};

const commandHelper = CommandHelper.wrapCommandHelper(new DfxCommandHelper(interaction));
type EditedPayload = Parameters<CommandInteractionResponseContext["editReply"]>[0]["payload"];

type EditorResult =
  | { readonly kind: "edited"; readonly payload: EditedPayload }
  | { readonly kind: "error"; readonly error: unknown };
const verifyEditorButton = (
  result: EditorResult,
  selected: APIChatInputApplicationCommandInteraction,
) =>
  Effect.gen(function* () {
    if (result.kind !== "edited") return yield* Effect.die(result.error);
    const {
      components: [{ custom_id }],
    } = Schema.decodeUnknownSync(
      Schema.Struct({
        components: Schema.Tuple([Schema.Struct({ custom_id: Schema.String })]),
      }),
    )(result.payload.components?.[0]);
    const unexpected = () => Effect.die("The editor must not send a Discord message");
    const button = yield* makeSavedMessageEditButtonDefinition;
    expect(button.predicate(custom_id)).toBe(true);
    const modal = yield* button.handle.pipe(
      Effect.provideService(Ix.Interaction, selected),
      Effect.provideService(Ix.MessageComponentData, {
        component_type: ComponentType.Button,
        custom_id,
      }),
      Effect.provide(
        Layer.mock(DiscordREST, {
          httpClient: HttpClient.make(unexpected),
          withFormData: () => unexpected,
          withFiles: () => unexpected,
        }),
      ),
    );
    expect(modal).toMatchObject({
      type: InteractionResponseType.Modal,
      data: {
        custom_id: "checkin:saved:123456789012345680:123456789012345681:49:1750000000000:1:1",
        title: "Check-in hour 49",
        components: [{ components: [{ custom_id: "template", value: "hello" }] }],
      },
    });
  });

describe("saved check-in message command", () => {
  for (const action of ["send", "edit"]) {
    it.effect(`checks ${action} permissions during autocomplete`, () =>
      Effect.gen(function* () {
        for (const capability of ["manage", "monitor"]) {
          const allowed = yield* requireCheckinAccess(server.id, {
            workspaceId: server.id,
            capabilities: [capability],
          }).pipe(
            Effect.provideService(Ix.Interaction, {
              ...interaction,
              type: InteractionType.ApplicationCommandAutocomplete,
              data: {
                id: "command-1",
                name: "checkin",
                type: ApplicationCommandType.ChatInput,
                options: [
                  {
                    type: ApplicationCommandOptionType.Subcommand,
                    name: action,
                    options: [
                      {
                        type: ApplicationCommandOptionType.String,
                        name: "room",
                        value: "",
                        focused: true,
                      },
                    ],
                  },
                ],
              },
            }),
            Effect.isSuccess,
          );
          expect(allowed).toBe(action === "edit" || capability === "monitor");
        }
      }),
    );
  }
  it("places the required hour option before optional options", () => {
    const data = makeSavedMessageSubCommandData(new SubCommandBuilder()).toJSON();
    expect(data.name).toBe("edit");

    expect(data.options?.map((option) => option.name)).toEqual(["hour", "room", "server"]);
    expect(
      data.options?.map((option) =>
        Predicate.hasProperty(option, "required") ? option.required === true : false,
      ),
    ).toEqual([true, false, false]);
  });

  it("accepts v4 edit-session IDs and rejects other UUID forms", () => {
    const buttonId = (sessionId: string) => `checkin:saved:edit:${sessionId}`;

    expect(
      Option.isSome(
        decodeSavedMessageEditButtonId(buttonId("a53fc1ef-f379-4ad8-a032-625680c7c094")),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeSavedMessageEditButtonId(buttonId("f47ac10b-58cc-11cf-9ed0-08002b2a5a0a")),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeSavedMessageEditButtonId(buttonId("74738ff5-5367-5958-9aee-98fffdcd1876")),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        decodeSavedMessageEditButtonId(buttonId("00000000-0000-0000-0000-000000000000")),
      ),
    ).toBe(true);
  });

  it.effect("acknowledges before waiting for the workflow", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const events: Array<string> = [];
        const enqueueStarted = yield* Deferred.make<void>();
        const loadReference = {
          invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
          contractIdentity: CheckinMessagesLoad.identity,
          wireVersion: CheckinMessagesLoad.wireVersion,
        } satisfies Effect.Success<ReturnType<CheckinMessagesLoadWorkflow["enqueue"]>>;
        const workflowClient = {
          ...targets,
          checkinMessagesLoad: {
            enqueue: () =>
              Effect.gen(function* () {
                events.push("enqueue");
                yield* Deferred.succeed(enqueueStarted, undefined);
                return loadReference;
              }),
            get: () => Stream.never,
            list: () => Stream.never,
          },
          observeCheckinMessagesLoad: () => Stream.never,
          observeCheckinMessagesSave: () => Stream.never,
        };
        const response: CommandInteractionResponseContext = {
          getAcknowledgementState: Effect.succeed("none"),
          reply: () => Effect.die("reply should not be called"),
          showModal: () => Effect.die("showModal should not be called"),
          replyWithFiles: () => Effect.die("replyWithFiles should not be called"),
          deferReply: () =>
            Effect.sync(() => {
              events.push("defer");
              return true;
            }),
          followUp: () => Effect.die("followUp should not be called"),
          editReply: () => Effect.die("editReply should not be called"),
          editReplyWithFiles: () => Effect.die("editReplyWithFiles should not be called"),
          respondWithError: () => Effect.die("respondWithError should not be called"),
          awaitInitialResponse: Effect.never,
        };
        const storage = yield* Unstorage;
        const subCommand = yield* makeSavedMessageSubCommandWithClient(workflowClient, storage);
        const fiber = yield* subCommand
          .handler(commandHelper)
          .pipe(
            Effect.provideService(InteractionResponse, response),
            Effect.provideService(Ix.Interaction, interaction),
            Effect.forkScoped,
          );

        yield* Deferred.await(enqueueStarted);
        expect(events).toEqual(["defer", "enqueue"]);
        yield* Fiber.interrupt(fiber);
      }),
    ).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  for (const scenario of [
    "explicit",
    "inferred",
    "stale",
    "denied",
    "missing hour",
    "wrong destination",
  ] as const) {
    it.live(`loads a private editor only for an accessible selection: ${scenario}`, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const selected: APIChatInputApplicationCommandInteraction = {
            ...interaction,
            data: {
              ...interaction.data,
              options: [
                {
                  type: ApplicationCommandOptionType.Subcommand,
                  name: "edit",
                  options: [
                    ...(scenario === "missing hour"
                      ? []
                      : [
                          {
                            type: ApplicationCommandOptionType.Integer as const,
                            name: "hour",
                            value: 49,
                          },
                        ]),
                    ...(scenario === "inferred"
                      ? []
                      : [
                          {
                            type: ApplicationCommandOptionType.String as const,
                            name: "room",
                            value: scenario === "stale" ? "obsolete" : roomValue(server, room),
                          },
                        ]),
                  ],
                },
              ],
            },
          };
          const loads: unknown[] = [];
          const flags: unknown[] = [];
          const completed = yield* Deferred.make<EditorResult>();
          const loadReference = {
            invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
            contractIdentity: CheckinMessagesLoad.identity,
            wireVersion: CheckinMessagesLoad.wireVersion,
          } satisfies Effect.Success<ReturnType<CheckinMessagesLoadWorkflow["enqueue"]>>;
          const now = new Date();
          const loaded = Schema.decodeUnknownSync(CheckinMessagesLoad.success)({
            workspaceId: "123456789012345680",
            conversationId:
              scenario === "wrong destination" ? "123456789012345682" : room.conversationId,
            conversationName: "g1",
            binding: { eventStartEpochMs: 1_750_000_000_000, messageSetGeneration: 1 },
            messages: [
              { hour: 48, version: 5, template: "other" },
              { hour: 49, version: 1, template: "hello" },
            ],
          });
          let httpObservationUsed = false;
          const workflowClient = {
            ...targets,
            resolve: () =>
              requireCheckinAccess(server.id, {
                workspaceId: server.id,
                capabilities:
                  scenario === "denied" ? [] : [scenario === "inferred" ? "manage" : "monitor"],
              }).pipe(Effect.as(server)),
            checkinMessagesLoad: {
              enqueue: (input: unknown) => {
                loads.push(input);
                return Effect.succeed(loadReference);
              },
              get: () => {
                httpObservationUsed = true;
                return Stream.die("HTTP workflow observation must not be used for load");
              },
            },
            observeCheckinMessagesLoad: () =>
              Stream.succeed(
                Option.some({
                  reference: loadReference,
                  result: { _tag: "Success" as const, value: loaded, completedAt: now },
                  submittedAt: now,
                  updatedAt: now,
                }),
              ),
            observeCheckinMessagesSave: () => Stream.never,
          };
          const response: CommandInteractionResponseContext = {
            getAcknowledgementState: Effect.succeed("none"),
            reply: () => Effect.die("reply should not be called"),
            showModal: () => Effect.die("showModal should not be called"),
            replyWithFiles: () => Effect.die("replyWithFiles should not be called"),
            deferReply: (data) => {
              flags.push(data?.flags);
              return Effect.succeed(true);
            },
            followUp: () => Effect.die("followUp should not be called"),
            editReply: ({ payload }) =>
              Deferred.succeed(completed, { kind: "edited", payload }).pipe(Effect.asVoid),
            editReplyWithFiles: () => Effect.die("editReplyWithFiles should not be called"),
            respondWithError: (error) =>
              Deferred.succeed(completed, { kind: "error", error }).pipe(Effect.asVoid),
            awaitInitialResponse: Effect.never,
          };
          const storage = yield* Unstorage;
          const subCommand = yield* makeSavedMessageSubCommandWithClient(workflowClient, storage);
          yield* subCommand
            .handler(CommandHelper.wrapCommandHelper(new DfxCommandHelper(selected)))
            .pipe(
              Effect.provideService(InteractionResponse, response),
              Effect.provideService(Ix.Interaction, selected),
              Effect.forkScoped,
            );
          const result = yield* Deferred.await(completed).pipe(Effect.timeout(Duration.seconds(5)));

          expect(httpObservationUsed).toBe(false);

          expect(flags).toEqual([MessageFlags.Ephemeral]);
          const allowed = scenario === "explicit" || scenario === "inferred";
          expect(loads).toEqual(
            allowed || scenario === "wrong destination"
              ? [{ workspaceId: server.id, conversationId: room.conversationId }]
              : [],
          );
          if (!allowed) {
            expect(result).toEqual({ kind: "edited", payload: { content: denied } });
            return;
          }
          expect(result).toMatchObject({
            kind: "edited",
            payload: {
              content: expect.stringContaining(
                "server 123456789012345680, room <#123456789012345681>, hour 49",
              ),
            },
          });
          yield* verifyEditorButton(result, selected);
        }),
      ).pipe(Effect.provide(Unstorage.memoryLayer)),
    );
  }
  it.effect("waits on one subscription across replication delay and pending state", () =>
    Effect.gen(function* () {
      let subscriptionCount = 0;
      const pending = { result: { _tag: "Pending", phase: "Queued" } } as const;
      const success = { result: { _tag: "Success", value: "loaded" } } as const;
      type Snapshot = typeof pending | typeof success;

      const observed = yield* terminalRunFromSubscription(() => {
        subscriptionCount += 1;
        const snapshots: ReadonlyArray<Option.Option<Snapshot>> = [
          Option.none(),
          Option.some(pending),
          Option.some(success),
        ];
        return Stream.fromIterable(snapshots);
      }, Duration.seconds(1));

      expect(observed).toEqual(success);
      expect(subscriptionCount).toBe(1);

      const incompleteFiber = yield* Effect.exit(
        terminalRunFromSubscription(
          () => Stream.succeed(Option.some(pending)).pipe(Stream.concat(Stream.never)),
          Duration.seconds(1),
        ),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.millis(999));
      expect(incompleteFiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(Duration.millis(1));
      const incomplete = yield* Fiber.join(incompleteFiber);
      expect(Exit.isFailure(incomplete)).toBe(true);
    }),
  );

  it.effect("observes saved-message saves without requesting workflow snapshots", () =>
    Effect.gen(function* () {
      const reference = {
        invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
        contractIdentity: CheckinMessagesSave.identity,
        wireVersion: CheckinMessagesSave.wireVersion,
      } satisfies Effect.Success<ReturnType<CheckinMessagesSaveWorkflow["enqueue"]>>;
      const saved = Schema.decodeUnknownSync(CheckinMessagesSave.success)({
        workspaceId: "123456789012345680",
        conversationId: "123456789012345681",
        binding: { eventStartEpochMs: 1_750_000_000_000, messageSetGeneration: 1 },
        message: { hour: 49, template: "hello", version: 2 },
      });
      const input = Schema.decodeUnknownSync(CheckinMessagesSave.input)({
        workspaceId: "123456789012345680",
        conversationId: "123456789012345681",
        binding: { eventStartEpochMs: 1_750_000_000_000, messageSetGeneration: 1 },
        hour: 49,
        template: "hello",
        expectedVersion: 1,
      });
      let enqueueCount = 0;
      const interactionUserId = interaction.user?.id ?? "missing-interaction-user";
      const now = new Date();
      const pending = {
        reference,
        result: { _tag: "Pending" as const, phase: "Queued" as const },
        submittedAt: now,
        updatedAt: now,
      };
      const success = {
        reference,
        result: { _tag: "Success" as const, value: saved, completedAt: now },
        submittedAt: now,
        updatedAt: now,
      };
      const result = yield* saveSavedMessage(
        {
          enqueue: () => {
            enqueueCount += 1;
            return Effect.succeed(reference);
          },
        },
        (discordUserId, observedReference) => {
          expect(discordUserId).toBe(interactionUserId);
          expect(observedReference).toEqual(reference);
          return Stream.fromIterable([Option.some(pending), Option.some(success)]);
        },
        interactionUserId,
        input,
      ).pipe(Effect.provideService(Ix.Interaction, interaction));

      expect(enqueueCount).toBe(1);
      expect(result).toEqual(saved);
    }),
  );

  it.effect("runs the modal save through the owner-authenticated observer", () =>
    Effect.gen(function* () {
      const reference = {
        invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
        contractIdentity: CheckinMessagesSave.identity,
        wireVersion: CheckinMessagesSave.wireVersion,
      } satisfies Effect.Success<ReturnType<CheckinMessagesSaveWorkflow["enqueue"]>>;
      const saved = Schema.decodeUnknownSync(CheckinMessagesSave.success)({
        workspaceId: "123456789012345680",
        conversationId: "123456789012345681",
        binding: { eventStartEpochMs: 1_750_000_000_000, messageSetGeneration: 1 },
        message: { hour: 49, template: "hello", version: 2 },
      });
      const now = new Date();
      const pending = {
        reference,
        result: { _tag: "Pending" as const, phase: "Queued" as const },
        submittedAt: now,
        updatedAt: now,
      };
      const success = {
        reference,
        result: { _tag: "Success" as const, value: saved, completedAt: now },
        submittedAt: now,
        updatedAt: now,
      };

      const modalData = {
        custom_id: "checkin:saved:123456789012345680:123456789012345681:49:1750000000000:1:1",
        components: [
          {
            type: 1,
            components: [{ type: 4, custom_id: "template", value: "hello" }],
          },
        ],
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as APIModalSubmission /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const events: string[] = [];
      let enqueueCount = 0;
      let observedUserId: string | undefined;
      const response: CommandInteractionResponseContext = {
        getAcknowledgementState: Effect.succeed("none"),
        reply: () => Effect.die("reply should not be called"),
        showModal: () => Effect.die("showModal should not be called"),
        replyWithFiles: () => Effect.die("replyWithFiles should not be called"),
        deferReply: (data) =>
          Effect.sync(() => events.push(String(data?.flags))).pipe(Effect.as(true)),
        followUp: () => Effect.die("followUp should not be called"),
        editReply: ({ payload }) =>
          Effect.sync(() => events.push(String(payload?.content ?? ""))).pipe(Effect.asVoid),
        editReplyWithFiles: () => Effect.die("editReplyWithFiles should not be called"),
        respondWithError: () => Effect.die("respondWithError should not be called"),
        awaitInitialResponse: Effect.never,
      };
      const submit = (
        modal: APIModalSubmission,
        binding = saved.binding,
        failure?: CheckinMessagesDeclaredFailure,
      ) =>
        makeSavedMessageModalOperation({
          checkinMessagesSave: {
            enqueue: (input) => {
              enqueueCount += 1;
              expect(input).toEqual({
                workspaceId: server.id,
                conversationId: room.conversationId,
                binding,
                hour: 49,
                expectedVersion: 1,
                template: "hello",
              });
              return Effect.succeed(reference);
            },
          },
          observeCheckinMessagesSave: (discordUserId, observedReference) => {
            observedUserId = typeof discordUserId === "string" ? discordUserId : undefined;
            expect(observedReference).toEqual(reference);
            if (failure)
              return Stream.succeed(
                Option.some({
                  ...success,
                  result: {
                    _tag: "Failure" as const,
                    completedAt: now,
                    failure: { _tag: "Declared" as const, error: failure },
                  },
                }),
              );
            const result = { ...success.result, value: { ...saved, binding } };
            return Stream.fromIterable([Option.some(pending), Option.some({ ...success, result })]);
          },
        }).pipe(
          Effect.provideService(InteractionResponse, response),
          Effect.provideService(Ix.Interaction, interaction),
          Effect.provideService(ModalSubmitData, modal),
        );
      yield* submit({ ...modalData, custom_id: modalData.custom_id.replace(":49:", "::") });
      expect(events).toEqual([
        String(MessageFlags.Ephemeral),
        "This edit form has expired. Open it again.",
      ]);
      expect(enqueueCount).toBe(0);
      for (const eventStartEpochMs of [saved.binding.eventStartEpochMs, -1]) {
        events.length = 0;
        yield* submit(
          {
            ...modalData,
            custom_id: modalData.custom_id.replace("1750000000000", String(eventStartEpochMs)),
          },
          { ...saved.binding, eventStartEpochMs },
        );
        expect(events).toEqual([
          String(MessageFlags.Ephemeral),
          "Saved the check-in message for server 123456789012345680, room <#123456789012345681>, hour 49. Blank values restore the Random default.",
        ]);
      }
      for (const failure of [
        { _tag: "CheckinMessageConflict", kind: "row-version", message: "This hour changed." },
        { _tag: "CheckinMessageConflict", kind: "event-binding", message: "The event changed." },
        { _tag: "AuthorizationRevoked", policy: CheckinMessagesSave.authorizationPolicy.policy },
      ] as const) {
        const before = enqueueCount;
        events.length = 0;
        yield* submit(modalData, saved.binding, failure);
        const content = Match.value(failure).pipe(
          Match.tagsExhaustive({
            AuthorizationRevoked: () => selectionDenied,
            CheckinMessageConflict: ({ message }) =>
              `Could not save the check-in message: ${message}\nYour draft was preserved for review:\nhello`,
          }),
        );
        expect(events).toEqual([String(MessageFlags.Ephemeral), content]);
        expect(enqueueCount).toBe(before + 1);
      }
      expect(enqueueCount).toBe(5);

      expect(observedUserId).toBe(interaction.user?.id);
    }),
  );
  it.effect("does not re-enqueue when saved-message observation times out", () =>
    Effect.gen(function* () {
      const reference = {
        invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
        contractIdentity: CheckinMessagesSave.identity,
        wireVersion: CheckinMessagesSave.wireVersion,
      } satisfies Effect.Success<ReturnType<CheckinMessagesSaveWorkflow["enqueue"]>>;
      const input = Schema.decodeUnknownSync(CheckinMessagesSave.input)({
        workspaceId: "123456789012345680",
        conversationId: "123456789012345681",
        binding: { eventStartEpochMs: 1_750_000_000_000, messageSetGeneration: 1 },
        hour: 49,
        template: "hello",
        expectedVersion: 1,
      });
      let enqueueCount = 0;
      const exit = yield* Effect.exit(
        saveSavedMessage(
          {
            enqueue: () => {
              enqueueCount += 1;
              return Effect.succeed(reference);
            },
          },
          () => Stream.succeed(Option.none()).pipe(Stream.concat(Stream.never)),
          interaction.user?.id ?? "missing-interaction-user",
          input,
        ).pipe(Effect.provideService(Ix.Interaction, interaction)),
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust(Duration.seconds(45));
      const timedOut = yield* Fiber.join(exit);
      expect(Exit.isFailure(timedOut)).toBe(true);
      expect(enqueueCount).toBe(1);
    }),
  );
});
