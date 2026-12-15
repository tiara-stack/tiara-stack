import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Ref, Schema } from "effect";
import { describe, expect, it, layer } from "@effect/vitest";
import { TestClock } from "effect/testing";
import {
  dispatchWorkflowCommandBatch,
  WorkflowCommandExecutor,
  type WorkflowCommandExecutorService,
} from "./dispatcher";
import {
  WorkflowCancellationDeadlineExpired,
  WorkflowStartAcceptanceUncertain,
  WorkflowStore,
  type WorkflowCommand,
  type WorkflowStoreService,
} from "./store";

const command = (attempts = 1, kind: "start" | "cancel" = "start"): WorkflowCommand => ({
  commandId: `${kind}:run-1`,
  runId: "run-1",
  workflowName: "example.v1",
  executionId: "execution-1",
  definitionVersion: "1",
  kind,
  payload: kind === "cancel" ? { acceptedAtEpochMs: 1_767_225_600_000 } : { input: "value" },
  status: "delivering",
  attempts,
  maxAttempts: 10,
  leaseOwner: "worker-1",
  leaseToken: 1,
  ...(kind === "cancel" ? { acceptedAtEpochMs: 1_767_225_600_000 } : {}),
});

type Events = ReadonlyArray<string>;

const WorkflowFailure = Schema.Struct({ message: Schema.String });

const makeTestLayer = (
  execute: WorkflowCommandExecutorService["execute"],
  attempts = 1,
  failCommandSettles = true,
  commandKind: "start" | "cancel" = "start",
  claimedCommand?: WorkflowCommand,
  failCommandOverride?: WorkflowStoreService["failCommand"],
) =>
  WorkflowStore.testLayer(
    Effect.gen(function* () {
      const events = yield* Ref.make<Events>([]);
      const failure = yield* Ref.make<unknown>(undefined);
      const append = (event: string) => Ref.update(events, (current) => [...current, event]);
      const service: WorkflowStoreService & {
        readonly events: Ref.Ref<Events>;
        readonly failure: Ref.Ref<unknown>;
      } = {
        events,
        failure,
        enqueue: () => Effect.die("unused"),
        enqueueCommand: () => Effect.die("unused"),
        claim: () =>
          append("claim").pipe(Effect.as([claimedCommand ?? command(attempts, commandKind)])),
        getRun: () => Effect.die("unused"),
        getRunForEnqueueReplay: () => Effect.die("unused"),
        getRunForReconciliation: () => Effect.die("unused"),
        getRunForCurrentCancellationAcknowledgement: () => Effect.die("unused"),
        hasCancellationRequest: () => Effect.succeed(false),
        beginClaimedStart: () => Effect.succeed(true),
        suppressUnclaimedStart: () => Effect.succeed(false),
        suppressClaimedStart: () => Effect.succeed(false),
        markAcceptedStart: () => Effect.succeed(false),
        listRuns: () => Effect.die("unused"),
        getRunForOwner: () => Effect.die("unused"),
        listRunsForOwner: () => Effect.die("unused"),
        markCommandDelivered: () => append("delivered").pipe(Effect.as(true)),
        retryCommand: (_, __, error) =>
          append(`retry:${Schema.decodeUnknownSync(WorkflowFailure)(error).message}`).pipe(
            Effect.as(true),
          ),
        failCommand:
          failCommandOverride ??
          ((_, error) =>
            Ref.set(failure, error).pipe(
              Effect.andThen(append(`failed:${failCommandSettles}`)),
              Effect.as(failCommandSettles),
            )),
        markRun: (_, status) => append(`run:${status}`),
        markRunFromReconciliation: (_, status) => append(`run:${status}`).pipe(Effect.as(true)),
        markRunBeforeDeadline: () => Effect.succeed(false),
      };
      return service;
    }),
  ).pipe(Layer.merge(WorkflowCommandExecutor.testLayer({ execute })));

const events = Effect.gen(function* () {
  const store = yield* WorkflowStore;
  return yield* Ref.get(
    (
      store /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as WorkflowStoreService & {
        readonly events: Ref.Ref<Events>;
      }
    ) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */.events,
  );
});

const failure = Effect.gen(function* () {
  const store = yield* WorkflowStore;
  return yield* Ref.get(
    (
      store /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as WorkflowStoreService & {
        readonly failure: Ref.Ref<unknown>;
      }
    ) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */.failure,
  );
});

