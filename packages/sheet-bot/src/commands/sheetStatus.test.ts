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
import { ConfigProvider, Context, Deferred, Effect, Layer, Option, Schema, Stream } from "effect";
import { AuthorizationLoadWorkspaceCapabilities as Access } from "sheet-workflow-contracts";
import { workflowInvocationIdFromString } from "sheet-workflow-http-client";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { runSheetImport, runSheetActivation, runSheetRange, runSheetStatus } from "./sheet";

const north = "123456789012345680";
const south = "123456789012345682";
const row = { workspaceId: north, createdAt: 1, updatedAt: 1, deletedAt: null };
const range = { sheetId: 0, startRow: 7, endRow: "sheet-end", startColumn: 1, endColumn: 2 };
const localRange = { startRow: 7, endRow: "sheet-end", startColumn: 1, endColumn: 2 };
const team = {
  entryId: "team",
  sheetId: 0,
  teamName: "auto",
  userNames: localRange,
  isv: { kind: "combined", range: localRange },
  tags: { kind: "constants", values: [] },
};
const schedule = {
  entryId: "schedule",
  channel: "main",
  day: 1,
  sheetId: 0,
  hourRange: localRange,
  breakRange: "auto",
  encoding: "none",
  fillRange: localRange,
  overfillRange: localRange,
  standbyRange: localRange,
  visibleCell: localRange,
};
const live = {
  schemaVersion: 1,
  spreadsheetId: "live-sheet",
  users: { userIds: range, userSheetNames: range },
  teams: [
    team,
    {
      ...team,
      entryId: "second",
      isv: { kind: "split", lead: localRange, backline: localRange, talent: localRange },
      tags: { kind: "ranges", range: localRange },
    },
  ],
  schedules: [schedule],
  runners: [],
  event: { startTimeEpochMs: 0 },
};
const candidate = {
  ...live,
  schemaVersion: 2,
  event: {
    startTimeEpochMs: 0,
    scheduleTimeReference: { kind: "event-start", instantEpochMs: 0, hour: 1 },
  },
};
type Mode =
  | "candidate"
  | "pending"
  | "invalid"
  | "active"
  | "needs-review"
  | "changed"
  | "legacy"
  | "empty";
