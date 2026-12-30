import type { sheets_v4 } from "@googleapis/sheets";
import { describe, expect, it } from "@effect/vitest";
import { TestClock } from "effect/testing";
import { Cause, Clock, ConfigProvider, Effect, Exit, Fiber, Option, Ref, Schema } from "effect";
import {
  ResponseReference,
  type SheetBotHttpClient,
  type RespondReceipt,
  type SetMemberRoleReceipt,
  workspaceRefFrom,
} from "sheet-bot-api";
import { WorkflowInvocationUnauthorized } from "effect-zero-workflow/contract/transport";
import { EffectivePrincipal } from "sheet-auth/identity";
import {
  SpreadsheetId,
  makeMemberKickRemovalDeliveryKey,
  MembersKick,
} from "sheet-workflow-contracts";
import {
  TrustedSheetPersistence,
  type TrustedSheetPersistenceShape,
} from "sheet-zero-server/persistence";
import { SheetBotCacheClient } from "@/services/sheetBotCacheClient";
import { SheetBotDeliveryClient } from "@/services/sheetBotDeliveryClient";
import { makeTrustedSheetPersistenceMock } from "@/services/testHelpers";
import { preserveInteractiveDeclaredFailure } from "../shared/interactive";
import { ReadOnlyWorkflowAuthorization } from "../readOnly/authorization";
import { workflowTestInvocationId as invocationId } from "../shared/testHelpers";
import { makeMembersKickSerializedWorkflowBody, makeMembersKickWorkflowBody } from "./definition";
import {
  makeMemberKickAutonomousInvocationId,
  makeMemberKickResponseDeliveryKey,
  makeMemberKickSerializationKey,
  makeMemberKickUserInvocationId,
} from "./keys";
import {
  deriveMemberKickHour,
  memberKickWorkflowOperationsLayer,
  validateMemberKickInput,
} from "./operations";
import { makeMemberKickProvider, MemberKickProvider } from "./provider";
import { MemberKickExecution, MemberKickResolvedExecution } from "./schema";
import { MemberKickWorkflowOperations } from "./service";

const client = { platform: "discord" as const, clientId: "discord-main" };
const responseReference = Schema.decodeUnknownSync(ResponseReference)("response-1");
const userPrincipal = Schema.decodeUnknownSync(EffectivePrincipal)({
  kind: "user",
  userId: "user-1",
  discordAccount: { accountId: "discord-user-1" },
});
const input = Schema.decodeUnknownSync(MembersKick.input)({
  workspaceId: "workspace-1",
  responseReference,
  conversationId: "conversation-1",
});
const execution = Schema.decodeUnknownSync(MemberKickResolvedExecution)({
  invocationId,
  input,
  principal: userPrincipal,
  acceptedAt: Date.UTC(2026, 0, 1, 10, 20),
  context: {
    clientPlatform: client.platform,
    clientId: client.clientId,
    workspaceId: input.workspaceId,
    spreadsheetId: "sheet-1",
    source: { kind: "legacy", revisionId: null },
    runningConversationId: "conversation-1",
    conversationName: "alpha",
    roleId: "cleanup-role",
    acceptedAt: Date.UTC(2026, 0, 1, 10, 20),
    hour: 3,
    status: "ready",
    principalKind: "user",
  },
});
const approved = (memberIds: string[], scheduledMemberIds: string[] = []) => ({
  ...execution,
  input: {
    ...input,
    hour: 3,
    reviewed: { room: "alpha", hour: 3, roleId: "cleanup-role", memberIds, scheduledMemberIds },
  },
});
const unresolvedExecution = Schema.decodeUnknownSync(MemberKickExecution)({
  invocationId,
  input,
  principal: userPrincipal,
  acceptedAt: Date.UTC(2026, 0, 1, 10, 20),
});

const removalReceipt = (memberId: string): SetMemberRoleReceipt => ({
  deliveryKey: makeMemberKickRemovalDeliveryKey(invocationId, memberId),
  operation: "setMemberRole",
  target: {
    _tag: "MemberRole",
    workspace: workspaceRefFrom(client, input.workspaceId),
    userId: memberId,
    roleId: "cleanup-role",
  },
});

const responseReceipt: RespondReceipt = {
  deliveryKey: makeMemberKickResponseDeliveryKey(invocationId),
  operation: "respond",
  target: { _tag: "Response", responseReference },
};

const expectFailure = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error("Expected member cleanup to fail");
  return Option.getOrThrow(Cause.findErrorOption(exit.cause));
};

