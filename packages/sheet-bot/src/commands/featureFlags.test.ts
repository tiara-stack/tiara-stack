import { Unstorage } from "dfx-discord-utils/discord/cache";
import { describe, expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import type { APIInteraction } from "dfx/types";
import { MessageFlags } from "discord-api-types/v10";
import { requestHandlers } from "./requests";
import {
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import { Effect, Layer, Option, Schema } from "effect";
import {
  WorkflowTransportUnavailable,
  workflowInvocationIdFromString,
} from "sheet-workflow-http-client";
import { WorkspaceId } from "sheet-workflow-contracts/values";
import type { SheetWorkflowHttpClientShape } from "../services";
import { enqueueFeatureFlag } from "./featureFlags";

const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("workspace-1");
const invocationId = workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000");

const makeResponse = (messages: Array<string | undefined>) =>
  ({
    editReply: ({ payload }: { readonly payload: { readonly content?: string } }) => {
      messages.push(payload.content);
      return Effect.void;
    },
  }) /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Pick<
    CommandInteractionResponseContext,
    "editReply"
  > /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

const interaction = (userId: string): APIInteraction =>
  ({
    user: { id: userId },
  }) /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as APIInteraction /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

describe("feature flag command protected enqueue path", () => {
  it.effect("uses the protected client and preserves local queue reporting", () =>
    Effect.gen(function* () {
      const messages: Array<string | undefined> = [];
      const calls: Array<{
        readonly input: unknown;
        readonly clientSuppliedInvocationId: unknown;
      }> = [];
      const workflowClient: Pick<
        SheetWorkflowHttpClientShape,
        "enqueueWorkspacesFeatureFlagsSetAndDeliver"
      > = {
        enqueueWorkspacesFeatureFlagsSetAndDeliver: (input, options) => {
          calls.push({ input, clientSuppliedInvocationId: options?.invocationId });
          return Effect.succeed({
            invocationId,
            contractIdentity: "workspaces.featureFlags.setAndDeliver",
            wireVersion: "1",
          });
        },
      };

      yield* enqueueFeatureFlag(makeResponse(messages), workflowClient, {
        workspaceId,
        flagName: "team-submission-confirmations",
        reviewedConversationId: null,
        enabled: true,
      }).pipe(
        Effect.provide(Unstorage.memoryLayer),
        Effect.provideService(Ix.Interaction, {
          ...interaction("discord-user-1"),
          id: "123456789012345678",
        }),
      );

      expect(calls).toEqual([
        {
          input: {
            workspaceId,
            flagName: "team-submission-confirmations",
            reviewedConversationId: null,
            enabled: true,
          },
          clientSuppliedInvocationId: expect.any(String),
        },
      ]);
      expect(messages).toEqual([
        expect.stringContaining("Request #123456789012345678 · Server workspace-1"),
      ]);
    }),
  );

  it.effect("recovers an ambiguous submission by number without repeating the change", () =>
    Effect.gen(function* () {
      const messages: Array<string | undefined> = [];
      const attempts: unknown[] = [];
      const original = interaction("discord-user-1");
      const number = "123456789012345678";
      yield* enqueueFeatureFlag(
        makeResponse(messages),
        {
          enqueueWorkspacesFeatureFlagsSetAndDeliver: (_, options) => {
            attempts.push(options?.invocationId);
            return Effect.fail(
              new WorkflowTransportUnavailable({
                operation: "Enqueue",
                retryable: true,
                message: "acknowledgement lost",
              }),
            );
          },
        },
        {
          workspaceId,
          flagName: "team-submission-confirmations",
          enabled: false,
          reviewedConversationId: "123456789012345670",
        },
      ).pipe(Effect.provideService(Ix.Interaction, { ...original, id: number }));
      expect(messages).toEqual([expect.stringContaining("Request #123456789012345678")]);
      expect(messages[0]).toContain("couldn't confirm");
      expect(messages[0]).toContain("Flag: team-submission-confirmations");
      expect(messages[0]).toContain("Announcement destination: <#123456789012345670>.");
      expect(attempts).toEqual([expect.any(String)]);
      const replies: unknown[] = [];
      const handlers = yield* requestHandlers({
        access: () => Effect.succeed({ workspaceId, capabilities: ["app_owner"] }),
        observe: (ref) =>
          Effect.sync(() => {
            expect(ref).toEqual({
              contractIdentity: "workspaces.featureFlags.setAndDeliver",
              wireVersion: "1",
              invocationId: attempts[0],
            });
            return Option.some({ _tag: "Pending" as const, phase: "Running" });
          }),
      });
      yield* handlers.byNumber(number).pipe(
        Effect.provideService(Ix.Interaction, original),
        Effect.provide(
          Layer.mock(InteractionResponse, {
            deferReply: (payload) =>
              Effect.sync(() => {
                replies.push(payload);
                return true;
              }),
            editReply: ({ payload }) =>
              Effect.sync(() => {
                replies.push(payload.content);
              }),
          }),
        ),
      );
      expect(replies).toEqual([
        { flags: MessageFlags.Ephemeral },
        expect.stringContaining("Running"),
      ]);
      expect(attempts).toHaveLength(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
});
