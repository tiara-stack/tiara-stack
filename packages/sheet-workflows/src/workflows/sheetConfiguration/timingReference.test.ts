import { createHash } from "node:crypto";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlClient } from "effect/unstable/sql";
import { mappingFingerprint } from "../../services/sheetReplacement";
import { Cause, Context, Effect, Exit, Layer, Logger, Option, Schema } from "effect";
import { describe, expect, it } from "@effect/vitest";
import {
  SheetConfigurationSource,
  ScheduleTimeReferenceMetadata,
  scheduleTimeReferenceMetadataForSource,
  type SheetConfigurationSource as SheetConfigurationSourceValue,
  WebSheetConfiguration,
} from "sheet-domain";
import type { SheetSnapshotTab, SheetSnapshotWindow } from "sheet-workflow-contracts";
import { SheetConfigurationSaveDraft, SpreadsheetId, WorkspaceId } from "sheet-workflow-contracts";
import { EffectivePrincipal, UserId } from "sheet-auth/identity";
import {
  SheetConfigurationWorkflowOperations,
  sheetConfigurationWorkflowOperationsLayer,
  type Attribution,
} from "./operations";
import {
  SheetSnapshotProvider,
  SheetSnapshotProviderError,
} from "../readOnly/sheetSnapshotProvider";
import {
  TrustedSheetPersistence,
  type TrustedSheetPersistenceShape,
} from "sheet-zero-server/persistence";
import { makeTrustedSheetPersistenceMock } from "@/services/testHelpers";
import { SheetDataProvider } from "@/services/sheetDataProvider";
import type { SheetSnapshotProvider as SheetSnapshotProviderService } from "../readOnly/sheetSnapshotProvider";

const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("workspace-1");
const spreadsheetId = "spreadsheet-1";
const settingsSheetId = 1;
const scheduleSheetId = 3;
const eventReferenceInstant = Date.UTC(2026, 8, 7, 3);
const chapterReferenceInstant = Date.UTC(2026, 8, 9, 3);
const scheduleTimeReferenceEquivalence = Schema.toEquivalence(ScheduleTimeReferenceMetadata);
const scheduleTimeReferenceForUnknownSource = (value: unknown) => {
  const source = Schema.decodeUnknownOption(SheetConfigurationSource)(value);
  return Option.isSome(source) ? scheduleTimeReferenceMetadataForSource(source.value) : undefined;
};

const tabs: ReadonlyArray<SheetSnapshotTab> = [
  {
    sheetId: settingsSheetId,
    title: "Thee's Sheet Settings",
    hidden: false,
    sheetType: "GRID",
    rowCount: 200,
    columnCount: 40,
  },
  {
    sheetId: 2,
    title: "Users",
    hidden: false,
    sheetType: "GRID",
    rowCount: 100,
    columnCount: 10,
  },
  {
    sheetId: scheduleSheetId,
    title: "Schedule",
    hidden: false,
    sheetType: "GRID",
    rowCount: 200,
    columnCount: 10,
  },
];

const settingsCell = (row: number, column: number, formattedValue: string) => ({
  row: 7 + row,
  column: 1 + column,
  formattedValue,
});

const legacySettingsCells = (
  eventStartEpochMs = chapterReferenceInstant,
  hourRange = "A1:A4",
  visibility = "E1:E1",
) => [
  settingsCell(0, 0, "User IDs"),
  settingsCell(0, 1, "Users!A1:A4"),
  settingsCell(1, 0, "User Sheet Names"),
  settingsCell(1, 1, "Users!B1:B4"),
  settingsCell(0, 13, "Start Time"),
  settingsCell(0, 14, String(eventStartEpochMs / 1_000)),
  settingsCell(0, 16, "Miku"),
  settingsCell(0, 17, "2"),
  settingsCell(0, 18, "Schedule"),
  settingsCell(0, 19, hourRange),
  settingsCell(0, 20, "auto"),
  settingsCell(0, 22, "none"),
  settingsCell(0, 23, "B1:B4"),
  settingsCell(0, 24, "C1:C4"),
  settingsCell(0, 25, "D1:D4"),
  settingsCell(0, 28, visibility),
];

const scheduleCells = (hours: ReadonlyArray<number | null>) =>
  hours.flatMap((hour, row) =>
    hour === null ? [] : [{ row, column: 0, formattedValue: String(hour) }],
  );

const makeSnapshotProvider = (
  hours: ReadonlyArray<number | null> | (() => ReadonlyArray<number | null>) = [49, 50, 82, 193],
  onRead?: (sheetId: number, window: SheetSnapshotWindow) => void,
  visibility?: () => string,
): SheetSnapshotProviderService["Service"] => {
  const currentHours = typeof hours === "function" ? hours : () => hours;
  return {
    verifyMetadata: () => Effect.die("unexpected verification"),
    describe: (requestedSpreadsheetId) =>
      Effect.succeed({
        spreadsheetId: Schema.decodeUnknownSync(SpreadsheetId)(requestedSpreadsheetId),
        tabs,
        metadataFetchedAtEpochMs: 0,
      }),
    readSnapshot: (requestedSpreadsheetId, sheetId, window, _readPolicy) => {
      const tab = tabs.find((candidate) => candidate.sheetId === sheetId);
      if (tab === undefined) return Effect.die(`Unknown test sheet ${sheetId}`);
      onRead?.(sheetId, window);
      return Effect.succeed({
        spreadsheetId: Schema.decodeUnknownSync(SpreadsheetId)(requestedSpreadsheetId),
        tab,
        window,
        cells:
          sheetId === settingsSheetId
            ? legacySettingsCells(
                chapterReferenceInstant,
                `A1:A${Math.max(4, currentHours().length)}`,
                visibility?.(),
              )
            : scheduleCells(currentHours()).filter(
                ({ row }) => row >= window.startRow && row < window.startRow + window.rowCount,
              ),
        rowMetadata: [],
        columnMetadata: [],
        merges: [],
        metadataFetchedAtEpochMs: 0,
        windowFetchedAtEpochMs: 0,
      });
    },
  };
};

const makeDataProvider = (resolvedSpreadsheetId = spreadsheetId) =>
  SheetDataProvider.testLayer({
    generateCheckin: () => Effect.die("unused"),
    resolveCheckinMessageTarget: () => Effect.die("unused"),
    generateRoomOrder: () => Effect.die("unused"),
    loadWorkspaceSchedules: () => Effect.die("unused"),
    resolveSpreadsheetId: () =>
      Effect.succeed(Option.some(Schema.decodeUnknownSync(SpreadsheetId)(resolvedSpreadsheetId))),
  });

const legacySource = {
  kind: "legacy",
  binding: {
    status: "bound",
    expectedTitle: "Thee's Sheet Settings",
    spreadsheetId,
    sheetId: settingsSheetId,
    layoutVersion: "legacy-settings-layout-v1",
  },
} as const satisfies SheetConfigurationSourceValue;

const makeSheetRow = (
  source: SheetConfigurationSourceValue,
  draftVersion = 4,
): ConfigWorkspaceSheetRow => ({
  workspaceId,
  source,
  legacyBinding: source.kind === "legacy" ? source.binding : null,
  draftVersion,
  baseRevisionId: null,
  baselineDigest: null,
  draft: null,
  diagnostics: [],
  activeRevisionId: source.kind === "owned" ? source.revisionId : null,
  updatedBy: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
});

const attribution: Attribution = {
  invocationId: "timing-reference-operation",
  principal: { kind: "user", userId: Schema.decodeUnknownSync(UserId)("user-1") },
};

const makeOwnedConfiguration = (): WebSheetConfiguration => ({
  schemaVersion: 2,
  spreadsheetId,
  users: {
    userIds: { sheetId: 2, startRow: 0, endRow: 4, startColumn: 0, endColumn: 1 },
    userSheetNames: { sheetId: 2, startRow: 0, endRow: 4, startColumn: 1, endColumn: 2 },
  },
  teams: [],
  event: {
    startTimeEpochMs: eventReferenceInstant,
    scheduleTimeReference: {
      kind: "event-start",
      instantEpochMs: eventReferenceInstant,
      hour: 1,
    },
  },
  schedules: [],
  runners: [],
});

const makeOwnedLegacyConfiguration = (): WebSheetConfiguration => ({
  ...makeOwnedConfiguration(),
  schemaVersion: 1,
  event: { startTimeEpochMs: chapterReferenceInstant },
  schedules: [
    {
      entryId: "schedule-1",
      channel: "main",
      day: 1,
      sheetId: scheduleSheetId,
      hourRange: { startRow: 0, endRow: 4, startColumn: 0, endColumn: 1 },
      breakRange: "auto",
      encoding: "none",
      fillRange: { startRow: 0, endRow: 4, startColumn: 1, endColumn: 2 },
      overfillRange: { startRow: 0, endRow: 4, startColumn: 2, endColumn: 3 },
      standbyRange: { startRow: 0, endRow: 4, startColumn: 3, endColumn: 4 },
      visibleCell: { startRow: 0, endRow: 1, startColumn: 4, endColumn: 5 },
    },
  ],
});

type OptionValue<Value> = Value extends Option.Option<infer Element> ? Element : never;
type ConfigWorkspaceSheetRow = OptionValue<
  Effect.Success<
    ReturnType<TrustedSheetPersistenceShape["sheetConfiguration"]["getSheetConfiguration"]>
  >
