import { makeTrustedSheetPersistenceMock } from "./testHelpers";
import { makeSheetDataProvider, SheetDataProvider } from "./sheetDataProvider";
import { SheetBotDeliveryClient } from "./sheetBotDeliveryClient";
import { checkinsOpenWorkflowOperationsLayer } from "@/workflows/checkins/openOperations";
import { CheckinsOpenWorkflowOperations } from "@/workflows/checkins/openService";
import {
  CheckinsOpenExecution,
  CheckinsOpenResolvedExecution,
} from "@/workflows/checkins/openSchema";
import { makeCheckinsOpenDeliveryKey } from "@/workflows/checkins/keys";
import { makeRecordingWorkflowAuthorization } from "@/workflows/shared/testHelpers";

import { makeMemberKickAutonomousInvocationId } from "@/workflows/members/keys";
import { describe, expect, it } from "@effect/vitest";
import { Cause, ConfigProvider, DateTime, Effect, Equal, Exit, Option, Schema } from "effect";
import { SqlError } from "effect/unstable/sql";
import { ServicePrincipal } from "sheet-auth/identity";
import {
  sourceForLegacySettings,
  scheduleHourAt,
  scheduleTimeReferenceMetadataFrom,
  ScheduleTimeReferenceMetadata,
} from "sheet-domain";
import { scheduleTimeReferenceFromLegacy } from "sheet-domain/compatibility";
import { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import { WorkflowStore } from "effect-zero-workflow";
import { CheckinsOpen, MembersKick, WorkspaceId } from "sheet-workflow-contracts";
import {
  canonicalScheduledHourBucket,
  scheduledHourMillis,
  type AutonomousSweepResult,
} from "@/workflows/autoCheckinContract";
import { makeCheckinsOpenAutonomousInvocationId } from "@/workflows/checkins/keys";
import { checkinSheetWorkflowDefinitionVersion } from "@/workflows/checkins/catalog";
import { CheckinsOpenWorkflow } from "@/workflows/checkins/openDefinition";
import { AutonomousTriggerProvider } from "@/workflows/autonomous/provider";
import { ReadOnlyWorkflowAuthorization } from "@/workflows/readOnly/authorization";
import { AutonomousTriggerService } from "./autoCheckin";
import {
  AutonomousWorkflowEnqueuer,
  type AutonomousWorkflowEnqueuerShape,
} from "./autonomousWorkflowEnqueuer";

const configLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    AUTO_CHECKIN_CONCURRENCY: "4",
    SHEET_AUTH_OAUTH_CLIENT_ID: "sheet-auto-role-cleanup",
    SHEET_AUTO_CHECKIN_OAUTH_CLIENT_ID: "sheet-auto-checkin",
    SHEET_AUTO_CHECKIN_SERVICE_ID: "auto-checkin",
    SHEET_AUTO_ROLE_CLEANUP_SERVICE_ID: "auto-role-cleanup",
    SHEET_BOT_CLIENT_ID: "discord-main",
  }),
);

const workspaceId = Schema.decodeUnknownSync(WorkspaceId)("workspace-1");

const legacyTarget = { spreadsheetId: "sheet-1", source: sourceForLegacySettings() };
const workspace = (workspaceId: string, sheetId: string | null = "sheet-1") => ({
  workspaceId,
  sheetId,
  autoCheckin: true,
  monitorConversationId: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
});

const conversation = (
  conversationId: string,
  name: string | null,
  roleId: string | null = null,
  running = true,
  workspaceId = "workspace-1",
) => ({
  workspaceId,
  conversationId,
  name,
  running,
  roleId,
  checkinConversationId: null,
  createdAt: 0,
  updatedAt: 0,
  deletedAt: null,
});

const makePersistence = (
  conversations: ReadonlyArray<ReturnType<typeof conversation>>,
  workspaces: ReadonlyArray<ReturnType<typeof workspace>> = [workspace("workspace-1")],
  scheduleTimeReference?: {
    readonly kind: "event-start" | "chapter-start";
    readonly instantEpochMs: number;
    readonly hour: number;
  },
) =>
  ({
    workspaces: {
      getAutoCheckinWorkspaces: () => Effect.succeed(workspaces),
      getWorkspaceConversations: ({ workspaceId }: { readonly workspaceId: string }) =>
        Effect.succeed(conversations.filter((candidate) => candidate.workspaceId === workspaceId)),
    },
    ...(scheduleTimeReference === undefined
      ? {}
      : {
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
                      scheduleTimeReference,
                    },
                  },
                }),
              ),
          },
        }),
  }) as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as TrustedSheetPersistence["Service"] /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

const withWorkspaceMetadata = (fixture: TrustedSheetPersistence["Service"]) => {
  const configuration = fixture.sheetConfiguration;
  if (!configuration) return fixture;
  return {
    ...fixture,
    sheetConfiguration: {
      ...configuration,
      getSheetConfiguration: (request: Parameters<typeof configuration.getSheetConfiguration>[0]) =>
        configuration
          .getSheetConfiguration(request)
          .pipe(
            Effect.map(
              Option.map((row) => ({ ...row, workspaceId: request.workspaceId, deletedAt: null })),
            ),
          ),
    },
  };
};

const makeProvider = (
  eventStartEpochMs: number,
  firstEventHour: number | undefined,
  onLegacyTimingRowsRead?: () => void,
  onEventStartRead?: () => void,
) =>
  ({
    loadEventStart: () =>
      Effect.sync(() => {
        onEventStartRead?.();
        return eventStartEpochMs;
      }),
    loadLegacyScheduleTimeReference: ({ referenceInstantEpochMs }) =>
      Effect.sync(() => {
        onLegacyTimingRowsRead?.();
        return firstEventHour === undefined
          ? undefined
          : scheduleTimeReferenceFromLegacy(referenceInstantEpochMs, [firstEventHour]);
      }),
  }) as typeof AutonomousTriggerProvider.Service;