type SourceFixture = {
  sheet?: string;
  deleted?: boolean;
  missing?: boolean;
  revision?: string;
  tab?: number;
  foreign?: boolean;
  onPage?: () => void;
  onSchedule?: () => void;
};
const makeResolutionOperations = (
  currentRoom = {
    roleId: "cleanup-role",
    name: "alpha",
    running: true,
    conversationId: "conversation-1",
  },
  deliveries: unknown[] = [],
  roleHolders = ["member-a"],
  schedule = { scheduleFound: true, scheduledMemberIds: Array<string>() },
  loseResponse = false,
  authorized = () => true,
  source: SourceFixture = {},
) => {
  const basePersistence = makeTrustedSheetPersistenceMock();
  const persistence: TrustedSheetPersistenceShape = {
    ...basePersistence,
    sheetConfiguration: {
      ...basePersistence.sheetConfiguration,
      getSheetConfiguration: () =>
        Effect.sync(() => {
          if (source.revision === undefined && source.tab === undefined) return Option.none();
          return Option.some({
            workspaceId: input.workspaceId,
            activeRevisionId: source.revision ?? null,
            source:
              source.revision === undefined
                ? {
                    kind: "legacy",
                    binding: {
                      status: "bound",
                      spreadsheetId: "sheet-1",
                      sheetId: source.tab ?? 0,
                      expectedTitle: "Settings",
                    },
                  }
                : { kind: "owned", revisionId: source.revision },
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
          });
        }),
      getSheetConfigurationRevisionById: ({ revisionId }) =>
        Effect.succeed(
          Option.some({
            workspaceId: source.foreign ? "other" : input.workspaceId,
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
                userIds: {
                  sheetId: 0,
                  startRow: 0,
                  endRow: "sheet-end",
                  startColumn: 0,
                  endColumn: 1,
                },
                userSheetNames: {
                  sheetId: 0,
                  startRow: 0,
                  endRow: "sheet-end",
                  startColumn: 1,
                  endColumn: 2,
                },
              },
              teams: [],
              event: { startTimeEpochMs: 0 },
              schedules: [],
              runners: [],
            },
          }),
        ),
    },
    workspaces: {
      ...basePersistence.workspaces,
      getWorkspaceConversationById: () =>
        Effect.succeed(
          Option.some({
            ...currentRoom,
            workspaceId: input.workspaceId,
            checkinConversationId: null,
            createdAt: 1,
            updatedAt: 2,
            deletedAt: null,
          }),
        ),
      getWorkspaceConversationByName: () =>
        Effect.succeed(
          Option.some({
            workspaceId: input.workspaceId,
            conversationId: "conversation-1",
            name: "alpha",
            running: true,
            roleId: null,
            checkinConversationId: null,
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
          }),
        ),
      getWorkspaceConfigByWorkspaceId: () =>
        source.missing
          ? Effect.succeed(Option.none())
          : Effect.succeed(
              Option.some({
                workspaceId: input.workspaceId,
                sheetId: source.sheet ?? "sheet-1",
                autoCheckin: null,
                monitorConversationId: null,
                announcementConversationId: null,
                createdAt: 1,
                updatedAt: 1,
                deletedAt: source.deleted ? 1 : null,
              }),
            ),
    },
  };
  const authorization: ReadOnlyWorkflowAuthorization["Service"] = {
    authorize: () =>
      authorized()
        ? Effect.void
        : Effect.fail(new WorkflowInvocationUnauthorized({ message: "revoked" })),
    authorizeSlotOpen: () => Effect.die("unused"),
    authorizeCheckinRespond: () => Effect.die("unused"),
    authorizeRoomOrdersNavigate: () => Effect.die("unused"),
    authorizeRoomOrdersPinTentative: () => Effect.die("unused"),
    authorizeRoomOrdersSend: () => Effect.die("unused"),
    workspaceCapabilities: () => Effect.die("unused"),
  };

  const bot =
    {} /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as SheetBotHttpClient /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
  const receipts = new Map<string, SetMemberRoleReceipt>();
  Object.assign(bot, {
    delivery: {
      findMemberRoleReceipt: ({
        payload,
      }: {
        payload: { deliveryKey: string; userId: string };
      }) => {
        if (payload.userId.startsWith("delayed-"))
          return Effect.delay(Effect.succeed(null), "600 millis");
        if (payload.userId === "slow") return Effect.delay(Effect.succeed(null), "800 millis");
        if (payload.userId.startsWith("stalled-")) return Effect.never;
        if (payload.userId === "blocked") return Effect.fail(new Error("unresolved"));
        return Effect.sync(() => receipts.get(payload.deliveryKey) ?? null);
      },
      setMemberRole: ({ payload }: { payload: { userId: string } }) =>
        Effect.suspend(() => {
          deliveries.push(payload);
          const receipt = removalReceipt(payload.userId);
          receipts.set(receipt.deliveryKey, receipt);
          return loseResponse ? Effect.fail(new Error("response lost")) : Effect.succeed(receipt);
        }),
    },
    cache: {
      getMember: ({ params }: { params: { userId: string } }) =>
        Effect.succeed({
          userId: params.userId,
          roleIds: roleHolders.includes(params.userId) ? ["cleanup-role"] : [],
        }),
      listMembers: ({ query }: { query: { cursor?: string; limit: number } }) => {
        source.onPage?.();
        const start = Number(query.cursor ?? 0);
        const end = start + query.limit;
        return Effect.succeed({
          items: roleHolders
            .slice(start, end)
            .map((userId) => ({ userId, roleIds: ["cleanup-role"] })),
          nextCursor: end < roleHolders.length ? String(end) : undefined,
        });
      },
    },
  });
  return MemberKickWorkflowOperations.pipe(
    Effect.provide(memberKickWorkflowOperationsLayer),
    Effect.provideService(TrustedSheetPersistence, persistence),
    Effect.provideService(MemberKickProvider, {
      loadEventStart: () => Effect.succeed(Date.UTC(2026, 0, 1, 8, 30)),
      loadSchedule: () =>
        Effect.sync(() => {
          source.onSchedule?.();
          return { ...schedule, scheduledMemberIds: [...schedule.scheduledMemberIds] };
        }),
    }),
    Effect.provideService(SheetBotCacheClient, { get: () => bot }),
    Effect.provideService(SheetBotDeliveryClient, { get: () => bot }),
    Effect.provideService(ReadOnlyWorkflowAuthorization, authorization),
    Effect.provide(
      ConfigProvider.layer(ConfigProvider.fromUnknown({ SHEET_BOT_CLIENT_ID: client.clientId })),
    ),
  );
};

describe("member cleanup policy", () => {
  it.effect("accepts only the principal-specific wire-v1 input shapes", () =>
    Effect.gen(function* () {
      yield* validateMemberKickInput("user", input);
      yield* validateMemberKickInput(
        "service",
        Schema.decodeUnknownSync(MembersKick.input)({
          workspaceId: "workspace-1",
          conversationId: "conversation-1",
          hour: 3,
        }),
      );

      const invalidUser = yield* Effect.exit(
        validateMemberKickInput(
          "user",
          Schema.decodeUnknownSync(MembersKick.input)({
            workspaceId: "workspace-1",
            responseReference,
            conversationId: "conversation-1",
            conversationName: "alpha",
          }),
        ),
      );
      const invalidService = yield* Effect.exit(
        validateMemberKickInput(
          "service",
          Schema.decodeUnknownSync(MembersKick.input)({
            workspaceId: "workspace-1",
            responseReference,
            conversationId: "conversation-1",
            hour: 3,
          }),
        ),
      );

      expect(Exit.isFailure(invalidUser)).toBe(true);
      expect(Exit.isFailure(invalidService)).toBe(true);
      if (Exit.isFailure(invalidUser)) {
        expect(Option.getOrThrow(Cause.findErrorOption(invalidUser.cause))).toMatchObject({
          _tag: "InvalidRequest",
          code: "InvalidMemberKickPrincipalInput",
        });
      }
    }),
  );

  it.effect("derives the event hour from the durable acceptance time", () =>
    Effect.gen(function* () {
      const eventStart = Date.UTC(2026, 0, 1, 8, 30);
      expect(yield* deriveMemberKickHour(eventStart, Date.UTC(2026, 0, 1, 10, 39))).toBe(2);
      expect(yield* deriveMemberKickHour(eventStart, Date.UTC(2026, 0, 1, 10, 59))).toBe(2);
    }),
  );

  it.effect("preserves the terminal cutoff before conversation resolution", () =>
    Effect.gen(function* () {
      const operations = yield* makeResolutionOperations();
      const terminalExecution = Schema.decodeUnknownSync(MemberKickExecution)({
        ...unresolvedExecution,
        acceptedAt: Date.UTC(2026, 0, 1, 10, 40),
        input: {
          workspaceId: input.workspaceId,
          responseReference,
          conversationName: "alpha",
        },
      });

      expect(yield* operations.resolve(terminalExecution)).toMatchObject({
        runningConversationId: "",
        conversationName: "alpha",
        hour: 0,
        status: "tooEarly",
      });
    }),
  );

  it.effect("derives the canonical hour before returning missing-role", () =>
    Effect.gen(function* () {
      const operations = yield* makeResolutionOperations();
      const nameExecution = Schema.decodeUnknownSync(MemberKickExecution)({
        ...unresolvedExecution,
        input: {
          workspaceId: input.workspaceId,
          responseReference,
          conversationName: "alpha",
        },
      });

      expect(yield* operations.resolve(nameExecution)).toMatchObject({
        spreadsheetId: "sheet-1",
        runningConversationId: "conversation-1",
        conversationName: "alpha",
        roleId: null,
        hour: 2,
        status: "missingRole",
      });
    }),
  );

  it("keeps invocation, action-delivery, and serialization identities stable", () => {
    expect(makeMemberKickUserInvocationId(client.clientId, "interaction-1")).toBe(
      makeMemberKickUserInvocationId(client.clientId, "interaction-1"),
    );
    expect(
      makeMemberKickAutonomousInvocationId(
        Date.UTC(2026, 0, 1, 10, 45),
        client.clientId,
        input.workspaceId,
        "conversation-1",
        3,
      ),
    ).toBe(
      makeMemberKickAutonomousInvocationId(
        Date.UTC(2026, 0, 1, 10, 5),
        client.clientId,
        input.workspaceId,
        "conversation-1",
        3,
      ),
    );
    expect(makeMemberKickRemovalDeliveryKey(invocationId, "member-a")).not.toBe(
      makeMemberKickRemovalDeliveryKey(invocationId, "member-b"),
    );
    expect(
      makeMemberKickSerializationKey(
        client.clientId,
        input.workspaceId,
        "conversation-1",
        3,
        "cleanup-role",
      ),
    ).not.toBe(
      makeMemberKickSerializationKey(
        client.clientId,
        input.workspaceId,
        "conversation-1",
        4,
        "cleanup-role",
      ),
    );
  });
});