>;
type ConfigWorkspaceSheetRevisionRow = OptionValue<
  Effect.Success<
    ReturnType<
      TrustedSheetPersistenceShape["sheetConfiguration"]["getSheetConfigurationRevisionById"]
    >
  >
>;

type ScheduleTimeReferenceTestStateShape = {
  readonly persistence: TrustedSheetPersistenceShape;
  readonly verifiedWrites: readonly unknown[];
  readonly failureAudits: readonly unknown[];
  readonly draftWriteVersions: readonly number[];
  readonly currentRow: () => ConfigWorkspaceSheetRow;
  readonly establishCalls: () => number;
  readonly bumpDraftVersion: () => void;
};

class ScheduleTimeReferenceTestState extends Context.Service<
  ScheduleTimeReferenceTestState,
  ScheduleTimeReferenceTestStateShape
>()("sheet-workflows/ScheduleTimeReferenceTestState") {}

const makePersistence = (options: {
  readonly row: ConfigWorkspaceSheetRow;
  readonly revision?: ConfigWorkspaceSheetRevisionRow;
  readonly historical?: ConfigWorkspaceSheetRevisionRow;
}): Layer.Layer<TrustedSheetPersistence | ScheduleTimeReferenceTestState> => {
  const stateLayer = Layer.sync(ScheduleTimeReferenceTestState, () => {
    const base = makeTrustedSheetPersistenceMock();
    let row = options.row;
    const draftWriteVersions: number[] = [];
    const verifiedWrites: unknown[] = [];
    const failureAudits: unknown[] = [];
    let savedRevision: ConfigWorkspaceSheetRevisionRow | undefined;
    let establishCalls = 0;
    const bumpDraftVersion = () => {
      row = { ...row, draftVersion: row.draftVersion + 1 };
    };
    const establish: TrustedSheetPersistenceShape["sheetConfiguration"]["establishSheetConfigurationScheduleTimeReference"] =
      (args) =>
        Effect.gen(function* () {
          const currentReference = scheduleTimeReferenceForUnknownSource(row.source);
          const requestedReference = scheduleTimeReferenceForUnknownSource(args.source);
          if (
            currentReference !== undefined &&
            requestedReference !== undefined &&
            scheduleTimeReferenceEquivalence(currentReference, requestedReference)
          ) {
            return;
          }
          if (args.expectedDraftVersion !== row.draftVersion) {
            return yield* Effect.die("draft version conflict");
          }
          row = { ...row, source: args.source, draftVersion: row.draftVersion + 1 };
          establishCalls += 1;
        });
    const persistence: TrustedSheetPersistenceShape = {
      ...base,
      sheetConfiguration: {
        ...base.sheetConfiguration,
        recordSheetConfigurationAudit: (audit) =>
          Effect.sync(() => {
            failureAudits.push(audit);
          }),
        saveSheetConfigurationRevision: (args) =>
          Effect.sync(() => {
            verifiedWrites.push({ operation: "saveRevision", ...args });
            savedRevision = {
              workspaceId: args.workspaceId,
              revisionId: args.revisionId,
              configuration: args.configuration,
              spreadsheetId,
              createdAt: args.createdAtEpochMs,
              updatedAt: args.createdAtEpochMs,
              createdBy: args.createdBy,
              deletedAt: null,
            };
          }),
        discardSheetConfigurationDraft: (args) =>
          Effect.sync(() => {
            verifiedWrites.push({ operation: "discard", ...args });
          }),
        rollbackSheetConfiguration: (args) =>
          Effect.sync(() => {
            verifiedWrites.push({ operation: "rollback", ...args });
            row = { ...row, activeRevisionId: args.revisionId };
          }),
        activateSheetConfigurationRevision: (args) =>
          Effect.sync(() => {
            verifiedWrites.push({ operation: "activate", ...args });
          }),
        upsertSheetConfigurationDraft: ({
          workspaceId,
          expectedDraftVersion,
          baselineDigest,
          draft,
          diagnostics,
        }) =>
          Effect.sync(() => {
            draftWriteVersions.push(expectedDraftVersion);
            row = {
              ...row,
              workspaceId,
              baselineDigest,
              draft,
              diagnostics,
              draftVersion: row.draftVersion + 1,
            };
          }),
        getSheetConfiguration: () => Effect.succeed(Option.some(row)),
        getSheetConfigurationRevisionById: ({ revisionId }) =>
          Effect.succeed(
            Option.fromUndefinedOr(
              [savedRevision, options.historical].find((r) => r?.revisionId === revisionId) ??
                options.revision,
            ),
          ),
        establishSheetConfigurationScheduleTimeReference: establish,
      },
    };
    return {
      persistence,
      draftWriteVersions,
      verifiedWrites,
      failureAudits,
      currentRow: () => row,
      establishCalls: () => establishCalls,
      bumpDraftVersion,
    };
  });
  return Layer.effect(
    TrustedSheetPersistence,
    Effect.map(ScheduleTimeReferenceTestState, ({ persistence }) => persistence),
  ).pipe(Layer.provideMerge(stateLayer));
};

const runWith = <A>(
  effect: Effect.Effect<
    A,
    unknown,
    SheetConfigurationWorkflowOperations | ScheduleTimeReferenceTestState
  >,
  persistence: Layer.Layer<TrustedSheetPersistence | ScheduleTimeReferenceTestState>,
  snapshotProvider: SheetSnapshotProviderService["Service"],
) =>
  effect.pipe(
    Effect.provide(sheetConfigurationWorkflowOperationsLayer),
    Effect.provide(persistence),
    Effect.provide(makeDataProvider()),
    Effect.provide(SheetSnapshotProvider.testLayer(snapshotProvider)),
  );

