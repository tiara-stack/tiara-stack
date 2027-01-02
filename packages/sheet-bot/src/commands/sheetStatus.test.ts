import { selectionDenied } from "./commandFixture";
import { checkRoomArgument } from "./sheetCheck";
import { literalDraftText } from "./sheetChanges";
import { choiceValue } from "./context";
import {
  WebSheetConfiguration,
  starterSheetConfiguration,
  replacementProgressDiagnostic,
  parseSheetRange,
  scheduleTimeReferenceMetadataForEvent,
} from "sheet-domain";
import {
  SheetConfigurationEditDraftInput,
  SheetConfigurationSaveDraftInput,
} from "sheet-workflow-contracts";
import { requestHandlers } from "./requests";
import { TestClock } from "effect/testing";
import { ZeroClientExecutorError } from "typhoon-zero/error";
import { CommandHelper } from "dfx/Interactions/commandHelper";
import { SheetZeroClient, SheetWorkflowHttpClient } from "../services";
import { WorkspaceId, SheetsDescribe, type SheetsDescribeInput } from "sheet-workflow-contracts";
import { expect, it } from "@effect/vitest";
import { Ix } from "dfx";
import type { APIChatInputApplicationCommandInteraction } from "dfx/types";
import {
  InteractionResponse,
  type CommandInteractionResponseContext,
} from "dfx-discord-utils/utils";
import {
  ApplicationCommandType,
  ApplicationCommandOptionType as Kind,
  ChannelType,
  InteractionType,
  Locale,
  MessageFlags,
} from "discord-api-types/v10";
import {
  ConfigProvider,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Match,
  Option,
  Schema,
  Stream,
} from "effect";
import {
  SheetsVerifyMetadata,
  AuthorizationLoadWorkspaceCapabilities as Access,
} from "sheet-workflow-contracts";
import {
  makeSheetWorkflowHttpClients,
  WorkflowInputRejected,
  WorkflowTransportUnavailable,
  workflowInvocationIdFromString,
} from "sheet-workflow-http-client";
import {
  makeSheetWorkflowHttpClientShape,
  type SheetWorkflowHttpClientShape,
} from "../services/sheetWorkflowHttp";
import { requestKey } from "../utils/requestReceipt";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import {
  runSheetConnect,
  runSheetEdit,
  runSheetCheck,
  makeSheetCommand,
  runSheetImport,
  makeImportReviews,
  runSheetRange,
  runSheetStatus,
} from "./sheet";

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
  channel: "Room A",
  day: 2,
  sheetId: 0,
  hourRange: localRange,
  breakRange: "auto",
  encoding: "none",
  fillRange: localRange,
  overfillRange: localRange,
  standbyRange: localRange,
  visibleCell: { ...localRange, endRow: 8 },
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
const optionalUsers = {
  userIds: range,
  userSheetNames: { ...range, startColumn: 2, endColumn: 3 },
  userNotes: { ...range, startColumn: 3, endColumn: 4 },
  monitors: {
    ids: { ...range, startColumn: 4, endColumn: 5 },
    names: { ...range, startColumn: 5, endColumn: 6 },
  },
  oshis: { ...range, startColumn: 6, endColumn: 7 },
};
const twelveHours = { ...localRange, startRow: 3, endRow: 15 };
const twelveHourSchedule = {
  ...schedule,
  hourRange: twelveHours,
  overfillRange: twelveHours,
  standbyRange: twelveHours,
};
const dayTwo = {
  ...live,
  schedules: [
    { ...twelveHourSchedule, fillRange: { startRow: 3, endRow: 15, startColumn: 2, endColumn: 6 } },
  ],
};
const dashboard = {
  ...dayTwo,
  users: { ...live.users, userNotes: { ...range, startColumn: 4, endColumn: 5 } },
  schedules: [
    { ...twelveHourSchedule, fillRange: { startRow: 3, endRow: 15, startColumn: 3, endColumn: 7 } },
  ],
};
const merged = {
  ...dashboard,
  schedules: [
    { ...twelveHourSchedule, fillRange: { startRow: 4, endRow: 16, startColumn: 2, endColumn: 6 } },
  ],
};
const historical = {
  ...live,
  schedules: [{ ...schedule, visibleCell: { ...localRange, endColumn: 4 } }],
};
const chapter = { ...live, event: { startTimeEpochMs: 172800000 } };
const chapterReference = { kind: "chapter-start", instantEpochMs: 172800000, hour: 49 } as const;
const candidate = {
  ...live,
  schemaVersion: 2,
  event: {
    startTimeEpochMs: 0,
    scheduleTimeReference: { kind: "event-start", instantEpochMs: 0, hour: 1 },
  },
};
const roomPrefix = "A".repeat(55);
const literalRoom = "A".repeat(28) + "…" + "A".repeat(22) + " East";
const selectableRooms = [
  "Room A",
  "room a",
  roomPrefix + " East",
  roomPrefix + " West",
  literalRoom,
];
const longEntry = "界".repeat(96);
const beyondGrid = { ...localRange, endRow: 101 };
const retryRoom = "**Room** <@123456789012345678>\n/other";
const retryRooms = [
  retryRoom,
  retryRoom.replace("\n", "\\n"),
  "**bold** _italic_ `code` ~title~ | [link](https://example.org)",
  "<@123456789012345678> @everyone",
  "Room  A\tEast",
  "A" + "\u2028".repeat(98) + "Z",
  "a".repeat(64),
];
const oversizedRooms = [
  "A".repeat(2300),
  "**Room** @everyone <@123456789012345678>" + "\u2028".repeat(400) + "East",
  "🌙".repeat(1400) + "West",
];
const retryConfiguration = {
  ...live,
  schedules: [...retryRooms, ...oversizedRooms].map((channel, index) => ({
    ...schedule,
    entryId: "retry-" + index,
    channel,
    fillRange: index === 0 ? { ...localRange, startRow: 8 } : localRange,
  })),
};
type Mode =
  | "check-room"
  | "long-preview"
  | "rectangles"
  | "grid-rooms"
  | "selectable"
  | "wide-visibility"
  | "tall-visibility"
  | "collision-groups"
  | "middle-rooms"
  | "long-rooms"
  | "paged"
  | "optional-schedule"
  | "encoded"
  | "multiple"
  | "historical"
  | "historical-only"
  | "live-only"
  | "named"
  | "shared-teams"
  | "all-long-labels"
  | "label-pages"
  | "unnamed-teams"
  | "overflow-teams"
  | "check-overflow"
  | "ambiguous-runners"
  | "distinct-entries"
  | "duplicate-entries"
  | "tagged-team"
  | "many-unrelated"
  | "many-related"
  | "chapter"
  | "chapter-draft"
  | "literal-draft"
  | "competition"
  | "correction"
  | "users"
  | "optional-users"
  | "candidate"
  | "initial"
  | "pending"
  | "unverified"
  | "mixed-errors"
  | "invalid"
  | "active"
  | "needs-review"
  | "changed"
  | "legacy"
  | "empty";
const draftDiagnostics = (mode: Mode, incomplete: boolean) => {
  const diagnostics = [];
  if (incomplete || mode === "mixed-errors") {
    diagnostics.push({
      severity: "error",
      code: "InvalidRange",
      path: "users.userIds",
      message: "private details",
    });
  }
  if (mode === "unverified" || mode === "mixed-errors") {
    diagnostics.push({
      severity: "error",
      code: "ProviderRejected",
      path: "spreadsheetId",
      message: "Sheet bindings are unverified. Check sharing and retry before publication.",
    });
  }
  return diagnostics;
};
const labelRoster = (version: number, allNamed = false) =>
  Array.from({ length: 32 }, (_, index) => {
    const cells = { ...localRange, startRow: index + 1, endRow: index + 2 };
    return {
      ...team,
      entryId: "private-label-" + index + "-" + version,
      userNames: cells,
      isv: { kind: "combined" as const, range: cells },
      ...(index === 31 && !allNamed
        ? {}
        : { name: "Team " + (index + 1) + " " + "_*🚀".repeat(48) }),
    };
  });

const makeHarness = (
  mode: Mode,
  manage: boolean,
  capabilityWorkspace: string | readonly string[],
  storedDiagnostics?: ReadonlyArray<Record<string, string>>,
  previewEntry = longEntry,
  savedRevisionIds: readonly string[] = ["saved"],
) => {
  const liveReference =
    mode === "chapter" || mode === "chapter-draft"
      ? chapterReference
      : candidate.event.scheduleTimeReference;
  const removed = new Set<string>();
  const namedRunner = { entryId: "original", name: "Mika", hours: [{ start: 8, end: 10 }] };
  let currentVersion = 4;
  let discarded = false;
  const staging = { mismatch: false, restoresLive: false, versions: Array<number>(), reads: 0 };
  const readDraftVersion = () => {
    if (currentVersion !== simulation.version || !simulation.saved) return currentVersion;
    const version = staging.versions[staging.reads];
    staging.reads++;
    return version ?? currentVersion;
  };
  const revisionReplica = { missingReads: 0, reads: 0, mismatch: false, corrupt: false };
  let published: string | undefined;
  let baselineDigest: string | null = null;

  const applied = {
    ...live,
    schemaVersion: 2,
    schedules: [{ ...schedule, fillRange: { ...localRange, startColumn: 3, endColumn: 4 } }],
  };

  let eventDraft: WebSheetConfiguration | undefined;
  const savedConfiguration = () => {
    if (revisionReplica.corrupt) return { schemaVersion: "malformed" };
    if (revisionReplica.mismatch) return candidate;
    if (eventDraft) return eventDraft;
    return {
      ...(mode === "live-only" ? applied : merged),
      schemaVersion: 2,
      event: candidate.event,
    };
  };

  const simulation = {
    concurrent: false,
    stagedDiagnostics: Array<Record<string, string>>(),
    revokeOnSnapshot: false,
    rejectRevision: false,
    activationAttempts: 0,
    beforeActivationResult: Effect.void,
    stallRead: "",
    readsUntilStall: 0,
    stalled: false,
    savedReadFailure: "",
    retryReadFailure: "",
    revokeOnFailedRead: false,
    retryStateReads: 0,
    retryMetadataReads: 0,
    activation: "success",
    providerCode: "",
    saved: false,
    version: mode === "live-only" ? 5 : 6,
  };
  const stagedConfiguration = () => (simulation.saved ? (eventDraft ?? applied) : null);
  const userColumns = {
    userNotes: { ...range, startColumn: 3, endColumn: 4, endRow: 47 },
    userIds: { ...range, endRow: 47 },
    userSheetNames: { ...range, startColumn: 2, endColumn: 3, endRow: 47 },
  };
  let monitorColumns:
    | { ids: typeof userColumns.userIds; names: typeof userColumns.userSheetNames }
    | undefined;
  const incomplete = mode === "invalid" || mode === "initial";
  let revisionId = mode === "initial" ? null : "r1";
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
  let requestedWorkspace = north;
  const capabilities = () =>
    Schema.decodeUnknownSync(Access.success)({
      workspaceId:
        typeof capabilityWorkspace === "string" ? capabilityWorkspace : requestedWorkspace,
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
      const draftVersion = readDraftVersion();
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
              workspaceId: id,
              source: {
                kind: "owned",
                revisionId,
                scheduleTimeReference: liveReference,
              },
              activeRevisionId: revisionId,
              draftVersion,
              baseRevisionId: revisionId,
              baselineDigest,
              legacyBinding: null,
              updatedBy: null,
              diagnostics: simulation.saved
                ? simulation.stagedDiagnostics
                : (storedDiagnostics ?? draftDiagnostics(mode, incomplete)),
              draft: Match.value(mode)
                .pipe(
                  Match.whenOr("wide-visibility", "tall-visibility", (kind) => ({
                    ...live,
                    schedules: [
                      {
                        ...schedule,
                        visibleCell: {
                          ...schedule.visibleCell,
                          endColumn: kind === "wide-visibility" ? 3 : 2,
                          endRow: kind === "tall-visibility" ? 9 : 8,
                        },
                      },
                    ],
                  })),
                  Match.whenOr("unnamed-teams", "label-pages", "all-long-labels", (kind) => ({
                    ...live,
                    teams:
                      kind !== "unnamed-teams"
                        ? labelRoster(draftVersion, kind === "all-long-labels")
                        : [
                            { ...team, name: "Blue" },
                            { ...team, entryId: "private-same-tab" },
                            { ...team, entryId: "private-other-tab", sheetId: 1 },
                          ],
                  })),
                  Match.when("check-room", () => ({
                    ...retryConfiguration,
                    spreadsheetId: "next-sheet",
                  })),
                  Match.when("literal-draft", () => ({
                    ...dayTwo,
                    teams: [{ ...team, name: "**Alpha**" }, ...live.teams.slice(1)],
                    runners: [literalRunner],
                  })),
                  Match.when("tagged-team", () => ({
                    ...live,
                    teams: [
                      { ...team, name: "Blue", tags: { kind: "constants", values: ["red"] } },
                    ],
                  })),
                  Match.when("ambiguous-runners", () => ({
                    ...live,
                    runners: [mika, { ...mika, name: "MIKA", entryId: "second-mika" }, kai],
                  })),
                  Match.when("distinct-entries", () => ({
                    ...live,
                    teams: [
                      { ...team, name: "Blue" },
                      { ...team, name: "Sky", entryId: "sky" },
                    ],
                    runners: [mika, kai],
                  })),
                  Match.when("duplicate-entries", () => ({
                    ...live,
                    teams: [
                      { ...team, name: "Blue" },
                      { ...team, name: "Sky" },
                    ],
                    runners: ["Mika", "Kai"].map((name) => ({
                      name,
                      entryId: "dup",
                      hours: [{ start: 8, end: 10 }],
                    })),
                  })),
                  Match.whenOr("many-unrelated", "many-related", (kind) => ({
                    ...live,
                    teams: [
                      ...Array.from({ length: 40 }, (_, i) => ({
                        ...team,
                        name: "Existing team " + i,
                        entryId: "existing" + i,
                        sheetId: kind === "many-related" ? 0 : 1,
                      })),
                      { ...team, name: "Blue" },
                    ],
                  })),
                )
                .pipe(
                  Match.whenOr("shared-teams", "overflow-teams", "check-overflow", (kind) => ({
                    ...live,
                    ...(kind === "check-overflow"
                      ? {
                          spreadsheetId: "x".repeat(160),
                          schedules: Array.from({ length: 6 }, (_, i) => ({
                            ...schedule,
                            entryId: "big" + i,
                            day: i + 1,
                            visibleCell: { ...localRange, endColumn: 9, endRow: 500 },
                          })),
                        }
                      : {}),
                    teams: [
                      { ...team, name: "Blue" },
                      { ...team, name: "Sky", entryId: "sky" },
                      ...Array.from({ length: kind === "shared-teams" ? 0 : 8 }, (_, i) => {
                        const other = { ...localRange, startColumn: 3, endColumn: 4 };
                        return {
                          ...team,
                          entryId: "later" + i,
                          name: "Later team " + i,
                          userNames: other,
                          isv: { kind: "combined", range: other },
                        };
                      }),
                    ],
                  })),
                  Match.when("named", () => ({
                    ...live,
                    teams: [{ ...team, name: "Blue" }],
                    runners: [namedRunner],
                  })),
                  Match.when("historical", () => historical),
                  Match.when("chapter", () => null),
                  Match.when("chapter-draft", () => ({
                    ...chapter,
                    schemaVersion: 2,
                    event: {
                      ...chapter.event,
                      scheduleTimeReference: {
                        kind: "event-start",
                        instantEpochMs: 172800000,
                        hour: 1,
                      },
                    },
                  })),
                  Match.whenOr("live-only", "historical-only", () =>
                    simulation.concurrent
                      ? { ...live, users: dashboard.users }
                      : stagedConfiguration(),
                  ),
                  Match.whenOr("long-rooms", "middle-rooms", (kind) => ({
                    ...live,
                    schedules: ["East", "West"].map((direction) => ({
                      ...schedule,
                      entryId: direction,
                      channel:
                        roomPrefix +
                        " " +
                        direction +
                        (kind === "middle-rooms" ? " " + roomPrefix : ""),
                    })),
                  })),
                  Match.when("grid-rooms", () => ({
                    ...live,
                    schedules: (
                      [
                        ["Room A", 2],
                        ["Room A", 3],
                        ["Room B", 2],
                        ["Room B", 3],
                        ["Room C", 4],
                      ] as const
                    ).map(([channel, day], index) => ({
                      ...schedule,
                      channel,
                      day,
                      entryId: "grid-" + index,
                      fillRange: channel === "Room B" ? { ...localRange, startRow: 8 } : localRange,
                    })),
                  })),
                  Match.when("selectable", () => ({
                    ...live,
                    schedules: selectableRooms
                      .map((channel, index) => ({
                        ...schedule,
                        channel,
                        entryId: "private-" + index,
                        fillRange: { ...localRange, startRow: 8 + index },
                      }))
                      .filter((row) => !removed.has(row.channel)),
                  })),
                  Match.when("collision-groups", () => ({
                    ...live,
                    schedules: ["East 1", "West 1", "East 2", "West 2"].map((key) => ({
                      ...schedule,
                      entryId: key.replace(" ", "-"),
                      channel:
                        roomPrefix + " " + key.slice(0, 4) + " " + roomPrefix + key.slice(-1),
                    })),
                  })),
                  Match.when("paged", () => ({
                    ...live,
                    schedules: Array.from({ length: 6 }, (_, index) => ({
                      ...schedule,
                      channel: "A".repeat(2100),
                      entryId: String(index),
                      day: index + 1,
                    })),
                  })),
                  Match.whenOr("encoded", "multiple", "optional-schedule", (kind) => ({
                    ...live,
                    schedules:
                      kind === "optional-schedule"
                        ? [
                            {
                              ...schedule,
                              breakRange: localRange,
                              monitorRange: localRange,
                              noteRange: localRange,
                              screenshotRange: localRange,
                            },
                          ]
                        : [
                            schedule,
                            {
                              ...schedule,
                              entryId: "second",
                              sheetId: 1,
                              encoding: kind === "encoded" ? "bold" : "none",
                            },
                          ],
                  })),
                  Match.when("long-preview", () => ({
                    ...live,
                    schedules: [
                      {
                        ...schedule,
                        entryId: previewEntry,
                        hourRange: beyondGrid,
                        breakRange: beyondGrid,
                        monitorRange: beyondGrid,
                        fillRange: beyondGrid,
                        overfillRange: beyondGrid,
                        standbyRange: beyondGrid,
                        noteRange: beyondGrid,
                      },
                    ],
                  })),
                  Match.when("rectangles", () => ({
                    ...live,
                    schedules: [
                      { endColumn: 1 },
                      { startColumn: 3 },
                      { endRow: 7 },
                      { endRow: 6 },
                      {},
                    ].map((override, index) => ({
                      ...schedule,
                      entryId: "shape-" + index,
                      day: index + 1,
                      fillRange: { ...localRange, ...override },
                      screenshotRange: { ...localRange, endRow: 10 },
                      hourRange: index === 0 ? { ...localRange, endColumn: 1 } : localRange,
                    })),
                  })),
                  Match.whenOr("users", "optional-users", (kind) => ({
                    ...live,
                    users:
                      kind === "optional-users"
                        ? optionalUsers
                        : {
                            ...userColumns,
                            ...(monitorColumns ? { monitors: monitorColumns } : {}),
                          },
                  })),
                  Match.when("competition", () => {
                    const drafts = staging.restoresLive
                      ? [dayTwo, { ...dayTwo, schedules: dashboard.schedules }, dayTwo]
                      : [dayTwo, dashboard, merged];
                    const draft = drafts[draftVersion - 4] ?? dashboard;
                    if (draftVersion !== 6) return draft;
                    // Zero upgrades the stored schema marker on draft upsert.
                    return { ...(staging.mismatch ? dashboard : draft), schemaVersion: 2 };
                  }),
                  Match.when("correction", () => ({
                    ...live,
                    schedules: [{ ...schedule, fillRange: { ...localRange, startRow: 8 } }],
                  })),
                  Match.when("invalid", () => ({
                    ...live,
                    spreadsheetId: "next-sheet",
                    users: { ...live.users, userIds: { ...range, endColumn: 1 } },
                  })),
                  Match.when("active", () => live),
                  Match.orElse(() => (discarded ? null : { ...live, spreadsheetId: "next-sheet" })),
                ),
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
      if (simulation.saved && simulation.revokeOnSnapshot) manage = false;
      return Effect.succeed([
        ...(published && ++revisionReplica.reads > revisionReplica.missingReads
          ? [
              {
                ...row,
                revisionId: published,
                spreadsheetId: live.spreadsheetId,
                configuration: savedConfiguration(),
                createdBy: "user",
              },
            ]
          : []),
        ...(mode === "pending" ||
        mode === "active" ||
        mode === "historical-only" ||
        mode === "overflow-teams"
          ? savedRevisionIds.map((revisionId) => ({
              ...row,
              revisionId,
              spreadsheetId: "next-sheet",
              configuration: {
                ...(mode === "historical-only" ? live : candidate),
                spreadsheetId: "next-sheet",
              },
              createdBy: "user",
            }))
          : []),
        {
          ...row,
          revisionId: "r1",
          spreadsheetId: live.spreadsheetId,
          configuration: Match.value(mode).pipe(
            Match.when("check-room", () => retryConfiguration),
            Match.when("competition", () => dayTwo),
            Match.whenOr("chapter", "chapter-draft", () => chapter),
            Match.when("candidate", () => candidate),
            Match.whenOr("historical", "historical-only", () => historical),
            Match.orElse(() => live),
          ),
          createdBy: "user",
        },
      ]);
    },
  };
  const queued: unknown[] = [];
  const workflow: Parameters<typeof runSheetEdit>[2] &
    Pick<SheetWorkflowHttpClientShape, "enqueueSheetConfigurationActivate"> = {
    enqueueSheetConfigurationSaveDraft: (input, options) => {
      if (
        mode === "live-only" &&
        input.configuration &&
        input.configuration.event.startTimeEpochMs !== live.event.startTimeEpochMs
      )
        eventDraft = input.configuration;
      queued.push(input);
      return Effect.succeed({
        ...reference,
        invocationId: options?.invocationId ?? reference.invocationId,
        contractIdentity: "sheetConfiguration.saveDraft" as const,
      });
    },
    enqueueSheetConfigurationEditDraft: (input) => {
      queued.push(input);
      return Effect.succeed({
        ...reference,
        contractIdentity: "sheetConfiguration.editDraft" as const,
      });
    },
    enqueueSheetConfigurationActivate: (input, options) => {
      simulation.activationAttempts++;
      if (simulation.activation === "transport")
        return Effect.fail(
          new WorkflowTransportUnavailable({
            operation: "Enqueue",
            retryable: false,
            message: "private details",
          }),
        );
      if (simulation.activation.startsWith("reject")) {
        if (simulation.activation === "reject-revoked") manage = false;
        if (simulation.activation === "reject-changed") currentVersion++;
        if (simulation.activation === "reject-revision") revisionReplica.mismatch = true;
        return Effect.fail(new WorkflowInputRejected({ message: "private details" }));
      }
      queued.push(input);
      return Effect.succeed({
        ...reference,
        invocationId: options?.invocationId ?? reference.invocationId,
        contractIdentity: "sheetConfiguration.activate" as const,
      });
    },
    authorizationLoadWorkspaceCapabilities: {
      enqueue: (input) => {
        if (typeof capabilityWorkspace === "string") expect(input.workspaceId).toBe(north);
        else expect(capabilityWorkspace).toContain(input.workspaceId);
        requestedWorkspace = input.workspaceId;
        return Effect.succeed(reference);
      },
      get: () => Stream.never,
      list: () => Stream.never,
    },
  };
  return {
    removed,
    namedRunner,
    staging,
    revisionReplica,
    simulation,
    getRevision: () => published,
    setPair: (monitor: boolean, rows: number, columns = 1) => {
      const ids = { ...range, endRow: 7 + rows, endColumn: range.startColumn + columns };
      if (monitor) monitorColumns = { ids, names: userColumns.userSheetNames };
      else userColumns.userIds = ids;
    },
    changeBaseline: (value: string | null = "other") => {
      baselineDigest = value;
    },
    revisionSaved: (id: string) => {
      published = id;
    },
    finishDiscard: () => {
      discarded = true;
      currentVersion++;
    },
    advanceDraft: () => {
      currentVersion++;
    },
    serverName: "North",
    tabName: "Day Two",
    metadataFetchedAtEpochMs: 1,
    includeEveningTab: mode === "multiple" || mode === "encoded",
    unverified: false,
    additionalTabs:
      mode === "unnamed-teams"
        ? [
            {
              sheetId: 1,
              title: "Evening",
              rowCount: 100,
              columnCount: 20,
              hidden: false,
              sheetType: "GRID",
            },
          ]
        : [],
    tabId: 0,
    rowCount: 100,
    columnCount: 20,
    blockNextSubmission: false,
    metadataFailure: false,
    failAtSubmission: 0,
    blockAtSubmission: 0,
    metadataDenial: "",
    previouslyLiveRevisionId: "saved" as string | undefined,
    renameAtSubmission: 0,
    resizeAtSubmission: 0,
    denyAtSubmission: 0,
    metadata: { submissions: 0, observations: 0 },
    queued,
    client,
    workflow,
    response,
    interaction,
    reads,
    replies,
    activate: () => {
      revisionId = "r2";
    },
    restoreAccess: () => {
      manage = true;
    },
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
    const { client, workflow, response, interaction, reads, replies, queued } = yield* Harness;
    yield* (
      grid
        ? runSheetRange(Option.some(north), client, workflow, field, entry, a1)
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
        ? Array.from(
            { length: mode === "initial" || (grid && mode !== "legacy") ? 1 : 2 },
            () => north,
          )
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
      expect(denied).toContain(selectionDenied);
      expect(denied).not.toContain("sheet");
      expect(denied).not.toContain(north);
    }),
);
it.effect("offers only applicable actions for unchanged, legacy and empty workspaces", () =>
  Effect.gen(function* () {
    const active = yield* inspect("active");
    expect(active).toContain("No pending changes");
    expect(active).toContain("Inspect live settings");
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
    expect(reply).toContain(selectionDenied);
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
    expect(denied).toContain(selectionDenied);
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
      const {
        invoke,
        h: { reads, queued },
        requests,
      } = yield* sheetCommandHarness("review").pipe(
        Effect.provide(Layer.sync(Harness, () => makeHarness(mode, manage, north))),
      );
      const reply = yield* invoke("1000", [
        publicationServer,
        namedOption("action", "activate"),
        namedOption("revision_id", revision),
      ]).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
          ),
        ),
      );

      expect(reply).not.toContain("private-baseline");
      if (mode === "candidate" && revision === "r1" && manage) {
        expect(requests).toMatchObject([
          { workspaceId: north, spreadsheetId: "live-sheet", readPolicy: "fresh" },
        ]);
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
        expect(requests).toEqual([]);
        expect(reply).toContain(manage ? "sheetSection=overview" : selectionDenied);
        if (!manage) expect(reads).toEqual([]);
      }
    }
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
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

const makeProposalSession = () => {
  const harness = makeHarness("pending", true, north);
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
    ...harness.workflow,
    enqueueSheetConfigurationSaveDraft: () => {
      writes.push("save");
      return Effect.die("unexpected save");
    },
    enqueueSheetConfigurationEditDraft: () => {
      writes.push("edit");
      return Effect.die("unexpected edit");
    },
  };
  return {
    ...harness,
    file,
    http,
    commands,
    writes,
    get downloads() {
      return downloads;
    },
  };
};
const ProposalSession =
  Context.Service<ReturnType<typeof makeProposalSession>>("SheetProposalSession");

it.effect(
  "keeps the preview private through a grid handoff and denies confirmation after access loss",
  () =>
    Effect.gen(function* () {
      const session = yield* ProposalSession;
      const {
        client,
        response,
        interaction,
        reads,
        replies,
        revoke,
        file,
        http,
        commands,
        writes,
      } = session;
      const server = Option.some(north);
      const reviews = yield* makeImportReviews;
      const submit = ({ confirm }: { confirm: boolean }) =>
        runSheetImport(server, client, commands, http, reviews, {
          file,
          action: confirm ? "replace" : "preview",
          approval: confirm ? "123456789012345670" : undefined,
        });
      const invoke = (action: ReturnType<typeof submit>, id: string) =>
        action.pipe(
          Effect.provideService(Ix.Interaction, { ...interaction, id }),
          Effect.provideService(InteractionResponse, response),
        );
      yield* invoke(submit({ confirm: false }), "123456789012345670");
      expect(JSON.stringify(replies[1])).toContain("Replace draft");
      const preview = JSON.stringify(replies[1]);
      yield* invoke(
        runSheetRange(server, client, commands, "users.userIds", Option.none(), Option.none()),
        "123456789012345671",
      );
      const link = JSON.stringify(replies[3]);
      expect(link).toContain("sheetHandoff=grid");
      expect(link).not.toContain("private-proposal");
      revoke();
      yield* invoke(submit({ confirm: true }), "123456789012345672");
      expect(replies).toHaveLength(6);
      for (const index of [0, 2, 4])
        expect(replies[index]).toEqual({ flags: MessageFlags.Ephemeral });
      expect(JSON.stringify(replies[1])).toBe(preview);
      expect(replies[5]).toEqual({
        content: selectionDenied,
      });
      expect(reads).toEqual([north, north, north, north]);
      expect(session.downloads).toBe(1);
      expect(writes).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(ProposalSession, makeProposalSession)),
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
    ),
);

const connect = (
  action: string,
  mode: Mode = "empty",
  manage = true,
  provider = "ok",
  id = "secret-123456",
) =>
  Effect.gen(function* () {
    const { client, workflow, response, interaction, replies } = makeHarness(mode, manage, north);
    const reads: string[] = [];
    let revoked = false;
    let pending = provider === "pending";
    const reference = {
      invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174001"),
      contractIdentity: SheetsVerifyMetadata.identity,
      wireVersion: SheetsVerifyMetadata.wireVersion,
    } as const;
    yield* runSheetConnect(
      Option.some(north),
      action === "preview" ? "https://docs.google.com/spreadsheets/d/" + id + "/edit#gid=0" : id,
      action,
      {
        ...client,
        getSheetConfigurationRevisions: (id) =>
          client.getSheetConfigurationRevisions(id).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                revoked = provider === "lost-during-lookup";
              }),
            ),
          ),
        observeAuthorizationLoadWorkspaceCapabilities: (...args) =>
          (revoked
            ? makeHarness(mode, false, north).client
            : client
          ).observeAuthorizationLoadWorkspaceCapabilities(...args),
      },
      {
        ...workflow,
        sheetsVerifyMetadata: {
          enqueue: (input) => {
            expect(input).toEqual({
              workspaceId: north,
              spreadsheetId: id,
              version: mode === "empty" ? 0 : 4,
            });
            reads.push(input.spreadsheetId);
            return Effect.succeed(reference);
          },
          get: (ref) => {
            expect(ref).toEqual(reference);
            revoked ||= provider === "revoked";
            if (provider === "failed")
              return Stream.fail(
                new WorkflowTransportUnavailable({
                  operation: "Observe",
                  message: "private details",
                  retryable: false,
                }),
              );
            if (pending) {
              pending = false;
              return Stream.make(
                Option.some({
                  reference,
                  result: { _tag: "Pending" as const, phase: "Queued" as const },
                  submittedAt: new Date(),
                  updatedAt: new Date(),
                }),
              );
            }
            const now = new Date();
            const value = Schema.decodeUnknownSync(SheetsVerifyMetadata.success)({
              workspaceId: provider === "wrong-server" ? south : north,
              spreadsheetId: provider === "mismatch" ? "different" : id,
              ticket: provider === "trusted" ? null : "123e4567-e89b-42d3-a456-426614174002",
            });
            return Stream.make(
              Option.some({
                reference,
                result: { _tag: "Success" as const, value, completedAt: now },
                submittedAt: now,
                updatedAt: now,
              }),
            );
          },
          list: () => Stream.die("must observe only the user's invocation"),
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
      Effect.provide(Unstorage.memoryLayer),
    );
    expect(replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(replies).toHaveLength(2);
    return { reply: JSON.stringify(replies[1]), reads };
  });
it.live("polls pending verification without submitting another workflow", () =>
  Effect.gen(function* () {
    const result = yield* connect("preview", "empty", true, "pending");
    expect(result.reads).toEqual(["secret-123456"]);
    expect(result.reply).toContain("/dashboard/?connect=google#");
  }),
);
it.effect("checks identity privately before staging an incomplete initial draft", () =>
  Effect.gen(function* () {
    const preview = yield* connect("preview");
    expect(preview.reads).toEqual(["secret-123456"]);
    expect(preview.reply).toContain("https://example.org/dashboard/?connect=google#123e4567");
    expect(preview.reply).not.toContain("secret");
    expect(preview.reply).not.toContain("Tournament");
    expect(preview.reply).toContain("Nothing is staged");
  }),
);
it.effect("stops on cancellation, denied access, legacy sources and provider failures", () =>
  Effect.gen(function* () {
    const legacy = yield* connect("preview", "legacy");
    expect(legacy.reply).toContain("sheetSection=overview");
    for (const result of [
      yield* connect("cancel"),
      yield* connect("preview", "empty", false),
      legacy,
    ]) {
      expect(result.reads).toEqual([]);

      expect(result.reply).not.toContain("secret");
    }
    for (const provider of ["failed", "mismatch", "wrong-server"]) {
      const result = yield* connect("preview", "empty", true, provider);
      expect(result.reply).toContain("retry");
      expect(result.reply).not.toContain("private details");
    }
    const revoked = yield* connect("preview", "empty", true, "revoked");
    expect(revoked.reply).toContain(selectionDenied);
    expect(revoked.reply).not.toContain("Tournament");

    const same = yield* connect("preview", "active", true, "ok", "live-sheet");
    expect(same.reply).toContain("already");
  }),
);
it.effect("resumes the incomplete draft without showing a live sheet or offering activation", () =>
  Effect.gen(function* () {
    const status = yield* inspect("initial");
    for (const text of [
      "Live spreadsheet: none",
      "next-sheet",
      "Resume in SheetWeb",
      "user ranges",
    ])
      expect(status).toContain(text);
    expect(status).not.toContain("Review and activate");
  }),
);

it.effect("checks access before disclosing either outcome of an active revision lookup", () =>
  Effect.gen(function* () {
    for (const id of ["live-sheet", "foreign"]) {
      const result = yield* connect("preview", "active", true, "lost-during-lookup", id);
      expect(result.reply).toContain(selectionDenied);
      expect(result.reply).not.toMatch(/already|Existing setup|dashboard/);
    }
  }),
);
it.effect("resumes verified initial setup without opening a new consent flow", () =>
  Effect.gen(function* () {
    const verified = yield* connect("preview", "initial", true, "trusted", "next-sheet");
    expect(verified.reply).toContain("already verified");
    expect(verified.reply).toContain("/sheet status");
    expect(verified.reply).not.toContain("dashboard");
    const pending = yield* connect("preview", "initial", true, "ok", "next-sheet");
    expect(pending.reply).toContain("dashboard");
  }),
);

it.effect(
  "opens a private replacement handoff for active and pending files without disclosing their IDs",
  () =>
    Effect.gen(function* () {
      for (const mode of ["active", "initial", "pending"] as const) {
        const result = yield* connect("preview", mode, true, "ok", "new-sheet");
        expect(result.reads).toEqual(["new-sheet"]);
        expect(result.reply).toContain("/dashboard/?connect=google#");
        expect(result.reply).toContain("review each range");
        expect(result.reply).not.toMatch(/live-sheet|next-sheet|new-sheet/);
      }
    }),
);

const preview = (
  input: Parameters<typeof runSheetEdit>[4],
  mode: Mode = "pending",
  manage = true,
  revokeDuringRead = false,
) =>
  Effect.gen(function* () {
    const h = yield* Harness;
    const before = JSON.stringify(live);
    yield* runSheetEdit(
      Effect.succeed({ id: north, name: "North" }),
      h.client,
      h.workflow,
      (workspace) => {
        expect(workspace).toBe(north);
        if (revokeDuringRead) h.revoke();
        return Effect.succeed([
          { sheetId: 0, title: "Day Two", rowCount: 31, columnCount: 20 },
          { sheetId: 1, title: "Evening", rowCount: 31, columnCount: 20 },
        ]);
      },
      input,
    ).pipe(
      Effect.provideService(Ix.Interaction, h.interaction),
      Effect.provideService(InteractionResponse, h.response),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    );
    expect(h.replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(h.replies).toHaveLength(2);
    expect(h.queued).toEqual([]);
    expect(JSON.stringify(live)).toBe(before);
    if (!manage) expect(h.reads).toEqual([]);
    return JSON.stringify(h.replies[1]);
  }).pipe(Effect.provide(Layer.sync(Harness, () => makeHarness(mode, manage, north))));
it.effect("validates screenshot rectangles independently from hour rows", () =>
  Effect.gen(function* () {
    const shot = { room: "Room A", day: 1, field: "screenshot" };
    expect(yield* preview(shot, "rectangles")).toContain("Focused check passed");
    const proposed = (range: string) =>
      preview({ ...shot, range: "'Day Two'!" + range }, "rectangles");
    expect(yield* proposed("A1:F12")).toContain("Focused check passed");
    const outside = yield* proposed("A1:F32");
    expect(outside).toContain("screenshot is outside");
    expect(outside).toContain("schedules%5B0%5D.screenshotRange&sheetEntry=entry%3Ashape-0");
    expect(yield* preview({ room: "Room A", day: 5 }, "rectangles")).toContain(
      "Focused check passed",
    );
  }),
);
it.effect("rejects empty and inverted stored rectangles and keeps open-ended fill ranges", () =>
  Effect.gen(function* () {
    const check = (day: number) => preview({ room: "Room A", day, field: "fill" }, "rectangles");
    for (const day of [1, 2, 3, 4]) {
      const reply = yield* check(day);
      expect(reply).toContain("fill must be a non-empty rectangle");
      expect(reply).not.toContain("Focused check passed");
      expect(reply).toContain(
        `schedules%5B${day - 1}%5D.fillRange&sheetEntry=entry%3Ashape-${day - 1}`,
      );
    }
    expect(yield* check(5)).toContain("Focused check passed");
  }),
);
it.effect("checks proposed fill against hours privately", () =>
  Effect.gen(function* () {
    const input = { room: "Room A", day: 2, field: "fill" };
    const check = (range: string) =>
      preview({ ...input, range: "'Day Two'!" + range }, "correction");
    expect(yield* check("C1:C23")).toContain("Expected 24 hour rows, got 23 fill rows");
    expect(yield* check("C1:C32")).toContain("outside");
    const passed = yield* check("C1:C24");
    expect(passed).toContain("Focused check passed");
    expect(passed).toContain("Check workspace");
  }),
);
it.effect("privately previews a schedule from South and checks access again on retry", () =>
  Effect.gen(function* () {
    const input = { room: "Room A", day: 2, field: "fill" as const, range: "'Day Two'!D3:F5" };
    const result = yield* preview(input, "correction");
    for (const label of [
      "North",
      "Live: 'Day Two'!B8:B",
      "Pending: 'Day Two'!B9:B",
      "Proposed: 'Day Two'!D3:F5",
    ])
      expect(result).toContain(label);
    expect(yield* preview({ ...input, range: "Wrong!A1:B2" })).toContain("Invalid range");
    expect(yield* preview({ ...input, room: "unknown" })).toContain("No match");
    expect(yield* preview({ cancel: true })).toContain("Cancelled");
    expect(yield* preview({}, "empty")).toContain("setup");
    expect(yield* preview(input, "legacy")).toContain("read-only");
    const denied = yield* preview(input, "pending", false);
    expect(denied).toContain(selectionDenied);
    expect(denied).not.toContain("Day Two");
    const revoked = yield* preview(input, "correction", true, true);
    expect(revoked).toContain(selectionDenied);
    expect(revoked).not.toContain("Room A");
  }),
);

it.effect("guides schedule group selection and shows remaining results on the next page", () =>
  Effect.gen(function* () {
    expect(yield* preview({}, "paged")).toContain("group:Schedules");
    const first = yield* preview({ group: "schedules" }, "paged");
    expect(first).toContain("Page 1 of 2");
    expect(first).toContain("Day 5 · hours 'Day Two'!B8:B");
    expect(first).toContain("resume:true");
    expect(first).not.toContain("Day 6");
    expect(yield* preview({ group: "schedules", page: 2 }, "paged")).toContain("Day 6");
  }),
);

it.effect("distinguishes long room names with identical days, tabs and hours", () =>
  Effect.gen(function* () {
    const choices = yield* preview({ day: 2 }, "long-rooms");
    expect(choices).toContain(" East · Day 2");
    expect(choices).toContain(" West · Day 2");
    const selected = yield* preview({ room: roomPrefix + " East", day: 2 }, "long-rooms");
    expect(selected).toContain("Choose a field");
    expect(selected).not.toContain(" West");
  }),
);

it.effect("shows differences hidden by identical room prefixes and suffixes", () =>
  Effect.gen(function* () {
    const choices = yield* preview({ day: 2 }, "middle-rooms");
    expect(choices).toContain("East");
    expect(choices).toContain("West");
    expect(choices).not.toContain(roomPrefix);
  }),
);

it.effect("keeps room labels unique across groups with identical middle fragments", () =>
  Effect.gen(function* () {
    const choices = yield* preview({ day: 2 }, "collision-groups");
    const rows = choices.split("\\n").filter((line) => line.includes(" · Day 2 · hours"));
    expect(rows).toHaveLength(4);
    expect(new Set(rows).size).toBe(4);
  }),
);

it.effect("narrows ambiguous schedules by tab and hours and opens a single live match", () =>
  Effect.gen(function* () {
    const choices = yield* preview({ room: "Room A", day: 2 }, "multiple");
    expect(choices).toContain("'Day Two'!B8:B");
    expect(choices).toContain("Evening!B8:B");
    expect(choices).not.toContain("Proposed");
    expect(yield* preview({ tab: "Evening", field: "fill" }, "multiple")).toContain(
      "both tab and hours",
    );
    expect(yield* preview({ hours: "Evening!B8:B", field: "fill" }, "multiple")).toContain(
      "both tab and hours",
    );
    const selection = yield* preview({ tab: "Evening", hours: "Evening!B8:B" }, "multiple");
    expect(selection).toContain("Choose a field");
    expect(selection).not.toContain("Day Two");
    const single = yield* preview({ field: "fill" }, "live-only");
    expect(single).toContain("Room A · Day 2");
    expect(single).toContain("Pending: none");
    expect(single).toContain("tab-qualified");
  }),
);

const deniedMetadata = <Reference>(reference: Reference, reason: string) => {
  const error = Schema.decodeUnknownSync(SheetsDescribe.declaredFailure)(
    Match.value(reason).pipe(
      Match.when("missing", () => ({ _tag: "ConfigurationMissing", configuration: "spreadsheet" })),
      Match.when("spreadsheet", () => ({
        _tag: "ExternalOperationRejected",
        operation: "describe",
        code: "AccessDenied",
        message: "private details",
      })),
      Match.orElse(() => ({ _tag: "AuthorizationRevoked", policy: "workspace.manage" })),
    ),
  );
  const now = new Date();
  return Stream.make(
    Option.some({
      reference,
      result: {
        _tag: "Failure" as const,
        failure: { _tag: "Declared" as const, error },
        completedAt: now,
      },
      submittedAt: now,
      updatedAt: now,
    }),
  );
};

const stallPublicationRead = (
  h: ReturnType<typeof makeHarness>,
  operation: "configuration" | "revision",
) => {
  const { simulation } = h;
  if (simulation.readsUntilStall > 0) {
    simulation.readsUntilStall--;
    return simulation.readsUntilStall === 0;
  }
  if (!simulation.saved || !simulation.stallRead) return false;
  if (!h.getRevision() && !h.staging.reads) return false;
  const beforeActivation = h.getRevision() ? "saved" : "staged";
  const phase = simulation.activationAttempts ? "retry" : beforeActivation;
  return simulation.stallRead === phase + " " + operation;
};

const simulatePublicationRead =
  <A, E>(
    h: ReturnType<typeof makeHarness>,
    operation: "configuration" | "revision",
    read: (id: string) => Effect.Effect<A, E>,
  ) =>
  (id: string) => {
    const { simulation } = h;
    if (stallPublicationRead(h, operation)) {
      simulation.stalled = true;
      return Effect.never;
    }
    if (!h.getRevision()) return read(id);
    if (simulation.activationAttempts && operation === "configuration")
      simulation.retryStateReads++;
    const failure = simulation.activationAttempts
      ? simulation.retryReadFailure
      : simulation.savedReadFailure;
    if (failure !== operation) return read(id);
    if (simulation.revokeOnFailedRead) h.revoke();
    return Effect.fail(new ZeroClientExecutorError({ operation, message: "private read error" }));
  };

const CommandTranscript = Context.Service<{
  requests: SheetsDescribeInput[];
  files: File[];
  delivery: { next: Effect.Effect<void, unknown>; attempts: string[]; edits: Map<string, string> };
}>("test/sheetCommandTranscript");
const commandTranscriptLayer = Layer.sync(CommandTranscript, () => ({
  requests: [],
  files: [],
  delivery: { next: Effect.void, attempts: [], edits: new Map() },
}));
const simulatedActivationFailure = (h: ReturnType<typeof makeHarness>) => {
  if (h.simulation.providerCode)
    return Option.some({
      _tag: "Failure" as const,
      failure: {
        _tag: "Declared" as const,
        error: {
          _tag: "ExternalOperationRejected",
          code: h.simulation.providerCode,
          message: "private provider failure",
        },
      },
    });
  if (["failed", "retry-changed", "retry-missing", "external"].includes(h.simulation.activation))
    return Option.some({
      _tag: "Failure" as const,
      failure: {
        _tag: "Declared" as const,
        error: {
          _tag:
            h.simulation.activation === "external"
              ? "ExternalOperationRejected"
              : "BusinessRuleRejected",
        },
      },
    });
  return undefined;
};
const simulatedTab = (h: ReturnType<typeof makeHarness>) => ({
  sheetId: h.tabId,
  title: h.metadata.submissions === h.renameAtSubmission ? "Temporary" : h.tabName,
  hidden: false,
  sheetType: "GRID",
  rowCount: h.metadata.submissions === h.resizeAtSubmission ? h.rowCount + 1 : h.rowCount,
  columnCount: h.columnCount,
});
const simulatedDenial = (h: ReturnType<typeof makeHarness>) =>
  h.metadataDenial && (!h.denyAtSubmission || h.denyAtSubmission === h.metadata.submissions);
const sheetCommandHarness = Effect.fnUntraced(function* (
  subcommand:
    | "history"
    | "connect"
    | "discard"
    | "import"
    | "export"
    | "edit"
    | "check"
    | "save"
    | "status"
    | "review",
  writes: Partial<
    Pick<
      SheetWorkflowHttpClientShape,
      | "sheetsVerifyMetadata"
      | "enqueueSheetConfigurationSaveDraft"
      | "enqueueSheetConfigurationSaveRevision"
      | "enqueueSheetConfigurationActivate"
    >
  > = {},
  upload?: {
    text: string;
    size: number;
    status: number;
    filename?: string;
    onDownload?: () => void;
  },
) {
  const { requests, files, delivery } = yield* Effect.provide(
    CommandTranscript,
    commandTranscriptLayer,
  );
  const h = yield* Harness;
  const historyEvidence = () =>
    requests.at(-1)?.historyRevisionId
      ? { previouslyLiveRevisionId: h.previouslyLiveRevisionId }
      : {};
  const ref = {
    invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174001"),
    contractIdentity: SheetsDescribe.identity,
    wireVersion: SheetsDescribe.wireVersion,
  };
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const command = yield* makeSheetCommand((choice) =>
    Effect.succeed(
      choice === "north-choice" || choice === choiceValue({ id: north, name: h.serverName })
        ? { id: north, name: h.serverName }
        : undefined,
    ),
  ).pipe(
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        !upload
          ? Effect.die("unexpected HTTP")
          : Effect.sync(() => {
              upload.onDownload?.();
              return HttpClientResponse.fromWeb(
                request,
                new Response(upload.text, { status: upload.status }),
              );
            }),
      ),
    ),
    Effect.provide(
      Layer.merge(
        Layer.mock(SheetWorkflowHttpClient, {
          ...h.workflow,
          observeRequest: (reference) =>
            Effect.gen(function* () {
              const success = (value: {
                draftVersion: number;
                revision?: { revisionId: string };
                activeRevisionId?: string;
              }) =>
                Option.some({ _tag: "Success" as const, value: { workspaceId: north, ...value } });
              if (reference.contractIdentity === "sheetConfiguration.saveDraft") {
                h.simulation.saved = true;
                h.advanceDraft();
                return success({ draftVersion: h.simulation.version });
              }
              const revisionId = h.getRevision()!;
              if (reference.contractIdentity === "sheetConfiguration.saveRevision") {
                if (h.simulation.activation === "missing-tab") h.tabId = 1;
                if (h.simulation.activation === "access-lost") h.revoke();
                return success({ draftVersion: h.simulation.version, revision: { revisionId } });
              }
              expect(reference.contractIdentity).toBe("sheetConfiguration.activate");
              yield* h.simulation.beforeActivationResult;
              if (h.simulation.activation === "revoked") h.revoke();
              const rejected = simulatedActivationFailure(h);
              if (rejected) return rejected;
              if (h.simulation.activation === "unknown")
                return Option.some({
                  _tag: "Failure" as const,
                  failure: { _tag: "System" as const },
                });
              return success({ draftVersion: 6, activeRevisionId: revisionId });
            }),
          enqueueSheetConfigurationRollback: (input, options) => {
            h.queued.push(input);
            return Effect.succeed({
              ...ref,
              invocationId: options?.invocationId ?? ref.invocationId,
              contractIdentity: "sheetConfiguration.rollback" as const,
            });
          },
          enqueueSheetConfigurationDiscardDraft: (input) => {
            h.queued.push(input);
            return Effect.succeed({
              ...ref,
              contractIdentity: "sheetConfiguration.discardDraft" as const,
            });
          },
          enqueueSheetConfigurationSaveRevision: (input, options) => {
            if (h.simulation.rejectRevision)
              return Effect.fail(new WorkflowInputRejected({ message: "private details" }));
            h.revisionSaved(input.revisionId);
            h.queued.push(input);
            return Effect.succeed({
              ...ref,
              invocationId: options?.invocationId ?? ref.invocationId,
              contractIdentity: "sheetConfiguration.saveRevision" as const,
            });
          },
          sheetsVerifyMetadata: {
            enqueue: () => Effect.die("unexpected consent"),
            get: () => Stream.never,
            list: () => Stream.never,
          },
          ...writes,
          checkinMessagesLoad: {
            enqueue: () => Effect.die("unexpected"),
            get: () => Stream.never,
            list: () => Stream.never,
          },
          checkinMessagesSave: {
            enqueue: () => Effect.die("unexpected"),
            get: () => Stream.never,
            list: () => Stream.never,
          },
          enqueueSheetsDescribe: (input) => {
            requests.push(input);
            h.metadata.submissions++;
            if (h.simulation.activationAttempts) h.simulation.retryMetadataReads++;
            expect(input.workspaceId).toBe(north);
            const submission =
              h.metadataFailure || h.metadata.submissions === h.failAtSubmission
                ? Effect.fail(
                    new WorkflowTransportUnavailable({
                      operation: "Enqueue",
                      message: "private provider failure",
                      retryable: false,
                    }),
                  )
                : Effect.succeed(ref);
            if (h.blockNextSubmission || h.metadata.submissions === h.blockAtSubmission) {
              h.blockNextSubmission = false;
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.andThen(submission),
              );
            }
            return submission;
          },
          observeSheetsDescribe: (reference) => {
            expect(reference).toEqual(ref);
            h.metadata.observations++;
            if (simulatedDenial(h)) return deniedMetadata(reference, h.metadataDenial);
            if (subcommand === "edit" && h.metadata.observations === 1)
              return Stream.make(
                Option.some({
                  reference,
                  result: { _tag: "Pending" as const, phase: "Queued" as const },
                  submittedAt: new Date(),
                  updatedAt: new Date(),
                }),
              );
            return Stream.make(
              Option.some({
                reference: ref,
                result: {
                  _tag: "Success" as const,
                  value: Schema.decodeUnknownSync(SheetsDescribe.success)({
                    workspaceId: north,
                    spreadsheetId:
                      subcommand === "edit" || h.unverified
                        ? "live-sheet"
                        : requests.at(-1)?.spreadsheetId,
                    ...historyEvidence(),
                    metadataFetchedAtEpochMs: h.metadataFetchedAtEpochMs,
                    tabs: [
                      simulatedTab(h),
                      ...(h.includeEveningTab
                        ? [
                            {
                              sheetId: 1,
                              title: "Evening",
                              hidden: false,
                              sheetType: "GRID",
                              rowCount: 100,
                              columnCount: 20,
                            },
                          ]
                        : []),
                      ...h.additionalTabs,
                    ],
                  }),
                  completedAt: new Date(),
                },
                submittedAt: new Date(),
                updatedAt: new Date(),
              }),
            );
          },
        }),
        Layer.mock(SheetZeroClient, {
          ...h.client,
          getSheetConfiguration: simulatePublicationRead(
            h,
            "configuration",
            h.client.getSheetConfiguration,
          ),
          getSheetConfigurationRevisions: simulatePublicationRead(
            h,
            "revision",
            h.client.getSheetConfigurationRevisions,
          ),
        }),
      ),
    ),
  );
  const start = [
    { type: Kind.String as const, name: "server", value: "north-choice" },
    { type: Kind.String as const, name: "group", value: "schedules" },
  ];
  const resume = { type: Kind.Boolean as const, name: "resume", value: true };
  const commandName = (options: ReadonlyArray<{ name: string }>, approvalCommand: string) => {
    if (subcommand === "import" || subcommand === "history" || subcommand === "connect")
      return subcommand;
    if (options.some((o) => o.name === "approval"))
      return options.some((o) => o.name === "revision_id") ? "activate" : approvalCommand;
    return approvalCommand === "review" ? "review" : subcommand;
  };
  const uploadFilename = () => upload?.filename ?? "proposal.json";
  const invoke = (
    id: string,
    options: Array<
      | { type: Kind.String | Kind.Attachment; name: string; value: string }
      | { type: Kind.Boolean; name: string; value: boolean }
      | { type: Kind.Integer; name: string; value: number }
    >,
    scope: "caller" | "channel" | "original" = "original",
    approvalCommand: "apply_now" | "apply_all" | "review" = "apply_all",
  ) =>
    Effect.gen(function* () {
      const requested = commandName(options, approvalCommand);
      const isAction = ["save", "activate", "apply_now", "apply_all", "discard"].includes(
        requested,
      );
      const interaction = {
        ...h.interaction,
        ...(scope === "caller" && h.interaction.user
          ? { user: { ...h.interaction.user, id: "123456789012345671" } }
          : {}),
        ...(scope === "channel" ? { channel_id: "123456789012345672" } : {}),
        id,
        data: {
          ...h.interaction.data,
          resolved: {
            attachments: {
              "1": {
                id: "1",
                filename: uploadFilename(),
                size: upload?.size ?? 0,
                url: "https://cdn.discordapp.com/attachments/1/proposal.json",
                proxy_url: "",
              },
            },
          },
          options: [
            {
              type: Kind.Subcommand as const,
              name: isAction ? "review" : requested,
              options: isAction
                ? [{ type: Kind.String as const, name: "action", value: requested }, ...options]
                : options,
            },
          ],
        },
      };
      const destination = yield* Harness;
      const deliver = (
        reply: Parameters<CommandInteractionResponseContext["editReply"]>[0],
        sent: ReadonlyArray<File> = [],
      ) => {
        const next = delivery.next;
        delivery.next = Effect.void;
        delivery.attempts.push(sent[0]?.name ?? "inline");
        return next.pipe(
          Effect.andThen(() => {
            files.push(...sent);
            delivery.edits.set(id, JSON.stringify(reply.payload));
            return destination.response.editReply(reply);
          }),
        );
      };
      yield* command.handler(new CommandHelper(interaction)).pipe(
        Effect.provideService(Ix.Interaction, interaction),
        Effect.provideService(InteractionResponse, {
          ...destination.response,
          editReply: deliver,
          editReplyWithFiles: (sent, reply) => deliver(reply, sent),
        }),
      );
      yield* destination.response.awaitInitialResponse;
      // Let the forked command finish publishing its delivered review.
      yield* Effect.yieldNow;
      expect(destination.replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
      return JSON.stringify(destination.replies.at(-1));
    }).pipe(Effect.provide(Layer.sync(Harness, () => makeHarness("correction", true, north))));
  return {
    delivery,
    files,
    invoke,
    resume,
    start,
    h,
    started,
    release,
    requests,
    data: command.data,
  };
});

const editCommandHarness = Effect.gen(function* () {
  const { invoke, resume, start, h, started, release } = yield* sheetCommandHarness("edit");
  const opening = yield* invoke("123456789012345690", start).pipe(Effect.forkChild);
  yield* TestClock.adjust("1 second");
  const prompt = yield* Fiber.join(opening);
  return { prompt, invoke, resume, start, h, started, release };
});

it.effect("selects case variants and abbreviated names with identical day, tab and hours", () =>
  Effect.gen(function* () {
    const { prompt, invoke, resume, start, h } = yield* editCommandHarness;
    for (const [index, name] of ["Room A", "room a", "East", "West", literalRoom].entries()) {
      const listing = index === 0 ? prompt : yield* invoke(String(1000 + index), start);
      expect(listing).toContain("choice:" + (index + 1));
      const result = yield* invoke(String(2000 + index), [
        resume,
        { type: Kind.Integer, name: "choice", value: index + 1 },
        { type: Kind.String, name: "field", value: "fill" },
      ]);
      expect(result).toContain(name);
      expect(result).toContain("Pending: 'Day Two'!B" + (9 + index) + ":B");
      expect(result).not.toContain("private-");
    }
    for (const [index, room] of selectableRooms.entries()) {
      const result = yield* invoke(String(3000 + index), [
        ...start,
        { type: Kind.String, name: "room", value: room },
        { type: Kind.String, name: "field", value: "fill" },
      ]);
      expect(result).toContain("Pending: 'Day Two'!B" + (9 + index) + ":B");
    }
    const ambiguous = yield* invoke("4000", [
      ...start,
      { type: Kind.String, name: "room", value: "ROOM A" },
    ]);
    expect(ambiguous).toContain("choice:1");
    expect(ambiguous).not.toContain("Pending:");
    expect(
      yield* invoke("4001", [resume, { type: Kind.Integer, name: "choice", value: 99 }]),
    ).toContain("unavailable");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("selectable", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

const fillOption = { type: Kind.String as const, name: "field", value: "fill" };
const proposal = { type: Kind.String as const, name: "range", value: "'Day Two'!D3:F5" };
const roomOption = (value: string) => ({ type: Kind.String as const, name: "room", value });
const selectableLayer = Layer.sync(Harness, () => makeHarness("selectable", true, north));

const dayOption = (value: number) => ({ type: Kind.Integer as const, name: "day", value });
const firstChoice = { type: Kind.Integer as const, name: "choice", value: 1 };

const secondChoice = { ...firstChoice, value: 2 };

it.effect("validates explicit choice filters against the displayed entry", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const room = roomOption("Room A");
    const day = dayOption(2);
    const tab = { type: Kind.String as const, name: "tab", value: "Day Two" };
    const hours = { type: Kind.String as const, name: "hours", value: "'Day Two'!B8:B" };
    for (const [index, filters] of [[room], [day], [room, day, tab, hours]].entries()) {
      const selected = yield* invoke("910" + index, [resume, firstChoice, fillOption, ...filters]);
      expect(selected).toContain("Pending: 'Day Two'!B9:B");
    }
    for (const [index, filter] of [
      roomOption("room a"),
      dayOption(3),
      { ...tab, value: "Other" },
      { ...hours, value: "'Day Two'!C1:C" },
      { type: Kind.Integer as const, name: "page", value: 2 },
    ].entries()) {
      const rejected = yield* invoke("911" + index, [resume, firstChoice, filter, proposal]);
      expect(rejected).toContain("unavailable");
      expect(rejected).not.toContain("Pending:");
    }
    const other = yield* invoke("9120", [resume, secondChoice, fillOption]);
    expect(other).toContain("Pending: 'Day Two'!B10:B");
    expect(other).not.toContain("Proposed:");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("allows a different displayed choice after the selected entry disappears", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    expect(yield* invoke("9200", [resume, firstChoice, fillOption, proposal])).toContain(
      "Proposed:",
    );
    h.removed.add("Room A");
    expect(yield* invoke("9201", [resume])).toContain("unavailable");
    expect(yield* invoke("9202", [resume, firstChoice])).toContain("unavailable");
    const selected = yield* invoke("9203", [resume, secondChoice]);
    expect(selected).toContain("Pending: 'Day Two'!B10:B");
    expect(selected).not.toContain("Proposed:");
    expect(yield* invoke("9204", [resume, firstChoice])).toContain("unavailable");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("links private repairs to the selected schedule and ignores absent optional ranges", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const a = yield* invoke("7210", [resume, firstChoice]);
    expect(a).toContain("Room A · Day 2");
    expect(a).toContain("Focused check passed");
    expect(a).toContain("Check workspace");
    expect(a).not.toContain("sheetField");
    const valid = yield* invoke("7214", [resume, fillOption]);
    expect(valid).toContain("Focused check passed");
    expect(valid).not.toContain("fill is required");
    expect(valid).toContain("Enter a tab-qualified range");
    const blank = yield* invoke("7215", [resume, { ...proposal, value: "   " }]);
    expect(blank).toContain("fill is required");
    expect(blank).toContain("Room A · Day 2");
    expect(blank).not.toContain("Focused check passed");
    expect(blank).not.toContain("save_to_draft");
    const b = yield* invoke("7211", [resume, roomOption("Room B"), fillOption]);
    expect(b).toContain("Room B · Day 2");
    expect(b).not.toContain("fill is required");
    expect(b).toContain("Expected 93 hour rows, got 92 fill rows");
    const base = `https://example.org/dashboard/guilds/${north}/settings/sheet?sheetSection=schedules&sheetField=schedules%5B2%5D.`;
    expect(b).toContain(base + "fillRange&sheetEntry=entry%3Agrid-2");
    const visible = (value: string) => [
      resume,
      { ...fillOption, value: "visible" },
      { ...proposal, value: "'Day Two'!" + value },
    ];
    const open = yield* invoke("7212", visible("A100:A"));
    expect(open).toContain("explicit");
    expect(open).not.toContain("Focused check passed");
    expect(open).toContain(base + "visibleCell&sheetEntry=entry%3Agrid-2");
    const fixed = yield* invoke("7213", visible("A100:A100"));
    expect(fixed).toContain("Room B · Day 2");
    expect(fixed).toContain("Focused check passed");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("grid-rooms", true, north))),
    Effect.provide(Unstorage.memoryLayer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
      ),
    ),
  ),
);

it.effect("keeps the other resolved dimension when correcting a numbered selection", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    const cases = [
      [dayOption(3), "Room A · Day 3"],
      [roomOption("Room B"), "Room B · Day 2"],
      [dayOption(4), "No match"],
      [roomOption("Room C"), "No match"],
    ] as const;
    for (const [index, [change, expected]] of cases.entries()) {
      const id = String(8000 + index);
      yield* invoke(id + "0", start);
      const original = yield* invoke(id + "1", [resume, firstChoice, fillOption, proposal]);
      expect(original).toContain("Room A · Day 2");
      expect(original).toContain("Proposed:");
      const changed = yield* invoke(id + "2", [resume, change]);
      expect(changed).toContain(expected);
      expect(changed).not.toContain("choice:");
      expect(changed).not.toContain("Proposed:");
    }
    yield* invoke("8100", start);
    yield* invoke("8101", [resume, firstChoice, fillOption, proposal]);
    const override = yield* invoke("8102", [
      resume,
      dayOption(4),
      roomOption("Room C"),
      { ...proposal, value: "'Day Two'!G3:H5" },
    ]);
    expect(override).toContain("Room C · Day 4");
    expect(override).toContain("Proposed: 'Day Two'!G3:H5");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("grid-rooms", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("does not substitute a case variant on a day-only correction", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    yield* invoke("8200", [resume, firstChoice, fillOption, proposal]);
    h.removed.add("Room A");
    expect(yield* invoke("8201", [resume, dayOption(3)])).toContain("No match");
    expect(yield* invoke("8202", [resume, dayOption(2)])).toContain("No match");
    yield* invoke("8203", [resume, dayOption(3)]);
    expect(yield* invoke("8204", [resume, dayOption(2), roomOption("Room A")])).toContain(
      "No match",
    );
    expect(yield* invoke("8205", [resume, roomOption("room a")])).toContain("room a · Day 2");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("never falls back to another case variant after the selected schedule disappears", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    expect(yield* invoke("6001", [...start, roomOption("Room A"), fillOption, proposal])).toContain(
      "Proposed:",
    );
    h.removed.add("Room A");
    for (const id of ["6002", "6003"]) {
      const stale = yield* invoke(id, [resume]);
      expect(stale).toContain("unavailable");
      expect(stale).not.toMatch(/Pending:|Proposed:|room a · Day/);
    }
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("keeps proposals only for the same resolved schedule or an explicit new range", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    const pick = (value: number) => ({ type: Kind.Integer as const, name: "choice", value });
    for (const [index, [first, second]] of (
      [
        [roomOption("Room A"), roomOption("room a")],
        [pick(1), pick(2)],
      ] as const
    ).entries()) {
      const id = String(7000 + index);
      yield* invoke(id + "0", start);
      expect(yield* invoke(id + "1", [resume, first, fillOption, proposal])).toContain("Proposed:");
      expect(yield* invoke(id + "2", [resume, first])).toContain("Proposed:");
      const changed = yield* invoke(id + "3", [resume, second]);
      expect(changed).toContain("Pending: 'Day Two'!B10:B");
      expect(changed).not.toContain("Proposed:");
      expect(yield* invoke(id + "4", [resume])).not.toContain("Proposed:");
      expect(
        yield* invoke(id + "5", [resume, first, { ...proposal, value: "'Day Two'!G3:H5" }]),
      ).toContain("Proposed: 'Day Two'!G3:H5");
    }
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const mode of ["implicit", "numbered"] as const) {
  it.effect(`isolates proposals by field on ${mode} resumes`, () =>
    Effect.gen(function* () {
      const { invoke, start, resume, h } = yield* editCommandHarness;
      const target = mode === "implicit" ? roomOption("Room A") : firstChoice;
      const follow = mode === "implicit" ? [resume] : [resume, firstChoice];
      const hours = { ...fillOption, value: "hours" };
      const replacement = { ...proposal, value: "'Day Two'!G3:H5" };
      const initial = yield* invoke("9300", [resume, target, fillOption, proposal]);
      expect(initial).toContain("Proposed: 'Day Two'!D3:F5");
      expect(yield* invoke("9301", follow)).toContain("Proposed: 'Day Two'!D3:F5");
      expect(yield* invoke("9302", [...follow, fillOption])).toContain("Proposed: 'Day Two'!D3:F5");
      const changed = yield* invoke("9303", [...follow, hours]);
      expect(changed).toContain(" · hours\\nLive:");
      expect(changed).toContain("Enter a tab-qualified range");
      expect(changed).not.toContain("Proposed:");
      expect(yield* invoke("9304", follow)).not.toContain("Proposed:");
      expect(yield* invoke("9305", [...follow, proposal])).toContain("Proposed: 'Day Two'!D3:F5");
      expect(yield* invoke("9306", [...follow, fillOption, replacement])).toContain(
        "Proposed: 'Day Two'!G3:H5",
      );
      yield* invoke("9307", start);
      expect(yield* invoke("9308", [resume, target, proposal])).toContain("Choose a field");
      expect(yield* invoke("9309", [...follow, hours])).not.toContain("Proposed:");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("does not inherit a range from an unresolved schedule list", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    expect(yield* invoke("9400", [...start, fillOption, proposal])).toContain("choice:1");
    expect(yield* invoke("9401", [resume, firstChoice])).not.toContain("Proposed:");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(selectableLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("reserves the private repair URL and all actions for long renamed previews", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const hours = { ...fillOption, value: "hours" };
    for (const save of [false, true]) {
      const id = save ? "123456789012345791" : "123456789012345790";
      h.tabName = (save ? "🕑" : "🕐") + "'".repeat(96) + "X";
      const value = "'" + h.tabName.replaceAll("'", "''") + "'!A1:B100";
      const reply = yield* invoke(id, [resume, hours, ...(save ? [{ ...proposal, value }] : [])]);
      const { content } = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ content: Schema.String })),
      )(reply);
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content).toContain("North · Shared draft · Preview only. Nothing was saved.");
      expect(content).toContain("Tab renamed");
      expect(content).toContain("Room A · Day 2");
      expect(content).toContain(save ? "Expected 1 hours column" : "hours is outside");
      expect(content).toContain("note is outside");
      expect(content).toContain(
        `[Select cells in SheetWeb](https://example.org/dashboard/guilds/${north}/settings/sheet?sheetSection=schedules&sheetField=schedules%5B0%5D.fillRange&sheetEntry=entry%3A${encodeURIComponent(longEntry)})`,
      );
      if (save) {
        expect(content).toContain("Proposed: " + value);
        expect(content).toContain("Save to draft with /sheet edit save_to_draft:" + id + ".");
      } else expect(content).not.toContain("save_to_draft");
      expect(content).toContain(
        "Use /sheet edit resume:true within five minutes here to continue your latest preview, or cancel:true to clear it.",
      );
    }
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("long-preview", true, north))),
    Effect.provide(Unstorage.memoryLayer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
      ),
    ),
  ),
);

for (const size of [140, 256]) {
  const entry = "界".repeat(size);
  it.effect(
    `retains the primary diagnosis and safe actions for a ${size}-character repair ID`,
    () =>
      Effect.gen(function* () {
        const { invoke, resume, h } = yield* editCommandHarness;
        const options = [
          resume,
          { ...fillOption, value: "hours" },
          { ...proposal, value: "'Day Two'!A1:B100" },
        ];
        const reply = yield* invoke("8131", options);
        const { content } = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ content: Schema.String })),
        )(reply);
        expect(content.length).toBeLessThanOrEqual(2000);
        expect(content).toContain("Room A · Day 2 · hours");
        expect(content).toContain("Proposed: 'Day Two'!A1:B100");
        expect(content).toContain("fill is outside the 100 × 20 grid");
        expect(content).toContain("/sheet edit save_to_draft:8131.");
        expect(content).toContain("/sheet edit resume:true");
        expect(content).toContain("cancel:true to clear it.");
        if (size === 140) {
          expect(content).toContain(
            `[Select cells in SheetWeb](https://example.org/dashboard/guilds/${north}/settings/sheet?sheetSection=schedules&sheetField=schedules%5B0%5D.fillRange&sheetEntry=entry%3A${encodeURIComponent(entry)})`,
          );
        } else {
          expect(content).not.toContain("[Select cells");
          expect(content).not.toContain("https://");
        }
        // Simulate an oversized heading so even a minimal proposal cannot be displayed.
        h.serverName = "🕐".repeat(1001);
        const fallback = yield* invoke("8132", options);
        expect(fallback).toContain("Preview too long");
        expect(fallback).toContain("Review all changes in SheetWeb");
        expect(fallback).not.toContain("save_to_draft");
        for (const value of ["8132", "8131"])
          expect(yield* invoke("8133", [{ ...savePreview, value }])).toContain("start a new");
        expect(h.queued).toEqual([]);
      }).pipe(
        Effect.provide(
          Layer.sync(Harness, () => makeHarness("long-preview", true, north, undefined, entry)),
        ),
        Effect.provide(Unstorage.memoryLayer),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
          ),
        ),
      ),
  );
}

it.effect("only resumes displayed choices and follows stable tab IDs", () =>
  Effect.gen(function* () {
    const { prompt, invoke, resume, h } = yield* editCommandHarness;
    expect(prompt).toContain("choice:5");
    const page = yield* invoke("5001", [resume, { type: Kind.Integer, name: "page", value: 2 }]);
    expect(page).toContain("choice:6");
    expect(page).not.toContain("choice:1");
    const pick = (value: number) => [
      resume,
      { type: Kind.Integer as const, name: "choice", value },
    ];
    expect(yield* invoke("5002", pick(1))).toContain("unavailable");
    expect(yield* invoke("5003", pick(6))).toContain("Day 6");
    h.tabName = "Renamed";
    const renamed = yield* invoke("5004", [
      resume,
      { type: Kind.String, name: "field", value: "fill" },
    ]);
    expect(renamed).toContain("renamed");
    expect(renamed).toContain("Renamed");
    const repair = (id: string, value: string) =>
      invoke(id, [resume, { type: Kind.String, name: "range", value }]);
    expect(yield* repair("5005", "Renamed!D1:D92")).toContain(
      "Expected 93 hour rows, got 92 fill rows",
    );
    const fixed = yield* repair("5006", "Renamed!D1:D93");
    expect(fixed).toContain("Day 6");
    expect(fixed).toContain("Focused check passed");
    h.tabName = "New";
    const carried = yield* invoke("5008", [resume]);
    expect(carried).toContain("Proposed: New!D1:D93");
    h.tabId = 42;
    const replaced = yield* invoke("5007", [resume]);
    expect(replaced).toContain("Replace the missing tab");
    expect(replaced).toContain(
      `[Open schedule settings in SheetWeb](https://example.org/dashboard/guilds/${north}/settings/sheet?sheetSection=schedules)`,
    );
    expect(replaced).toContain("Day 6");
    expect(replaced).not.toContain("sheetEntry");
    expect(replaced).not.toContain("sheetField");
    expect(replaced).not.toContain("save_to_draft");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("paged", true, north))),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
      ),
    ),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("polls pending North tabs once more and stops /sheet edit on revoked access", () =>
  Effect.gen(function* () {
    const { prompt, invoke, resume, start, h, started, release } = yield* editCommandHarness;
    expect(prompt).toContain("Room A · Day 2");
    expect(prompt).toContain("resume:true");
    expect(h.metadata).toEqual({ submissions: 1, observations: 2 });
    for (const scope of ["caller", "channel"] as const) {
      const unavailable = yield* invoke("123456789012345701", [resume], scope);
      expect(unavailable).toContain("start a new");
      expect(unavailable).not.toContain("North");
      expect(
        yield* invoke(
          "123456789012345702",
          [{ type: Kind.Boolean, name: "cancel", value: true }],
          scope,
        ),
      ).toContain("Cancelled");
    }
    // Abandoning the prompt has no persistence effect.
    expect(h.queued).toEqual([]);
    const selected = yield* invoke("123456789012345691", [
      resume,
      { type: Kind.String, name: "room", value: "Room A" },
      { type: Kind.Integer, name: "day", value: 2 },
      { type: Kind.String, name: "field", value: "fill" },
    ]);
    expect(selected).toContain("Pending: 'Day Two'!B9:B");
    const proposed = yield* invoke("123456789012345692", [
      resume,
      { type: Kind.String, name: "range", value: "'Day Two'!D3:F5" },
    ]);
    expect(proposed).toContain("Proposed: 'Day Two'!D3:F5");
    const same = yield* invoke("123456789012345704", [
      resume,
      { type: Kind.String, name: "room", value: "  room a  " },
    ]);
    expect(same).toContain("Proposed: 'Day Two'!D3:F5");
    expect(
      yield* invoke("123456789012345693", [
        resume,
        { type: Kind.String, name: "range", value: "Wrong!A1" },
      ]),
    ).toContain("Invalid range");
    expect(
      yield* invoke("123456789012345694", [
        resume,
        { type: Kind.String, name: "room", value: "unknown" },
        { type: Kind.String, name: "tab", value: "Old" },
        { type: Kind.String, name: "hours", value: "Old!C1:C" },
      ]),
    ).toContain("No match");
    const corrected = yield* invoke("123456789012345703", [
      resume,
      { type: Kind.String, name: "room", value: "Room A" },
    ]);
    expect(corrected).toContain("Pending: 'Day Two'!B9:B");
    expect(corrected).not.toContain("Invalid range");
    h.blockNextSubmission = true;
    const pending = yield* invoke("123456789012345699", [resume]).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    expect(
      yield* invoke("123456789012345695", [{ type: Kind.Boolean, name: "cancel", value: true }]),
    ).toContain("Cancelled");
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(pending)).toContain("cancelled, replaced or expired");
    expect(yield* invoke("123456789012345696", [resume])).toContain("start a new");
    yield* invoke("123456789012345697", start);
    yield* TestClock.adjust("4 minutes");
    h.revoke();
    const denied = yield* invoke("123456789012345698", [resume]);
    expect(denied).toContain(selectionDenied);
    expect(denied).not.toContain("North");
    yield* TestClock.adjust("1 minute");
    expect(yield* invoke("123456789012345700", [resume])).toContain("start a new");
    expect(h.metadata).toEqual({ submissions: 9, observations: 10 });
    expect(h.reads).toEqual(Array.from({ length: 18 }, () => north));
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("correction", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

const checkSheet = (mode: Mode, provider = "ok", liveOnly = false) =>
  Effect.gen(function* () {
    const h = makeHarness(mode, provider !== "forbidden", north);
    const requests: unknown[] = [];
    const reference = {
      invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174001"),
      contractIdentity: SheetsDescribe.identity,
      wireVersion: SheetsDescribe.wireVersion,
    } as const;
    let file = "";
    let changed = false;
    const updated = makeHarness("active", true, north);
    yield* runSheetCheck(
      Option.some(north),
      liveOnly,
      {
        ...h.client,
        getSheetConfiguration: (id) => (changed ? updated : h).client.getSheetConfiguration(id),
        observeAuthorizationLoadWorkspaceCapabilities: (...args) =>
          Stream.suspend(() => {
            if (requests.length > 0) {
              if (provider === "edit-during-auth") changed = true;
              if (provider === "activate-during-auth") h.activate();
              if (provider === "revoke-during-auth") h.revoke();
            }
            return h.client.observeAuthorizationLoadWorkspaceCapabilities(...args);
          }),
      },
      {
        ...h.workflow,
        enqueueSheetsDescribe: (input) => {
          requests.push(input);
          file = input.spreadsheetId ?? "";
          return Effect.succeed(reference);
        },
        observeSheetsDescribe: () => {
          if (provider === "revoked") h.revoke();
          changed = provider === "changed";
          if (provider === "denied" || provider === "access-lost")
            return deniedMetadata(reference, provider === "denied" ? "spreadsheet" : "workspace");
          if (provider === "outage")
            return Stream.fail(
              new WorkflowTransportUnavailable({
                operation: "Observe",
                message: "private details",
                retryable: true,
              }),
            );
          const now = new Date();
          const value = Schema.decodeUnknownSync(SheetsDescribe.success)({
            workspaceId: north,
            spreadsheetId: file,
            metadataFetchedAtEpochMs: now.getTime(),
            tabs: [
              {
                sheetId: provider === "recreated" ? 1 : 0,
                title: "private details",
                hidden: false,
                sheetType: "GRID",
                rowCount: provider === "small" ? 7 : 100,
                columnCount: 20,
              },
            ],
          });
          return Stream.make(
            Option.some({
              reference,
              result: { _tag: "Success" as const, value, completedAt: now },
              submittedAt: now,
              updatedAt: now,
            }),
          );
        },
      },
    ).pipe(
      Effect.provideService(Ix.Interaction, h.interaction),
      Effect.provideService(InteractionResponse, h.response),
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
    );
    expect(h.replies[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(h.replies).toHaveLength(2);
    expect(h.queued).toEqual([]);
    const reply = JSON.stringify(h.replies[1]);
    expect(reply).not.toContain("private details");
    return { reply, requests, reads: h.reads };
  });

it.effect("dispatches /sheet check privately for the shared draft and explicit live action", () =>
  Effect.gen(function* () {
    const { invoke, requests, h } = yield* sheetCommandHarness("check");
    const server = { type: Kind.String as const, name: "server", value: north };
    const draft = yield* invoke("9500", [server]);
    expect(draft).toContain("File next-sheet · Draft v4");
    expect(draft).toContain("Readiness: ready");
    const active = yield* invoke("9501", [
      server,
      { type: Kind.String, name: "action", value: "live" },
    ]);
    expect(active).toContain("File live-sheet · Live revision r1");
    expect(active).toContain("Readiness: ready");
    expect(requests).toEqual([
      { workspaceId: north, spreadsheetId: "next-sheet", readPolicy: "fresh" },
      { workspaceId: north, spreadsheetId: "live-sheet", readPolicy: "fresh" },
    ]);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

const visibilityWarning = {
  severity: "warning",
  code: "InvalidRange",
  path: "schedules[0].visibleCell",
  message: "Legacy schedule visibility uses only the first cell of this range.",
};
const recoveredProvider = draftDiagnostics("unverified", false);
const storedBindingError = (code: string) => ({
  severity: "error",
  code,
  path: "users.userIds",
  message: "private details",
});
for (const [scenario, diagnostics, ready] of [
  ["expanded grid", [storedBindingError("SheetOutOfBounds")], false],
  ["restored tab", [storedBindingError("SheetMissing")], false],
  ["mixed errors", draftDiagnostics("mixed-errors", false), false],
  [
    "dropped row",
    [visibilityWarning, { ...visibilityWarning, code: "DuplicateScheduleIdentity" }],
    false,
  ],
  ["unexpected property", [{ ...visibilityWarning, extra: "private details" }], false],
  ["malformed diagnostic", [{ code: "InvalidRange" }], false],
  ["provider recovery", recoveredProvider, true],
  ["compatibility warning", [visibilityWarning], true],
  ["both exceptions", [...recoveredProvider, visibilityWarning], true],
] as const) {
  it.effect("checks stored draft diagnostics independently of live after " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, requests, h } = yield* sheetCommandHarness("check");
      const server = { type: Kind.String as const, name: "server", value: north };
      const draft = yield* invoke("9600", [server]);
      expect(draft).toContain("Draft v4");
      expect(draft).toContain("Provider: verified fresh read access");
      expect(draft).toContain("tab IDs and grid bounds passed");
      expect(draft).toContain(ready ? "Readiness: ready" : "Readiness: blocked");
      expect(draft.includes("Re-save the draft")).toBe(!ready);
      expect(draft.includes("Retry verification")).toBe(
        scenario === "expanded grid" || scenario === "restored tab",
      );
      expect(draft).not.toContain("private details");
      const active = yield* invoke("9601", [
        server,
        { type: Kind.String, name: "action", value: "live" },
      ]);
      expect(active).toContain("Live revision r1");
      expect(active).toContain("Readiness: ready");
      expect(active).not.toContain("Re-save");
      expect(requests.map(({ spreadsheetId }) => spreadsheetId)).toEqual([
        "next-sheet",
        "live-sheet",
      ]);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north, diagnostics))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("checks the shared draft privately, with explicit live and no-draft fallback", () =>
  Effect.gen(function* () {
    for (const [mode, liveOnly, file, label] of [
      ["pending", false, "next-sheet", "Draft v4"],
      ["pending", true, "live-sheet", "Live revision r1"],
      ["live-only", false, "live-sheet", "Live revision r1"],
    ] as const) {
      const { reply, requests } = yield* checkSheet(mode, "ok", liveOnly);
      expect(requests).toEqual([{ workspaceId: north, spreadsheetId: file, readPolicy: "fresh" }]);
      for (const part of [
        north,
        file,
        label,
        "Configuration: passed",
        "Provider: verified",
        "Readiness: ready",
        "UTC",
        "write access",
      ])
        expect(reply).toContain(part);
    }
  }),
);
it.effect("keeps local findings on outage and blocks stale or invalid bindings", () =>
  Effect.gen(function* () {
    const denied = yield* checkSheet("invalid", "denied");
    expect(denied.reply).toContain("users.userIds");
    expect(denied.reply).toContain("sharing");
    expect(denied.reply).not.toMatch(/private details|temporarily unavailable/);
    const { reply } = yield* checkSheet("invalid", "outage");
    expect(reply).not.toMatch(/private details|sharing/);
    for (const part of [
      "users.userIds",
      "unverified",
      "retry",
      "temporarily unavailable",
      "blocked",
    ])
      expect(reply).toContain(part);
    for (const [provider, finding] of [
      ["small", "SheetOutOfBounds"],
      ["recreated", "SheetMissing"],
      ["changed", "stale"],
    ] as const) {
      const result = yield* checkSheet("pending", provider);
      expect(result.reply).toContain(finding);
      expect(result.reply).toContain("blocked");
    }
  }),
);
for (const [change, liveOnly] of [
  ["edit-during-auth", false],
  ["activate-during-auth", true],
] as const) {
  it.effect("marks results stale on " + change, () =>
    Effect.gen(function* () {
      const { reply, requests } = yield* checkSheet("pending", change, liveOnly);
      expect(requests).toHaveLength(1);
      expect(reply).toContain("Provider: verified");
      expect(reply).toContain("Results are stale");
      expect(reply).toContain("Readiness: blocked");
      expect(reply).not.toContain("Readiness: ready");
    }),
  );
}

it.effect("stops checks for legacy sources and lost management access", () =>
  Effect.gen(function* () {
    for (const provider of ["forbidden", "revoked", "revoke-during-auth", "access-lost"]) {
      const result = yield* checkSheet("pending", provider);
      expect(result.reply).toContain(selectionDenied);
      expect(result.reply).not.toContain("next-sheet");
      expect(result.reply).not.toContain(north);
      expect(result.reply).not.toContain("Readiness:");
      expect(result.reads).toEqual(provider === "forbidden" ? [] : [north]);
      expect(result.requests).toHaveLength(provider === "forbidden" ? 0 : 1);
    }
    const legacy = yield* checkSheet("legacy");
    expect(legacy.requests).toEqual([]);
    expect(legacy.reply).toContain("Legacy settings");
  }),
);

it.effect("blocks in-bounds visibility ranges spanning multiple rows or columns", () =>
  Effect.gen(function* () {
    for (const mode of ["wide-visibility", "tall-visibility"] as const) {
      const { reply } = yield* checkSheet(mode);
      expect(reply).toContain("schedules[0].visibleCell (InvalidRange)");
      expect(reply).toContain(
        "Expected 1 × 1 visible cell, got " + (mode === "wide-visibility" ? "1 × 2." : "2 × 1."),
      );
      expect(reply).toContain("tab IDs and grid bounds passed");
      expect(reply).toContain("Readiness: blocked");
    }
  }),
);

for (const mode of ["historical", "historical-only"] as const) {
  it.effect(
    "checks stored visibility with " +
      (mode === "historical" ? "explicit live selection" : "no draft"),
    () =>
      Effect.gen(function* () {
        const { invoke, requests, h } = yield* sheetCommandHarness("check");
        const server = { type: Kind.String as const, name: "server", value: north };
        const options = [server];
        if (mode === "historical") {
          const draft = yield* invoke("9600", options);
          expect(draft).toContain("Draft v4");
          expect(draft).toContain("schedules[0].visibleCell (InvalidRange)");
          expect(draft).toContain("Expected 1 × 1 visible cell, got 93 × 3. Use explicit bounds.");
          expect(draft).toContain("Readiness: blocked");
          options.push({ type: Kind.String, name: "action", value: "live" });
        }
        const active = yield* invoke("9601", options);
        expect(active).toContain("Live revision r1");
        expect(active).toContain("Configuration: passed");
        expect(active).toContain("Readiness: ready");
        h.columnCount = 3;
        const shrunk = yield* invoke("9602", options);
        expect(shrunk).toContain("schedules[0].visibleCell (SheetOutOfBounds)");
        expect(shrunk).toContain("Readiness: blocked");
        expect(requests).toEqual(
          Array(mode === "historical" ? 3 : 2).fill({
            workspaceId: north,
            spreadsheetId: "live-sheet",
            readPolicy: "fresh",
          }),
        );
        expect(h.queued).toEqual([]);
      }).pipe(
        Effect.provide(Layer.sync(Harness, () => makeHarness(mode, true, north))),
        Effect.provide(Unstorage.memoryLayer),
      ),
  );
}

for (const [mode, explicit] of [
  ["live-only", false],
  ["pending", true],
  ["empty", false],
  ["initial", true],
] as const) {
  it.effect("distinguishes unavailable and absent live revisions for " + mode, () =>
    Effect.gen(function* () {
      const { invoke, requests, h } = yield* sheetCommandHarness("check");
      const missingRow = mode === "live-only" || mode === "pending";
      if (missingRow) h.activate();
      const server = { type: Kind.String as const, name: "server", value: north };
      const reply = yield* invoke(
        "9801",
        explicit ? [server, { type: Kind.String, name: "action", value: "live" }] : [server],
      );
      expect(reply).toContain(
        missingRow ? "live revision is unavailable. Try again" : "No live configuration",
      );
      expect(reply).not.toContain(missingRow ? "No live configuration" : "unavailable");
      expect(requests).toEqual([]);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness(mode, true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const [scenario, diagnostics, expected] of [
  ["unverified", recoveredProvider, "revision save"],
  ["compatible warning", [visibilityWarning], "revision save"],
  ["both exceptions", [...recoveredProvider, visibilityWarning], "revision save"],
  ["mixed errors", draftDiagnostics("mixed-errors", false), "Resolve configuration errors"],
  ["missing tab", [storedBindingError("SheetMissing")], "Retry verification"],
  [
    "grid bounds",
    [storedBindingError("SheetOutOfBounds"), ...recoveredProvider],
    "Retry verification",
  ],
  [
    "dropped row",
    [{ ...visibilityWarning, code: "DuplicateScheduleIdentity" }],
    "Resolve configuration errors",
  ],
  [
    "wrong provider path",
    [{ ...recoveredProvider[0]!, path: "users.userIds" }],
    "Resolve configuration errors",
  ],
  [
    "malformed warning",
    [{ ...visibilityWarning, extra: "private details" }],
    "Resolve configuration errors",
  ],
] as const) {
  it.effect("dispatches /sheet review action:save with " + scenario + " diagnostics", () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("save");
      const reply = yield* invoke("9701", [{ type: Kind.String, name: "server", value: north }]);
      expect(reply).toContain(expected);
      expect(reply).not.toContain("private details");
      if (expected === "revision save") {
        expect(h.queued).toMatchObject([
          {
            workspaceId: north,
            expectedDraftVersion: 4,
            configuration: { spreadsheetId: "next-sheet" },
          },
        ]);
        expect(h.queued[0]).not.toHaveProperty("verifiedDraftVersion");
      } else {
        expect(reply).toContain("SheetWeb");
        expect(h.queued).toEqual([]);
      }
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north, diagnostics))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const savePreview = { type: Kind.String as const, name: "save_to_draft", value: "7001" };
for (const [mode, a1] of [
  ["live-only", proposal.value],
  ["correction", proposal.value],
  ["correction", "'Day Two'!D3:F500"],
] as const) {
  it.effect(`queues only the reviewed private schedule patch ${a1} once from ${mode}`, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      const preview = yield* invoke("7001", [resume, fillOption, { ...proposal, value: a1 }]);
      expect(preview).toContain(`Proposed: ${a1}`);
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      for (const scope of ["caller", "channel"] as const)
        expect(yield* invoke("7002", [savePreview], scope)).toContain("start a new");
      const receipt = yield* invoke("7003", [savePreview]);
      expect(receipt).toContain("Save to draft queued");
      expect(receipt).toContain("Check status");
      expect(receipt).toContain(
        `Live is unchanged. Check /sheet status server:${north} for pending changes and diagnostics.`,
      );
      expect(yield* invoke("7003", [savePreview])).toContain("start a new");
      expect(h.queued).toEqual([
        {
          workspaceId: north,
          expectedDraftVersion: 4,
          edit: {
            kind: "setRange",
            path: "schedules.fillRange",
            expectedSheetId: 0,
            entryId: "schedule",
            a1,
          },
        },
      ]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness(mode, true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const usersGroup = { type: Kind.String as const, name: "group", value: "users" };
const usersLayer = Layer.sync(Harness, () => makeHarness("users", true, north));
const correctionLayer = Layer.sync(Harness, () => makeHarness("correction", true, north));
it.effect(
  "rejects an attempt to retarget a private approval without reading the other server",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("review");
      const reply = yield* invoke(
        "123",
        [namedOption("server", south), namedOption("approval", "101")],
        "original",
        "apply_now",
      );
      expect(reply).toContain("Nothing changed");
      expect(h.reads).toEqual([]);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("registers the shared approval alongside moves and removals within Discord limits", () =>
  Effect.gen(function* () {
    const { data } = yield* sheetCommandHarness("edit");
    const strings: string[] = [];
    JSON.stringify(data, (key, value: unknown) => {
      if (typeof value === "string" && ["name", "description", "value"].includes(key))
        strings.push(value);
      return value;
    });
    expect(strings.join("").length).toBeLessThanOrEqual(6000);
    expect(data.options.length).toBeLessThanOrEqual(25);
    expect(data.options.map((o) => o.name).sort()).toEqual([
      "check",
      "connect",
      "edit",
      "export",
      "history",
      "import",
      "review",
      "status",
    ]);
    expect(data.options.find((o) => o.name === "status")?.options).toEqual([
      expect.objectContaining({ name: "server" }),
    ]);
    expect(data.options.find((o) => o.name === "history")?.options).toEqual([
      expect.objectContaining({ name: "revision_id" }),
      expect.objectContaining({ name: "revision_json" }),
      expect.objectContaining({
        name: "action",
        choices: ["compare", "copy", "replace", "restore"].map((value) =>
          expect.objectContaining({ value }),
        ),
      }),
      expect.objectContaining({ name: "approval" }),
      expect.objectContaining({ name: "server" }),
    ]);
    for (const path of data.options) {
      expect(path.options).toContainEqual(expect.objectContaining({ name: "server" }));
      expect(path.options).not.toContainEqual(expect.objectContaining({ name: "server_id" }));
    }
    expect(data.options.find((o) => o.name === "review")?.options).toContainEqual(
      expect.objectContaining({
        name: "action",
        choices: ["save", "activate", "discard", "apply_now", "apply_all"].map((value) =>
          expect.objectContaining({ value }),
        ),
      }),
    );
    expect(data.options.find((o) => o.name === "import")?.options.map((o) => o.name)).toEqual([
      "file",
      "action",
      "approval",
      "server",
    ]);
    const edit = data.options.find((o) => o.name === "edit");
    expect(edit?.options.length).toBeLessThanOrEqual(25);
    expect(edit?.options).toContainEqual(
      expect.objectContaining({
        name: "field",
        choices: expect.arrayContaining(
          ["before", "after", "remove"].map((value) => expect.objectContaining({ value })),
        ),
      }),
    );
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

const expectStagedStop = (reply: string) => {
  expect(reply).toContain("Draft staged.");
  expect(reply).toContain("Activation never started.");
  expect(reply).toContain("live configuration unchanged");
  expect(reply).toContain("View changes with /sheet status server:" + north);
  expect(reply).not.toContain("private details");
};

const competitionLayer = Layer.sync(Harness, () => makeHarness("competition", true, north));
const correction = { ...proposal, value: "'Day Two'!C5:F16" };
it.effect(
  "refreshes a stale correction privately with competing and unrelated dashboard edits",
  () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      yield* invoke("7001", [resume, fillOption, correction]);
      h.advanceDraft();
      const review = yield* invoke("7002", [savePreview]);
      for (const detail of [
        "Review all changes",
        "Day 2",
        "C4:F15",
        "D4:G15",
        "C5:F16",
        "users.userNotes",
        "replace",
        "Apply all changes",
        "apply_all approval:7002",
      ])
        expect(review).toContain(detail);
      expect(review).not.toContain("Apply now");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7003", [savePreview])).toContain("start a new");
      expect(yield* invoke("7004", [{ ...savePreview, value: "7002" }])).toContain(
        "Save to draft queued",
      );
      expect(h.queued).toEqual([
        expect.objectContaining({
          expectedDraftVersion: 5,
          edit: expect.objectContaining({ a1: correction.value }),
        }),
      ]);
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
);

const applyAll = { ...savePreview, name: "approval" };
const literalRunner = {
  entryId: "private-runner-id",
  name: "_Kai_ ~~~~ ||hidden|| [link](url) `tick` <@123> \\",
  hours: [{ start: 8, end: 10 }],
};
const literalLayer = Layer.sync(Harness, () => makeHarness("literal-draft", true, north));

it.effect("shows literal draft values and nested names without changing the staged data", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const reply = yield* invoke("7001", [resume, fillOption, correction]);
    const content = replyContent(reply);
    expect(reply).toContain('"allowed_mentions":{"parse":[]}');
    expect(content).toContain(String.raw`\*\*Alpha\*\*`);
    expect(content).not.toContain("**Alpha**");
    expect(content).toContain(String.raw`\_Kai\_ \~\~\~\~ \|\|hidden\|\| \[link\]\(url\)`);
    expect(content).toContain("\\`tick\\` \\<@123\\> \\\\\\\\");
    expect(content).not.toContain("private-runner-id");
    expect(content).toContain("apply_all approval:7001");
    yield* invoke("7002", [applyAll]);
    expect(h.queued[0]).toMatchObject({
      configuration: {
        teams: [expect.objectContaining({ name: "**Alpha**" }), expect.anything()],
        runners: [literalRunner],
      },
    });
  }).pipe(Effect.provide(literalLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("budgets escaped draft values before granting publication", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const original = replyContent(yield* invoke("7000", [resume, fillOption, correction]));
    expect(original).toContain("apply_all approval:7000");
    const rawLength = original.replaceAll(String.raw`\*\*Alpha\*\*`, "**Alpha**").length;
    h.serverName += "x".repeat(2000 - rawLength);
    const limited = replyContent(yield* invoke("7001", [resume]));
    expect(limited.length).toBeLessThanOrEqual(2000);
    expect(limited).toContain("Review all changes in SheetWeb");
    expect(limited).toContain("save_to_draft:7001");
    expect(limited).not.toContain("apply_all");
    expect(yield* invoke("7002", [applyAll])).toContain("changed or expired");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(literalLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const length of [2000, 2001]) {
  it.effect("keeps the SheetWeb handoff for a shared review of length " + length, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      const original = replyContent(yield* invoke("7000", [resume, fillOption, correction]));
      expect(original).toContain("apply_all approval:7000");
      h.serverName += "x".repeat(length - original.length);
      const review = replyContent(yield* invoke("7001", [resume]));
      expect(review).toContain("save_to_draft:7001");
      if (length === 2000) {
        expect(review.length).toBe(2000);
        expect(review).toContain("apply_all approval:7001");
      } else {
        expect(review).toContain("Review all changes in SheetWeb");
        expect(review).not.toContain("apply_all");
        h.serverName += "x".repeat(2000 - review.length + 1);
        const limited = replyContent(yield* invoke("7002", [resume]));
        expect(limited.length).toBeLessThanOrEqual(2000);
        expect(limited).toContain("Review all changes in SheetWeb");
        expect(limited).toContain("save_to_draft:7002");
        expect(limited).not.toContain("apply_all");
        expect(yield* invoke("7003", [{ ...applyAll, value: "7002" }])).toContain(
          "changed or expired",
        );
        expect(h.queued).toEqual([]);
        expect(yield* invoke("7004", [{ ...savePreview, value: "7002" }])).toContain(
          "Save to draft queued",
        );
        expect(h.queued).toHaveLength(1);
      }
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rejects a changed range even at the expected upgraded draft version", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    h.advanceDraft();
    h.staging.mismatch = true;
    yield* invoke("7001", [resume, fillOption, correction]);
    expect(yield* invoke("7002", [applyAll])).toContain("Draft changed. Review the latest draft");
    expect(h.queued).toMatchObject([{ expectedDraftVersion: 5, configuration: merged }]);
  }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("retains a stale private proposal without save authority while its tab is missing", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    yield* invoke("7001", [resume, fillOption, correction]);
    h.advanceDraft();
    h.tabId = 9;
    const missing = yield* invoke("7002", [savePreview]);
    expect(missing).toContain("Schedule tab unavailable");
    expect(missing).toContain("resume:true");
    expect(missing).not.toMatch(/save_to_draft:|apply_all approval:/);
    h.tabId = 0;
    expect(yield* invoke("7003", [savePreview])).toContain("start a new");
    expect(yield* invoke("7004", [{ ...applyAll, value: "7002" }])).toContain("expired");
    expect(yield* invoke("7005", [resume], "caller")).not.toContain("C5:F16");
    const refreshed = yield* invoke("7006", [resume]);
    expect(refreshed).toContain("Proposed: 'Day Two'!C5:F16");
    expect(refreshed).toContain("Pending: 'Day Two'!D4:G15");
    expect(refreshed).toContain("apply_all approval:7006");
    expect(h.queued).toEqual([]);
    const fresh = { ...savePreview, value: "7006" };
    expect(yield* invoke("7007", [fresh])).toContain("Save to draft queued");
    expect(yield* invoke("7008", [fresh])).toContain("start a new");
    expect(h.queued).toMatchObject([{ expectedDraftVersion: 5, edit: { a1: correction.value } }]);
  }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "reports a staged correction that restores live without saving or activating a revision",
  () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.staging.restoresLive = true;
      h.advanceDraft();
      const restore = { ...proposal, value: "'Day Two'!C4:F15" };
      expect(yield* invoke("7001", [resume, fillOption, restore])).toContain(
        "apply_all approval:7001",
      );
      const reply = yield* invoke("7002", [applyAll]);
      expect(reply).toContain("Correction staged. Live already matches");
      expect(reply).not.toContain("Nothing was saved");
      expect(h.queued).toMatchObject([{ expectedDraftVersion: 5, configuration: dayTwo }]);
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const scenario of ["catch-up", "timeout", "conflict"] as const) {
  it.effect("checks the saved draft version without repeating writes on " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      h.staging.versions = {
        "catch-up": [5, 5],
        timeout: Array<number>(100).fill(5),
        conflict: [5, 7],
      }[scenario];
      yield* invoke("7001", [resume, fillOption, correction]);
      const applying = yield* invoke("7002", [applyAll]).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const reply = yield* Fiber.join(applying);
      const expected = {
        "catch-up": "activation queued",
        timeout: "Draft staged. Timed out",
        conflict: "Draft changed. Review the latest draft",
      };
      expect(reply).toContain(expected[scenario]);
      if (scenario !== "catch-up") expectStagedStop(reply);
      expect(h.queued).toHaveLength(scenario === "catch-up" ? 3 : 1);
      expect(h.queued[0]).toMatchObject({ expectedDraftVersion: 5, configuration: merged });
      if (scenario === "conflict") expect(h.staging.reads).toBe(2);
      if (scenario === "catch-up")
        expect(h.queued[2]).toMatchObject({
          expectedDraftVersion: 6,
          expectedBaselineDigest: null,
        });
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const change of ["access", "expiry", "baseline"] as const) {
  it.effect("stops after staging when " + change + " changes during replica catch-up", () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      h.staging.versions = [5, 5];
      yield* invoke("7001", [resume, fillOption, correction]);
      if (change === "expiry") yield* TestClock.adjust("299 seconds");
      const applying = yield* invoke("7002", [applyAll]).pipe(Effect.forkChild);
      yield* TestClock.adjust("250 millis");
      expect(h.staging.reads).toBe(1);
      if (change === "access") h.revoke();
      if (change === "baseline") h.changeBaseline();
      yield* TestClock.adjust("2 seconds");
      const reply = yield* Fiber.join(applying);
      expect(reply).toContain(
        { access: selectionDenied, expiry: "Review expired", baseline: "Draft changed" }[change],
      );
      expect(reply).not.toMatch(/C5:F16|D4:G15|userNotes/);
      expect(h.queued).toMatchObject([{ expectedDraftVersion: 5, configuration: merged }]);
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const scenario of ["catch-up", "timeout", "mismatch"] as const) {
  it.effect("waits only for the newly saved revision on " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      h.revisionReplica.missingReads = { "catch-up": 2, timeout: Infinity, mismatch: 0 }[scenario];
      h.revisionReplica.mismatch = scenario === "mismatch";
      yield* invoke("7001", [resume, fillOption, correction]);
      const applying = yield* invoke("7002", [applyAll]).pipe(Effect.forkChild);
      yield* TestClock.adjust("6 seconds");
      const reply = yield* Fiber.join(applying);
      expect(reply).toContain(
        {
          "catch-up": "activation queued",
          timeout: "Timed out waiting for the saved revision",
          mismatch: "Saved revision does not match",
        }[scenario],
      );
      if (scenario !== "catch-up") expectSavedStop(reply, h.getRevision()!);
      expect(reply).not.toContain("/sheet review action:save");
      expect(h.queued).toHaveLength(scenario === "catch-up" ? 3 : 2);
      expect(h.queued[0]).toMatchObject({ expectedDraftVersion: 5, configuration: merged });
      const saved = Schema.decodeUnknownSync(Schema.Struct({ revisionId: Schema.String }))(
        h.queued[1],
      );
      if (scenario === "mismatch") expect(h.revisionReplica.reads).toBe(1);
      if (scenario === "catch-up")
        expect(h.queued[2]).toMatchObject({
          revisionId: saved.revisionId,
          expectedDraftVersion: 6,
        });
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const change of ["access", "expiry", "baseline", "checkpoint", "binding"] as const) {
  it.effect("blocks activation when " + change + " changes during revision catch-up", () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      h.revisionReplica.missingReads = 2;
      yield* invoke("7001", [resume, fillOption, correction]);
      if (change === "expiry") yield* TestClock.adjust("299 seconds");
      const applying = yield* invoke("7002", [applyAll]).pipe(Effect.forkChild);
      yield* TestClock.adjust("250 millis");
      expect(h.revisionReplica.reads).toBe(1);
      if (change === "access") h.revoke();
      if (change === "baseline") h.changeBaseline();
      if (change === "checkpoint") h.advanceDraft();
      if (change === "binding") h.tabId = 9;
      yield* TestClock.adjust("2 seconds");
      const reply = yield* Fiber.join(applying);
      expect(reply).toContain(
        {
          access: selectionDenied,
          expiry: "Review expired",
          baseline: "Configuration changed",
          checkpoint: "Configuration changed",
          binding: "bindings changed",
        }[change],
      );
      expect(reply).not.toMatch(/C5:F16|D4:G15|userNotes/);
      if (change !== "access") expectSavedStop(reply, h.getRevision()!);
      expect(h.queued).toHaveLength(2);
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect(
  "applies the complete reviewed v1 snapshot once after persistence upgrades it to v2",
  () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      expect(yield* invoke("7001", [resume, fillOption, correction])).toContain(
        "apply_all approval:7001",
      );
      expect(yield* invoke("7002", [applyAll])).toContain("activation queued");
      expect(h.queued).toEqual([
        expect.objectContaining({ expectedDraftVersion: 5, configuration: merged }),
        {
          workspaceId: north,
          expectedDraftVersion: 6,
          revisionId: expect.any(String),
          configuration: merged,
        },
        {
          workspaceId: north,
          expectedDraftVersion: 6,
          revisionId: expect.any(String),
          expectedBaselineDigest: null,
        },
      ]);
      const saved = Schema.decodeUnknownSync(Schema.Struct({ revisionId: Schema.String }))(
        h.queued[1],
      );
      expect(h.queued[2]).toMatchObject({ revisionId: saved.revisionId });
      expect(yield* invoke("7003", [applyAll])).toContain("start a new");
      expect(h.queued).toHaveLength(3);
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const scenario of [
  "expired",
  "revoked",
  "tab",
  "baseline",
  "checkpoint",
  "caller",
  "channel",
] as const) {
  it.effect("blocks a shared confirmation after " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.advanceDraft();
      yield* invoke("7001", [resume, fillOption, correction]);
      if (scenario === "expired") yield* TestClock.adjust("5 minutes");
      if (scenario === "revoked") h.revoke();
      if (scenario === "tab") h.tabId = 9;
      if (scenario === "baseline") h.changeBaseline();
      if (scenario === "checkpoint") h.advanceDraft();
      const reply = yield* invoke(
        "7002",
        [applyAll],
        scenario === "caller" || scenario === "channel" ? scenario : "original",
      );
      expect(reply).toMatch(/expired|access that selection|changed/);
      if (["baseline", "checkpoint"].includes(scenario)) expect(reply).toContain("C5:F16");
      else expect(reply).not.toMatch(/C5:F16|D4:G15|userNotes/);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("keeps the proposal when the dashboard changes during metadata verification", () =>
  Effect.gen(function* () {
    const { invoke, resume, h, started, release } = yield* editCommandHarness;
    yield* invoke("7001", [resume, fillOption, correction]);
    h.blockNextSubmission = true;
    const saving = yield* invoke("7002", [savePreview]).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    h.advanceDraft();
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(saving)).toContain("resume:true");
    expect(h.queued).toEqual([]);
    const review = yield* invoke("7003", [resume]);
    expect(review).toContain("D4:G15");
    expect(review).toContain("C5:F16");
    expect(review).toContain("apply_all approval:7003");
  }).pipe(Effect.provide(competitionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("rejects malformed, replaced and stale previews without writing", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const invalid = yield* invoke("7001", [
      resume,
      fillOption,
      { ...proposal, value: "'Day Two'!D3:A1" },
    ]);
    expect(invalid).toContain("Invalid range");
    expect(invalid).not.toContain("save_to_draft");
    expect(yield* invoke("7002", [savePreview])).toContain("start a new");
    yield* invoke("7003", [resume, proposal]);
    yield* invoke("7004", [resume, { ...proposal, value: "'Day Two'!D3:F500" }]);
    expect(yield* invoke("7005", [{ ...savePreview, value: "7003" }])).toContain("start a new");
    const current = { ...savePreview, value: "7004" };
    expect(yield* invoke("7006", [current, proposal])).toContain("start a new");
    h.advanceDraft();
    expect(yield* invoke("7007", [current])).toContain("changed or expired");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const users of [false, true]) {
  it.effect(
    "stops privately when access is lost during " + (users ? "Users" : "schedule") + " save",
    () =>
      Effect.gen(function* () {
        const { invoke, resume, h, started, release } = yield* editCommandHarness;
        yield* invoke(
          "7001",
          users
            ? [
                resume,
                usersGroup,
                { ...fillOption, value: "names" },
                { ...proposal, value: "'Day Two'!D3:D42" },
              ]
            : [resume, fillOption, proposal],
        );
        h.blockNextSubmission = true;
        const pending = yield* invoke("7002", [savePreview]).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        h.revoke();
        yield* Deferred.succeed(release, undefined);
        const denied = yield* Fiber.join(pending);
        expect(denied).toContain(selectionDenied);
        for (const detail of ["North", "Room A", "Day Two", north])
          expect(denied).not.toContain(detail);
        expect(h.queued).toEqual([]);
      }).pipe(
        Effect.provide(users ? usersLayer : correctionLayer),
        Effect.provide(Unstorage.memoryLayer),
      ),
  );
}
const replacementDiagnostics = [
  {
    severity: "error",
    code: "Conflict",
    path: "spreadsheetId",
    message: "Replacement review: 1 of 2 approved. Resume with /sheet connect.",
  },
];
for (const command of ["save", "status"] as const) {
  it.effect("shows replacement progress privately on /sheet " + command + " without writing", () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness(command);
      const reply = yield* invoke("9880", [{ type: Kind.String, name: "server", value: north }]);
      expect(reply).toContain("1 of 2 approved");
      expect(reply).toContain("/sheet connect");
      if (command === "status") {
        expect(reply).toContain("Live spreadsheet: live-sheet");
        expect(reply).toContain("Spreadsheet: next-sheet");
        expect(reply).toContain("/dashboard/guilds/" + north + "/settings/sheet");
      }
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () => makeHarness("pending", true, north, replacementDiagnostics)),
      ),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("reports private replacement progress without enqueuing activation", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("review");
    const reply = yield* invoke("101", [
      publicationServer,
      namedOption("action", "activate"),
      namedOption("revision_id", "candidate"),
    ]);
    expect(reply).toContain("1 of 2 approved");
    expect(reply).toContain("/sheet connect");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(
      Layer.sync(Harness, () => makeHarness("pending", true, north, replacementDiagnostics)),
    ),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

for (const action of ["save", "cancel", "revoked", "equivalent", "earlier", "invalid"] as const) {
  it.effect("privately compares Event starts before draft edit: " + action, () =>
    Effect.gen(function* () {
      const { invoke, h, start } = yield* sheetCommandHarness("edit");
      const option = (name: string, value: string) => ({ type: Kind.String as const, name, value });
      const preview = yield* invoke("7001", [
        start[0]!,
        option("group", "event"),
        option("current_zone", "Asia/Tokyo"),
        option("time_zone", "Asia/Bangkok"),
        option(
          "local_start",
          "1970-01-01 " +
            {
              earlier: "06:30",
              equivalent: "07:00",
              invalid: "25:00",
              save: "07:30",
              cancel: "07:30",
              revoked: "07:30",
            }[action],
        ),
      ]);
      if (action === "invalid") {
        expect(preview).toContain("YYYY-MM-DD");
        expect(preview).not.toContain("save_to_draft");
      } else {
        expect(preview).toContain("Current: 1970-01-01T09:00:00.000+09:00[Asia/Tokyo]");
        expect(preview).toContain("1970-01-01T00:00:00.000Z");
        expect(preview).toContain("Event Start Instant anchors Hour 1");
        expect(preview).toContain("Schedule Hours keep their numbers across all rooms.");
        if (action === "earlier")
          expect(preview).toContain("All hours in all rooms move 30 minutes earlier");
        else if (action === "equivalent") expect(preview).toContain("No hours move");
        else expect(preview).toContain("All hours in all rooms move 30 minutes later");
        if (action === "equivalent") expect(preview).not.toContain("save_to_draft");
        else if (action === "save") {
          expect(preview).toContain("Proposed: 1970-01-01T07:30:00.000+07:00[Asia/Bangkok]");
          expect(preview).toContain("1970-01-01T00:30:00.000Z");
          expect(yield* invoke("7002", [savePreview])).toContain("Live is unchanged");
          expect(yield* invoke("7003", [savePreview])).toContain("start a new");
          expect(h.queued).toEqual([
            {
              workspaceId: north,
              expectedDraftVersion: 4,
              edit: { kind: "setEventStartTime", value: 1800000 },
            },
          ]);
          return;
        } else if (action === "cancel") {
          expect(
            yield* invoke("7002", [{ type: Kind.Boolean, name: "cancel", value: true }]),
          ).toContain("Cancelled");
          expect(yield* invoke("7003", [savePreview])).toContain("start a new");
        } else if (action === "revoked") {
          h.revoke();
          const denied = yield* invoke("7002", [savePreview]);
          expect(denied).toContain(selectionDenied);
          expect(denied).not.toContain("1970");
        }
      }
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("correction", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const [currentZone, timeZone, localStart, valid] of [
  ["UTC", "+99:99", "2026-01-01 09:00", false],
  ["+99:99", "UTC", "2026-01-01 09:00", false],
  ["UTC", "GMTgarbage+07:30", "2026-01-01 09:00", false],
  ["GMTgarbage+07:30", "UTC", "2026-01-01 09:00", false],
  ["UTC", "+07:00", "2026-01-01 09:00", false],
  ["-05:00", "UTC", "2026-01-01 09:00", false],
  ["UTC", "America/New_York", "2026-03-08 02:30", false],
  ["UTC", "America/New_York", "2026-11-01 01:30", false],
  ["UTC", "US/Eastern", "2026-01-01 09:00", true],
  ["US/Eastern", "UTC", "2026-01-01 14:00", true],
] as const) {
  it.effect(`checks Event zones ${currentZone} to ${timeZone} at ${localStart}`, () =>
    Effect.gen(function* () {
      const { invoke, h, start } = yield* sheetCommandHarness("edit");
      const preview = yield* invoke("7001", [
        start[0]!,
        { type: Kind.String, name: "group", value: "event" },
        { type: Kind.String, name: "current_zone", value: currentZone },
        { type: Kind.String, name: "time_zone", value: timeZone },
        { type: Kind.String, name: "local_start", value: localStart },
      ]);
      if (valid) {
        expect(preview).toContain("2026-01-01T14:00:00.000Z");
        expect(preview).toContain("save_to_draft:7001");
      } else {
        expect(preview).toContain("IANA");
        expect(preview).not.toContain("save_to_draft");
        expect(yield* invoke("7002", [savePreview])).toContain("start a new");
      }
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("correction", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const mode of ["chapter", "chapter-draft"] as const) {
  it.effect("compares Hour 1 for " + mode, () =>
    Effect.gen(function* () {
      const { invoke, start, resume, h } = yield* sheetCommandHarness("edit");
      const option = (name: string, value: string) => ({ type: Kind.String as const, name, value });
      const zone = option("time_zone", "UTC");
      const anchor = option("local_start", "1970-01-03 00:00");
      const conflict = yield* invoke("7001", [
        ...start,
        zone,
        option("local_start", "1970-01-02 00:00"),
      ]);
      expect(conflict).toContain("cannot combine");
      expect(conflict).not.toContain("save_to_draft");
      expect(yield* invoke("7002", [savePreview])).toContain("start a new");
      const equivalent = yield* invoke("7003", [
        start[0]!,
        zone,
        mode === "chapter" ? option("local_start", "1970-01-01 00:00") : anchor,
      ]);
      expect(equivalent).toContain("No hours move");
      expect(equivalent).not.toContain("save_to_draft");
      expect(h.queued).toEqual([]);
      if (mode === "chapter") {
        const pending = yield* invoke("7001", [resume, anchor]).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const preview = yield* Fiber.join(pending);
        expect(preview).toContain("apply_now");
        expect(preview).toContain("2880 minutes later");
        expect(yield* invoke("7004", [savePreview])).toContain("Live is unchanged");
        expect(h.queued).toMatchObject([{ edit: { kind: "setEventStartTime", value: 172800000 } }]);
      }
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness(mode, true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("reviews private Users dimensions and saves only the corrected names once", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    expect(yield* invoke("6998", [resume, usersGroup])).toContain("Choose a Users field");
    const prompt = yield* invoke("6999", [resume, usersGroup, { ...fillOption, value: "names" }]);
    expect(prompt).toContain("Expected 40 × 1");
    const invalid = yield* invoke("7000", [resume, { ...proposal, value: "'Day Two'!D3:E42" }]);
    expect(invalid).toContain("got 40 × 2");
    expect(invalid).not.toContain("save_to_draft");
    const a1 = "'Day Two'!D3:D42";
    const review = yield* invoke("7001", [resume, { ...proposal, value: a1 }]);
    for (const line of [
      "Expected 40 × 1",
      "Live: 'Day Two'!B8:B",
      "Pending: 'Day Two'!C8:C47",
      "Proposed: " + a1,
      "workspace-wide",
      "Schedule Hours",
      "save_to_draft:7001",
    ])
      expect(review).toContain(line);
    expect(h.queued).toEqual([]);
    expect(yield* invoke("7002", [savePreview])).toContain("Live is unchanged.");
    expect(yield* invoke("7003", [savePreview])).toContain("start a new /sheet edit.");
    expect(h.queued).toEqual([
      {
        workspaceId: north,
        expectedDraftVersion: 4,
        edit: {
          kind: "setRange",
          path: "users.userSheetNames",
          entryId: null,
          expectedSheetId: 0,
          a1,
        },
      },
    ]);
  }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const [field, path, rows, a1] of [
  ["ids", "userIds", "one or more", "'Day Two'!E8:E47"],
  ["notes", "userNotes", "40", "'Day Two'!E3:E42"],
  ["monitor_ids", "monitors.ids", "one or more", "'Day Two'!D3:D8"],
  ["monitor_names", "monitors.names", "6", "'Day Two'!E3:E8"],
  ["oshis", "oshis", "one or more", "'Day Two'!E3:E8"],
] as const) {
  it.effect("stages only the reviewed Users field " + field, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      if (field === "monitor_names") h.setPair(true, 6);
      const dimensions = "Expected " + rows + " × 1";
      const prompt = yield* invoke("7000", [resume, usersGroup, { ...fillOption, value: field }]);
      expect(prompt).toContain(dimensions);
      expect(prompt).not.toContain("save_to_draft");
      const review = yield* invoke("7001", [resume, { ...proposal, value: a1 }]);
      expect(review).toContain(dimensions);
      expect(review).toContain("Dependencies:");
      if (field === "oshis") expect(review).toContain("independent");
      expect(review).toContain("save_to_draft:7001");
      yield* invoke("7002", [savePreview]);
      expect(h.queued).toMatchObject([{ edit: { path: "users." + path, entryId: null, a1 } }]);
    }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rejects explicit Users and Event conflicts without offering a save", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const zone = { ...fillOption, name: "time_zone", value: "Asia/Bangkok" };
    for (const options of [
      [usersGroup, zone],
      [
        { ...usersGroup, value: "event" },
        { ...fillOption, value: "names" },
      ],
    ]) {
      const reply = yield* invoke("7101", [resume, ...options]);
      expect(reply).toContain("cannot combine");
      expect(reply).not.toContain("save_to_draft");
    }
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const [dependent, path, column] of [
  ["names", "users.userSheetNames", "C"],
  ["notes", "users.userNotes", "D"],
  ["monitor_names", "users.monitors.names", "C"],
] as const) {
  const monitor = dependent === "monitor_names";
  const ids = monitor ? "monitor_ids" : "ids";
  const prefix = "'Day Two'!" + column + "8:" + column;
  it.effect("stages a longer " + ids + " column before repairing " + dependent, () =>
    Effect.gen(function* () {
      const { invoke, resume, h, start } = yield* editCommandHarness;
      h.setPair(monitor, 40);
      const review = yield* invoke("7001", [
        resume,
        usersGroup,
        { ...fillOption, value: ids },
        { ...proposal, value: "'Day Two'!B8:B48" },
      ]);
      expect(review).toContain("Update " + dependent + " to 41 rows before activation");
      expect(review).toContain("save_to_draft:7001");
      yield* invoke("7002", [savePreview]);
      expect(h.queued).toMatchObject([
        {
          expectedDraftVersion: 4,
          edit: { path: monitor ? "users.monitors.ids" : "users.userIds", a1: "'Day Two'!B8:B48" },
        },
      ]);
      h.setPair(monitor, 41);
      h.advanceDraft();
      const wrong = yield* invoke("7003", [
        start[0]!,
        usersGroup,
        { ...fillOption, value: dependent },
        { ...proposal, value: prefix + "47" },
      ]);
      expect(wrong).toContain("Expected 41 × 1");
      expect(wrong).toContain("got 40 × 1");
      expect(wrong).not.toContain("save_to_draft");
      expect(h.queued).toHaveLength(1);
      const corrected = yield* invoke("7004", [resume, { ...proposal, value: prefix + "48" }]);
      expect(corrected).toContain("Expected 41 × 1");
      expect(corrected).toContain("save_to_draft:7004");
      yield* invoke("7005", [{ ...savePreview, value: "7004" }]);
      expect(h.queued).toHaveLength(2);
      expect(h.queued[1]).toMatchObject({
        expectedDraftVersion: 5,
        edit: {
          path,
          a1: prefix + "48",
        },
      });
    }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect(
  "privately corrects an empty stored Users range without accepting a malformed proposal",
  () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.setPair(false, 0);
      const invalid = yield* invoke("7000", [
        resume,
        usersGroup,
        { ...fillOption, value: "ids" },
        { ...proposal, value: "'Day Two'!D3:E42" },
      ]);
      expect(invalid).toContain("Pending: invalid");
      expect(invalid).toContain("got 40 × 2");
      expect(invalid).not.toContain("save_to_draft");
      const a1 = "'Day Two'!D3:D42";
      const review = yield* invoke("7001", [resume, { ...proposal, value: a1 }]);
      expect(review).toContain("Live: 'Day Two'!B8:B");
      expect(review).toContain("Pending: invalid");
      expect(review).toContain("Proposed: " + a1);
      expect(review).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      yield* invoke("7002", [savePreview]);
      expect(h.queued).toEqual([
        {
          workspaceId: north,
          expectedDraftVersion: 4,
          edit: { kind: "setRange", path: "users.userIds", entryId: null, expectedSheetId: 0, a1 },
        },
      ]);
    }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const field of ["names", "notes", "monitor_names"] as const) {
  it.effect("warns about a two-column ID dependency when editing " + field, () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      const monitor = field === "monitor_names";
      h.setPair(monitor, 40, 2);
      const anchor = monitor ? "monitor_ids" : "ids";
      const warning = "repair " + anchor + " before activation";
      const prompt = yield* invoke("7000", [resume, usersGroup, { ...fillOption, value: field }]);
      const review = yield* invoke("7001", [resume, { ...proposal, value: "'Day Two'!E3:E42" }]);
      for (const reply of [prompt, review]) {
        expect(reply).toContain(warning);
        expect(reply).toContain("Use one ID column.");
        expect(reply).not.toContain("Expected 40 × 1");
      }
      expect(review).toContain("Proposed: 'Day Two'!E3:E42");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rejects a Users tab title reassigned before confirmation", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const review = yield* invoke("7001", [
      resume,
      usersGroup,
      { ...fillOption, value: "names" },
      { ...proposal, value: "'Day Two'!D3:D42" },
    ]);
    expect(review).toContain("save_to_draft:7001");
    h.tabId = 42;
    expect(yield* invoke("7002", [savePreview])).toContain("changed or expired");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(usersLayer), Effect.provide(Unstorage.memoryLayer)),
);

const replyContent = (reply: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ content: Schema.String })))(reply)
    .content;
const namedOption = (name: string, value: string) => ({ type: Kind.String as const, name, value });
for (const [group, from, name, detail] of [
  ["teams", "Blue", "Sky", "B8:B"],
  ["runners", "Mika", "Kai", "Schedule Hours 8–10"],
] as const) {
  it.effect("privately copies and stages " + group, () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      const options = [
        start[0]!,
        namedOption("group", group),
        namedOption("copy_from", from),
        namedOption("name", name),
      ];
      const preview = yield* invoke("7000", options);
      if (group === "runners") {
        expect(preview).toContain("Mika · Schedule Hours 8–10");
        expect(preview).toContain("Proposed: Kai · Schedule Hours 8–10");
      }
      for (const value of [from, name, detail, "save_to_draft:7000"])
        expect(preview).toContain(value);
      expect(
        yield* invoke("7010", [{ type: Kind.Boolean, name: "cancel", value: true }]),
      ).toContain("Cancelled");
      expect(yield* invoke("7011", [{ ...savePreview, value: "7000" }])).toContain("start a new");
      yield* invoke("7001", options);
      expect(h.queued).toEqual([]);
      const receipt = yield* invoke("7002", [savePreview]);
      expect(receipt).toContain("Save to draft queued");
      if (group === "teams") expect(receipt).toContain("B8:B");
      const original =
        group === "teams" ? team : { entryId: "original", hours: [{ start: 8, end: 10 }] };
      expect(h.queued).toMatchObject([
        {
          expectedDraftVersion: 4,
          configuration: {
            [group]: [
              { ...original, name: from },
              { ...original, name, entryId: expect.not.stringMatching(original.entryId) },
            ],
          },
        },
      ]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("named", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const namedLayer = Layer.sync(Harness, () => makeHarness("named", true, north));
for (const group of ["teams", "runners"] as const) {
  it.effect("reviews and confirms literal " + group + " proposal values once", () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      const tags = ["_blue_", "||hidden||", "[link](url)"];
      h.tabName = "**Tab**";
      const options = [
        start[0]!,
        namedOption("group", group),
        namedOption("name", group === "teams" ? "Blue" : "Mika"),
        namedOption("rename", "**Alpha**"),
        ...(group === "teams" ? [namedOption("tags_json", JSON.stringify(tags))] : []),
      ];
      const preview = replyContent(yield* invoke("7001", options));
      expect(preview).toContain(String.raw`Proposed: \*\*Alpha\*\* ·`);
      expect(preview).not.toContain("**Alpha**");
      if (group === "teams") {
        expect(preview).toContain(String.raw`'\*\*Tab\*\*'!B8:B`);
        expect(preview).toContain(String.raw`Tags ["\_blue\_","\|\|hidden\|\|","\[link\]\(url\)"]`);
      }
      expect(preview).toContain("/sheet review action:apply_all approval:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [applyAll])).toContain("Save to draft queued");
      const entry =
        group === "teams" ? { name: "**Alpha**", tags: { values: tags } } : { name: "**Alpha**" };
      expect(h.queued).toMatchObject([{ configuration: { [group]: [entry] } }]);
      expect(yield* invoke("7003", [applyAll])).toContain("start a new");
      expect(h.queued).toHaveLength(1);
    }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const [name, displayed] of [
  ["# Alpha", "\\# Alpha"],
  ["- Alpha", "\\- Alpha"],
  ["+ Alpha", "\\+ Alpha"],
  ["* Alpha", "\\* Alpha"],
  ["12. Alpha", "12\\. Alpha"],
  ["-# Alpha", "\\-# Alpha"],
] as const) {
  it.effect("keeps runner line markers literal for " + name, () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      h.namedRunner.name = name;
      const rename = "Beta\r\n# New\n- item\r3. list\\nLiteral";
      const reply = yield* invoke("7001", [
        start[0]!,
        namedOption("group", "runners"),
        namedOption("name", name),
        namedOption("rename", rename),
      ]);
      const content = replyContent(reply);
      expect(content).toContain("\n" + displayed + " · Schedule Hours");
      expect(content).toContain(
        "\nProposed: Beta\\\\r\\\\n# New\\\\n- item\\\\r3. list\\\\\\\\nLiteral · Schedule Hours",
      );
      expect(content).not.toContain(rename);
      expect(content).toContain("/sheet review action:apply_all approval:7001");
      expect(yield* invoke("7002", [savePreview], "caller")).toContain("start a new");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7003", [savePreview])).toContain("Save to draft queued");
      expect(h.queued).toMatchObject([{ configuration: { runners: [{ name: rename }] } }]);
    }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("shows literal tab titles while staging the original schedule coordinates", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    h.tabName = "_Day Two_";
    const value = "'_Day Two_'!C5:F16";
    const review = replyContent(
      yield* invoke("7001", [resume, fillOption, { ...proposal, value }]),
    );
    expect(review).toContain(String.raw`Proposed: '\_Day Two\_'!C5:F16`);
    expect(review).not.toContain("'_Day Two_'");
    expect(review).toContain("/sheet review action:apply_all approval:7001");
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([{ edit: { a1: value } }]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const rename of ["**Alpha**", "Beta\nLine", "# Heading"]) {
  it.effect(
    "withholds publication when escaping the runner proposal exceeds the review budget " +
      JSON.stringify(rename),
    () =>
      Effect.gen(function* () {
        const { invoke, start, h } = yield* editCommandHarness;
        const options = [start[0]!, namedOption("group", "runners"), namedOption("name", "Mika")];
        const plain = replyContent(
          yield* invoke("7000", [...options, namedOption("rename", "x".repeat(rename.length))]),
        );
        expect(plain).toContain("apply_all approval:7000");
        h.serverName += "x".repeat(2000 - plain.length);
        const limited = replyContent(
          yield* invoke("7001", [...options, namedOption("rename", rename)]),
        );
        expect(limited.length).toBeLessThanOrEqual(2000);
        expect(limited).toContain("Review all changes in SheetWeb");
        expect(limited).toContain("save_to_draft:7001");
        expect(limited).not.toContain("apply_all");
        expect(yield* invoke("7002", [applyAll])).toContain("changed or expired");
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("privately previews a new runner and stages only on explicit confirmation", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    const preview = yield* invoke("7001", [
      start[0]!,
      namedOption("group", "runners"),
      namedOption("name", "Kai"),
      namedOption("hours", "8-10,12-14"),
    ]);
    expect(preview).toContain("Proposed: Kai · Schedule Hours 8–10, 12–14");
    expect(preview).toContain("save_to_draft:7001");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([
      {
        expectedDraftVersion: 4,
        configuration: {
          runners: [
            { entryId: "original", name: "Mika", hours: [{ start: 8, end: 10 }] },
            {
              entryId: expect.not.stringMatching("original"),
              name: "Kai",
              hours: [
                { start: 8, end: 10 },
                { start: 12, end: 14 },
              ],
            },
          ],
        },
      },
    ]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("adds split mappings, edits tags and stops on access loss", () =>
  Effect.gen(function* () {
    const { invoke, start, h, resume } = yield* editCommandHarness;
    const teams = [start[0]!, namedOption("group", "teams")];
    const preview = yield* invoke("7001", [
      ...teams,
      namedOption("name", "Green"),
      namedOption("tab", "Day Two"),
      namedOption("users", "C8:C"),
      namedOption("team_name", "A1"),
      namedOption("isv", "D8:D,E8:E,F8:F"),
      namedOption("tags", "range:G8:G"),
      namedOption("oshi", "H8:H"),
    ]);
    for (const text of ["Green", "Lead", "Backline", "Talent", "G8:G", "H8:H", "save_to_draft"])
      expect(preview).toContain(text);
    expect(preview).not.toContain("share cells");
    yield* invoke("7002", [savePreview]);
    expect(h.queued).toMatchObject([
      {
        configuration: {
          teams: [
            { name: "Blue" },
            {
              name: "Green",
              isv: { kind: "split" },
              tags: { kind: "ranges" },
              oshiRange: { startColumn: 7 },
            },
          ],
        },
      },
    ]);
    yield* invoke("7003", [...teams, namedOption("name", "Blue")]);
    const edit = yield* invoke("7004", [
      resume,
      namedOption("tags", "red, gold"),
      namedOption("rename", "Navy"),
    ]);
    expect(edit).toContain("Navy");
    expect(replyContent(edit)).toContain('Tags ["red","gold"]');
    h.revoke();
    const denied = yield* invoke("7005", [{ ...savePreview, value: "7004" }]);
    expect(denied).toContain(selectionDenied);
    expect(denied).not.toMatch(/Blue|Navy|gold|Day Two/u);
    expect(h.queued).toHaveLength(1);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("rejects reversed hours and stages multiple intervals by runner name", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    const runners = [start[0]!, namedOption("group", "runners")];
    expect(
      yield* invoke("7000", [...runners, namedOption("name", "New"), namedOption("hours", "10-8")]),
    ).not.toContain("save_to_draft");
    expect(
      yield* invoke("7001", [
        ...runners,
        namedOption("name", "Mika"),
        namedOption("hours", "3-4,8-10"),
      ]),
    ).toContain("3–4, 8–10");
    yield* invoke("7002", [savePreview]);
    expect(h.queued).toMatchObject([
      {
        configuration: {
          runners: [
            {
              entryId: "original",
              hours: [
                { start: 3, end: 4 },
                { start: 8, end: 10 },
              ],
            },
          ],
        },
      },
    ]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("blocks revision save when later overlaps hide Blue and Sky", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("save");
    const reply = yield* invoke("7021", [namedOption("server", north)]);
    expect(h.queued).toEqual([]);
    expect(reply).toContain("Nothing was saved");
    expect(reply).toContain("shared cells");
    expect(reply).toContain("/dashboard/guilds/" + north + "/settings/sheet?sheetSection=teams");
  }).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
      ),
    ),
    Effect.provide(Layer.sync(Harness, () => makeHarness("overflow-teams", true, north, []))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("names shared cells at revision save", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("save");
    expect(yield* invoke("7020", [namedOption("server", north)])).toContain(
      "Blue and Sky share cells B8:B",
    );
    expect(h.queued).toHaveLength(1);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("shared-teams", true, north, []))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("rejects a recreated team tab with the same title", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    expect(
      yield* invoke("7001", [
        start[0]!,
        namedOption("group", "teams"),
        namedOption("name", "Green"),
        namedOption("tab", "Day Two"),
        namedOption("users", "C8:C"),
        namedOption("isv", "D8:D"),
      ]),
    ).toContain("save_to_draft:7001");
    h.tabId = 42;
    expect(yield* invoke("7002", [savePreview])).toContain("changed or expired");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const [group, name, other] of [
  ["teams", "Blue", "Sky"],
  ["runners", "Mika", "Kai"],
] as const) {
  it.effect("preserves unrelated " + group + " with duplicate IDs", () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      yield* invoke("7001", [
        start[0]!,
        namedOption("group", group),
        namedOption("name", name),
        namedOption("rename", "New"),
      ]);
      expect(yield* invoke("7002", [savePreview])).toContain("queued");
      expect(h.queued).toMatchObject([
        { configuration: { [group]: [{ name: "New" }, { name: other }] } },
      ]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("duplicate-entries", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const mode of ["many-unrelated", "many-related"] as const) {
  it.effect("protects team copy confirmation with " + mode + " warnings", () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      const preview = yield* invoke("7001", [
        start[0]!,
        namedOption("group", "teams"),
        namedOption("copy_from", "Blue"),
        namedOption("name", "Sky"),
      ]);
      if (mode === "many-related") {
        expect(preview).not.toContain("save_to_draft");
        expect(yield* invoke("7002", [savePreview])).toContain("start a new");
        expect(h.queued).toEqual([]);
      } else {
        expect(preview).toContain("Blue and Sky share cells");
        expect(preview).toContain("save_to_draft:7001");
        expect(yield* invoke("7002", [savePreview])).toContain("Blue and Sky share cells");
      }
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness(mode, true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const unnamedTeamsLayer = Layer.sync(Harness, () => makeHarness("unnamed-teams", true, north, []));
it.effect("labels unnamed teams by draft position in focused warnings without renaming them", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    const preview = yield* invoke("7001", [
      start[0]!,
      namedOption("group", "teams"),
      namedOption("name", "Blue"),
      namedOption("rename", "Sky"),
    ]);
    expect(preview).toContain("Unnamed team 2 and Sky share cells 'Day Two'!B8:B");
    expect(preview).not.toMatch(/Unnamed team 3|private-same-tab|private-other-tab/u);
    const receipt = yield* invoke("7002", [savePreview]);
    expect(receipt).toContain("Unnamed team 2 and Sky share cells");
    expect(h.queued).toMatchObject([
      {
        configuration: {
          teams: [
            { name: "Sky" },
            { entryId: "private-same-tab" },
            { entryId: "private-other-tab" },
          ],
        },
      },
    ]);
    expect(h.queued[0]).not.toHaveProperty("configuration.teams.1.name");
  }).pipe(Effect.provide(unnamedTeamsLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "blocks revision save when another team's tab is missing despite a complete overlap warning",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("save");
      h.additionalTabs = [];
      const reply = yield* invoke("7022", [namedOption("server", north)]);
      expect(reply).toContain("Spreadsheet bindings changed");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(unnamedTeamsLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("includes same-tab unnamed teams at revision save", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("save");
    const reply = yield* invoke("7020", [namedOption("server", north)]);
    expect(reply).toContain("Blue and Unnamed team 2 share cells B8:B");
    expect(reply).toContain("Live unchanged");
    expect(reply).toContain("/sheet review");
    expect(reply).not.toMatch(/Unnamed team 3|private-same-tab|private-other-tab/u);
    expect(h.queued).toHaveLength(1);
  }).pipe(Effect.provide(unnamedTeamsLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("reviews and stages literal team tags without interpreting reserved values", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    const options = [start[0]!, namedOption("group", "teams"), namedOption("name", "Blue")];
    const values = ["none", "range:A1", "red, gold"];
    const literal = namedOption("tags_json", JSON.stringify(values));
    for (const invalid of [
      [literal, namedOption("tags", "none")],
      [namedOption("tags_json", '["broken"')],
    ]) {
      expect(yield* invoke("7000", [...options, ...invalid])).not.toContain("save_to_draft");
    }
    yield* invoke("7003", [...options, namedOption("tags", "range:D8:D")]);
    const preview = yield* invoke("7001", [resume, literal]);
    expect(replyContent(preview)).toContain("Tags " + JSON.stringify(values));
    expect(preview).toContain("save_to_draft:7001");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([
      { configuration: { teams: [{ name: "Blue", tags: { kind: "constants", values } }] } },
    ]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const [option, unchanged, changed, invalid] of [
  ["tags", "red, red", "gold, red, gold, blue, red", "red,,red"],
  ["tags_json", '["red","red"]', '["gold","red","gold","blue","red"]', '["red","","red"]'],
] as const) {
  it.effect("previews and stages distinct team tags in first occurrence order with " + option, () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      const edit = (id: string, value: string) =>
        invoke(id, [
          start[0]!,
          namedOption("group", "teams"),
          namedOption("name", "Blue"),
          namedOption(option, value),
        ]);
      expect(yield* edit("6999", invalid)).not.toContain("save_to_draft");
      const same = yield* edit("7000", unchanged);
      expect(same).toContain("No changes");
      expect(same).not.toContain("save_to_draft");
      expect(yield* invoke("7010", [{ ...savePreview, value: "7000" }])).toContain("start a new");
      const preview = yield* edit("7001", changed);
      expect(replyContent(preview)).toContain('Tags ["gold","red","blue"]');
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
      expect(h.queued).toMatchObject([
        {
          configuration: {
            teams: [{ name: "Blue", tags: { kind: "constants", values: ["gold", "red", "blue"] } }],
          },
        },
      ]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("tagged-team", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const group of ["teams", "runners"] as const) {
  it.effect("starts Schedules without inherited filters from " + group, () =>
    Effect.gen(function* () {
      const { invoke, start, resume, h } = yield* editCommandHarness;
      const fields =
        group === "teams"
          ? [
              namedOption("tab", "Day Two"),
              namedOption("users", "B8:B"),
              namedOption("isv", "C8:C"),
            ]
          : [namedOption("hours", "8-10")];
      const initial = yield* invoke("7100", [
        start[0]!,
        namedOption("group", group),
        namedOption("name", "New"),
        ...fields,
      ]);
      expect(initial).toContain("save_to_draft:7100");
      const choices = yield* invoke("7101", [resume, start[1]!]);
      expect(choices).toContain("choice:1 · Room A · Day 2 · hours 'Day Two'!B8:B");
      expect(choices).toContain("choice:2 · Room A · Day 2 · hours Evening!B8:B");
      expect(choices).not.toContain("save_to_draft");
      expect(yield* invoke("7102", [resume, namedOption("tab", "Wrong")])).toContain("No match");
      expect(yield* invoke("7103", [resume, roomOption("Missing")])).toContain("No match");
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("multiple", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}
for (const grouped of [false, true]) {
  it.effect(
    "retains the selected schedule on " + (grouped ? "grouped" : "ungrouped") + " resume",
    () =>
      Effect.gen(function* () {
        const { invoke, start, resume, h } = yield* editCommandHarness;
        yield* invoke("7120", [
          start[0]!,
          ...(grouped ? [start[1]!] : []),
          roomOption("Room A"),
          dayOption(2),
          fillOption,
        ]);
        expect(yield* invoke("7121", [resume, proposal])).toContain("save_to_draft:7121");
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

const publicationServer = { type: Kind.String as const, name: "server", value: north };
it.effect("does not save an unchanged draft", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("save");
    expect(yield* invoke("9900", [publicationServer])).toContain("No pending changes");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("active", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);
const revisionLayer = (...revisionIds: string[]) =>
  Layer.sync(Harness, () => makeHarness("pending", true, north, undefined, longEntry, revisionIds));

for (const revisionId of ["release.1", "revision-" + "a".repeat(300), "release_2**@everyone**"]) {
  it.effect("copies the exact reviewed ID into activation for " + revisionId.slice(0, 12), () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("review");
      const review = yield* invoke("9901", [
        publicationServer,
        namedOption("revision_id", revisionId),
      ]);
      const content = replyContent(review);
      const command =
        /\/sheet review action:activate revision_id:(\S+) approval:(\d+) server:(\d+)/u.exec(
          content,
        );
      expect(command?.slice(1)).toEqual([revisionId, "9901", north]);
      expect(content).toContain("```\n" + command?.[0] + "\n```");
      expect(review).toContain('"allowed_mentions":{"parse":[]}');
      const result = yield* invoke("9902", [
        namedOption("revision_id", command![1]!),
        namedOption("approval", command![2]!),
        namedOption("server", command![3]!),
      ]);
      expect(result).toContain("activation queued");
      expect(h.queued).toMatchObject([{ workspaceId: north, revisionId }]);
    }).pipe(Effect.provide(revisionLayer(revisionId)), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const revisionId of [
  "x".repeat(2000),
  "release\n```@everyone",
  "name approval:fake",
  "rtl\u202eabc",
]) {
  it.effect("offers manual activation for an unsafe or oversized ID " + revisionId.length, () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("review");
      const options = [publicationServer, namedOption("revision_id", revisionId)];
      const content = replyContent(yield* invoke("9901", options));
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content).not.toContain(revisionId);
      expect(content).not.toContain("/sheet review action:activate revision_id:");
      expect(content).toContain("exact revision_id");
      expect(content).toContain("approval:9901");
      expect(content).toContain("server:" + north);
      expect(yield* invoke("9902", [...options, namedOption("approval", "9901")])).toContain(
        "activation queued",
      );
      expect(h.queued).toMatchObject([{ workspaceId: north, revisionId }]);
    }).pipe(Effect.provide(revisionLayer(revisionId)), Effect.provide(Unstorage.memoryLayer)),
  );
}

const reviewedRevision = [
  publicationServer,
  { type: Kind.String as const, name: "revision_id", value: "saved" },
];
const approval = [
  ...reviewedRevision,
  { type: Kind.String as const, name: "approval", value: "9901" },
];

it.effect(
  "rejects a different revision ID with an identical snapshot and the original approval",
  () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("review");
      const other = namedOption("revision_id", "other");
      expect(yield* invoke("9900", [publicationServer, other])).toContain("approval:9900");
      expect(yield* invoke("9901", reviewedRevision)).toContain("approval:9901");

      const substituted = approval.map((option) =>
        option.name === "revision_id" ? other : option,
      );
      const rejected = yield* invoke("9902", substituted);
      expect(replyContent(rejected)).toBe(
        `Review changed or expired. Run /sheet review server:${north} revision_id:other again.`,
      );
      expect(requests).toEqual([]);
      expect(h.queued).toEqual([]);

      expect(yield* invoke("9903", approval)).toContain("activation queued");
      expect(h.queued).toEqual([
        {
          workspaceId: north,
          revisionId: "saved",
          expectedDraftVersion: 4,
          expectedBaselineDigest: null,
        },
      ]);
    }).pipe(Effect.provide(revisionLayer("saved", "other")), Effect.provide(Unstorage.memoryLayer)),
);

for (const scenario of [
  "success",
  "expired",
  "stale",
  "revoked",
  "changed tab",
  "unverified",
  "wrong caller",
  "wrong channel",
] as const) {
  it.effect("privately activates only the reviewed snapshot · " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("review");
      const review = yield* invoke("9901", reviewedRevision);
      expect(review).toContain("approval:9901");
      expect(review).toContain("next-sheet");
      expect(h.queued).toEqual([]);
      if (scenario === "expired") yield* TestClock.adjust("6 minutes");
      if (scenario === "stale") h.advanceDraft();
      if (scenario === "revoked") h.revoke();
      if (scenario === "changed tab") h.tabId = 9;
      if (scenario === "unverified") h.unverified = true;
      const scope = scenario === "wrong caller" ? "caller" : "original";
      const result = yield* invoke(
        "9902",
        approval,
        scenario === "wrong channel" ? "channel" : scope,
      );
      if (scenario === "success") {
        expect(result).toContain("activation queued");
        expect(h.queued).toEqual([
          {
            workspaceId: north,
            revisionId: "saved",
            expectedDraftVersion: 4,
            expectedBaselineDigest: null,
          },
        ]);
        expect(requests).toEqual([
          { workspaceId: north, spreadsheetId: "next-sheet", readPolicy: "fresh" },
        ]);
        expect(yield* invoke("9903", approval)).toContain("expired");
        expect(h.queued).toHaveLength(1);
      } else {
        expect(result).toMatch(/expired|access that selection|bindings changed|unverified/);
        expect(result).not.toContain("next-sheet");
        expect(h.queued).toEqual([]);
      }
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("rejects a different saved snapshot before issuing approval", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("review");
    const result = yield* invoke("9910", [
      publicationServer,
      { type: Kind.String, name: "revision_id", value: "r1" },
    ]);
    expect(result).toContain("stale");
    expect(result).not.toContain("approval:");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

for (const scenario of ["unverified", "changed tab", "lost access"] as const) {
  it.effect("blocks a revision save after " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, h, started, release, requests } = yield* sheetCommandHarness("save");
      h.unverified = scenario === "unverified";
      if (scenario === "changed tab") h.tabId = 9;
      h.blockNextSubmission = true;
      const saving = yield* invoke("9911", [publicationServer]).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      if (scenario === "lost access") h.revoke();
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(saving);
      expect(result).toMatch(/access that selection|unverified|bindings changed/);
      expect(result).not.toContain("next-sheet");
      expect(requests).toEqual([
        { workspaceId: north, spreadsheetId: "next-sheet", readPolicy: "fresh" },
      ]);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("expires approval while the activation check is running", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release } = yield* sheetCommandHarness("review");
    expect(yield* invoke("9901", reviewedRevision)).toContain("approval:9901");
    h.blockNextSubmission = true;
    yield* TestClock.adjust("295 seconds");
    const running = yield* invoke("9902", approval).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("10 seconds");
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(running)).toContain("expired");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

const mika = { name: "Mika", entryId: "mika-id", hours: [{ start: 8, end: 10 }] };
const kai = { name: "Kai", entryId: "kai-id", hours: [{ start: 12, end: 14 }] };
const distinctLayer = Layer.sync(Harness, () => makeHarness("distinct-entries", true, north));
const namedAction = (group: string, name: string, field: string) => [
  namedOption("group", group),
  namedOption("name", name),
  namedOption("field", field),
];

for (const [field, name, anchor] of [
  ["before", "Kai", "Mika"],
  ["after", "Mika", "Kai"],
  ["remove", "Mika", undefined],
] as const) {
  it.effect("reviews runner " + field + " privately and stages once", () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      const options = [
        start[0]!,
        ...namedAction("runners", name, field),
        ...(anchor ? [namedOption("range", anchor)] : []),
      ];
      const review = yield* invoke("7001", options);
      expect(review).toContain(anchor ? "Kai → Mika" : "Mika · Schedule Hours 8–10");
      if (!anchor)
        expect(review).toContain(
          "Spreadsheet data remains unchanged. Other runners keep their hours.",
        );
      expect(review).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
      expect(h.queued).toMatchObject([
        {
          expectedDraftVersion: 4,
          configuration: { runners: anchor ? [kai, mika] : [kai] },
        },
      ]);
    }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("reviews lost team mappings, cancels and checks access again on removal", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    const options = [
      start[0]!,
      namedOption("group", "teams"),
      namedOption("name", "Blue"),
      namedOption("field", "remove"),
    ];
    const review = yield* invoke("7001", options);
    for (const detail of [
      "Remove: Blue",
      "Users",
      "ISV",
      "B8:B",
      "Spreadsheet data remains unchanged",
      "save_to_draft:7001",
    ])
      expect(review).toContain(detail);
    yield* invoke("7002", [{ type: Kind.Boolean, name: "cancel", value: true }]);
    expect(yield* invoke("7003", [savePreview])).toContain("start a new");
    yield* invoke("7004", options);
    h.revoke();
    const denied = yield* invoke("7005", [{ ...savePreview, value: "7004" }]);
    expect(denied).toContain(selectionDenied);
    expect(denied).not.toMatch(/Blue|B8:B|Day Two/u);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("reviews a team rename and move together without changing mappings", () =>
  Effect.gen(function* () {
    const { invoke, start, h, resume } = yield* editCommandHarness;
    const options = [
      start[0]!,
      namedOption("group", "teams"),
      namedOption("name", "Blue"),
      namedOption("field", "after"),
    ];
    expect(yield* invoke("7000", [...options, namedOption("range", "Blue")])).not.toContain(
      "save_to_draft",
    );
    const review = yield* invoke("7001", [
      resume,
      namedOption("range", "Sky"),
      namedOption("rename", "Navy"),
    ]);
    expect(review).toContain("Sky → Navy");
    yield* invoke("7002", [savePreview]);
    expect(h.queued).toMatchObject([
      {
        configuration: {
          teams: [
            { ...team, name: "Sky", entryId: "sky" },
            { ...team, name: "Navy" },
          ],
        },
      },
    ]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("shared-teams", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("previews a retained runner edit and team removal together before one private save", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    const edit = [
      start[0]!,
      namedOption("group", "runners"),
      namedOption("name", "Kai"),
      namedOption("hours", "16-18"),
    ];
    const remove = [resume, ...namedAction("teams", "Blue", "remove")];
    yield* invoke("6998", edit);
    const preview = yield* invoke("6999", remove);
    for (const detail of [
      "Proposed: Kai · Schedule Hours 16–18",
      "Remove: Blue",
      "B8:B",
      "Spreadsheet data remains unchanged",
      "save_to_draft:6999",
    ])
      expect(preview).toContain(detail);
    expect(yield* invoke("7010", [{ type: Kind.Boolean, name: "cancel", value: true }])).toContain(
      "Cancelled",
    );
    expect(h.queued).toEqual([]);
    yield* invoke("7000", edit);
    expect(yield* invoke("7001", remove)).toContain("save_to_draft:7001");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([
      {
        expectedDraftVersion: 4,
        configuration: {
          teams: [{ ...team, name: "Sky", entryId: "sky" }],
          runners: [mika, { ...kai, hours: [{ start: 16, end: 18 }] }],
        },
      },
    ]);
  }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("keeps a private edit after rejecting removal of that same runner", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    yield* invoke("6999", [
      start[0]!,
      namedOption("group", "runners"),
      namedOption("name", "Kai"),
      namedOption("rename", "Kay"),
      namedOption("hours", "16-18"),
    ]);
    const conflict = yield* invoke("7000", [resume, namedOption("field", "remove")]);
    expect(conflict).not.toContain("save_to_draft");
    expect(conflict).toContain("same entry");
    const preview = yield* invoke("7001", [
      resume,
      namedOption("name", "Mika"),
      namedOption("field", "remove"),
    ]);
    expect(preview).toContain("Proposed: Kay · Schedule Hours 16–18");
    expect(preview).toContain(
      "Spreadsheet data remains unchanged. Runners outside these changes keep their hours.",
    );
    expect(preview).not.toContain("Other runners keep their hours.");
    expect(preview).toContain("Remove: Mika");
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([
      { configuration: { runners: [{ ...kai, name: "Kay", hours: [{ start: 16, end: 18 }] }] } },
    ]);
  }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("retains Blue's tag edit when a private runner removal is saved", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    const edit = yield* invoke("7000", [
      start[0]!,
      namedOption("group", "teams"),
      namedOption("name", "Blue"),
      namedOption("tags", "red"),
    ]);
    expect(replyContent(edit)).toContain('Tags ["red"]');
    const combined = replyContent(
      yield* invoke("7001", [resume, ...namedAction("runners", "Kai", "remove")]),
    );
    expect(combined).toMatch(/Proposed: Blue.*Tags \["red"\]/u);
    expect(combined).toContain("Remove: Kai · Schedule Hours 12–14");
    expect(combined).toContain("save_to_draft:7001");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([
      {
        expectedDraftVersion: 4,
        configuration: {
          teams: [
            { ...team, name: "Blue", tags: { kind: "constants", values: ["red"] } },
            { ...team, name: "Sky", entryId: "sky" },
          ],
          runners: [mika],
        },
      },
    ]);
  }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const direction of ["before", "after"]) {
  for (const [group, typo, anchor, creation] of [
    ["runners", "Mikaa", "Kai", [namedOption("hours", "8-10")]],
    [
      "teams",
      "Bluee",
      "Sky",
      [namedOption("tab", "Day Two"), namedOption("users", "C8:C"), namedOption("isv", "D8:D")],
    ],
  ] as const) {
    it.effect(`rejects a missing source in ${group} moves ${direction} an existing entry`, () =>
      Effect.gen(function* () {
        const { invoke, start, h } = yield* editCommandHarness;
        const preview = yield* invoke("7001", [
          start[0]!,
          ...namedAction(group, typo, direction),
          namedOption("range", anchor),
          ...creation,
        ]);
        expect(preview).toContain("existing");
        expect(preview).not.toContain("save_to_draft");
        expect(yield* invoke("7002", [savePreview])).toContain("start a new");
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}

for (const [group, source, anchor, direction, order] of [
  ["teams", "Blue", "Blue", "after", "Blue → New → Sky"],
  ["runners", "Mika", "Kai", "before", "Mika → New → Kai"],
] as const) {
  it.effect(
    `places an explicit copy in ${group} ${direction} ${anchor} without moving its source`,
    () =>
      Effect.gen(function* () {
        const { invoke, start, h } = yield* editCommandHarness;
        const preview = yield* invoke("7001", [
          start[0]!,
          ...namedAction(group, "New", direction),
          namedOption("copy_from", source),
          namedOption("range", anchor),
        ]);
        expect(preview).toContain("Resulting order: " + order);
        expect(preview).toContain("save_to_draft:7001");
        expect(preview).toContain(
          group === "teams" ? "Blue and New share cells" : "Proposed: New · Schedule Hours 8–10",
        );
        expect(h.queued).toEqual([]);
        const receipt = yield* invoke("7002", [savePreview]);
        expect(receipt).toContain("Save to draft queued");
        if (group === "teams") expect(receipt).toContain("Blue and New share cells");
        const original = group === "teams" ? { ...team, name: "Blue" } : mika;
        const other = group === "teams" ? { ...team, name: "Sky", entryId: "sky" } : kai;
        expect(h.queued).toMatchObject([
          {
            expectedDraftVersion: 4,
            configuration: {
              [group]: [
                original,
                { ...original, name: "New", entryId: expect.stringMatching(/^[0-9a-f-]{36}$/iu) },
                other,
              ],
            },
          },
        ]);
      }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const [mode, source, action] of [
  ["distinct-entries", "Missing", "before"],
  ["ambiguous-runners", "Mika", "after"],
  ["distinct-entries", "Mika", "remove"],
] as const) {
  it.effect(`rejects invalid copy from ${source} with ${action}`, () =>
    Effect.gen(function* () {
      const { invoke, start, h } = yield* editCommandHarness;
      const preview = yield* invoke("7001", [
        start[0]!,
        ...namedAction("runners", "New", action),
        namedOption("copy_from", source),
        ...(action === "remove" ? [] : [namedOption("range", "Kai")]),
      ]);
      expect(preview).not.toContain("save_to_draft");
      expect(yield* invoke("7002", [savePreview])).toContain("start a new");
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness(mode, true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const group of ["teams", "runners"] as const) {
  for (const deferredName of [false, true]) {
    it.effect(
      `keeps a pending runner removal when resuming to edit ${group} with the name supplied ${deferredName ? "later" : "immediately"}`,
      () =>
        Effect.gen(function* () {
          const { invoke, start, resume, h } = yield* editCommandHarness;
          const remove = [start[0]!, ...namedAction("runners", "Kai", "remove")];
          const name = namedOption("name", group === "teams" ? "Blue" : "Mika");
          const changes =
            group === "teams"
              ? [resume, namedOption("group", "teams"), namedOption("tags", "red")]
              : [resume, namedOption("hours", "16-18")];
          const edit = [...changes, name];
          if (!deferredName) {
            expect(yield* invoke("6997", remove)).toContain("Remove: Kai");
            const conflict = yield* invoke("6998", [
              resume,
              namedOption("name", "Kai"),
              namedOption("hours", "16-18"),
            ]);
            expect(conflict).toContain("same entry");
            expect(conflict).not.toContain("save_to_draft");
            expect(yield* invoke("6999", edit)).toContain("Remove: Kai");
            expect(
              yield* invoke("7010", [{ type: Kind.Boolean, name: "cancel", value: true }]),
            ).toContain("Cancelled");
            expect(h.queued).toEqual([]);
          }
          yield* invoke("7000", remove);
          if (deferredName) {
            const prompt = yield* invoke("7011", changes);
            expect(prompt).toContain("Choose name");
            expect(prompt).not.toContain("save_to_draft");
          }
          const preview = replyContent(yield* invoke("7001", deferredName ? [resume, name] : edit));
          expect(preview).toContain("Remove: Kai · Schedule Hours 12–14");
          expect(preview).toContain("save_to_draft:7001");
          if (group === "teams") expect(preview).toMatch(/Proposed: Blue.*Tags \["red"\]/u);
          else expect(preview).toContain("Proposed: Mika · Schedule Hours 16–18");
          expect(h.queued).toEqual([]);
          expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
          expect(h.queued).toMatchObject([
            {
              expectedDraftVersion: 4,
              configuration: {
                teams: [
                  {
                    ...team,
                    name: "Blue",
                    tags: group === "teams" ? { kind: "constants", values: ["red"] } : team.tags,
                  },
                  { ...team, name: "Sky", entryId: "sky" },
                ],
                runners: [group === "teams" ? mika : { ...mika, hours: [{ start: 16, end: 18 }] }],
              },
            },
          ]);
        }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}

it.effect("corrects a removal target by name and rejects a stale combined save", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h } = yield* editCommandHarness;
    expect(
      yield* invoke("6999", [start[0]!, ...namedAction("runners", "Kaii", "remove")]),
    ).not.toContain("save_to_draft");
    expect(yield* invoke("7000", [resume, namedOption("name", "Kai")])).toContain("Remove: Kai");
    const preview = yield* invoke("7001", [
      resume,
      namedOption("name", "Mika"),
      namedOption("hours", "16-18"),
    ]);
    expect(preview).toContain("Remove: Kai");
    expect(preview).toContain("Proposed: Mika · Schedule Hours 16–18");
    expect(preview).toContain("save_to_draft:7001");
    h.advanceDraft();
    const refreshed = yield* invoke("7002", [savePreview]);
    expect(refreshed).toContain("changed or expired");
    expect(refreshed).toContain("Remove: Kai");
    expect(refreshed).toContain("Proposed: Mika · Schedule Hours 16–18");
    expect(refreshed).toContain("apply_all approval:7002");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(distinctLayer), Effect.provide(Unstorage.memoryLayer)),
);

const isolated = { ...proposal, value: "'Day Two'!D8:D" };
const applyNow = { ...savePreview, name: "approval" };
const checkActivationResult = Effect.fnUntraced(function* (
  outcome: string,
  result: string,
  revisionId: string,
  invoke: Effect.Success<typeof editCommandHarness>["invoke"],
  h: ReturnType<typeof makeHarness>,
) {
  if (outcome === "success" || outcome === "renamed") {
    if (outcome === "renamed") expect(result).toContain("Tab renamed");
    expect(result).toContain("Now live");
    expect(result).toContain(revisionId);
    expect(result).toContain(isolated.value);
  } else if (outcome === "revoked") {
    expect(result).not.toContain(revisionId);
    expect(result).not.toContain("r1");
    expect(result).toContain(selectionDenied);
  } else if (outcome === "unknown" || outcome === "external") {
    expect(result).toContain("Request #7003");
    expect(result).toContain("/requests");
    expect(result).not.toContain("/sheet review action:activate");
  } else {
    expect(result).toContain("Previous live revision: r1");
    expect(result).toContain("View changes");
    expect(result).toContain(
      "/sheet review action:activate revision_id:" + revisionId + " approval:7003",
    );
    const retry = [
      { ...applyNow, value: "7003" },
      { ...applyNow, name: "server", value: north },
      { ...applyNow, name: "revision_id", value: revisionId },
    ];
    if (outcome === "retry-missing") {
      h.tabId = 1;
      expect(yield* invoke("7005", retry)).toContain("bindings changed");
      h.tabId = 0;
      expect(yield* invoke("7006", retry)).toContain("expired");
      expect(h.queued).toHaveLength(3);
      return;
    }
    if (outcome === "retry-changed") {
      h.rowCount++;
      expect(yield* invoke("7005", retry)).toContain("Spreadsheet changed");
      h.rowCount--;
      expect(yield* invoke("7006", retry)).toContain("expired");
      expect(h.queued).toHaveLength(3);
      return;
    }
    expect(yield* invoke("7005", retry)).toContain("activation queued");
    expect(h.queued.slice(3)).toEqual([
      { workspaceId: north, expectedDraftVersion: 5, revisionId, expectedBaselineDigest: null },
    ]);
  }
});

it.effect("offers Apply now privately for a checked isolated correction", () =>
  Effect.gen(function* () {
    const { invoke, resume, h } = yield* editCommandHarness;
    const preview = yield* invoke("7001", [resume, fillOption, isolated]);
    expect(preview).toContain("Proposed: 'Day Two'!D8:D");
    expect(preview).toContain("Checks passed");
    expect(preview).toContain("/sheet review action:apply_now approval:7001");
    expect(h.queued).toEqual([]);
    yield* TestClock.adjust("5 minutes");
    expect(yield* invoke("7002", [applyNow], "original", "apply_now")).toContain("expired");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("live-only", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

for (const outcome of [
  "success",
  "failed",
  "missing-tab",
  "retry-changed",
  "retry-missing",
  "external",
  "access-lost",
  "unknown",
  "revoked",
  "changed",
  "renamed",
  "pending",
]) {
  it.effect("Apply now handles " + outcome, () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      const preview = yield* invoke("7001", [resume, fillOption, isolated]);
      if (outcome === "pending") {
        expect(preview).not.toContain("apply_now");
      } else expect(preview).toContain("apply_now");
      h.simulation.activation = outcome;
      for (const scope of ["channel", "caller"] as const)
        expect(yield* invoke("7002", [applyNow], scope, "apply_now")).toContain("expired");
      if (outcome === "changed") h.advanceDraft();
      if (outcome === "renamed") h.tabName = "Other";
      const result = yield* invoke("7003", [applyNow], "original", "apply_now");
      if (["changed", "pending"].includes(outcome)) {
        expect(result).toContain("expired");
        h.tabName = "Day Two";
        expect(yield* invoke("7004", [applyNow], "original", "apply_now")).toContain("expired");
        expect(h.queued).toEqual([]);
        return;
      }
      const revisionId = h.getRevision();
      expect(revisionId).toBeDefined();
      if (outcome === "missing-tab" || outcome === "access-lost") {
        expect(h.queued).toHaveLength(2);
        expect(result).not.toContain("/sheet review action:activate");
        if (outcome === "access-lost") {
          expect(result).not.toContain(revisionId);
          expect(result).toContain(selectionDenied);
        } else {
          expect(result).toContain("Saved revision " + revisionId);
          expect(result).toContain("Previous live revision: r1");
          expect(result).toContain("View changes");
        }
        return;
      }
      expect(h.queued).toMatchObject([
        {
          expectedDraftVersion: 4,
          configuration: { schedules: [{ fillRange: { startColumn: 3, endColumn: 4 } }] },
        },
        { expectedDraftVersion: 5, revisionId },
        { expectedDraftVersion: 5, revisionId, expectedBaselineDigest: null },
      ]);
      expect(yield* invoke("7004", [applyNow], "original", "apply_now")).toContain("expired");
      expect(h.queued).toHaveLength(3);
      yield* checkActivationResult(outcome, result, revisionId!, invoke, h);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () =>
          makeHarness(outcome === "pending" ? "correction" : "live-only", true, north),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const isolatedLayer = Layer.sync(Harness, () => makeHarness("live-only", true, north));
it.effect("keeps a stale isolated proposal for shared review without granting Apply now", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    const preview = yield* invoke("7001", [resume, fillOption, isolated]);
    expect(preview).toContain("apply_now approval:7001");
    expect(preview).not.toContain("apply_all");
    h.simulation.concurrent = true;
    h.advanceDraft();
    const refreshed = yield* invoke("7002", [applyNow], "original", "apply_now");
    expect(refreshed).toContain("Proposed: " + isolated.value);
    expect(refreshed).toContain("users.userNotes");
    expect(refreshed).toContain("apply_all approval:7002");
    expect(refreshed).not.toContain("apply_now");
    expect(
      yield* invoke("7003", [{ ...applyNow, value: "7002" }], "original", "apply_now"),
    ).toContain("expired");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("waits for both isolated writes to replicate without repeating them", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    yield* invoke("7001", [resume, fillOption, isolated]);
    h.staging.versions = [4, 4, 5];
    h.revisionReplica.missingReads = 2;
    const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
      Effect.forkChild,
    );
    yield* TestClock.adjust("3 seconds");
    expect(yield* Fiber.join(applying)).toContain("Now live");
    expect(h.queued).toHaveLength(3);
    expect(h.revisionReplica.reads).toBe(3);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("invalidates Apply now after a final tab mismatch even when the tabs revert", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    expect(yield* invoke("7001", [resume, fillOption, isolated])).toContain(
      "apply_now approval:7001",
    );
    h.resizeAtSubmission = h.metadata.submissions + 2;
    expect(yield* invoke("7002", [applyNow], "original", "apply_now")).toContain("expired");
    expect(h.metadata.submissions).toBe(h.resizeAtSubmission);
    expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const [group, options, detail] of [
  [
    "event",
    [namedOption("time_zone", "UTC"), namedOption("local_start", "1970-01-02 00:00")],
    "1440 minutes later",
  ],
  [
    "runner",
    [namedOption("group", "runners"), namedOption("name", "Kai"), namedOption("hours", "8-10")],
    "Proposed: Kai",
  ],
] as const) {
  for (const scenario of ["fails", "stalls", "stalls during access loss"]) {
    it.effect("keeps the " + group + " preview private when optional metadata " + scenario, () =>
      Effect.gen(function* () {
        const { invoke, h, start, started } = yield* editCommandHarness;
        h.metadataFailure = scenario === "fails";
        h.blockNextSubmission = !h.metadataFailure;
        const pending = yield* invoke("7001", [start[0]!, ...options]).pipe(Effect.forkChild);
        if (!h.metadataFailure) {
          yield* Deferred.await(started);
          yield* TestClock.adjust("4999 millis");
          expect(pending.pollUnsafe()).toBeUndefined();
          if (scenario === "stalls during access loss") h.revoke();
          yield* TestClock.adjust("1 millis");
          expect(pending.pollUnsafe()).toBeDefined();
        }
        const preview = yield* Fiber.join(pending);
        expect(preview).not.toMatch(/apply_now|private provider failure/);
        expect(h.queued).toEqual([]);
        if (scenario === "stalls during access loss") {
          expect(preview).toContain(selectionDenied);
          expect(preview).not.toContain(detail);
          expect(preview).not.toContain("save_to_draft");
          return;
        }
        expect(preview).toContain(detail);
        expect(preview).toContain("temporarily unavailable");
        expect(preview).toContain("save_to_draft:7001");
        expect(yield* invoke("7002", [applyNow], "original", "apply_now")).toContain("expired");
        expect(h.queued).toEqual([]);
        expect(yield* invoke("7003", [savePreview])).toContain("Save to draft queued");
        expect(h.queued).toHaveLength(1);
      }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}

it.effect("does not offer a range preview when mandatory metadata fails", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    h.metadataFailure = true;
    const preview = yield* invoke("7001", [resume, fillOption, isolated]);
    expect(preview).toContain("temporarily unavailable");
    expect(preview).not.toMatch(
      /sharing|apply_now|save_to_draft|Proposed:|private provider failure/,
    );
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const denial of ["workspace", "spreadsheet"]) {
  it.effect("fails closed on " + denial + " denial during optional metadata lookup", () =>
    Effect.gen(function* () {
      const { invoke, h, start } = yield* editCommandHarness;
      h.metadataDenial = denial;
      const result = yield* invoke("7001", [
        start[0]!,
        namedOption("group", "runners"),
        namedOption("name", "Kai"),
        namedOption("hours", "8-10"),
      ]);
      expect(result).toContain(denial === "workspace" ? selectionDenied : "Google Sheets sharing");
      expect(result).not.toMatch(/Kai|apply_now|save_to_draft|private details/);
      expect(yield* invoke("7002", [savePreview])).toContain("start a new");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("retains only the private proposal after a final verification outage", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    expect(yield* invoke("7001", [resume, fillOption, isolated])).toContain(
      "apply_now approval:7001",
    );
    h.failAtSubmission = h.metadata.submissions + 2;
    const stopped = yield* invoke("7002", [applyNow], "original", "apply_now");
    expect(stopped).toContain("temporarily unavailable");
    expect(stopped).toContain("resume:true");
    expect(stopped).not.toContain("private provider failure");
    expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
    expect(yield* invoke("7004", [savePreview])).toContain("start a new");
    for (const scope of ["caller", "channel"] as const)
      expect(yield* invoke("7005", [resume], scope)).not.toContain(isolated.value);
    const refreshed = yield* invoke("7006", [resume]);
    expect(refreshed).toContain("Proposed: " + isolated.value);
    expect(refreshed).toContain("apply_now approval:7006");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const change of ["cancel", "replace", "revoke"]) {
  it.effect("respects " + change + " during a final verification outage", () =>
    Effect.gen(function* () {
      const { invoke, h, resume, started, release } = yield* editCommandHarness;
      yield* invoke("7001", [resume, fillOption, isolated]);
      h.blockAtSubmission = h.metadata.submissions + 2;
      h.failAtSubmission = h.blockAtSubmission;
      const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      const replacement = { ...isolated, value: "'Day Two'!E8:E" };
      if (change === "cancel")
        expect(yield* invoke("7003", [{ ...resume, name: "cancel" }])).toContain("Cancelled");
      if (change === "replace")
        expect(yield* invoke("7003", [resume, replacement])).toContain("apply_now approval:7003");
      if (change === "revoke") h.revoke();
      yield* Deferred.succeed(release, undefined);
      const stopped = yield* Fiber.join(applying);
      expect(stopped).not.toContain(isolated.value);
      expect(stopped).not.toContain("resume:true");
      const next = yield* invoke("7004", [resume]);
      expect(next).not.toContain(isolated.value);
      if (change === "replace") expect(next).toContain(replacement.value);
      if (change === "cancel") expect(next).toContain("start a new");
      if (change === "revoke") expect(stopped).toContain(selectionDenied);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

const eventCorrection = [
  namedOption("time_zone", "UTC"),
  namedOption("local_start", "1970-01-02 00:00"),
];
it.effect(
  "resumes a competing draft discovered during initial correction metadata as shared review",
  () =>
    Effect.gen(function* () {
      const { invoke, h, start, started, release, resume } = yield* editCommandHarness;
      h.blockNextSubmission = true;
      const pending = yield* invoke("7001", [start[0]!, ...eventCorrection]).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      h.simulation.concurrent = true;
      h.advanceDraft();
      yield* Deferred.succeed(release, undefined);
      const stopped = yield* Fiber.join(pending);
      expect(stopped).toContain("resume:true");
      expect(stopped).not.toMatch(/apply_now|save_to_draft/);
      expect(yield* invoke("7002", [applyNow], "original", "apply_now")).toContain("expired");
      expect(yield* invoke("7003", [savePreview])).toContain("start a new");
      const shared = yield* invoke("7004", [resume]);
      expect(shared).toContain("1440 minutes later");
      expect(shared).toContain("users.userNotes");
      expect(shared).toContain("apply_all approval:7004");
      expect(shared).not.toContain("apply_now");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const revoke of [false, true]) {
  it.effect(
    "bounds initial correction verification with access " + (revoke ? "lost" : "retained"),
    () =>
      Effect.gen(function* () {
        const { invoke, h, start, started, release } = yield* editCommandHarness;
        h.blockNextSubmission = true;
        const pending = yield* invoke("7001", [start[0]!, ...eventCorrection]).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        h.simulation.readsUntilStall = 1;
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust("4999 millis");
        expect(h.simulation.stalled).toBe(true);
        expect(pending.pollUnsafe()).toBeUndefined();
        if (revoke) h.revoke();
        yield* TestClock.adjust("1 millis");
        expect(pending.pollUnsafe()).toBeDefined();
        const preview = yield* Fiber.join(pending);
        expect(preview).not.toContain("apply_now");
        if (revoke) {
          expect(preview).toContain(selectionDenied);
          expect(preview).not.toMatch(/1440 minutes|save_to_draft|resume:true/);
          h.restoreAccess();
        } else {
          expect(preview).toContain("save_to_draft:7001");
        }
        expect(yield* invoke("7002", [applyNow], "original", "apply_now")).toContain("expired");
        expect(h.queued).toEqual([]);
        if (!revoke) expect(yield* invoke("7003", [savePreview])).toContain("Save to draft queued");
      }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const failure of ["tab change", "metadata outage"]) {
  it.effect("keeps the original deadline after an early Apply now " + failure, () =>
    Effect.gen(function* () {
      const { invoke, h, start, resume } = yield* editCommandHarness;
      expect(yield* invoke("7001", [start[0]!, ...eventCorrection])).toContain(
        "apply_now approval:7001",
      );
      yield* TestClock.adjust("299 seconds");
      if (failure === "tab change") h.resizeAtSubmission = h.metadata.submissions + 1;
      else h.failAtSubmission = h.metadata.submissions + 1;
      const stopped = yield* invoke("7002", [applyNow], "original", "apply_now");
      expect(stopped).toContain("resume:true");
      expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
      expect(yield* invoke("7004", [savePreview])).toContain("start a new");
      yield* TestClock.adjust("1 second");
      const expired = yield* invoke("7005", [resume]);
      expect(expired).toContain("start a new");
      expect(expired).not.toContain("1440 minutes");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const change of ["cancel", "replace", "expire"]) {
  it.effect("does not offer recovery after " + change + " during an early Apply now recheck", () =>
    Effect.gen(function* () {
      const { invoke, h, start, resume, started, release } = yield* editCommandHarness;
      expect(yield* invoke("7001", [start[0]!, ...eventCorrection])).toContain(
        "apply_now approval:7001",
      );
      if (change === "expire") yield* TestClock.adjust("299 seconds");
      h.blockAtSubmission = h.metadata.submissions + 1;
      h.failAtSubmission = h.blockAtSubmission;
      const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      if (change === "cancel")
        expect(yield* invoke("7003", [{ ...resume, name: "cancel" }])).toContain("Cancelled");
      if (change === "replace")
        expect(yield* invoke("7003", [...start, fillOption, isolated])).toContain(
          "apply_now approval:7003",
        );
      if (change === "expire") yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(release, undefined);
      const stopped = yield* Fiber.join(applying);
      expect(stopped).toContain("expired");
      expect(stopped).not.toContain("resume:true");
      const next = yield* invoke("7004", [resume]);
      if (change === "replace") expect(next).toContain(isolated.value);
      else expect(next).toContain("start a new");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

const pendingCorrection = Effect.fnUntraced(function* () {
  const session = yield* editCommandHarness;
  const { h, invoke, resume, started } = session;
  expect(yield* invoke("7001", [resume, fillOption, isolated])).toContain(
    "apply_now approval:7001",
  );
  yield* TestClock.adjust("299 seconds");
  h.blockNextSubmission = true;
  const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
    Effect.forkChild,
  );
  yield* Deferred.await(started);
  h.changeBaseline();
  return { ...session, applying };
});

for (const recovery of ["resume", "deadline"]) {
  it.effect("clears approval on mid-read configuration change before " + recovery, () =>
    Effect.gen(function* () {
      const { h, invoke, resume, release, applying } = yield* pendingCorrection();
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(applying)).toContain("resume:true");
      h.changeBaseline(null);
      expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
      expect(yield* invoke("7004", [savePreview])).toContain("start a new");
      if (recovery === "deadline") yield* TestClock.adjust("1 second");
      const next = yield* invoke("7005", [resume]);
      if (recovery === "resume") {
        expect(next).toContain(isolated.value);
        expect(next).toContain("apply_now approval:7005");
      } else expect(next).toContain("start a new");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const race of ["cancel", "replace", "expiry", "access loss"]) {
  it.effect("respects " + race + " after mid-read configuration change", () =>
    Effect.gen(function* () {
      const { h, invoke, resume, release, applying } = yield* pendingCorrection();
      const replacement = { ...isolated, value: "'Day Two'!E8:E" };
      if (race === "cancel")
        expect(yield* invoke("7003", [{ ...resume, name: "cancel" }])).toContain("Cancelled");
      if (race === "replace")
        expect(yield* invoke("7003", [resume, replacement])).toContain("apply_now approval:7003");
      if (race === "expiry") yield* TestClock.adjust("1 second");
      if (race === "access loss") h.revoke();
      yield* Deferred.succeed(release, undefined);
      const stopped = yield* Fiber.join(applying);
      expect(stopped).not.toContain("resume:true");
      expect(stopped).not.toContain(isolated.value);
      if (race === "access loss") expect(stopped).toContain(selectionDenied);
      const next = yield* invoke("7004", [resume]);
      if (race === "replace") expect(next).toContain(replacement.value);
      else expect(next).not.toContain(isolated.value);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rejects replay after mandatory metadata recovers during Apply now", () =>
  Effect.gen(function* () {
    const { h, invoke, resume } = yield* editCommandHarness;
    yield* invoke("7001", [resume, fillOption, isolated]);
    h.metadataFailure = true;
    expect(yield* invoke("7002", [applyNow], "original", "apply_now")).not.toContain(
      isolated.value,
    );
    h.metadataFailure = false;
    expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
    expect(yield* invoke("7004", [resume])).toContain(isolated.value);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

const failedCorrection = Effect.fnUntraced(function* () {
  const session = yield* editCommandHarness;
  const { h, invoke, resume } = session;
  h.simulation.activation = "failed";
  yield* invoke("7001", [resume, fillOption, isolated]);
  const failed = yield* invoke("7003", [applyNow], "original", "apply_now");
  const revisionId = h.getRevision()!;
  expect(failed).toContain(
    "/sheet review action:activate revision_id:" + revisionId + " approval:7003",
  );
  const review = [publicationServer, namedOption("revision_id", revisionId)];
  return { ...session, revisionId, review, retry: [...review, namedOption("approval", "7003")] };
});

for (const loss of ["before", "during", "metadata"]) {
  it.effect("expires the activation retry on access loss " + loss + " verification", () =>
    Effect.gen(function* () {
      const { invoke, h, started, release, retry, revisionId } = yield* failedCorrection();
      if (loss === "before") h.revoke();
      if (loss === "metadata") h.metadataDenial = "workspace";
      if (loss === "during") h.blockNextSubmission = true;
      const pending = yield* invoke("7010", retry).pipe(Effect.forkChild);
      if (loss === "during") {
        yield* Deferred.await(started);
        h.revoke();
        yield* Deferred.succeed(release, undefined);
      }
      const denied = yield* Fiber.join(pending);
      expect(denied).toContain(selectionDenied);
      expect(denied).not.toContain(revisionId);
      h.restoreAccess();
      h.metadataDenial = "";
      expect(yield* invoke("7011", retry)).toContain("expired");
      expect(h.queued).toHaveLength(3);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("preserves a replacement review when an activation retry loses access", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release, retry, review } = yield* failedCorrection();
    h.blockNextSubmission = true;
    const pending = yield* invoke("7010", retry).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    expect(yield* invoke("7011", review, "original", "review")).toContain("approval:7011");
    h.metadataDenial = "workspace";
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(pending)).toContain(selectionDenied);
    h.metadataDenial = "";
    expect(yield* invoke("7012", retry)).toContain("expired");
    expect(h.queued).toHaveLength(3);
    const replacement = [...review, namedOption("approval", "7011")];
    expect(yield* invoke("7013", replacement)).toContain("activation queued");
    expect(yield* invoke("7014", replacement)).toContain("expired");
    expect(h.queued).toHaveLength(4);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("keeps the activation retry usable once after unrelated attempts", () =>
  Effect.gen(function* () {
    const { invoke, h, retry, review } = yield* failedCorrection();
    for (const scope of ["caller", "channel"] as const)
      expect(yield* invoke("7010", retry, scope)).toContain("expired");
    expect(yield* invoke("7011", [...review, namedOption("approval", "9999")])).toContain(
      "expired",
    );
    expect(
      yield* invoke("7012", [
        publicationServer,
        namedOption("revision_id", "other"),
        namedOption("approval", "7003"),
      ]),
    ).toContain("expired");
    expect(h.queued).toHaveLength(3);
    expect(yield* invoke("7013", retry)).toContain("activation queued");
    expect(yield* invoke("7014", retry)).toContain("expired");
    expect(h.queued).toHaveLength(4);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("expires the activation retry during a slow verification", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release, retry } = yield* failedCorrection();
    yield* TestClock.adjust("299 seconds");
    h.blockNextSubmission = true;
    const pending = yield* invoke("7010", retry).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(pending)).toContain("expired");
    expect(h.queued).toHaveLength(3);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const failure of [
  "outage",
  "bindings",
  "configuration",
  "resized",
  "revoked",
  "workspace",
  "spreadsheet",
]) {
  it.effect("reports post-staging verification " + failure + " without another write", () =>
    Effect.gen(function* () {
      const { invoke, h, resume, started, release } = yield* editCommandHarness;
      expect(yield* invoke("7001", [resume, fillOption, isolated])).toContain(
        "apply_now approval:7001",
      );
      h.blockAtSubmission = h.metadata.submissions + 3;
      if (failure === "outage") h.failAtSubmission = h.blockAtSubmission;
      const pending = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      expect(h.simulation.saved).toBe(true);
      if (failure === "bindings") h.tabId = 1;
      if (failure === "configuration") h.advanceDraft();
      if (failure === "resized") h.rowCount++;
      if (failure === "revoked") h.revoke();
      if (["workspace", "spreadsheet"].includes(failure)) h.metadataDenial = failure;
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(pending);
      if (["revoked", "workspace"].includes(failure)) {
        expect(result).toContain(selectionDenied);
        expect(result).not.toMatch(/Draft staged|r1|sheet status|Day Two|private details/);
      } else {
        expectStagedStop(result);
        if (failure === "spreadsheet") expect(result).toContain("Google Sheets sharing");
        expect(result).not.toContain("private provider failure");
      }
      expect(h.queued).toMatchObject([
        {
          expectedDraftVersion: 4,
          configuration: { schedules: [{ fillRange: { startColumn: 3 } }] },
        },
      ]);
      expect(h.getRevision()).toBeUndefined();
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const [code, guidance] of [
  ["SheetMissing", "Retry verification"],
  ["SheetOutOfBounds", "expanding the grid"],
  ["InvalidRange", "Resolve configuration errors"],
  ["InvalidSchema", "Resolve configuration errors"],
  ["Conflict", "Resume with /sheet connect"],
  ["revoked", selectionDenied],
] as const) {
  it.effect(
    "reports a confirmed stage with stored " + code + " diagnostics and no further writes",
    () =>
      Effect.gen(function* () {
        const { invoke, h, resume } = yield* editCommandHarness;
        expect(yield* invoke("7001", [resume, fillOption, isolated])).toContain(
          "apply_now approval:7001",
        );
        h.simulation.stagedDiagnostics = [
          {
            ...storedBindingError(code === "revoked" ? "SheetMissing" : code),
            path: code === "Conflict" ? "spreadsheetId" : "users.userIds",
          },
        ];
        h.simulation.revokeOnSnapshot = code === "revoked";
        const result = yield* invoke("7002", [applyNow], "original", "apply_now");
        if (code === "revoked")
          expect(result).not.toMatch(
            /Draft staged|Retry verification|sheet status|Day Two|private details/,
          );
        else expectStagedStop(result);
        expect(result).toContain(guidance);
        expect(h.simulation.saved).toBe(true);
        expect(h.queued).toHaveLength(1);
        expect(h.getRevision()).toBeUndefined();
      }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("reports the staged draft if the revision submission is rejected", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    yield* invoke("7001", [resume, fillOption, isolated]);
    h.simulation.rejectRevision = true;
    const reply = yield* invoke("7002", [applyNow], "original", "apply_now");
    expectStagedStop(reply);
    expect(reply).toContain("Revision save rejected");
    expect(h.queued).toHaveLength(1);
    expect(h.getRevision()).toBeUndefined();
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const outcome of [
  "reject",
  "reject-revoked",
  "reject-changed",
  "reject-revision",
  "transport",
]) {
  it.effect("reports activation submission " + outcome + " after saving once", () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      h.simulation.activation = outcome;
      yield* invoke("7001", [resume, fillOption, isolated]);
      const response = yield* invoke("7003", [applyNow], "original", "apply_now");
      const revisionId = h.getRevision()!;
      expect(h.queued).toHaveLength(2);
      expect(h.simulation.activationAttempts).toBe(1);
      expect(response).not.toContain("private details");
      if (outcome === "reject-revoked") {
        expect(response).toContain(selectionDenied);
        expect(response).not.toContain(revisionId);
        expect(response).not.toMatch(/r1|View changes|approval:/);
        return;
      }
      expect(response).toContain("Saved revision " + revisionId);
      expect(response).toContain("Previous live revision: r1");
      expect(response).toContain("View changes with /sheet status server:" + north);
      if (outcome === "transport") {
        expect(response).toContain("Request #7003");
        expect(response).toContain("Check the original request");
      } else expect(response).not.toContain("Request #");
      if (outcome === "reject-revision") {
        expect(h.simulation.retryStateReads).toBe(0);
        expect(h.simulation.retryMetadataReads).toBe(0);
      }
      if (outcome !== "reject") {
        expect(response).not.toContain("/sheet review action:activate");
        return;
      }
      expect(response).toContain(
        "/sheet review action:activate revision_id:" + revisionId + " approval:7003",
      );
      h.simulation.activation = "success";
      const retry = [
        publicationServer,
        namedOption("revision_id", revisionId),
        namedOption("approval", "7003"),
      ];
      expect(yield* invoke("7004", retry)).toContain("activation queued");
      expect(yield* invoke("7005", retry)).toContain("expired");
      expect(h.simulation.activationAttempts).toBe(2);
      expect(h.queued.slice(2)).toEqual([
        { workspaceId: north, expectedDraftVersion: 5, revisionId, expectedBaselineDigest: null },
      ]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const outcome of ["failed", "reject"]) {
  for (const read of ["configuration", "revision"]) {
    for (const revoked of [false, true]) {
      it.effect(
        `checks retry ${read} after ${outcome} with access ${revoked ? "lost" : "retained"}`,
        () =>
          Effect.gen(function* () {
            const { invoke, h, resume } = yield* editCommandHarness;
            h.simulation.activation = outcome;
            h.simulation.retryReadFailure = read;
            h.simulation.revokeOnFailedRead = revoked;
            yield* invoke("7001", [resume, fillOption, isolated]);
            const reply = yield* invoke("7003", [applyNow], "original", "apply_now");
            const revision = h.getRevision()!;
            expect(revision).toBeDefined();
            expect(reply).not.toMatch(
              /private read error|Retry activation|approval:|\/sheet review action:activate/,
            );
            if (revoked) {
              expect(reply).toContain(selectionDenied);
              expect(reply).not.toContain(revision);
              expect(reply).not.toMatch(/r1|View changes|Saved revision/);
            } else {
              expect(reply).toContain("Saved revision " + revision);
              expect(reply).toContain("Previous live revision: r1");
              expect(reply).toContain("View changes with /sheet status");
            }
            expect(h.simulation.retryStateReads).toBe(read === "revision" ? 0 : 1);
            expect(h.simulation.retryMetadataReads).toBe(read === "revision" ? 0 : 1);
            h.restoreAccess();
            h.simulation.retryReadFailure = "";
            const retry = [
              publicationServer,
              namedOption("revision_id", revision),
              namedOption("approval", "7003"),
            ];
            expect(yield* invoke("7004", retry)).toContain("expired");
            expect(h.simulation.activationAttempts).toBe(1);
            expect(h.queued).toHaveLength(outcome === "failed" ? 3 : 2);
          }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
      );
    }
  }
}

const expectSavedStop = (reply: string, revisionId: string) => {
  expectStagedStop(reply);
  expect(reply).toContain("Saved revision " + revisionId);
  expect(reply).toContain("Previous live revision: r1");
  expect(reply).not.toMatch(/approval:|Retry activation|private read error|malformed/);
};

for (const fault of [
  "revision",
  "configuration",
  "decode",
  "timeout",
  "mismatch",
  "revoked-revision",
  "revoked-configuration",
]) {
  it.effect("reports confirmed revision before activation on " + fault, () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      yield* invoke("7001", [resume, fillOption, isolated]);
      h.simulation.savedReadFailure = fault.replace("revoked-", "");
      h.simulation.revokeOnFailedRead = fault.startsWith("revoked-");
      h.revisionReplica.corrupt = fault === "decode";
      h.revisionReplica.mismatch = fault === "mismatch";
      if (fault === "timeout") h.revisionReplica.missingReads = Infinity;
      const pending = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("6 seconds");
      const reply = yield* Fiber.join(pending);
      const revisionId = h.getRevision()!;
      expect(revisionId).toBeDefined();
      if (h.simulation.revokeOnFailedRead) {
        expect(reply).toContain(selectionDenied);
        expect(reply).not.toContain(revisionId);
        expect(reply).not.toMatch(/Saved revision|r1|View changes|private read error/);
      } else expectSavedStop(reply, revisionId);
      expect(h.simulation.activationAttempts).toBe(0);
      expect(h.queued).toHaveLength(2);
      expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
      expect(h.queued).toHaveLength(2);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const consumed of [false, true]) {
  it.effect(
    "preserves a newer " +
      (consumed ? "consumed" : "pending") +
      " review when an earlier activation fails",
    () =>
      Effect.gen(function* () {
        const { invoke, h, resume, started, release } = yield* editCommandHarness;
        h.simulation.activation = "failed";
        h.simulation.beforeActivationResult = Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        yield* invoke("7001", [resume, fillOption, isolated]);
        const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        const revisionId = h.getRevision()!;
        const review = [publicationServer, namedOption("revision_id", revisionId)];
        expect(yield* invoke("7003", review, "original", "review")).toContain("approval:7003");
        const replacement = [...review, namedOption("approval", "7003")];
        if (consumed) expect(yield* invoke("7004", replacement)).toContain("activation queued");
        yield* Deferred.succeed(release, undefined);
        const failed = yield* Fiber.join(applying);
        expect(failed).toContain("Saved revision " + revisionId);
        expect(failed).toContain("Previous live revision: r1");
        expect(failed).not.toMatch(/Retry activation|approval:7002/);
        expect(failed).toContain("View changes with /sheet status server:" + north);
        expect(yield* invoke("7005", [...review, namedOption("approval", "7002")])).toContain(
          "expired",
        );
        if (!consumed) expect(yield* invoke("7006", replacement)).toContain("activation queued");
        expect(yield* invoke("7007", replacement)).toContain("expired");
        expect(h.simulation.activationAttempts).toBe(2);
        expect(h.queued).toHaveLength(4);
      }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

const PublicationAttempts = Context.Service<string[]>("PublicationAttempts");
for (const [operation, method, contractIdentity, priorWrites, detail] of [
  [
    "Save to draft",
    "enqueueSheetConfigurationSaveDraft",
    "sheetConfiguration.saveDraft",
    0,
    "Activation has not started",
  ],
  [
    "Revision save",
    "enqueueSheetConfigurationSaveRevision",
    "sheetConfiguration.saveRevision",
    1,
    "Activation never started",
  ],
  [
    "Correction activation",
    "enqueueSheetConfigurationActivate",
    "sheetConfiguration.activate",
    2,
    "Check the original request",
  ],
] as const) {
  it.effect("keeps the original private request on rejected replay of " + operation, () =>
    Effect.gen(function* () {
      const attempts = yield* PublicationAttempts;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag !== "Uint8Array")
            throw new Error("Expected JSON publication input");
          attempts.push(new TextDecoder().decode(request.body.body));
          return HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: attempts.length === 1 ? 503 : 400 }),
          );
        }),
      );
      const clients = makeSheetWorkflowHttpClients(http, {
        baseUrl: "https://workflows.example.test",
      });
      const workflow = makeSheetWorkflowHttpClientShape(clients, clients);
      const { invoke, start, h } = yield* sheetCommandHarness("edit", {
        [method]: workflow[method],
      });
      const opening = yield* invoke("7001", [...start, fillOption, isolated]).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(opening)).toContain("apply_now approval:7001");
      const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      const reply = yield* Fiber.join(applying);
      expect(reply).toContain("couldn't confirm whether " + operation + " was queued");
      expect(reply).toContain("Request #7002");
      expect(reply).toContain("/requests");
      expect(reply).toContain(detail);
      expect(reply).not.toMatch(
        /Revision save rejected|Retry activation|\/sheet review action:activate/,
      );
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toBe(attempts[0]);
      const original = Schema.decodeUnknownSync(
        Schema.fromJsonString(Schema.Struct({ invocationId: Schema.String })),
      )(attempts[0]);
      const storage = yield* Unstorage;
      expect(
        yield* Effect.promise(() => storage.getItem(requestKey(h.interaction.user!.id, "7002"))),
      ).toMatchObject({
        workspaceId: north,
        reference: {
          invocationId: original.invocationId,
          contractIdentity,
        },
      });
      expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
      expect(attempts).toHaveLength(2);
      expect(h.queued).toHaveLength(priorWrites);
      if (priorWrites === 0) expect(h.getRevision()).toBeUndefined();
      expect(h.simulation.activationAttempts).toBe(0);
    }).pipe(
      Effect.provide(Layer.sync(PublicationAttempts, () => [])),
      Effect.provide(isolatedLayer),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("stops Apply now on a definitive initial draft rejection without a lookup", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* sheetCommandHarness("edit", {
      enqueueSheetConfigurationSaveDraft: () =>
        Effect.fail(new WorkflowInputRejected({ message: "private details" })),
    });
    const opening = yield* invoke("7001", [...start, fillOption, isolated]).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(opening)).toContain("apply_now approval:7001");
    const reply = yield* invoke("7002", [applyNow], "original", "apply_now");
    expect(reply).toContain("rejected as invalid");
    expect(reply).not.toMatch(/private details|Request #|\/requests|Draft staged|Retry activation/);
    expect(h.queued).toEqual([]);
    expect(h.getRevision()).toBeUndefined();
    expect(h.simulation.activationAttempts).toBe(0);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const read of ["revision", "configuration", "metadata"]) {
  for (const revoke of [false, true]) {
    it.effect(
      "bounds the staged " + read + " read with access " + (revoke ? "lost" : "retained"),
      () =>
        Effect.gen(function* () {
          const { invoke, h, resume } = yield* editCommandHarness;
          yield* invoke("7001", [resume, fillOption, isolated]);
          if (read === "metadata") h.blockAtSubmission = h.metadata.submissions + 3;
          else h.simulation.stallRead = "staged " + read;
          const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
            Effect.timeout("6 seconds"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("4999 millis");
          if (read === "metadata") expect(h.metadata.submissions).toBe(h.blockAtSubmission);
          else expect(h.simulation.stalled).toBe(true);
          expect(applying.pollUnsafe()).toBeUndefined();
          if (revoke) h.revoke();
          yield* TestClock.adjust("1 millis");
          expect(applying.pollUnsafe()).toBeDefined();
          const reply = yield* Fiber.join(applying);
          if (revoke) {
            expect(reply).toContain(selectionDenied);
            expect(reply).not.toMatch(/Draft staged|sheet status|Day Two|r1/);
          } else {
            expectStagedStop(reply);
            expect(reply).toContain(read === "metadata" ? "Spreadsheet unverified" : "Timed out");
          }
          expect(h.queued).toHaveLength(1);
          expect(h.getRevision()).toBeUndefined();
          expect(h.simulation.activationAttempts).toBe(0);
        }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}

for (const phase of ["saved configuration", "retry configuration", "retry revision"]) {
  it.effect("bounds the " + phase + " read without repeating writes", () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      yield* invoke("7001", [resume, fillOption, isolated]);
      h.simulation.stallRead = phase;
      h.simulation.activation = "failed";
      const applying = yield* invoke("7002", [applyNow], "original", "apply_now").pipe(
        Effect.timeout("6 seconds"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("6 seconds");
      const reply = yield* Fiber.join(applying);
      expect(h.simulation.stalled).toBe(true);
      expect(reply).toContain("Saved revision " + h.getRevision());
      expect(reply).toContain("View changes with /sheet status server:" + north);
      expect(reply).not.toContain("Retry activation");
      expect(h.simulation.activationAttempts).toBe(phase === "saved configuration" ? 0 : 1);
      expect(h.queued).toHaveLength(phase === "saved configuration" ? 2 : 3);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const [index, read] of [
  "initial state",
  "live revision",
  "saved revision",
  "final state",
].entries()) {
  for (const revoke of [false, true]) {
    it.effect(
      "bounds activation-only retry " + read + " with access " + (revoke ? "lost" : "retained"),
      () =>
        Effect.gen(function* () {
          const { invoke, h, retry, revisionId } = yield* failedCorrection();
          h.simulation.readsUntilStall = index + 1;
          const pending = yield* invoke("7010", retry).pipe(
            Effect.timeout("6 seconds"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("4999 millis");
          expect(h.simulation.stalled).toBe(true);
          expect(pending.pollUnsafe()).toBeUndefined();
          if (revoke) h.revoke();
          yield* TestClock.adjust("1 millis");
          expect(pending.pollUnsafe()).toBeDefined();
          const reply = yield* Fiber.join(pending);
          if (revoke) {
            expect(reply).toContain(selectionDenied);
            expect(reply).not.toContain(revisionId);
            expect(reply).not.toMatch(/review again|sheet status|Day Two|r1/);
          } else {
            expect(reply).toContain("timed out");
            expect(reply).toContain("/sheet review");
          }
          h.restoreAccess();
          expect(yield* invoke("7011", retry)).toContain("expired");
          expect(h.simulation.activationAttempts).toBe(1);
          expect(h.queued).toHaveLength(3);
        }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}

it.effect("preserves a replacement review across an activation-only retry timeout", () =>
  Effect.gen(function* () {
    const { invoke, h, retry, review } = yield* failedCorrection();
    h.simulation.readsUntilStall = 3;
    const pending = yield* invoke("7010", retry).pipe(
      Effect.timeout("6 seconds"),
      Effect.forkChild,
    );
    yield* TestClock.adjust("1 second");
    expect(h.simulation.stalled).toBe(true);
    expect(yield* invoke("7011", review, "original", "review")).toContain("approval:7011");
    yield* TestClock.adjust("5 seconds");
    expect(yield* Fiber.join(pending)).toContain("timed out");
    expect(yield* invoke("7012", retry)).toContain("expired");
    expect(h.queued).toHaveLength(3);
    const replacement = [...review, namedOption("approval", "7011")];
    expect(yield* invoke("7013", replacement)).toContain("activation queued");
    expect(yield* invoke("7014", replacement)).toContain("expired");
    expect(h.queued).toHaveLength(4);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("bounds retry metadata verification and invalidates the stalled retry", () =>
  Effect.gen(function* () {
    const { invoke, h, started, retry } = yield* failedCorrection();
    h.blockNextSubmission = true;
    const pending = yield* invoke("7010", retry).pipe(
      Effect.timeout("6 seconds"),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust("5 seconds");
    expect(pending.pollUnsafe()).toBeDefined();
    expect(yield* Fiber.join(pending)).toContain("Spreadsheet unverified");
    expect(yield* invoke("7011", retry)).toContain("expired");
    expect(h.simulation.activationAttempts).toBe(1);
    expect(h.queued).toHaveLength(3);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const scenario of [
  "success",
  "cancel",
  "baseline",
  "expired",
  "revoked",
  "stale",
  "caller",
  "channel",
] as const) {
  it.effect("privately discards only the reviewed shared draft · " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("discard");
      const review = yield* invoke("9901", [publicationServer]);
      expect(review).toContain("confirm:9901");
      expect(review).toContain("next-sheet");
      expect(review).toContain("Cancel");
      expect(h.queued).toEqual([]);
      if (scenario === "expired") yield* TestClock.adjust("6 minutes");
      if (scenario === "revoked") h.revoke();
      if (scenario === "stale") h.advanceDraft();
      if (scenario === "baseline") h.changeBaseline();
      if (scenario === "cancel")
        expect(
          yield* invoke("9902", [
            publicationServer,
            { type: Kind.Boolean, name: "cancel", value: true },
          ]),
        ).toContain("Cancelled");
      const confirm = [publicationServer, namedOption("confirm", "9901")];
      const reply = yield* invoke(
        "9903",
        confirm,
        scenario === "caller" || scenario === "channel" ? scenario : "original",
      );
      if (scenario === "success") {
        expect(reply).toContain("discard queued");
        expect(yield* invoke("9904", confirm)).toContain("expired");
        expect(h.queued).toEqual([
          { workspaceId: north, expectedDraftVersion: 4, expectedBaselineDigest: null },
        ]);
      } else {
        expect(reply).toMatch(/expired|access that selection/);
        expect(reply).not.toContain("next-sheet");
        expect(h.queued).toEqual([]);
      }
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const discardConfirmation = (id: string) => [publicationServer, namedOption("confirm", id)];
const expiredDiscard = `Review changed or expired. Run /sheet review action:discard server:${north} again.`;

it.effect("rejects confirmation after failed discard delivery", () =>
  Effect.gen(function* () {
    const { invoke, h, delivery } = yield* sheetCommandHarness("discard");
    delivery.next = Effect.fail(new Error("Discord rejected the private reply"));
    const failed = yield* invoke("9901", [publicationServer]);
    expect(failed).toContain("couldn't complete");
    expect(failed).not.toContain("confirm:");
    expect(replyContent(yield* invoke("9902", discardConfirmation("9901")))).toBe(expiredDiscard);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const outcome of ["delivered", "cancelled", "superseded"] as const) {
  it.effect("keeps delayed discard delivery reserved until " + outcome, () =>
    Effect.gen(function* () {
      const { invoke, h, delivery, started, release } = yield* sheetCommandHarness("discard");
      delivery.next = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const first = yield* invoke("9901", [publicationServer]).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      expect(replyContent(yield* invoke("9902", discardConfirmation("9901")))).toBe(expiredDiscard);
      if (outcome === "cancelled")
        expect(
          yield* invoke("9903", [
            publicationServer,
            { type: Kind.Boolean, name: "cancel", value: true },
          ]),
        ).toContain("Cancelled");
      if (outcome === "superseded")
        expect(yield* invoke("9903", [publicationServer])).toContain("confirm:9903");
      yield* Deferred.succeed(release, undefined);
      const final = yield* Fiber.join(first);
      if (outcome === "delivered") expect(final).toContain("confirm:9901");
      else {
        expect(final).toContain("Review cancelled, replaced or expired");
        expect(final).not.toContain("confirm:");
        expect(replyContent(yield* invoke("9904", discardConfirmation("9901")))).toBe(
          expiredDiscard,
        );
      }
      expect(h.queued).toEqual([]);
      if (outcome === "cancelled") return;
      const confirm = discardConfirmation(outcome === "delivered" ? "9901" : "9903");
      expect(yield* invoke("9905", confirm)).toContain("discard queued");
      expect(replyContent(yield* invoke("9906", confirm))).toBe(expiredDiscard);
      expect(h.queued).toEqual([
        { workspaceId: north, expectedDraftVersion: 4, expectedBaselineDigest: null },
      ]);
    }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

const delayedDiscard = Effect.fnUntraced(function* (readNumber: number, mode: Mode = "pending") {
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const harness = Layer.sync(Harness, () => {
    const h = makeHarness(mode, true, north);
    let reads = 0;
    return {
      ...h,
      client: {
        ...h.client,
        getSheetConfiguration: (id: string) =>
          Effect.gen(function* () {
            if (++reads === readNumber) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return yield* h.client.getSheetConfiguration(id);
          }),
      },
    };
  });
  const { invoke, h } = yield* sheetCommandHarness("discard").pipe(Effect.provide(harness));
  return { invoke, h, started, release };
});

it.effect("denies discard privately when access is revoked during confirmation", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release } = yield* delayedDiscard(2);
    expect(yield* invoke("9901", [publicationServer])).toContain("confirm:9901");
    const confirming = yield* invoke("9902", [
      publicationServer,
      namedOption("confirm", "9901"),
    ]).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    h.revoke();
    yield* Deferred.succeed(release, undefined);
    const denial = yield* Fiber.join(confirming);
    expect(denial).toContain(selectionDenied);
    expect(denial).not.toMatch(/next-sheet|live-sheet|confirm:|queued|Shared draft/);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("shows pending team and runner changes and shared discard consequences", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("discard");
    const review = yield* invoke("9901", [publicationServer]);
    expect(review).toContain("teams[0].name");
    expect(review).toContain("Blue");
    expect(review).toContain("teams[1]");
    expect(review).toContain("runners[0]");
    expect(review).toContain("Mika");
    expect(review).toContain("removes all pending changes for everyone");
    expect(review).toContain("invalidates draft candidates");
    expect(review).toContain("Live settings and saved revisions stay unchanged");
    expect(review).toContain("cancel:true");
    expect(review).toContain("confirm:9901");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(namedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("redirects oversized discard reviews to SheetWeb without issuing approval", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("discard");
    const review = yield* invoke("9901", [publicationServer]);
    expect(review).toContain("full diff is too long");
    expect(review).toContain("Review and discard in SheetWeb");
    expect(review).not.toMatch(/confirm:|Blue|Later team/);
    expect(yield* invoke("9902", [publicationServer, namedOption("confirm", "9901")])).toContain(
      "expired",
    );
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("overflow-teams", true, north, []))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

for (const action of ["cancel", "replace"] as const) {
  it.effect("lets a later " + action + " supersede a delayed discard review", () =>
    Effect.gen(function* () {
      const { invoke, h, started, release } = yield* delayedDiscard(1);
      const slow = yield* invoke("9901", [publicationServer]).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const next = yield* invoke(
        "9902",
        action === "cancel"
          ? [publicationServer, { type: Kind.Boolean, name: "cancel", value: true }]
          : [publicationServer],
      );
      expect(next).toContain(action === "cancel" ? "Cancelled" : "confirm:9902");
      yield* Deferred.succeed(release, undefined);
      const late = yield* Fiber.join(slow);
      expect(late).not.toContain("confirm:");
      expect(late).not.toContain("next-sheet");
      expect(yield* invoke("9903", [publicationServer, namedOption("confirm", "9901")])).toContain(
        "expired",
      );
      expect(h.queued).toEqual([]);
      if (action === "replace") {
        expect(
          yield* invoke("9904", [publicationServer, namedOption("confirm", "9902")]),
        ).toContain("discard queued");
        expect(h.queued).toHaveLength(1);
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const scenario of ["matching", "stale", "absent", "legacy"] as const) {
  it.effect("reviews a baseline-only draft privately · " + scenario, () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("discard");
      if (scenario === "matching" || scenario === "stale") h.changeBaseline("private-baseline");
      const review = yield* invoke("9901", [publicationServer]);
      expect(review).not.toMatch(/private-baseline|private details/);
      expect(h.queued).toEqual([]);
      if (scenario === "absent" || scenario === "legacy") {
        expect(review).toContain(
          scenario === "legacy" ? "Legacy settings are read-only" : "no Sheet Configuration draft",
        );
        expect(review).not.toContain("confirm:");
        return;
      }
      expect(review).toContain("No configuration fields");
      expect(review).toContain("1 diagnostic");
      expect(review).toContain("confirm:9901");
      if (scenario === "stale") h.changeBaseline(null);
      const result = yield* invoke("9902", [publicationServer, namedOption("confirm", "9901")]);
      expect(result).toContain(scenario === "matching" ? "discard queued" : "expired");
      expect(h.queued).toEqual(
        scenario === "matching"
          ? [
              {
                workspaceId: north,
                expectedDraftVersion: 4,
                expectedBaselineDigest: "private-baseline",
              },
            ]
          : [],
      );
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () =>
          makeHarness(
            scenario === "legacy" ? "needs-review" : "chapter",
            true,
            north,
            scenario === "absent"
              ? []
              : [
                  {
                    code: "Conflict",
                    severity: "error",
                    path: "source",
                    message: "private details",
                  },
                ],
          ),
        ),
      ),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const mode of ["needs-review", "chapter"] as const) {
  it.effect("hides discard state when access is revoked during the initial read · " + mode, () =>
    Effect.gen(function* () {
      const { invoke, h, started, release } = yield* delayedDiscard(1, mode);
      const review = yield* invoke("9901", [publicationServer]).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      h.revoke();
      yield* Deferred.succeed(release, undefined);
      const denial = yield* Fiber.join(review);
      expect(denial).toContain(selectionDenied);
      expect(denial).not.toMatch(/legacy|import|SheetWeb|private-baseline|draft|confirm:|queued/i);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

const transferServer = { type: Kind.String as const, name: "server", value: north };
const transferFile = { type: Kind.Attachment as const, name: "file", value: "1" };
const transferAction = (action: string, approval: string, workspace = north) => [
  { ...transferServer, value: workspace },
  { ...transferServer, name: "action", value: action },
  { ...transferServer, name: "approval", value: approval },
];
const transferLayer = Layer.merge(
  Layer.sync(Harness, () => makeHarness("pending", true, north)),
  Unstorage.memoryLayer,
);
const portable = { format: "tiarastack.sheet-configuration", version: 1, configuration: live };

const ImportSubmissions = Context.Service<unknown[]>("test/importSubmissions");
it.effect(
  "recovers an approved import by request number after a lost acknowledgement without a second write",
  () =>
    Effect.gen(function* () {
      const submissions = yield* ImportSubmissions;
      const upload = { text: JSON.stringify(portable), size: 100, status: 200 };
      const { invoke, h } = yield* sheetCommandHarness(
        "import",
        {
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
        },
        upload,
      );
      expect(yield* invoke("100", [transferServer, transferFile])).toContain(
        "/sheet import server:" + north + " approval:100",
      );
      const number = "123456789012345678";
      expect(yield* invoke(number, transferAction("replace", "100"))).toContain(
        "couldn't confirm whether Sheet Configuration import was queued",
      );
      const handlers = yield* requestHandlers({
        access: () =>
          Effect.succeed({
            workspaceId: Schema.decodeUnknownSync(WorkspaceId)(north),
            capabilities: ["manage"],
          }),
        observe: (reference) =>
          Effect.sync(() => {
            expect(reference.contractIdentity).toBe("sheetConfiguration.saveDraft");
            expect(submissions).toEqual([
              { workspaceId: north, invocationId: reference.invocationId },
            ]);
            return Option.some({
              _tag: "Success" as const,
              value: { workspaceId: north, draftVersion: 4 },
            });
          }),
      });
      yield* handlers.byNumber("#" + number).pipe(
        Effect.provideService(Ix.Interaction, {
          ...h.interaction,
          id: "999999999999999999",
          token: "fresh",
        }),
        Effect.provideService(InteractionResponse, h.response),
      );
      expect(h.replies).toEqual([
        { flags: MessageFlags.Ephemeral },
        expect.objectContaining({ content: expect.stringContaining("Draft version 4.") }),
      ]);
      expect(submissions).toHaveLength(1);
    }).pipe(Effect.provide(Layer.sync(ImportSubmissions, () => [])), Effect.provide(transferLayer)),
);

it.effect("keeps import approval private to the previewed workspace for a manager of both", () =>
  Effect.gen(function* () {
    const upload = { text: JSON.stringify(portable), size: 100, status: 200 };
    const { invoke, h, files } = yield* sheetCommandHarness("import", {}, upload);
    const preview = yield* invoke("100", [transferServer, transferFile]);
    expect(preview).toContain("Workspace " + north);
    expect(preview).toContain("approval:100");
    expect(preview).toContain("Replace draft");
    const reply = yield* invoke("101", transferAction("replace", "100", south));
    expect(h.reads).toContain(south);
    expect(JSON.parse(reply)).toEqual({
      content: `Preview unavailable or expired. Re-upload the JSON file with /sheet import server:${south}. Nothing was saved.`,
    });
    expect(files).toEqual([]);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, [north, south]))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("shows work saved during the initial download and requires Replace draft", () =>
  Effect.gen(function* () {
    const h = yield* Harness;
    const upload = {
      text: JSON.stringify(portable),
      size: 100,
      status: 200,
      onDownload: () => {
        if (h.simulation.concurrent) return;
        h.simulation.concurrent = true;
        h.advanceDraft();
      },
    };
    const { invoke } = yield* sheetCommandHarness("import", {}, upload);
    const preview = yield* invoke("100", [transferServer, transferFile]);
    expect(preview).toContain("Draft v5");
    expect(preview).toContain("Pending work displaced");
    expect(preview).toContain("userNotes");
    expect(preview).toContain("Replace draft");
    expect(preview).not.toContain("Save to draft");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("101", transferAction("save", "100"))).toContain("Replace draft");
    expect(h.queued).toEqual([]);
    yield* invoke("102", transferAction("replace", "101"));
    expect(h.queued).toEqual([
      expect.objectContaining({ configuration: live, expectedDraftVersion: 5 }),
    ]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("live-only", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("offers the initial draft privately and exports only after explicit selection", () =>
  Effect.gen(function* () {
    const { invoke, files, h } = yield* sheetCommandHarness("export");
    const reply = yield* invoke("100", [namedOption("server", "north-choice")]);
    expect(reply).toContain("Live unavailable. No file was exported.");
    const [, source, server] = /\/sheet export source:(draft) server:(\d+)/.exec(reply) ?? [];
    if (!source || !server) return yield* Effect.die("Missing targeted Draft export command");
    expect(server).toBe(north);
    expect(files).toEqual([]);
    expect(h.queued).toEqual([]);

    const receipt = yield* invoke("101", [
      namedOption("source", source),
      namedOption("server", server),
    ]);
    expect(receipt).toContain("Draft v4 · Workspace " + north);
    expect(receipt).toContain("Warning: incomplete draft");
    expect(files).toHaveLength(1);
    const [file] = files;
    if (!file) return yield* Effect.die("Missing Draft export");
    expect(file.name).toBe("sheet-" + north + "-draft-v4.json");
    expect(JSON.parse(yield* Effect.promise(() => file.text()))).toEqual({
      ...portable,
      configuration: { ...live, spreadsheetId: "next-sheet" },
    });
    expect(h.reads).not.toContain(south);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("initial", true, [north, south]))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("offers no draft when neither export source exists", () =>
  Effect.gen(function* () {
    const { invoke, files, h } = yield* sheetCommandHarness("export");
    for (const source of ["live", "draft"]) {
      const reply = yield* invoke(source === "live" ? "100" : "101", [
        transferServer,
        namedOption("source", source),
      ]);
      expect(reply).toContain("unavailable. No file was exported.");
      expect(reply).not.toContain("source:draft");
    }
    expect(files).toEqual([]);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("empty", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("exports Live privately by default and never substitutes a missing revision", () =>
  Effect.gen(function* () {
    const { invoke, files, h } = yield* sheetCommandHarness("export");
    expect(yield* invoke("100", [transferServer])).toContain("Live");
    expect(files[0]?.name).toContain(north + "-live");
    const [file] = files;
    if (!file) return yield* Effect.die("Missing Live file");
    expect(JSON.parse(yield* Effect.promise(() => file.text()))).toEqual(portable);
    const previous = { ...transferServer, name: "source", value: "previous" };
    const missing = yield* invoke("101", [
      transferServer,
      previous,
      { ...transferServer, name: "revision_id", value: "unknown" },
    ]);
    expect(missing).toContain("Previous revision unavailable. No file was exported.");
    expect(missing).not.toContain("source:draft");
    expect(files).toHaveLength(1);
    expect(
      yield* invoke("102", [
        transferServer,
        previous,
        { ...transferServer, name: "revision_id", value: "saved" },
      ]),
    ).toContain("Previous revision");
    expect(files[1]?.name).toContain(north + "-previous");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(transferLayer)),
);

it.effect(
  "requires fresh approval for changed bytes and exports displaced work without consent",
  () =>
    Effect.gen(function* () {
      const upload = { text: JSON.stringify(portable), size: 100, status: 200 };
      const { invoke, files, h } = yield* sheetCommandHarness("import", {}, upload);
      const preview = yield* invoke("100", [transferServer, transferFile]);
      expect(preview).toContain("Replace draft");
      expect(preview).toContain("Live");
      expect(yield* invoke("101", transferAction("replace", "100"), "caller")).toContain(
        "Re-upload",
      );
      expect(yield* invoke("102", transferAction("export", "100"))).toContain("Draft");
      expect(files[0]?.name).toContain(north + "-draft");
      upload.text += " ";
      expect(yield* invoke("103", transferAction("replace", "100"))).toContain("approval:103");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("104", transferAction("replace", "103"))).toContain("Saving");
      expect(h.queued).toEqual([
        expect.objectContaining({ configuration: live, workspaceId: north }),
      ]);
      yield* invoke("105", transferAction("replace", "103"));
      expect(h.queued).toHaveLength(1);
    }).pipe(Effect.provide(transferLayer)),
);

it.effect(
  "discards cancelled, expired and unavailable upload approvals and rechecks the checkpoint",
  () =>
    Effect.gen(function* () {
      const upload = { text: JSON.stringify(portable), size: 100, status: 200 };
      const { invoke, h } = yield* sheetCommandHarness("import", {}, upload);
      const start = [transferServer, transferFile];
      yield* invoke("100", start);
      expect(yield* invoke("101", transferAction("cancel", "100"))).toContain("cancelled");
      expect(yield* invoke("102", transferAction("replace", "100"))).toContain("Re-upload");
      yield* invoke("103", start);
      yield* TestClock.adjust("5 minutes");
      expect(yield* invoke("104", transferAction("replace", "103"))).toContain("Re-upload");
      yield* invoke("105", start);
      h.advanceDraft();
      expect(yield* invoke("106", transferAction("replace", "105"))).toContain("approval:106");
      h.changeBaseline();
      expect(yield* invoke("107", transferAction("replace", "106"))).toContain("approval:107");
      upload.status = 404;
      expect(yield* invoke("108", transferAction("replace", "107"))).toContain("Re-upload");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(transferLayer)),
);

it.effect("rejects malformed, unsupported and oversized JSON without offering approval", () =>
  Effect.gen(function* () {
    const upload = { text: "{", size: 1, status: 200 };
    const { invoke, h } = yield* sheetCommandHarness("import", {}, upload);
    const start = [transferServer, transferFile];
    expect(yield* invoke("100", start)).toContain("rejected");
    upload.text = JSON.stringify({ ...portable, version: 2 });
    expect(yield* invoke("101", start)).toContain("rejected");
    upload.text = " ".repeat(1048577);
    expect(yield* invoke("102", start)).toContain("1 MiB");
    upload.size = 1048577;
    expect(yield* invoke("103", start)).toContain("1 MiB");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(transferLayer)),
);

it.effect("saves an incomplete whole draft with findings only after Save to draft", () =>
  Effect.gen(function* () {
    const configuration = {
      ...live,
      users: { ...live.users, monitors: { ids: { ...range, endRow: 12, endColumn: 3 } } },
    };
    const upload = { text: JSON.stringify({ ...portable, configuration }), size: 100, status: 200 };
    const { invoke, h } = yield* sheetCommandHarness("import", {}, upload);
    const preview = yield* invoke("100", [transferServer, transferFile]);
    expect(preview).toContain("Save to draft");
    expect(preview).toContain("Findings");
    expect(h.queued).toEqual([]);
    yield* invoke("101", transferAction("save", "100"));
    expect(h.queued).toEqual([
      expect.objectContaining({
        configuration,
        expectedDraftVersion: 4,
        diagnostics: expect.arrayContaining([expect.objectContaining({ severity: "error" })]),
      }),
    ]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("active", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("warns about an incomplete draft and stops private export after revocation", () =>
  Effect.gen(function* () {
    const { invoke, h, files } = yield* sheetCommandHarness("export");
    const options = [transferServer, { ...transferServer, name: "source", value: "draft" }];
    expect(yield* invoke("100", options)).toContain("incomplete draft");
    h.revoke();
    expect(yield* invoke("101", options)).toContain(selectionDenied);
    expect(files).toHaveLength(1);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("invalid", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("keeps legacy transfers private and read-only without downloading the attachment", () =>
  Effect.gen(function* () {
    for (const name of ["export", "import", "history"] as const) {
      const { invoke, h, files } = yield* sheetCommandHarness(name);
      const reply = yield* invoke(
        "100",
        name === "import" ? [transferServer, transferFile] : [transferServer],
      );
      expect(reply).toContain("JSON transfer cannot migrate");
      expect(h.queued).toEqual([]);
      expect(files).toEqual([]);
    }
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("legacy", true, north))),
    Effect.provide(Unstorage.memoryLayer),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
      ),
    ),
  ),
);

const historyOptions = [transferServer, { ...transferServer, name: "revision_id", value: "saved" }];
const historyAction = (action: string, approval: string) => [
  ...historyOptions,
  ...transferAction(action, approval).slice(1),
];

it.effect("escapes inline history IDs and disables mentions", () =>
  Effect.gen(function* () {
    const { invoke, files, h } = yield* sheetCommandHarness("history");
    const reply = yield* invoke("100", [transferServer]);
    expect(replyContent(reply)).toContain("release\\_1\n\\*\\*@everyone\\*\\*");
    expect(reply).toContain('"allowed_mentions":{"parse":[]}');
    expect(files).toHaveLength(0);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(revisionLayer("release_1", "**@everyone**")),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("preserves exact history IDs for lookup from an overflow attachment", () => {
  const ids = ["__release__", ...Array.from({ length: 200 }, (_, i) => "release_" + (i + 1))];
  return Effect.gen(function* () {
    const { invoke, files, h } = yield* sheetCommandHarness("history");
    const reply = yield* invoke("100", [transferServer]);
    expect(reply).toContain('"allowed_mentions":{"parse":[]}');
    expect(replyContent(reply)).toContain("Review the attached report");
    expect(files).toHaveLength(1);
    const file = files[0]!;
    expect(file.name).toBe("history.txt");
    const lines = (yield* Effect.promise(() => file.text())).split("\n");
    expect(lines).toEqual(ids);
    for (const revisionId of lines.slice(0, 2)) {
      const comparison = yield* invoke("101", [
        transferServer,
        namedOption("revision_id", revisionId),
      ]);
      expect(replyContent(comparison)).toContain(
        "`/sheet history server:" + north + " revision_id:" + revisionId + " approval:101`",
      );
      expect(comparison).toContain("Live → revision");
    }
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(revisionLayer(...ids)), Effect.provide(Unstorage.memoryLayer));
});

const exceptionalHistoryIds = [
  "path\\`tick",
  "path\\\\`tick",
  "`first\\last",
  "ends\\",
  " padded",
  "padded ",
  "\u00a0padded",
  'revision_json:"saved"',
  "revision_id:saved",
  "line\r\nbreak",
  "line\u2028break",
  "tab\tstop",
  "hidden\u202evalue",
  "control\u0085value",
  "emoji\u{e0061}value",
  "markdown\\**`@everyone`**",
];

for (const overflow of [false, true]) {
  it.effect(
    "round-trips ambiguous history selectors " + (overflow ? "in attachments" : "inline"),
    () => {
      const ordinary = [
        "padded",
        "saved",
        "release_1",
        "__release__",
        "literal\\n",
        "tick`only",
        "雪",
      ];
      const ids = [
        ...exceptionalHistoryIds,
        ...ordinary,
        ...(overflow ? Array.from({ length: 200 }, (_, i) => "revision_" + i) : []),
      ];
      return Effect.gen(function* () {
        const { invoke, files, h, requests } = yield* sheetCommandHarness("history");
        const listing = yield* invoke("100", [transferServer]);
        expect(listing).toContain('"allowed_mentions":{"parse":[]}');
        expect(files).toHaveLength(overflow ? 1 : 0);
        const rows = overflow
          ? (yield* Effect.promise(() => files[0]!.text())).split("\n")
          : replyContent(listing).split("\n").slice(1);
        expect(rows).toHaveLength(ids.length);
        if (overflow)
          expect(rows.slice(exceptionalHistoryIds.length)).toEqual(
            ids.slice(exceptionalHistoryIds.length),
          );
        for (const [index, id] of exceptionalHistoryIds.entries()) {
          const row = rows[index]!;
          const selector = overflow ? row : row.slice(1, -1);
          expect(selector).toMatch(/^revision_json:"[^`]+"$/u);
          if (!overflow) expect(row).toBe("`" + selector + "`");
          const encoded = selector.slice("revision_json:".length);
          expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String))(encoded)).toBe(id);
          const approval = String(200 + index);
          const reply = yield* invoke(approval, [
            transferServer,
            namedOption("revision_json", encoded),
          ]);
          expect(replyContent(reply)).toContain(selector + " approval:" + approval);
          expect(replyContent(reply).length).toBeLessThanOrEqual(2000);
          expect(requests.at(-1)?.historyRevisionId).toBe(id);
        }
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(revisionLayer(...ids)), Effect.provide(Unstorage.memoryLayer));
    },
  );
}

it.effect(
  "binds mixed-character history approvals to the original ID, not its doubled spelling",
  () => {
    const original = "path\\`tick";
    const collision = "path\\\\`tick";
    return Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      const selected = namedOption("revision_json", JSON.stringify(original));
      expect(yield* invoke("100", [transferServer, selected])).toContain("approval:100");
      const action = transferAction("replace", "100");
      expect(yield* invoke("101", [...action, namedOption("revision_id", collision)])).toContain(
        "expired",
      );
      expect(h.queued).toEqual([]);
      expect(yield* invoke("102", [...action, selected])).toContain("queued");
      expect(h.queued).toMatchObject([{ historyCopy: { revisionId: original } }]);
    }).pipe(
      Effect.provide(revisionLayer(original, collision)),
      Effect.provide(Unstorage.memoryLayer),
    );
  },
);

for (const overflow of [false, true]) {
  it.effect(
    "keeps multiline history IDs distinct from literal escapes " +
      (overflow ? "in attachments" : "inline"),
    () => {
      const multiline = "release\ncandidate";
      const literal = "release\\ncandidate";
      const encoded = JSON.stringify(multiline);
      const ids = [
        multiline,
        literal,
        "release_1",
        ...(overflow ? Array.from({ length: 200 }, (_, i) => "revision_" + i) : []),
      ];
      return Effect.gen(function* () {
        const { invoke, files, h } = yield* sheetCommandHarness("history");
        const listing = yield* invoke("100", [transferServer]);
        expect(listing).toContain('"allowed_mentions":{"parse":[]}');
        expect(files).toHaveLength(overflow ? 1 : 0);
        const rows = overflow
          ? (yield* Effect.promise(() => files[0]!.text())).split("\n")
          : replyContent(listing).split("\n").slice(1);
        expect(rows).toHaveLength(ids.length);
        const argument = "revision_json:" + encoded;
        expect(rows[0]).toBe(overflow ? argument : "`" + argument + "`");
        if (overflow) expect(rows.slice(1)).toEqual(ids.slice(1));
        const selected = namedOption("revision_json", encoded);
        expect(
          yield* invoke("101", [transferServer, selected, namedOption("revision_id", literal)]),
        ).toContain("Choose only one");
        const review = replyContent(yield* invoke("102", [transferServer, selected]));
        expect(review).toContain(argument + " approval:102");
        expect(review).not.toContain(multiline);
        const confirm = transferAction("replace", "102");
        expect(yield* invoke("103", [...confirm, namedOption("revision_id", literal)])).toContain(
          "expired",
        );
        expect(h.queued).toEqual([]);
        expect(yield* invoke("104", [...confirm, selected])).toContain("queued");
        expect(h.queued).toMatchObject([{ historyCopy: { revisionId: multiline } }]);
      }).pipe(Effect.provide(revisionLayer(...ids)), Effect.provide(Unstorage.memoryLayer));
    },
  );
}

it.effect("compares a retained revision separately and requires reviewed draft replacement", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    expect(yield* invoke("99", [transferServer])).toContain("saved");
    const review = yield* invoke("100", historyOptions);
    expect(review).toContain("Live → revision");
    expect(review).toContain("Live → pending draft");
    expect(review).toContain("action:replace");
    expect(review).toContain("/sheet review action:discard");
    expect(review).not.toContain("action:restore");
    expect(yield* invoke("101", historyAction("copy", "100"))).toContain("Review");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("102", historyAction("replace", "100"))).toContain("queued");
    expect(h.queued).toEqual([
      expect.objectContaining({
        historyCopy: {
          revisionId: "saved",
          action: "replace",
          draftDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        expectedDraftVersion: 4,
        configuration: { ...candidate, spreadsheetId: "next-sheet" },
      }),
    ]);
  }).pipe(Effect.provide(transferLayer)),
);

const historyLayer = Layer.merge(
  Layer.sync(Harness, () => makeHarness("active", true, north)),
  Unstorage.memoryLayer,
);

for (const attachment of [false, true]) {
  it.effect(
    "failed history delivery cannot authorize writes · " + (attachment ? "attachment" : "inline"),
    () =>
      Effect.gen(function* () {
        const { invoke, h, delivery, files } = yield* sheetCommandHarness("history");
        delivery.next = Effect.fail(new Error("Discord rejected response"));
        const failed = yield* invoke("100", historyOptions);
        expect(delivery.attempts[0]).toBe(attachment ? "history.txt" : "inline");
        expect(failed).toContain("couldn't complete");
        expect(failed).not.toContain("approval:");
        expect(files).toHaveLength(0);
        const action = attachment ? "replace" : "copy";
        expect(yield* invoke("101", historyAction(action, "100"))).toContain("expired");
        if (!attachment)
          expect(yield* invoke("102", historyAction("restore", "100"))).toContain("expired");
        expect(h.queued).toEqual([]);
        expect(yield* invoke("103", historyOptions)).toContain("approval:103");
        expect(files).toHaveLength(attachment ? 1 : 0);
        expect(yield* invoke("104", historyAction(action, "103"))).toContain("queued");
        expect(h.queued).toHaveLength(1);
      }).pipe(
        Effect.provide(
          Layer.sync(Harness, () =>
            makeHarness(attachment ? "overflow-teams" : "active", true, north, []),
          ),
        ),
        Effect.provide(Unstorage.memoryLayer),
      ),
  );
}

it.effect("a delayed history comparison cannot authorize early or supersede a newer delivery", () =>
  Effect.gen(function* () {
    const { invoke, h, delivery, started, release } = yield* sheetCommandHarness("history");
    delivery.next = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const first = yield* invoke("100", historyOptions).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    expect(yield* invoke("101", historyAction("restore", "100"))).toContain("expired");
    expect(yield* invoke("102", historyOptions)).toContain("approval:102");
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    expect(yield* invoke("103", historyAction("restore", "100"))).toContain("expired");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("104", historyAction("restore", "102"))).toContain("rollback queued");
    expect(h.queued).toHaveLength(1);
  }).pipe(Effect.provide(historyLayer)),
);

it.effect("restores a retained revision once after a private rollback and reset review", () =>
  Effect.gen(function* () {
    const { invoke, h, requests } = yield* sheetCommandHarness("history");
    const review = yield* invoke("100", historyOptions);
    expect(review).toContain("rolls back live settings and resets the shared draft");
    expect(review).toContain("action:restore");
    const confirm = historyAction("restore", "100");
    for (const scope of ["caller", "channel"] as const)
      expect(yield* invoke("101", confirm, scope)).toContain("expired");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("102", confirm)).toContain("rollback queued");
    expect(yield* invoke("103", confirm)).toContain("expired");
    expect(h.queued).toEqual([
      { workspaceId: north, revisionId: "saved", expectedDraftVersion: 4 },
    ]);
    expect(requests.at(-1)).toMatchObject({
      workspaceId: north,
      spreadsheetId: "next-sheet",
      readPolicy: "fresh",
    });
  }).pipe(Effect.provide(historyLayer)),
);

it.effect(
  "allows comparison and copying but never grants restore for an unpublished retained revision",
  () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("history");
      h.previouslyLiveRevisionId = undefined;
      const review = yield* invoke("100", historyOptions);
      expect(review).toContain("Live → revision");
      expect(review).toContain("previously live");
      expect(review).toContain("action:copy");
      expect(review).not.toContain("action:restore");
      expect(requests[0]).toMatchObject({ workspaceId: north, historyRevisionId: "saved" });
      expect(yield* invoke("101", historyAction("restore", "100"))).toContain("Restore disabled");
      h.previouslyLiveRevisionId = "saved";
      expect(yield* invoke("102", historyAction("restore", "100"))).toContain("expired");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("103", historyAction("copy", "100"))).toContain("queued");
      expect(h.queued).toEqual([
        expect.objectContaining({ configuration: { ...candidate, spreadsheetId: "next-sheet" } }),
      ]);
    }).pipe(Effect.provide(historyLayer)),
);

for (const evidence of ["missing", "unconfirmed"]) {
  it.effect("offers a targeted saved candidate review when prior activation is " + evidence, () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      const revisionId = "release.1";
      if (evidence === "missing") h.metadataDenial = "missing";
      else h.previouslyLiveRevisionId = undefined;
      const reply = yield* invoke("100", [transferServer, namedOption("revision_id", revisionId)]);
      expect(reply).toContain("If this saved revision matches the current draft");
      expect(reply).toContain("revision_id:" + revisionId + " approval:100");
      expect(reply).toContain("/sheet review revision_id:" + revisionId + " server:" + north);
      expect(reply).toContain("Restore disabled");
      expect(reply).not.toContain("action:restore");
      if (evidence === "missing") expect(reply).toContain("Could not verify");
      expect(replyContent(reply).length).toBeLessThanOrEqual(2000);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () => makeHarness("active", true, north, [], longEntry, ["release.1"])),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect(
  "renders Markdown revision IDs literally in history, candidate review and rollback guidance",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");

      h.metadataDenial = "missing";
      const options = [transferServer, namedOption("revision_id", "__release__")];
      const review = yield* invoke("100", options);

      expect(replyContent(review)).toContain(
        "`/sheet history server:" + north + " revision_id:__release__ approval:100`",
      );
      expect(replyContent(review)).toContain(
        "`/sheet review revision_id:__release__ server:" + north + "`",
      );
      expect(review).toContain('"allowed_mentions":{"parse":[]}');
      expect(replyContent(review).length).toBeLessThanOrEqual(2000);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () =>
          makeHarness("active", true, north, [], longEntry, ["__release__"]),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

it.effect("keeps history recovery guidance bounded without inventing a truncated revision ID", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    h.metadataDenial = "missing";
    const content = replyContent(
      yield* invoke("100", [transferServer, namedOption("revision_id", "x".repeat(2000))]),
    );
    expect(content.length).toBeLessThanOrEqual(2000);
    expect(content).toContain("enter the exact revision_id");
    expect(content).not.toContain("revision_id:xxx");
    expect(content).not.toContain("action:restore");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(
      Layer.sync(Harness, () =>
        makeHarness("active", true, north, [], longEntry, ["x".repeat(2000)]),
      ),
    ),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("rechecks prior activation for the exact retained revision before dispatch", () =>
  Effect.gen(function* () {
    const { invoke, h, requests } = yield* sheetCommandHarness("history");
    expect(yield* invoke("100", historyOptions)).toContain("action:restore");
    h.previouslyLiveRevisionId = "other";
    expect(yield* invoke("101", historyAction("restore", "100"))).toContain("Restore disabled");
    expect(requests.map((r) => r.historyRevisionId)).toEqual(["saved", "saved"]);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(historyLayer)),
);

it.effect("keeps a retained revision available for repair after a tab is deleted", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    h.tabId = 9;
    const review = yield* invoke("100", historyOptions);
    expect(review).toContain("Live → revision");
    expect(review).toContain("Restore disabled");
    expect(review).toContain("action:copy");
    expect(review).not.toContain("action:restore");
    expect(yield* invoke("101", historyAction("restore", "100"))).toContain("disabled");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("102", historyAction("copy", "100"))).toContain("queued");
    expect(h.queued).toEqual([
      expect.objectContaining({
        historyCopy: {
          revisionId: "saved",
          action: "copy",
          draftDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
        expectedDraftVersion: 4,
        configuration: { ...candidate, spreadsheetId: "next-sheet" },
      }),
    ]);
  }).pipe(Effect.provide(historyLayer)),
);

const expiredHistory = `Review changed or expired. Run /sheet history server:${north} again.`;
for (const [change, expected] of [
  ["expiry", expiredHistory],
  ["draft", expiredHistory],
  ["grid", "Restore disabled. A tab or range is unavailable. Copy to draft for repair."],
  [
    "file",
    `Restore disabled. Could not verify the spreadsheet or confirm this revision was previously live. Copy to draft for repair. If this saved revision matches the current draft, use \`/sheet review revision_id:saved server:${north}\``,
  ],
  ["access", selectionDenied],
] as const) {
  it.effect("rejects retained revision approval after " + change, () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      expect(yield* invoke("100", historyOptions)).toContain("action:restore");
      if (change === "expiry") yield* TestClock.adjust("6 minutes");
      if (change === "draft") h.advanceDraft();
      if (change === "grid") h.columnCount = 1;
      if (change === "file") h.unverified = true;
      if (change === "access") h.revoke();
      const reply = yield* invoke("101", historyAction("restore", "100"));
      expect(replyContent(reply)).toBe(expected);
      expect(reply).not.toMatch(/next-sheet|live-sheet|r1|queued/);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(historyLayer)),
  );
}

it.effect(
  "keeps retained revision restore blocked through export and refreshes after a separate discard",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      const backup = yield* sheetCommandHarness("export");
      const discard = yield* sheetCommandHarness("discard");
      expect(yield* invoke("100", historyOptions)).toContain("Restore disabled");
      yield* backup.invoke("101", [transferServer, namedOption("source", "draft")]);
      expect(backup.files).toHaveLength(1);
      expect(yield* invoke("102", historyAction("restore", "100"))).toContain(
        "Resolve pending work",
      );
      expect(yield* discard.invoke("103", [transferServer])).toContain("confirm:103");
      expect(h.queued).toEqual([]);
      expect(
        yield* discard.invoke("104", [transferServer, namedOption("confirm", "103")]),
      ).toContain("discard queued");
      h.finishDiscard();
      expect(yield* invoke("105", historyAction("restore", "100"))).toContain("expired");
      expect(yield* invoke("106", historyOptions)).toContain("action:restore");
      expect(yield* invoke("107", historyAction("restore", "106"))).toContain("rollback queued");
      expect(h.queued).toEqual([
        expect.objectContaining({ expectedDraftVersion: 4 }),
        { workspaceId: north, revisionId: "saved", expectedDraftVersion: 5 },
      ]);
    }).pipe(Effect.provide(transferLayer)),
);

it.effect("reviews diagnostics alone privately before discard and requires refreshed history", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    const discard = yield* sheetCommandHarness("discard");
    const blocked = yield* invoke("100", historyOptions);
    expect(blocked).toContain("Restore disabled");
    expect(blocked).toContain("2 diagnostics pending");
    expect(blocked).not.toMatch(/private-path|private-message|action:restore/);
    const review = yield* discard.invoke("101", [transferServer]);
    expect(review).toContain("Discard will remove 2 diagnostics.");
    expect(review).not.toMatch(/baseline|private-path|private-message|Conflict/);
    expect(review).toContain("confirm:101 server:" + north);
    expect(discard.files).toEqual([]);
    expect(h.queued).toEqual([]);
    expect(yield* discard.invoke("102", discardConfirmation("101"))).toContain("discard queued");
    expect(h.queued).toEqual([
      { workspaceId: north, expectedDraftVersion: 4, expectedBaselineDigest: null },
    ]);
    h.finishDiscard();
    expect(yield* discard.invoke("103", [transferServer])).toContain(
      "no Sheet Configuration draft",
    );
    expect(replyContent(yield* invoke("104", historyAction("restore", "100")))).toBe(
      expiredHistory,
    );
    expect(h.queued).toHaveLength(1);
    const refreshed = yield* invoke("105", historyOptions);
    expect(refreshed).toContain("Draft v5");
    expect(refreshed).toContain("action:restore");
    expect(refreshed).not.toContain("diagnostics pending");
    expect(yield* invoke("106", historyAction("restore", "105"))).toContain("rollback queued");
    expect(h.queued.at(-1)).toEqual({
      workspaceId: north,
      expectedDraftVersion: 5,
      revisionId: "saved",
    });
  }).pipe(
    Effect.provide(
      Layer.sync(Harness, () => {
        const diagnostics = ["private-path-1", "private-path-2"].map((path) => ({
          code: "Conflict",
          severity: "error",
          path,
          message: "private-message",
        }));
        const h = makeHarness("live-only", true, north, diagnostics);
        h.revisionSaved("saved");
        return {
          ...h,
          finishDiscard: () => {
            diagnostics.length = 0;
            h.finishDiscard();
          },
        };
      }),
    ),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("keeps the selected server in history comparison instructions remotely and in DMs", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    const command = "/sheet history revision_id:<ID> server:" + north;
    expect(h.interaction.guild?.id).toBe(south);
    expect(yield* invoke("100", [transferServer])).toContain(command);
    delete h.interaction.guild;
    h.interaction.channel.type = ChannelType.DM;
    expect(yield* invoke("101", [transferServer])).toContain(command);
    expect(h.reads).not.toContain(south);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(historyLayer)),
);

for (const destination of ["remote", "DM"]) {
  it.effect("targets history recovery commands at the selected server in " + destination, () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      if (destination === "DM") {
        delete h.interaction.guild;
        h.interaction.channel.type = ChannelType.DM;
      }
      const review = yield* invoke("100", historyOptions);
      expect(review).toContain("/sheet export source:draft server:" + north);
      expect(review).toContain("/sheet review action:discard server:" + north);
      expect(review).toContain("/sheet connect server:" + north + " spreadsheet:<ID>");
      const blocked = yield* invoke("101", historyAction("restore", "100"));
      expect(blocked).toContain("/sheet review action:discard server:" + north);
      expect(blocked).toContain("/sheet history server:" + north);
      expect(yield* invoke("102", historyAction("replace", "wrong"))).toContain(
        "/sheet history server:" + north,
      );
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(transferLayer)),
  );
}

for (const pending of ["baseline", "diagnostics"]) {
  it.effect("reports pending " + pending + " when draft fields match live", () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      if (pending === "baseline") h.changeBaseline("private-baseline");
      const review = yield* invoke("100", historyOptions);
      expect(review).toContain("No pending field changes");
      expect(review).toContain(pending === "baseline" ? "Saved baseline" : "1 diagnostic");
      expect(review).toContain("action:replace");
      expect(review).toContain("Restore disabled");
      expect(review).not.toMatch(
        /No pending changes|private-baseline|private-message|private-path|action:restore/,
      );
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () =>
          makeHarness(
            "active",
            true,
            north,
            pending === "baseline"
              ? []
              : [
                  {
                    code: "Conflict",
                    severity: "error",
                    path: "private-path",
                    message: "private-message",
                  },
                ],
          ),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

it.effect("keeps stored history available to managers when only Sheets denies access", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    h.metadataDenial = "spreadsheet";
    const review = yield* invoke("100", historyOptions);
    expect(review).toContain("Live → revision");
    expect(review).toContain("action:copy");
    expect(review).toContain("Restore disabled");
    expect(review).not.toMatch(/action:restore|private details/);
    expect(yield* invoke("101", historyAction("restore", "100"))).toContain("Restore disabled");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("102", historyAction("copy", "100"))).toContain("queued");
    expect(h.queued).toEqual([
      expect.objectContaining({
        workspaceId: north,
        historyCopy: expect.objectContaining({ revisionId: "saved", action: "copy" }),
      }),
    ]);
  }).pipe(Effect.provide(historyLayer)),
);

it.effect(
  "stops history comparison and copy when the metadata workflow reports workspace revocation",
  () =>
    Effect.gen(function* () {
      const { invoke, h, files } = yield* sheetCommandHarness("history");
      expect(yield* invoke("100", historyOptions)).toContain("action:copy");
      h.metadataDenial = "workspace";
      for (const reply of [
        yield* invoke("101", historyAction("copy", "100")),
        yield* invoke("102", historyOptions),
      ]) {
        expect(reply).toContain(selectionDenied);
        expect(reply).not.toMatch(/next-sheet|live-sheet|r1|approval:|draft|saved|private details/);
      }
      expect(files).toEqual([]);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(historyLayer)),
);

it.effect("rechecks workspace access after Sheets denies a history copy", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release } = yield* sheetCommandHarness("history");
    expect(yield* invoke("100", historyOptions)).toContain("action:copy");
    h.metadataDenial = "spreadsheet";
    h.blockNextSubmission = true;
    const copy = yield* invoke("101", historyAction("copy", "100")).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    h.revoke();
    yield* Deferred.succeed(release, undefined);
    const reply = yield* Fiber.join(copy);
    expect(reply).toContain(selectionDenied);
    expect(reply).not.toMatch(/next-sheet|live-sheet|r1|approval:|draft|saved|private details/);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(historyLayer)),
);

it.effect("withholds history when workspace verification times out after a Sheets denial", () =>
  Effect.gen(function* () {
    const h = makeHarness("active", true, north);
    h.metadataDenial = "spreadsheet";
    const { invoke, files } = yield* sheetCommandHarness("history").pipe(
      Effect.provideService(Harness, {
        ...h,
        client: {
          ...h.client,
          observeAuthorizationLoadWorkspaceCapabilities: (...args) =>
            h.metadata.observations
              ? Stream.never
              : h.client.observeAuthorizationLoadWorkspaceCapabilities(...args),
        },
      }),
    );
    const comparing = yield* invoke("100", historyOptions).pipe(Effect.forkChild);
    yield* TestClock.adjust("61 seconds");
    const reply = yield* Fiber.join(comparing);
    expect(reply).toContain(selectionDenied);
    expect(reply).not.toMatch(/next-sheet|live-sheet|r1|approval:|draft|saved|private details/);
    expect(files).toEqual([]);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("hides retained revision details when access ends during spreadsheet verification", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release } = yield* sheetCommandHarness("history");
    h.blockNextSubmission = true;
    const comparing = yield* invoke("100", historyOptions).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    h.revoke();
    yield* Deferred.succeed(release, undefined);
    const denial = yield* Fiber.join(comparing);
    expect(denial).toContain(selectionDenied);
    expect(denial).not.toMatch(/next-sheet|live-sheet|r1|approval:|draft|saved/);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(historyLayer)),
);

it.effect("does not borrow live timing to restore a retained revision without an anchor", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("history");
    const review = yield* invoke("100", historyOptions);
    expect(review).toContain("schedule timing");
    expect(review).toContain("action:copy");
    expect(yield* invoke("101", historyAction("restore", "100"))).toContain("Restore disabled");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("historical-only", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("follows North's save prompt from writable South without changing South", () =>
  Effect.gen(function* () {
    const status = yield* sheetCommandHarness("status");
    const reply = yield* status.invoke("200", [
      namedOption("server", choiceValue({ id: north, name: "North" })),
    ]);
    const target = /\/sheet review action:save server:(\d+)/.exec(reply)?.[1];
    expect(target).toBe(north);
    const save = yield* sheetCommandHarness("save");
    expect(yield* save.invoke("201", [namedOption("server", target!)])).toContain("revision save");
    expect(save.h.queued).toMatchObject([{ workspaceId: north, expectedDraftVersion: 4 }]);
    expect(save.h.reads).not.toContain(south);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, [north, south]))),
    Effect.provide(Unstorage.memoryLayer),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://host" })),
    ),
  ),
);

for (const path of [
  "import",
  "history",
  "review",
  "export",
  "edit",
  "check",
  "connect",
  "status",
] as const) {
  it.effect(
    "rejects stale server choices on /sheet " + path + " without falling back to South",
    () =>
      Effect.gen(function* () {
        const { invoke, h, files, requests } = yield* sheetCommandHarness(path);
        const selected = choiceValue({ id: north, name: h.serverName });
        h.serverName = "Renamed";
        const reply = yield* invoke("250", [
          namedOption("server", selected),
          ...(path === "connect" ? [namedOption("spreadsheet", "next-sheet")] : []),
          ...(path === "review" ? [namedOption("revision_id", "saved")] : []),
        ]);
        expect(replyContent(reply)).toBe(selectionDenied);
        expect(files).toEqual([]);
        expect(requests).toEqual([]);
        expect(h.reads).toEqual([]);
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(transferLayer)),
  );
}

it.effect(
  "denies unresolved edit choices without falling back to a writable invocation server",
  () =>
    Effect.gen(function* () {
      const { invoke, h, files, requests } = yield* sheetCommandHarness("edit");
      const invalid = namedOption("server", "malformed");
      expect(replyContent(yield* invoke("251", [invalid]))).toBe(selectionDenied);
      const valid = namedOption("server", choiceValue({ id: north, name: h.serverName }));
      h.revoke();
      expect(replyContent(yield* invoke("252", [valid]))).toBe(selectionDenied);
      expect(
        replyContent(
          yield* invoke("253", [invalid, { type: Kind.Boolean, name: "cancel", value: true }]),
        ),
      ).toBe("Cancelled. Nothing was saved.");
      expect(h.reads).toEqual([]);
      expect(requests).toEqual([]);
      expect(files).toEqual([]);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, [north, south]))),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

it.effect("rechecks the server choice before resuming a private edit", () =>
  Effect.gen(function* () {
    const { invoke, h, resume, requests } = yield* sheetCommandHarness("edit");
    const selected = namedOption("server", choiceValue({ id: north, name: h.serverName }));
    const opening = yield* Effect.forkChild(
      invoke("255", [selected, namedOption("group", "schedules")]),
    );
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(opening)).toContain("resume:true");
    const reads = [...h.reads];
    const checks = [...requests];
    h.serverName = "Renamed";
    expect(replyContent(yield* invoke("256", [resume]))).toBe(selectionDenied);
    expect(h.reads).toEqual(reads);
    expect(requests).toEqual(checks);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("correction", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect("prompts for a missing edit server in DMs without reading any workspace", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("edit");
    delete h.interaction.guild;
    expect(replyContent(yield* invoke("254", []))).toBe(
      "Choose an accessible server in /sheet edit.",
    );
    expect(h.reads).toEqual([]);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(transferLayer)),
);

const connectLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ SHEET_WEB_BASE_URL: "https://example.org" }),
);
const connectInput = (file: string, action = "preview", approval?: string) => [
  transferServer,
  namedOption("spreadsheet", file),
  namedOption("action", action),
  ...(approval ? [namedOption("approval", approval)] : []),
];

// The provider boundary returns only metadata after consent. Exercise the real
// ticket transaction and mapping checks separately in sheetConsent.test.ts.
const googleHandoff = (file: string, replacing = false, cancellation = "cancelled") => {
  let cancelled = false;
  const ticket = "123e4567-e89b-42d3-a456-426614174002";
  const reference = {
    invocationId: workflowInvocationIdFromString("123e4567-e89b-42d3-a456-426614174001"),
    contractIdentity: SheetsVerifyMetadata.identity,
    wireVersion: SheetsVerifyMetadata.wireVersion,
  };
  let requested: string | undefined;
  let verified = false;
  let staged = false;
  let approved = 0;
  let nonce = crypto.randomUUID();
  const verifiedPreview = (now: Date) => {
    const review = {
      liveId: "live-sheet",
      pendingId: staged ? file : null,
      approved,
      total: 2,
      staged,
      path: approved === 0 ? "users.userIds" : "users.userSheetNames",
      liveRange: "tab 0!B8:B",
      proposed: "'Day Two'!B8:B (tab 0)",
      repair: false,
      fingerprint: "digest",
    };
    return {
      nonce,
      title: "Tournament",
      tabNames: ["Day Two"],
      verifiedAt: now.toISOString(),
      ...(replacing ? { review } : {}),
    };
  };
  const metadata: SheetWorkflowHttpClientShape["sheetsVerifyMetadata"] = {
    enqueue: (input) => {
      expect(input.workspaceId).toBe(north);
      expect(input.spreadsheetId).toBe(file);
      const turn = input.continuation;
      if (turn) expect(turn.ticket).toBe(ticket);
      if (turn && !["resume", "cancel"].includes(turn.action)) expect(turn.nonce).toBe(nonce);
      if (turn?.action === "cancel") cancelled = true;
      requested = turn?.action ?? "preview";
      return Effect.succeed(reference);
    },
    get: () => {
      if (requested === "cancel" && cancellation === "transport")
        return Stream.fail(
          new WorkflowTransportUnavailable({
            operation: "Observe",
            message: "private provider failure",
            retryable: true,
          }),
        );
      const now = new Date();
      const value = Schema.decodeUnknownSync(SheetsVerifyMetadata.success)({
        workspaceId: north,
        spreadsheetId: file,
        ticket,
        ...(requested === "resume" && verified ? { preview: verifiedPreview(now) } : {}),
        ...(requested === "cancel" && cancellation !== "uncertain" ? { cancellation } : {}),
      });
      return Stream.make(
        Option.some({
          reference,
          result: { _tag: "Success" as const, value, completedAt: now },
          submittedAt: now,
          updatedAt: now,
        }),
      );
    },
    list: () => Stream.never,
  };
  return {
    metadata,
    draft: starterSheetConfiguration(file),
    authorize: (action: "preview" | "stage" | "replace" | "approve") => {
      expect(requested).toBe(action);
      verified = true;
      nonce = crypto.randomUUID();
      if (action === "replace" || action === "stage") staged = true;
      if (action === "approve") approved++;
    },
    cancelled: () => cancelled,
    staged: () => staged,
    approved: () => approved,
  };
};

const GoogleHandoff = Context.Service<ReturnType<typeof googleHandoff>>("test/GoogleHandoff");
const replacementLayer = (outcome?: string) =>
  Layer.sync(GoogleHandoff, () => googleHandoff("replacement", true, outcome));
const setupHandoffLayer = Layer.sync(GoogleHandoff, () => googleHandoff("live-sheet"));
const replacementInput = (action: string, approval?: string) =>
  connectInput("replacement", action, approval);

it.effect("stages a same-title replacement, approves one mapping and blocks publication", () =>
  Effect.gen(function* () {
    const handoff = yield* GoogleHandoff;
    const twoRanges = { ...live, teams: [], schedules: [] };
    const layer = Layer.sync(Harness, () => {
      const h = makeHarness("active", true, north);
      return {
        ...h,
        client: {
          ...h.client,
          getSheetConfigurationRevisions: (id) =>
            h.client
              .getSheetConfigurationRevisions(id)
              .pipe(Effect.map((rows) => rows.map((r) => ({ ...r, configuration: twoRanges })))),
          getSheetConfiguration: (id: string) =>
            h.client.getSheetConfiguration(id).pipe(
              Effect.map(
                Option.map((row) =>
                  handoff.staged()
                    ? {
                        ...row,
                        draft: { ...twoRanges, spreadsheetId: "replacement" },
                        diagnostics: [replacementProgressDiagnostic(handoff.approved(), 2)],
                      }
                    : { ...row, draft: twoRanges },
                ),
              ),
            ),
        },
      };
    });
    yield* Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("connect", {
        sheetsVerifyMetadata: handoff.metadata,
      });
      expect(yield* invoke("100", replacementInput("preview"))).toContain(
        "action:resume approval:100",
      );
      handoff.authorize("preview");
      const preview = yield* invoke("101", replacementInput("resume", "100"));
      expect(preview).toContain("Tournament");
      expect(preview).toContain("action:replace approval:101");
      expect(yield* invoke("102", replacementInput("replace", "101"), "caller")).toContain(
        "expired",
      );
      expect(yield* invoke("103", replacementInput("replace", "101"))).toContain(
        "Authorize Google",
      );
      expect(handoff.staged()).toBe(false);
      handoff.authorize("replace");
      h.advanceDraft();
      const staged = yield* invoke("104", replacementInput("resume", "103"));
      for (const detail of ["0 of 2", "users.userIds", "action:approve approval:104"])
        expect(staged).toContain(detail);
      expect(yield* invoke("105", replacementInput("approve", "104"))).toContain(
        "Authorize Google",
      );
      expect(handoff.approved()).toBe(0);
      handoff.authorize("approve");
      h.advanceDraft();
      const remaining = yield* invoke("106", replacementInput("resume", "105"));
      expect(remaining).toContain("1 of 2 approved");
      expect(remaining).toContain("users.userSheetNames");
      const save = yield* sheetCommandHarness("save");
      expect(yield* save.invoke("107", [transferServer])).toContain("1 of 2 approved");
      const review = yield* sheetCommandHarness("review");
      expect(
        yield* review.invoke("108", [
          transferServer,
          namedOption("revision_id", "saved"),
          namedOption("approval", "101"),
        ]),
      ).toContain("1 of 2 approved");
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(layer),
      Effect.provide(Unstorage.memoryLayer),
      Effect.provide(connectLayer),
    );
  }).pipe(Effect.provide(replacementLayer())),
);

it.effect(
  "carries one connected draft through all five private edit groups and a complete check",
  () =>
    Effect.gen(function* () {
      const handoff = yield* GoogleHandoff;
      const setup = Layer.sync(Harness, () => {
        const h = makeHarness("initial", true, north, []);
        h.metadata.observations = 1;
        return {
          ...h,
          client: {
            ...h.client,
            getSheetConfiguration: (id: string) =>
              handoff.staged()
                ? h.client.getSheetConfiguration(id).pipe(
                    Effect.map(
                      Option.map((current) => ({
                        ...current,
                        draft: handoff.draft,
                        draftVersion: current.draftVersion - 3,
                      })),
                    ),
                  )
                : Effect.succeed(Option.none()),
            getWorkspaceConfig: () => Effect.succeed(Option.none()),
          },
        };
      });
      yield* Effect.gen(function* () {
        const connection = yield* sheetCommandHarness("connect", {
          sheetsVerifyMetadata: handoff.metadata,
        });
        const begin = yield* connection.invoke("7900", connectInput("live-sheet"));
        expect(begin).toContain("connect=google");
        handoff.authorize("preview");
        expect(
          yield* connection.invoke("7901", connectInput("live-sheet", "resume", "7900")),
        ).toContain("action:stage approval:7901");
        expect(
          yield* connection.invoke("7902", connectInput("live-sheet", "stage", "7901")),
        ).toContain("Authorize Google");
        expect(handoff.staged()).toBe(false);
        handoff.authorize("stage");
        expect(handoff.draft.schedules).toEqual([]);
        const { invoke, h, start } = yield* sheetCommandHarness("edit");
        const groups = [
          [
            namedOption("group", "schedules"),
            roomOption("Room A"),
            dayOption(2),
            namedOption("field", "add"),
            namedOption("tab", "Day Two"),
            namedOption("range", "A8:A,D8:D,E8:E,F8:F,G8"),
          ],
          [usersGroup, namedOption("field", "ids"), namedOption("range", "'Day Two'!B8:B")],
          [usersGroup, namedOption("field", "names"), namedOption("range", "'Day Two'!C8:C")],
          [namedOption("group", "event"), ...eventCorrection],
          [
            namedOption("group", "teams"),
            namedOption("name", "Green"),
            namedOption("tab", "Day Two"),
            namedOption("users", "C8:C"),
            namedOption("team_name", "A1"),
            namedOption("isv", "D8:D,E8:E,F8:F"),
          ],
          [
            namedOption("group", "runners"),
            namedOption("name", "Kai"),
            namedOption("hours", "3-4,8-10"),
          ],
          [
            namedOption("group", "teams"),
            namedOption("name", "Sky"),
            namedOption("copy_from", "Green"),
          ],
          [
            namedOption("group", "runners"),
            namedOption("name", "Mika"),
            namedOption("copy_from", "Kai"),
          ],
          [
            namedOption("group", "runners"),
            namedOption("name", "Mika"),
            namedOption("field", "before"),
            namedOption("range", "Kai"),
          ],
          [
            namedOption("group", "runners"),
            namedOption("name", "Mika"),
            namedOption("field", "remove"),
          ],
          [
            namedOption("group", "teams"),
            namedOption("name", "Sky"),
            namedOption("field", "remove"),
          ],
          [
            namedOption("group", "event"),
            namedOption("time_zone", "Asia/Bangkok"),
            namedOption("current_zone", "UTC"),
            namedOption("local_start", "1970-01-02 08:00"),
          ],
        ];
        for (const [index, options] of groups.entries()) {
          const id = String(8000 + 2 * index);
          const preview = yield* invoke(id, [start[0]!, ...options]);
          expect(preview).toContain("save_to_draft:" + id);
          if (index === 6) expect(preview).toContain("share cells");
          if (index === 7) expect(preview).toContain("3–4, 8–10");
          if (index === 8) expect(preview).toContain("Mika → Kai");
          if (index === 9) expect(preview).toContain("Mika");
          if (index === 11) expect(preview).toContain("UTC");
          expect(h.queued).toHaveLength(index);
          const receipt = yield* invoke(String(Number(id) + 1), [namedOption("save_to_draft", id)]);
          expect(receipt).toContain("Save to draft queued");
          expect(receipt).toContain("/sheet status server:" + north);
          expect(h.queued).toHaveLength(index + 1);
          const write = h.queued[index];
          expect(write).toMatchObject({ workspaceId: north, expectedDraftVersion: 1 + index });
          handoff.draft = applySetupWrite(handoff.draft, write);
          h.advanceDraft();
        }
        expect(handoff.draft).toMatchObject({
          users: { userSheetNames: { startColumn: 2 } },
          schedules: [{ fillRange: { startColumn: 3 } }],
          teams: [{ name: "Green" }],
          runners: [
            {
              name: "Kai",
              hours: [
                { start: 3, end: 4 },
                { start: 8, end: 10 },
              ],
            },
          ],
          event: { startTimeEpochMs: 90000000 },
        });
        const check = yield* sheetCommandHarness("check");
        const result = yield* check.invoke("8020", [namedOption("server", "north-choice")]);
        expect(result).toContain("Draft v" + (1 + groups.length));
        expect(result).toContain("Readiness: ready");
        expect(h.queued).toHaveLength(groups.length);
      }).pipe(
        Effect.provide(setup),
        Effect.provide(Unstorage.memoryLayer),
        Effect.provide(connectLayer),
      );
    }).pipe(Effect.provide(setupHandoffLayer)),
);

const applySetupWrite = (draft: WebSheetConfiguration, write: unknown): WebSheetConfiguration => {
  if (Schema.is(SheetConfigurationSaveDraftInput)(write))
    return Schema.decodeUnknownSync(WebSheetConfiguration)(write.configuration);
  const { edit } = Schema.decodeUnknownSync(SheetConfigurationEditDraftInput)(write);
  return Match.value(edit).pipe(
    Match.when(
      { kind: "setEventStartTime" },
      (edit) =>
        ({
          ...draft,
          schemaVersion: 2,
          event: {
            startTimeEpochMs: edit.value,
            scheduleTimeReference: scheduleTimeReferenceMetadataForEvent({
              startTimeEpochMs: edit.value,
            }),
          },
        }) satisfies WebSheetConfiguration,
    ),
    Match.when({ kind: "setRange" }, (edit) => {
      const range = parseSheetRange(edit.a1, 0);
      if (!range) throw new Error("Invalid setup range");
      if (edit.path === "users.userSheetNames")
        return { ...draft, users: { ...draft.users, userSheetNames: range } };
      expect(edit.path).toBe("users.userIds");
      return { ...draft, users: { ...draft.users, userIds: range } };
    }),
    Match.orElse(() => {
      throw new Error("Unexpected setup edit");
    }),
  );
};

it.effect("rechecks a selected server after a JSON preview before accepting the replacement", () =>
  Effect.gen(function* () {
    const upload = { text: JSON.stringify(portable), size: 100, status: 200 };
    const { invoke, h } = yield* sheetCommandHarness("import", {}, upload);
    const selected = choiceValue({ id: north, name: h.serverName });
    const preview = yield* invoke("301", [namedOption("server", selected), transferFile]);
    expect(preview).toContain("/sheet import server:" + north + " approval:301");
    h.revoke();
    const denied = yield* invoke("302", transferAction("replace", "301", selected));
    expect(denied).toContain(selectionDenied);
    expect(denied).not.toMatch(/live-sheet|proposal.json|next-sheet/);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(transferLayer)),
);

it.effect(
  "adds only intentional new schedules and refuses duplicate, mismatched or changed mappings",
  () =>
    Effect.gen(function* () {
      const { invoke, h, start } = yield* sheetCommandHarness("edit");
      h.metadata.observations = 1;
      const add = [
        ...start,
        roomOption("Room A"),
        dayOption(2),
        namedOption("field", "add"),
        namedOption("tab", "Day Two"),
      ];
      expect(
        yield* invoke("9101", [...add, namedOption("range", "B8:B,D8:D,E8:E,F8:F,G8")]),
      ).toContain("already exists");
      expect(
        yield* invoke("9102", [...add, namedOption("range", "A8:A,D8:D9,E8:E,F8:F,G8")]),
      ).toContain("Expected");
      expect(
        yield* invoke("9103", [...add, namedOption("range", "A8:A,D8:D,E8:E,F8:F,G8")]),
      ).toContain("save_to_draft:9103");
      h.tabId = 1;
      expect(yield* invoke("9104", [namedOption("save_to_draft", "9103")])).not.toContain("queued");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "expires a private connection before a delayed return and rejects a different caller",
  () =>
    Effect.gen(function* () {
      const handoff = yield* GoogleHandoff;
      const { invoke, h } = yield* sheetCommandHarness("connect", {
        sheetsVerifyMetadata: handoff.metadata,
      });
      expect(yield* invoke("240", connectInput("replacement"))).toContain(
        "action:resume approval:240",
      );
      handoff.authorize("preview");
      const resume = connectInput("replacement", "resume", "240");
      expect(yield* invoke("241", resume, "caller")).toContain("expired");
      yield* TestClock.adjust("5 minutes");
      expect(yield* invoke("242", resume)).toContain("expired");
      expect(yield* invoke("243", connectInput("replacement", "cancel", "240"))).toContain(
        "expired",
      );
      expect(handoff.cancelled()).toBe(false);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(replacementLayer()),
      Effect.provide(transferLayer),
      Effect.provide(connectLayer),
    ),
);

it.effect(
  "cancels a pending Google link across all private handles and hides other callers' numbers",
  () =>
    Effect.gen(function* () {
      const handoff = yield* GoogleHandoff;
      const { invoke, h } = yield* sheetCommandHarness("connect", {
        sheetsVerifyMetadata: handoff.metadata,
      });
      expect(yield* invoke("300", replacementInput("preview"))).toContain("approval:300");
      handoff.authorize("preview");
      expect(yield* invoke("301", replacementInput("resume", "300"))).toContain("approval:301");
      expect(yield* invoke("302", replacementInput("replace", "301"))).toContain(
        "Authorize Google",
      );
      expect(yield* invoke("303", replacementInput("cancel"))).toContain("approval number");
      const unknown = yield* invoke("304", replacementInput("cancel", "999"));
      expect(unknown).toContain("Unknown");
      expect(yield* invoke("305", replacementInput("cancel", "302"), "caller")).toEqual(unknown);
      expect(yield* invoke("306", replacementInput("cancel", "302"), "channel")).toEqual(unknown);
      expect(yield* invoke("307", replacementInput("cancel", "302"))).toContain("Cancelled");
      expect(handoff.cancelled()).toBe(true);
      for (const id of ["300", "301", "302"])
        expect(yield* invoke("4" + id, replacementInput("resume", id))).toContain("expired");
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(replacementLayer()),
      Effect.provide(transferLayer),
      Effect.provide(connectLayer),
    ),
);

for (const [outcome, message] of [
  ["stopped", "Previously staged work"],
  ["committed", "already completed"],
  ["expired", "expired"],
  ["unknown", "Unknown connection number"],
  ["uncertain", "Could not confirm cancellation"],
  ["transport", "Could not confirm cancellation"],
] as const) {
  it.effect("reports a " + outcome + " consent cancellation without suggesting rollback", () =>
    Effect.gen(function* () {
      const handoff = yield* GoogleHandoff;
      const { invoke, h } = yield* sheetCommandHarness("connect", {
        sheetsVerifyMetadata: handoff.metadata,
      });
      expect(yield* invoke("400", connectInput("replacement"))).toContain("approval:400");
      const reply = yield* invoke("401", connectInput("replacement", "cancel", "400"));
      expect(reply).toContain(message);
      expect(reply).not.toMatch(
        /Cancelled|Nothing was saved|Tournament|approval:|private provider failure/,
      );
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(replacementLayer(outcome)),
      Effect.provide(transferLayer),
      Effect.provide(connectLayer),
    ),
  );
}
it.effect("checks current management rights before cancelling a known ticket", () =>
  Effect.gen(function* () {
    const handoff = yield* GoogleHandoff;
    const { invoke, h } = yield* sheetCommandHarness("connect", {
      sheetsVerifyMetadata: handoff.metadata,
    });
    yield* invoke("500", connectInput("replacement"));
    h.revoke();
    expect(yield* invoke("501", connectInput("replacement", "cancel", "500"))).toContain(
      selectionDenied,
    );
    expect(handoff.cancelled()).toBe(false);
  }).pipe(
    Effect.provide(replacementLayer()),
    Effect.provide(transferLayer),
    Effect.provide(connectLayer),
  ),
);

const focusedFill = [
  namedOption("server", "north-choice"),
  namedOption("focus", "fill"),
  roomOption("Room A"),
  dayOption(2),
];

it.effect(
  "shows a private focused pass beside a failing complete draft and checks live independently",
  () =>
    Effect.gen(function* () {
      const { invoke, requests, h } = yield* sheetCommandHarness("check");
      const focused = yield* invoke("8201", focusedFill);
      for (const part of [
        north,
        "File next-sheet",
        "Draft v4",
        "Focused check",
        "fill + hours",
        "Room A",
        "Day 2",
        "UTC",
        "Configuration: passed",
        "Provider: verified",
        "Focused result: passed",
        "Workspace readiness: not assessed",
      ])
        expect(focused).toContain(part);
      expect(focused).not.toMatch(/users\.userIds|Readiness: ready|shared cells/);
      const complete = yield* invoke("8202", [transferServer]);
      expect(complete).toContain("Full configuration check");
      expect(complete).toContain("users.userIds");
      expect(complete).toContain("Readiness: blocked");
      const names = yield* invoke("8203", [transferServer, namedOption("focus", "names")]);
      expect(names).toContain("users.userIds");
      expect(names).toContain("Expected 1 column, got 0.");
      expect(names).toContain("Focused result: blocked");
      const active = yield* invoke("8204", [...focusedFill, namedOption("action", "live")]);
      expect(active).toContain("File live-sheet · Live revision r1");
      expect(active).toContain("Focused result: passed");
      expect(requests.map((r) => r.spreadsheetId)).toEqual([
        "next-sheet",
        "next-sheet",
        "next-sheet",
        "live-sheet",
      ]);
      for (const request of requests)
        expect(request).toMatchObject({ workspaceId: north, readPolicy: "fresh" });
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("invalid", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

it.effect(
  "checks dependent fill dimensions from hours and preserves local findings during an outage",
  () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("check");
      const hours = [transferServer, namedOption("focus", "hours")];
      const mismatch = yield* invoke("8210", hours);
      expect(mismatch).toContain("Expected 93 hour rows, got 92 fill rows");
      expect(mismatch).toContain("Provider: verified");
      expect(mismatch).toContain("Focused result: blocked");
      const complete = yield* invoke("8211", [transferServer]);
      expect(complete).toContain("Readiness: blocked");
      h.metadataFailure = true;
      const unavailable = yield* invoke("8212", [transferServer, namedOption("focus", "names")]);
      expect(unavailable).toContain("Configuration: passed");
      expect(unavailable).toContain("Provider: unverified");
      expect(unavailable).toContain("Focused result: blocked");
      expect(unavailable).toContain("temporarily unavailable");
      expect(unavailable).toContain("retry /sheet check");
      expect(unavailable).not.toMatch(/sharing|private provider failure|Readiness: ready/);
      expect(requests).toHaveLength(3);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "fails closed for unknown or incompatible focus and never falls back to a complete check",
  () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("check");
      for (const [i, options] of [
        [namedOption("focus", "unknown")],
        [roomOption("Room A")],
        [namedOption("focus", "event"), dayOption(2)],
        [namedOption("focus", "fill"), roomOption("Missing")],
      ].entries()) {
        const reply = yield* invoke(String(8220 + i), [transferServer, ...options]);
        expect(reply).toContain("focus");
        expect(reply).not.toMatch(/ready|passed|Full configuration check/);
      }
      expect(requests).toEqual([]);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "checks saved tab identities within focus and keeps local errors on provider denial",
  () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("check");
      expect(yield* invoke("8229", focusedFill)).not.toContain("Tab renamed");
      h.tabName = "Renamed";
      const renamed = yield* invoke("8230", focusedFill);
      expect(renamed).toContain("Focused result: passed");
      expect(renamed).toContain("Tab renamed. Same tab ID: 0");
      h.tabId = 77;
      const missing = yield* invoke("8231", focusedFill);
      expect(missing).toContain("hourRange (SheetMissing)");
      expect(missing).toContain("fillRange (SheetMissing)");
      expect(missing).not.toMatch(/users\.|visibleCell|Focused result: passed/);
      h.metadataDenial = "spreadsheet";
      const denied = yield* invoke("8232", [transferServer, namedOption("focus", "names")]);
      for (const detail of [
        "users.userIds",
        "Provider: unverified",
        "sharing",
        "Focused result: blocked",
      ])
        expect(denied).toContain(detail);
      expect(denied).not.toMatch(/private details|temporarily unavailable/);
      h.metadataDenial = "workspace";
      const revoked = yield* invoke("8233", focusedFill);
      expect(revoked).toContain(selectionDenied);
      expect(revoked).not.toMatch(/sharing|private details|users\.|Workspace |Focused check/);
      expect(requests).toHaveLength(5);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("invalid", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

for (const change of ["checkpoint", "revocation"] as const) {
  it.effect("rechecks focused results after " + change + " during metadata retrieval", () =>
    Effect.gen(function* () {
      const { invoke, h, started, release } = yield* sheetCommandHarness("check");
      h.blockNextSubmission = true;
      const checking = yield* invoke("8240", focusedFill).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      if (change === "checkpoint") h.advanceDraft();
      else h.revoke();
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(checking);
      if (change === "checkpoint") {
        expect(result).toContain("Results are stale");
        expect(result).toContain("Focused result: blocked");
        expect(result).toContain("/sheet check server:" + north + " focus:fill day:2 room:Room A");
      } else {
        expect(result).toContain(selectionDenied);
        expect(result).not.toMatch(/Room A|next-sheet|Draft v|Focused result|Workspace/);
      }
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(transferLayer)),
  );
}

it.effect(
  "checks group scopes and independent optional fields without leaking unrelated findings",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("check");
      for (const [i, focus] of [
        "event",
        "users",
        "teams",
        "runners",
        "screenshot",
        "visible",
      ].entries()) {
        const reply = yield* invoke(String(8250 + i), [
          transferServer,
          namedOption("focus", focus),
        ]);
        expect(reply).toContain("Focused result: passed");
        expect(reply).not.toMatch(/Readiness: ready|fillRange/);
      }
      const schedules = yield* invoke("8260", [transferServer, namedOption("focus", "schedules")]);
      expect(schedules).toContain("fillRange");
      expect(schedules).toContain("Focused result: blocked");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "withholds a focused reply if management access disappears during the last checkpoint read",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("check");
      const reply = yield* invoke("8270", focusedFill);
      expect(reply).toContain(selectionDenied);
      expect(reply).not.toMatch(/Room A|next-sheet|Draft v|Focused result|Workspace/);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () => {
          const h = makeHarness("pending", true, north);
          return {
            ...h,
            client: {
              ...h.client,
              getSheetConfiguration: (id: string) =>
                h.client.getSheetConfiguration(id).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (h.metadata.observations) h.revoke();
                    }),
                  ),
                ),
            },
          };
        }),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

it.effect("blocks revision save for the same 93 hours and 92 fill rows as a complete check", () =>
  Effect.gen(function* () {
    const { invoke, h, requests } = yield* sheetCommandHarness("save");
    const reply = yield* invoke("8300", [publicationServer]);
    expect(reply).toContain("Expected 93 hour rows, got 92 fill rows");
    expect(reply).toContain("/sheet check server:" + north);
    expect(requests).toMatchObject([{ readPolicy: "fresh", spreadsheetId: "live-sheet" }]);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

// The fill rectangle stays inside the grid when a row is added, but the
// open-ended hour column then has one extra row.
const resizingLayer = (persisted = false) =>
  Layer.sync(Harness, () => {
    const h = makeHarness(
      "pending",
      true,
      north,
      persisted
        ? [
            {
              code: "GridDimensionMismatch",
              path: "schedules[0].fillRange",
              severity: "error",
              message: "Expected 93 hour rows, got 92 fill rows.",
            },
          ]
        : [],
    );
    const snapshot = {
      ...candidate,
      spreadsheetId: "next-sheet",
      schedules: [{ ...schedule, fillRange: { ...localRange, endRow: 99 } }],
    };
    return {
      ...h,
      client: {
        ...h.client,
        getSheetConfiguration: (id: string) =>
          h.client
            .getSheetConfiguration(id)
            .pipe(Effect.map(Option.map((row) => ({ ...row, draft: snapshot })))),
        getSheetConfigurationRevisions: (id: string) =>
          h.client
            .getSheetConfigurationRevisions(id)
            .pipe(
              Effect.map((rows) =>
                rows.map((row) =>
                  row.revisionId === "saved" ? { ...row, configuration: snapshot } : row,
                ),
              ),
            ),
      },
    };
  });

it.effect(
  "rechecks resized open ranges on activation and retries the same revision after repair",
  () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("review");
      expect(yield* invoke("9901", reviewedRevision)).toContain("approval:9901");
      expect(yield* invoke("9902", approval)).toContain("Expected 93 hour rows, got 92 fill rows");
      expect(h.queued).toEqual([]);
      h.rowCount = 99;
      expect(yield* invoke("9903", reviewedRevision)).toContain("approval:9903");
      expect(
        yield* invoke("9904", [...reviewedRevision, namedOption("approval", "9903")]),
      ).toContain("activation queued");
      expect(h.queued).toEqual([
        {
          workspaceId: north,
          revisionId: "saved",
          expectedDraftVersion: 4,
          expectedBaselineDigest: null,
        },
      ]);
      expect(requests.map((r) => r.readPolicy)).toEqual(["fresh", "fresh"]);
    }).pipe(Effect.provide(resizingLayer()), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "keeps comparison and repair available but blocks history restore on a row mismatch",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("history");
      const comparison = yield* invoke("100", historyOptions);
      expect(comparison).toContain("Copy to draft for repair");
      expect(comparison).not.toContain("action:restore");
      expect(yield* invoke("101", historyAction("restore", "100"))).not.toContain(
        "rollback queued",
      );
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(resizingLayer()), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("a mismatched preview remains stageable but cannot be applied immediately", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    const preview = yield* invoke("7001", [
      resume,
      fillOption,
      namedOption("range", "'Day Two'!D9:D"),
    ]);
    expect(preview).toContain("Expected 93 hour rows, got 92 fill rows");
    expect(preview).toContain("save_to_draft:7001");
    expect(preview).not.toContain("action:apply_now");
    expect(yield* invoke("7002", [applyNow], "original", "apply_now")).not.toContain("queued");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("blocks Apply all before staging when the reviewed snapshot has mismatched rows", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    const review = yield* invoke("7001", [
      resume,
      fillOption,
      namedOption("range", "'Day Two'!D9:D"),
    ]);
    expect(review).toContain("apply_all approval:7001");
    const result = yield* invoke("7002", [applyAll]);
    expect(result).toContain("Expected 93 hour rows, got 92 fill rows");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("saves the identical checkpoint after external grid repair without re-staging", () =>
  Effect.gen(function* () {
    const save = yield* sheetCommandHarness("save");
    const check = yield* sheetCommandHarness("check");
    expect(yield* save.invoke("8600", [publicationServer])).toContain(
      "Expected 93 hour rows, got 92 fill rows",
    );
    save.h.rowCount = 99;
    save.h.metadataFailure = true;
    expect(yield* save.invoke("8601", [publicationServer])).toContain("unverified");
    expect(save.h.queued).toEqual([]);
    save.h.metadataFailure = false;
    expect(yield* check.invoke("8602", [publicationServer])).toContain("Readiness: ready");
    expect(yield* save.invoke("8603", [publicationServer])).toContain("revision save queued");
    expect(save.h.queued).toMatchObject([
      { workspaceId: north, expectedDraftVersion: 4, revisionId: expect.any(String) },
    ]);
    expect(save.requests.map((r) => r.readPolicy)).toEqual(["fresh", "fresh", "fresh"]);
  }).pipe(Effect.provide(resizingLayer(true)), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("scopes draft visibility dimensions to the visible field, including during outages", () =>
  Effect.gen(function* () {
    const { invoke, h } = yield* sheetCommandHarness("check");
    const visible = [transferServer, namedOption("focus", "visible")];
    const problem = "Expected 1 × 1 visible cell, got 1 × 2.";
    const result = yield* invoke("8811", visible);
    expect(result).toContain(problem);
    expect(result).toContain("Focused result: blocked");
    const other = yield* invoke("8812", focusedFill);
    expect(other).toContain("Focused result: passed");
    expect(other).not.toContain("visibleCell");
    h.metadataFailure = true;
    expect(yield* invoke("8813", visible)).toContain(problem);
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(Layer.sync(Harness, () => makeHarness("wide-visibility", true, north))),
    Effect.provide(Unstorage.memoryLayer),
  ),
);

it.effect(
  "reports only in-scope same-ID renames privately without changing complete readiness",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("check");
      const complete = [transferServer];
      expect(yield* invoke("8820", complete)).not.toContain("Tab renamed");
      h.tabName = "@everyone **private title**";
      expect(yield* invoke("8821", [transferServer, namedOption("focus", "event")])).not.toContain(
        "Tab renamed",
      );
      expect(yield* invoke("8822", complete, "caller")).not.toContain("Tab renamed");
      const result = yield* invoke("8823", complete);
      expect(result).toContain("Tab renamed. Same tab ID: 0");
      expect(result).toContain("Readiness: ready");
      expect(result).not.toMatch(/everyone|private title/);
      expect(yield* invoke("8824", complete)).not.toContain("Tab renamed");
      h.metadataFetchedAtEpochMs += 24 * 60 * 60 * 1000;
      h.tabName = "After expiry";
      expect(yield* invoke("8826", complete)).not.toContain("Tab renamed");
      h.tabId = 77;
      const replaced = yield* invoke("8825", complete);
      expect(replaced).toContain("SheetMissing");
      expect(replaced).not.toContain("Tab renamed");
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("pending", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

it.effect("does not consume or expose rename notices on stale, unavailable or revoked checks", () =>
  Effect.gen(function* () {
    const { invoke, h, started, release } = yield* sheetCommandHarness("check");
    yield* invoke("8830", focusedFill);
    h.tabName = "Private renamed";
    h.blockNextSubmission = true;
    const pending = yield* invoke("8831", focusedFill).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    h.advanceDraft();
    yield* Deferred.succeed(release, undefined);
    const stale = yield* Fiber.join(pending);
    expect(stale).toContain("Results are stale");
    expect(stale).not.toMatch(/Tab renamed|Private renamed/);
    h.metadataFailure = true;
    expect(yield* invoke("8832", focusedFill)).not.toContain("Tab renamed");
    h.metadataFailure = false;
    h.metadataDenial = "workspace";
    const denied = yield* invoke("8833", focusedFill);
    expect(denied).toContain(selectionDenied);
    expect(denied).not.toMatch(/Tab renamed|Private renamed|live-sheet/);
    h.metadataDenial = "";
    expect(yield* invoke("8834", focusedFill)).toContain("Tab renamed. Same tab ID: 0");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("isolates Google consent and draft state across layer builds", () =>
  Effect.gen(function* () {
    const first = yield* Effect.provide(GoogleHandoff, setupHandoffLayer);
    first.draft = starterSheetConfiguration("other");
    const second = yield* Effect.provide(GoogleHandoff, setupHandoffLayer);
    expect(second.metadata).not.toBe(first.metadata);
    expect(second.draft.spreadsheetId).toBe("live-sheet");
    expect(second.staged()).toBe(false);
  }),
);

// Replay the options from the actual private instruction, including spaces in the final room value.
const retryOptions = (content: string, instruction = "retry") => {
  const command = content.split(instruction + " /sheet check ")[1]?.split("\n")[0] ?? "";
  const parsed = /^(action:live )?server:(\d+) focus:(\w+) day:(\d+) (room_key|room):(.+)$/u.exec(
    command,
  );
  if (!parsed) throw new Error("Missing focused retry command");
  const [, liveAction, server, focus, day, option, room] = parsed;
  if (!server || !focus || !day || !room || !option)
    throw new Error("Incomplete focused retry command");
  return [
    ...(liveAction ? [namedOption("action", "live")] : []),
    namedOption("server", server),
    namedOption("focus", focus),
    dayOption(Number(day)),
    namedOption(option, room),
  ];
};
for (const liveOnly of [false, true]) {
  it.effect(
    "replays the exact focused check from a " + (liveOnly ? "live denial" : "draft outage"),
    () =>
      Effect.gen(function* () {
        const { invoke, h, requests } = yield* sheetCommandHarness("check");
        h.metadataFailure = !liveOnly;
        h.metadataDenial = liveOnly ? "spreadsheet" : "";
        const options = liveOnly ? [...focusedFill, namedOption("action", "live")] : focusedFill;
        const original = replyContent(yield* invoke("8840", options));
        expect(original).toContain("Focused result: blocked");
        expect(original).toContain(liveOnly ? "sharing" : "temporarily unavailable");
        expect(original).toContain(
          "/sheet check " +
            (liveOnly ? "action:live " : "") +
            "server:" +
            north +
            " without a focus.",
        );
        if (!liveOnly)
          expect(original).toContain(
            "Check live with /sheet check action:live server:" +
              north +
              " focus:fill day:2 room:Room A",
          );
        h.metadataFailure = false;
        h.metadataDenial = "";
        const replay = replyContent(yield* invoke("8841", retryOptions(original)));
        expect(replay).toContain("Focused result: passed");
        expect(replay).toContain("fill + hours · Room A · Day 2 · 1 matched");
        expect(replay).toContain(liveOnly ? "Live revision r1" : "Draft v4");
        expect(requests.map((request) => request.spreadsheetId)).toEqual(
          Array(2).fill(liveOnly ? "live-sheet" : "next-sheet"),
        );
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(transferLayer)),
  );
}

const retryLayer = Layer.merge(
  Layer.sync(Harness, () => makeHarness("check-room", true, north)),
  Unstorage.memoryLayer,
);
for (const [index, room] of retryRooms.entries()) {
  it.effect("replays private draft and live checks for exact room " + index, () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("check");
      h.metadataFailure = true;
      const reply = yield* invoke("8850", [
        transferServer,
        namedOption("focus", "fill"),
        dayOption(2),
        roomOption(room),
      ]);
      const content = replyContent(reply);
      const label =
        literalDraftText(room).length <= 200 ? literalDraftText(room) : "Room name omitted (long)";
      expect(content).toContain(label);
      expect(content).not.toMatch(/\n\/other|\*\*Room\*\*/);
      expect(reply).toContain('"allowed_mentions":{"parse":[]}');
      expect(content.length).toBeLessThanOrEqual(2000);
      const retry = retryOptions(content);
      const liveOptions = retryOptions(content, "Check live with");
      if (index === retryRooms.length - 1) expect(retry.at(-1)).toEqual(roomOption(room));
      else
        expect(retry.at(-1)).toMatchObject({
          name: "room_key",
          value: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
      expect(liveOptions).toEqual([namedOption("action", "live"), ...retry]);
      h.metadataFailure = false;
      const draft = replyContent(yield* invoke("8851", retry));
      expect(draft).toContain("Draft v4");
      h.metadataDenial = "spreadsheet";
      const denied = replyContent(yield* invoke("8852", liveOptions));
      expect(denied).toContain("sharing");
      const repeatLive = retryOptions(denied);
      expect(repeatLive).toEqual(liveOptions);
      h.metadataDenial = "";
      const active = replyContent(yield* invoke("8853", repeatLive));
      expect(active).toContain("Live revision r1");
      for (const result of [draft, active]) {
        expect(result).toContain(
          "fill + hours · " +
            (label === "Room name omitted (long)"
              ? "Room key " + String(retry.at(-1)?.value).slice(0, 12) + "…"
              : label) +
            " · Day 2 · 1 matched",
        );
        expect(result).toContain(
          index === 0 ? "Expected 93 hour rows, got 92 fill rows." : "Focused result: passed",
        );
        expect(result.length).toBeLessThanOrEqual(2000);
      }
      expect(requests.map((r) => r.spreadsheetId)).toEqual([
        "next-sheet",
        "next-sheet",
        "live-sheet",
        "live-sheet",
      ]);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(retryLayer)),
  );
}
it.effect("never guesses a room from a key, broadens a missing match or bypasses access", () =>
  Effect.gen(function* () {
    const { invoke, h, requests } = yield* sheetCommandHarness("check");
    h.metadataFailure = true;
    const options = retryOptions(
      replyContent(
        yield* invoke("8860", [
          transferServer,
          namedOption("focus", "fill"),
          dayOption(2),
          roomOption(retryRoom),
        ]),
      ),
    );
    const key = options.at(-1);
    if (!key || key.name !== "room_key" || typeof key.value !== "string")
      throw new Error("Missing key");
    expect(yield* invoke("8861", [...options, roomOption(retryRoom)])).toContain(
      "either room or room_key",
    );
    expect(yield* invoke("8862", [...options.slice(0, -1), roomOption(key.value)])).toContain(
      "No schedules match",
    );
    expect(
      yield* invoke("8863", [...options.slice(0, -1), namedOption("room_key", "a".repeat(64))]),
    ).toContain("No schedules match");
    expect(yield* invoke("8864", [transferServer, key])).toContain("Choose a schedule focus");
    const otherKey = checkRoomArgument(south, { room: retryRoom }).slice("room_key:".length);
    expect(otherKey).toMatch(/^[a-f0-9]{64}$/u);
    expect(
      yield* invoke("8866", [...options.slice(0, -1), namedOption("room_key", otherKey)]),
    ).toContain("No schedules match");
    expect(
      yield* invoke("8867", [transferServer, namedOption("focus", "fill"), dayOption(3), key]),
    ).toContain("No schedules match");
    h.revoke();
    const revoked = yield* invoke("8865", options);
    expect(revoked).toContain(selectionDenied);
    expect(revoked).not.toContain(key.value);
    expect(requests).toHaveLength(1);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(retryLayer)),
);

for (const [index, room] of oversizedRooms.entries()) {
  it.effect("keeps retry and live commands intact for oversized stored room " + index, () =>
    Effect.gen(function* () {
      const { invoke, h, requests } = yield* sheetCommandHarness("check");
      const key = checkRoomArgument(north, { room }).slice("room_key:".length);
      expect(key).toMatch(/^[a-f0-9]{64}$/u);
      const options = [
        transferServer,
        namedOption("focus", "fill"),
        dayOption(2),
        namedOption("room_key", key),
      ];
      h.metadataFailure = true;
      const reply = yield* invoke("8870", options);
      const content = replyContent(reply);
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(reply).toContain('"allowed_mentions":{"parse":[]}');
      expect(content).not.toMatch(/@everyone|<@|\*\*Room|\p{Cs}/u);
      expect(content).toContain("Focused result: blocked");
      expect(content).toContain("Workspace readiness: not assessed");
      expect(content).toContain("Day 2 · 1 matched");
      expect(content).toContain("Room key " + key.slice(0, 12));
      const draft = retryOptions(content);
      const liveOptions = retryOptions(content, "Check live with");
      expect(draft).toEqual(options);
      expect(liveOptions).toEqual([namedOption("action", "live"), ...options]);
      h.metadataFailure = false;
      const checked = replyContent(yield* invoke("8871", draft));
      h.tabName = "Private changed title";
      const renamed = replyContent(yield* invoke("8872", draft));
      expect(renamed).toContain("Tab renamed");
      expect(renamed).not.toContain(h.tabName);
      const active = replyContent(yield* invoke("8873", liveOptions));
      for (const result of [checked, renamed, active]) {
        expect(result.length).toBeLessThanOrEqual(2000);
        expect(result).toContain("Focused result: passed");
        expect(result).toContain("Workspace readiness: not assessed");
        expect(result).toContain("Room key " + key.slice(0, 12));
      }
      expect(checked).toContain("Draft v4");
      expect(active).toContain("Live revision r1");
      expect(requests.map((r) => r.spreadsheetId)).toEqual([
        "next-sheet",
        "next-sheet",
        "next-sheet",
        "live-sheet",
      ]);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(retryLayer)),
  );
}
it.effect(
  "combines a rename and overflowing team warnings without losing readiness or commands",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("check");
      yield* invoke("8880", [transferServer]);
      h.tabName = "Do not disclose this title";
      const reply = yield* invoke("8881", [transferServer]);
      const content = replyContent(reply);
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content).toContain("Tab renamed");
      expect(content).not.toContain(h.tabName);
      expect(content).toContain("Readiness: blocked");
      expect(content).toContain("Expected 1 × 1 visible cell");
      expect(content).toContain("Run again: /sheet check server:" + north);
      expect(content).toContain("Check live with /sheet check action:live server:" + north);
      expect(content).toContain("Review shared team mappings in /sheet status server:" + north);
      expect(reply).toContain('"allowed_mentions":{"parse":[]}');
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("check-overflow", true, north, []))),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

it.effect(
  "keeps a blocked verdict and live command when stored review text alone exceeds the limit",
  () =>
    Effect.gen(function* () {
      const { invoke, h } = yield* sheetCommandHarness("check");
      const reply = replyContent(yield* invoke("8890", [transferServer]));
      expect(reply.length).toBeLessThanOrEqual(2000);
      expect(reply).toContain("Readiness: blocked");
      expect(reply).not.toContain("Readiness: ready");
      expect(reply).toContain("Run again: /sheet check server:" + north);
      expect(reply).toContain("Check live with /sheet check action:live server:" + north);
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () =>
          makeHarness("pending", true, north, [
            {
              severity: "error",
              code: "Conflict",
              path: "spreadsheetId",
              message: "Replacement review: 1 of " + "9".repeat(2200) + " approved.",
            },
          ]),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

for (const kind of ["event", "range"] as const) {
  for (const phase of [1, 2, 3, 4]) {
    it.effect(kind + " Apply now follows a title-only rename at verification " + phase, () =>
      Effect.gen(function* () {
        const { invoke, h, start, resume } = yield* editCommandHarness;
        const input =
          kind === "event" ? [start[0]!, ...eventCorrection] : [resume, fillOption, isolated];
        expect(yield* invoke("7001", input)).toContain("apply_now approval:7001");
        h.renameAtSubmission = h.metadata.submissions + phase;
        const result = yield* invoke("7002", [applyNow], "original", "apply_now");
        expect(result).toContain("Now live");
        expect(result).toContain("Tab renamed");
        expect(result).not.toContain("Temporary");
        expect(h.queued).toHaveLength(3);
        expect(h.queued[0]).toMatchObject({
          configuration:
            kind === "event"
              ? { event: { startTimeEpochMs: 86400000 } }
              : { schedules: [{ sheetId: 0, fillRange: { startColumn: 3 } }] },
        });
        expect(yield* invoke("7003", [applyNow], "original", "apply_now")).toContain("expired");
      }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}
for (const change of ["reused title", "different ID", "grid"]) {
  it.effect("rejects " + change + " during isolated review", () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      if (change === "reused title") h.includeEveningTab = true;
      expect(yield* invoke("7001", [resume, fillOption, isolated])).toContain(
        "apply_now approval:7001",
      );
      if (change === "reused title") {
        h.includeEveningTab = false;
        h.tabName = "New title";
        h.additionalTabs.push({
          sheetId: 1,
          title: "Day Two",
          hidden: false,
          sheetType: "GRID",
          rowCount: 100,
          columnCount: 20,
        });
      }
      if (change === "different ID") h.tabId = 1;
      if (change === "grid") h.columnCount++;
      const result = yield* invoke("7002", [applyNow], "original", "apply_now");
      expect(result).toContain("resume:true");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}
it.effect("allows a same-ID rename when retrying a saved isolated revision", () =>
  Effect.gen(function* () {
    const { invoke, h, retry } = yield* failedCorrection();
    h.tabName = "Renamed";
    const queued = yield* invoke("7010", retry);
    expect(queued).toContain("activation queued");
    expect(queued).toContain("Tab renamed");
    expect(h.queued).toHaveLength(4);
    expect(yield* invoke("7011", retry)).toContain("expired");
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);
for (const action of ["edit", "save", "review"] as const) {
  for (const scenario of ["spreadsheet", "workspace", "outage", "revoked"] as const) {
    it.effect(action + " distinguishes " + scenario + " without disclosure or writes", () =>
      Effect.gen(function* () {
        const { h, invoke, started, release } = yield* sheetCommandHarness(action);
        if (action === "review")
          expect(yield* invoke("9901", reviewedRevision)).toContain("approval:9901");
        h.metadataFailure = scenario === "outage";
        h.metadataDenial = scenario === "revoked" ? "spreadsheet" : scenario;
        h.blockNextSubmission = true;
        const options = {
          edit: [
            namedOption("server", "north-choice"),
            namedOption("group", "schedules"),
            roomOption("Room A"),
            dayOption(2),
          ],
          save: [transferServer],
          review: approval,
        }[action];
        const pending = yield* invoke("9902", options).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        if (scenario === "revoked") h.revoke();
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.join(pending);
        if (scenario === "spreadsheet") {
          expect(result).toContain("Google Sheets sharing");
          expect(result).not.toContain(selectionDenied);
        } else if (scenario === "outage") {
          expect(result).toContain("temporarily unavailable");
          expect(result).toMatch(/retry/i);
          expect(result).not.toMatch(/sharing|access that selection/);
        } else {
          expect(result).toContain(selectionDenied);
          expect(result).not.toMatch(/sharing|Room A|next-sheet|live-sheet|server:|Day Two/);
        }
        expect(result).not.toMatch(/private details|private provider failure|approval:|queued/);
        expect(h.queued).toEqual([]);
      }).pipe(Effect.provide(transferLayer)),
    );
  }
}
for (const phase of [2, 4]) {
  it.effect("keeps provider denial actionable at isolated publication verification " + phase, () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      yield* invoke("7001", [resume, fillOption, isolated]);
      h.metadataDenial = "spreadsheet";
      h.denyAtSubmission = h.metadata.submissions + phase;
      const result = yield* invoke("7002", [applyNow], "original", "apply_now");
      expect(result).toContain("Google Sheets sharing");
      expect(result).not.toMatch(/access that selection|private details/);
      expect(result).toContain(phase === 2 ? "resume:true" : "Saved revision");
      expect(h.queued).toHaveLength(phase === 2 ? 0 : 2);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const code of ["AccessDenied", "RateLimited"] as const) {
  it.effect("keeps activation receipt and safe guidance after " + code, () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      yield* invoke("7001", [resume, fillOption, isolated]);
      h.simulation.providerCode = code;
      const result = yield* invoke("7002", [applyNow], "original", "apply_now");
      expect(result).toContain("Request #7002");
      expect(result).toContain(
        code === "AccessDenied" ? "Google Sheets sharing" : "temporarily unavailable",
      );
      expect(result).toContain("Check request status before retrying");
      expect(result).not.toMatch(/private provider failure|action:activate|Now live/);
      expect(h.queued).toHaveLength(3);
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rechecks sharing after a failed activation without offering an unverified retry", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    h.simulation.activation = "failed";
    yield* invoke("7001", [resume, fillOption, isolated]);
    h.metadataDenial = "spreadsheet";
    h.denyAtSubmission = h.metadata.submissions + 5;
    const result = yield* invoke("7002", [applyNow], "original", "apply_now");
    expect(result).toContain("Saved revision");
    expect(result).toContain("Google Sheets sharing");
    expect(result).not.toMatch(/action:activate|private details|access that selection/);
    expect(h.queued).toHaveLength(3);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("expires an activation retry if a different tab takes the original title", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    h.includeEveningTab = true;
    h.simulation.activation = "failed";
    yield* invoke("7001", [resume, fillOption, isolated]);
    const result = yield* invoke("7002", [applyNow], "original", "apply_now");
    expect(result).toContain("Retry activation");
    h.tabName = "Evening";
    h.includeEveningTab = false;
    h.additionalTabs.push({
      sheetId: 1,
      title: "Day Two",
      hidden: false,
      sheetType: "GRID",
      rowCount: 100,
      columnCount: 20,
    });
    const retry = [
      publicationServer,
      namedOption("approval", "7002"),
      namedOption("revision_id", h.getRevision()!),
    ];
    expect(yield* invoke("7003", retry)).toContain("Spreadsheet changed");
    expect(yield* invoke("7004", retry)).toContain("expired");
    expect(h.queued).toHaveLength(3);
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const encoding of ["none", "regex", "bold", "underline"]) {
  it.effect("previews and confirms only the selected repeated schedule encoding " + encoding, () =>
    Effect.gen(function* () {
      const { invoke, h, resume, prompt } = yield* editCommandHarness;
      expect(prompt).toContain("choice:2");
      const preview = yield* invoke("7001", [
        resume,
        { type: Kind.Integer, name: "choice", value: 2 },
        namedOption("field", "encoding"),
        namedOption("range", encoding),
      ]);
      expect(preview).toContain("Evening!B8:B");
      expect(preview).toContain("Pending: " + (encoding === "none" ? "bold" : "none"));
      expect(preview).toContain("Proposed: " + encoding);
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
      expect(h.queued).toMatchObject([
        {
          configuration: {
            schedules: [schedule, { ...schedule, entryId: "second", sheetId: 1, encoding }],
          },
        },
      ]);
      yield* invoke("7003", [savePreview]);
      expect(h.queued).toHaveLength(1);
    }).pipe(
      Effect.provide(
        Layer.sync(Harness, () =>
          makeHarness(encoding === "none" ? "encoded" : "multiple", true, north),
        ),
      ),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}
it.effect("rejects invalid schedule encodings and offers a private correction", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    const invalid = yield* invoke("7000", [
      resume,
      namedOption("field", "encoding"),
      namedOption("range", "italic"),
    ]);
    expect(invalid).toContain("none, regex, bold, underline");
    expect(invalid).not.toContain("save_to_draft:");
    const fixed = yield* invoke("7001", [resume, namedOption("range", "regex")]);
    expect(fixed).toContain("Proposed: regex");
    expect(yield* invoke("7002", [savePreview], "caller")).not.toContain("queued");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const [field, value, change] of [
  ["room", "Room B", { channel: "Room B" }],
  ["day", "3", { day: 3 }],
  ["tab", "Evening", { sheetId: 1 }],
  ["break", "auto", { breakRange: "auto" }],
  ["monitor", "unset", { monitorRange: undefined }],
  ["note", "unset", { noteRange: undefined }],
  ["screenshot", "unset", { screenshotRange: undefined }],
] as const) {
  it.effect("confirms a schedule " + field + " change without replacing the entry", () =>
    Effect.gen(function* () {
      const { invoke, h, resume } = yield* editCommandHarness;
      h.includeEveningTab = true;
      const preview = yield* invoke("7001", [
        resume,
        namedOption("field", field),
        namedOption("range", value),
      ]);
      expect(preview).toContain("Proposed: " + value);
      if (field === "tab") expect(preview).toContain("fill: Evening!B8:B");
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
      const expected = {
        ...schedule,
        breakRange: localRange,
        monitorRange: localRange,
        noteRange: localRange,
        screenshotRange: localRange,
        ...change,
      };
      const saved = Schema.decodeUnknownSync(
        Schema.Struct({
          configuration: Schema.Struct({ schedules: Schema.Array(Schema.Unknown) }),
        }),
      )(h.queued[0]);
      expect(saved.configuration.schedules).toEqual([expected]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("optional-schedule", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}
it.effect("validates optional encoding during schedule creation", () =>
  Effect.gen(function* () {
    const { invoke, h, start } = yield* sheetCommandHarness("edit");
    h.metadata.observations = 1;
    const add = [
      ...start,
      roomOption("Room B"),
      dayOption(3),
      namedOption("field", "add"),
      namedOption("tab", "Day Two"),
    ];
    const range = "A8:A,D8:D,E8:E,F8:F,G8,";
    expect(yield* invoke("7000", [...add, namedOption("range", range + "italic")])).not.toContain(
      "save_to_draft:",
    );
    const preview = yield* invoke("7001", [...add, namedOption("range", range + "underline")]);
    expect(preview).toContain("Encoding: underline");
    expect(preview).toContain("save_to_draft:7001");
    expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
    expect(h.queued).toMatchObject([
      {
        configuration: {
          schedules: [expect.anything(), { channel: "Room B", day: 3, encoding: "underline" }],
        },
      },
    ]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("does not confirm an encoding after a same-title tab replacement", () =>
  Effect.gen(function* () {
    const { invoke, h, resume } = yield* editCommandHarness;
    const preview = yield* invoke("7001", [
      resume,
      namedOption("field", "encoding"),
      namedOption("range", "bold"),
    ]);
    expect(preview).toContain("save_to_draft:7001");
    h.tabId = 42;
    expect(yield* invoke("7002", [savePreview])).not.toContain("queued");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

const optionalUsersLayer = Layer.sync(Harness, () => makeHarness("optional-users", true, north));
const removeUserMapping = (field: string) => [
  usersGroup,
  namedOption("field", field),
  namedOption("range", "unset"),
];
for (const [field, key, ranges] of [
  ["notes", "userNotes", ["D8:D"]],
  ["monitor_ids", "monitors", ["E8:E", "F8:F"]],
  ["monitor_names", "monitors", ["E8:E", "F8:F"]],
  ["oshis", "oshis", ["G8:G"]],
] as const) {
  it.effect("privately previews and removes only Users " + field + " after confirmation", () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      const preview = yield* invoke("7001", [resume, ...removeUserMapping(field)]);
      expect(preview).toContain("workspace-wide");
      expect(preview).toContain("Spreadsheet data remains unchanged");
      expect(preview).toContain("Schedule Hours will not move");
      for (const a1 of ranges) expect(preview).toContain("'Day Two'!" + a1);
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview], "caller")).not.toContain("queued");
      expect(yield* invoke("7003", [savePreview])).toContain("Save to draft queued");
      yield* invoke("7004", [savePreview]);
      expect(h.queued).toHaveLength(1);
      const { [key]: _removed, ...users } = optionalUsers;
      expect(h.queued).toMatchObject([
        { workspaceId: north, expectedDraftVersion: 4, configuration: { ...live, users } },
      ]);
      expect(h.queued[0]).not.toHaveProperty("configuration.users." + key);
    }).pipe(Effect.provide(optionalUsersLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}
it.effect("does not offer to remove required or already absent Users mappings", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    for (const field of ["ids", "names", "notes", "monitor_ids", "monitor_names", "oshis"]) {
      const preview = yield* invoke("7001", [start[0]!, ...removeUserMapping(field)]);
      expect(preview).toContain(
        field === "ids" || field === "names" ? "required" : "already unset",
      );
      expect(preview).not.toContain("save_to_draft:");
    }
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

for (const scenario of ["changed", "cancelled", "revoked", "expired"] as const) {
  it.effect("blocks a " + scenario + " Users removal confirmation", () =>
    Effect.gen(function* () {
      const { invoke, resume, h } = yield* editCommandHarness;
      const preview = yield* invoke("7001", [resume, ...removeUserMapping("monitor_names")]);
      expect(preview).toContain("save_to_draft:7001");
      if (scenario === "changed") h.advanceDraft();
      if (scenario === "cancelled")
        yield* invoke("7002", [{ type: Kind.Boolean, name: "cancel", value: true }]);
      if (scenario === "revoked") h.revoke();
      if (scenario === "expired") yield* TestClock.adjust("5 minutes");
      const result = yield* invoke("7003", [savePreview]);
      expect(result).not.toContain("queued");
      if (scenario === "revoked") expect(result).not.toMatch(/Day Two|North|E8:E|F8:F/);
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(optionalUsersLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const [field, value, choice, expected] of [
  ["move", "up", 2, ["second", "schedule"]],
  ["move", "down", 1, ["second", "schedule"]],
  ["remove", undefined, 1, ["second"]],
] as const) {
  it.effect("reviews schedule " + (value ?? field) + " by exact private choice", () =>
    Effect.gen(function* () {
      const { invoke, h, resume, prompt } = yield* editCommandHarness;
      expect(prompt).toContain("choice:2");
      const preview = yield* invoke("7001", [
        resume,
        { type: Kind.Integer, name: "choice", value: choice },
        namedOption("field", field),
        ...(value ? [namedOption("range", value)] : []),
      ]);
      expect(preview).toContain(value ? "Resulting order" : "Spreadsheet data remains unchanged");
      expect(preview).toContain("'Day Two'!B8:B");
      if (value) expect(preview).toContain("Evening!B8:B");
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
      expect(h.queued).toMatchObject([
        {
          configuration: {
            schedules: expected.map((entryId) =>
              entryId === "second" ? { ...schedule, entryId, sheetId: 1 } : schedule,
            ),
          },
        },
      ]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("multiple", true, north))),
      Effect.provide(Unstorage.memoryLayer),
    ),
  );
}

for (const clear of [true, false]) {
  it.effect((clear ? "clears" : "assigns") + " a team label without changing its mappings", () =>
    Effect.gen(function* () {
      const { invoke, start, h, resume } = yield* editCommandHarness;
      const list = yield* invoke("7000", [
        start[0]!,
        namedOption("group", "teams"),
        namedOption("field", "label"),
      ]);
      expect(list).toContain("choice:1");
      expect(list).toContain("choice:2");
      expect(list).not.toMatch(/save_to_draft|private-same-tab/);
      const preview = yield* invoke("7001", [
        resume,
        { type: Kind.Integer, name: "choice", value: clear ? 1 : 2 },
        clear ? namedOption("range", "unset") : namedOption("rename", "Sky"),
      ]);
      expect(preview).toContain("Blue");
      expect(preview).toContain(clear ? "Clear team label" : "Sky");
      expect(preview).toContain("share cells");
      expect(preview).toContain("save_to_draft:7001");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7002", [savePreview])).toContain("Save to draft queued");
      expect(h.queued).toMatchObject([
        {
          configuration: {
            teams: [
              clear ? team : { ...team, name: "Blue" },
              { ...team, entryId: "private-same-tab", ...(clear ? {} : { name: "Sky" }) },
              { ...team, entryId: "private-other-tab", sheetId: 1 },
            ],
          },
        },
      ]);
      expect(h.queued[0]).not.toHaveProperty(
        "configuration.teams[" + (clear ? "0" : "2") + "].name",
      );
    }).pipe(Effect.provide(unnamedTeamsLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("rejects unlisted, conflicting and invalid team labels without staging", () =>
  Effect.gen(function* () {
    const { invoke, start, h, resume } = yield* editCommandHarness;
    const label = [start[0]!, namedOption("group", "teams"), namedOption("field", "label")];
    const choose = { type: Kind.Integer as const, name: "choice", value: 2 };
    const unset = namedOption("range", "unset");
    const rename = namedOption("rename", "Sky");
    expect(yield* invoke("7000", [...label, choose, rename])).not.toContain("save_to_draft:");
    for (const inputs of [
      [rename, unset],
      [namedOption("rename", "Blue")],
      [namedOption("rename", "x".repeat(257))],
      [unset],
    ]) {
      yield* invoke("7001", label);
      expect(yield* invoke("7002", [resume, choose, ...inputs])).not.toContain("save_to_draft:");
    }
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(unnamedTeamsLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("rejects an invalid schedule move or combined removal and rechecks authorization", () =>
  Effect.gen(function* () {
    const { invoke, start, h } = yield* editCommandHarness;
    expect(
      yield* invoke("6999", [...start, namedOption("field", "move"), namedOption("range", "up")]),
    ).not.toContain("save_to_draft:");
    const remove = [...start, namedOption("field", "remove")];
    expect(yield* invoke("7000", [...remove, namedOption("range", "down")])).not.toContain(
      "save_to_draft:",
    );
    expect(yield* invoke("7001", remove)).toContain("save_to_draft:7001");
    h.revoke();
    expect(yield* invoke("7002", [savePreview])).not.toMatch(/queued|Day Two|Room A/);
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
);

const labelPagesLayer = Layer.sync(Harness, () => makeHarness("label-pages", true, north, []));
const labelPage = (value: number) => ({ type: Kind.Integer as const, name: "page", value });
const chooseLabel = (value: number) => ({ type: Kind.Integer as const, name: "choice", value });
const labelPicker = Effect.gen(function* () {
  const session = yield* sheetCommandHarness("edit");
  session.h.metadata.observations = 1;
  session.h.serverName = "North" + "*".repeat(80);
  session.h.tabName = "Day Two_" + "*".repeat(24);
  const list = [session.start[0]!, namedOption("group", "teams"), namedOption("field", "label")];
  return { ...session, list };
});
const pageTotal = (content: string) => Number(/Page 1 of (\d+)/.exec(content)?.[1]);
it.effect("pages 32 escaped team labels privately and stages only the unnamed last entry", () =>
  Effect.gen(function* () {
    const { invoke, list, resume, h } = yield* labelPicker;
    const first = replyContent(yield* invoke("6100", list));
    const total = pageTotal(first);
    expect(total).toBeGreaterThan(1);
    expect(first).toContain("page:");
    expect(first).toContain("\\_\\*🚀");
    const seen: number[] = [];
    for (let page = 1; page <= total; page++) {
      const content =
        page === 1
          ? first
          : replyContent(yield* invoke(String(6100 + page), [resume, labelPage(page)]));
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content).toContain("Page " + page + " of " + total);
      expect(content).not.toMatch(/private-label|save_to_draft:|Preview too long/);
      expect(content).toContain("Day Two\\_");
      seen.push(...Array.from(content.matchAll(/choice:(\d+)/g), (match) => Number(match[1])));
    }
    expect(seen).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    const preview = yield* invoke("7001", [resume, chooseLabel(32), namedOption("rename", "Last")]);
    expect(preview).toContain("save_to_draft:7001");
    expect(preview).not.toContain("private-label");
    expect(h.queued).toEqual([]);
    yield* invoke("7002", [savePreview]);
    const expected = labelRoster(4).map((row, i) => (i === 31 ? { ...row, name: "Last" } : row));
    expect(h.queued).toMatchObject([{ configuration: { teams: expected } }]);
  }).pipe(Effect.provide(labelPagesLayer), Effect.provide(Unstorage.memoryLayer)),
);

const rejectLabelDelivery = Effect.fail(new Error("Discord rejected private delivery"));
const labelChoiceAfterNavigation = Effect.fnUntraced(function* (
  session: Effect.Success<typeof labelPicker>,
  scenario: string,
) {
  const { invoke, resume, list, delivery } = session;
  if (scenario === "failed list") delivery.next = rejectLabelDelivery;
  const first = replyContent(yield* invoke("6100", list));
  if (scenario === "unseen") return 32;
  if (scenario === "out of range") return 33;
  if (scenario === "old page" || scenario === "failed page") {
    if (scenario === "failed page") delivery.next = rejectLabelDelivery;
    yield* invoke("6101", [resume, labelPage(pageTotal(first))]);
    if (scenario === "failed page") return 32;
  }
  return 1;
});
for (const scenario of [
  "unseen",
  "out of range",
  "old page",
  "stale",
  "invalid page",
  "expired",
  "failed list",
  "failed page",
  "failed preview",
] as const) {
  it.effect("rejects " + scenario + " team label choices and approvals", () =>
    Effect.gen(function* () {
      const session = yield* labelPicker;
      const { invoke, resume, h, delivery } = session;
      const choice = yield* labelChoiceAfterNavigation(session, scenario);
      if (scenario === "invalid page")
        expect(yield* invoke("6102", [resume, labelPage(99)])).not.toContain("choice:");
      if (scenario === "stale") h.advanceDraft();
      if (scenario === "expired") yield* TestClock.adjust("5 minutes");
      if (scenario === "failed preview") delivery.next = rejectLabelDelivery;
      expect(
        yield* invoke("7001", [resume, chooseLabel(choice), namedOption("rename", "Changed")]),
      ).not.toContain("save_to_draft:");
      expect(yield* invoke("7002", [savePreview])).not.toContain("queued");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(labelPagesLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("a delayed team label page cannot replace newer choices", () =>
  Effect.gen(function* () {
    const { invoke, list, resume, h, delivery, started, release } = yield* labelPicker;
    const total = pageTotal(replyContent(yield* invoke("6000", list)));
    delivery.next = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const delayed = yield* invoke("6001", [resume, labelPage(total)]).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    expect(
      yield* invoke("6002", [resume, chooseLabel(32), namedOption("rename", "Early")]),
    ).not.toContain("save_to_draft:");
    const newer = yield* invoke("6003", [resume, labelPage(1)]);
    expect(newer).toContain("choice:1");
    yield* Deferred.succeed(release, undefined);
    expect(yield* Fiber.join(delayed)).toContain("replaced");
    expect(
      yield* invoke("7001", [resume, chooseLabel(1), namedOption("rename", "First")]),
    ).toContain("save_to_draft:7001");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(labelPagesLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "navigates back across 32 long team labels and rejects a page switch combined with selection",
  () =>
    Effect.gen(function* () {
      const { invoke, list, resume, h } = yield* labelPicker;
      const first = replyContent(yield* invoke("6100", list));
      const total = pageTotal(first);
      expect(total).toBeGreaterThan(1);
      const last = replyContent(yield* invoke("6101", [resume, labelPage(total)]));
      expect(last.length).toBeLessThanOrEqual(2000);
      expect(last).toContain("choice:32 · Team 32");
      expect(replyContent(yield* invoke("6102", [resume]))).toBe(last);
      expect(replyContent(yield* invoke("6103", [resume, labelPage(1)]))).toBe(first);
      expect(
        yield* invoke("7001", [
          resume,
          labelPage(total),
          chooseLabel(32),
          namedOption("rename", "Wrong"),
        ]),
      ).not.toContain("save_to_draft:");
      expect(yield* invoke("7002", [savePreview])).not.toContain("queued");
      expect(h.queued).toEqual([]);
    }).pipe(
      Effect.provide(Layer.sync(Harness, () => makeHarness("all-long-labels", true, north, []))),
      Effect.provide(Unstorage.memoryLayer),
    ),
);

const scheduleDelivery = Effect.gen(function* () {
  const session = yield* sheetCommandHarness("edit");
  session.h.metadata.observations = 1;
  return session;
});
const pagedScheduleLayer = Layer.sync(Harness, () => makeHarness("paged", true, north));
const chooseSchedule = (number: number) => ({ ...firstChoice, value: number });
const failedEditDelivery = Effect.fail(new Error("Discord rejected the edit preview"));
for (const issue of ["failed", "oversized"] as const) {
  it.effect(
    "rejects numbers from a " + issue + " schedule page and allows a fresh private selection",
    () =>
      Effect.gen(function* () {
        const { invoke, start, resume, h, delivery } = yield* scheduleDelivery;
        if (issue === "oversized") h.tabName = "Day" + "\u2028".repeat(95);
        else delivery.next = failedEditDelivery;
        const hidden = yield* invoke("8100", start);
        expect(hidden).toContain(issue === "oversized" ? "Preview too long" : "couldn't complete");
        expect(hidden).not.toContain("choice:1");
        h.tabName = "Day Two";
        const guess = yield* invoke("8101", [resume, firstChoice, fillOption, correction]);
        expect(guess).toContain("unavailable");
        expect(guess).not.toContain("save_to_draft:");
        const visible = yield* invoke("8102", [resume, labelPage(2)]);
        expect(visible).toContain("choice:6");
        expect(visible).not.toContain("choice:1");
        const review = yield* invoke("7001", [resume, chooseSchedule(6), fillOption, correction]);
        expect(review).toContain("Day 6");
        expect(review).toContain("save_to_draft:7001");
        expect(h.queued).toEqual([]);
        yield* invoke("7002", [savePreview]);
        expect(h.queued).toMatchObject([{ edit: { entryId: "5", path: "schedules.fillRange" } }]);
      }).pipe(Effect.provide(pagedScheduleLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}
for (const [group, options, layer] of [
  ["schedules", [fillOption, correction], correctionLayer],
  ["users", [namedOption("field", "notes"), namedOption("range", "unset")], usersLayer],
  ["event", eventCorrection, correctionLayer],
  ["teams", [namedOption("name", "Blue"), namedOption("rename", "New")], namedLayer],
  ["runners", [namedOption("name", "New"), namedOption("hours", "1-4")], correctionLayer],
] as const) {
  it.effect("rejects an undelivered " + group + " approval and lets the caller review again", () =>
    Effect.gen(function* () {
      const { invoke, start, resume, h, delivery } = yield* scheduleDelivery;
      delivery.next = failedEditDelivery;
      const failed = yield* invoke("7001", [start[0]!, namedOption("group", group), ...options]);
      expect(failed).toContain("couldn't complete");
      expect(yield* invoke("7002", [savePreview])).not.toContain("queued");
      expect(yield* invoke("7003", [applyAll])).not.toContain("queued");
      expect(h.queued).toEqual([]);
      expect(yield* invoke("7004", [resume])).toContain("save_to_draft:7004");
    }).pipe(Effect.provide(layer), Effect.provide(Unstorage.memoryLayer)),
  );
}

for (const outcome of ["delivered", "cancelled", "superseded", "expired"] as const) {
  it.effect("keeps delayed schedule approval reserved until " + outcome, () =>
    Effect.gen(function* () {
      const { invoke, start, h, delivery, started, release } = yield* scheduleDelivery;
      delivery.next = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const delayed = yield* invoke("7001", [...start, fillOption, correction]).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      expect(yield* invoke("7100", [savePreview])).not.toContain("queued");
      expect(h.queued).toEqual([]);
      if (outcome === "cancelled")
        yield* invoke("7101", [{ type: Kind.Boolean, name: "cancel", value: true }]);
      if (outcome === "superseded")
        expect(yield* invoke("7102", [...start, fillOption, correction])).toContain(
          "save_to_draft:7102",
        );
      if (outcome === "expired") yield* TestClock.adjust("5 minutes");
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(delayed);
      if (outcome === "delivered") {
        expect(result).toContain("save_to_draft:7001");
        yield* invoke("7103", [savePreview]);
        expect(h.queued).toHaveLength(1);
        return;
      }
      // The command can return its first response while the final private edit is still in flight.
      yield* TestClock.adjust("1 millis");
      expect(delivery.edits.get("7001")).toContain("cancelled, replaced or expired");
      expect(delivery.edits.get("7001")).not.toContain("save_to_draft:");
      yield* invoke("7104", [savePreview]);
      expect(h.queued).toEqual([]);
      if (outcome === "superseded") {
        yield* invoke("7105", [{ ...savePreview, value: "7102" }]);
        expect(h.queued).toHaveLength(1);
      }
    }).pipe(Effect.provide(correctionLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("does not activate a delayed schedule page or let it replace a newer list", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h, delivery, started, release } = yield* scheduleDelivery;
    delivery.next = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const delayed = yield* invoke("8200", start).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    expect(yield* invoke("8201", [resume, firstChoice, fillOption, correction])).toContain(
      "unavailable",
    );
    expect(yield* invoke("8202", [resume, labelPage(2)])).toContain("choice:6");
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(delayed);
    yield* TestClock.adjust("1 millis");
    expect(delivery.edits.get("8200")).toContain("replaced");
    expect(yield* invoke("8203", [resume, firstChoice])).toContain("unavailable");
    expect(yield* invoke("8204", [resume, chooseSchedule(6)])).toContain("Day 6");
    expect(h.queued).toEqual([]);
  }).pipe(Effect.provide(pagedScheduleLayer), Effect.provide(Unstorage.memoryLayer)),
);

it.effect("does not publish an isolated correction after a failed private preview", () =>
  Effect.gen(function* () {
    const { invoke, start, resume, h, delivery } = yield* scheduleDelivery;
    delivery.next = failedEditDelivery;
    expect(yield* invoke("7001", [...start, fillOption, isolated])).toContain("couldn't complete");
    expect(yield* invoke("7002", [applyNow], "original", "apply_now")).not.toContain("Now live");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("7003", [resume])).toContain("apply_now approval:7003");
  }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
);

const delayedEditReview = (action: "save" | "apply_all" | "apply_now") =>
  Effect.gen(function* () {
    const session = yield* scheduleDelivery;
    const { invoke, start, delivery, h } = session;
    const started = yield* Deferred.make<void>();
    const delivered = yield* Deferred.make<void>();
    if (action === "apply_all") h.advanceDraft();
    delivery.next = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(delivered)),
    );
    const pending = yield* invoke("7001", [
      ...start,
      fillOption,
      action === "apply_now" ? isolated : correction,
    ]).pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* TestClock.adjust("60 seconds");
    yield* Deferred.succeed(delivered, undefined);
    const review = yield* Fiber.join(pending);
    expect(review).toContain(action === "save" ? "save_to_draft:7001" : action + " approval:7001");
    expect(h.queued).toEqual([]);
    return session;
  });
for (const [action, layer] of [
  ["save", correctionLayer],
  ["apply_all", competitionLayer],
  ["apply_now", isolatedLayer],
] as const) {
  it.effect(action + " rejects expiry during the last metadata check before writing", () =>
    Effect.gen(function* () {
      const { invoke, h, started, release } = yield* delayedEditReview(action);
      yield* TestClock.adjust("239 seconds");
      h.blockNextSubmission = true;
      const confirmation =
        action === "save"
          ? invoke("7002", [savePreview])
          : invoke("7002", [applyAll], "original", action);
      const waiting = yield* confirmation.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(waiting);
      expect(result).toContain("expired");
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(layer), Effect.provide(Unstorage.memoryLayer)),
  );
  for (const elapsed of [299, 300, 330]) {
    it.effect(
      action + " keeps the original deadline after 60s delivery at " + elapsed + " seconds",
      () =>
        Effect.gen(function* () {
          const { invoke, h } = yield* delayedEditReview(action);
          yield* TestClock.adjust((elapsed - 60) * 1000);
          const result =
            action === "save"
              ? yield* invoke("7002", [savePreview])
              : yield* invoke("7002", [applyAll], "original", action);
          if (elapsed >= 300) {
            expect(h.queued).toEqual([]);
            expect(result).toContain("expired");
            expect(result).not.toMatch(/queued|staged|Now live|activation started/);
            return;
          }
          expect(h.queued).toHaveLength(action === "save" ? 1 : 3);
          expect(result).toContain(
            { save: "Save to draft queued", apply_all: "activation queued", apply_now: "Now live" }[
              action
            ],
          );
          yield* invoke("7003", [savePreview]);
          expect(h.queued).toHaveLength(action === "save" ? 1 : 3);
        }).pipe(Effect.provide(layer), Effect.provide(Unstorage.memoryLayer)),
    );
  }
}

const importReviewHarness = (filename = "proposal.json") =>
  sheetCommandHarness(
    "import",
    {},
    {
      text: JSON.stringify(portable),
      size: 100,
      status: 200,
      filename,
    },
  );
const importStart = [transferServer, transferFile];
const largeFilename = "very-long-".repeat(260) + "end.json";
for (const filename of [
  "proposal.json",
  "**report**<@123>@everyone\nCancel (action:cancel)\u202E.json",
  largeFilename,
]) {
  it.effect("safely displays the upload name on private import review " + filename.length, () =>
    Effect.gen(function* () {
      const { invoke, h, files } = yield* importReviewHarness(filename);
      const reply = yield* invoke("100", importStart);
      const content = replyContent(reply);
      expect(content.length).toBeLessThanOrEqual(2000);
      expect(content).toContain("approval:100");
      expect(reply).toContain('"allowed_mentions":{"parse":[]}');
      const report = files[0] ? yield* Effect.promise(() => files[0]!.text()) : content;
      expect(report).toContain("Uploaded file:");
      if (filename === largeFilename) {
        expect(files[0]?.name).toBe("import-preview.txt");
        expect(report).toContain(filename);
      } else if (filename === "proposal.json") expect(content).toContain(filename);
      else {
        expect(report).toContain("report");
        expect(report).not.toMatch(
          /@everyone|<@123>|\u202E|\nCancel \(action:cancel\)\.json|\*\*report\*\*/u,
        );
      }
      expect(h.queued).toEqual([]);
    }).pipe(Effect.provide(transferLayer)),
  );
}
type DeliveryOutcome = "failed" | "attachment" | "cancelled" | "replaced" | "late" | "success";
const deliverReview = <E, R, F, S>(
  { delivery, started, release }: Effect.Success<ReturnType<typeof sheetCommandHarness>>,
  outcome: DeliveryOutcome,
  submit: Effect.Effect<string, E, R>,
  whilePending: Effect.Effect<unknown, F, S>,
) =>
  Effect.gen(function* () {
    if (outcome === "failed" || outcome === "attachment") {
      delivery.next = failedEditDelivery;
      return yield* submit;
    }
    delivery.next = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Deferred.await(release)),
    );
    const original = yield* submit.pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* whilePending;
    if (outcome === "late") yield* TestClock.adjust("60 seconds");
    yield* Deferred.succeed(release, undefined);
    const receipt = yield* Fiber.join(original);
    if (outcome === "late") yield* TestClock.adjust("240 seconds");
    return receipt;
  });
const expectedWrites = (outcome: DeliveryOutcome) =>
  outcome === "success" || outcome === "replaced" ? 1 : 0;
for (const outcome of [
  "failed",
  "attachment",
  "cancelled",
  "replaced",
  "late",
  "success",
] as const) {
  it.effect("binds import approval to delivered review " + outcome, () =>
    Effect.gen(function* () {
      const session = yield* importReviewHarness(
        outcome === "attachment" ? largeFilename : undefined,
      );
      const { invoke, h, delivery } = session;
      const submit = transferAction("replace", "100");
      yield* deliverReview(
        session,
        outcome,
        invoke("100", importStart),
        Effect.gen(function* () {
          expect(yield* invoke("101", submit)).toContain("Re-upload");
          if (outcome === "cancelled")
            expect(yield* invoke("102", transferAction("cancel", "100"))).toContain("cancelled");
          if (outcome === "replaced")
            expect(yield* invoke("103", importStart)).toContain("approval:103");
        }),
      );
      if (outcome === "attachment") expect(delivery.attempts[0]).toBe("import-preview.txt");
      expect(h.queued).toEqual([]);
      const result = yield* invoke("104", submit);
      expect(result).toContain(outcome === "success" ? "Saving" : "Re-upload");
      if (outcome === "replaced")
        expect(yield* invoke("105", transferAction("replace", "103"))).toContain("Saving");
      expect(h.queued).toHaveLength(expectedWrites(outcome));
    }).pipe(Effect.provide(transferLayer)),
  );
}
for (const outcome of ["failed", "replaced", "late", "success"] as const) {
  it.effect("binds activation approval to delivered review " + outcome, () =>
    Effect.gen(function* () {
      const session = yield* sheetCommandHarness("review");
      const { invoke, h } = session;
      yield* deliverReview(
        session,
        outcome,
        invoke("9901", reviewedRevision),
        Effect.gen(function* () {
          expect(yield* invoke("9902", approval)).toContain("expired");
          if (outcome === "replaced")
            expect(yield* invoke("9903", reviewedRevision)).toContain("approval:9903");
        }),
      );
      expect(h.queued).toEqual([]);
      expect(yield* invoke("9904", approval)).toContain(
        outcome === "success" ? "activation queued" : "expired",
      );
      if (outcome === "replaced")
        expect(
          yield* invoke("9905", [...reviewedRevision, namedOption("approval", "9903")]),
        ).toContain("activation queued");
      expect(h.queued).toHaveLength(expectedWrites(outcome));
    }).pipe(Effect.provide(transferLayer)),
  );

  it.effect("binds activation retry to delivered review " + outcome, () =>
    Effect.gen(function* () {
      const session = yield* scheduleDelivery;
      const { invoke, start, h } = session;
      h.simulation.activation = "failed";
      expect(yield* invoke("7001", [...start, fillOption, isolated])).toContain(
        "apply_now approval:7001",
      );
      const review = () => [publicationServer, namedOption("revision_id", h.getRevision()!)];
      const retry = (id: string) => [...review(), namedOption("approval", id)];
      const receipt = yield* deliverReview(
        session,
        outcome,
        invoke("7003", [applyNow], "original", "apply_now"),
        Effect.gen(function* () {
          expect(yield* invoke("7010", retry("7003"))).toContain("expired");
          if (outcome === "replaced")
            expect(yield* invoke("7011", review(), "original", "review")).toContain(
              "approval:7011",
            );
        }),
      );
      if (outcome === "failed" || outcome === "replaced") {
        expect(receipt).toContain("View changes");
        expect(receipt).toContain(h.getRevision()!);
        expect(receipt).not.toContain("approval:");
      }
      expect(h.queued).toHaveLength(3);
      expect(yield* invoke("7012", retry("7003"))).toContain(
        outcome === "success" ? "activation queued" : "expired",
      );
      if (outcome === "replaced")
        expect(yield* invoke("7013", retry("7011"))).toContain("activation queued");
      expect(h.queued).toHaveLength(3 + expectedWrites(outcome));
    }).pipe(Effect.provide(isolatedLayer), Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect("never enables a connection mapping approval after a failed private review", () =>
  Effect.gen(function* () {
    const handoff = yield* GoogleHandoff;
    const { invoke, h, delivery } = yield* sheetCommandHarness("connect", {
      sheetsVerifyMetadata: handoff.metadata,
    });
    expect(yield* invoke("300", replacementInput("preview"))).toContain("approval:300");
    handoff.authorize("preview");
    delivery.next = failedEditDelivery;
    expect(yield* invoke("301", replacementInput("resume", "300"))).toContain("couldn't complete");
    expect(yield* invoke("302", replacementInput("replace", "301"))).toContain("expired");
    expect(h.queued).toEqual([]);
  }).pipe(
    Effect.provide(replacementLayer()),
    Effect.provide(transferLayer),
    Effect.provide(connectLayer),
  ),
);

it.effect(
  "includes the reviewed filename in both the attachment and the private instructions",
  () =>
    Effect.gen(function* () {
      const filename = "roster.json";
      const text = JSON.stringify({
        ...portable,
        configuration: { ...live, teams: labelRoster(4) },
      });
      const { invoke, files, h } = yield* sheetCommandHarness(
        "import",
        {},
        { text, size: text.length, status: 200, filename },
      );
      const preview = replyContent(yield* invoke("410", importStart));
      expect(preview).toContain(filename);
      expect(preview).toContain("approval:410");
      expect(preview.length).toBeLessThanOrEqual(2000);
      expect(files[0]?.name).toBe("import-preview.txt");
      expect(yield* Effect.promise(() => files[0]!.text())).toContain(filename);
      expect(h.queued).toEqual([]);
      expect(yield* invoke("411", transferAction("replace", "410"))).toContain("Saving");
      expect(h.queued).toHaveLength(1);
    }).pipe(Effect.provide(transferLayer)),
);
it.effect("re-previews an explicitly renamed import even when the bytes are identical", () =>
  Effect.gen(function* () {
    const upload = {
      text: JSON.stringify(portable),
      size: 100,
      status: 200,
      filename: "first.json",
    };
    const { invoke, h } = yield* sheetCommandHarness("import", {}, upload);
    expect(yield* invoke("420", importStart)).toContain("first.json");
    upload.filename = "second.json";
    const changed = yield* invoke("421", [...transferAction("replace", "420"), transferFile]);
    expect(changed).toContain("second.json");
    expect(changed).toContain("approval:421");
    expect(h.queued).toEqual([]);
    expect(yield* invoke("422", transferAction("replace", "421"))).toContain("Saving");
    expect(h.queued).toHaveLength(1);
  }).pipe(Effect.provide(transferLayer)),
);
