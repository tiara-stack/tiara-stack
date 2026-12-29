import { describe, expect, it, layer } from "@effect/vitest";
import { Cause, Context, Duration, Effect, Exit, Layer, Option } from "effect";
import { makeTestSheetZeroDatabase } from "sheet-db-schema/testdb";
import { makeTrustedSheetPersistence, trustedSheetPersistenceCatalog } from "./persistence";

const messageKey = {
  clientPlatform: "discord",
  clientId: "client-1",
  messageId: "message-1",
} as const;

class PersistenceFixture extends Context.Service<PersistenceFixture>()("PersistenceFixture", {
  make: Effect.gen(function* () {
    const database = yield* makeTestSheetZeroDatabase();
    const persistence = yield* makeTrustedSheetPersistence(database.executor);
    return { database, persistence };
  }),
}) {}

const PersistenceFixtureLayer = Layer.effect(PersistenceFixture, PersistenceFixture.make);
const persistenceLayer = layer(PersistenceFixtureLayer, { timeout: Duration.seconds(30) });

const resetFixture = Effect.gen(function* () {
  const fixture = yield* PersistenceFixture;
  yield* fixture.database.reset;
  return fixture;
});

const expectRoomRejection = <A, E>(save: Effect.Effect<A, E>, message: string) =>
  Effect.gen(function* () {
    const exit = yield* Effect.exit(save);
    if (Exit.isSuccess(exit)) return yield* Effect.die("Expected a rejected room write");
    const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    if (message === databaseFailure)
      expect(failure).not.toMatchObject({ causeTag: "ArgumentError" });
    else expect(failure).toMatchObject({ causeTag: "ArgumentError" });
    expect(failure).toMatchObject({
      _tag: "ZeroClientExecutorError",
      operation: "run mutation",
      message,
    });
  });
const occupied = "The destination channel is already configured";
const staleRoom = "The selected room has changed";
const invalidName = "Choose the original room name";
const databaseFailure = "Test database failed to run mutation";