const runService = <A>(
  effect: (service: typeof AutonomousTriggerService.Service) => Effect.Effect<A, unknown>,
  options: {
    readonly conversations: ReadonlyArray<ReturnType<typeof conversation>>;
    readonly enqueuer: typeof AutonomousWorkflowEnqueuer.Service;
    readonly eventStartEpochMs?: number;
    readonly firstEventHour?: number;
    readonly scheduleTimeReference?: {
      readonly kind: "event-start" | "chapter-start";
      readonly instantEpochMs: number;
      readonly hour: number;
    };
    readonly onLegacyTimingRowsRead?: () => void;
    readonly onEventStartRead?: () => void;
    readonly workspaces?: ReadonlyArray<ReturnType<typeof workspace>>;
  },
): Effect.Effect<A, never, never> =>
  AutonomousTriggerService.make.pipe(
    Effect.flatMap(effect),
    Effect.provideService(
      TrustedSheetPersistence,
      withWorkspaceMetadata(
        makePersistence(options.conversations, options.workspaces, options.scheduleTimeReference),
      ),
    ),
    Effect.provideService(
      AutonomousTriggerProvider,
      makeProvider(
        options.eventStartEpochMs ?? Date.UTC(2026, 3, 1, 12),
        options.firstEventHour,
        options.onLegacyTimingRowsRead,
        options.onEventStartRead,
      ),
    ),
    Effect.provideService(AutonomousWorkflowEnqueuer, options.enqueuer),
    Effect.provide(configLayer),
    Effect.orDie,
  );