describe("member cleanup serialized body", () => {
  it.effect("bypasses entity serialization for terminal resolution contexts", () =>
    Effect.gen(function* () {
      const readyRuns = yield* Ref.make(0);
      const terminalRuns = yield* Ref.make(0);
      const terminalContext = {
        ...execution.context,
        spreadsheetId: null,
        runningConversationId: "",
        conversationName: "alpha",
        roleId: null,
        hour: 0,
        status: "tooEarly" as const,
      };
      const result = yield* makeMembersKickWorkflowBody({
        resolve: () => Effect.succeed(terminalContext),
        runReady: () =>
          Ref.update(readyRuns, (count) => count + 1).pipe(
            Effect.andThen(Effect.die("unexpected ready execution")),
          ),
        runTerminal: ({ context }) =>
          Ref.update(terminalRuns, (count) => count + 1).pipe(
            Effect.as({
              workspaceId: context.workspaceId,
              runningConversationId: context.runningConversationId,
              hour: context.hour,
              roleId: context.roleId,
              removedMemberIds: [],
              status: "tooEarly" as const,
              deliveryReceipts: [],
            }),
          ),
      })(unresolvedExecution);

      expect(result.status).toBe("tooEarly");
      expect(yield* Ref.get(readyRuns)).toBe(0);
      expect(yield* Ref.get(terminalRuns)).toBe(1);
    }),
  );

  it.effect("invalidates a room changed while manual cleanup waits for serialization", () =>
    Effect.gen(function* () {
      const room = {
        roleId: "cleanup-role",
        name: "alpha",
        running: true,
        conversationId: "conversation-1",
      };
      const operations = yield* makeResolutionOperations(room);
      const request = approved(["member-a"]);
      const context = yield* operations.resolve({
        ...request,
        input: { ...request.input, hour: 3 },
      });
      const replies: unknown[] = [];
      const run = makeMembersKickSerializedWorkflowBody({
        completedRemoval: () => Effect.succeed(Option.none()),
        loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
        discoverTargets: (execution) =>
          operations.discoverTargets(execution, execution.schedule).pipe(Effect.orDie),
        removeRole: () => Effect.die("unexpected removal"),
        respond: ({ message }) =>
          Effect.sync(() => {
            replies.push(message.content);
            return responseReceipt;
          }),
        removalConcurrency: 1,
      });
      const resolved = { ...request, context };
      expect(
        yield* operations.discoverTargets(resolved, {
          scheduleFound: true,
          scheduledMemberIds: [],
        }),
      ).toEqual({ memberIds: ["member-a"] });
      const original = { ...room };
      for (const change of [
        { roleId: "other" },
        { running: false },
        { name: "beta" },
        { conversationId: "other" },
      ]) {
        Object.assign(room, original, change);
        const result = yield* run(resolved);
        expect(result.removedMemberIds).toEqual([]);
        expect(replies.at(-1)).toEqual(expect.stringContaining("changed"));
      }
    }),
  );

  it.effect(
    "rejects a replayed removal when a previously discovered member becomes scheduled",
    () =>
      Effect.gen(function* () {
        const deliveries: unknown[] = [];
        const schedule = { scheduleFound: true, scheduledMemberIds: Array<string>() };
        const operations = yield* makeResolutionOperations(
          undefined,
          deliveries,
          ["member-a"],
          schedule,
        );
        const request = approved(["member-a"]);
        const cached = yield* operations.loadSchedule(request);
        const discovered = yield* operations.discoverTargets(request, cached);
        expect(discovered.memberIds).toEqual(["member-a"]);
        schedule.scheduledMemberIds.push("member-a");
        const replies: unknown[] = [];
        const replay = makeMembersKickSerializedWorkflowBody({
          loadSchedule: () => Effect.succeed(cached),
          discoverTargets: () => Effect.succeed(discovered),
          completedRemoval: () => Effect.succeed(Option.none()),
          removeRole: (action) =>
            preserveInteractiveDeclaredFailure(
              operations.removeRole(
                action,
                action.memberId,
                makeMemberKickRemovalDeliveryKey(invocationId, action.memberId),
              ),
            ),
          respond: ({ message, recoveryRequired }) =>
            Effect.sync(() => {
              replies.push({ message, recoveryRequired });
              return responseReceipt;
            }),
          removalConcurrency: 1,
        });
        const result = yield* Effect.exit(replay(request));
        expect(deliveries).toEqual([]);
        expect(Exit.isFailure(result)).toBe(true);
        expect(replies).toMatchObject([
          {
            recoveryRequired: false,
            message: {
              content: expect.arrayContaining([
                { type: "text", text: "; 1 role removal(s) failed" },
              ]),
            },
          },
        ]);
      }),
  );

  it.effect(
    "rejects outstanding manual removals when replay reuses discovery from an old assignment",
    () =>
      Effect.gen(function* () {
        const room = {
          roleId: "cleanup-role",
          name: "alpha",
          running: true,
          conversationId: "conversation-1",
        };
        const deliveries: unknown[] = [];
        const operations = yield* makeResolutionOperations(room, deliveries, [
          "member-a",
          "member-b",
        ]);
        const request = approved(["member-a", "member-b"]);
        const schedule = { scheduleFound: true, scheduledMemberIds: [] };
        const discovered = yield* operations.discoverTargets(request, schedule);
        expect(discovered.memberIds).toEqual(["member-a", "member-b"]);
        const responses: unknown[] = [];
        const replay = makeMembersKickSerializedWorkflowBody({
          completedRemoval: () => Effect.succeed(Option.none()),
          loadSchedule: () => Effect.succeed(schedule),
          discoverTargets: () => Effect.succeed(discovered),
          removeRole: (outstanding) =>
            outstanding.memberId === "member-b"
              ? Effect.succeed(removalReceipt("member-b"))
              : preserveInteractiveDeclaredFailure(
                  operations.removeRole(
                    outstanding,
                    outstanding.memberId,
                    makeMemberKickRemovalDeliveryKey(invocationId, outstanding.memberId),
                  ),
                ),
          respond: ({ message, recoveryRequired }) =>
            Effect.sync(() => {
              responses.push({ message, recoveryRequired });
              return responseReceipt;
            }),
          removalConcurrency: 1,
        });
        room.roleId = "replacement";
        const result = yield* Effect.exit(replay(request));
        expect(deliveries).toEqual([]);
        expect(Exit.isFailure(result)).toBe(true);
        expect(responses).toMatchObject([
          {
            recoveryRequired: true,
            message: {
              content: expect.arrayContaining([
                { type: "userMention", userId: "member-b" },
                { type: "text", text: "; 1 role removal(s) failed" },
              ]),
            },
          },
        ]);
      }),
  );

  it.effect("recovers completed pre-review removals without starting outstanding deliveries", () =>
    Effect.gen(function* () {
      const replies: unknown[] = [];
      const started: string[] = [];
      const result = yield* makeMembersKickSerializedWorkflowBody({
        loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
        discoverTargets: () => Effect.succeed({ memberIds: ["member-a", "member-b"] }),
        completedRemoval: ({ memberId }) =>
          Effect.succeed(
            memberId === "member-a"
              ? Option.some(Exit.succeed(removalReceipt(memberId)))
              : Option.none(),
          ),
        removeRole: ({ memberId }) =>
          Effect.sync(() => {
            started.push(memberId);
            return removalReceipt(memberId);
          }),
        respond: ({ message, recoveryRequired }) =>
          Effect.sync(() => {
            replies.push({ message, recoveryRequired });
            return responseReceipt;
          }),
        removalConcurrency: 1,
      })(execution);
      expect(started).toEqual([]);
      expect(result.removedMemberIds).toEqual(["member-a"]);
      expect(result.deliveryReceipts).toEqual([removalReceipt("member-a"), responseReceipt]);
      expect(replies).toMatchObject([
        {
          recoveryRequired: true,
          message: {
            content: expect.arrayContaining([{ type: "userMention", userId: "member-a" }]),
          },
        },
      ]);
    }),
  );

  for (const hasSuccess of [true, false]) {
    it.effect(
      `preserves recorded legacy failures with ${hasSuccess ? "partial" : "no"} success and skips outstanding work`,
      () =>
        Effect.gen(function* () {
          const replies: unknown[] = [];
          const starts: string[] = [];
          const failure = Exit.fail({
            _tag: "DeliveryRejected" as const,
            operation: "members.kick.remove-member-role",
            message: "rejected",
            recoveryRequired: false,
          });
          const run = makeMembersKickSerializedWorkflowBody({
            loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
            discoverTargets: () => Effect.succeed({ memberIds: ["pending", "failed", "other"] }),
            completedRemoval: ({ memberId }) => {
              if (memberId === "failed") return Effect.succeed(Option.some(failure));
              if (hasSuccess && memberId === "other")
                return Effect.succeed(Option.some(Exit.succeed(removalReceipt(memberId))));
              return Effect.succeed(Option.none());
            },
            removeRole: ({ memberId }) =>
              Effect.sync(() => {
                starts.push(memberId);
                return removalReceipt(memberId);
              }),
            respond: ({ message, recoveryRequired }) =>
              Effect.sync(() => {
                replies.push({ content: message.content, recoveryRequired });
                return responseReceipt;
              }),
            removalConcurrency: 1,
          });
          const error = yield* Effect.flip(run(execution));
          expect(starts).toEqual([]);
          expect(error).toMatchObject({ _tag: "DeliveryRejected", recoveryRequired: hasSuccess });
          expect(replies).toEqual([
            {
              recoveryRequired: hasSuccess,
              content: expect.arrayContaining([
                { type: "text", text: "; 1 role removal(s) failed" },
                ...(hasSuccess ? [{ type: "userMention", userId: "other" }] : []),
              ]),
            },
          ]);
        }),
    );
  }

  it.effect("blocks an independently resumed legacy removal without approval", () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const operations = yield* makeResolutionOperations(undefined, deliveries);
      const error = yield* Effect.flip(
        operations.removeRole(
          execution,
          "member-a",
          makeMemberKickRemovalDeliveryKey(invocationId, "member-a"),
        ),
      );
      expect(error).toMatchObject({ _tag: "InvalidRequest", code: "MemberKickApprovalMissing" });
      expect(deliveries).toEqual([]);
    }),
  );

  it.effect(
    "rejects a missing schedule, a different roster, a lost role and a changed implicit hour before delivery",
    () =>
      Effect.gen(function* () {
        const schedule = { scheduleFound: false, scheduledMemberIds: Array<string>() };
        const deliveries: unknown[] = [];
        const holders = ["member-a"];
        const operations = yield* makeResolutionOperations(
          undefined,
          deliveries,
          holders,
          schedule,
        );
        const request = approved([...holders]);
        const remove = (input: typeof execution.input) =>
          operations
            .removeRole(
              { ...request, input },
              "member-a",
              makeMemberKickRemovalDeliveryKey(invocationId, "member-a"),
            )
            .pipe(Effect.flip);
        expect(yield* remove(request.input)).toMatchObject({ code: "MemberKickScheduleChanged" });
        schedule.scheduleFound = true;
        schedule.scheduledMemberIds.push("member-b");
        expect(yield* remove(request.input)).toMatchObject({ code: "MemberKickScheduleChanged" });
        schedule.scheduledMemberIds.pop();
        expect(yield* remove({ ...request.input, hour: undefined })).toMatchObject({
          code: "MemberKickHourChanged",
        });
        holders.pop();
        expect(yield* remove(request.input)).toMatchObject({ code: "MemberKickAssignmentChanged" });
        expect(deliveries).toEqual([]);
      }),
  );
  it.effect(
    "recovers the bot receipt after losing a removal result without repeating the mutation",
    () =>
      Effect.gen(function* () {
        const deliveries: unknown[] = [];
        const holders = ["member-a"];
        const operations = yield* makeResolutionOperations(
          undefined,
          deliveries,
          holders,
          undefined,
          true,
        );
        const request = approved([...holders]);
        const key = makeMemberKickRemovalDeliveryKey(invocationId, "member-a");
        expect(yield* operations.removeRole(request, "member-a", key)).toEqual(
          removalReceipt("member-a"),
        );
        holders.pop();
        expect(yield* operations.removeRole(request, "member-a", key)).toEqual(
          removalReceipt("member-a"),
        );
        expect(deliveries).toHaveLength(1);
      }),
  );

  for (const afterWrite of [false, true]) {
    it.effect(
      "reports revocation " +
        (afterWrite ? "after a lost write as uncertain" : "before a write as failed"),
      () =>
        Effect.gen(function* () {
          const deliveries: unknown[] = [];
          const operations = yield* makeResolutionOperations(
            undefined,
            deliveries,
            ["member-a"],
            undefined,
            true,
            () => afterWrite && deliveries.length === 0,
          );
          const request = approved(["member-a"]);
          const run = makeMembersKickSerializedWorkflowBody({
            completedRemoval: () => Effect.succeed(Option.none()),
            loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
            discoverTargets: () => Effect.succeed({ memberIds: ["member-a"] }),
            removeRole: (action) =>
              preserveInteractiveDeclaredFailure(
                operations.removeRole(
                  action,
                  action.memberId,
                  makeMemberKickRemovalDeliveryKey(invocationId, action.memberId),
                ),
              ),
            respond: () => Effect.succeed(responseReceipt),
            removalConcurrency: 1,
          });
          const error = expectFailure(
            yield* Effect.exit(
              run({ ...request, input: { ...request.input, requestNumber: "123" } }),
            ),
          );
          expect(error).toMatchObject({
            kickReport: {
              removedMemberIds: [],
              failedMemberIds: afterWrite ? [] : ["member-a"],
              uncertainMemberIds: afterWrite ? ["member-a"] : [],
            },
          });
          expect(deliveries).toHaveLength(afterWrite ? 1 : 0);
        }),
    );
  }

  it.effect("delivers an unchanged manual removal with its original delivery key", () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const operations = yield* makeResolutionOperations(undefined, deliveries);
      const key = makeMemberKickRemovalDeliveryKey(invocationId, "member-a");
      expect(yield* operations.removeRole(approved(["member-a"]), "member-a", key)).toEqual(
        removalReceipt("member-a"),
      );
      expect(deliveries).toMatchObject([
        { deliveryKey: key, userId: "member-a", roleId: "cleanup-role", present: false },
      ]);
    }),
  );

  it.effect("previews targets without delivery or removal and rejects changed approvals", () =>
    Effect.gen(function* () {
      const replies: unknown[] = [];
      const run = makeMembersKickSerializedWorkflowBody({
        completedRemoval: () => Effect.succeed(Option.none()),
        loadSchedule: () =>
          Effect.succeed({ scheduleFound: true, scheduledMemberIds: ["scheduled"] }),
        discoverTargets: () => Effect.succeed({ memberIds: ["member-a"] }),
        removeRole: () => Effect.die("unexpected removal"),
        respond: ({ message }) =>
          Effect.sync(() => {
            replies.push(message.content);
            return responseReceipt;
          }),
        removalConcurrency: 1,
      });
      const preview = yield* run({
        ...execution,
        input: { workspaceId: input.workspaceId, conversationId: "conversation-1", preview: true },
      });
      expect(preview.review).toEqual({
        hour: 3,
        room: "alpha",
        roleId: "cleanup-role",
        scheduledMemberIds: ["scheduled"],
        memberIds: ["member-a"],
      });
      expect(replies).toEqual([]);
      for (const reviewed of [
        undefined,
        { ...preview.review!, hour: 4 },
        { ...preview.review!, roleId: "changed" },
        { ...preview.review!, memberIds: ["other"] },
        { ...preview.review!, scheduledMemberIds: [] },
      ]) {
        yield* run({ ...execution, input: { ...input, reviewed } });
        expect(replies.at(-1)).toEqual(expect.stringContaining("changed"));
      }
    }),
  );

  it.effect("collects per-member commits and orders the response receipt last", () =>
    Effect.gen(function* () {
      const removed = yield* Ref.make<ReadonlyArray<string>>([]);
      const result = yield* makeMembersKickSerializedWorkflowBody({
        completedRemoval: () => Effect.succeed(Option.none()),
        loadSchedule: () =>
          Effect.succeed({ scheduleFound: true, scheduledMemberIds: ["scheduled"] }),
        discoverTargets: () => Effect.succeed({ memberIds: ["member-b", "member-a"] }),
        removeRole: ({ memberId }) =>
          Ref.update(removed, (members) => [...members, memberId]).pipe(
            Effect.as(removalReceipt(memberId)),
          ),
        respond: () => Effect.succeed(responseReceipt),
        removalConcurrency: 2,
      })(approved(["member-b", "member-a"], ["scheduled"]));

      expect(result).toEqual({
        workspaceId: input.workspaceId,
        runningConversationId: "conversation-1",
        hour: 3,
        roleId: "cleanup-role",
        removedMemberIds: ["member-b", "member-a"],
        status: "removed",
        deliveryReceipts: [removalReceipt("member-b"), removalReceipt("member-a"), responseReceipt],
      });
      expect(new Set(yield* Ref.get(removed))).toEqual(new Set(["member-a", "member-b"]));
    }),
  );

  it.effect(
    "attempts every removal, reports partial success, then fails without compensation",
    () =>
      Effect.gen(function* () {
        const attempts = yield* Ref.make<ReadonlyArray<string>>([]);
        const responseRecoveryRequired = yield* Ref.make(false);
        const exit = yield* Effect.exit(
          makeMembersKickSerializedWorkflowBody({
            completedRemoval: () => Effect.succeed(Option.none()),
            loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
            discoverTargets: () => Effect.succeed({ memberIds: ["member-a", "member-b"] }),
            removeRole: ({ memberId }) =>
              Ref.update(attempts, (members) => [...members, memberId]).pipe(
                Effect.andThen(
                  memberId === "member-a"
                    ? Effect.succeed(removalReceipt(memberId))
                    : Effect.fail({
                        _tag: "DeliveryRejected" as const,
                        operation: "members.kick.remove-member-role",
                        message: "rejected",
                        recoveryRequired: false,
                      }),
                ),
              ),
            respond: ({ recoveryRequired }) =>
              Ref.set(responseRecoveryRequired, recoveryRequired).pipe(Effect.as(responseReceipt)),
            removalConcurrency: 2,
          })(approved(["member-a", "member-b"])),
        );

        expect(new Set(yield* Ref.get(attempts))).toEqual(new Set(["member-a", "member-b"]));
        expect(yield* Ref.get(responseRecoveryRequired)).toBe(true);
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
            _tag: "DeliveryRejected",
            operation: "members.kick.remove-member-role",
            kickReport: {
              removedMemberIds: ["member-a"],
              failedMemberIds: ["member-b"],
              uncertainMemberIds: [],
            },
            recoveryRequired: true,
          });
        }
      }),
  );

  it.effect("omits interaction delivery for autonomous cleanup", () =>
    Effect.gen(function* () {
      const serviceExecution = Schema.decodeUnknownSync(MemberKickResolvedExecution)({
        ...execution,
        input: {
          workspaceId: input.workspaceId,
          conversationId: "conversation-1",
          hour: 3,
        },
        principal: {
          kind: "service",
          serviceId: "auto-role-cleanup",
          oauthClientId: "sheet-auto-role-cleanup",
        },
        context: { ...execution.context, principalKind: "service" },
      });
      const deliveries: unknown[] = [];
      const operations = yield* makeResolutionOperations(
        { roleId: "replacement", name: "alpha", running: true, conversationId: "conversation-1" },
        deliveries,
      );
      yield* operations.removeRole(
        serviceExecution,
        "member-a",
        makeMemberKickRemovalDeliveryKey(invocationId, "member-a"),
      );
      expect(deliveries).toMatchObject([
        { userId: "member-a", roleId: "cleanup-role", present: false },
      ]);
      const result = yield* makeMembersKickSerializedWorkflowBody({
        completedRemoval: () => Effect.succeed(Option.none()),
        loadSchedule: () => Effect.succeed({ scheduleFound: false, scheduledMemberIds: [] }),
        discoverTargets: () => Effect.die("unexpected target discovery"),
        removeRole: () => Effect.die("unexpected removal"),
        respond: () => Effect.die("unexpected response"),
        removalConcurrency: 2,
      })(serviceExecution);

      expect(result.status).toBe("empty");
      expect(result.deliveryReceipts).toEqual([]);
    }),
  );

  it.effect("surfaces response failure as recovery-required after a committed removal", () =>
    Effect.gen(function* () {
      const committedReference = makeMemberKickSerializationKey(
        client.clientId,
        input.workspaceId,
        "conversation-1",
        3,
        "cleanup-role",
      );
      const exit = yield* Effect.exit(
        makeMembersKickSerializedWorkflowBody({
          completedRemoval: () => Effect.succeed(Option.none()),
          loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
          discoverTargets: () => Effect.succeed({ memberIds: ["member-a"] }),
          removeRole: ({ memberId }) => Effect.succeed(removalReceipt(memberId)),
          respond: ({ recoveryRequired }) =>
            Effect.fail({
              _tag: "DeliveryRejected" as const,
              operation: "members.kick.deliver-member-kick-result",
              message: "response rejected",
              committedReference,
              recoveryRequired,
            }),
          removalConcurrency: 2,
        })(approved(["member-a"])),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toEqual({
          _tag: "DeliveryRejected",
          operation: "members.kick.deliver-member-kick-result",
          message: "response rejected",
          committedReference,
          recoveryRequired: true,
          kickReport: expect.objectContaining({
            removedMemberIds: ["member-a"],
            failedMemberIds: [],
            uncertainMemberIds: [],
          }),
        });
      }
    }),
  );
});