describe("Sheet Configuration timing reference lifecycle", () => {
  it.effect("previews and applies the captured hour-49 legacy mapping", () => {
    const persistenceLayer = makePersistence({ row: makeSheetRow(legacySource) });
    const snapshot = makeSnapshotProvider(undefined, undefined, () => "E1:E4");
    return runWith(
      Effect.gen(function* () {
        const state = yield* ScheduleTimeReferenceTestState;
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );

        expect(preview.status).toBe("ready");
        expect(preview.draftVersion).toBe(4);
        expect(preview.proposedReference).toEqual({
          kind: "chapter-start",
          instantEpochMs: chapterReferenceInstant,
          hour: 49,
        });
        expect(preview.mappings.find(({ hour }) => hour === 49)).toEqual({
          hour: 49,
          legacyStartEpochMs: chapterReferenceInstant + 48 * 3_600_000,
          legacyEndEpochMs: chapterReferenceInstant + 49 * 3_600_000,
          proposedStartEpochMs: chapterReferenceInstant,
          proposedEndEpochMs: chapterReferenceInstant + 3_600_000,
        });
        const applied = yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: preview.draftVersion,
            expectedBaselineDigest: preview.baselineDigest,
            reference: preview.proposedReference!,
          },
          attribution,
        );

        expect(applied.status).toBe("applied");
        expect(applied.draftVersion).toBe(5);
        expect(state.currentRow().source).toMatchObject({
          kind: "legacy",
          binding: { scheduleTimeReference: preview.proposedReference },
        });
        expect(state.currentRow()).toMatchObject({
          draft: null,
          activeRevisionId: null,
          baselineDigest: null,
        });
        expect(state.establishCalls()).toBe(1);
      }),
      persistenceLayer,
      snapshot,
    );
  });

  it.effect("imports only E1 from legacy E1:E4 but checks the original range on activation", () => {
    let visibility = "E1:E4";
    const revisionId = "candidate";
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        expect(preview.status).toBe("ready");
        yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: preview.draftVersion,
            expectedBaselineDigest: preview.baselineDigest,
            reference: preview.proposedReference!,
          },
          attribution,
        );
        const imported = yield* operations.importLegacy(
          { workspaceId, attemptId: "import-visibility" },
          attribution,
        );
        expect(imported.status).toBe("succeeded");
        expect(imported.configuration?.schedules[0]?.visibleCell).toEqual({
          startRow: 0,
          endRow: 1,
          startColumn: 4,
          endColumn: 5,
        });
        expect(imported.diagnostics).toContainEqual(
          expect.objectContaining({ path: "schedules[0].visibleCell", severity: "warning" }),
        );
        yield* operations.saveRevision(
          {
            workspaceId,
            expectedDraftVersion: imported.draftVersion,
            configuration: imported.configuration!,
            revisionId,
          },
          attribution,
        );
        const activate = () =>
          operations.activate(
            {
              workspaceId,
              revisionId,
              expectedDraftVersion: imported.draftVersion,
              expectedBaselineDigest: imported.baselineDigest,
            },
            attribution,
          );
        visibility = "E1:E3";
        const changed = yield* Effect.exit(activate());
        expect(Exit.findErrorOption(changed)).toMatchObject({
          _tag: "Some",
          value: { _tag: "BusinessRuleRejected", code: "LegacySourceChanged" },
        });
        visibility = "E1:E4";
        expect((yield* activate()).activeRevisionId).toBe(revisionId);
      }),
      makePersistence({ row: makeSheetRow(legacySource) }),
      makeSnapshotProvider(undefined, undefined, () => visibility),
    );
  });

  it.effect("rejects stale evidence and makes a repeated apply idempotent", () => {
    const persistenceLayer = makePersistence({ row: makeSheetRow(legacySource) });
    let hours: ReadonlyArray<number | null> = [49, 50, 82, 193];
    const snapshotProvider = makeSnapshotProvider(() => hours);
    return runWith(
      Effect.gen(function* () {
        const state = yield* ScheduleTimeReferenceTestState;
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        hours = [50, 51, 82, 193];
        const stale = yield* Effect.exit(
          operations.applyScheduleTimeReference(
            {
              workspaceId,
              expectedDraftVersion: preview.draftVersion,
              expectedBaselineDigest: preview.baselineDigest,
              reference: preview.proposedReference!,
            },
            attribution,
          ),
        );
        expect(Exit.isFailure(stale)).toBe(true);
        expect(state.establishCalls()).toBe(0);

        const fresh = yield* operations.previewScheduleTimeReference({ workspaceId }, attribution);
        const applied = yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: fresh.draftVersion,
            expectedBaselineDigest: fresh.baselineDigest,
            reference: fresh.proposedReference!,
          },
          attribution,
        );
        const repeated = yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: fresh.draftVersion,
            expectedBaselineDigest: fresh.baselineDigest,
            reference: fresh.proposedReference!,
          },
          attribution,
        );
        expect(applied.status).toBe("applied");
        expect(repeated.status).toBe("already-applied");
        expect(state.establishCalls()).toBe(1);
      }),
      persistenceLayer,
      snapshotProvider,
    );
  });

  it.effect("keeps competing applies idempotent for one captured reference", () => {
    const persistenceLayer = makePersistence({ row: makeSheetRow(legacySource) });
    return runWith(
      Effect.gen(function* () {
        const state = yield* ScheduleTimeReferenceTestState;
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        const input = {
          workspaceId,
          expectedDraftVersion: preview.draftVersion,
          expectedBaselineDigest: preview.baselineDigest,
          reference: preview.proposedReference!,
        };
        const outcomes = yield* Effect.all(
          [
            Effect.exit(operations.applyScheduleTimeReference(input, attribution)),
            Effect.exit(operations.applyScheduleTimeReference(input, attribution)),
          ],
          { concurrency: 2 },
        );
        const statuses = outcomes.flatMap((outcome) =>
          Exit.isSuccess(outcome) ? [outcome.value.status] : [],
        );

        expect(outcomes.every(Exit.isSuccess)).toBe(true);
        expect(statuses).toHaveLength(2);
        expect(statuses).toContain("applied");
        expect(
          statuses.every((status) => status === "applied" || status === "already-applied"),
        ).toBe(true);
        expect(state.establishCalls()).toBe(1);
        expect(state.currentRow().source).toMatchObject({
          kind: "legacy",
          binding: { scheduleTimeReference: preview.proposedReference },
        });
      }),
      persistenceLayer,
      makeSnapshotProvider(),
    );
  });

  it.effect("rejects an A-B-A timing apply after an intervening generation", () => {
    const persistenceLayer = makePersistence({ row: makeSheetRow(legacySource) });
    return runWith(
      Effect.gen(function* () {
        const state = yield* ScheduleTimeReferenceTestState;
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        const input = {
          workspaceId,
          expectedDraftVersion: preview.draftVersion,
          expectedBaselineDigest: preview.baselineDigest,
          reference: preview.proposedReference!,
        };

        yield* operations.applyScheduleTimeReference(input, attribution);
        state.bumpDraftVersion();
        const stale = yield* Effect.exit(operations.applyScheduleTimeReference(input, attribution));

        expect(Exit.isFailure(stale)).toBe(true);
        expect(state.establishCalls()).toBe(1);
        expect(state.currentRow().draftVersion).toBe(preview.draftVersion + 2);
      }),
      persistenceLayer,
      makeSnapshotProvider(),
    );
  });

  it.effect("keeps an ambiguous legacy schedule unresolved", () => {
    const persistenceLayer = makePersistence({ row: makeSheetRow(legacySource) });
    const snapshotProvider = makeSnapshotProvider([null, null, null]);
    return runWith(
      Effect.gen(function* () {
        const state = yield* ScheduleTimeReferenceTestState;
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        expect(preview.status).toBe("unresolved");
        expect(preview.proposedReference).toBeNull();
        expect(preview.diagnostics).toEqual([
          expect.objectContaining({ code: "ScheduleTimeReferenceUnresolved" }),
        ]);
        const rejected = yield* Effect.exit(
          operations.applyScheduleTimeReference(
            {
              workspaceId,
              expectedDraftVersion: preview.draftVersion,
              expectedBaselineDigest: preview.baselineDigest,
              reference: {
                kind: "event-start",
                instantEpochMs: chapterReferenceInstant,
                hour: 1,
              },
            },
            attribution,
          ),
        );
        expect(Exit.isFailure(rejected)).toBe(true);
        expect(state.establishCalls()).toBe(0);
      }),
      persistenceLayer,
      snapshotProvider,
    );
  });

  it.effect(
    "reads the complete configured hour range when evidence is beyond the first page",
    () => {
      const hours = Array.from({ length: 104 }, () => null as number | null);
      hours[103] = 49;
      const persistenceLayer = makePersistence({ row: makeSheetRow(legacySource) });
      const scheduleWindows: Array<{ readonly startRow: number; readonly rowCount: number }> = [];
      return runWith(
        Effect.gen(function* () {
          const state = yield* ScheduleTimeReferenceTestState;
          const operations = yield* SheetConfigurationWorkflowOperations;
          const preview = yield* operations.previewScheduleTimeReference(
            { workspaceId },
            attribution,
          );
          expect(preview.proposedReference).toEqual({
            kind: "chapter-start",
            instantEpochMs: chapterReferenceInstant,
            hour: 49,
          });
          expect(scheduleWindows).toEqual(
            expect.arrayContaining([
              { startRow: 0, rowCount: 100 },
              { startRow: 100, rowCount: 4 },
            ]),
          );
          expect(scheduleWindows).toHaveLength(2);
          expect(state.establishCalls()).toBe(0);
        }),
        persistenceLayer,
        makeSnapshotProvider(hours, (sheetId, window) => {
          if (sheetId === scheduleSheetId) {
            scheduleWindows.push({ startRow: window.startRow, rowCount: window.rowCount });
          }
        }),
      );
    },
  );

  it.effect(
    "restores an active ID without reading the unverified draft or accepting a foreign replacement",
    () => {
      const source = { kind: "owned" as const, revisionId: "revision-1" };
      const configuration = makeOwnedConfiguration();
      const draft = {
        ...configuration,
        spreadsheetId: "unverified",
        event: { ...configuration.event, startTimeEpochMs: 123 },
      };
      const persistence = makePersistence({
        row: { ...makeSheetRow(source), draft },
        revision: {
          workspaceId,
          revisionId: source.revisionId,
          spreadsheetId,
          configuration,
          createdBy: "user-1",
          createdAt: 0,
          updatedAt: 0,
          deletedAt: null,
        },
      });
      const snapshot = makeSnapshotProvider();
      const reads: string[] = [];
      return runWith(
        Effect.gen(function* () {
          const operations = yield* SheetConfigurationWorkflowOperations;
          const input = { workspaceId, expectedDraftVersion: 4 };
          const replace = (id: string) =>
            operations.editDraft(
              {
                ...input,
                edit: {
                  kind: "setSpreadsheetId",
                  value: Schema.decodeUnknownSync(SpreadsheetId)(id),
                },
              },
              attribution,
            );
          const blocked = yield* Effect.exit(
            operations.saveRevision(
              {
                ...input,
                revisionId: "other",
                configuration: { ...configuration, spreadsheetId: draft.spreadsheetId },
              },
              attribution,
            ),
          );
          expect(Exit.findErrorOption(blocked)).toMatchObject({
            _tag: "Some",
            value: { _tag: "InvalidRequest", code: "ConsentRequired" },
          });
          expect(yield* Effect.isFailure(replace("foreign"))).toBe(true);
          expect(
            yield* Effect.isFailure(
              operations.editDraft(
                {
                  ...input,
                  edit: {
                    kind: "setRange",
                    path: "users.userIds",
                    entryId: null,
                    a1: "Roster!A1:A2",
                  },
                },
                attribution,
              ),
            ),
          ).toBe(true);
          expect(reads).toEqual([]);
          const restored = yield* replace(spreadsheetId);
          expect(restored.configuration.spreadsheetId).toBe(spreadsheetId);
          expect(restored.configuration.event.startTimeEpochMs).toBe(123);
          expect(reads).toEqual([spreadsheetId]);
        }),
        persistence,
        {
          ...snapshot,
          describe: (id, policy) => {
            reads.push(id);
            return snapshot.describe(id, policy);
          },
        },
      );
    },
  );
  it.effect("does not inspect legacy sheets for an active owned revision", () => {
    const ownedSource = { kind: "owned" as const, revisionId: "revision-1" };
    const configuration = makeOwnedConfiguration();
    const revision: ConfigWorkspaceSheetRevisionRow = {
      workspaceId,
      revisionId: "revision-1",
      spreadsheetId,
      configuration,
      createdBy: "user-1",
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    const persistenceLayer = makePersistence({ row: makeSheetRow(ownedSource), revision });
    const snapshotProvider: SheetSnapshotProviderService["Service"] = {
      verifyMetadata: () => Effect.die("unexpected verification"),
      describe: () => Effect.die("inactive legacy source must not be read"),
      readSnapshot: () => Effect.die("inactive legacy source must not be read"),
    };
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        expect(preview.proposedReference).toEqual({
          kind: "event-start",
          instantEpochMs: eventReferenceInstant,
          hour: 1,
        });
        expect(preview.currentReference).toBeNull();
        expect(preview.status).toBe("ready");
        const applied = yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: preview.draftVersion,
            expectedBaselineDigest: preview.baselineDigest,
            reference: preview.proposedReference!,
          },
          attribution,
        );
        expect(applied.status).toBe("applied");
        expect(applied.source).toMatchObject({
          kind: "owned",
          revisionId: "revision-1",
          scheduleTimeReference: preview.proposedReference,
        });
        const repeated = yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: preview.draftVersion,
            expectedBaselineDigest: preview.baselineDigest,
            reference: preview.proposedReference!,
          },
          attribution,
        );
        expect(repeated.status).toBe("already-applied");
      }),
      persistenceLayer,
      snapshotProvider,
    );
  });

  it.effect("infers old owned timing from the active revision's full schedule evidence", () => {
    const configuration = makeOwnedLegacyConfiguration();
    const ownedSource = { kind: "owned" as const, revisionId: "revision-1" };
    const revision: ConfigWorkspaceSheetRevisionRow = {
      workspaceId,
      revisionId: "revision-1",
      spreadsheetId,
      configuration,
      createdBy: "user-1",
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    const persistenceLayer = makePersistence({ row: makeSheetRow(ownedSource), revision });

    return runWith(
      Effect.gen(function* () {
        const state = yield* ScheduleTimeReferenceTestState;
        const operations = yield* SheetConfigurationWorkflowOperations;
        const preview = yield* operations.previewScheduleTimeReference(
          { workspaceId },
          attribution,
        );
        expect(preview.status).toBe("ready");
        expect(preview.proposedReference).toEqual({
          kind: "chapter-start",
          instantEpochMs: chapterReferenceInstant,
          hour: 49,
        });
        const applied = yield* operations.applyScheduleTimeReference(
          {
            workspaceId,
            expectedDraftVersion: preview.draftVersion,
            expectedBaselineDigest: preview.baselineDigest,
            reference: preview.proposedReference!,
          },
          attribution,
        );
        expect(applied.status).toBe("applied");
        expect(state.currentRow().source).toMatchObject({
          kind: "owned",
          revisionId: "revision-1",
          scheduleTimeReference: preview.proposedReference,
        });
      }),
      persistenceLayer,
      makeSnapshotProvider([49, 50, 82, 193]),
    );
  });
});

