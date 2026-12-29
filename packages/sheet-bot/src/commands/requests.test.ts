import { vi } from "vitest";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { InteractionResponse, provideInteractionToken } from "dfx-discord-utils/utils";
import { ApplicationCommandOptionType, ComponentType, MessageFlags } from "discord-api-types/v10";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { AuthorizationLoadWorkspaceCapabilities, WorkspaceId } from "sheet-workflow-contracts";
import {
  WorkflowTransportUnavailable,
  makeSheetWorkflowHttpClients,
  workflowInvocationIdFromString,
} from "sheet-workflow-http-client";
import {
  BotCapabilityStore,
  makeBotCapabilityStore,
  SheetWorkflowHttpClient,
  SheetWorkflowHttpRequestContext,
  SheetZeroClient,
  makeSheetWorkflowHttpClientShape,
} from "../services";
import { queuedReceipt, requestIndexKey, requestKey, retryClaimKey } from "../utils/requestReceipt";
import { interaction } from "./commandFixture";
import { BotDependencyUnavailable, ResponseReference, DeliveryKey } from "sheet-bot-api";
import { makeKickProgress, recordKickAttempt } from "../utils/kickAttempts";
import type { Outcome } from "../utils/requestObservation";
import { enqueueKick, loadKickRecovery } from "./kick";
import { makeSheetCommand } from "./sheet";
import { requestHandlers, makeRequests } from "./requests";

const recordReplies = (events: unknown[], done?: Deferred.Deferred<void>) =>
  Layer.mock(InteractionResponse, {
    deferReply: (payload) =>
      Effect.sync(() => {
        events.push(payload);
        return true;
      }),
    editReply: ({ payload }) =>
      Effect.gen(function* () {
        events.push(payload);
        if (done) yield* Deferred.succeed(done, undefined);
      }),
    respondWithError: (error) => (done ? Deferred.die(done, error) : Effect.die(error)),
    awaitInitialResponse: done
      ? Deferred.await(done).pipe(Effect.as({ files: [], payload: { type: 5 as const } }))
      : Effect.never,
  });

const activation = {
  workspaceId: Schema.decodeUnknownSync(WorkspaceId)("100"),
  operation: "Sheet Configuration activation",
  reference: {
    contractIdentity: "sheetConfiguration.activate",
    wireVersion: "1",
    invocationId: "123e4567-e89b-42d3-a456-426614174000",
  },
} as const;

const accessRef = {
  contractIdentity: AuthorizationLoadWorkspaceCapabilities.identity,
  wireVersion: AuthorizationLoadWorkspaceCapabilities.wireVersion,
  invocationId: workflowInvocationIdFromString("223e4567-e89b-42d3-a456-426614174000"),
} as const;

const capabilityRun = (
  workspaceId: typeof WorkspaceId.Type,
  capability: "manage" | "app_owner",
) => {
  const now = new Date(0);
  return Stream.succeed(
    Option.some({
      reference: accessRef,
      submittedAt: now,
      updatedAt: now,
      result: {
        _tag: "Success" as const,
        completedAt: now,
        value: { workspaceId, capabilities: [capability] },
      },
    }),
  );
};

const lookup = (handlers: Effect.Success<ReturnType<typeof requestHandlers>>, number: string) =>
  Effect.gen(function* () {
    const replies: unknown[] = [];
    yield* handlers
      .byNumber(number)
      .pipe(
        Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
        Effect.provide(recordReplies(replies)),
      );
    return replies;
  });

const expectUnavailable = (
  handlers: Effect.Success<ReturnType<typeof requestHandlers>>,
  number: string,
) =>
  Effect.gen(function* () {
    expect(yield* lookup(handlers, number)).toEqual([
      { flags: MessageFlags.Ephemeral },
      { content: "This request is unavailable." },
    ]);
  });