describe("member cleanup Sheets provider", () => {
  it.effect("preserves the original cause for event-configuration read failures", () =>
    Effect.gen(function* () {
      const cause = new Error("sheets unavailable");

      const client = {
        spreadsheets: {
          values: {
            batchGet: () => Promise.reject(cause),
          },
        },
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as sheets_v4.Sheets /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

      const error = yield* Effect.flip(makeMemberKickProvider(client).loadEventStart("sheet-1"));

      expect(error).toMatchObject({
        _tag: "MemberKickProviderError",
        operation: "read-event-configuration",
      });
      expect(error.cause).toBe(cause);
    }),
  );

  it.effect("selects the exact conversation/hour and excludes partial-name fills", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const responses = [
        [
          {
            values: [
              ["User IDs", "'Players'!A1:A2"],
              ["User Sheet Names", "'Players'!B1:B2"],
            ],
          },
          {
            values: [
              [
                "alpha",
                "1",
                "Alpha Schedule",
                "A1:A2",
                "C1:C2",
                undefined,
                "none",
                "B1:F2",
                "D1:D2",
                "E1:E2",
                undefined,
                undefined,
                "F1",
              ],
              [
                "alphabet",
                "1",
                "Wrong Schedule",
                "A1:A1",
                "C1:C1",
                undefined,
                "none",
                "B1:F1",
                "D1:D1",
                "E1:E1",
                undefined,
                undefined,
                "F1",
              ],
            ],
          },
          { values: [] },
        ],
        [
          { values: [["3"], ["4"]] },
          { values: [["alice", "Partial Name"], ["bob"]] },
          { values: [[false], [false]] },
          { values: [["member-a"], ["member-b"]] },
          { values: [["Alice"], ["Bob"]] },
        ],
      ] as const;
      let request = 0;

      const client = {
        spreadsheets: {
          values: {
            batchGet: ({ ranges = [] }: { readonly ranges?: ReadonlyArray<string> }) => {
              calls.push([...ranges]);
              return Promise.resolve({ data: { valueRanges: responses[request++] ?? [] } });
            },
          },
        },
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as sheets_v4.Sheets /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;

      expect(yield* makeMemberKickProvider(client).loadSchedule("sheet-1", "alpha", 3)).toEqual({
        scheduleFound: true,
        scheduledMemberIds: ["member-a"],
      });
      expect(calls[1]).toEqual([
        "'Alpha Schedule'!A1:A2",
        "'Alpha Schedule'!B1:F2",
        "'Alpha Schedule'!C1:C2",
        "'Players'!A1:A2",
        "'Players'!B1:B2",
      ]);
    }),
  );
});