const createHistory = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE sheet_db_audit_sheet_configuration(workspace_id text,operation text,outcome text,metadata text,deleted_at integer)`;
  return sql;
});
const withHistory =
  (revisionId: string) =>
  <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      const sql = yield* createHistory;
      yield* sql`INSERT INTO sheet_db_audit_sheet_configuration VALUES (${workspaceId},'activate','succeeded',${JSON.stringify({ revisionId })},NULL)`;
      return yield* effect;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));

const historicalCopyFixture = (action: "copy" | "replace") => {
  const configuration = makeOwnedConfiguration();
  const source = { kind: "owned" as const, revisionId: "live" };
  const draft =
    action === "copy"
      ? null
      : {
          ...configuration,
          spreadsheetId: "B",
          users: { ...configuration.users, userNotes: configuration.users.userIds },
        };
  const row = { ...makeSheetRow(source), draft };
  const historical = {
    workspaceId,
    revisionId: "history",
    spreadsheetId,
    configuration,
    createdBy: "user-1",
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  };
  const revision = {
    ...historical,
    revisionId: "live",
    spreadsheetId: "B",
    configuration: { ...configuration, spreadsheetId: "B" },
  };
  const input = {
    workspaceId,
    source,
    expectedDraftVersion: row.draftVersion,
    baseRevisionId: "live",
    baselineDigest: null,
    legacyBinding: null,
    configuration,
    diagnostics: [],
    historyCopy: {
      revisionId: "history",
      action,
      draftDigest: createHash("sha256")
        .update(
          JSON.stringify([
            Schema.decodeUnknownSync(Schema.NullOr(WebSheetConfiguration))(draft),
            [],
          ]),
        )
        .digest("hex"),
    },
  };
  return { input, row, revision, historical };
};

for (const action of ["copy", "replace"] as const) {
  it.effect(
    "completes historical draft " + action + " after a file switch without granting publication",
    () => {
      const fixture = historicalCopyFixture(action);
      const { input, row, historical } = fixture;
      return runWith(
        Effect.gen(function* () {
          const operations = yield* SheetConfigurationWorkflowOperations;
          const state = yield* ScheduleTimeReferenceTestState;
          const saved = yield* operations.saveDraft(input, attribution);
          expect(saved.draftVersion).toBe(row.draftVersion + 1);
          expect(state.currentRow()).toMatchObject({
            draft: historical.configuration,
            activeRevisionId: "live",
            source: row.source,
          });
          expect(saved.diagnostics).toContainEqual(
            expect.objectContaining({ code: "Conflict", path: "historyCopy" }),
          );
          expect(
            Exit.findErrorOption(yield* Effect.exit(operations.saveDraft(input, attribution))),
          ).toMatchObject({
            _tag: "Some",
            value: { _tag: "InvalidRequest", code: "ConfigurationConflict" },
          });
          const ordinary = {
            ...input,
            historyCopy: undefined,
            expectedDraftVersion: saved.draftVersion,
          };
          for (const attempt of [
            Effect.asVoid(operations.saveDraft(ordinary, attribution)),
            Effect.asVoid(operations.saveRevision({ ...ordinary, revisionId: "new" }, attribution)),
          ]) {
            const exit = yield* Effect.exit(attempt);
            expect(Exit.findErrorOption(exit)).toMatchObject({
              value: { code: "ConsentRequired" },
            });
          }
          expect(state.draftWriteVersions).toEqual([row.draftVersion]);
          expect(state.verifiedWrites).toEqual([]);
        }),
        makePersistence(fixture),
        {
          ...makeSnapshotProvider(),
          describe: () => Effect.die("Copying retained values must not grant provider access"),
        },
      );
    },
  );
}

it.effect("copies an exact revision with a deleted tab on the live file for repair", () => {
  const fixture = historicalCopyFixture("copy");
  const { input, historical } = fixture;
  const provider = makeSnapshotProvider();
  return runWith(
    Effect.gen(function* () {
      const operations = yield* SheetConfigurationWorkflowOperations;
      const saved = yield* operations.saveDraft(input, attribution);
      expect(saved.configuration).toEqual(historical.configuration);
      expect(saved.diagnostics).toContainEqual(expect.objectContaining({ code: "SheetMissing" }));
      expect((yield* ScheduleTimeReferenceTestState).currentRow().activeRevisionId).toBe("live");
    }),
    makePersistence({ ...fixture, revision: { ...historical, revisionId: "live" } }),
    {
      ...provider,
      describe: (file, policy) =>
        provider.describe(file, policy).pipe(Effect.map((result) => ({ ...result, tabs: [] }))),
    },
  );
});

it.effect(
  "rejects forged, stale and unauthorized historical draft copies before provider access",
  () => {
    const fixture = historicalCopyFixture("replace");
    const { input } = fixture;
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        for (const attempt of [
          { ...input, workspaceId: Schema.decodeUnknownSync(WorkspaceId)("other") },
          { ...input, expectedDraftVersion: input.expectedDraftVersion - 1 },
          { ...input, source: { kind: "owned" as const, revisionId: "other" } },
          { ...input, baselineDigest: "different" },
          { ...input, historyCopy: { ...input.historyCopy, action: "copy" as const } },
          { ...input, historyCopy: { ...input.historyCopy, draftDigest: "a".repeat(64) } },
          { ...input, historyCopy: { ...input.historyCopy, revisionId: "wrong" } },
          { ...input, configuration: { ...input.configuration, spreadsheetId: "unrelated" } },
          {
            ...input,
            configuration: {
              ...input.configuration,
              teams: [],
              users: { ...input.configuration.users, userNotes: input.configuration.users.userIds },
            },
          },
        ])
          expect(
            Exit.findErrorOption(yield* Effect.exit(operations.saveDraft(attempt, attribution))),
          ).toMatchObject({
            _tag: "Some",
            value: { _tag: "InvalidRequest", code: "ConfigurationConflict" },
          });
        const service = Schema.decodeUnknownSync(EffectivePrincipal)({
          kind: "service",
          serviceId: "bot",
          oauthClientId: "bot",
        });
        const denied = yield* Effect.exit(
          operations.saveDraft(input, { ...attribution, principal: service }),
        );
        expect(Exit.findErrorOption(denied)).toMatchObject({
          _tag: "Some",
          value: {
            _tag: "AuthorizationRevoked",
            policy: SheetConfigurationSaveDraft.authorizationPolicy.policy,
          },
        });
        expect(state.draftWriteVersions).toEqual([]);
      }),
      makePersistence(fixture),
      { ...makeSnapshotProvider(), describe: () => Effect.die("unexpected metadata") },
    );
  },
);

it.effect(
  "keeps rollback to a trusted historical spreadsheet available after a blocked replacement",
  () => {
    const configuration = makeOwnedConfiguration();
    const row = makeSheetRow({ kind: "owned", revisionId: "live" });
    const revision = {
      workspaceId,
      revisionId: "history",
      spreadsheetId,
      configuration,
      createdBy: "user-1",
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const input = { workspaceId, expectedDraftVersion: row.draftVersion };
        const exit = yield* Effect.exit(
          operations.saveRevision(
            {
              ...input,
              revisionId: "untrusted",
              configuration: { ...configuration, spreadsheetId: "untrusted" },
            },
            attribution,
          ),
        );
        expect(Exit.findErrorOption(exit)).toMatchObject({
          _tag: "Some",
          value: { _tag: "InvalidRequest", code: "ConsentRequired" },
        });
        const restored = yield* operations.rollback(
          { ...input, revisionId: "history" },
          attribution,
        );
        expect(restored.activeRevisionId).toBe("history");
        expect(restored.draftVersion).toBe(row.draftVersion + 1);
      }),
      makePersistence({ row, revision }),
      makeSnapshotProvider(),
    ).pipe(withHistory("history"));
  },
);

it.effect("publishes the same draft only after provider recovery", () => {
  const configuration = makeOwnedConfiguration();
  const source = { kind: "owned" as const, revisionId: "live" };
  const row = makeSheetRow(source);
  const revision = {
    workspaceId,
    revisionId: "live",
    spreadsheetId,
    configuration,
    createdBy: "user-1",
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  };
  const logs: unknown[] = [];
  const logger = Logger.make((options) => {
    logs.push(Logger.formatStructured.log(options));
  });
  const reads: string[] = [];
  let denied = true;
  const snapshot = makeSnapshotProvider();
  return runWith(
    Effect.gen(function* () {
      const operations = yield* SheetConfigurationWorkflowOperations;
      const input = { workspaceId, expectedDraftVersion: row.draftVersion, configuration };
      const saved = yield* operations.saveDraft(
        {
          ...input,
          source,
          legacyBinding: null,
          baseRevisionId: "live",
          baselineDigest: null,
          diagnostics: [],
        },
        attribution,
      );
      expect(logs).toMatchObject([
        {
          annotations: {
            operation: "sheetConfiguration.saveDraft",
            providerFailure: "AccessDenied",
          },
        },
      ]);
      for (const sensitive of [spreadsheetId, workspaceId, "private token"])
        expect(JSON.stringify(logs)).not.toContain(sensitive);
      expect(saved.draftVersion).toBe(row.draftVersion + 1);
      expect(saved.diagnostics).toMatchObject([{ code: "ProviderRejected", severity: "error" }]);
      const state = yield* ScheduleTimeReferenceTestState;
      expect(state.draftWriteVersions).toEqual([row.draftVersion]);
      const stored = state.currentRow();
      expect(stored.workspaceId).toBe(workspaceId);
      expect(stored.draft).toEqual(configuration);
      expect(stored.diagnostics).toEqual(saved.diagnostics);
      expect(stored.draftVersion).toBe(saved.draftVersion);
      const exit = yield* Effect.exit(
        operations.saveRevision(
          { ...input, expectedDraftVersion: saved.draftVersion, revisionId: "next" },
          attribution,
        ),
      );
      expect(Exit.findErrorOption(exit)).toMatchObject({
        _tag: "Some",
        value: { _tag: "ExternalOperationRejected", code: "AccessDenied" },
      });
      const activate = (revisionId: string) =>
        operations.activate(
          {
            workspaceId,
            revisionId,
            expectedDraftVersion: saved.draftVersion,
            expectedBaselineDigest: null,
          },
          attribution,
        );
      const deniedActivation = yield* Effect.exit(activate("live"));
      expect(Exit.findErrorOption(deniedActivation)).toMatchObject({
        _tag: "Some",
        value: { _tag: "ExternalOperationRejected", code: "AccessDenied" },
      });
      expect(state.verifiedWrites).toEqual([]);
      denied = false;
      yield* operations.saveRevision(
        { ...input, expectedDraftVersion: saved.draftVersion, revisionId: "next" },
        attribution,
      );
      yield* activate("next");
      const verified = {
        revisionId: "next",
        expectedDraftVersion: saved.draftVersion,
        verifiedDraftVersion: saved.draftVersion,
      };
      expect(state.verifiedWrites).toMatchObject([
        { operation: "saveRevision", ...verified },
        { operation: "activate", ...verified },
      ]);
      expect(state.draftWriteVersions).toEqual([row.draftVersion]);
      expect(reads).toEqual(Array(5).fill("fresh"));
    }),
    makePersistence({ row, revision }),
    {
      ...snapshot,
      describe: (id, policy) => {
        reads.push(policy);
        if (!denied) return snapshot.describe(id, policy);
        return Effect.fail(
          new SheetSnapshotProviderError({
            operation: "describe",
            code: "AccessDenied",
            cause: new Error("private token " + spreadsheetId),
          }),
        );
      },
    },
  ).pipe(Effect.provide(Logger.layer([logger])));
});

for (const [shape, endRow, endColumn] of [
  ["single", 1, 5],
  ["tall", 4, 5],
  ["wide", 1, 6],
  ["open", "sheet-end", 5],
] as const) {
  it.effect("checks " + shape + " schedule visibility on draft save and publication", () => {
    const configuration = {
      ...makeOwnedConfiguration(),
      schedules: makeOwnedLegacyConfiguration().schedules.map((schedule) => ({
        ...schedule,
        visibleCell: { ...schedule.visibleCell, endRow, endColumn },
      })),
    };
    const source = { kind: "owned" as const, revisionId: "live" };
    const row = makeSheetRow(source);
    const revision = {
      workspaceId,
      revisionId: "stored",
      spreadsheetId,
      configuration,
      createdBy: "user-1",
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const saved = yield* operations.saveDraft(
          {
            workspaceId,
            configuration,
            expectedDraftVersion: row.draftVersion,
            source,
            legacyBinding: null,
            baseRevisionId: "live",
            baselineDigest: null,
            diagnostics: [],
          },
          attribution,
        );
        expect(saved.draftVersion).toBe(row.draftVersion + 1);
        expect(saved.configuration?.schedules).toEqual(configuration.schedules);
        const input = {
          workspaceId,
          expectedDraftVersion: saved.draftVersion,
          revisionId: "stored",
        };
        const save = operations.saveRevision(
          { ...input, revisionId: "new", configuration },
          attribution,
        );
        if (shape === "single") {
          expect(saved.diagnostics).toEqual([]);
          expect((yield* save).revision.configuration.schedules).toEqual(configuration.schedules);
          return;
        }
        expect(saved.diagnostics).toMatchObject([
          { path: "schedules[0].visibleCell", code: "InvalidRange", severity: "error" },
        ]);
        const invalid = {
          _tag: "Some",
          value: { _tag: "InvalidRequest", code: "InvalidConfiguration" },
        };
        expect(Exit.findErrorOption(yield* Effect.exit(save))).toMatchObject(invalid);
      }),
      makePersistence({ row, revision }),
      makeSnapshotProvider(),
    );
  });
}

for (const operation of ["activate", "rollback"] as const) {
  for (const [shape, endRow, endColumn, expected] of [
    ["rectangle", 4, 7, "ok"],
    ["open", "sheet-end", 7, "ok"],
    ["empty", 0, 7, "InvalidConfiguration"],
    ["too tall", 201, 7, "ConfigurationBindingChanged"],
    ["too wide", "sheet-end", 11, "ConfigurationBindingChanged"],
    ["invalid runner", "sheet-end", 7, "InvalidConfiguration"],
    ["denied", "sheet-end", 7, "AccessDenied"],
  ] as const) {
    it.effect(operation + " checks the original stored visibility range: " + shape, () => {
      const configuration = {
        ...makeOwnedConfiguration(),
        schedules: makeOwnedLegacyConfiguration().schedules.map((schedule) => ({
          ...schedule,
          visibleCell: { ...schedule.visibleCell, endRow, endColumn },
        })),
        runners:
          shape === "invalid runner"
            ? [{ entryId: "runner", name: "Runner", hours: [{ start: 4, end: 2 }] }]
            : [],
      };
      const row = { ...makeSheetRow({ kind: "owned", revisionId: "live" }), draft: configuration };
      const revision = {
        workspaceId,
        revisionId: "stored",
        spreadsheetId,
        configuration,
        createdBy: "user-1",
        createdAt: 0,
        updatedAt: 0,
        deletedAt: null,
      };
      const snapshot = makeSnapshotProvider();
      const reads: string[] = [];
      const original = structuredClone(configuration);
      return runWith(
        Effect.gen(function* () {
          const operations = yield* SheetConfigurationWorkflowOperations;
          const input = {
            workspaceId,
            expectedDraftVersion: row.draftVersion,
            revisionId: revision.revisionId,
          };
          const restore =
            operation === "activate"
              ? operations.activate({ ...input, expectedBaselineDigest: null }, attribution)
              : operations.rollback(input, attribution);
          if (expected === "ok") {
            const result = yield* restore;
            expect(result.activeRevisionId).toBe(revision.revisionId);
            expect(result.draftVersion).toBe(row.draftVersion + 1);
          } else {
            const exit = yield* Effect.exit(restore);
            expect(Exit.findErrorOption(exit)).toMatchObject({
              _tag: "Some",
              value: { code: expected },
            });
          }
          expect(reads).toEqual(expected === "InvalidConfiguration" ? [] : ["fresh"]);
          expect(revision.configuration).toEqual(original);
        }),
        makePersistence({ row, revision }),
        {
          ...snapshot,
          describe: (id, policy) => {
            reads.push(policy);
            return shape === "denied"
              ? Effect.fail(
                  new SheetSnapshotProviderError({ operation: "describe", code: "AccessDenied" }),
                )
              : snapshot.describe(id, policy);
          },
        },
      ).pipe(withHistory("stored"));
    });
  }
}

for (const endRow of [20, "sheet-end"] as const) {
  it.effect(`inserts a single visibility cell for a user range ending at ${endRow}`, () => {
    const coordinates = { startRow: 7, startColumn: 3, endRow, endColumn: 4 };
    const original = makeOwnedConfiguration();
    const configuration = {
      ...original,
      users: {
        ...original.users,
        userIds: { sheetId: 2, ...coordinates },
        userSheetNames: { ...original.users.userSheetNames, startRow: 7, endRow },
      },
    };
    const row = makeSheetRow({ kind: "owned", revisionId: "live" });
    const revision = {
      workspaceId,
      revisionId: "live",
      spreadsheetId,
      configuration,
      createdBy: "user-1",
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const draft = yield* operations.editDraft(
          {
            workspaceId,
            expectedDraftVersion: row.draftVersion,
            edit: { kind: "addEntry", collection: "schedules", entryId: "inserted", position: 0 },
          },
          attribution,
        );
        expect(draft.configuration.schedules).toMatchObject([
          {
            entryId: "inserted",
            sheetId: 2,
            hourRange: coordinates,
            fillRange: coordinates,
            overfillRange: coordinates,
            standbyRange: coordinates,
            visibleCell: { startRow: 7, endRow: 8, startColumn: 3, endColumn: 4 },
          },
        ]);
        expect(draft.configuration.users).toEqual(configuration.users);
        expect(draft.diagnostics).toEqual([]);
        const saved = yield* operations.saveRevision(
          {
            workspaceId,
            expectedDraftVersion: draft.draftVersion,
            revisionId: "next",
            configuration: draft.configuration,
          },
          attribution,
        );
        expect(saved.revision.configuration.schedules).toEqual(draft.configuration.schedules);
      }),
      makePersistence({ row, revision }),
      makeSnapshotProvider(),
    );
  });
}

for (const pending of [false, true]) {
  it.effect(
    `stages a schedule correction with diagnostics from ${pending ? "the shared draft" : "live"}`,
    () => {
      const source = { kind: "owned" as const, revisionId: "live" };
      const configuration = {
        ...makeOwnedConfiguration(),
        schedules: makeOwnedLegacyConfiguration().schedules,
      };
      const draft = pending
        ? { ...configuration, event: { ...configuration.event, startTimeEpochMs: 123 } }
        : null;
      const revision = {
        workspaceId,
        revisionId: source.revisionId,
        spreadsheetId,
        configuration,
        createdBy: "user-1",
        createdAt: 0,
        updatedAt: 0,
        deletedAt: null,
      };
      return runWith(
        Effect.gen(function* () {
          const operations = yield* SheetConfigurationWorkflowOperations;
          const input = {
            workspaceId,
            expectedDraftVersion: 4,
            edit: {
              kind: "setRange",
              path: "schedules.fillRange",
              entryId: "schedule-1",
              a1: "Schedule!D3:F500",
            },
          } as const;
          const stale = yield* Effect.exit(
            operations.editDraft(
              { ...input, edit: { ...input.edit, expectedSheetId: 0 } },
              attribution,
            ),
          );
          expect(Exit.findErrorOption(stale)).toMatchObject({
            value: { _tag: "InvalidRequest", code: "InvalidDraftEdit" },
          });
          expect((yield* ScheduleTimeReferenceTestState).draftWriteVersions).toEqual([]);
          const saved = yield* operations.editDraft(
            { ...input, edit: { ...input.edit, expectedSheetId: scheduleSheetId } },
            attribution,
          );
          expect(saved.draftVersion).toBe(5);
          expect(saved.baseRevisionId).toBe("live");
          expect(saved.configuration.event).toEqual((draft ?? configuration).event);
          expect(saved.configuration.schedules[0]?.fillRange).toEqual({
            startRow: 2,
            endRow: 500,
            startColumn: 3,
            endColumn: 6,
          });
          expect(saved.diagnostics).toContainEqual(
            expect.objectContaining({ code: "SheetOutOfBounds", path: "schedules[0].fillRange" }),
          );
          expect(configuration.schedules[0]?.fillRange.endRow).toBe(4);
        }),
        makePersistence({
          row: { ...makeSheetRow(source), draft, baseRevisionId: pending ? "live" : null },
          revision,
        }),
        makeSnapshotProvider(),
      );
    },
  );
}

const reviewedReplacement = Effect.gen(function* () {
  const sql = yield* createHistory;
  const configuration = {
    ...makeOwnedConfiguration(),
    schedules: makeOwnedLegacyConfiguration().schedules,
  };
  const row = { ...makeSheetRow({ kind: "owned", revisionId: "live" }), draft: configuration };
  const revision = {
    workspaceId,
    revisionId: "live",
    spreadsheetId: "old",
    configuration: { ...configuration, spreadsheetId: "old" },
    createdBy: "user-1",
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  };
  yield* sql`CREATE TABLE sheet_replacement_review(workspace_id text,spreadsheet_id text,active_revision_id text,draft_version integer,fingerprint text,approved integer,total integer)`;
  yield* sql`CREATE TABLE sheet_db_config_workspace_sheet(workspace_id text,deleted_at integer,source text,active_revision_id text,draft text,diagnostics text)`;
  yield* sql`INSERT INTO sheet_db_config_workspace_sheet VALUES (${workspaceId},NULL,${JSON.stringify(row.source)},'live',${JSON.stringify(configuration)},'[]')`;
  yield* sql`INSERT INTO sheet_replacement_review VALUES (${workspaceId},${spreadsheetId},'live',${row.draftVersion},${mappingFingerprint(configuration, tabs)},6,7)`;
  return { sql, configuration, row, revision };
});

it.effect(
  "copying a retained file cannot revive an earlier replacement grant for its deleted tab",
  () =>
    Effect.gen(function* () {
      const { sql } = yield* reviewedReplacement;
      const fixture = historicalCopyFixture("copy");
      const { input } = fixture;
      yield* sql`UPDATE sheet_replacement_review SET approved=total`;
      yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=NULL`;
      const provider = makeSnapshotProvider();
      const reads: string[] = [];
      yield* runWith(
        Effect.gen(function* () {
          const operations = yield* SheetConfigurationWorkflowOperations;
          const saved = yield* operations.saveDraft(input, attribution);
          expect(saved.configuration).toEqual(input.configuration);
          yield* sql`UPDATE sheet_db_config_workspace_sheet SET draft=${JSON.stringify(saved.configuration)},diagnostics=${JSON.stringify(saved.diagnostics)}`.pipe(
            Effect.orDie,
          );
          const result = yield* Effect.exit(
            operations.saveRevision(
              {
                workspaceId,
                configuration: input.configuration,
                revisionId: "new",
                expectedDraftVersion: saved.draftVersion,
              },
              attribution,
            ),
          );
          expect(Exit.findErrorOption(result)).toMatchObject({
            value: { code: "ConsentRequired" },
          });
          expect(reads).toEqual([]);
        }),
        makePersistence(fixture),
        {
          ...provider,
          describe: (file, policy) =>
            provider.describe(file, policy).pipe(
              Effect.map((result) => {
                reads.push(file);
                return { ...result, tabs: result.tabs.filter((tab) => tab.sheetId !== 2) };
              }),
            ),
        },
      );
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const expectReviewRejection = <A, E, R>(
  program: Effect.Effect<A, E, R>,
  code: "ConfigurationBindingChanged" | "RevisionNotActivated" = "ConfigurationBindingChanged",
) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(program);
    expect(Exit.findErrorOption(exit)).toMatchObject({
      _tag: "Some",
      value: { _tag: "BusinessRuleRejected", code },
    });
  });