describe("workflow command dispatcher", () => {
  layer(makeTestLayer(() => Effect.fail(new WorkflowStartAcceptanceUncertain({ runId: "run-1" }))))(
    "uncertain start acceptance",
    (it) => {
      it.effect("leaves the leased command and run fenced without retry or terminal status", () =>
        Effect.gen(function* () {
          expect(yield* dispatchWorkflowCommandBatch()).toBe(1);
          expect(yield* events).toEqual(["claim"]);
          expect(yield* failure).toBeUndefined();
        }),
      );
    },
  );

  layer(makeTestLayer(() => Effect.void))("successful delivery", (it) => {
    it.effect("marks commands delivered", () =>
      Effect.gen(function* () {
        expect(yield* dispatchWorkflowCommandBatch()).toBe(1);
        expect(yield* events).toEqual(["claim", "delivered"]);
      }),
    );
  });

  layer(makeTestLayer(() => Effect.fail("temporary")))("retryable delivery", (it) => {
    it.effect("reschedules commands below the attempt limit", () =>
      Effect.gen(function* () {
        expect(
          yield* dispatchWorkflowCommandBatch({
            maxAttempts: 3,
            retryDelay: () => Duration.zero,
          }),
        ).toBe(1);
        expect(yield* events).toEqual(["claim", "retry:temporary"]);
      }),
    );
  });

  layer(makeTestLayer(() => Effect.fail({ code: "temporary" })))(
    "structured delivery failure",
    (it) => {
      it.effect("preserves structured errors in the stored message", () =>
        Effect.gen(function* () {
          expect(
            yield* dispatchWorkflowCommandBatch({
              maxAttempts: 3,
              retryDelay: () => Duration.zero,
            }),
          ).toBe(1);
          expect(yield* events).toEqual(["claim", 'retry:{"code":"temporary"}']);
        }),
      );
    },
  );

  layer(makeTestLayer(() => Effect.fail(new Error("boom"))))("native delivery failure", (it) => {
    it.effect("stores the native error message", () =>
      Effect.gen(function* () {
        expect(
          yield* dispatchWorkflowCommandBatch({
            maxAttempts: 3,
            retryDelay: () => Duration.zero,
          }),
        ).toBe(1);
        expect(yield* events).toEqual(["claim", "retry:boom"]);
      }),
    );
  });

  layer(makeTestLayer(() => Effect.interrupt))("interrupted delivery", (it) => {
    it.effect("propagates interruption without settling the command", () =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(dispatchWorkflowCommandBatch());

        expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
        expect(yield* events).toEqual(["claim"]);
      }),
    );
  });

  layer(makeTestLayer(() => Effect.failCause(Cause.fail("permanent")), 3))(
    "exhausted delivery",
    (it) => {
      it.effect("marks commands failed at the attempt limit", () =>
        Effect.gen(function* () {
          expect(yield* dispatchWorkflowCommandBatch({ maxAttempts: 3 })).toBe(1);
          expect(yield* events).toEqual(["claim", "failed:true"]);
        }),
      );
    },
  );

  it.effect("routes exhausted event and resume failures through the durable store fence", () =>
    Effect.gen(function* () {
      for (const kind of ["event", "resume"] as const) {
        const commandForKind: WorkflowCommand = {
          ...command(1),
          commandId: `${kind}:run-1`,
          kind,
          payload: null,
        };
        const layerForKind = makeTestLayer(
          () => Effect.fail(new Error(`${kind} failed`)),
          1,
          true,
          "start",
          commandForKind,
        );
        const observed = yield* Effect.gen(function* () {
          expect(yield* dispatchWorkflowCommandBatch({ maxAttempts: 1 })).toBe(1);
          return { events: yield* events, failure: yield* failure };
        }).pipe(Effect.provide(layerForKind));
        expect(observed.events).toEqual(["claim", "failed:true"]);
        expect(observed.failure).toEqual({ message: `${kind} failed` });
      }
    }),
  );

  layer(makeTestLayer(() => Effect.fail(new Error("termination not proved")), 3, true, "cancel"))(
    "exhausted cancellation",
    (it) => {
      it.effect("fails only the cancel command after its retry limit", () =>
        Effect.gen(function* () {
          expect(yield* dispatchWorkflowCommandBatch({ maxAttempts: 3 })).toBe(1);
          expect(yield* events).toEqual(["claim", "failed:true"]);
        }),
      );
    },
  );

  layer(
    makeTestLayer(
      () => Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: "run-1" })),
      1,
      true,
      "cancel",
    ),
  )("expired cancellation deadline", (it) => {
    it.effect("fails the cancellation command without scheduling another attempt", () =>
      Effect.gen(function* () {
        expect(yield* dispatchWorkflowCommandBatch({ maxAttempts: 10 })).toBe(1);
        expect(yield* events).toEqual(["claim", "failed:true"]);
      }),
    );
  });

  layer(makeTestLayer(() => Effect.failCause(Cause.fail("permanent")), 3))(
    "throwing permanent failure materializer",
    (it) => {
      it.effect("falls back to the original failure and settles the command", () =>
        Effect.gen(function* () {
          expect(
            yield* dispatchWorkflowCommandBatch({
              maxAttempts: 3,
              materializePermanentFailure: () => {
                throw new Error("materializer failed");
              },
            }),
          ).toBe(1);
          expect(yield* events).toEqual(["claim", "failed:true"]);
          expect(yield* failure).toEqual({ message: "permanent" });
        }),
      );
    },
  );

  layer(makeTestLayer(() => Effect.failCause(Cause.fail("stale")), 3, false))(
    "stale exhausted delivery",
    (it) => {
      it.effect("does not fail the run after lease settlement is rejected", () =>
        Effect.gen(function* () {
          expect(yield* dispatchWorkflowCommandBatch({ maxAttempts: 3 })).toBe(1);
          expect(yield* events).toEqual(["claim", "failed:false"]);
        }),
      );
    },
  );

  it.effect("does not retry or write a post-deadline cancellation failure", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const acceptedAt = now - Duration.toMillis(Duration.minutes(11));
      const expiredCancel: WorkflowCommand = {
        ...command(1, "cancel"),
        payload: { acceptedAtEpochMs: acceptedAt },
        acceptedAtEpochMs: acceptedAt,
      };
      const testLayer = makeTestLayer(
        () => Effect.fail(new Error("read-only acknowledgement failed")),
        1,
        true,
        "cancel",
        expiredCancel,
      );
      const observed = yield* Effect.gen(function* () {
        expect(yield* dispatchWorkflowCommandBatch({ maxAttempts: 10 })).toBe(1);
        return yield* events;
      }).pipe(Effect.provide(testLayer));

      expect(observed).toEqual(["claim"]);
    }),
  );

  it.effect(
    "keeps malformed cancellation payloads inside their immutable accepted-at deadline",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const acceptedAt = now - Duration.toMillis(Duration.minutes(11));
        const malformedCancel: WorkflowCommand = {
          ...command(1, "cancel"),
          payload: { malformed: true },
          acceptedAtEpochMs: acceptedAt,
        };
        const observed = yield* Effect.gen(function* () {
          expect(
            yield* dispatchWorkflowCommandBatch({
              maxAttempts: 10,
              retryDelay: () => Duration.zero,
            }),
          ).toBe(1);
          return yield* events;
        }).pipe(
          Effect.provide(
            makeTestLayer(
              () => Effect.fail(new Error("malformed cancellation cannot be acknowledged")),
              1,
              true,
              "cancel",
              malformedCancel,
            ),
          ),
        );

        expect(observed).toEqual(["claim"]);
      }),
  );

  it.effect("bounds cancellation command failure persistence by the remaining deadline", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const acceptedAt = now - Duration.toMillis(Duration.minutes(9));
      const cancel: WorkflowCommand = {
        ...command(3, "cancel"),
        payload: { acceptedAtEpochMs: acceptedAt },
        acceptedAtEpochMs: acceptedAt,
      };
      const persistenceStarted = yield* Deferred.make<void>();
      const releasePersistence = yield* Deferred.make<void>();
      let persistenceCompleted = false;
      const testLayer = makeTestLayer(
        () => Effect.fail(new Error("permanent cancellation failure")),
        3,
        true,
        "cancel",
        cancel,
        () =>
          Deferred.succeed(persistenceStarted, undefined).pipe(
            Effect.andThen(Effect.uninterruptible(Deferred.await(releasePersistence))),
            Effect.tap(() => Effect.sync(() => void (persistenceCompleted = true))),
            Effect.as(true),
          ),
      );
      const fiber = yield* Effect.forkChild(
        Effect.gen(function* () {
          yield* dispatchWorkflowCommandBatch({ maxAttempts: 3 });
          return yield* events;
        }).pipe(Effect.provide(testLayer)),
      );

      yield* Deferred.await(persistenceStarted);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Effect.yieldNow;
      const completedBeforeUnblock = fiber.pollUnsafe() !== undefined;
      yield* Deferred.succeed(releasePersistence, undefined);
      const observed = yield* Fiber.join(fiber);

      expect(completedBeforeUnblock).toBe(true);
      expect(persistenceCompleted).toBe(false);
      expect(observed).toEqual(["claim"]);
    }),
  );
});

it.effect("does not forgive arbitrary failures just because the claim clock is ahead", () =>
  Effect.gen(function* () {
    const claimed = { ...command(1, "cancel"), acceptedAtEpochMs: 100, maxAttempts: 1 };
    const observed = yield* dispatchWorkflowCommandBatch({ maxAttempts: 1 }).pipe(
      Effect.andThen(events),
      Effect.provide(
        makeTestLayer(() => Effect.fail(new Error("invalid command")), 1, true, "cancel", claimed),
      ),
    );
    expect(observed).toEqual(["claim", "failed:true"]);
  }),
);