describe("AutonomousTriggerService", () => {
  it("uses one canonical bucket for autonomous scheduling", () => {
    const eventStart = Date.UTC(2026, 3, 1, 12);
    const bucket = Date.UTC(2026, 3, 1, 13);

    expect(canonicalScheduledHourBucket(bucket + 45 * 60_000)).toBe(bucket);
    const reference = scheduleTimeReferenceFromLegacy(eventStart, [1]);
    expect(reference).toBeDefined();
    expect(scheduleHourAt(reference!, DateTime.makeUnsafe(bucket + scheduledHourMillis))).toBe(3);
  });

  it("preserves the recorded event 179 chapter and full-event hour mappings", () => {
    const eventStart = Date.UTC(2026, 8, 7, 3);
    const chapterStart = Date.UTC(2026, 8, 9, 3);
    const capturedTargets = [
      [Date.UTC(2026, 8, 9, 16), 62],
      [Date.UTC(2026, 8, 9, 17), 63],
      [Date.UTC(2026, 8, 10, 5), 75],
      [Date.UTC(2026, 8, 10, 7), 77],
      [Date.UTC(2026, 8, 10, 9), 79],
      [Date.UTC(2026, 8, 10, 10), 80],
      [Date.UTC(2026, 8, 10, 11), 81],
      [Date.UTC(2026, 8, 10, 12), 82],
    ] as const;

    const eventReference = scheduleTimeReferenceFromLegacy(eventStart, [1]);
    const chapterReference = scheduleTimeReferenceFromLegacy(chapterStart, [49]);
    const incorrectlyRebasedReference = scheduleTimeReferenceFromLegacy(chapterStart, [1]);

    for (const [target, expectedHour] of capturedTargets) {
      expect(scheduleHourAt(eventReference!, DateTime.makeUnsafe(target))).toBe(expectedHour);
      expect(scheduleHourAt(chapterReference!, DateTime.makeUnsafe(target))).toBe(expectedHour);
    }

    expect(
      scheduleHourAt(incorrectlyRebasedReference!, DateTime.makeUnsafe(Date.UTC(2026, 8, 10, 12))),
    ).toBe(34);
  });

  it("resolves one explicit legacy reference across all schedule rows", () => {
    const chapterStart = Date.UTC(2026, 8, 9, 3);
    const reference = scheduleTimeReferenceFromLegacy(chapterStart, [null, 50, 49, 193]);

    expect(reference).toBeDefined();
    expect(scheduleTimeReferenceMetadataFrom(reference!)).toEqual({
      kind: "chapter-start",
      instantEpochMs: chapterStart,
      hour: 49,
    });
  });

  it("separates repeated event hours reached in different scheduled buckets", () => {
    const target = {
      workspaceId: "workspace-1",
      eventStartEpochMs: Date.UTC(2026, 8, 9, 3),
      scheduledHourBucketEpochMs: Date.UTC(2026, 8, 9, 2),
      hour: 193,
      conversationName: "g2",
    };
    const currentBucketTarget = {
      ...target,
      scheduledHourBucketEpochMs: Date.UTC(2026, 8, 15, 2),
    };

    expect(makeCheckinsOpenAutonomousInvocationId(target)).not.toBe(
      makeCheckinsOpenAutonomousInvocationId(currentBucketTarget),
    );
  });

  it.effect("derives autonomous hours from the event-global first hour", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const eventStart = Date.UTC(2026, 3, 1, 12);

      const result = yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(eventStart + 9 * scheduledHourMillis),
        {
          conversations: [
            conversation("conversation-main", "main"),
            conversation("conversation-side", "side"),
          ],
          enqueuer,
          eventStartEpochMs: eventStart,
          firstEventHour: 49,
        },
      );

      expect(result.acceptedInvocationCount).toBe(2);
      expect(
        calls
          .map(({ input }) => input)
          .sort((left, right) =>
            (left.conversationName ?? "").localeCompare(right.conversationName ?? ""),
          ),
      ).toEqual([
        {
          admittedTarget: legacyTarget,
          workspaceId: "workspace-1",
          conversationName: "main",
          hour: 59,
        },
        {
          admittedTarget: legacyTarget,
          workspaceId: "workspace-1",
          conversationName: "side",
          hour: 59,
        },
      ]);
    }),
  );

  it.effect("sweeps the recorded chapter configuration at event-wide hour 82", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const target = Date.UTC(2026, 8, 10, 12);

      yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(target - scheduledHourMillis),
        {
          conversations: [conversation("conversation-main", "main")],
          enqueuer,
          eventStartEpochMs: chapterStart,
          firstEventHour: 49,
        },
      );

      expect(calls).toHaveLength(1);
      expect(calls[0]?.input).toEqual({
        admittedTarget: legacyTarget,
        workspaceId: "workspace-1",
        conversationName: "main",
        hour: 82,
      });
    }),
  );

  it.effect("uses equivalent chapter and full-event references for both autonomous sweeps", () =>
    Effect.gen(function* () {
      const checkinCalls: Array<
        Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]
      > = [];
      const cleanupCalls: Array<
        Parameters<AutonomousWorkflowEnqueuerShape["enqueueMembersKick"]>[0]
      > = [];
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof checkinCalls)[number]) =>
          Effect.sync(() => {
            checkinCalls.push(request);
          }),
        enqueueMembersKick: (request: (typeof cleanupCalls)[number]) =>
          Effect.sync(() => {
            cleanupCalls.push(request);
          }),
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const eventStart = Date.UTC(2026, 8, 7, 3);
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const target = Date.UTC(2026, 8, 10, 12);
      const run = (reference: typeof ScheduleTimeReferenceMetadata.Type, identityEpochMs: number) =>
        runService<[AutonomousSweepResult, AutonomousSweepResult]>(
          (service) =>
            Effect.all([
              service.sweepAutoCheckin(target - scheduledHourMillis),
              service.sweepAutoRoleCleanup(target),
            ]),
          {
            conversations: [conversation("conversation-main", "main", "role-1")],
            enqueuer,
            eventStartEpochMs: identityEpochMs,
            scheduleTimeReference: reference,
          },
        );

      yield* run({ kind: "chapter-start", instantEpochMs: chapterStart, hour: 49 }, chapterStart);
      yield* run({ kind: "event-start", instantEpochMs: eventStart, hour: 1 }, eventStart);

      expect(checkinCalls.map((c) => c.input.admittedTarget)).toEqual(
        cleanupCalls.map((c) => c.input.admittedTarget),
      );
      expect(checkinCalls.map(({ input }) => input.hour)).toEqual([82, 82]);
      expect(cleanupCalls[0]?.input.admittedTarget).toMatchObject({
        spreadsheetId: "sheet-1",
        source: {
          kind: "legacy",
          binding: { sheetId: 1, scheduleTimeReference: { kind: "chapter-start" } },
        },
      });
      expect(cleanupCalls[1]?.input.admittedTarget).toMatchObject({
        source: { binding: { scheduleTimeReference: { kind: "event-start" } } },
      });
      expect(cleanupCalls[0]?.invocationId).toBe(cleanupCalls[1]?.invocationId);
      expect(cleanupCalls.map(({ input }) => input.hour)).toEqual([82, 82]);
      expect(checkinCalls.map(({ input }) => input.conversationName)).toEqual(["main", "main"]);
      expect(cleanupCalls.map(({ input }) => input.conversationId)).toEqual([
        "conversation-main",
        "conversation-main",
      ]);
    }),
  );

  it.effect("uses an established reference without rereading legacy timing rows", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      let legacyTimingRowsReads = 0;
      let eventStartReads = 0;
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const target = Date.UTC(2026, 8, 10, 12);

      yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(target - scheduledHourMillis),
        {
          conversations: [conversation("conversation-main", "main")],
          enqueuer,
          eventStartEpochMs: chapterStart,
          scheduleTimeReference: {
            kind: "chapter-start",
            instantEpochMs: chapterStart,
            hour: 49,
          },
          onLegacyTimingRowsRead: () => {
            legacyTimingRowsReads += 1;
          },
          onEventStartRead: () => {
            eventStartReads += 1;
          },
        },
      );

      expect(calls[0]?.input).toMatchObject({
        workspaceId: "workspace-1",
        conversationName: "main",
        hour: 82,
      });
      expect(legacyTimingRowsReads).toBe(0);
      expect(eventStartReads).toBe(1);
    }),
  );

  it.effect("refreshes timing for true event changes without reviving A-to-B-to-A identity", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const eventA = Date.UTC(2026, 8, 7, 3);
      const eventB = Date.UTC(2026, 8, 8, 3);
      const run = (eventStartEpochMs: number) =>
        runService<AutonomousSweepResult>(
          (service) => service.sweepAutoCheckin(chapterStart - scheduledHourMillis),
          {
            conversations: [conversation("conversation-main", "main")],
            enqueuer,
            eventStartEpochMs,
            firstEventHour: 49,
            scheduleTimeReference: {
              kind: "chapter-start",
              instantEpochMs: chapterStart,
              hour: 49,
            },
          },
        );

      yield* run(eventA);
      yield* run(eventB);
      yield* run(eventA);

      expect(calls).toHaveLength(3);
      expect(calls[0]?.input.hour).toBe(97);
      expect(calls[1]?.input.hour).toBe(73);
      expect(calls[2]?.input.hour).toBe(97);
      expect(calls[0]?.invocationId).not.toBe(calls[1]?.invocationId);
      expect(calls[0]?.invocationId).toBe(calls[2]?.invocationId);
    }),
  );

  it.effect("does not admit or deliver a duplicate across a reference-only transition", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      const admitted = new Set<string>();
      const delivered = new Set<string>();
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
            if (admitted.has(request.invocationId)) return;
            admitted.add(request.invocationId);
            delivered.add(request.invocationId);
          }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const options = {
        conversations: [conversation("conversation-main", "main")],
        enqueuer,
        eventStartEpochMs: chapterStart,
      } as const;

      yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(Date.UTC(2026, 8, 10, 11)),
        { ...options, firstEventHour: 49 },
      );
      yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(Date.UTC(2026, 8, 10, 11)),
        {
          ...options,
          scheduleTimeReference: {
            kind: "chapter-start",
            instantEpochMs: chapterStart,
            hour: 49,
          },
        },
      );

      expect(calls).toHaveLength(2);
      expect(calls[0]?.invocationId).toBe(calls[1]?.invocationId);
      expect(admitted).toHaveLength(1);
      expect(delivered).toHaveLength(1);
    }),
  );

  it.effect("skips both autonomous sweeps when legacy timing cannot be resolved", () =>
    Effect.gen(function* () {
      let checkinCalls = 0;
      let cleanupCalls = 0;
      const enqueuer = {
        enqueueCheckinsOpen: () => Effect.sync(() => (checkinCalls += 1)),
        enqueueMembersKick: () => Effect.sync(() => (cleanupCalls += 1)),
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const target = Date.UTC(2026, 8, 10, 12);

      const result = yield* runService<[AutonomousSweepResult, AutonomousSweepResult]>(
        (service) =>
          Effect.all([
            service.sweepAutoCheckin(target - scheduledHourMillis),
            service.sweepAutoRoleCleanup(target),
          ]),
        {
          conversations: [conversation("conversation-main", "main", "role-1")],
          enqueuer,
        },
      );

      expect(result.map(({ acceptedInvocationCount }) => acceptedInvocationCount)).toEqual([0, 0]);
      expect(checkinCalls).toBe(0);
      expect(cleanupCalls).toBe(0);
    }),
  );

  it.effect("uses stable per-target identities when the same sweep fires twice", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const bucket = Date.UTC(2026, 3, 1, 13);
      const conversations = [
        conversation("conversation-main", "main"),
        conversation("conversation-main-duplicate", "main"),
        conversation("conversation-side", "side"),
        conversation("conversation-unnamed", null),
        conversation("conversation-not-running", "not-running", null, false),
      ];

      const first = yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(bucket),
        {
          conversations,
          enqueuer,
          firstEventHour: 1,
        },
      );
      const firstIds = calls.map(({ invocationId }) => invocationId);
      const second = yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(bucket),
        {
          conversations,
          enqueuer,
          firstEventHour: 1,
        },
      );
      const secondIds = calls.slice(firstIds.length).map(({ invocationId }) => invocationId);

      expect(first.acceptedInvocationCount).toBe(2);
      expect(second.acceptedInvocationCount).toBe(2);
      expect([...secondIds].sort()).toEqual([...firstIds].sort());
      expect(
        calls
          .map(({ input }) => input)
          .sort((left, right) =>
            (left.conversationName ?? "").localeCompare(right.conversationName ?? ""),
          ),
      ).toEqual([
        {
          admittedTarget: legacyTarget,
          workspaceId: "workspace-1",
          conversationName: "main",
          hour: 3,
        },
        {
          admittedTarget: legacyTarget,
          workspaceId: "workspace-1",
          conversationName: "main",
          hour: 3,
        },
        {
          admittedTarget: legacyTarget,
          workspaceId: "workspace-1",
          conversationName: "side",
          hour: 3,
        },
        {
          admittedTarget: legacyTarget,
          workspaceId: "workspace-1",
          conversationName: "side",
          hour: 3,
        },
      ]);
    }),
  );

  it.effect("accepts only managed running conversations for role cleanup", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueMembersKick"]>[0]> = [];
      const enqueuer = {
        enqueueCheckinsOpen: () => Effect.void,
        enqueueMembersKick: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
      } as typeof AutonomousWorkflowEnqueuer.Service;

      const result = yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoRoleCleanup(Date.UTC(2026, 3, 1, 13)),
        {
          conversations: [
            conversation("conversation-managed", "main", "role-1"),
            conversation("conversation-no-role", "side"),
            conversation("conversation-no-name", null, "role-2"),
            conversation("conversation-not-running", "not-running", "role-3", false),
          ],
          enqueuer,
          firstEventHour: 1,
        },
      );

      expect(result.acceptedInvocationCount).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        acceptedAt: Date.UTC(2026, 3, 1, 13),
        input: {
          workspaceId,
          admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "legacy" } },
          conversationId: "conversation-managed",
          hour: 2,
        },
        principal: {
          kind: "service",
          serviceId: "auto-role-cleanup",
          oauthClientId: "sheet-auto-role-cleanup",
        },
      });
    }),
  );

  it.effect("keeps role cleanup on the event-wide hour for a chapter reference", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueMembersKick"]>[0]> = [];
      const enqueuer = {
        enqueueCheckinsOpen: () => Effect.void,
        enqueueMembersKick: (request: (typeof calls)[number]) =>
          Effect.sync(() => {
            calls.push(request);
          }),
      } as typeof AutonomousWorkflowEnqueuer.Service;
      const chapterStart = Date.UTC(2026, 8, 9, 3);
      const target = Date.UTC(2026, 8, 10, 12);

      yield* runService<AutonomousSweepResult>((service) => service.sweepAutoRoleCleanup(target), {
        conversations: [conversation("conversation-managed", "main", "role-1")],
        enqueuer,
        eventStartEpochMs: chapterStart,
        firstEventHour: 49,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0]?.input).toMatchObject({
        workspaceId,
        conversationId: "conversation-managed",
        hour: 82,
      });
    }),
  );

  it.effect("continues check-in sweeps after workspace and target failures", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueCheckinsOpen"]>[0]> =
        [];
      const enqueuer = {
        enqueueCheckinsOpen: (request: (typeof calls)[number]) =>
          request.input.conversationName === "failed"
            ? Effect.fail(new Error("target acceptance failed"))
            : Effect.sync(() => {
                calls.push(request);
              }),
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;

      const result = yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(Date.UTC(2026, 3, 1, 13)),
        {
          conversations: [
            conversation("conversation-failed", "failed"),
            conversation("conversation-ok", "ok"),
            conversation("conversation-invalid-workspace", "invalid-workspace", null, true, " "),
          ],
          enqueuer,
          firstEventHour: 1,
          workspaces: [
            workspace("workspace-no-sheet", null),
            workspace(" "),
            workspace("workspace-1"),
          ],
        },
      );

      expect(result.acceptedInvocationCount).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.input.conversationName).toBe("ok");
    }),
  );

  it.effect("propagates check-in sweep interruptions", () =>
    Effect.gen(function* () {
      const enqueuer = {
        enqueueCheckinsOpen: () => Effect.interrupt,
        enqueueMembersKick: () => Effect.void,
      } as typeof AutonomousWorkflowEnqueuer.Service;

      const exit = yield* Effect.exit(
        runService<AutonomousSweepResult>(
          (service) => service.sweepAutoCheckin(Date.UTC(2026, 3, 1, 13)),
          {
            conversations: [conversation("conversation-interrupted", "interrupted")],
            enqueuer,
            firstEventHour: 1,
          },
        ),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Cause.hasInterrupts(exit.cause)).toBe(true);
      }
    }),
  );

  it.effect("continues role-cleanup sweeps after workspace and target failures", () =>
    Effect.gen(function* () {
      const calls: Array<Parameters<AutonomousWorkflowEnqueuerShape["enqueueMembersKick"]>[0]> = [];
      const enqueuer = {
        enqueueCheckinsOpen: () => Effect.void,
        enqueueMembersKick: (request: (typeof calls)[number]) =>
          request.input.conversationId === "conversation-failed"
            ? Effect.fail(new Error("target acceptance failed"))
            : Effect.sync(() => {
                calls.push(request);
              }),
      } as typeof AutonomousWorkflowEnqueuer.Service;

      const result = yield* runService<AutonomousSweepResult>(
        (service) => service.sweepAutoRoleCleanup(Date.UTC(2026, 3, 1, 13)),
        {
          conversations: [
            conversation("conversation-failed", "failed", "role-1"),
            conversation("conversation-ok", "ok", "role-2"),
          ],
          enqueuer,
          firstEventHour: 1,
          workspaces: [workspace(" "), workspace("workspace-1")],
        },
      );

      expect(result.acceptedInvocationCount).toBe(1);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.input.conversationId).toBe("conversation-ok");
    }),
  );

  it.live("retries an ambiguous contract acceptance with the same run payload", () =>
    Effect.gen(function* () {
      let attempts = 0;
      let acceptedInput: unknown;

      const store = {
        enqueue: (input: { readonly runId: string; readonly payload: unknown }) =>
          Effect.suspend(() => {
            attempts += 1;
            if (attempts === 1) {
              return Effect.fail(
                new SqlError.SqlError({
                  reason: new SqlError.ConnectionError({
                    cause: new Error("ambiguous acceptance"),
                  }),
                }),
              );
            }
            acceptedInput = input;
            return Effect.succeed({ runId: input.runId, executionId: "execution-1" });
          }),
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof WorkflowStore.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

      const authorization = {
        authorize: () => Effect.void,
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof ReadOnlyWorkflowAuthorization.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const enqueuer = yield* AutonomousWorkflowEnqueuer.make.pipe(
        Effect.provideService(WorkflowStore, store),
        Effect.provideService(ReadOnlyWorkflowAuthorization, authorization),
      );
      const principal = Schema.decodeUnknownSync(ServicePrincipal)({
        kind: "service",
        serviceId: "auto-checkin",
        oauthClientId: "sheet-auto-checkin",
      });
      const invocationId = makeCheckinsOpenAutonomousInvocationId({
        workspaceId: "workspace-1",
        eventStartEpochMs: Date.UTC(2026, 3, 1, 12),
        scheduledHourBucketEpochMs: Date.UTC(2026, 3, 1, 13),
        hour: 3,
        conversationName: "main",
      });

      yield* enqueuer.enqueueCheckinsOpen({
        invocationId,
        input: {
          workspaceId,
          conversationName: "main",
          hour: 3,
        } satisfies typeof CheckinsOpen.input.Type,
        principal,
      });

      expect(attempts).toBe(2);
      expect(acceptedInput).toMatchObject({
        runId: invocationId,
        payload: { invocationId },
      });
    }),
  );

  it.live("reconciles a committed acceptance after a unique violation", () =>
    Effect.gen(function* () {
      let getRunCalls = 0;
      const principal = Schema.decodeUnknownSync(ServicePrincipal)({
        kind: "service",
        serviceId: "auto-checkin",
        oauthClientId: "sheet-auto-checkin",
      });
      const invocationId = makeCheckinsOpenAutonomousInvocationId({
        workspaceId: "workspace-1",
        eventStartEpochMs: Date.UTC(2026, 3, 1, 12),
        scheduledHourBucketEpochMs: Date.UTC(2026, 3, 1, 13),
        hour: 3,
        conversationName: "main",
      });
      const input = {
        workspaceId,
        conversationName: "main",
        hour: 3,
      } satisfies typeof CheckinsOpen.input.Type;
      const executionId = yield* CheckinsOpenWorkflow.executionId({
        invocationId,
        input,
        principal,
      });

      const store = {
        enqueue: () =>
          Effect.fail(
            new SqlError.SqlError({
              reason: new SqlError.UniqueViolation({
                cause: new Error("ambiguous committed acceptance"),
                constraint: "workflow_run_run_id_pk",
              }),
            }),
          ),
        getRun: (runId: string) =>
          Effect.sync(() => {
            getRunCalls += 1;
            return {
              runId,
              workflowName: CheckinsOpenWorkflow.name,
              definitionVersion: checkinSheetWorkflowDefinitionVersion,
              executionId,
              status: "pending" as const,
              result: null,
              error: null,
              updatedAt: new Date(0),
            };
          }),
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof WorkflowStore.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

      const authorization = {
        authorize: () => Effect.void,
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof ReadOnlyWorkflowAuthorization.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const enqueuer = yield* AutonomousWorkflowEnqueuer.make.pipe(
        Effect.provideService(WorkflowStore, {
          ...store,
          getRunForEnqueueReplay: ({ runId }) => store.getRun(runId),
        }),
        Effect.provideService(ReadOnlyWorkflowAuthorization, authorization),
      );

      yield* enqueuer.enqueueCheckinsOpen({ invocationId, input, principal });

      expect(getRunCalls).toBe(1);
    }),
  );

  it.live("does not retry deterministic workflow acceptance failures", () =>
    Effect.gen(function* () {
      let attempts = 0;

      const store = {
        enqueue: () =>
          Effect.suspend(() => {
            attempts += 1;
            return Effect.fail(
              new SqlError.SqlError({
                reason: new SqlError.UniqueViolation({
                  cause: new Error("duplicate workflow"),
                  constraint: "workflow_run_workflow_idempotency_idx",
                }),
              }),
            );
          }),
        getRun: () => Effect.succeed(undefined),
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof WorkflowStore.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

      const authorization = {
        authorize: () => Effect.void,
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as typeof ReadOnlyWorkflowAuthorization.Service /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const enqueuer = yield* AutonomousWorkflowEnqueuer.make.pipe(
        Effect.provideService(WorkflowStore, store),
        Effect.provideService(ReadOnlyWorkflowAuthorization, authorization),
      );
      const principal = Schema.decodeUnknownSync(ServicePrincipal)({
        kind: "service",
        serviceId: "auto-checkin",
        oauthClientId: "sheet-auto-checkin",
      });
      const invocationId = makeCheckinsOpenAutonomousInvocationId({
        workspaceId: "workspace-1",
        eventStartEpochMs: Date.UTC(2026, 3, 1, 12),
        scheduledHourBucketEpochMs: Date.UTC(2026, 3, 1, 13),
        hour: 3,
        conversationName: "main",
      });

      const exit = yield* Effect.exit(
        enqueuer.enqueueCheckinsOpen({
          invocationId,
          input: {
            workspaceId,
            conversationName: "main",
            hour: 3,
          } satisfies typeof CheckinsOpen.input.Type,
          principal,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(attempts).toBe(1);
    }),
  );
});

type AcceptedInput = Parameters<typeof WorkflowStore.Service.enqueue>[0];
const replayFixture = Effect.gen(function* () {
  const attempts: AcceptedInput[] = [];
  const lookups: AcceptedInput[] = [];
  const events: string[] = [];
  const conflict = new SqlError.SqlError({
    reason: new SqlError.UniqueViolation({
      cause: new Error("duplicate"),
      constraint: "workflow_run_run_id_pk",
    }),
  });
  const state = { mode: "exact", commands: 0, loose: 0 };
  let accepted: AcceptedInput | undefined;
  const row = () =>
    accepted && {
      runId: accepted.runId,
      workflowName: accepted.workflowName,
      definitionVersion: accepted.definitionVersion,
      executionId: accepted.executionId,
      status: "pending" as const,
      result: null,
      error: null,
      updatedAt: new Date(0),
    };
  const unused = () => Effect.die("unexpected store operation");
  const store: typeof WorkflowStore.Service = {
    enqueue: (request) =>
      Effect.suspend(() => {
        events.push("enqueue");
        attempts.push(structuredClone(request));
        if (accepted) return Effect.fail(conflict);
        accepted = structuredClone(request);
        state.commands++;
        if (state.mode === "lost") return Effect.fail(conflict);
        return Effect.succeed({
          runId: request.runId,
          executionId: request.executionId,
          createdAt: new Date(0),
        });
      }),
    getRun: () =>
      Effect.sync(() => {
        state.loose++;
        return row();
      }),
    getRunForEnqueueReplay: (request) =>
      Effect.suspend(() => {
        events.push("exact");
        lookups.push(structuredClone(request));
        if (state.mode === "interrupt") return Effect.interrupt;
        if (state.mode === "error")
          return Effect.fail(
            new SqlError.SqlError({
              reason: new SqlError.UnknownError({ cause: new Error("private-marker") }),
            }),
          );
        const result = row();
        if (!result || state.mode === "missing" || !Equal.equals(request, accepted))
          return Effect.succeed(undefined);
        return Effect.succeed(state.mode === "foreign" ? { ...result, runId: "other" } : result);
      }),
    enqueueCommand: unused,
    claim: unused,
    getRunForReconciliation: unused,
    getRunForCurrentCancellationAcknowledgement: unused,
    hasCancellationRequest: unused,
    beginClaimedStart: unused,
    suppressUnclaimedStart: unused,
    suppressClaimedStart: unused,
    markAcceptedStart: unused,
    listRuns: unused,
    getRunForOwner: unused,
    listRunsForOwner: unused,
    markCommandDelivered: unused,
    retryCommand: unused,
    failCommand: unused,
    markRun: unused,
    markRunFromReconciliation: unused,
    markRunBeforeDeadline: unused,
  };
  const enqueuer = yield* AutonomousWorkflowEnqueuer.make.pipe(
    Effect.provideService(WorkflowStore, store),
    Effect.provideService(ReadOnlyWorkflowAuthorization, {
      authorize: () =>
        Effect.sync(() => {
          events.push("authorize");
        }),
      authorizeSlotOpen: unused,
      authorizeCheckinRespond: unused,
      authorizeRoomOrdersNavigate: unused,
      authorizeRoomOrdersPinTentative: unused,
      authorizeRoomOrdersSend: unused,
      workspaceCapabilities: unused,
    }),
  );
  return { state, attempts, events, lookups, enqueuer, conflict };
});
it.effect("does not count a conflicting member target under an accepted sweep identity", () =>
  Effect.gen(function* () {
    const f = yield* replayFixture;
    const sweep = (sheet: string) =>
      runService<AutonomousSweepResult>(
        (service) => service.sweepAutoRoleCleanup(Date.UTC(2026, 3, 1, 13)),
        {
          workspaces: [workspace("workspace-1", sheet)],
          conversations: [conversation("managed", "main", "role")],
          enqueuer: f.enqueuer,
          firstEventHour: 1,
        },
      );
    expect((yield* sweep("sheet-1")).acceptedInvocationCount).toBe(1);
    expect((yield* sweep("sheet-1")).acceptedInvocationCount).toBe(1);
    const changed = yield* sweep("sheet-2");
    expect(f.attempts).toHaveLength(3);
    expect(f.attempts[0]?.payload).toMatchObject({
      input: { admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "legacy" } } },
    });
    expect(f.attempts[2]?.payload).toMatchObject({
      input: { admittedTarget: { spreadsheetId: "sheet-2" } },
    });
    expect(f.attempts[2]?.executionId).toBe(f.attempts[0]?.executionId);
    expect(f.attempts[2]?.runId).toBe(f.attempts[0]?.runId);
    expect(f.state.commands).toBe(1);
    expect(changed.acceptedInvocationCount).toBe(0);
    expect(f.state.loose).toBe(0);
    expect(f.lookups).toEqual(f.attempts.slice(1));
  }),
);

const memberRequest = (revisionId?: string) => {
  const acceptedAt = Date.UTC(2026, 3, 1, 13);
  const conversationId = "managed";
  return {
    invocationId: makeMemberKickAutonomousInvocationId(
      acceptedAt,
      "discord-main",
      workspaceId,
      conversationId,
      2,
    ),
    acceptedAt,
    principal: Schema.decodeUnknownSync(ServicePrincipal)({
      kind: "service",
      serviceId: "auto-role-cleanup",
      oauthClientId: "sheet-auto-role-cleanup",
    }),
    input: Schema.decodeUnknownSync(MembersKick.input)({
      workspaceId,
      conversationId,
      hour: 2,
      ...(revisionId
        ? { admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "owned", revisionId } } }
        : {}),
    }),
  };
};
it.effect("rejects different member evidence and accepts exact retries after a lost reply", () =>
  Effect.gen(function* () {
    const f = yield* replayFixture;
    const request = memberRequest("rev-1");
    f.state.mode = "lost";
    yield* f.enqueuer.enqueueMembersKick(request);
    expect(f.events).toEqual(["authorize", "enqueue", "exact"]);
    expect(f.lookups[0]).toEqual(f.attempts[0]);
    expect(f.lookups[0]?.payload).toMatchObject({
      input: {
        admittedTarget: {
          spreadsheetId: "sheet-1",
          source: { kind: "owned", revisionId: "rev-1" },
        },
      },
    });
    for (const other of [
      memberRequest("rev-2"),
      memberRequest(),
      {
        ...request,
        principal: Schema.decodeUnknownSync(ServicePrincipal)({
          ...request.principal,
          oauthClientId: "another",
        }),
      },
      {
        ...request,
        input: { ...request.input, workspaceId: Schema.decodeUnknownSync(WorkspaceId)("other") },
      },
    ]) {
      expect(yield* Effect.flip(f.enqueuer.enqueueMembersKick(other))).toBe(f.conflict);
    }
    yield* f.enqueuer.enqueueMembersKick(request);
    expect(f.state.commands).toBe(1);
    expect(f.state.loose).toBe(0);
    expect(f.attempts).toHaveLength(6);
    expect(f.lookups).toEqual(f.attempts);
  }),
);
it.effect("does not upgrade unbound member jobs or accept unreadable replay evidence", () =>
  Effect.gen(function* () {
    const f = yield* replayFixture;
    const old = memberRequest();
    yield* f.enqueuer.enqueueMembersKick(old);
    yield* f.enqueuer.enqueueMembersKick(old);
    expect(yield* Effect.flip(f.enqueuer.enqueueMembersKick(memberRequest("rev-1")))).toBe(
      f.conflict,
    );
    for (const mode of ["foreign", "missing", "error"]) {
      f.state.mode = mode;
      const failure = yield* Effect.flip(f.enqueuer.enqueueMembersKick(old));
      expect(failure).toBe(f.conflict);
      expect(Cause.pretty(Cause.fail(failure))).not.toContain("private-marker");
    }
    f.state.mode = "interrupt";
    const exit = yield* Effect.exit(f.enqueuer.enqueueMembersKick(old));
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.attempts).toHaveLength(7);
    expect(f.lookups).toHaveLength(6);
    expect(f.state.commands).toBe(1);
    expect(f.state.loose).toBe(0);
  }),
);

it.effect("keeps one automatic check-in binding per sweep slot", () =>
  Effect.gen(function* () {
    const f = yield* replayFixture;
    const sweep = (sheet: string) =>
      runService<AutonomousSweepResult>(
        (service) => service.sweepAutoCheckin(Date.UTC(2026, 3, 1, 13)),
        {
          workspaces: [workspace("workspace-1", sheet)],
          conversations: [conversation("managed", "main", "role")],
          enqueuer: f.enqueuer,
          firstEventHour: 1,
        },
      );
    expect((yield* sweep("sheet-1")).acceptedInvocationCount).toBe(1);
    const results = yield* Effect.all([sweep("sheet-1"), sweep("sheet-2")], { concurrency: 2 });
    expect(results.map((r) => r.acceptedInvocationCount)).toEqual([1, 0]);
    expect(f.state.commands).toBe(1);
    expect(f.state.loose).toBe(0);
    expect(new Set(f.attempts.map((a) => a.runId)).size).toBe(1);
    expect(f.attempts[0]?.payload).toMatchObject({
      input: { admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "legacy" } } },
    });
  }),
);