it.effect("checks approvals and fresh mapping identity at both publication boundaries", () =>
  Effect.gen(function* () {
    const { sql, configuration, row, revision } = yield* reviewedReplacement;
    yield* runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const input = { workspaceId, revisionId: "next", expectedDraftVersion: row.draftVersion };
        const save = (value: WebSheetConfiguration) =>
          operations.saveRevision({ ...input, configuration: value }, attribution);
        const activate = () =>
          operations.activate({ ...input, expectedBaselineDigest: null }, attribution);
        yield* expectReviewRejection(save(configuration));
        yield* sql`UPDATE sheet_replacement_review SET approved=7`;
        yield* expectReviewRejection(
          save({
            ...configuration,
            users: {
              ...configuration.users,
              userIds: { ...configuration.users.userIds, startRow: 1 },
            },
          }),
        );
        expect(state.verifiedWrites).toEqual([]);
        yield* save(configuration);
        yield* sql`UPDATE sheet_replacement_review SET approved=1`;
        yield* expectReviewRejection(activate());
        const resized = tabs.map((tab) => ({ ...tab, rowCount: tab.rowCount + 1 }));
        yield* sql`UPDATE sheet_replacement_review SET approved=7,fingerprint=${mappingFingerprint(configuration, resized)}`;
        yield* expectReviewRejection(activate());
        expect(state.verifiedWrites).toHaveLength(1);
        yield* sql`UPDATE sheet_replacement_review SET fingerprint=${mappingFingerprint(configuration, tabs)}`;
        yield* activate();
        expect(state.verifiedWrites).toHaveLength(2);
      }),
      makePersistence({ row, revision }),
      makeSnapshotProvider(),
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("a staged schedule correction invalidates prior replacement approval", () =>
  Effect.gen(function* () {
    const { sql, configuration, row, revision } = yield* reviewedReplacement;
    yield* sql`UPDATE sheet_replacement_review SET approved=total`;
    yield* runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const input = {
          workspaceId,
          expectedDraftVersion: row.draftVersion,
          revisionId: "reviewed",
        };
        yield* operations.saveRevision({ ...input, configuration }, attribution);
        const edited = yield* operations.editDraft(
          {
            workspaceId,
            expectedDraftVersion: row.draftVersion,
            edit: {
              kind: "setRange",
              path: "schedules.fillRange",
              entryId: "schedule-1",
              a1: "Schedule!D3:D6",
            },
          },
          attribution,
        );
        expect(edited.configuration.schedules[0]?.fillRange.startColumn).toBe(3);
        expect(edited.diagnostics).toContainEqual(
          expect.objectContaining({ code: "Conflict", path: "spreadsheetId", severity: "error" }),
        );
        const current = { ...input, expectedDraftVersion: edited.draftVersion };
        yield* expectReviewRejection(
          operations.saveRevision(
            { ...current, revisionId: "edited", configuration: edited.configuration },
            attribution,
          ),
        );
        yield* expectReviewRejection(
          operations.activate({ ...current, expectedBaselineDigest: null }, attribution),
        );
        yield* expectReviewRejection(
          operations.rollback(current, attribution),
          "RevisionNotActivated",
        );
        expect(state.currentRow().activeRevisionId).toBe("live");
        expect(state.verifiedWrites).toHaveLength(1);
      }),
      makePersistence({ row, revision }),
      makeSnapshotProvider(),
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("rejects rollback to a saved replacement after an in-bounds grid resize", () =>
  Effect.gen(function* () {
    const { sql, configuration, row, revision } = yield* reviewedReplacement;
    yield* sql`UPDATE sheet_replacement_review SET approved=total`;
    const provider = makeSnapshotProvider();
    let resized = false;
    yield* runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const input = {
          workspaceId,
          revisionId: "candidate",
          expectedDraftVersion: row.draftVersion,
        };
        yield* operations.saveRevision({ ...input, configuration }, attribution);
        resized = true;
        yield* expectReviewRejection(
          operations.activate({ ...input, expectedBaselineDigest: null }, attribution),
        );
        yield* expectReviewRejection(
          operations.rollback(input, attribution),
          "RevisionNotActivated",
        );
        expect(state.currentRow().activeRevisionId).toBe("live");
        expect(state.verifiedWrites).toHaveLength(1);
      }),
      makePersistence({ row, revision }),
      {
        ...provider,
        describe: (id, policy) =>
          provider.describe(id, policy).pipe(
            Effect.map((result) =>
              resized
                ? {
                    ...result,
                    tabs: result.tabs.map((tab) => ({ ...tab, rowCount: tab.rowCount + 1 })),
                  }
                : result,
            ),
          ),
      },
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

for (const value of [chapterReferenceInstant - 48 * 3600000, chapterReferenceInstant]) {
  it.effect("stages and publishes explicit Hour 1 at " + value, () => {
    const reference = {
      kind: "chapter-start",
      instantEpochMs: chapterReferenceInstant,
      hour: 49,
    } as const;
    const source = { kind: "owned", revisionId: "live", scheduleTimeReference: reference } as const;
    const configuration = {
      ...makeOwnedConfiguration(),
      schemaVersion: 2 as const,
      event: { startTimeEpochMs: chapterReferenceInstant, scheduleTimeReference: reference },
    };
    const revision = {
      workspaceId,
      revisionId: "live",
      spreadsheetId,
      configuration,
      createdBy: "user-1",
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
    };
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const draft = yield* operations.editDraft(
          { workspaceId, expectedDraftVersion: 4, edit: { kind: "setEventStartTime", value } },
          attribution,
        );
        const expected = {
          startTimeEpochMs: value,
          scheduleTimeReference: { kind: "event-start", instantEpochMs: value, hour: 1 },
        };
        expect(draft.configuration.event).toEqual(expected);
        expect(state.currentRow().source).toEqual(source);
        expect(state.currentRow().draft).toMatchObject({ event: expected });
        expect(configuration.event.scheduleTimeReference).toEqual(reference);
        const input = { workspaceId, expectedDraftVersion: draft.draftVersion, revisionId: "next" };
        const saved = yield* operations.saveRevision(
          { ...input, configuration: draft.configuration },
          attribution,
        );
        expect(saved.revision.configuration.event).toEqual(expected);
        const activated = yield* operations.activate(
          { ...input, expectedBaselineDigest: null },
          attribution,
        );
        expect(activated.source).toMatchObject({
          scheduleTimeReference: expected.scheduleTimeReference,
        });
      }),
      makePersistence({ row: makeSheetRow(source), revision }),
      makeSnapshotProvider(),
    );
  });
}

