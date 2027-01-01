import { loadScheduleRooms } from "@/workflows/readOnly/scheduleRooms";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, Schema } from "effect";
import { renderPlainText } from "sheet-message-content/text";
import { AutoCheckinTestProvider } from "@/workflows/checkins/autoTestProvider";
import { UserScheduleProvider } from "@/workflows/schedules/provider";
import { CheckinsOpenInput, WorkspaceId } from "sheet-workflow-contracts";
import { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import {
  makeSheetDataProvider,
  resolveScheduleMonitorAccountId,
  resolveSchedulePlayerAccountIds,
  scheduleTimeReferenceMetadataForScheduleProjection,
  selectCheckinTemplate,
} from "./sheetDataProvider";

const timestampEpochMs = (value: unknown): ReadonlyArray<number> => {
  if (Array.isArray(value)) return value.flatMap(timestampEpochMs);
  if (typeof value !== "object" || value === null) return [];
  const part = value as {
    readonly type?: unknown;
    readonly epochMs?: unknown;
    readonly parts?: unknown;
  };
  if (part.type === "timestamp" && typeof part.epochMs === "number") return [part.epochMs];
  return Array.isArray(part.parts) ? timestampEpochMs(part.parts) : [];
};

describe("selected autonomous check-in generation", () => {
  it.effect("keeps the selected hour and timing across check-in and room-order generation", () =>
    Effect.gen(function* () {
      const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("workspace-1");
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const hour82Start = Date.UTC(2026, 8, 10, 12);

      const persistence = {
        workspaces: {
          getWorkspaceConfigByWorkspaceId: () =>
            Effect.succeed(
              Option.some({
                workspaceId,
                sheetId: "sheet-1",
                autoCheckin: true,
                monitorConversationId: null,
                createdAt: 0,
                updatedAt: 0,
                deletedAt: null,
              }),
            ),
          getWorkspaceConversations: () =>
            Effect.succeed([
              {
                workspaceId,
                conversationId: "conversation-main",
                name: "main",
                running: true,
                roleId: null,
                checkinConversationId: null,
                createdAt: 0,
                updatedAt: 0,
                deletedAt: null,
              },
            ]),
        },
        sheetConfiguration: {
          getSheetConfiguration: () =>
            Effect.succeed(
              Option.some({
                source: {
                  kind: "legacy",
                  binding: {
                    status: "bound",
                    expectedTitle: "Thee's Sheet Settings",
                    spreadsheetId: "sheet-1",
                    sheetId: 1,
                    scheduleTimeReference: {
                      kind: "chapter-start",
                      instantEpochMs: chapterStart,
                      hour: 49,
                    },
                  },
                },
              }),
            ),
        },
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as TrustedSheetPersistence["Service"] /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      let overfillCount = 1;
      const checkinProvider = {
        loadCheckin: () =>
          Effect.succeed({
            eventStartEpochMs: chapterStart,
            schedules: [
              { hour: 81, fills: [], overfillCount, monitor: null },
              {
                hour: 82,
                fills: [{ accountId: "player-1", name: "Player" }],
                overfillCount: 0,
                monitor: null,
              },
            ],
          }),
        loadLegacyScheduleTimeReference: () => Effect.die("unused"),
        loadRoomOrder: () =>
          Effect.succeed({
            eventStartEpochMs: chapterStart,
            schedules: [
              {
                hour: 81,
                fills: [{ accountId: "player-0", name: "Previous Player", enc: false }],
                monitor: "Miku",
              },
              {
                hour: 82,
                fills: [{ accountId: "player-1", name: "Player", enc: false }],
                monitor: "Airi",
              },
            ],
            teamsByPlayerName: new Map([
              [
                "Player",
                [
                  {
                    playerId: "player-1",
                    playerName: "Player",
                    teamName: "Team",
                    tags: [],
                    lead: 1,
                    backline: 1,
                    talent: 1,
                    encable: false,
                    tierer: false,
                  },
                ],
              ],
            ]),
          }),
      } as typeof AutoCheckinTestProvider.Service;
      const scheduleProvider = {
        load: () => Effect.die("unused"),
        loadAll: () => Effect.die("unused"),
      } as typeof UserScheduleProvider.Service;
      const provider = makeSheetDataProvider(
        persistence,
        checkinProvider,
        scheduleProvider,
        "discord-main",
      );

      const source = {
        kind: "legacy",
        binding: {
          status: "bound",
          expectedTitle: "Thee's Sheet Settings",
          spreadsheetId: "sheet-1",
          sheetId: 1,
          scheduleTimeReference: {
            kind: "chapter-start",
            instantEpochMs: chapterStart,
            hour: 49,
          },
        },
      };
      const admittedTarget = Schema.decodeUnknownSync(CheckinsOpenInput)({
        workspaceId,
        admittedTarget: { spreadsheetId: "sheet-1", source: structuredClone(source) },
      }).admittedTarget;

      const original = {
        workspaceId,
        source,
        activeRevisionId: null,
        legacyBinding: null,
        draftVersion: 1,
        baseRevisionId: null,
        baselineDigest: null,
        draft: null,
        diagnostics: [],
        updatedBy: null,
        createdAt: 1,
        updatedAt: 1,
        deletedAt: null,
      };
      type Row =
        Effect.Success<
          ReturnType<typeof persistence.sheetConfiguration.getSheetConfiguration>
        > extends Option.Option<infer R>
          ? R
          : never;
      let row: Row | null = original;
      const observed: string[] = [];
      const column = { sheetId: 0, startRow: 0, endRow: "sheet-end", startColumn: 0, endColumn: 1 };
      const guarded = makeSheetDataProvider(
        {
          ...persistence,
          sheetConfiguration: {
            ...persistence.sheetConfiguration,
            getSheetConfiguration: () => Effect.succeed(Option.fromNullishOr(row)),
            getSheetConfigurationRevisionById: ({ revisionId }) =>
              Effect.succeed(
                Option.some({
                  workspaceId,
                  revisionId,
                  spreadsheetId: "sheet-1",
                  createdBy: "fixture",
                  createdAt: 1,
                  updatedAt: 1,
                  deletedAt: null,
                  configuration: {
                    schemaVersion: 1,
                    spreadsheetId: "sheet-1",
                    users: {
                      userIds: column,
                      userSheetNames: { ...column, startColumn: 1, endColumn: 2 },
                    },
                    teams: [],
                    event: { startTimeEpochMs: chapterStart },
                    schedules: [],
                    runners: [],
                  },
                }),
              ),
          },
        },
        {
          ...checkinProvider,
          loadCheckin: (...args) => {
            observed.push(args[0]);
            return checkinProvider.loadCheckin(...args);
          },
          loadRoomOrder: (...args) => {
            observed.push(args[0]);
            return checkinProvider.loadRoomOrder(...args);
          },
        },
        scheduleProvider,
        "discord-main",
      );
      const bound = { workspaceId, conversationName: "main", hour: 82, admittedTarget };

      for (row of [
        null,
        { ...original, workspaceId: "foreign" },
        { ...original, deletedAt: 1 },
        { ...original, source: {} },
        { ...original, source: { kind: "owned", revisionId: null } },
        ...[{ sheetId: 2 }, { spreadsheetId: "sheet-2" }, { expectedTitle: "changed" }].map(
          (patch) => ({
            ...original,
            source: { ...source, binding: { ...source.binding, ...patch } },
          }),
        ),
      ]) {
        expect(yield* Effect.isFailure(guarded.generateCheckin(bound))).toBe(true);
        expect(yield* Effect.isFailure(guarded.generateRoomOrder(bound))).toBe(true);
      }
      row = { ...original, activeRevisionId: "r2", source: { kind: "owned", revisionId: "r2" } };
      const old = Schema.decodeUnknownSync(CheckinsOpenInput)({
        workspaceId,
        conversationName: "main",
        hour: 82,
        admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "owned", revisionId: "r1" } },
      });
      expect(yield* Effect.isFailure(guarded.generateCheckin(old))).toBe(true);
      expect(yield* Effect.isFailure(guarded.generateRoomOrder(old))).toBe(true);
      expect(observed).toEqual([]);
      row = original;
      const generatedCheckin = yield* guarded.generateCheckin({
        admittedTarget,
        workspaceId,
        conversationName: "main",
        hour: 82,
        template: "{{mentionsString}} {{hourString}} {{timeStampString}}",
      });
      source.binding.sheetId++;
      expect(yield* Effect.isFailure(guarded.generateRoomOrder(bound))).toBe(true);
      source.binding.sheetId--;
      const generatedRoomOrder = yield* guarded.generateRoomOrder({
        admittedTarget,
        workspaceId,
        conversationName: "main",
        hour: 82,
      });

      expect(observed).toEqual(["sheet-1", "sheet-1"]);
      const preview = yield* loadScheduleRooms(
        persistence,
        {
          workspaceId,
          query: { runningConversationId: "conversation-main", hour: 82 },
        },
        provider,
      );
      expect(preview).toMatchObject({
        rooms: ["main"],
        checkin: {
          room: "main",
          hour: 82,
          runningConversationId: "conversation-main",
          checkinConversationId: "conversation-main",
        },
      });
      expect(preview).toMatchObject({ checkin: generatedCheckin.review });
      const emptyHour = () =>
        provider.generateCheckin({
          workspaceId,
          conversationId: "conversation-main",
          hour: 81,
          template: "{{mentionsString}}",
        });
      const before = yield* emptyHour();
      overfillCount = 2;
      const after = yield* emptyHour();
      expect(before.initialMessage).toBeNull();
      expect(after.initialMessage).toBeNull();
      expect(renderPlainText(before.monitorCheckinMessage)).toContain("+4 empty slots");
      expect(renderPlainText(after.monitorCheckinMessage)).toContain("+3 empty slots");
      expect(after.review?.roster).not.toEqual(before.review?.roster);
      expect(generatedCheckin.hour).toBe(82);
      expect(timestampEpochMs(generatedCheckin.initialMessage)).toEqual([hour82Start]);
      expect(generatedRoomOrder.hour).toBe(82);
      expect(timestampEpochMs(generatedRoomOrder.content)).toEqual([
        hour82Start,
        hour82Start + 3_600_000,
      ]);
      expect(generatedRoomOrder.monitor).toBe("Airi");
      expect(generatedRoomOrder.previousMonitor).toBe("Miku");
      expect(generatedRoomOrder.previousMonitorHistoryKnown).toBe(true);
      expect(renderPlainText(generatedRoomOrder.content)).toContain("Monis: In Airi · Out Miku");
    }),
  );
});