it.effect("rejects a changed owned revision and cannot upgrade an unbound check-in", () =>
  Effect.gen(function* () {
    const f = yield* replayFixture;
    const request = memberRequest();
    const send = (revisionId?: string) =>
      f.enqueuer.enqueueCheckinsOpen({
        invocationId: makeCheckinsOpenAutonomousInvocationId({
          workspaceId,
          eventStartEpochMs: 0,
          scheduledHourBucketEpochMs: scheduledHourMillis,
          hour: 2,
          conversationName: "main",
        }),
        principal: Schema.decodeUnknownSync(ServicePrincipal)({
          ...request.principal,
          serviceId: "auto-checkin",
          oauthClientId: "sheet-auto-checkin",
        }),
        input: Schema.decodeUnknownSync(CheckinsOpen.input)({
          workspaceId,
          conversationName: "main",
          hour: 2,
          ...(revisionId
            ? {
                admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "owned", revisionId } },
              }
            : {}),
        }),
      });
    f.state.mode = "lost";
    yield* send("rev-1");
    yield* send("rev-1");
    expect(yield* Effect.isFailure(send("rev-2"))).toBe(true);
    expect(yield* Effect.isFailure(send())).toBe(true);
    expect(f.state.commands).toBe(1);
    expect(f.state.loose).toBe(0);
  }),
);

