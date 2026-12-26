import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { InteractionResponse } from "dfx-discord-utils/utils";
import { ApplicationCommandOptionType, ComponentType, MessageFlags } from "discord-api-types/v10";
import { Deferred, Effect, Layer, Option, Schema, Stream } from "effect";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { AuthorizationLoadWorkspaceCapabilities, WorkspaceId } from "sheet-workflow-contracts";
import {
  makeSheetWorkflowHttpClients,
  workflowInvocationIdFromString,
} from "sheet-workflow-http-client";
import {
  SheetWorkflowHttpClient,
  SheetWorkflowHttpRequestContext,
  SheetZeroClient,
  makeSheetWorkflowHttpClientShape,
} from "../services";
import { queuedReceipt } from "../utils/requestReceipt";
import { interaction } from "./commandFixture";
import { requestHandlers, makeRequests } from "./requests";

it.effect("checks the original request privately from a button and by number after expiry", () =>
  Effect.gen(function* () {
    const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("100");
    const reference = {
      contractIdentity: "sheetConfiguration.activate",
      wireVersion: "1",
      invocationId: "123e4567-e89b-42d3-a456-426614174000",
    } as const;
    const original = interaction("200", "400", "sheet");
    const receipt = yield* queuedReceipt({
      workspaceId,
      reference,
      operation: "Sheet Configuration activation",
    }).pipe(Effect.provideService(Ix.Interaction, original));
    expect(receipt.content).toContain("Request #123456789012345678 · Server 100");
    const events: unknown[] = [];
    let allowed = true;
    let reads = 0;
    const handlers = yield* requestHandlers({
      access: (server) =>
        Effect.succeed({
          workspaceId,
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
                  value: { workspaceId, draftVersion: 3, activeRevisionId: "revision-2" },
                },
          );
        }),
    });
    const response = Layer.mock(InteractionResponse, {
      deferReply: (payload) =>
        Effect.sync(() => {
          events.push(payload);
          return true;
        }),
      editReply: ({ payload }) =>
        Effect.sync(() => {
          events.push(payload);
        }),
    });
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
      expect.objectContaining({ content: expect.stringContaining("revision-2") }),
      privateReply,
      denial,
      privateReply,
      denial,
      privateReply,
      denial,
    ]);
    expect(reads).toBe(2);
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
      const accessRef = {
        contractIdentity: AuthorizationLoadWorkspaceCapabilities.identity,
        wireVersion: AuthorizationLoadWorkspaceCapabilities.wireVersion,
        invocationId: workflowInvocationIdFromString("223e4567-e89b-42d3-a456-426614174000"),
      } as const;
      const command = yield* makeRequests.pipe(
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
              return Stream.succeed(
                Option.some({
                  reference: accessRef,
                  submittedAt: now,
                  updatedAt: now,
                  result: {
                    _tag: "Success" as const,
                    completedAt: now,
                    value: { workspaceId, capabilities: ["app_owner" as const] },
                  },
                }),
              );
            },
          }),
        ),
      );
      const fresh = interaction("300", "400", "requests");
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
      yield* command.handler(new CommandHelper(ix)).pipe(
        Effect.provideService(Ix.Interaction, ix),
        Effect.provide(
          Layer.mock(InteractionResponse, {
            deferReply: (payload) =>
              Effect.sync(() => {
                replies.push(payload);
                return true;
              }),
            editReply: ({ payload }) => {
              replies.push(payload);
              return Deferred.succeed(done, undefined);
            },
            respondWithError: (error) => Deferred.die(done, error),
            awaitInitialResponse: Deferred.await(done).pipe(
              Effect.as({ files: [], payload: { type: 5 as const } }),
            ),
          }),
        ),
      );
      yield* Deferred.await(done);
      expect(requests).toEqual([
        "GET https://workflows.example.test/workflows/workspaces.featureFlags.setAndDeliver/v/1/runs/123e4567-e89b-42d3-a456-426614174000/events",
      ]);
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
    const receipt = yield* queuedReceipt({
      workspaceId: Schema.decodeUnknownSync(WorkspaceId)("100"),
      operation: "Sheet Configuration activation",
      reference: {
        contractIdentity: "sheetConfiguration.activate",
        wireVersion: "1",
        invocationId: "123e4567-e89b-42d3-a456-426614174000",
      },
    }).pipe(Effect.provide(index), Effect.provideService(Ix.Interaction, original));
    expect(receipt).toEqual({
      content:
        "Sheet Configuration activation queued.\nRequest #123456789012345678 · Server 100\nStatus lookup is unavailable. Do not repeat this request.",
    });

    const handlers = yield* requestHandlers({
      access: () => Effect.die("Unexpected access check without a target"),
      observe: () => Effect.die("Unexpected workflow observation"),
    }).pipe(Effect.provide(index));
    const replies: unknown[] = [];
    yield* handlers.byNumber(original.id).pipe(
      Effect.provideService(Ix.Interaction, interaction("300", "400", "requests")),
      Effect.provide(
        Layer.mock(InteractionResponse, {
          deferReply: (payload) =>
            Effect.sync(() => {
              replies.push(payload);
              return true;
            }),
          editReply: ({ payload }) =>
            Effect.sync(() => {
              replies.push(payload);
            }),
        }),
      ),
    );
    expect(replies).toEqual([
      { flags: MessageFlags.Ephemeral },
      { content: "This request is unavailable." },
    ]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);