describe("resolveSchedulePlayerAccountIds", () => {
  it("resolves known schedule names and leaves unknown names unlinked", () => {
    expect(
      resolveSchedulePlayerAccountIds(
        [{ accountId: "account-theerie", name: "Theerie" }],
        ["Theerie", "Missing"],
      ),
    ).toEqual(["account-theerie", null]);
  });

  it("does not guess when duplicate sheet names have different accounts", () => {
    expect(
      resolveSchedulePlayerAccountIds(
        [
          { accountId: "account-one", name: "Shared" },
          { accountId: "account-two", name: "Shared" },
        ],
        ["Shared"],
      ),
    ).toEqual([null]);
  });
});

describe("resolveScheduleMonitorAccountId", () => {
  it("projects an unambiguous monitor identity", () => {
    expect(
      resolveScheduleMonitorAccountId([{ accountId: "monitor-1", name: "Miku" }], "Miku"),
    ).toBe("monitor-1");
  });

  it("leaves missing and ambiguous monitor identities unresolved", () => {
    const monitors = [
      { accountId: "monitor-1", name: "Miku" },
      { accountId: "monitor-2", name: "Miku" },
    ];
    expect(resolveScheduleMonitorAccountId(monitors, "Miku")).toBeUndefined();
    expect(resolveScheduleMonitorAccountId(monitors, "Missing")).toBeUndefined();
    expect(resolveScheduleMonitorAccountId(monitors, null)).toBeUndefined();
  });
});