it.effect(
  "stages the first monitor column with a dependency diagnostic and keeps unrelated edits",
  () => {
    const draft = {
      ...makeOwnedConfiguration(),
      schedules: makeOwnedLegacyConfiguration().schedules,
    };
    const row = {
      ...makeSheetRow({ kind: "owned", revisionId: "live" }),
      baseRevisionId: "live",
      draft,
    };
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const input = {
          workspaceId,
          expectedDraftVersion: 4,
          edit: {
            kind: "setRange",
            path: "users.monitors.ids",
            entryId: null,
            a1: "Users!E1:E6",
            expectedSheetId: 2,
          },
        } as const;
        // The queued title now resolves to tab 2 instead of the reviewed tab 0.
        const stale = yield* Effect.exit(
          operations.editDraft(
            { ...input, edit: { ...input.edit, expectedSheetId: 0 } },
            attribution,
          ),
        );
        expect(Exit.findErrorOption(stale)).toMatchObject({
          value: { _tag: "InvalidRequest", code: "InvalidDraftEdit" },
        });
        const state = yield* ScheduleTimeReferenceTestState;
        expect(state.draftWriteVersions).toEqual([]);
        const saved = yield* operations.editDraft(input, attribution);
        expect(state.draftWriteVersions).toEqual([4]);
        expect(saved.configuration.users.monitors?.ids).toMatchObject({
          sheetId: 2,
          endRow: 6,
          startColumn: 4,
        });
        expect(saved.configuration.schedules).toEqual(draft.schedules);
        expect(saved.configuration.event).toEqual(draft.event);
        expect(saved.diagnostics).toContainEqual(
          expect.objectContaining({ path: "users.monitors" }),
        );
      }),
      makePersistence({
        row,
        revision: {
          workspaceId,
          revisionId: "live",
          spreadsheetId,
          configuration: makeOwnedConfiguration(),
          createdBy: "user-1",
          createdAt: 0,
          updatedAt: 0,
          deletedAt: null,
        },
      }),
      makeSnapshotProvider(),
    );
  },
);