it.effect(
  "checks original receipts and skips unresolved, completed and unrelated role holders",
  () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const operations = yield* makeResolutionOperations(undefined, deliveries, [
        "done",
        "blocked",
        "safe",
        "new",
      ]);
      const original = approved(["done", "blocked", "safe"]);
      yield* operations.removeRole(
        original,
        "done",
        makeMemberKickRemovalDeliveryKey(invocationId, "done"),
      );
      const retry = {
        ...original,
        input: {
          ...original.input,
          recovery: { invocationId, memberIds: ["done", "blocked", "safe"] },
        },
      };
      expect(
        yield* operations.discoverTargets(retry, { scheduleFound: true, scheduledMemberIds: [] }),
      ).toEqual({ memberIds: ["safe"] });
      const nextKey = makeMemberKickRemovalDeliveryKey(
        makeMemberKickUserInvocationId(client.clientId, "retry"),
        "safe",
      );
      yield* operations.removeRole(retry, "safe", nextKey);
      yield* operations.removeRole(retry, "safe", nextKey);
      expect(deliveries).toMatchObject([
        { userId: "done" },
        { userId: "safe", deliveryKey: makeMemberKickRemovalDeliveryKey(invocationId, "safe") },
      ]);
      expect(
        yield* operations.discoverTargets(retry, { scheduleFound: true, scheduledMemberIds: [] }),
      ).toEqual({ memberIds: [] });
    }),
);