it.effect("returns the saved revision and original server privately for separate review", () =>
  Effect.gen(function* () {
    const { workspaceId, reference } = activation;
    const original = interaction("200", "400", "sheet");
    yield* queuedReceipt({
      workspaceId,
      operation: "Sheet Configuration revision save",
      reference: { ...reference, contractIdentity: "sheetConfiguration.saveRevision" },
    }).pipe(Effect.provideService(Ix.Interaction, original));
    const handlers = yield* requestHandlers({
      access: () => Effect.succeed({ workspaceId, capabilities: ["manage"] }),
      observe: () =>
        Effect.succeed(
          Option.some({
            _tag: "Success" as const,
            value: {
              workspaceId,
              draftVersion: 4,
              revision: { revisionId: "saved" },
            },
          }),
        ),
    });
    for (let attempt = 0; attempt < 2; attempt++)
      expect(yield* lookup(handlers, original.id)).toEqual([
        { flags: MessageFlags.Ephemeral },
        expect.objectContaining({
          content: expect.stringContaining(
            "Live unchanged. Use /sheet review revision_id:saved server_id:100",
          ),
        }),
      ]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

const activationTitle = "Request #123456789012345678 · Server 100\nSheet Configuration activation";
const exactFit = "a".repeat(2000 - (activationTitle + " · Activated revision ``.").length);

for (const [scenario, activeRevisionId, display] of [
  ["ordinary", "release.1", true],
  ["Markdown and mentions", "**bold** [link](https://example.org) @everyone", true],
  ["exactly 2000 characters", exactFit, true],
  ["one character over", exactFit + "b", false],
  ["oversized", "x".repeat(2000), false],
  ["code delimiter", "release`@everyone", false],
  ["newline", "release\n**unexpected**", false],
  ["direction override", "release\u202eabc", false],
  ["missing", null, false],
  ["empty", "", false],
] as const) {
  it.effect("returns a private activation receipt for " + scenario, () =>
    Effect.gen(function* () {
      const { workspaceId } = activation;
      const original = interaction("200", "400", "sheet");
      yield* queuedReceipt(activation).pipe(Effect.provideService(Ix.Interaction, original));
      const handlers = yield* requestHandlers({
        access: () => Effect.succeed({ workspaceId, capabilities: ["manage"] }),
        observe: () =>
          Effect.succeed(
            Option.some({
              _tag: "Success" as const,
              value: { workspaceId, draftVersion: 4, activeRevisionId },
            }),
          ),
      });
      if (!activeRevisionId) return yield* expectUnavailable(handlers, original.id);
      const content = display
        ? activationTitle + " · Activated revision `" + activeRevisionId + "`."
        : activationTitle + " · Revision activated.";
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(yield* lookup(handlers, original.id)).toEqual([
        { flags: MessageFlags.Ephemeral },
        { content, allowed_mentions: { parse: [] } },
      ]);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rejects malformed numbers privately before reading the index", () =>
  Effect.gen(function* () {
    const read = vi.spyOn(yield* Unstorage, "getItem");
    const handlers = yield* requestHandlers({
      access: () => Effect.die("unexpected authorization"),
      observe: () => Effect.die("unexpected observation"),
    });
    for (const number of ["", "#", "##1", "-1", "1.2", "123x", "123456789012345678901"])
      yield* expectUnavailable(handlers, number);
    expect(read).not.toHaveBeenCalled();
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "keeps revoked and failed workflow outcomes private without exposing failure details",
  () =>
    Effect.gen(function* () {
      const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("100");
      const original = interaction("200", "400", "sheet");
      yield* queuedReceipt(activation).pipe(Effect.provideService(Ix.Interaction, original));
      const title = "Request #123456789012345678 · Server 100\nSheet Configuration activation · ";
      for (const [failure, content] of [
        [
          { _tag: "Declared", error: { _tag: "AuthorizationRevoked" } },
          "This request is unavailable.",
        ],
        [
          { _tag: "Declared", error: { _tag: "DeliveryRejected" } },
          title + "Delivery failed. Check the server before repeating any changes.",
        ],
        [{ _tag: "Declared", error: { _tag: "InvalidRequest" } }, title + "Failed."],
        [{ _tag: "System" }, title + "Failed."],
      ] as const) {
        const handlers = yield* requestHandlers({
          access: () => Effect.succeed({ workspaceId, capabilities: ["manage"] }),
          observe: () => Effect.succeed(Option.some({ _tag: "Failure" as const, failure })),
        });
        expect(yield* lookup(handlers, original.id)).toEqual([
          { flags: MessageFlags.Ephemeral },
          { content },
        ]);
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "checks a request from a fresh interaction and denies foreign, revoked or mismatched workspaces",
  () =>
    Effect.gen(function* () {
      const { workspaceId, reference } = activation;
      const original = interaction("200", "400", "sheet");
      const receipt = yield* queuedReceipt(activation).pipe(
        Effect.provideService(Ix.Interaction, original),
      );
      expect(receipt.content).toContain("Request #123456789012345678 · Server 100");
      const events: unknown[] = [];
      const other = Schema.decodeUnknownSync(WorkspaceId)("101");
      let accessWorkspace = workspaceId;
      let resultWorkspace = workspaceId;
      let allowed = true;
      let reads = 0;
      const handlers = yield* requestHandlers({
        access: (server) =>
          Effect.succeed({
            workspaceId: accessWorkspace,
            capabilities: allowed && server === workspaceId ? ["manage"] : [],
          }),
        observe: (ref) =>
          Effect.gen(function* () {
            expect(ref).toEqual(reference);
            expect(
              Option.getOrThrow(yield* Effect.serviceOption(SheetWorkflowHttpRequestContext))
                .discordUserId,
            ).toBe("400");
            reads++;
            return Option.some(
              reads === 1
                ? { _tag: "Pending" as const, phase: "Running" as const }
                : {
                    _tag: "Success" as const,
                    value: {
                      workspaceId: resultWorkspace,
                      draftVersion: 3,
                      activeRevisionId: "revision-2",
                    },
                  },
            );
          }),
      });
      const response = recordReplies(events);
      const check = (user: string, number: string, button = false) =>
        (button
          ? handlers.button.pipe(
              Effect.provideService(Ix.MessageComponentData, {
                component_type: ComponentType.Button,
                custom_id: "request:" + number,
              }),
            )
          : handlers.byNumber(number)
        ).pipe(
          Effect.provide(response),
          Effect.provideService(Ix.Interaction, {
            ...interaction("300", user, "requests"),
            id: "999999999999999999",
            token: "fresh",
          }),
        );
      yield* check("400", original.id, true);
      yield* check("400", original.id);
      yield* check("400", "999");
      yield* check("401", original.id, true);
      accessWorkspace = other;
      yield* check("400", original.id);
      expect(reads).toBe(2);
      accessWorkspace = workspaceId;
      resultWorkspace = other;
      yield* check("400", original.id, true);
      allowed = false;
      yield* check("400", original.id);
      const privateReply = { flags: MessageFlags.Ephemeral };
      const denial = { content: "This request is unavailable." };
      expect(events).toEqual([
        privateReply,
        expect.objectContaining({
          content: expect.stringContaining("Running"),
          components: receipt.components,
        }),
        privateReply,
        expect.objectContaining({
          content: expect.stringContaining("Activated revision `revision-2`."),
        }),
        privateReply,
        denial,
        privateReply,
        denial,
        privateReply,
        denial,
        privateReply,
        denial,
        privateReply,
        denial,
      ]);
      expect(reads).toBe(3);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "/requests reads only the original feature run and shows the actual announcement destination privately",
  () =>
    Effect.gen(function* () {
      const original = interaction("200", "400", "feature");
      const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("100");
      const reference = {
        contractIdentity: "workspaces.featureFlags.setAndDeliver",
        wireVersion: "1",
        invocationId: "123e4567-e89b-42d3-a456-426614174000",
      } as const;
      yield* queuedReceipt({
        workspaceId,
        reference,
        operation: "Feature flag enable request",
      }).pipe(Effect.provideService(Ix.Interaction, original));
      const now = new Date(0);
      const requests: string[] = [];
      const clients = makeSheetWorkflowHttpClients(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            requests.push(request.method + " " + request.url);
            expect(
              Option.getOrThrow(yield* Effect.serviceOption(SheetWorkflowHttpRequestContext))
                .discordUserId,
            ).toBe("400");
            const run = {
              reference,
              submittedAt: now,
              updatedAt: now,
              result: {
                _tag: "Success",
                completedAt: now,
                value: {
                  workspaceId,
                  enabled: true,
                  flagName: "team-submission-confirmations",
                  announcementConversationId: "700",
                  announcementMessageId: "800",
                  deliveryReceipts: [],
                },
              },
            };
            return HttpClientResponse.fromWeb(
              request,
              new Response("data: " + JSON.stringify(run) + "\n\n"),
            );
          }),
        ),
        { baseUrl: "https://workflows.example.test" },
      );
      const workflow = makeSheetWorkflowHttpClientShape(clients, clients);
      const command = yield* makeRequests.pipe(
        Effect.provide(Layer.mock(BotCapabilityStore, {})),
        Effect.provideService(SheetWorkflowHttpClient, {
          ...workflow,
          authorizationLoadWorkspaceCapabilities: {
            ...workflow.authorizationLoadWorkspaceCapabilities,
            enqueue: () => Effect.succeed(accessRef),
          },
        }),
        Effect.provide(
          Layer.mock(SheetZeroClient, {
            observeAuthorizationLoadWorkspaceCapabilities: (user, ref) => {
              expect(user).toBe("400");
              expect(ref).toEqual(accessRef);
              return capabilityRun(workspaceId, "app_owner");
            },
          }),
        ),
      );
      const fresh = interaction("300", "400", "requests");
      const browseDone = yield* Deferred.make<void>();
      const browseReplies: unknown[] = [];
      yield* command
        .handler(new CommandHelper(fresh))
        .pipe(
          Effect.provideService(Ix.Interaction, fresh),
          Effect.provide(recordReplies(browseReplies, browseDone)),
        );
      yield* Deferred.await(browseDone);
      expect(browseReplies).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content: "My requests",
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                expect.objectContaining({
                  custom_id: "request:" + original.id,
                  label: "#123456789012345678 · Feature flag enable request · Server 100",
                }),
              ],
            },
          ],
        },
      ]);
      expect(requests).toEqual([]);
      const ix = {
        ...fresh,
        id: "999999999999999999",
        token: "fresh",
        data: {
          ...fresh.data,
          options: [
            {
              type: ApplicationCommandOptionType.String as const,
              name: "number",
              value: original.id,
            },
          ],
        },
      };
      const done = yield* Deferred.make<void>();
      const replies: unknown[] = [];
      yield* command
        .handler(new CommandHelper(ix))
        .pipe(
          Effect.provideService(Ix.Interaction, ix),
          Effect.provide(recordReplies(replies, done)),
        );
      yield* Deferred.await(done);
      const listed = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          components: Schema.Tuple([
            Schema.Struct({
              components: Schema.Tuple([Schema.Struct({ custom_id: Schema.String })]),
            }),
          ]),
        }),
      )(browseReplies[1]);
      const selected: unknown[] = [];
      const handlers = yield* requestHandlers({
        access: () => Effect.succeed({ workspaceId, capabilities: ["app_owner"] }),
        observe: workflow.observeRequest,
      });
      yield* handlers.button.pipe(
        Effect.provideService(Ix.MessageComponentData, {
          component_type: ComponentType.Button,
          custom_id: listed.components[0].components[0].custom_id,
        }),
        Effect.provideService(Ix.Interaction, {
          ...fresh,
          id: "888888888888888888",
          token: "selection",
        }),
        Effect.provide(recordReplies(selected)),
      );
      expect(selected).toEqual(replies);
      const observation =
        "GET https://workflows.example.test/workflows/workspaces.featureFlags.setAndDeliver/v/1/runs/123e4567-e89b-42d3-a456-426614174000/events";
      expect(requests).toEqual([observation, observation]);
      expect(replies).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content: expect.stringContaining(
            "team-submission-confirmations enabled. Announcement sent to <#700>",
          ),
        },
      ]);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("keeps an accepted request private when the index cannot save or read its receipt", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const unavailable = () => Promise.reject(new Error("index unavailable"));
    const index = Unstorage.layer({ ...storage, setItem: unavailable, getItem: unavailable });
    const original = interaction("200", "400", "sheet");
    const receipt = yield* queuedReceipt(activation).pipe(
      Effect.provide(index),
      Effect.provideService(Ix.Interaction, original),
    );
    expect(receipt).toEqual({
      content:
        "Sheet Configuration activation queued.\nRequest #123456789012345678 · Server 100\nStatus lookup is unavailable. Do not repeat this request.",
    });

    const handlers = yield* requestHandlers({
      access: () => Effect.die("Unexpected access check without a target"),
      observe: () => Effect.die("Unexpected workflow observation"),
    }).pipe(Effect.provide(index));
    yield* expectUnavailable(handlers, original.id);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("recovers /sheet set after a lost acknowledgement without submitting another draft", () =>
  Effect.gen(function* () {
    const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("123456789012345680");
    const original = interaction("200", "400", "sheet");
    const ix = {
      ...original,
      guild_id: workspaceId,
      data: {
        ...original.data,
        options: [
          {
            type: ApplicationCommandOptionType.Subcommand as const,
            name: "set",
            options: [
              {
                type: ApplicationCommandOptionType.String as const,
                name: "spreadsheet_id",
                value: "sheet-123",
              },
              {
                type: ApplicationCommandOptionType.String as const,
                name: "server_id",
                value: workspaceId,
              },
            ],
          },
        ],
      },
    };
    const submissions: unknown[] = [];
    const unused = {
      enqueue: () => Effect.die("unexpected enqueue"),
      get: () => Stream.never,
      list: () => Stream.never,
    };
    const command = yield* makeSheetCommand(() => Effect.succeed(undefined)).pipe(
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provide(
        Layer.merge(
          Layer.mock(SheetWorkflowHttpClient, {
            sheetsVerifyMetadata: unused,
            checkinMessagesLoad: unused,
            checkinMessagesSave: unused,
            authorizationLoadWorkspaceCapabilities: {
              ...unused,
              enqueue: () => Effect.succeed(accessRef),
            },
            enqueueSheetConfigurationSaveDraft: (input, options) => {
              submissions.push({
                workspaceId: input.workspaceId,
                invocationId: options?.invocationId,
              });
              return Effect.fail(
                new WorkflowTransportUnavailable({
                  operation: "Enqueue",
                  retryable: true,
                  message: "acknowledgement lost",
                }),
              );
            },
          }),
          Layer.mock(SheetZeroClient, {
            getSheetConfiguration: () => Effect.succeed(Option.none()),
            getWorkspaceConfig: () => Effect.succeed(Option.none()),
            observeAuthorizationLoadWorkspaceCapabilities: () =>
              capabilityRun(workspaceId, "manage"),
          }),
        ),
      ),
    );
    const done = yield* Deferred.make<void>();
    const replies: unknown[] = [];
    yield* command
      .handler(new CommandHelper(ix))
      .pipe(
        Effect.provideService(Ix.Interaction, ix),
        Effect.provide(recordReplies(replies, done)),
      );
    yield* Deferred.await(done);
    expect(submissions).toEqual([{ workspaceId, invocationId: expect.any(String) }]);
    const observed: unknown[] = [];
    const handlers = yield* requestHandlers({
      access: () => Effect.succeed({ workspaceId, capabilities: ["manage"] }),
      observe: (reference) =>
        Effect.sync(() => {
          expect(reference.contractIdentity).toBe("sheetConfiguration.saveDraft");
          observed.push({ workspaceId, invocationId: reference.invocationId });
          return Option.some({ _tag: "Success" as const, value: { workspaceId, draftVersion: 4 } });
        }),
    });
    yield* handlers.byNumber("#" + ix.id).pipe(
      Effect.provideService(Ix.Interaction, {
        ...interaction("300", "400", "requests"),
        id: "999999999999999999",
        token: "fresh",
      }),
      Effect.provide(recordReplies(replies)),
    );
    expect(observed).toEqual(submissions);
    expect(submissions).toHaveLength(1);
    const ephemeral = { flags: MessageFlags.Ephemeral };
    expect(replies).toEqual([
      ephemeral,
      expect.objectContaining({
        content: expect.stringContaining(
          "couldn't confirm whether Sheet Configuration draft update was queued",
        ),
      }),
      ephemeral,
      { content: expect.stringContaining("Draft version 4.") },
    ]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("sets a 30-day retention period and denies lookup after index eviction", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const original = interaction("200", "400", "sheet");
    const save = vi.spyOn(storage, "setItem");
    const receipt = yield* queuedReceipt(activation).pipe(
      Effect.provideService(Ix.Interaction, original),
    );
    expect(save).toHaveBeenCalledWith(expect.any(String), expect.any(Object), { ttl: 2592000 });
    expect(receipt.components).toBeDefined();
    // The memory driver has no Redis expiration timer. Simulate the key eviction.
    yield* Effect.promise(() => storage.clear());
    const handlers = yield* requestHandlers({
      access: () => Effect.die("expired record must not trigger an access check"),
      observe: () => Effect.die("expired record must not trigger observation"),
    });
    yield* expectUnavailable(handlers, original.id);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("lists only recent accessible work and rechecks access on selection", () =>
  Effect.gen(function* () {
    for (const [id, user, server] of [
      ["9", "400", "100"],
      ["10", "400", "100"],
      ["11", "400", "101"],
      ["12", "401", "100"],
    ] as const) {
      yield* queuedReceipt({
        ...activation,
        workspaceId: Schema.decodeUnknownSync(WorkspaceId)(server),
      }).pipe(Effect.provideService(Ix.Interaction, { ...interaction("200", user, "sheet"), id }));
    }
    let allowed = true;
    const handlers = yield* requestHandlers({
      access: () =>
        Effect.succeed({
          workspaceId: activation.workspaceId,
          capabilities: allowed ? ["manage"] : [],
        }),
      observe: () => Effect.die("listing and denied selections must not observe or repeat work"),
    });
    const events: unknown[] = [];
    const browse = handlers.show(Option.none());
    yield* browse.pipe(Effect.provide(recordReplies(events)));
    allowed = false;
    yield* handlers.button.pipe(
      Effect.provideService(Ix.MessageComponentData, {
        component_type: ComponentType.Button,
        custom_id: "request:10",
      }),
      Effect.provide(recordReplies(events)),
    );
    yield* browse.pipe(Effect.provide(recordReplies(events)));
    const ephemeral = { flags: MessageFlags.Ephemeral };
    expect(events).toEqual([
      ephemeral,
      {
        content: "My requests",
        components: ["10", "9"].map((number) => ({
          type: ComponentType.ActionRow,
          components: [expect.objectContaining({ custom_id: "request:" + number })],
        })),
      },
      ephemeral,
      { content: "This request is unavailable." },
      ephemeral,
      { content: "No recent requests available." },
    ]);
  }).pipe(
    Effect.provideService(Ix.Interaction, {
      ...interaction("300", "400", "requests"),
      token: "fresh",
      id: "99",
    }),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("checks a workspace once when browsing past a page of restricted receipts", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const restricted = {
      ...activation,
      reference: {
        ...activation.reference,
        contractIdentity: "workspaces.featureFlags.setAndDeliver",
      },
    };
    yield* Effect.promise(async () => {
      for (let i = 1; i <= 505; i++) {
        await storage.setItem("requests:400:" + i, i === 1 ? activation : restricted);
        await storage.addOrderedMember(requestIndexKey("400"), String(i).padStart(20, "0"), 3600);
      }
    });
    const access = vi.fn(() =>
      Effect.succeed({
        workspaceId: activation.workspaceId,
        capabilities: ["manage" as const],
      }),
    );
    const handlers = yield* requestHandlers({
      access,
      observe: () => Effect.die("browsing must not observe runs"),
    });
    const events: unknown[] = [];
    yield* handlers
      .show(Option.none())
      .pipe(
        Effect.provide(recordReplies(events)),
        Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
      );
    expect(access).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { flags: MessageFlags.Ephemeral },
      {
        content: "My requests",
        components: [
          {
            type: ComponentType.ActionRow,
            components: [expect.objectContaining({ custom_id: "request:1" })],
          },
        ],
      },
    ]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("denies failed and timed-out index pages privately without workflow effects", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    for (const stalled of [false, true]) {
      const handlers = yield* requestHandlers({
        access: () => Effect.die("unexpected permission check"),
        observe: () => Effect.die("unexpected workflow observation"),
      }).pipe(
        Effect.provide(
          Unstorage.layer({
            ...storage,
            orderedPage: () =>
              stalled
                ? new Promise<never>(() => {})
                : Promise.reject(new Error("index unavailable")),
          }),
        ),
      );
      const events: unknown[] = [];
      const fiber = yield* handlers
        .show(Option.none())
        .pipe(
          Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
          Effect.provide(recordReplies(events)),
          Effect.forkChild,
        );
      if (stalled) yield* TestClock.adjust("16 seconds");
      yield* Fiber.join(fiber);
      expect(events).toEqual([
        { flags: MessageFlags.Ephemeral },
        { content: "This request is unavailable." },
      ]);
    }
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

for (const scenario of [
  "read failure",
  "access failure",
  "empty",
  "expired",
  "malformed",
  "revoked",
] as const) {
  it.effect("responds privately when browsing receipts: " + scenario, () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const key = "requests:400:1";
      if (scenario !== "empty" && scenario !== "expired") {
        yield* Effect.promise(() =>
          storage.setItem(key, scenario === "malformed" ? {} : activation),
        );
      }
      if (scenario !== "empty")
        yield* Effect.promise(() =>
          storage.addOrderedMember(requestIndexKey("400"), "1".padStart(20, "0"), 3600),
        );
      const index = Unstorage.layer({
        ...storage,
        ...(scenario === "read failure"
          ? { getItem: () => Promise.reject(new Error("index unavailable")) }
          : {}),
      });
      const handlers = yield* requestHandlers({
        access: () => {
          if (scenario === "access failure")
            return Effect.fail(new Error("permissions unavailable"));
          if (scenario === "revoked")
            return Effect.succeed({ workspaceId: activation.workspaceId, capabilities: [] });
          return Effect.die("unexpected access check");
        },
        observe: () => Effect.die("listing must not observe workflows"),
      }).pipe(Effect.provide(index));
      const replies: unknown[] = [];
      yield* handlers
        .show(Option.none())
        .pipe(
          Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
          Effect.provide(recordReplies(replies)),
        );
      expect(replies).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content:
            scenario === "read failure" || scenario === "access failure"
              ? "This request is unavailable."
              : "No recent requests available.",
        },
      ]);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect(
  "indexes concurrent receipts without scanning and orders adjacent large snowflakes exactly",
  () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const scan = vi.spyOn(storage, "scanKeys");
      const ids = ["1200000000000000001", "1200000000000000003", "1200000000000000002"];
      yield* Effect.forEach(
        ids,
        (id) =>
          queuedReceipt(activation).pipe(
            Effect.provideService(Ix.Interaction, { ...interaction("200", "400", "sheet"), id }),
          ),
        { concurrency: "unbounded" },
      );
      const handlers = yield* requestHandlers({
        access: () =>
          Effect.succeed({ workspaceId: activation.workspaceId, capabilities: ["manage"] }),
        observe: () => Effect.die("unexpected observation"),
      });
      const events: unknown[] = [];
      yield* handlers
        .show(Option.none())
        .pipe(
          Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
          Effect.provide(recordReplies(events)),
        );
      expect(scan).not.toHaveBeenCalled();
      expect(events).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content: "My requests",
          components: [ids[1], ids[2], ids[0]].map((id) => ({
            type: ComponentType.ActionRow,
            components: [expect.objectContaining({ custom_id: "request:" + id })],
          })),
        },
      ]);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("keeps unindexed receipts available by number when indexing fails", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const original = interaction("200", "400", "sheet");
    const receipt = yield* queuedReceipt(activation).pipe(
      Effect.provideService(Ix.Interaction, original),
      Effect.provide(
        Unstorage.layer({
          ...storage,
          addOrderedMember: () => Promise.reject(new Error("unavailable")),
        }),
      ),
    );
    expect(receipt.content).toContain("may be missing from My requests");
    expect(receipt.components).toBeDefined();
    const handlers = yield* requestHandlers({
      access: () =>
        Effect.succeed({ workspaceId: activation.workspaceId, capabilities: ["manage"] }),
      observe: () =>
        Effect.succeed(Option.some({ _tag: "Pending" as const, phase: "Running" as const })),
    });
    expect(yield* lookup(handlers, original.id)).toEqual([
      { flags: MessageFlags.Ephemeral },
      expect.objectContaining({ content: expect.stringContaining("Running") }),
    ]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("stops paging once five accessible requests are found", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const page = vi.spyOn(storage, "orderedPage");
    yield* Effect.forEach(
      Array.from({ length: 40 }, (_, i) => String(i + 1)),
      (id) =>
        queuedReceipt(activation).pipe(
          Effect.provideService(Ix.Interaction, { ...interaction("200", "400", "sheet"), id }),
        ),
    );
    const handlers = yield* requestHandlers({
      access: () =>
        Effect.succeed({ workspaceId: activation.workspaceId, capabilities: ["manage"] }),
      observe: () => Effect.die("unexpected observation"),
    });
    const events: unknown[] = [];
    yield* handlers
      .show(Option.none())
      .pipe(
        Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
        Effect.provide(recordReplies(events)),
      );
    expect(page).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      { flags: MessageFlags.Ephemeral },
      {
        content: "My requests",
        components: ["40", "39", "38", "37", "36"].map((id) => ({
          type: ComponentType.ActionRow,
          components: [expect.objectContaining({ custom_id: "request:" + id })],
        })),
      },
    ]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "checks a monitor's original check-in after reply expiry and offers Retry only before commit",
  () =>
    Effect.gen(function* () {
      const original = interaction("200", "400", "checkin");
      const reference = { ...activation.reference, contractIdentity: "checkins.open" } as const;
      const record = {
        workspaceId: activation.workspaceId,
        operation: "Check-in",
        reference,
        checkin: { server: "north", room: "room", destination: "300" },
      };
      yield* queuedReceipt(record).pipe(Effect.provideService(Ix.Interaction, original));
      const events: unknown[] = [];
      let monitor = true;
      const browser = yield* requestHandlers({
        access: () =>
          Effect.succeed({
            workspaceId: activation.workspaceId,
            capabilities: monitor ? ["monitor"] : ["manage"],
          }),
        observe: () => Effect.die("Browsing and denied selection must not observe check-ins"),
      });
      const browse = browser
        .show(Option.none())
        .pipe(
          Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
          Effect.provide(recordReplies(events)),
        );
      yield* browse;
      expect(events.at(-1)).toMatchObject({
        content: "My requests",
        components: [{ components: [{ custom_id: "request:" + original.id }] }],
      });
      monitor = false;
      yield* browse;
      expect(events.at(-1)).toEqual({ content: "No recent requests available." });
      yield* expectUnavailable(browser, original.id);
      const rejected = (
        recoveryRequired: boolean,
        operation = "checkins.open.deliver-checkin",
        committedReference?: string,
      ) =>
        ({
          _tag: "Failure",
          failure: {
            _tag: "Declared",
            error: { _tag: "DeliveryRejected", operation, recoveryRequired, committedReference },
          },
        }) as const;
      const delivered = {
        _tag: "Success",
        value: { checkinConversationId: "300", checkinMessageId: "500" },
      } as const;
      const check = (result: import("../utils/requestObservation").Outcome) =>
        Effect.gen(function* () {
          const handlers = yield* requestHandlers({
            access: () =>
              Effect.succeed({ workspaceId: activation.workspaceId, capabilities: ["monitor"] }),
            observe: (ref) => {
              expect(ref).toEqual(reference);
              return Effect.succeed(Option.some(result));
            },
          });
          return (yield* lookup(handlers, original.id))[1];
        });
      for (const result of [
        { _tag: "Pending", phase: "Running" },
        rejected(true),
        rejected(false, "checkins.open.finalize-checkin"),
        { _tag: "Failure", failure: { _tag: "System" } },
      ] as const)
        expect(yield* check(result)).toEqual({
          content: expect.stringContaining("Check status"),
          components: [
            {
              type: 1,
              components: [
                expect.objectContaining({
                  label: "Check status",
                  custom_id: "request:" + original.id,
                }),
              ],
            },
          ],
        });
      expect(yield* check(rejected(false))).toMatchObject({
        components: [
          { components: [{ label: "Retry", custom_id: "checkin-send:retry:" + original.id }] },
        ],
      });
      for (const result of [
        delivered,
        delivered,
        rejected(true, "checkins.open.deliver-primary", "500"),
      ])
        expect(yield* check(result)).toEqual({
          content: expect.stringContaining("Sent to <#300>"),
        });
      const storage = yield* Unstorage;
      yield* Effect.tryPromise(() =>
        storage.setItem(retryClaimKey("400", original.id), {
          number: "222",
          invocationId: "new-invocation",
        }),
      );
      expect(yield* check(rejected(false))).toMatchObject({
        components: [
          { components: [{ label: "Check status", custom_id: "request:" + original.id }] },
        ],
      });
      yield* Effect.tryPromise(() => storage.setItem(requestKey("400", "222"), record));
      expect(yield* check(rejected(false))).toMatchObject({
        components: [
          { components: [{ label: "Check status", custom_id: "request:" + original.id }] },
        ],
      });
      yield* Effect.tryPromise(() =>
        storage.setItem(requestKey("400", "222"), {
          ...record,
          reference: { ...reference, invocationId: "new-invocation" },
        }),
      );
      expect(yield* check(rejected(false))).toMatchObject({
        components: [{ components: [{ label: "Check status", custom_id: "request:222" }] }],
      });
      // Older claims have no invocation ID. Malformed claims must never redirect.
      for (const [claim, expected] of [
        [{ number: "222" }, "request:222"],
        [{ number: "222", invocationId: 42 }, "request:" + original.id],
        [{ number: "222:retry" }, "request:" + original.id],
      ] as const) {
        yield* Effect.tryPromise(() => storage.setItem(retryClaimKey("400", original.id), claim));
        expect(yield* check(rejected(false))).toMatchObject({
          components: [{ components: [{ label: "Check status", custom_id: expected }] }],
        });
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

class KickRetryState extends Context.Service<
  KickRetryState,
  { retryId: string | undefined; result: Outcome }
>()("test/KickRetryState") {}

it.effect(
  "shows the owner all three lockdown outcomes privately and binds retry to the original request",
  () =>
    Effect.gen(function* () {
      const { workspaceId } = activation;
      const original = interaction("200", "400", "kick");
      const reference = { ...activation.reference, contractIdentity: "members.kick" as const };
      yield* queuedReceipt({ workspaceId, reference, operation: "Lockdown cleanup" }).pipe(
        Effect.provideService(Ix.Interaction, original),
      );
      const kickReport = {
        workspaceId,
        conversationId: "200",
        reviewed: {
          roleId: "700",
          room: "North",
          hour: 3,
          scheduledMemberIds: [],
          memberIds: ["800", "900", "901"],
        },
        removedMemberIds: ["800"],
        failedMemberIds: ["900"],
        uncertainMemberIds: ["901"],
      };
      const retryState = yield* KickRetryState;
      const observe = (ref: { invocationId: string }) =>
        Effect.succeed(
          Option.some<Outcome>(
            ref.invocationId === retryState.retryId
              ? retryState.result
              : {
                  _tag: "Failure",
                  failure: { _tag: "Declared", error: { _tag: "DeliveryRejected", kickReport } },
                },
          ),
        );
      const store = yield* makeBotCapabilityStore;
      const receipt = vi.fn(store.findMemberRoleReceipt);
      const handlers = yield* requestHandlers({
        findMemberRoleReceipt: receipt,
        access: () => Effect.succeed({ workspaceId, capabilities: ["monitor"] }),
        observe,
      });
      expect(yield* lookup(handlers, original.id)).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content: expect.stringMatching(
            /#123456789012345678.*<#200>.*Succeeded .*<@800>.*Failed .*<@900>.*Uncertain .*<@901>.*retry:123456789012345678/s,
          ),
          allowed_mentions: { parse: [] },
        },
      ]);
      const load = loadKickRecovery(yield* Unstorage, observe, receipt, yield* makeKickProgress);
      expect(
        yield* load(original.id, () => true).pipe(Effect.provideService(Ix.Interaction, original)),
      ).toEqual({ invocationId: reference.invocationId, report: kickReport });
      expect(
        yield* load(original.id, () => true).pipe(
          Effect.provideService(Ix.Interaction, interaction("200", "other", "kick")),
        ),
      ).toBeUndefined();
      yield* enqueueKick(
        { editReply: () => Effect.void },
        {
          enqueueMembersKick: (_, options) =>
            Effect.gen(function* () {
              if (!options?.invocationId)
                return yield* Effect.die("Retry requires a stable invocation");
              retryState.retryId = options.invocationId;
              return { ...reference, invocationId: options.invocationId };
            }),
        },
        {
          issueResponseReference: () =>
            Effect.succeed(Schema.decodeUnknownSync(ResponseReference)("retry-response")),
        },
        {
          workspaceId,
          conversationId: "200",
          requestNumber: original.id,
          reviewed: { ...kickReport.reviewed, memberIds: ["900"] },
          recovery: {
            invocationId: workflowInvocationIdFromString(reference.invocationId),
            memberIds: ["900", "901"],
          },
        },
      ).pipe(
        provideInteractionToken,
        Effect.provideService(Ix.Interaction, { ...original, id: "223" }),
        Effect.provide(
          ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: "discord-main" })),
        ),
      );
      expect(retryState.retryId).toBeDefined();
      expect((yield* lookup(handlers, original.id))[1]).toMatchObject({
        content: expect.stringMatching(/Uncertain \(2\).*<@900>/),
      });
      retryState.result = {
        _tag: "Success",
        value: {
          workspaceId,
          runningConversationId: "200",
          hour: 3,
          roleId: "700",
          status: "empty",
          removedMemberIds: [],
          deliveryReceipts: [],
        },
      };
      expect((yield* lookup(handlers, original.id))[1]).toMatchObject({
        content: expect.stringMatching(/Failed \(1\) <@900>.*Uncertain \(1\) <@901>/s),
      });
      // A terminal no-op cannot turn into a successful removal. Submit a new attempt.
      retryState.retryId = "623e4567-e89b-42d3-a456-426614174000";
      yield* recordKickAttempt(yield* Unstorage, {
        owner: "400",
        number: original.id,
        root: reference.invocationId,
        confirmation: "224",
        invocationId: retryState.retryId,
        ids: ["900"],
      });
      retryState.result = {
        _tag: "Success",
        value: {
          workspaceId,
          runningConversationId: "200",
          hour: 3,
          roleId: "700",
          status: "removed",
          removedMemberIds: ["900"],
          deliveryReceipts: [],
        },
      };
      expect((yield* lookup(handlers, original.id))[1]).toMatchObject({
        content: expect.stringMatching(
          /Succeeded \(2\) <@800> <@900>.*Failed \(0\).*Uncertain \(1\) <@901>/s,
        ),
      });
      expect(
        yield* load(original.id, () => true).pipe(Effect.provideService(Ix.Interaction, original)),
      ).toMatchObject({
        invocationId: reference.invocationId,
        report: {
          removedMemberIds: ["800", "900"],
          failedMemberIds: [],
          uncertainMemberIds: ["901"],
        },
      });
      // Both independent caches have seen 900 succeed. Losing both sources of
      // delivery evidence must not release 901 or erase the observed success.
      const index = vi
        .spyOn(yield* Unstorage, "orderedPage")
        .mockRejectedValue(new Error("index unavailable"));
      receipt.mockImplementation(() =>
        Effect.fail(new BotDependencyUnavailable({ message: "receipt unavailable" })),
      );
      expect(yield* lookup(handlers, original.id)).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content: expect.stringMatching(
            /Succeeded \(2\) <@800> <@900>.*Failed \(0\).*Uncertain \(1\) <@901>/s,
          ),
          allowed_mentions: { parse: [] },
        },
      ]);
      expect(
        yield* load(original.id, () => true).pipe(Effect.provideService(Ix.Interaction, original)),
      ).toMatchObject({
        report: { removedMemberIds: ["800", "900"], failedMemberIds: [], uncertainMemberIds: [] },
      });
      yield* TestClock.adjust("11 minutes");
      expect((yield* lookup(handlers, original.id))[1]).toMatchObject({
        content: expect.stringMatching(/Succeeded \(1\) <@800>.*Uncertain \(2\) <@900> <@901>/s),
      });
      index.mockRestore();
      receipt.mockImplementation(store.findMemberRoleReceipt);
      // The original write resolves without another submitted retry for 901.
      const deliveryKey = Schema.decodeUnknownSync(DeliveryKey)(
        "members.kick:1:" + reference.invocationId + ":remove-member-role:901",
      );
      const workspace = {
        client: { platform: "discord" as const, clientId: "discord-main" },
        workspaceId,
      };
      const target = { _tag: "MemberRole" as const, workspace, userId: "901", roleId: "700" };
      yield* store.executeDelivery({
        deliveryKey,
        operation: "setMemberRole",
        encodedInput: { workspace, userId: "901", roleId: "700", present: false, deliveryKey },
        effect: Effect.succeed({ deliveryKey, operation: "setMemberRole" as const, target }),
        isDefinitiveFailure: () => false,
      });
      expect((yield* lookup(handlers, original.id))[1]).toMatchObject({
        content: expect.stringMatching(
          /Succeeded \(3\) <@800> <@900> <@901>.*Uncertain \(0\).*All removals confirmed/s,
        ),
      });
      expect(
        yield* load(original.id, () => true).pipe(Effect.provideService(Ix.Interaction, original)),
      ).toMatchObject({
        report: {
          removedMemberIds: ["800", "900", "901"],
          failedMemberIds: [],
          uncertainMemberIds: [],
        },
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
      Effect.provide(
        Layer.sync(KickRetryState, () => ({
          retryId: undefined,
          result: { _tag: "Pending" as const, phase: "running" },
        })),
      ),
    ),
);

for (const scenario of ["stalled", "wrong platform", "wrong client"] as const) {
  it.effect("preserves private lockdown outcomes when receipt lookup is " + scenario, () =>
    Effect.gen(function* () {
      const { workspaceId } = activation;
      const original = interaction("200", "400", "kick");
      const reference = { ...activation.reference, contractIdentity: "members.kick" as const };
      yield* queuedReceipt({ workspaceId, reference, operation: "Lockdown cleanup" }).pipe(
        Effect.provideService(Ix.Interaction, original),
      );
      const kickReport = {
        workspaceId,
        conversationId: "200",
        reviewed: {
          roleId: "700",
          room: "North",
          hour: 3,
          scheduledMemberIds: [],
          memberIds: ["800", "900", "901"],
        },
        removedMemberIds: ["800"],
        failedMemberIds: [],
        uncertainMemberIds: ["900", "901"],
      };
      const started = yield* Deferred.make<void>();
      const handlers = yield* requestHandlers({
        access: () => Effect.succeed({ workspaceId, capabilities: ["monitor"] }),
        observe: () =>
          Effect.succeed(
            Option.some<Outcome>({
              _tag: "Failure",
              failure: { _tag: "Declared", error: { _tag: "DeliveryRejected", kickReport } },
            }),
          ),
        findMemberRoleReceipt: ({ deliveryKey, workspace, roleId, userId }) =>
          Effect.gen(function* () {
            if (userId === "900")
              return {
                deliveryKey,
                operation: "setMemberRole" as const,
                target: { _tag: "MemberRole" as const, roleId, userId, workspace },
              };
            yield* Deferred.succeed(started, undefined);
            if (scenario === "stalled") return yield* Effect.never;
            return {
              deliveryKey,
              operation: "setMemberRole" as const,
              target: {
                _tag: "MemberRole" as const,
                roleId,
                userId,
                workspace: {
                  ...workspace,
                  client:
                    scenario === "wrong client"
                      ? { ...workspace.client, clientId: "other" }
                      : { ...workspace.client, platform: "slack" },
                },
              },
            };
          }),
      });
      const fiber = yield* lookup(handlers, original.id).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      if (scenario === "stalled") yield* TestClock.adjust("11 seconds");
      expect(yield* Fiber.join(fiber)).toEqual([
        { flags: MessageFlags.Ephemeral },
        {
          content: expect.stringMatching(/Succeeded \(2\) <@800> <@900>.*Uncertain \(1\) <@901>/s),
          allowed_mentions: { parse: [] },
        },
      ]);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("keeps original and completed removals private when a retry observation stalls", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const { workspaceId } = activation;
    const original = interaction("200", "400", "kick");
    const reference = { ...activation.reference, contractIdentity: "members.kick" as const };
    yield* queuedReceipt({ workspaceId, reference, operation: "Lockdown cleanup" }).pipe(
      Effect.provideService(Ix.Interaction, original),
    );
    const stalled = "323e4567-e89b-42d3-a456-426614174000";
    const pending = "523e4567-e89b-42d3-a456-426614174000";
    const completed = "423e4567-e89b-42d3-a456-426614174000";
    for (const [confirmation, invocationId, ids] of [
      ["223", stalled, ["901"]],
      ["224", completed, ["900"]],
      ["225", pending, ["900", "903"]],
    ] as const) {
      yield* recordKickAttempt(storage, {
        owner: "400",
        number: original.id,
        root: reference.invocationId,
        confirmation,
        invocationId,
        ids,
      });
    }
    const kickReport = {
      workspaceId,
      conversationId: "200",
      reviewed: {
        roleId: "700",
        room: "North",
        hour: 3,
        scheduledMemberIds: [],
        memberIds: ["800", "900", "901", "902", "903"],
      },
      removedMemberIds: ["800"],
      failedMemberIds: ["900", "901", "902", "903"],
      uncertainMemberIds: [],
    };
    const started = yield* Deferred.make<void>();
    const observe = ({ invocationId }: { invocationId: string }) => {
      if (invocationId === stalled)
        return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
      if (invocationId === pending)
        return Effect.succeed(Option.some<Outcome>({ _tag: "Pending", phase: "running" }));
      if (invocationId === completed)
        return Effect.succeed(
          Option.some<Outcome>({
            _tag: "Success",
            value: {
              workspaceId,
              runningConversationId: "200",
              hour: 3,
              roleId: "700",
              status: "removed",
              removedMemberIds: ["900"],
              deliveryReceipts: [],
            },
          }),
        );
      return Effect.succeed(
        Option.some<Outcome>({
          _tag: "Failure",
          failure: { _tag: "Declared", error: { _tag: "DeliveryRejected", kickReport } },
        }),
      );
    };
    const handlers = yield* requestHandlers({
      access: () => Effect.succeed({ workspaceId, capabilities: ["monitor"] }),
      observe,
    });
    const save = vi.spyOn(storage, "setItem");
    const append = vi.spyOn(storage, "addOrderedMember");
    const status = yield* lookup(handlers, original.id).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("11 seconds");
    expect(yield* Fiber.join(status)).toEqual([
      { flags: MessageFlags.Ephemeral },
      {
        content: expect.stringMatching(
          /Succeeded \(2\) <@800> <@900>.*Failed \(1\) <@902>.*Uncertain \(2\) <@901> <@903>/s,
        ),
        allowed_mentions: { parse: [] },
      },
    ]);
    expect(save).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    const recovery = yield* loadKickRecovery(
      storage,
      observe,
      () => Effect.succeed(null),
      yield* makeKickProgress,
    )(original.id, () => true).pipe(
      Effect.provideService(Ix.Interaction, original),
      Effect.forkChild,
    );
    yield* TestClock.adjust("11 seconds");
    expect(yield* Fiber.join(recovery)).toMatchObject({
      report: {
        removedMemberIds: ["800", "900"],
        failedMemberIds: ["902"],
        uncertainMemberIds: [],
      },
    });
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

const retryFixture = Effect.gen(function* () {
  const storage = yield* Unstorage;
  const { workspaceId } = activation;
  const original = interaction("200", "400", "kick");
  const reference = { ...activation.reference, contractIdentity: "members.kick" as const };
  yield* queuedReceipt({ workspaceId, reference, operation: "Lockdown cleanup" }).pipe(
    Effect.provideService(Ix.Interaction, original),
  );
  const reviewed = {
    room: "North",
    hour: 3,
    roleId: "700",
    memberIds: ["900"],
    scheduledMemberIds: [],
  };
  const report = {
    workspaceId,
    conversationId: "200",
    reviewed,
    removedMemberIds: [],
    failedMemberIds: ["900"],
    uncertainMemberIds: [],
  };
  const failed = Option.some<Outcome>({
    _tag: "Failure",
    failure: { _tag: "Declared", error: { _tag: "DeliveryRejected", kickReport: report } },
  });
  return { storage, workspaceId, original, reference, reviewed, failed };
});

for (const ambiguous of [false, true]) {
  it.effect(
    ambiguous
      ? "keeps a retry blocked after an ambiguous enqueue followed by denial"
      : "allows a fresh review after a definitive retry denial",
    () =>
      Effect.gen(function* () {
        const { storage, workspaceId, original, reference, reviewed, failed } = yield* retryFixture;
        const first = yield* Deferred.make<void>();
        const http = HttpClient.make((request) =>
          Effect.gen(function* () {
            const initial = yield* Deferred.succeed(first, undefined);
            return HttpClientResponse.fromWeb(
              request,
              new Response(null, { status: initial && ambiguous ? 503 : 403 }),
            );
          }),
        );
        const clients = makeSheetWorkflowHttpClients(http, {
          baseUrl: "https://workflows.example.test",
        });
        const client = makeSheetWorkflowHttpClientShape(clients, clients);
        const replies: unknown[] = [];
        const submission = yield* enqueueKick(
          {
            editReply: ({ payload }) =>
              Effect.sync(() => {
                replies.push(payload);
              }),
          },
          client,
          {
            issueResponseReference: () =>
              Effect.succeed(Schema.decodeUnknownSync(ResponseReference)("retry-response")),
          },
          {
            workspaceId,
            conversationId: "200",
            reviewed,
            requestNumber: original.id,
            recovery: {
              invocationId: workflowInvocationIdFromString(reference.invocationId),
              memberIds: ["900"],
            },
          },
        ).pipe(
          provideInteractionToken,
          Effect.provideService(Ix.Interaction, { ...original, id: "224" }),
          Effect.forkChild,
        );
        yield* Deferred.await(first);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(submission);
        const load = loadKickRecovery(
          storage,
          (ref) =>
            Effect.succeed(ref.invocationId === reference.invocationId ? failed : Option.none()),
          () => Effect.succeed(null),
          yield* makeKickProgress,
        );
        expect(
          yield* load(original.id, () => true).pipe(
            Effect.provideService(Ix.Interaction, original),
          ),
        ).toMatchObject({ report: { failedMemberIds: ambiguous ? [] : ["900"] } });
        expect(replies).toMatchObject([
          { content: expect.stringContaining(ambiguous ? "processing" : "aren't allowed") },
        ]);
      }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}

const seedRetries = Effect.fnUntraced(function* (
  fixture: Effect.Success<typeof retryFixture>,
  count: number,
) {
  const { storage, original, reference } = fixture;
  for (let i = 0; i < count; i++)
    yield* recordKickAttempt(storage, {
      owner: "400",
      number: original.id,
      root: reference.invocationId,
      confirmation: String(300 + i),
      invocationId: "323e4567-e89b-42d3-a456-" + String(i).padStart(12, "0"),
      ids: ["900"],
    });
});

it.effect(
  "advances through slow retries without exposing members until every attempt settles",
  () =>
    Effect.gen(function* () {
      const fixture = yield* retryFixture;
      const { storage, original, reference, failed } = fixture;
      yield* seedRetries(fixture, 24);
      const load = loadKickRecovery(
        storage,
        (ref) =>
          ref.invocationId === reference.invocationId
            ? Effect.succeed(failed)
            : Effect.delay(Effect.succeed(failed), "1 second"),
        () => Effect.succeed(null),
        yield* makeKickProgress,
      );
      for (const expected of [[], ["900"]]) {
        const fiber = yield* load(original.id, () => true).pipe(
          Effect.provideService(Ix.Interaction, original),
          Effect.forkChild,
        );
        yield* TestClock.adjust("8 seconds");
        expect(yield* Fiber.join(fiber)).toMatchObject({ report: { failedMemberIds: expected } });
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("reaches later confirmations even when the oldest four observations never return", () =>
  Effect.gen(function* () {
    const fixture = yield* retryFixture;
    const { original, reference, failed, workspaceId } = fixture;
    yield* seedRetries(fixture, 5);
    const last = "323e4567-e89b-42d3-a456-000000000004";
    const handlers = yield* requestHandlers({
      access: () => Effect.succeed({ workspaceId, capabilities: ["monitor"] }),
      observe: ({ invocationId }) => {
        if (invocationId === reference.invocationId) return Effect.succeed(failed);
        if (invocationId !== last) return Effect.never;
        return Effect.succeed(
          Option.some<Outcome>({
            _tag: "Success",
            value: {
              workspaceId,
              runningConversationId: "200",
              hour: 3,
              roleId: "700",
              removedMemberIds: ["900"],
              status: "removed",
              deliveryReceipts: [],
            },
          }),
        );
      },
    });
    for (const expected of ["Uncertain (1) <@900>", "Succeeded (1) <@900>"]) {
      const fiber = yield* lookup(handlers, original.id).pipe(Effect.forkChild);
      yield* TestClock.adjust("8 seconds");
      expect((yield* Fiber.join(fiber))[1]).toMatchObject({
        content: expect.stringContaining(expected),
      });
    }
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "reaches late receipts behind eight stalled lookups and preserves confirmation across reads",
  () =>
    Effect.gen(function* () {
      const { original, workspaceId, reviewed } = yield* retryFixture;
      const memberIds = Array.from({ length: 9 }, (_, i) => String(900 + i));
      const kickReport = {
        workspaceId,
        conversationId: "200",
        reviewed: { ...reviewed, memberIds },
        removedMemberIds: [],
        failedMemberIds: [],
        uncertainMemberIds: memberIds,
      };
      const observe = () =>
        Effect.succeed(
          Option.some<Outcome>({
            _tag: "Failure",
            failure: { _tag: "Declared", error: { _tag: "DeliveryRejected", kickReport } },
          }),
        );
      const receiptSeen = yield* Deferred.make<void>();
      const handlers = yield* requestHandlers({
        access: () => Effect.succeed({ workspaceId, capabilities: ["monitor"] }),
        observe,
        findMemberRoleReceipt: ({ deliveryKey, workspace, userId, roleId }) =>
          Effect.gen(function* () {
            if (userId !== "908" || !(yield* Deferred.succeed(receiptSeen, undefined)))
              return yield* Effect.never;
            return {
              deliveryKey,
              operation: "setMemberRole" as const,
              target: { _tag: "MemberRole" as const, workspace, userId, roleId },
            };
          }),
      });
      for (const summary of ["Succeeded (0)", "Succeeded (1) <@908>", "Succeeded (1) <@908>"]) {
        const fiber = yield* lookup(handlers, original.id).pipe(Effect.forkChild);
        yield* TestClock.adjust("3 seconds");
        expect(yield* Fiber.join(fiber)).toEqual([
          { flags: MessageFlags.Ephemeral },
          { content: expect.stringContaining(summary), allowed_mentions: { parse: [] } },
        ]);
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "releases only the unsent retry when its attempt save commits but loses acknowledgement",
  () =>
    Effect.gen(function* () {
      const { storage, workspaceId, original, reference, reviewed, failed } = yield* retryFixture;
      const append = storage.addOrderedMember.bind(storage);
      const spy = vi
        .spyOn(storage, "addOrderedMember")
        .mockImplementationOnce(async (...args) => {
          await append(...args);
          throw new Error("save acknowledgement lost");
        })
        .mockRejectedValue(new Error("storage unavailable for rejection markers"));
      const replies: unknown[] = [];
      yield* enqueueKick(
        {
          editReply: ({ payload }) =>
            Effect.sync(() => {
              replies.push(payload);
            }),
        },
        { enqueueMembersKick: () => Effect.die("must not send") },
        {
          issueResponseReference: () =>
            Effect.succeed(Schema.decodeUnknownSync(ResponseReference)("retry-response")),
        },
        {
          workspaceId,
          conversationId: "200",
          reviewed,
          requestNumber: original.id,
          recovery: {
            invocationId: workflowInvocationIdFromString(reference.invocationId),
            memberIds: ["900"],
          },
        },
      ).pipe(
        provideInteractionToken,
        Effect.provideService(Ix.Interaction, { ...original, id: "224" }),
      );
      expect(spy).toHaveBeenCalledTimes(4);
      spy.mockRestore();
      expect(replies).toMatchObject([{ content: expect.stringContaining("couldn't start") }]);
      const restart = Effect.gen(function* () {
        const load = loadKickRecovery(
          storage,
          (ref) =>
            Effect.succeed(ref.invocationId === reference.invocationId ? failed : Option.none()),
          () => Effect.succeed(null),
          yield* makeKickProgress,
        );
        return yield* load(original.id, () => true).pipe(
          Effect.provideService(Ix.Interaction, original),
        );
      });
      expect(yield* restart).toMatchObject({ report: { failedMemberIds: ["900"] } });
      expect(yield* restart).toMatchObject({ report: { failedMemberIds: ["900"] } });
      yield* recordKickAttempt(storage, {
        owner: "400",
        number: original.id,
        root: reference.invocationId,
        confirmation: "225",
        invocationId: "323e4567-e89b-42d3-a456-426614174000",
        ids: ["900"],
      });
      expect(yield* restart).toMatchObject({
        report: { failedMemberIds: [], uncertainMemberIds: [] },
      });
      // An older attempt has no dispatch record. Absence is not proof it never ran.
      const dispatch =
        "lockdown-attempts:{400:" +
        original.id +
        "}:" +
        reference.invocationId +
        ":dispatch:323e4567-e89b-42d3-a456-426614174000";
      expect(yield* Effect.promise(() => storage.getItem(dispatch))).toBe("dispatching");
      yield* Effect.promise(() => storage.removeItem(dispatch));
      expect(yield* restart).toMatchObject({
        report: { failedMemberIds: [], uncertainMemberIds: [] },
      });
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("a concurrent retry must fence an unfinished save before releasing its members", () =>
  Effect.gen(function* () {
    const { storage, original, reference, failed } = yield* retryFixture;
    const claim = storage.compareAndSetItem.bind(storage);
    const waiting = yield* Deferred.make<() => void>();
    const spy = vi.spyOn(storage, "compareAndSetItem").mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => {
        Deferred.doneUnsafe(waiting, Effect.succeed(resolve));
      });
      return claim(...args);
    });
    const pending = yield* recordKickAttempt(storage, {
      owner: "400",
      number: original.id,
      root: reference.invocationId,
      confirmation: "224",
      invocationId: "323e4567-e89b-42d3-a456-426614174000",
      ids: ["900"],
    }).pipe(Effect.exit, Effect.forkChild);
    const resume = yield* Deferred.await(waiting);
    const observe = (ref: { invocationId: string }) =>
      Effect.succeed(ref.invocationId === reference.invocationId ? failed : Option.none<Outcome>());
    const handlers = yield* requestHandlers({
      access: () =>
        Effect.succeed({ workspaceId: activation.workspaceId, capabilities: ["monitor"] }),
      observe,
    });
    expect((yield* lookup(handlers, original.id))[1]).toMatchObject({
      content: expect.stringContaining("Uncertain (1) <@900>"),
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const load = loadKickRecovery(
      storage,
      observe,
      () => Effect.succeed(null),
      yield* makeKickProgress,
    );
    expect(
      yield* load(original.id, () => false).pipe(Effect.provideService(Ix.Interaction, original)),
    ).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(1);
    const recovered = yield* load(original.id, () => true).pipe(
      Effect.provideService(Ix.Interaction, original),
    );
    resume();
    const exit = yield* Fiber.join(pending);
    spy.mockRestore();
    expect(Exit.isFailure(exit)).toBe(true);
    expect(recovered).toMatchObject({ report: { failedMemberIds: ["900"] } });
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

for (const accepted of [false, true]) {
  it.effect(
    accepted
      ? "keeps a claimed retry blocked when the workflow already owns its ID"
      : "recovers a lost dispatch claim only after reserving its ID for a read-only preview",
    () =>
      Effect.gen(function* () {
        const { storage, original, reference, failed, workspaceId } = yield* retryFixture;
        const invocationId = workflowInvocationIdFromString("323e4567-e89b-42d3-a456-426614174000");
        const claim = storage.compareAndSetItem.bind(storage);
        const append = storage.addOrderedMember.bind(storage);
        const save = vi
          .spyOn(storage, "addOrderedMember")
          .mockImplementationOnce(append)
          .mockRejectedValue(new Error("marker unavailable"));
        const transition = vi
          .spyOn(storage, "compareAndSetItem")
          .mockImplementationOnce(async (...args) => {
            await claim(...args);
            throw new Error("claim acknowledgement lost");
          });
        const exit = yield* Effect.exit(
          recordKickAttempt(storage, {
            owner: "400",
            number: original.id,
            root: reference.invocationId,
            confirmation: "224",
            invocationId,
            ids: ["900"],
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(save).toHaveBeenCalledTimes(4);
        save.mockRestore();
        transition.mockRestore();
        const observe = (ref: { invocationId: string }) =>
          Effect.succeed(
            ref.invocationId === reference.invocationId ? failed : Option.none<Outcome>(),
          );
        const reserve = vi.fn((input: unknown, options?: { invocationId?: string }) => {
          expect(input).toEqual({ workspaceId, conversationId: "200", hour: 3, preview: true });
          expect(options?.invocationId).toBe(invocationId);
          if (accepted)
            return Effect.fail(
              new WorkflowTransportUnavailable({
                operation: "Enqueue",
                retryable: false,
                message: "invocation already in use",
              }),
            );
          return Effect.succeed({
            ...reference,
            invocationId,
            contractIdentity: "members.kick" as const,
          });
        });
        const restart = (matches: boolean) =>
          Effect.gen(function* () {
            const load = loadKickRecovery(
              storage,
              observe,
              () => Effect.succeed(null),
              yield* makeKickProgress,
              reserve,
            );
            return yield* load(original.id, () => matches).pipe(
              Effect.provideService(Ix.Interaction, original),
            );
          });
        expect(yield* restart(false)).toBeUndefined();
        expect(reserve).not.toHaveBeenCalled();
        const expected = {
          report: { failedMemberIds: accepted ? [] : ["900"], uncertainMemberIds: [] },
        };
        expect(yield* restart(true)).toMatchObject(expected);
        expect(yield* restart(true)).toMatchObject(expected);
        expect(reserve).toHaveBeenCalledTimes(accepted ? 2 : 1);
      }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}