it.effect("rejects unreviewed v1 discard retries and forwards only explicit baselines", () =>
  runWith(
    Effect.gen(function* () {
      const state = yield* ScheduleTimeReferenceTestState;
      const operations = yield* SheetConfigurationWorkflowOperations;
      const prior = { workspaceId, expectedDraftVersion: 4 };
      for (const attempt of [prior, { ...prior }]) {
        const exit = yield* Effect.exit(operations.discardDraft(attempt, attribution));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit))
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            _tag: "InvalidRequest",
            code: "DiscardReviewRequired",
          });
      }
      expect(state.verifiedWrites).toEqual([]);
      yield* operations.discardDraft(
        { ...prior, expectedBaselineDigest: null },
        { ...attribution, invocationId: "fresh-review" },
      );
      expect(state.verifiedWrites).toMatchObject([
        { operation: "discard", ...prior, expectedBaselineDigest: null },
      ]);
    }),
    makePersistence({ row: makeSheetRow({ kind: "owned", revisionId: null }) }),
    makeSnapshotProvider(),
  ),
);

it.effect("records only the denial classification after workspace access is revoked", () =>
  runWith(
    Effect.gen(function* () {
      const operations = yield* SheetConfigurationWorkflowOperations;
      const state = yield* ScheduleTimeReferenceTestState;
      yield* operations.recordFailureAudit({
        workspaceId,
        operation: "sheetConfiguration.saveDraft",
        attribution,
        error: {
          _tag: "AuthorizationRevoked",
          message: "private-file!C4:F15",
          cause: { value: "private-cell" },
        },
      });
      expect(state.failureAudits).toMatchObject([
        {
          workspaceId,
          operation: "sheetConfiguration.saveDraft",
          outcome: "denied",
          reason: "AuthorizationRevoked",
          metadata: { failureTag: "AuthorizationRevoked" },
        },
      ]);
      expect(JSON.stringify(state.failureAudits)).not.toMatch(/private-file|private-cell|C4:F15/);
      expect(state.draftWriteVersions).toEqual([]);
      expect(state.verifiedWrites).toEqual([]);
    }),
    makePersistence({ row: makeSheetRow(legacySource) }),
    makeSnapshotProvider(),
  ),
);