describe("trusted Sheet persistence policy", () => {
  it("pins the reviewed operation count", () => {
    expect(Object.values(trustedSheetPersistenceCatalog).flat()).toHaveLength(76);
  });

  persistenceLayer("executes through the policy-filtered interface", (it) => {
    it.effect("exposes exactly the reviewed runtime shape", () =>
      Effect.gen(function* () {
        const { persistence } = yield* resetFixture;

        expect(Object.keys(persistence)).toEqual(Object.keys(trustedSheetPersistenceCatalog));

        for (const group of Object.keys(
          trustedSheetPersistenceCatalog,
        ) /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Array<
          keyof typeof trustedSheetPersistenceCatalog
        > /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */) {
          const persistedGroup = persistence[group];
          expect(persistedGroup).toBeDefined();
          expect(Object.keys(persistedGroup)).toEqual(trustedSheetPersistenceCatalog[group]);
        }
        expect("runs" in persistence).toBe(false);
        expect("executor" in persistence).toBe(false);
        expect("queries" in persistence).toBe(false);
        expect("mutators" in persistence).toBe(false);
      }),
    );

    const room = {
      conversationId: "run-a",
      name: "Room A",
      running: true,
      roleId: "runner",
      checkinConversationId: "arrival",
    };
    const north = { workspaceId: "north", ...room };
    const move = { ...north, expectedRoom: room, conversationId: "new", moveInvocationId: "first" };
    it.effect("moves the unique North schedule key and keeps South Room A independent", () =>
      Effect.gen(function* () {
        const {
          persistence: { workspaces },
        } = yield* resetFixture;
        const save = workspaces.upsertWorkspaceConversationConfig;
        yield* save(north);
        yield* save({ ...north, workspaceId: "south", conversationId: "south-a" });
        const lookup = { workspaceId: "north", conversationName: "Room A" };
        const before = Option.getOrThrow(yield* workspaces.getWorkspaceConversationByName(lookup));
        yield* save(move);
        const after = Option.getOrThrow(yield* workspaces.getWorkspaceConversationByName(lookup));
        expect(after).toMatchObject({
          ...north,
          conversationId: "new",
          createdAt: before.createdAt,
        });
        expect(
          yield* workspaces.getWorkspaceConversationById({
            workspaceId: "north",
            conversationId: "run-a",
          }),
        ).toEqual(Option.none());
        expect(
          Option.getOrThrow(
            yield* workspaces.getWorkspaceConversationByName({ ...lookup, workspaceId: "south" }),
          ).conversationId,
        ).toBe("south-a");
        yield* expectRoomRejection(save({ ...north, expectedRoom: null }), databaseFailure);
        yield* save({ ...north, expectedRoom: null, name: "Room B" });
      }),
    );
    it.effect("rejects oversized creation but preserves the full legacy schedule key on move", () =>
      Effect.gen(function* () {
        const {
          persistence: { workspaces },
        } = yield* resetFixture;
        const save = workspaces.upsertWorkspaceConversationConfig;
        const name = "A".repeat(1100);
        yield* expectRoomRejection(save({ ...north, name, expectedRoom: null }), invalidName);
        yield* save({ ...north, name });
        yield* save({ ...move, name, expectedRoom: { ...room, name } });
        const moved = yield* workspaces.getWorkspaceConversationByName({
          workspaceId: "north",
          conversationName: name,
        });
        expect(Option.getOrThrow(moved)).toMatchObject({ name, conversationId: "new" });
      }),
    );
    it.effect("clears unnamed legacy rooms but does not create, move or rename them", () =>
      Effect.gen(function* () {
        const {
          persistence: { workspaces },
        } = yield* resetFixture;
        const save = workspaces.upsertWorkspaceConversationConfig;
        const legacy = { ...room, name: null };
        const key = { workspaceId: "north", conversationId: room.conversationId };
        const clear = {
          ...key,
          expectedRoom: legacy,
          name: null,
          running: false,
          roleId: null,
          checkinConversationId: null,
        };
        yield* expectRoomRejection(save({ ...clear, expectedRoom: null }), invalidName);
        yield* save({ ...key, ...legacy });
        yield* expectRoomRejection(
          save({ ...clear, conversationId: "other", moveInvocationId: "unnamed" }),
          invalidName,
        );
        yield* expectRoomRejection(save({ ...clear, name: "Room B" }), invalidName);
        yield* save(clear);
        expect(
          Option.getOrThrow(yield* workspaces.getWorkspaceConversationById(key)),
        ).toMatchObject({
          ...key,
          name: null,
          running: false,
          roleId: null,
          checkinConversationId: null,
        });
      }),
    );
    it.effect(
      "replays an already committed move without rewriting or accepting a changed destination",
      () =>
        Effect.gen(function* () {
          const {
            database,
            persistence: { workspaces },
          } = yield* resetFixture;
          const save = workspaces.upsertWorkspaceConversationConfig;
          yield* save(north);
          yield* save(move);
          const original = yield* database.rows("configWorkspaceConversation");
          yield* save(move);
          yield* expectRoomRejection(save({ ...move, moveInvocationId: "other" }), occupied);
          expect(yield* database.rows("configWorkspaceConversation")).toEqual(original);
          yield* expectRoomRejection(
            save({ ...move, expectedRoom: { ...room, roleId: "stale" } }),
            occupied,
          );
          yield* save({ ...north, conversationId: "new", roleId: "changed" });
          yield* expectRoomRejection(save(move), occupied);
          expect(
            Option.getOrThrow(
              yield* workspaces.getWorkspaceConversationById({
                workspaceId: "north",
                conversationId: "new",
              }),
            ).roleId,
          ).toBe("changed");
        }),
    );
    it.effect(
      "rejects a delayed direct move after two different moves reach the same destination",
      () =>
        Effect.gen(function* () {
          const {
            database,
            persistence: { workspaces },
          } = yield* resetFixture;
          const save = workspaces.upsertWorkspaceConversationConfig;
          yield* save(north);
          yield* save(move);
          const next = {
            ...move,
            expectedRoom: { ...room, conversationId: "new", moveInvocationId: "first" },
            conversationId: "third",
            moveInvocationId: "second",
          };
          yield* save(next);
          const before = yield* database.rows("configWorkspaceConversation");
          const stale = { ...move, conversationId: "third", moveInvocationId: "delayed" };
          yield* expectRoomRejection(save(stale), occupied);
          yield* save(next);
          expect(yield* database.rows("configWorkspaceConversation")).toEqual(before);
        }),
    );
    it.effect(
      "a retry cannot undo a reverse move, but a fresh move from the returned room succeeds",
      () =>
        Effect.gen(function* () {
          const {
            database,
            persistence: { workspaces },
          } = yield* resetFixture;
          const save = workspaces.upsertWorkspaceConversationConfig;
          yield* save(north);
          yield* save(move);
          const reverse = {
            ...north,
            expectedRoom: { ...room, conversationId: "new", moveInvocationId: "first" },
            moveInvocationId: "reverse",
          };
          yield* save(reverse);
          const returned = yield* database.rows("configWorkspaceConversation");
          yield* expectRoomRejection(save(move), staleRoom);
          yield* save(reverse);
          expect(yield* database.rows("configWorkspaceConversation")).toEqual(returned);
          yield* save({ ...north, roleId: "temporary" });
          yield* save(north);
          yield* expectRoomRejection(save(move), staleRoom);
          const fresh = {
            ...move,
            expectedRoom: { ...room, moveInvocationId: "reverse" },
            moveInvocationId: "fresh",
          };
          yield* save(fresh);
          yield* save(fresh);
          expect(
            Option.getOrThrow(
              yield* workspaces.getWorkspaceConversationByName({
                workspaceId: "north",
                conversationName: "Room A",
              }),
            ),
          ).toMatchObject({ conversationId: "new", moveInvocationId: "fresh" });
        }),
    );
    it.effect(
      "replays guarded creates and sparse edits without rewriting or accepting a different invocation",
      () =>
        Effect.gen(function* () {
          const {
            database,
            persistence: { workspaces },
          } = yield* resetFixture;
          const save = workspaces.upsertWorkspaceConversationConfig;
          const create = { ...north, expectedRoom: null, moveInvocationId: "create" };
          yield* save(create);
          const created = yield* database.rows("configWorkspaceConversation");
          yield* save(create);
          yield* expectRoomRejection(save({ ...create, moveInvocationId: "duplicate" }), occupied);
          expect(yield* database.rows("configWorkspaceConversation")).toEqual(created);
          const edit = {
            workspaceId: "north",
            conversationId: room.conversationId,
            name: room.name,
            roleId: null,
            expectedRoom: { ...room, moveInvocationId: "create" },
            moveInvocationId: "edit",
          };
          yield* save(edit);
          const edited = yield* database.rows("configWorkspaceConversation");
          expect(edited).toMatchObject([{ ...north, roleId: null, moveInvocationId: "edit" }]);
          yield* save(edit);
          yield* expectRoomRejection(save({ ...edit, moveInvocationId: "stale" }), staleRoom);
          yield* expectRoomRejection(save(create), occupied);
          yield* expectRoomRejection(save({ ...edit, roleId: "different" }), staleRoom);
          expect(yield* database.rows("configWorkspaceConversation")).toEqual(edited);
        }),
    );
    it.effect("rejects occupied and stale moves and rolls back a failed destination write", () =>
      Effect.gen(function* () {
        const {
          database,
          persistence: { workspaces },
        } = yield* resetFixture;
        const save = workspaces.upsertWorkspaceConversationConfig;
        yield* save(north);
        yield* save({ ...north, conversationId: "occupied", name: "Room B" });
        const original = yield* database.rows("configWorkspaceConversation");
        // The destination key exceeds PostgreSQL's B-tree entry limit on insertion.
        const oversized = Array.from({ length: 4000 }, (_, index) => index.toString(36)).join("-");
        for (const [invalid, reason] of [
          [
            { ...north, expectedRoom: room, conversationId: "unidentified" },
            "Moving a room requires a workflow invocation",
          ],
          [{ ...move, conversationId: "occupied" }, occupied],
          [{ ...move, expectedRoom: { ...room, roleId: "stale" } }, staleRoom],
          [{ ...move, conversationId: oversized }, databaseFailure],
        ] as const) {
          yield* expectRoomRejection(save(invalid), reason);
          expect(yield* database.rows("configWorkspaceConversation")).toEqual(original);
        }
      }),
    );

    it.effect("persists and removes a check-in with its members atomically", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;

        yield* persistence.checkinState.persistMessageCheckin({
          ...messageKey,
          data: {
            initialMessage: [{ type: "text", text: "hello" }],
            hour: 12,
            runningConversationId: "running-1",
            roleId: null,
            workspaceId: "workspace-1",
            conversationId: "conversation-1",
            createdByUserId: "author-1",
          },
          memberIds: ["member-1", "member-2"],
        });

        expect(
          Option.isSome(
            (yield* persistence.checkinState.getMessageCheckinData(
              messageKey,
            )) as Option.Option<unknown>,
          ),
        ).toBe(true);
        expect(yield* persistence.checkinState.getMessageCheckinMembers(messageKey)).toHaveLength(
          2,
        );
        expect(yield* database.rows("messageCheckin")).toHaveLength(1);
        expect(yield* database.rows("messageCheckinMember")).toHaveLength(2);

        yield* persistence.checkinState.removeMessageCheckin(messageKey);

        expect(
          Option.isNone(
            (yield* persistence.checkinState.getMessageCheckinData(
              messageKey,
            )) as Option.Option<unknown>,
          ),
        ).toBe(true);
        expect(yield* persistence.checkinState.getMessageCheckinMembers(messageKey)).toEqual([]);
      }),
    );

    it.effect(
      "accepts one schedule patch and rejects replay and the previous activation candidate",
      () =>
        Effect.gen(function* () {
          const { database, persistence } = yield* resetFixture;
          const workspaceId = "workspace-1";
          const spreadsheetId = "private-sheet";
          const source = { kind: "owned", revisionId: "live" } as const;
          const column = (startColumn: number) => ({
            startRow: 0,
            endRow: 4,
            startColumn,
            endColumn: startColumn + 1,
          });
          const schedule = {
            entryId: "private-schedule",
            channel: "private-room",
            day: 1,
            sheetId: 3,
            hourRange: column(0),
            breakRange: "auto",
            encoding: "none",
            fillRange: column(1),
            overfillRange: column(2),
            standbyRange: column(3),
            visibleCell: { ...column(4), endRow: 1 },
          } as const;
          const configuration = {
            schemaVersion: 2,
            spreadsheetId,
            users: {
              userIds: { sheetId: 2, ...column(0) },
              userSheetNames: { sheetId: 2, ...column(1) },
            },
            teams: [],
            runners: [],
            schedules: [schedule],
            event: {
              startTimeEpochMs: 1000,
              scheduleTimeReference: { kind: "event-start", instantEpochMs: 1000, hour: 1 },
            },
          } as const;
          const timestamps = { createdAt: 10, updatedAt: 20, deletedAt: null };
          yield* database.seed({
            configWorkspaceSheet: [
              {
                workspaceId,
                source,
                draftVersion: 4,
                draft: configuration,
                activeRevisionId: "live",
                baseRevisionId: "live",
                legacyBinding: null,
                baselineDigest: null,
                updatedBy: null,
                diagnostics: [],
                ...timestamps,
              },
            ],
            configWorkspaceSheetRevision: ["live", "candidate"].map((revisionId) => ({
              workspaceId,
              revisionId,
              spreadsheetId,
              configuration,
              createdBy: "user-1",
              ...timestamps,
            })),
          });
          const revisions = yield* database.rows("configWorkspaceSheetRevision");
          const checkpoint = {
            workspaceId,
            expectedDraftVersion: 4,
            effectivePrincipal: { kind: "user", userId: "user-1" },
            actorProvenance: null,
          };
          const draft = { ...configuration, schedules: [{ ...schedule, fillRange: column(6) }] };
          const save = persistence.sheetConfiguration.upsertSheetConfigurationDraft({
            ...checkpoint,
            source,
            legacyBinding: null,
            baseRevisionId: "live",
            baselineDigest: null,
            draft,
            diagnostics: [],
            invocationId: "schedule-save",
          });
          yield* save;
          const staleVersion = {
            _tag: "ZeroClientExecutorError",
            causeTag: "ArgumentError",
            code: "SHEET_CONFIGURATION_VERSION_CONFLICT",
            message: "The Sheet Configuration draft changed in another session",
          };
          const replay = yield* Effect.exit(save);
          expect(Option.getOrThrow(Exit.findErrorOption(replay))).toMatchObject(staleVersion);
          const activate = (expectedDraftVersion: number) =>
            persistence.sheetConfiguration.activateSheetConfigurationRevision({
              ...checkpoint,
              expectedDraftVersion,
              revisionId: "candidate",
              expectedBaselineDigest: null,
              invocationId: "activate-old",
            });
          const staleActivation = yield* Effect.exit(activate(4));
          expect(Option.getOrThrow(Exit.findErrorOption(staleActivation))).toMatchObject(
            staleVersion,
          );
          const invalidCandidate = yield* Effect.exit(activate(5));
          expect(Option.getOrThrow(Exit.findErrorOption(invalidCandidate))).toMatchObject({
            _tag: "ZeroClientExecutorError",
            causeTag: "ArgumentError",
            message: "The revision is not the current Sheet Configuration activation candidate",
          });
          expect(yield* database.rows("configWorkspaceSheet")).toMatchObject([
            { draftVersion: 5, draft, source, activeRevisionId: "live" },
          ]);
          expect(yield* database.rows("configWorkspaceSheetRevision")).toEqual(revisions);
          const audit = yield* database.rows("auditSheetConfiguration");
          expect(audit).toHaveLength(1);
          expect(audit[0]).toMatchObject({
            operation: "saveDraft",
            invocationId: "schedule-save",
            reason: null,
          });
          const metadata = audit[0]?.metadata;
          expect(metadata).toStrictEqual({ draftVersion: 5, diagnosticCount: 0 });
          expect(JSON.stringify(audit)).not.toMatch(
            /private-|G1:G4|startRow|endRow|startColumn|endColumn/,
          );

          const publication = { ...checkpoint, expectedDraftVersion: 5, revisionId: "reviewed" };
          const saveRevision = persistence.sheetConfiguration.saveSheetConfigurationRevision({
            ...publication,
            createdBy: "user-1",
            createdAtEpochMs: 30,
            configuration: draft,
            invocationId: "save-reviewed",
          });
          yield* saveRevision;
          expect(Exit.isFailure(yield* Effect.exit(saveRevision))).toBe(true);
          expect(yield* database.rows("configWorkspaceSheet")).toMatchObject([
            { source, activeRevisionId: "live", draftVersion: 5 },
          ]);
          const saved = yield* database.rows("configWorkspaceSheetRevision");
          expect(saved).toHaveLength(3);
          expect(saved).toContainEqual(
            expect.objectContaining({ revisionId: "reviewed", configuration: draft }),
          );
          const publish = persistence.sheetConfiguration.activateSheetConfigurationRevision({
            ...publication,
            expectedBaselineDigest: null,
            invocationId: "activate-reviewed",
          });
          yield* publish;
          expect(
            Option.getOrThrow(Exit.findErrorOption(yield* Effect.exit(publish))),
          ).toMatchObject(staleVersion);
          expect(yield* database.rows("configWorkspaceSheet")).toMatchObject([
            {
              source: { kind: "owned", revisionId: "reviewed" },
              activeRevisionId: "reviewed",
              draftVersion: 6,
            },
          ]);
          expect(yield* database.rows("configWorkspaceSheetRevision")).toEqual(saved);
          const events = yield* database.rows("auditSheetConfiguration");
          expect(events).toHaveLength(3);
          for (const [operation, invocationId] of [
            ["saveRevision", "save-reviewed"],
            ["activate", "activate-reviewed"],
          ]) {
            expect(events.find((event) => event.invocationId === invocationId)).toMatchObject({
              operation,
              metadata: { revisionId: "reviewed", draftVersion: 5 },
            });
          }
          expect(JSON.stringify(events)).not.toContain("private-");
        }),
    );

    it.effect("only restores revisions previously live in this workspace, once per version", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        const workspaceId = "workspace-1";
        const timestamps = { createdAt: 10, updatedAt: 20, deletedAt: null };
        const ids = { sheetId: 2, startRow: 0, endRow: 4, startColumn: 0, endColumn: 1 };
        const configuration = (spreadsheetId: string) =>
          ({
            schemaVersion: 2,
            spreadsheetId,
            users: { userIds: ids, userSheetNames: { ...ids, startColumn: 1, endColumn: 2 } },
            teams: [],
            schedules: [],
            runners: [],
            event: {
              startTimeEpochMs: 1000,
              scheduleTimeReference: { kind: "event-start", instantEpochMs: 1000, hour: 1 },
            },
          }) as const;
        const checkpoint = {
          workspaceId,
          expectedDraftVersion: 4,
          effectivePrincipal: { kind: "user", userId: "user-1" },
          actorProvenance: null,
        };
        const event = {
          ...timestamps,
          workspaceId,
          operation: "activate",
          outcome: "succeeded",
          invocationId: "old",
          effectivePrincipal: checkpoint.effectivePrincipal,
          actorProvenance: null,
          reason: null,
          metadata: { revisionId: "candidate", draftVersion: 1 },
        } as const;
        yield* database.seed({
          configWorkspaceSheet: [
            {
              workspaceId,
              source: { kind: "owned", revisionId: "live" },
              draftVersion: 4,
              draft: configuration("private-new"),
              activeRevisionId: "live",
              baseRevisionId: "live",
              legacyBinding: null,
              baselineDigest: null,
              updatedBy: null,
              diagnostics: [],
              ...timestamps,
            },
          ],
          configWorkspaceSheetRevision: ["candidate", "history"].map((revisionId) => ({
            workspaceId,
            revisionId,
            spreadsheetId: "private-new",
            configuration: configuration("private-new"),
            createdBy: "manager",
            ...timestamps,
          })),
          auditSheetConfiguration: [
            { ...event, eventId: "foreign", workspaceId: "other" },
            { ...event, eventId: "failed", outcome: "failed" },
            { ...event, eventId: "saved", operation: "saveRevision" },
            { ...event, eventId: "removed", deletedAt: 22 },
            {
              ...event,
              eventId: "historical",
              metadata: { revisionId: "history", draftVersion: 2 },
            },
          ],
        });
        const restore = (revisionId: string) =>
          persistence.sheetConfiguration.rollbackSheetConfiguration({
            ...checkpoint,
            revisionId,
            invocationId: "restore-" + revisionId,
          });
        const before = yield* database.rows("configWorkspaceSheet");
        const rejected = yield* Effect.exit(restore("candidate"));
        expect(Option.getOrThrow(Exit.findErrorOption(rejected))).toMatchObject({
          causeTag: "ArgumentError",
          message: "Rollback requires a previously active Sheet Configuration revision.",
        });
        expect(yield* database.rows("configWorkspaceSheet")).toEqual(before);
        expect(yield* database.rows("auditSheetConfiguration")).toHaveLength(5);
        yield* restore("history");
        expect(yield* database.rows("configWorkspaceSheet")).toMatchObject([
          { activeRevisionId: "history", draftVersion: 5 },
        ]);
        const replay = yield* Effect.exit(restore("history"));
        expect(Option.getOrThrow(Exit.findErrorOption(replay))).toMatchObject({
          _tag: "ZeroClientExecutorError",
          causeTag: "ArgumentError",
          code: "SHEET_CONFIGURATION_VERSION_CONFLICT",
        });
        const audits = yield* database.rows("auditSheetConfiguration");
        expect(audits).toHaveLength(6);
        expect(audits.find((a) => a.invocationId === "restore-history")?.metadata).toStrictEqual({
          revisionId: "history",
          draftVersion: 5,
        });
      }),
    );

    it.effect("establishes timing metadata without changing the draft or event identity", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        const initialSource = {
          kind: "legacy",
          binding: {
            status: "bound",
            expectedTitle: "Thee's Sheet Settings",
            spreadsheetId: "spreadsheet-1",
            sheetId: 1,
            layoutVersion: "legacy-settings-layout-v1",
          },
        } as const;
        const initialDraft = {
          schemaVersion: 1,
          spreadsheetId: "spreadsheet-1",
          users: {
            userIds: { sheetId: 2, startRow: 0, endRow: 1, startColumn: 0, endColumn: 1 },
            userSheetNames: { sheetId: 2, startRow: 0, endRow: 1, startColumn: 1, endColumn: 2 },
          },
          teams: [],
          event: { startTimeEpochMs: 1_000 },
          schedules: [],
          runners: [],
        } as const;
        yield* database.seed({
          configWorkspaceSheet: [
            {
              workspaceId: "workspace-1",
              source: initialSource,
              legacyBinding: initialSource.binding,
              draftVersion: 3,
              baseRevisionId: "revision-1",
              baselineDigest: "legacy-baseline",
              draft: initialDraft,
              diagnostics: [],
              activeRevisionId: "revision-1",
              updatedBy: "user-1",
              createdAt: 10,
              updatedAt: 20,
              deletedAt: null,
            },
          ],
        });
        const initial = (yield* database.rows("configWorkspaceSheet"))[0];
        const referenceSource = {
          kind: "legacy",
          binding: {
            ...initialSource.binding,
            scheduleTimeReference: {
              kind: "chapter-start",
              instantEpochMs: Date.UTC(2026, 8, 9, 3),
              hour: 49,
            },
            scheduleTimeReferenceBaselineDigest: "timing-baseline",
          },
        } as const;
        const request = {
          workspaceId: "workspace-1",
          expectedDraftVersion: 3,
          expectedBaselineDigest: "timing-baseline",
          source: referenceSource,
          invocationId: "timing-reference-1",
          effectivePrincipal: { kind: "user", userId: "user-1" },
          actorProvenance: null,
        } as const;

        const staleBaseline = yield* Effect.exit(
          persistence.sheetConfiguration.establishSheetConfigurationScheduleTimeReference({
            ...request,
            expectedBaselineDigest: "stale-baseline",
          }),
        );
        expect(Exit.isFailure(staleBaseline)).toBe(true);
        expect((yield* database.rows("configWorkspaceSheet"))[0]).toEqual(initial);
        expect(yield* database.rows("auditSheetConfiguration")).toHaveLength(0);

        yield* persistence.sheetConfiguration.establishSheetConfigurationScheduleTimeReference(
          request,
        );

        const first = (yield* database.rows("configWorkspaceSheet"))[0];
        expect(first).toMatchObject({
          draftVersion: 4,
          baseRevisionId: "revision-1",
          baselineDigest: "legacy-baseline",
          activeRevisionId: "revision-1",
          draft: { schemaVersion: 2, event: { startTimeEpochMs: 1_000 } },
          source: referenceSource,
        });
        expect(first?.draft).toMatchObject({
          ...initialDraft,
          schemaVersion: 2,
        });
        expect(yield* database.rows("auditSheetConfiguration")).toHaveLength(1);

        const repeated = yield* Effect.exit(
          persistence.sheetConfiguration.establishSheetConfigurationScheduleTimeReference(request),
        );
        expect(Exit.isSuccess(repeated)).toBe(true);
        expect((yield* database.rows("configWorkspaceSheet"))[0]).toEqual(first);
        expect(yield* database.rows("auditSheetConfiguration")).toHaveLength(2);

        const afterIdempotent = (yield* database.rows("configWorkspaceSheet"))[0];
        if (afterIdempotent === undefined)
          throw new Error("Expected persisted Sheet Configuration");
        yield* persistence.sheetConfiguration.upsertSheetConfigurationDraft({
          workspaceId: "workspace-1",
          expectedDraftVersion: afterIdempotent.draftVersion,
          source: referenceSource,
          legacyBinding: referenceSource.binding,
          baseRevisionId: afterIdempotent.baseRevisionId,
          baselineDigest: afterIdempotent.baselineDigest,
          draft: afterIdempotent.draft,
          diagnostics: [],
          invocationId: "timing-reference-intervening-change",
          effectivePrincipal: { kind: "user", userId: "user-1" },
          actorProvenance: null,
        });
        const afterInterveningChange = (yield* database.rows("configWorkspaceSheet"))[0];
        expect(afterInterveningChange?.draftVersion).toBe((first?.draftVersion ?? 0) + 1);

        const changedReferenceSource = {
          ...referenceSource,
          binding: {
            ...referenceSource.binding,
            scheduleTimeReference: {
              kind: "chapter-start" as const,
              instantEpochMs: Date.UTC(2026, 8, 9, 3),
              hour: 50,
            },
          },
        } as const;
        const changedReference = yield* Effect.exit(
          persistence.sheetConfiguration.establishSheetConfigurationScheduleTimeReference({
            ...request,
            expectedDraftVersion: 4,
            source: changedReferenceSource,
          }),
        );
        expect(Exit.isFailure(changedReference)).toBe(true);
        expect((yield* database.rows("configWorkspaceSheet"))[0]).toEqual(afterInterveningChange);
        expect(yield* database.rows("auditSheetConfiguration")).toHaveLength(3);

        const staleAfterInterveningChange = yield* Effect.exit(
          persistence.sheetConfiguration.establishSheetConfigurationScheduleTimeReference(request),
        );
        expect(Exit.isFailure(staleAfterInterveningChange)).toBe(true);
        expect((yield* database.rows("configWorkspaceSheet"))[0]).toEqual(afterInterveningChange);
        expect(yield* database.rows("auditSheetConfiguration")).toHaveLength(3);
      }),
    );

    it.effect("preserves an existing conditional member check-in", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        yield* persistence.checkinState.persistMessageCheckin({
          ...messageKey,
          data: {
            initialMessage: [],
            hour: 12,
            runningConversationId: "running-1",
            workspaceId: null,
            conversationId: null,
            createdByUserId: null,
          },
          memberIds: ["member-1"],
        });

        yield* persistence.checkinState.setMessageCheckinMemberCheckinAtIfUnset({
          ...messageKey,
          memberId: "member-1",
          checkinAt: 100,
          checkinClaimId: "claim-1",
        });
        yield* persistence.checkinState.setMessageCheckinMemberCheckinAtIfUnset({
          ...messageKey,
          memberId: "member-1",
          checkinAt: 200,
          checkinClaimId: "claim-2",
        });

        expect((yield* database.rows("messageCheckinMember"))[0]).toMatchObject({
          checkinAt: 100,
          checkinClaimId: "claim-1",
        });
      }),
    );

    it.effect("revives soft-deleted state through the trusted operation", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        yield* database.seed({
          messageSlot: [
            {
              ...messageKey,
              day: 1,
              workspaceId: "workspace-1",
              conversationId: "conversation-1",
              createdByUserId: "user-1",
              createdAt: 100,
              updatedAt: 200,
              deletedAt: 300,
            },
          ],
        });

        yield* persistence.slotState.upsertMessageSlotData({
          ...messageKey,
          day: 2,
          workspaceId: "workspace-1",
          conversationId: "conversation-1",
          createdByUserId: "user-1",
        });

        expect((yield* database.rows("messageSlot"))[0]).toMatchObject({
          day: 2,
          workspaceId: "workspace-1",
          deletedAt: null,
        });
        expect((yield* database.rows("messageSlot"))[0]?.createdAt).not.toBe(100);
      }),
    );

    it.effect("soft-deletes the active slot state through the trusted operation", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        yield* persistence.slotState.upsertMessageSlotData({
          ...messageKey,
          day: 2,
          workspaceId: "workspace-1",
          conversationId: "conversation-1",
          createdByUserId: "user-1",
        });

        yield* persistence.slotState.removeMessageSlotData({
          clientPlatform: messageKey.clientPlatform,
          clientId: messageKey.clientId,
          workspaceId: "workspace-1",
          conversationId: "conversation-1",
          expectedMessageId: messageKey.messageId,
        });

        expect(
          Option.isNone(
            yield* persistence.slotState.getMessageSlotDataByConversation({
              clientPlatform: messageKey.clientPlatform,
              clientId: messageKey.clientId,
              workspaceId: "workspace-1",
              conversationId: "conversation-1",
            }),
          ),
        ).toBe(true);
        const rows = yield* database.rows("messageSlot");
        expect(rows).toHaveLength(1);
        expect(rows[0]?.deletedAt).toEqual(expect.any(Number));
      }),
    );

    it.effect("rejects stale slot removal and replacement bindings", () =>
      Effect.gen(function* () {
        const { persistence } = yield* resetFixture;
        yield* persistence.slotState.upsertMessageSlotData({
          ...messageKey,
          day: 2,
          workspaceId: "workspace-1",
          conversationId: "conversation-1",
          createdByUserId: "user-1",
        });

        yield* persistence.slotState.replaceMessageSlotData({
          clientPlatform: messageKey.clientPlatform,
          clientId: messageKey.clientId,
          messageId: "message-2",
          day: 3,
          workspaceId: "workspace-1",
          conversationId: "conversation-1",
          createdByUserId: "user-1",
          expectedMessageId: messageKey.messageId,
        });

        const staleRemoval = yield* Effect.exit(
          persistence.slotState.removeMessageSlotData({
            clientPlatform: messageKey.clientPlatform,
            clientId: messageKey.clientId,
            workspaceId: "workspace-1",
            conversationId: "conversation-1",
            expectedMessageId: messageKey.messageId,
          }),
        );

        expect(staleRemoval._tag).toBe("Failure");
        expect(
          yield* persistence.slotState.getMessageSlotDataByConversation({
            clientPlatform: messageKey.clientPlatform,
            clientId: messageKey.clientId,
            workspaceId: "workspace-1",
            conversationId: "conversation-1",
          }),
        ).toMatchObject({
          _tag: "Some",
          value: { messageId: "message-2", day: 3 },
        });
      }),
    );

    it.effect("persists room-order state and preserves lease outcomes", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        yield* persistence.roomOrderState.persistMessageRoomOrder({
          ...messageKey,
          data: {
            previousFills: ["old-a"],
            fills: ["new-a"],
            hour: 14,
            rank: 2,
            tentative: true,
            monitor: "monitor-1",
            workspaceId: "workspace-1",
            conversationId: "conversation-1",
            createdByUserId: "author-1",
          },
          entries: [
            { rank: 2, position: 0, hour: 14, team: "A", tags: ["x"], effectValue: 1.5 },
            { rank: 2, position: 1, hour: 15, team: "B", tags: ["y"], effectValue: 2.5 },
          ],
        });

        expect(yield* database.rows("messageRoomOrder")).toHaveLength(1);
        expect(yield* database.rows("messageRoomOrderEntry")).toHaveLength(2);

        yield* persistence.roomOrderState.claimMessageRoomOrderSend({
          ...messageKey,
          claimId: "claim-1",
        });
        yield* persistence.roomOrderState.releaseMessageRoomOrderSendClaim({
          ...messageKey,
          claimId: "wrong-claim",
        });
        expect((yield* database.rows("messageRoomOrder"))[0]?.sendClaimId).toBe("claim-1");
        yield* persistence.roomOrderState.completeMessageRoomOrderSend({
          ...messageKey,
          claimId: "claim-1",
          sentMessageId: "sent-1",
          sentConversationId: "conversation-2",
          sentAt: 1_700_000_000_000,
        });
        expect((yield* database.rows("messageRoomOrder"))[0]).toMatchObject({
          sendClaimId: null,
          sentMessageId: "sent-1",
          sentConversationId: "conversation-2",
          sentAt: 1_700_000_000_000,
        });
      }),
    );

    it.effect("binds room-order state only when the canonical message is absent", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        const initial = {
          ...messageKey,
          data: {
            previousFills: ["old-a"],
            fills: ["new-a"],
            hour: 14,
            rank: 0,
            tentative: false,
            monitor: "monitor-1",
            workspaceId: "workspace-1",
            conversationId: "conversation-1",
            createdByUserId: "author-1",
          },
          entries: [{ rank: 0, position: 0, hour: 14, team: "A", tags: ["x"], effectValue: 1.5 }],
        } as const;
        yield* persistence.roomOrderState.bindMessageRoomOrderIfAbsent(initial);
        yield* persistence.roomOrderState.bindMessageRoomOrderIfAbsent({
          ...initial,
          data: { ...initial.data, hour: 99 },
          entries: [{ rank: 0, position: 0, hour: 99, team: "conflict", tags: [], effectValue: 9 }],
        });

        expect(yield* database.rows("messageRoomOrder")).toHaveLength(1);
        expect((yield* database.rows("messageRoomOrder"))[0]).toMatchObject({
          hour: 14,
          tentative: false,
        });
        expect(yield* database.rows("messageRoomOrderEntry")).toEqual([
          expect.objectContaining({ hour: 14, team: "A", effectValue: 1.5 }),
        ]);

        yield* database.reset;
        yield* database.seed({
          messageRoomOrder: [
            {
              ...messageKey,
              ...initial.data,
              sendClaimId: null,
              sendClaimedAt: null,
              sentMessageId: null,
              sentConversationId: null,
              sentAt: null,
              tentativeUpdateClaimId: null,
              tentativeUpdateClaimedAt: null,
              tentativePinClaimId: null,
              tentativePinClaimedAt: null,
              tentativePinnedAt: null,
              createdAt: 100,
              updatedAt: 200,
              deletedAt: 300,
            },
          ],
          messageRoomOrderEntry: [
            {
              ...messageKey,
              ...initial.entries[0],
              createdAt: 100,
              updatedAt: 200,
              deletedAt: null,
            },
          ],
        });

        yield* persistence.roomOrderState.bindMessageRoomOrderIfAbsent({
          ...initial,
          data: { ...initial.data, hour: 99 },
          entries: [{ rank: 0, position: 0, hour: 99, team: "conflict", tags: [], effectValue: 9 }],
        });

        expect(yield* database.rows("messageRoomOrder")).toHaveLength(1);
        expect((yield* database.rows("messageRoomOrder"))[0]).toMatchObject({
          hour: 14,
          deletedAt: 300,
        });
        expect(yield* database.rows("messageRoomOrderEntry")).toEqual([
          expect.objectContaining({ hour: 14, team: "A", effectValue: 1.5 }),
        ]);
      }),
    );

    it.effect("rejects invalid atomic room-order input without writing a parent row", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        const exit = yield* Effect.exit(
          persistence.roomOrderState.persistMessageRoomOrder({
            ...messageKey,
            data: {
              previousFills: [],
              fills: [],
              hour: 14,
              rank: 2,
              workspaceId: null,
              conversationId: null,
              createdByUserId: null,
            },
            entries: [
              { rank: 2, position: 0, hour: 14, team: "A", tags: [], effectValue: 1 },
              { rank: 2, position: 0, hour: 15, team: "B", tags: [], effectValue: 2 },
            ],
          }),
        );

        expect(exit._tag).toBe("Failure");
        expect(yield* database.rows("messageRoomOrder")).toEqual([]);
        expect(yield* database.rows("messageRoomOrderEntry")).toEqual([]);
      }),
    );

    it.effect("rolls back the parent when a later room-order entry write fails", () =>
      Effect.gen(function* () {
        const { database, persistence } = yield* resetFixture;
        const exit = yield* Effect.exit(
          persistence.roomOrderState.persistMessageRoomOrder({
            ...messageKey,
            data: {
              previousFills: [],
              fills: [],
              hour: 14,
              rank: 2,
              workspaceId: null,
              conversationId: null,
              createdByUserId: null,
            },
            entries: [
              { rank: 2, position: 0, hour: 14, team: "A", tags: [], effectValue: 1 },
              {
                // Intentionally exceeds the rank column's integer range to trigger this write failure.
                rank: 2 ** 40,
                position: 1,
                hour: 15,
                team: "B",
                tags: [],
                effectValue: 2,
              },
            ],
          }),
        );

        expect(exit._tag).toBe("Failure");
        expect(yield* database.rows("messageRoomOrder")).toEqual([]);
        expect(yield* database.rows("messageRoomOrderEntry")).toEqual([]);
      }),
    );
  });
});