describe("selectCheckinTemplate", () => {
  it("preserves a defined manual template, including blank text", () => {
    expect(
      selectCheckinTemplate({
        explicitTemplate: "  ",
        savedTemplate: "saved",
        fallbackTemplate: "random",
      }),
    ).toBe("  ");
  });

  it("uses saved nonblank content before the randomized fallback", () => {
    expect(
      selectCheckinTemplate({
        explicitTemplate: undefined,
        savedTemplate: "  saved  ",
        fallbackTemplate: "random",
      }),
    ).toBe("  saved  ");
    expect(
      selectCheckinTemplate({
        explicitTemplate: undefined,
        savedTemplate: "  ",
        fallbackTemplate: "random",
      }),
    ).toBe("random");
  });
});

describe("scheduleTimeReferenceMetadataForScheduleProjection", () => {
  const chapterStartEpochMs = Date.UTC(2026, 8, 9, 3);

  it("infers a legacy chapter reference from complete schedule evidence", () => {
    expect(
      scheduleTimeReferenceMetadataForScheduleProjection({
        eventStartEpochMs: chapterStartEpochMs,
        scheduleHours: [193, null, 49, 82],
        establishedReference: undefined,
      }),
    ).toEqual({
      kind: "chapter-start",
      instantEpochMs: chapterStartEpochMs,
      hour: 49,
    });
  });

  it("keeps the established reference stable when rows change", () => {
    const establishedReference = {
      kind: "event-start" as const,
      instantEpochMs: Date.UTC(2026, 8, 7, 3),
      hour: 1 as const,
    };

    expect(
      scheduleTimeReferenceMetadataForScheduleProjection({
        eventStartEpochMs: chapterStartEpochMs,
        scheduleHours: [49, 82],
        establishedReference,
      }),
    ).toBe(establishedReference);
  });
});