it.effect("keeps unknown deliveries distinct from rejected removals on the private request", () =>
  Effect.gen(function* () {
    const request = approved(["a", "b", "c"]);
    const replies: unknown[] = [];
    const run = makeMembersKickSerializedWorkflowBody({
      completedRemoval: () => Effect.succeed(Option.none()),
      loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
      discoverTargets: () => Effect.succeed({ memberIds: ["a", "b", "c"] }),
      removeRole: ({ memberId }) =>
        memberId === "a"
          ? Effect.succeed(removalReceipt(memberId))
          : Effect.fail({
              _tag: "DeliveryRejected" as const,
              operation: "members.kick.remove-member-role",
              message: "private provider detail",
              recoveryRequired: memberId === "c",
            }),
      respond: ({ message }) =>
        Effect.sync(() => {
          replies.push(message);
          return responseReceipt;
        }),
      removalConcurrency: 2,
    });
    const error = expectFailure(
      yield* Effect.exit(run({ ...request, input: { ...request.input, requestNumber: "123" } })),
    );
    expect(error).toMatchObject({
      kickReport: { removedMemberIds: ["a"], failedMemberIds: ["b"], uncertainMemberIds: ["c"] },
    });
    expect(replies).toEqual([
      {
        allowedMentions: "none",
        content: expect.stringMatching(
          /#123.*Succeeded .*<@a>.*Failed .*<@b>.*Uncertain .*<@c>.*retry:123/s,
        ),
      },
    ]);
  }),
);