const resizeCandidate = () => {
  const configuration = {
    ...makeOwnedConfiguration(),
    schedules: makeOwnedLegacyConfiguration().schedules.map((row) => ({
      ...row,
      hourRange: { ...row.hourRange, startRow: 7, endRow: "sheet-end" as const },
      fillRange: { ...row.fillRange, startRow: 7, endRow: 99 },
      overfillRange: { ...row.overfillRange, startRow: 7, endRow: "sheet-end" as const },
      standbyRange: { ...row.standbyRange, startRow: 7, endRow: "sheet-end" as const },
    })),
  };
  const row = { ...makeSheetRow({ kind: "owned", revisionId: "live" }), draft: configuration };
  const revision = {
    workspaceId,
    revisionId: "stored",
    spreadsheetId,
    configuration,
    createdBy: "user",
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  };
  let rowCount = 100;
  const reads: string[] = [];
  const original = makeSnapshotProvider();
  const snapshot: SheetSnapshotProviderService["Service"] = {
    ...original,
    describe: (id, policy) => {
      reads.push(policy);
      return original.describe(id, policy).pipe(
        Effect.map((value) => ({
          ...value,
          tabs: value.tabs.map((tab) =>
            tab.sheetId === scheduleSheetId ? { ...tab, rowCount } : tab,
          ),
        })),
      );
    },
  };
  return {
    configuration,
    row,
    revision,
    snapshot,
    reads,
    resize: (n: number) => {
      rowCount = n;
    },
  };
};

const ResizeCandidate = Context.Service<ReturnType<typeof resizeCandidate>>("test/ResizeCandidate");
const resizeLayer = Layer.sync(ResizeCandidate, resizeCandidate);
const withResizeCandidate =
  <A, E, R>(run: (fixture: ReturnType<typeof resizeCandidate>) => Effect.Effect<A, E, R>) =>
  () =>
    Effect.flatMap(ResizeCandidate, run).pipe(Effect.provide(resizeLayer));

for (const action of ["saveRevision", "activate", "rollback"] as const) {
  it.effect(
    "rechecks open hour dimensions before " + action + " and allows retry after repair",
    withResizeCandidate((fixture) => {
      const { row, revision, snapshot, configuration } = fixture;
      return runWith(
        Effect.gen(function* () {
          const operations = yield* SheetConfigurationWorkflowOperations;
          const state = yield* ScheduleTimeReferenceTestState;
          const input = {
            workspaceId,
            expectedDraftVersion: row.draftVersion,
            revisionId: revision.revisionId,
          };
          const attempt = {
            saveRevision: () =>
              Effect.asVoid(
                operations.saveRevision(
                  { ...input, revisionId: "next", configuration },
                  attribution,
                ),
              ),
            activate: () =>
              Effect.asVoid(
                operations.activate({ ...input, expectedBaselineDigest: null }, attribution),
              ),
            rollback: () => Effect.asVoid(operations.rollback(input, attribution)),
          }[action];
          const blocked = yield* Effect.exit(attempt());
          expect(Exit.findErrorOption(blocked)).toMatchObject({
            _tag: "Some",
            value: { code: "ConfigurationBindingChanged" },
          });
          expect(state.verifiedWrites).toEqual([]);
          expect(state.currentRow()).toEqual(row);
          fixture.resize(99);
          yield* attempt();
          expect(fixture.reads).toEqual(["fresh", "fresh"]);
          expect(state.verifiedWrites).toMatchObject([{ operation: action }]);
        }),
        makePersistence({ row, revision }),
        snapshot,
      ).pipe(withHistory("stored"));
    }),
  );
}

it.effect(
  "keeps an in-bounds row mismatch in a repairable draft and publishes only the corrected version",
  withResizeCandidate(({ row, revision, snapshot, configuration }) => {
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const draft = yield* operations.saveDraft(
          {
            workspaceId,
            configuration,
            expectedDraftVersion: row.draftVersion,
            source: { kind: "owned", revisionId: "live" },
            legacyBinding: null,
            baseRevisionId: "live",
            baselineDigest: null,
            diagnostics: [],
          },
          attribution,
        );
        expect(draft.diagnostics).toContainEqual(
          expect.objectContaining({
            code: "GridDimensionMismatch",
            path: "schedules[0].fillRange",
            message: "Expected 93 hour rows, got 92 fill rows.",
          }),
        );
        expect(state.verifiedWrites).toEqual([]);
        expect(state.currentRow().activeRevisionId).toBe("live");
        const repaired = yield* operations.editDraft(
          {
            workspaceId,
            expectedDraftVersion: draft.draftVersion,
            edit: {
              kind: "setRange",
              path: "schedules.fillRange",
              entryId: "schedule-1",
              expectedSheetId: scheduleSheetId,
              a1: "Schedule!B8:B",
            },
          },
          attribution,
        );
        expect(repaired.diagnostics).toEqual([]);
        const input = {
          workspaceId,
          revisionId: "repaired",
          expectedDraftVersion: repaired.draftVersion,
        };
        yield* operations.saveRevision(
          { ...input, configuration: repaired.configuration },
          attribution,
        );
        yield* operations.activate({ ...input, expectedBaselineDigest: null }, attribution);
        expect(state.verifiedWrites).toMatchObject([
          { operation: "saveRevision", revisionId: "repaired" },
          { operation: "activate", revisionId: "repaired" },
        ]);
      }),
      makePersistence({ row, revision }),
      snapshot,
    );
  }),
);

it.effect(
  "rejects a grid extension after save and retries activation without another revision",
  withResizeCandidate(({ row, revision, snapshot, configuration, resize, reads }) => {
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const input = {
          workspaceId,
          revisionId: "before-growth",
          expectedDraftVersion: row.draftVersion,
        };
        resize(99);
        yield* operations.saveRevision({ ...input, configuration }, attribution);
        const activate = operations.activate(
          { ...input, expectedBaselineDigest: null },
          attribution,
        );
        resize(100);
        expect(Exit.findErrorOption(yield* Effect.exit(activate))).toMatchObject({
          value: { code: "ConfigurationBindingChanged" },
        });
        expect(state.verifiedWrites).toMatchObject([
          { operation: "saveRevision", revisionId: input.revisionId },
        ]);
        expect(state.currentRow().activeRevisionId).toBe("live");
        resize(99);
        yield* activate;
        expect(reads).toEqual(["fresh", "fresh", "fresh"]);
        expect(state.verifiedWrites).toMatchObject([
          { operation: "saveRevision", revisionId: input.revisionId },
          { operation: "activate", revisionId: input.revisionId },
        ]);
      }),
      makePersistence({ row, revision }),
      snapshot,
    );
  }),
);

it.effect(
  "rechecks a persisted 93/92 mismatch after external repair without saving another draft",
  withResizeCandidate(({ row, revision, snapshot, configuration, resize, reads }) => {
    return runWith(
      Effect.gen(function* () {
        const operations = yield* SheetConfigurationWorkflowOperations;
        const state = yield* ScheduleTimeReferenceTestState;
        const draft = yield* operations.saveDraft(
          {
            workspaceId,
            configuration,
            expectedDraftVersion: row.draftVersion,
            source: { kind: "owned", revisionId: "live" },
            legacyBinding: null,
            baseRevisionId: "live",
            baselineDigest: null,
            diagnostics: [],
          },
          attribution,
        );
        expect(draft.diagnostics).toMatchObject([
          { code: "GridDimensionMismatch", message: "Expected 93 hour rows, got 92 fill rows." },
        ]);
        const input = {
          workspaceId,
          revisionId: "resized",
          expectedDraftVersion: draft.draftVersion,
        };
        const save = () => operations.saveRevision({ ...input, configuration }, attribution);
        expect(Exit.findErrorOption(yield* Effect.exit(save()))).toMatchObject({
          value: { code: "ConfigurationBindingChanged" },
        });
        expect(state.verifiedWrites).toEqual([]);
        resize(99);
        yield* save();
        yield* operations.activate({ ...input, expectedBaselineDigest: null }, attribution);
        expect(state.draftWriteVersions).toEqual([row.draftVersion]);
        expect(reads).toEqual(["fresh", "fresh", "fresh", "fresh"]);
        expect(state.verifiedWrites).toMatchObject(
          ["saveRevision", "activate"].map((operation) => ({
            operation,
            verifiedDraftVersion: draft.draftVersion,
            verifiedGrid: {
              spreadsheetId,
              tabs: expect.arrayContaining([
                { sheetId: scheduleSheetId, rowCount: 99, columnCount: 10 },
              ]),
            },
          })),
        );
      }),
      makePersistence({ row, revision }),
      snapshot,
    );
  }),
);

it.effect("isolates the resized grid and read transcript across layer builds", () =>
  Effect.gen(function* () {
    const first = yield* Effect.provide(ResizeCandidate, resizeLayer);
    first.resize(99);
    const height = (fixture: ReturnType<typeof resizeCandidate>) =>
      fixture.snapshot
        .describe(spreadsheetId, "fresh")
        .pipe(
          Effect.map(
            (result) => result.tabs.find((tab) => tab.sheetId === scheduleSheetId)?.rowCount,
          ),
        );
    expect(yield* height(first)).toBe(99);
    const second = yield* Effect.provide(ResizeCandidate, resizeLayer);
    expect(second.reads).toEqual([]);
    expect(yield* height(second)).toBe(100);
    expect(first.reads).toEqual(["fresh"]);
  }),
);