const eventStart = Date.UTC(2026, 3, 1, 12);
const roundTripFixture = (owned: boolean) => {
  const base = makeTrustedSheetPersistenceMock();
  const row = { ...workspace(workspaceId), announcementConversationId: null };
  const timing = {
    scheduleTimeReference: { kind: "event-start", instantEpochMs: eventStart, hour: 1 },
    scheduleTimeReferenceBaselineDigest: "baseline-a",
  };
  let version = 1;
  const source = () =>
    owned
      ? { kind: "owned", revisionId: "revision-" + version, ...timing }
      : {
          kind: "legacy",
          binding: {
            status: "bound",
            expectedTitle: "Schedule",
            layoutVersion: "v2",
            sheetId: version,
            spreadsheetId: "sheet-1",
            ...timing,
          },
        };
  const column = (startColumn: number) => ({
    sheetId: 0,
    startRow: 0,
    endRow: "sheet-end",
    startColumn,
    endColumn: startColumn + 1,
  });
  const persistence: TrustedSheetPersistence["Service"] = {
    ...base,
    workspaces: {
      ...base.workspaces,
      getAutoCheckinWorkspaces: () => Effect.succeed([row]),
      getWorkspaceConfigByWorkspaceId: () => Effect.succeed(Option.some(row)),
      getWorkspaceConversations: () => Effect.succeed([conversation("running", "main")]),
    },
    checkinMessages: {
      ...base.checkinMessages,
      getMessageSet: () =>
        Effect.succeed(
          Option.some({
            ...row,
            eventStartEpochMs: eventStart,
            messageSetGeneration: 1,
            updatedBy: "fixture",
          }),
        ),
    },
    sheetConfiguration: {
      ...base.sheetConfiguration,
      getSheetConfiguration: () =>
        Effect.succeed(
          Option.some({
            ...row,
            source: source(),
            activeRevisionId: owned ? "revision-" + version : null,
            legacyBinding: null,
            draftVersion: 1,
            baseRevisionId: null,
            baselineDigest: null,
            draft: null,
            diagnostics: [],
            updatedBy: null,
          }),
        ),
      getSheetConfigurationRevisionById: ({ revisionId }) =>
        Effect.succeed(
          Option.some({
            ...row,
            revisionId,
            spreadsheetId: "sheet-1",
            createdBy: "fixture",
            configuration: {
              schemaVersion: 1,
              spreadsheetId: "sheet-1",
              users: { userIds: column(0), userSheetNames: column(1) },
              teams: [],
              event: { startTimeEpochMs: eventStart },
              schedules: [],
              runners: [],
            },
          }),
        ),
    },
  };
  const reads: string[] = [];
  const unused = () => Effect.die("unexpected provider call");
  const data = makeSheetDataProvider(
    persistence,
    {
      loadCheckin: (sheet) =>
        Effect.sync(() => {
          reads.push(sheet);
          const fills = Array.from({ length: 5 }, (_, i) => ({
            accountId: String(i + 1),
            name: "player-" + i,
          }));
          return {
            eventStartEpochMs: eventStart,
            schedules: [{ hour: 3, fills, monitor: null, overfillCount: 0 }],
          };
        }),
      loadLegacyScheduleTimeReference: unused,
      loadRoomOrder: unused,
    },
    { load: unused, loadAll: unused },
    "discord-main",
  );
  const operations = Effect.service(CheckinsOpenWorkflowOperations).pipe(
    Effect.provide(checkinsOpenWorkflowOperationsLayer),
    Effect.provide(TrustedSheetPersistence.testLayer(persistence)),
    Effect.provide(SheetDataProvider.testLayer(data)),
    Effect.provide(
      SheetBotDeliveryClient.testLayer({
        get: () => {
          throw new Error("unexpected delivery");
        },
      }),
    ),
    Effect.provide(ReadOnlyWorkflowAuthorization.testLayer(makeRecordingWorkflowAuthorization([]))),
    Effect.provide(configLayer),
  );
  return {
    persistence,
    source,
    reads,
    operations,
    select: (n: number) => {
      version = n;
    },
  };
};
const jsonCopy = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
for (const owned of [true, false])
  it.effect(
    "round trips scheduled check-in through both actions: " + (owned ? "owned" : "legacy"),
    () =>
      Effect.gen(function* () {
        const f = roundTripFixture(owned);
        const store = yield* replayFixture;
        const sweep = AutonomousTriggerService.make.pipe(
          Effect.flatMap((s) => s.sweepAutoCheckin(eventStart + scheduledHourMillis)),
          Effect.provideService(TrustedSheetPersistence, f.persistence),
          Effect.provideService(AutonomousTriggerProvider, makeProvider(eventStart, 1)),
          Effect.provideService(AutonomousWorkflowEnqueuer, store.enqueuer),
          Effect.provide(configLayer),
        );
        expect((yield* sweep).acceptedInvocationCount).toBe(1);
        const start = store.attempts[0];
        if (!start) return yield* Effect.die("missing command");
        const replay = Schema.decodeUnknownSync(CheckinsOpenWorkflow.payloadSchema)(
          jsonCopy(start.payload),
        );
        const execution = Schema.decodeUnknownSync(CheckinsOpenExecution)(jsonCopy(replay));
        expect(execution.input.admittedTarget).toEqual({
          spreadsheetId: "sheet-1",
          source: f.source(),
        });
        expect(execution.invocationId).toBe(start.runId);
        expect(yield* CheckinsOpenWorkflow.executionId(execution)).toBe(start.executionId);
        expect((yield* sweep).acceptedInvocationCount).toBe(1);
        expect(store.lookups[0]?.payload).toEqual(jsonCopy(start.payload));
        const operations = yield* f.operations;
        f.select(2);
        expect((yield* sweep).acceptedInvocationCount).toBe(0);
        expect(store.state.commands).toBe(1);
        expect(yield* Effect.isFailure(operations.resolve(execution))).toBe(true);
        expect(f.reads).toEqual([]);
        f.select(1);
        const context = yield* operations.resolve(execution);
        const next = Schema.decodeUnknownSync(CheckinsOpenResolvedExecution)(
          jsonCopy({ ...execution, context }),
        );
        expect(next.input.admittedTarget).toEqual(execution.input.admittedTarget);
        expect(next.context.generated.fillCount).toBe(5);
        f.select(2);
        const key = makeCheckinsOpenDeliveryKey(
          execution.invocationId,
          "deliver-tentative-room-order",
        );
        const failure = yield* Effect.flip(
          operations.deliverTentativeRoomOrder(next, key, key, key),
        );
        expect(failure).toMatchObject({ code: "ProviderRejected" });
        expect(f.reads).toEqual(["sheet-1"]);
        const historical = Schema.decodeUnknownSync(CheckinsOpenExecution)(
          jsonCopy({ ...execution, input: { workspaceId, conversationName: "main", hour: 3 } }),
        );
        expect(historical.input.admittedTarget).toBeUndefined();
        const interactive = Schema.decodeUnknownSync(CheckinsOpenExecution)(
          jsonCopy({
            invocationId: execution.invocationId,
            principal: {
              kind: "user",
              userId: "user-1",
              discordAccount: { accountId: "discord-user-1" },
            },
            input: { workspaceId, conversationId: "running", responseReference: "manual" },
          }),
        );
        expect(interactive.input.admittedTarget).toBeUndefined();
        expect(interactive.input.responseReference).toBe("manual");
      }),
  );