const makeHarness = (mode: Mode, manage: boolean, capabilityWorkspace: string) => {
  const done = Deferred.makeUnsafe<void>();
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
  const capabilities = () =>
    Schema.decodeUnknownSync(Access.success)({
      workspaceId: capabilityWorkspace,
      capabilities: manage ? ["manage"] : [],
    });
  const reads: string[] = [];
  const now = new Date();
  const client: Parameters<typeof runSheetStatus>[1] = {
    observeAuthorizationLoadWorkspaceCapabilities: () =>
      Stream.make(
        Option.some({
          reference,
          result: { _tag: "Success" as const, value: capabilities(), completedAt: now },
          submittedAt: now,
          updatedAt: now,
        }),
      ),
    getSheetConfiguration: (id) => {
      reads.push(id);
      if (["candidate", "needs-review", "changed"].includes(mode)) {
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
            baselineDigest: mode === "changed" ? null : "private-baseline",
            legacyBinding: null,
            updatedBy: null,
            diagnostics:
              mode === "changed"
                ? [
                    {
                      code: "LegacySourceChanged",
                      severity: "error",
                      path: "source",
                      message: "private details",
                    },
                  ]
                : [],
            draft: mode === "candidate" ? candidate : null,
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
          sheetId: mode === "empty" ? null : "old-sheet",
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
          configuration: mode === "candidate" ? candidate : live,
          createdBy: "user",
        },
      ]);
    },
  };
  const workflow: Parameters<typeof runSheetStatus>[2] = {
    authorizationLoadWorkspaceCapabilities: {
      enqueue: (input) => {
        expect(input.workspaceId).toBe(north);
        return Effect.succeed(reference);
      },
      get: () => Stream.never,
      list: () => Stream.never,
    },
  };
  return {
    client,
    workflow,
    response,
    interaction,
    reads,
    replies,
    revoke: () => {
      manage = false;
    },
  };
};
const Harness = Context.Service<ReturnType<typeof makeHarness>>("SheetStatusHarness");
const inspect = (
  mode: Mode,
  {
    manage = true,
    capabilityWorkspace = north,
    grid = false,
    field = "users.userIds",
    entry = Option.none<string>(),
    a1 = Option.none<string>(),
  }: {
    manage?: boolean;
    capabilityWorkspace?: string;
    grid?: boolean;
    field?: string;
    entry?: Option.Option<string>;
    a1?: Option.Option<string>;
  } = {},
) =>
  Effect.gen(function* () {
    const { client, workflow, response, interaction, reads, replies } = yield* Harness;
    const queued: unknown[] = [];
    yield* (
      grid
        ? runSheetRange(
            Option.some(north),
            client,
            {
              ...workflow,
              enqueueSheetConfigurationEditDraft: (input) => {
                queued.push(input);
                return Effect.succeed({
                  invocationId: workflowInvocationIdFromString(
                    "123e4567-e89b-42d3-a456-426614174000",
                  ),
                  contractIdentity: "sheetConfiguration.editDraft" as const,
                  wireVersion: "1" as const,
                });
              },
            },
            field,
            entry,
            a1,
          )
        : runSheetStatus(Option.some(north), client, workflow)
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
      Effect.provideService(Ix.Interaction, interaction),
      Effect.provide(Unstorage.memoryLayer),
      Effect.provideService(InteractionResponse, response),
    );
    expect(replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(replies).toHaveLength(2);
    expect(queued).toEqual(
      Option.isSome(a1)
        ? [
            {
              workspaceId: north,
              expectedDraftVersion: 4,
              edit: { kind: "setRange", path: field, entryId: null, a1: a1.value },
            },
          ]
        : [],
    );
    expect(reads).toEqual(
      manage && capabilityWorkspace === north
        ? Array.from({ length: grid && mode !== "legacy" ? 1 : 2 }, () => north)
        : [],
    );
    return JSON.stringify(replies[1]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness(mode, manage, capabilityWorkspace))),
  );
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
      const denied = yield* inspect("pending", { manage: false });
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

it.effect("directs a manager to restore a changed legacy tab before importing", () =>
  Effect.gen(function* () {
    const reply = yield* inspect("changed");
    expect(reply).toContain("Restore or rebind");
    expect(reply).not.toContain("Import legacy settings");
    expect(reply).not.toContain("private details");
  }),
);
it.effect("denies a manage result for a different server without reading North", () =>
  Effect.gen(function* () {
    const reply = yield* inspect("pending", { capabilityWorkspace: south });
    expect(reply).toContain("allowed");
    expect(reply).not.toContain(north);
  }),
);
it.effect("opens the selected grid privately without saving and checks access again", () =>
  Effect.gen(function* () {
    const grid = yield* inspect("pending", { grid: true });
    expect(grid).toContain(
      `/dashboard/guilds/${north}/settings/sheet?sheetSection=users&sheetField=users.userIds&sheetHandoff=grid`,
    );
    expect(grid).toContain("Nothing was saved");
    expect(grid).not.toContain("next-sheet");
    const denied = yield* inspect("pending", { manage: false, grid: true });
    expect(denied).toContain("allowed");
    expect(denied).not.toContain(north);
    const legacy = yield* inspect("legacy", { grid: true });
    expect(legacy).toContain("sheetSection=overview");
    expect(legacy).toContain("JSON");
    expect(legacy).not.toContain("sheetField");
  }),
);

it.effect("only queues a matching legacy revision with the current version and baseline", () =>
  Effect.gen(function* () {
    for (const [mode, revision, manage] of [
      ["needs-review", "r1", true],
      ["candidate", "missing", true],
      ["candidate", "r1", false],
      ["candidate", "r1", true],
    ] as const) {
      const { client, workflow, response, interaction, replies, reads } = makeHarness(
        mode,
        manage,
        north,
      );
      const queued: unknown[] = [];
      yield* runSheetActivation(
        Option.some(north),
        client,
        {
          ...workflow,
          enqueueSheetConfigurationActivate: (input) => {
            queued.push(input);
            return Effect.succeed({
              invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174000"),
              contractIdentity: "sheetConfiguration.activate" as const,
              wireVersion: "1" as const,
            });
          },
        },
        revision,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
          ),
        ),
        Effect.provideService(Ix.Interaction, interaction),
        Effect.provideService(InteractionResponse, response),
        Effect.provide(Unstorage.memoryLayer),
      );
      expect(replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
      const reply = JSON.stringify(replies[1]);
      expect(reply).not.toContain("private-baseline");
      if (mode === "candidate" && revision === "r1" && manage) {
        expect(queued).toEqual([
          {
            workspaceId: north,
            expectedDraftVersion: 5,
            revisionId: "r1",
            expectedBaselineDigest: "private-baseline",
          },
        ]);
        expect(reply).toContain("activation");
      } else {
        expect(queued).toEqual([]);
        expect(reply).toContain(manage ? "sheetSection=overview" : "allowed");
        if (!manage) expect(reads).toEqual([]);
      }
    }
  }),
);
it.effect("does not open User IDs when the requested notes range is absent", () =>
  Effect.gen(function* () {
    const reply = yield* inspect("pending", { grid: true, field: "users.userNotes" });
    expect(reply).not.toContain("sheetField");
    expect(reply).toContain("A1");
    expect(reply).toContain("Nothing was saved");
  }),
);