it.effect(
  "retains committed removals when a response disappears and keeps revoked access private",
  () =>
    Effect.gen(function* () {
      for (const failure of [
        { _tag: "ResourceNotFound", resource: "response" },
        { _tag: "AuthorizationRevoked", policy: "monitor" },
      ] as const) {
        const error = expectFailure(
          yield* Effect.exit(
            makeMembersKickSerializedWorkflowBody({
              completedRemoval: () => Effect.succeed(Option.none()),
              loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
              discoverTargets: () => Effect.succeed({ memberIds: ["a"] }),
              removeRole: ({ memberId }) => Effect.succeed(removalReceipt(memberId)),
              respond: () => Effect.fail(failure),
              removalConcurrency: 1,
            })(approved(["a"])),
          ),
        );
        if (failure._tag === "AuthorizationRevoked") expect(error).toEqual(failure);
        else
          expect(error).toMatchObject({
            _tag: "DeliveryRejected",
            recoveryRequired: true,
            kickReport: { removedMemberIds: ["a"], failedMemberIds: [], uncertainMemberIds: [] },
          });
      }
    }),
);

it.effect(
  "scopes a successful subset retry to this attempt and points to the original request",
  () =>
    Effect.gen(function* () {
      const request = approved(["safe"]);
      const replies: unknown[] = [];
      yield* makeMembersKickSerializedWorkflowBody({
        completedRemoval: () => Effect.succeed(Option.none()),
        loadSchedule: () => Effect.succeed({ scheduleFound: true, scheduledMemberIds: [] }),
        discoverTargets: () => Effect.succeed({ memberIds: ["safe"] }),
        removeRole: ({ memberId }) => Effect.succeed(removalReceipt(memberId)),
        respond: ({ message }) =>
          Effect.sync(() => {
            replies.push(message);
            return responseReceipt;
          }),
        removalConcurrency: 1,
      })({
        ...request,
        input: {
          ...request.input,
          requestNumber: "123",
          recovery: { invocationId, memberIds: ["safe", "unresolved"] },
        },
      });
      expect(replies).toEqual([
        {
          allowedMentions: "none",
          content: expect.stringMatching(/Retry.*#123.*<@safe>.*\/requests number:123/s),
        },
      ]);
      expect(JSON.stringify(replies)).not.toContain("All removals confirmed");
    }),
);

it.effect(
  "returns only verified recovery targets before the original preview deadline across stalled batches",
  () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const stalled = Array.from({ length: 40 }, (_, i) => "stalled-" + i);
      const memberIds = [
        "z-safe",
        "blocked",
        "done",
        ...stalled.slice(0, 17),
        "a-safe",
        ...stalled.slice(17),
        "last-safe",
      ];
      const operations = yield* makeResolutionOperations(undefined, deliveries, [
        ...memberIds,
        "new",
      ]);
      yield* operations.removeRole(
        approved(["done"]),
        "done",
        makeMemberKickRemovalDeliveryKey(invocationId, "done"),
      );
      const deadline = (yield* Clock.currentTimeMillis) + 30_000;
      yield* TestClock.adjust("25 seconds");
      const preview = {
        ...execution,
        input: {
          workspaceId: input.workspaceId,
          conversationId: "conversation-1",
          preview: true,
          recovery: { invocationId, memberIds, receiptDeadline: deadline },
        },
      };
      const discover = () =>
        operations.discoverTargets(preview, { scheduleFound: true, scheduledMemberIds: [] });
      const fiber = yield* discover().pipe(Effect.timeoutOption("5 seconds"), Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(fiber)).toEqual(
        Option.some({ memberIds: ["a-safe", "last-safe", "z-safe"] }),
      );
      expect(yield* discover()).toEqual({ memberIds: [] });
      // The confirmation workflow must be able to reproduce the previewed set.
      const confirmed = approved(["a-safe", "last-safe", "z-safe"]);
      const refresh = yield* operations
        .discoverTargets(
          { ...confirmed, input: { ...confirmed.input, recovery: { invocationId, memberIds } } },
          { scheduleFound: true, scheduledMemberIds: [] },
        )
        .pipe(Effect.timeoutOption("5 seconds"), Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Fiber.join(refresh)).toEqual(
        Option.some({ memberIds: confirmed.input.reviewed.memberIds }),
      );
      expect(deliveries).toMatchObject([{ userId: "done" }]);
    }),
);

it.effect("rechecks only approved recovery members when a slow receipt misses the preview", () =>
  Effect.gen(function* () {
    const deliveries: unknown[] = [];
    const fast = Array.from({ length: 8 }, (_, i) => "fast-" + i);
    const memberIds = [...fast, "slow"];
    const operations = yield* makeResolutionOperations(undefined, deliveries, memberIds);
    const schedule = { scheduleFound: true, scheduledMemberIds: [] };
    const recovery = { invocationId, memberIds };
    const receiptDeadline = (yield* Clock.currentTimeMillis) + 3000;
    const preview = {
      ...execution,
      input: {
        workspaceId: input.workspaceId,
        conversationId: "conversation-1",
        preview: true,
        recovery: { ...recovery, receiptDeadline },
      },
    };
    const first = yield* operations.discoverTargets(preview, schedule).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    const reviewed = yield* Fiber.join(first);
    expect(reviewed.memberIds).toEqual(fast);
    const confirmed = approved([...reviewed.memberIds]);
    const second = yield* operations
      .discoverTargets({ ...confirmed, input: { ...confirmed.input, recovery } }, schedule)
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(second)).toEqual(reviewed);
    expect(deliveries).toEqual([]);
  }),
);

for (const stalls of [0, 8])
  it.effect(`keeps verified results from 80 delayed receipt reads after ${stalls} stalls`, () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const delayed = Array.from({ length: 80 }, (_, i) => "delayed-" + String(i).padStart(2, "0"));
      const memberIds = [...Array.from({ length: stalls }, (_, i) => "stalled-" + i), ...delayed];
      const operations = yield* makeResolutionOperations(undefined, deliveries, memberIds);
      const preview = {
        ...execution,
        input: {
          workspaceId: input.workspaceId,
          conversationId: "conversation-1",
          preview: true,
          recovery: {
            invocationId,
            memberIds,
            receiptDeadline: (yield* Clock.currentTimeMillis) + 30_000,
          },
        },
      };
      const fiber = yield* operations
        .discoverTargets(preview, { scheduleFound: true, scheduledMemberIds: [] })
        .pipe(Effect.timeout("5100 millis"), Effect.forkChild);
      yield* TestClock.adjust("5100 millis");
      const result = yield* Fiber.join(fiber);
      expect(result.memberIds.length).toBeGreaterThan(0);
      expect(result.memberIds.every((id) => delayed.includes(id))).toBe(true);
      expect(result.memberIds).toEqual([...result.memberIds].sort());
      if (!stalls) expect(result.memberIds).toEqual(delayed.slice(0, 64));
      expect(deliveries).toEqual([]);
    }),
  );

