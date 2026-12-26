import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import type { APIChatInputApplicationCommandInteraction } from "dfx/types";
import {
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandType,
  ChannelType,
  InteractionType,
  Locale,
  MessageFlags,
} from "discord-api-types/v10";
import { ConfigProvider, Deferred, Effect, Option, Schema, Stream } from "effect";
import { AuthorizationLoadWorkspaceCapabilities as Access } from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { runSheetStatus } from "./sheet";

const north = "123456789012345680";
const south = "123456789012345682";
const row = { workspaceId: north, createdAt: 1, updatedAt: 1, deletedAt: null };
const range = { sheetId: 0, startRow: 7, endRow: "sheet-end", startColumn: 1, endColumn: 2 };
const live = {
  schemaVersion: 1,
  spreadsheetId: "live-sheet",
  users: { userIds: range, userSheetNames: range },
  teams: [],
  schedules: [],
  runners: [],
  event: { startTimeEpochMs: 0 },
};
const inspect = (
  mode: "pending" | "invalid" | "active" | "needs-review" | "legacy" | "empty",
  manage = true,
) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const replies: unknown[] = [];
    const interaction: APIChatInputApplicationCommandInteraction = {
      id: "123456789012345678",
      application_id: "application-1",
      type: InteractionType.ApplicationCommand,
      data: {
        id: "command-1",
        name: "sheet",
        type: ApplicationCommandType.ChatInput,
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
      guild: { id: south, features: [], locale: Locale.EnglishUS },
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
    const reference = {
      invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
      contractIdentity: Access.identity,
      wireVersion: Access.wireVersion,
    } as const;
    const value = Schema.decodeUnknownSync(Access.success)({
      workspaceId: north,
      capabilities: manage ? ["manage"] : [],
    });
    const reads: string[] = [];
    const now = new Date();
    yield* runSheetStatus(
      Option.some(north),
      {
        observeAuthorizationLoadWorkspaceCapabilities: () =>
          Stream.make(
            Option.some({
              reference,
              result: { _tag: "Success" as const, value, completedAt: now },
              submittedAt: now,
              updatedAt: now,
            }),
          ),
        getSheetConfiguration: (id) => {
          reads.push(id);
          if (mode === "needs-review") {
            return Effect.succeed(
              Option.some({
                ...row,
                source: {
                  kind: "legacy",
                  binding: { status: "unresolved", expectedTitle: "Settings" },
                },
                activeRevisionId: null,
                draftVersion: 5,
                baseRevisionId: null,
                baselineDigest: "private-baseline",
                legacyBinding: null,
                updatedBy: null,
                diagnostics: [],
                draft: null,
              }),
            );
          }
          return Effect.succeed(
            mode === "legacy" || mode === "empty"
              ? Option.none()
              : Option.some({
                  ...row,
                  source: { kind: "owned", revisionId: "r1" },
                  activeRevisionId: "r1",
                  draftVersion: 4,
                  baseRevisionId: "r1",
                  baselineDigest: null,
                  legacyBinding: null,
                  updatedBy: null,
                  diagnostics:
                    mode === "invalid"
                      ? [
                          {
                            severity: "error",
                            code: "InvalidRange",
                            path: "users",
                            message: "private details",
                          },
                        ]
                      : [],
                  draft: mode !== "active" ? { ...live, spreadsheetId: "next-sheet" } : live,
                }),
          );
        },
        getWorkspaceConfig: (id) => {
          reads.push(id);
          return Effect.succeed(
            Option.some({
              ...row,
              sheetId: mode === "legacy" || mode === "needs-review" ? "old-sheet" : null,
              autoCheckin: null,
              monitorConversationId: null,
              announcementConversationId: null,
            }),
          );
        },
        getSheetConfigurationRevisions: (id) => {
          reads.push(id);
          return Effect.succeed([
            {
              ...row,
              revisionId: "r1",
              spreadsheetId: live.spreadsheetId,
              configuration: live,
              createdBy: "user",
            },
          ]);
        },
      },
      {
        authorizationLoadWorkspaceCapabilities: {
          enqueue: (input) => {
            expect(input.workspaceId).toBe(north);
            return Effect.succeed(reference);
          },
          get: () => Stream.never,
          list: () => Stream.never,
        },
      },
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
      Effect.provideService(Ix.Interaction, interaction),
      Effect.provideService(InteractionResponse, response),
    );
    expect(replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(replies).toHaveLength(2);
    expect(reads).toEqual(manage ? [north, north] : []);
    return JSON.stringify(replies[1]);
  });
it.effect(
  "privately separates North’s live revision and draft from South and rechecks access",
  () =>
    Effect.gen(function* () {
      const pending = yield* inspect("pending");
      for (const part of [
        "live-sheet",
        "r1",
        "Draft v4",
        "next-sheet",
        "Changed: spreadsheetId",
        `https://example.org/dashboard/guilds/${north}/settings/sheet`,
        "Review all changes",
        "Review and activate",
        north,
      ])
        expect(pending).toContain(part);
      const denied = yield* inspect("pending", false);
      expect(denied).toContain("allowed");
      expect(denied).not.toContain("sheet");
      expect(denied).not.toContain(north);
    }),
);
it.effect("offers only applicable actions for unchanged, legacy and empty workspaces", () =>
  Effect.gen(function* () {
    const active = yield* inspect("active");
    expect(active).toContain("No pending changes");
    expect(active).toContain("Replace");
    expect(active).not.toContain("Review");
    const legacy = yield* inspect("legacy");
    expect(legacy).toContain("old-sheet");
    expect(legacy).toContain("legacy");
    expect(legacy).not.toContain("Replace");
    expect(yield* inspect("empty")).toContain("Connect");
  }),
);

it.effect("offers review without activation for a draft with errors", () =>
  Effect.gen(function* () {
    const invalid = yield* inspect("invalid");
    expect(invalid).toContain("Resume");
    expect(invalid).toContain("Review all changes");
    expect(invalid).not.toContain("Review and activate");
    expect(invalid).not.toContain("private details");
  }),
);

it.effect("keeps an incomplete legacy import visible until it is discarded", () =>
  Effect.gen(function* () {
    const pending = yield* inspect("needs-review");
    expect(pending).toContain("old-sheet");
    expect(pending).toContain("Draft v5");
    expect(pending).toContain("Review");
    expect(pending).not.toContain("No pending changes");
    expect(pending).not.toContain("activate");
    expect(pending).not.toContain("private-baseline");
  }),
);