it.effect("matches indexed grid targets and refuses automatic, absent or incompatible fields", () =>
  Effect.gen(function* () {
    for (const [field, id, target] of [
      ["teams.isv", "team", "teams[0].isv"],
      ["teams.isv.lead", "second", "teams[1].isv.lead"],
      ["teams.tags", "second", "teams[1].tags"],
      ["schedules.hourRange", "schedule", "schedules[0].hourRange"],
    ] as const) {
      expect(yield* inspect("pending", { grid: true, field, entry: Option.some(id) })).toContain(
        `sheetField=${encodeURIComponent(target)}&sheetEntry=entry%3A${id}`,
      );
    }
    for (const [field, id] of [
      ["teams.teamName", "team"],
      ["teams.tags", "team"],
      ["teams.isv.lead", "team"],
      ["teams.isv", "second"],
      ["schedules.breakRange", "schedule"],
      ["schedules.noteRange", "schedule"],
    ] as const) {
      const reply = yield* inspect("pending", { grid: true, field, entry: Option.some(id) });
      expect(reply).toContain("no selectable grid range");
      expect(reply).not.toContain("https://");
    }
  }),
);
it.effect("keeps known A1 edits available for an unset optional range", () =>
  Effect.gen(function* () {
    const reply = yield* inspect("pending", {
      grid: true,
      field: "users.userNotes",
      a1: Option.some("Users!D3:D5"),
    });
    expect(reply).toContain("range edit");
    expect(reply).not.toContain("sheetField");
  }),
);

it.effect(
  "keeps the preview private through a grid handoff and denies confirmation after access loss",
  () =>
    Effect.gen(function* () {
      const { client, workflow, response, interaction, reads, replies, revoke } = makeHarness(
        "pending",
        true,
        north,
      );
      const proposal = JSON.stringify({
        format: "tiarastack.sheet-configuration",
        version: 1,
        configuration: { ...live, spreadsheetId: "private-proposal", teams: [], schedules: [] },
      });
      const file = {
        filename: "proposal.json",
        size: proposal.length,
        url: "https://cdn.discordapp.com/attachments/1/proposal.json",
      };
      let downloads = 0;
      const http = HttpClient.make((request) => {
        downloads++;
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(proposal)));
      });
      const writes: string[] = [];
      const commands = {
        ...workflow,
        enqueueSheetConfigurationSaveDraft: () => {
          writes.push("save");
          return Effect.die("unexpected save");
        },
        enqueueSheetConfigurationEditDraft: () => {
          writes.push("edit");
          return Effect.die("unexpected edit");
        },
      };
      const server = Option.some(north);
      const submit = (confirm: boolean) =>
        runSheetImport(server, client, commands, http, file, confirm);
      const invoke = (action: ReturnType<typeof submit>, id: string) =>
        action.pipe(
          Effect.provideService(Ix.Interaction, { ...interaction, id }),
          Effect.provideService(InteractionResponse, response),
        );
      yield* invoke(submit(false), "123456789012345670");
      expect(JSON.stringify(replies[1])).toContain("confirm:true");
      const preview = JSON.stringify(replies[1]);
      yield* invoke(
        runSheetRange(server, client, commands, "users.userIds", Option.none(), Option.none()),
        "123456789012345671",
      );
      const link = JSON.stringify(replies[3]);
      expect(link).toContain("sheetHandoff=grid");
      expect(link).not.toContain("private-proposal");
      revoke();
      yield* invoke(submit(true), "123456789012345672");
      expect(replies).toHaveLength(6);
      for (const index of [0, 2, 4])
        expect(replies[index]).toEqual({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(replies[1])).toBe(preview);
      expect(replies[5]).toEqual({
        content: "You aren't allowed to manage Sheet Configuration in that server.",
      });
      expect(reads).toEqual([north, north]);
      expect(downloads).toBe(1);
      expect(writes).toEqual([]);
    }).pipe(
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
    ),
);