it.effect(
  "reaches a safe last candidate behind 399 stalled receipts within the shared budget",
  () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const memberIds = [...Array.from({ length: 399 }, (_, i) => "stalled-" + i), "last-safe"];
      const operations = yield* makeResolutionOperations(undefined, deliveries, memberIds);
      const preview = {
        ...execution,
        input: {
          workspaceId: input.workspaceId,
          conversationId: "conversation-1",
          preview: true,
          recovery: {
            invocationId,
            memberIds,
            receiptDeadline: (yield* Clock.currentTimeMillis) + 30_000,
          },
        },
      };
      const fiber = yield* operations
        .discoverTargets(preview, { scheduleFound: true, scheduledMemberIds: [] })
        .pipe(Effect.timeout("5100 millis"), Effect.forkChild);
      yield* TestClock.adjust("5100 millis");
      expect(yield* Fiber.join(fiber)).toEqual({ memberIds: ["last-safe"] });
      expect(deliveries).toEqual([]);
    }),
);

it.effect("rejects service removal against a replaced spreadsheet", () =>
  Effect.gen(function* () {
    const deliveries: unknown[] = [];
    const operations = yield* makeResolutionOperations(undefined, deliveries);
    const job = MemberKickResolvedExecution.make({
      ...execution,
      input: { workspaceId: input.workspaceId, conversationId: "conversation-1", hour: 3 },
      principal: Schema.decodeUnknownSync(EffectivePrincipal)({
        kind: "service",
        serviceId: "auto-role-cleanup",
        oauthClientId: "sheet-auto-role-cleanup",
      }),
      context: {
        ...execution.context,
        principalKind: "service",
        spreadsheetId: Schema.decodeUnknownSync(SpreadsheetId)("previous-sheet"),
      },
    });
    const result = yield* Effect.exit(
      operations.removeRole(
        job,
        "member-a",
        makeMemberKickRemovalDeliveryKey(invocationId, "member-a"),
      ),
    );
    expect(deliveries).toEqual([]);
    expect(result._tag).toBe("Failure");
  }),
);

const withSource = (source: SourceFixture, deliveries: unknown[] = []) =>
  makeResolutionOperations(undefined, deliveries, undefined, undefined, false, undefined, source);
it.effect(
  "pins owned revisions and legacy tab bindings through resolution and schedule waits",
  () =>
    Effect.gen(function* () {
      for (const source of [{ tab: 1 }, { revision: "r1" }] satisfies SourceFixture[]) {
        const ops = yield* withSource(source);
        const request = approved(["member-a"]);
        const context = yield* ops.resolve(request);
        expect(context.admittedTarget?.spreadsheetId).toBe("sheet-1");
        const job = { ...request, context };
        yield* ops.loadSchedule(job);
        const admittedTarget = context.admittedTarget;
        if (!admittedTarget) return yield* Effect.die("missing target");
        yield* ops.resolve({ ...request, input: { ...request.input, admittedTarget } });
        Object.assign(source, {
          onSchedule: () => Object.assign(source, source.tab ? { tab: 2 } : { revision: "r2" }),
        });
        expect(yield* Effect.isFailure(ops.loadSchedule(job))).toBe(true);
        expect(
          yield* Effect.isFailure(
            ops.resolve({ ...request, input: { ...request.input, admittedTarget } }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.isFailure(
            ops.discoverTargets(job, { scheduleFound: true, scheduledMemberIds: [] }),
          ),
        ).toBe(true);
      }
    }),
);
it.effect("blocks drift during paging and rejects deleted, missing and foreign sources", () =>
  Effect.gen(function* () {
    const source: SourceFixture = {};
    const ops = yield* withSource(source);
    source.onPage = () => {
      source.sheet = "other";
    };
    expect(
      yield* Effect.isFailure(
        ops.discoverTargets(execution, { scheduleFound: true, scheduledMemberIds: [] }),
      ),
    ).toBe(true);
    for (const invalid of [
      { deleted: true },
      { missing: true },
      { revision: "r1", foreign: true },
    ]) {
      const invalidOps = yield* withSource(invalid);
      expect(yield* Effect.isFailure(invalidOps.resolve(unresolvedExecution))).toBe(true);
    }
  }),
);
it.effect(
  "recovers a committed receipt after drift but refuses another effect and ready response",
  () =>
    Effect.gen(function* () {
      const deliveries: unknown[] = [];
      const source: SourceFixture = { tab: 1 };
      const ops = yield* withSource(source, deliveries);
      const request = approved(["member-a", "member-b"]);
      const job = { ...request, context: yield* ops.resolve(request) };
      const remove = (id: string) =>
        ops.removeRole(job, id, makeMemberKickRemovalDeliveryKey(invocationId, id));
      const first = yield* remove("member-a");
      source.tab = 2;
      expect(yield* remove("member-a")).toEqual(first);
      expect(yield* Effect.isFailure(remove("member-b"))).toBe(true);
      const denied = yield* Effect.flip(
        ops.respond(
          job,
          { content: "synthetic", allowedMentions: "none" },
          makeMemberKickResponseDeliveryKey(invocationId),
          true,
        ),
      );
      expect(denied).toMatchObject({ _tag: "DeliveryRejected", recoveryRequired: true });
      expect(deliveries).toHaveLength(1);
    }),
);
it.effect(
  "checks service target constraints at resolution and immediately after reauthorization",
  () =>
    Effect.gen(function* () {
      const source: SourceFixture = { revision: "r1" };
      const deliveries: unknown[] = [];
      let armed = false;
      const ops = yield* makeResolutionOperations(
        undefined,
        deliveries,
        undefined,
        undefined,
        false,
        () => {
          if (armed) source.revision = "r2";
          return true;
        },
        source,
      );
      const request = Schema.decodeUnknownSync(MemberKickExecution)({
        ...unresolvedExecution,
        principal: {
          kind: "service",
          serviceId: "auto-role-cleanup",
          oauthClientId: "sheet-auto-role-cleanup",
        },
        input: {
          workspaceId: input.workspaceId,
          conversationId: "conversation-1",
          hour: 3,
          admittedTarget: { spreadsheetId: "sheet-1", source: { kind: "owned", revisionId: "r1" } },
        },
      });
      const context = yield* ops.resolve(request);
      const decoded = yield* Schema.decodeUnknownEffect(MembersKick.input)(request.input);
      expect(context.admittedTarget).toEqual(decoded.admittedTarget);
      const job = { ...request, context };
      const key = makeMemberKickRemovalDeliveryKey(invocationId, "member-a");
      armed = true;
      expect(yield* Effect.isFailure(ops.removeRole(job, "member-a", key))).toBe(true);
      expect(yield* Effect.isFailure(ops.resolve(request))).toBe(true);
      expect(deliveries).toEqual([]);
      for (const admittedTarget of [
        null,
        {},
        { spreadsheetId: "sheet-1", source: { kind: "invalid" } },
      ])
        expect(Schema.is(MembersKick.input)({ ...decoded, admittedTarget })).toBe(false);
    }),
);
