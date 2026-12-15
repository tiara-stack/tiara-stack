import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
} from "effect";
import { expect, it, layer } from "@effect/vitest";
import { ClusterError } from "effect/unstable/cluster";
import { SqlError } from "effect/unstable/sql";
import { Workflow, WorkflowEngine } from "effect/unstable/workflow";
import { TestClock } from "effect/testing";
import { dispatchWorkflowCommandBatch, WorkflowCommandExecutor } from "./dispatcher";
import { acceptedChildFinalizationDeadline } from "./contract";
import { runEffectBeforeDeadline } from "./internal/deadline";
import {
  makeWorkflowRuntime,
  reconcileWorkflowRuns,
  workflowRuntimeCommandExecutorLayer,
  workflowRuntimeLayer,
} from "./runtime";
import {
  WorkflowStore,
  WorkflowCancellationDeadlineExpired,
  WorkflowStartAcceptanceUncertain,
  type WorkflowCommand,
  type WorkflowRun,
  type WorkflowRunCursor,
  type WorkflowReconciliationSnapshot,
  type WorkflowStoreService,
} from "./store";

const TestWorkflow = Workflow.make({
  name: "example.v1",
  payload: Schema.Struct({ value: Schema.String }),
  idempotencyKey: ({ value }) => value,
});

const stuckRun: WorkflowRun = {
  runId: "run-1",
  workflowName: TestWorkflow.name,
  definitionVersion: "1",
  executionId: "execution-1",
  status: "running",
  result: null,
  error: null,
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

type MarkedRun = {
  readonly runId: string;
  readonly status: string;
  readonly error: unknown;
};

type PollMethod = WorkflowEngine.WorkflowEngine["Service"]["poll"];
type MarkRunMethod = WorkflowStore["Service"]["markRun"];
type ListRunsMethod = WorkflowStore["Service"]["listRuns"];

interface StoreOverrides {
  readonly listRuns?: ListRunsMethod | undefined;
  readonly markRun?: MarkRunMethod | undefined;
  readonly getRunForReconciliation?: WorkflowStoreService["getRunForReconciliation"] | undefined;
  readonly markRunFromReconciliation?:
    | WorkflowStoreService["markRunFromReconciliation"]
    | undefined;
}

const defaultCancellationReadMethods = (
  overrides: Partial<WorkflowStore["Service"]>,
  getRun: WorkflowStore["Service"]["getRun"],
) => ({
  getRunForReconciliation:
    overrides.getRunForReconciliation ??
    ((run) =>
      Predicate.isNotUndefined(run.createdAt)
        ? Effect.succeed({ run: { ...run, createdAt: run.createdAt }, cancellation: undefined })
        : Effect.succeed(undefined)),
  getRunForCurrentCancellationAcknowledgement:
    overrides.getRunForCurrentCancellationAcknowledgement ?? ((command) => getRun(command.runId)),
  hasCancellationRequest: overrides.hasCancellationRequest ?? (() => Effect.succeed(false)),
});

const defaultClaimStartMethods = (overrides: Partial<WorkflowStore["Service"]>) => ({
  beginClaimedStart: overrides.beginClaimedStart ?? (() => Effect.succeed(true)),
  suppressUnclaimedStart: overrides.suppressUnclaimedStart ?? (() => Effect.succeed(false)),
  suppressClaimedStart: overrides.suppressClaimedStart ?? (() => Effect.succeed(false)),
});

const defaultRunPersistenceMethods = (
  overrides: Partial<WorkflowStore["Service"]>,
  markRun: WorkflowStore["Service"]["markRun"],
) => ({
  markAcceptedStart:
    overrides.markAcceptedStart ??
    ((command) => markRun(command.runId, "running").pipe(Effect.as(true))),
  markRunBeforeDeadline:
    overrides.markRunBeforeDeadline ??
    (({ runId }, status, deadline, details) =>
      Effect.clockWith((clock) => clock.currentTimeMillis).pipe(
        Effect.flatMap((now) =>
          now > deadline
            ? Effect.succeed(false)
            : markRun(runId, status, details).pipe(Effect.as(true)),
        ),
      )),
  markRunFromReconciliation:
    overrides.markRunFromReconciliation ??
    ((snapshot, status, _operationDeadline, details) =>
      markRun(snapshot.run.runId, status, details).pipe(Effect.as(true))),
});

const testWorkflowStoreLayer = (overrides: Partial<WorkflowStore["Service"]>) => {
  const markRun = overrides.markRun ?? (() => Effect.void);
  const getRun = overrides.getRun ?? (() => Effect.succeed(undefined));
  return Layer.mock(WorkflowStore)({
    ...overrides,
    ...defaultCancellationReadMethods(overrides, getRun),
    ...defaultClaimStartMethods(overrides),
    ...defaultRunPersistenceMethods(overrides, markRun),
  });
};

const runReconcile = (
  poll: PollMethod,
  marked: Ref.Ref<ReadonlyArray<MarkedRun>>,
  overrides: StoreOverrides = {},
  cursor?: Ref.Ref<WorkflowRunCursor | undefined>,
  materializeFailure?: () => never,
) => {
  const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({ poll });
  const storeLayer = testWorkflowStoreLayer({
    listRuns: overrides.listRuns ?? (() => Effect.succeed([stuckRun])),
    markRun:
      overrides.markRun ??
      ((runId, status, details) =>
        Ref.update(marked, (current) => [...current, { runId, status, error: details?.error }])),
    ...(Predicate.isUndefined(overrides.getRunForReconciliation)
      ? {}
      : { getRunForReconciliation: overrides.getRunForReconciliation }),
    ...(Predicate.isUndefined(overrides.markRunFromReconciliation)
      ? {}
      : { markRunFromReconciliation: overrides.markRunFromReconciliation }),
  });

  return reconcileWorkflowRuns({ cursor }).pipe(
    Effect.provide(workflowRuntimeLayer({ workflows: [TestWorkflow], materializeFailure })),
    Effect.provide(engineLayer),
    Effect.provide(storeLayer),
  );
};

const dispatchAcceptedStartWithPersistenceFailure = (
  markAcceptedStart: WorkflowStoreService["markAcceptedStart"],
) =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const acceptanceWrites = yield* Ref.make(0);
    const interrupts = yield* Ref.make(0);
    const retries = yield* Ref.make(0);
    const failures = yield* Ref.make(0);
    const deliveries = yield* Ref.make(0);
    const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const command: WorkflowCommand = {
      commandId: "start:run-accepted-uncertain",
      runId: "run-accepted-uncertain",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-accepted-uncertain",
      kind: "start",
      payload: { value: "accepted" },
      status: "delivering",
      attempts: 3,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 3,
      acceptedAtEpochMs,
    };
    const workflow = {
      ...TestWorkflow,
      execute: () => Ref.update(starts, (count) => count + 1).pipe(Effect.as(command.executionId)),
      poll: () => Effect.succeedNone,
      interrupt: () => Ref.update(interrupts, (n) => n + 1),
      resume: () => Effect.void,
    };
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Ref.update(interrupts, (n) => n + 1),
      poll: () => Effect.succeedNone,
    });
    const storeLayer = testWorkflowStoreLayer({
      claim: () => Effect.succeed([command]),
      beginClaimedStart: () => Effect.succeed(true),
      markAcceptedStart: (claimed, onRefused) =>
        Ref.update(acceptanceWrites, (count) => count + 1).pipe(
          Effect.andThen(markAcceptedStart(claimed, onRefused)),
        ),
      retryCommand: () => Ref.update(retries, (count) => count + 1).pipe(Effect.as(true)),
      failCommand: () => Ref.update(failures, (count) => count + 1).pipe(Effect.as(true)),
      markCommandDelivered: () =>
        Ref.update(deliveries, (count) => count + 1).pipe(Effect.as(true)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [workflow] })),
      Layer.provide(engineLayer),
      Layer.provideMerge(storeLayer),
    );
    const dispatchExit = yield* Effect.exit(
      dispatchWorkflowCommandBatch({ batchSize: 1, concurrency: 1 }).pipe(
        Effect.provide(runtimeLayer),
      ),
    );
    expect(yield* Ref.get(interrupts)).toBe(0);
    return {
      dispatchExit,
      starts: yield* Ref.get(starts),
      acceptanceWrites: yield* Ref.get(acceptanceWrites),
      retries: yield* Ref.get(retries),
      failures: yield* Ref.get(failures),
      deliveries: yield* Ref.get(deliveries),
    };
  });

const expectMarkedFailed = (marks: ReadonlyArray<MarkedRun>, message: string) => {
  expect(marks).toHaveLength(1);
  expect(marks[0]?.runId).toBe("run-1");
  expect(marks[0]?.status).toBe("failed");
  const error = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String }))(
    marks[0]?.error,
  );
  expect(error.message).toContain(message);
};

it.effect("returns an absolute deadline result while the observed effect is uninterruptible", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const deadline = now + Duration.toMillis(Duration.minutes(1));
    const operation = Effect.gen(function* () {
      yield* Deferred.succeed(started, undefined);
      yield* Effect.uninterruptible(Deferred.await(release));
      return "late";
    });
    const fiber = yield* runEffectBeforeDeadline(operation, deadline).pipe(Effect.forkChild);

    try {
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Effect.yieldNow;
      expect(fiber.pollUnsafe()).not.toBeUndefined();
      const result = yield* Fiber.join(fiber);
      expect(result).toEqual({ _tag: "TimedOut", deadline });
    } finally {
      yield* Deferred.succeed(release, undefined);
    }
  }),
);

it.effect("observes success and failure against the original accepted-child deadline", () =>
  Effect.gen(function* () {
    const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const deadline = acceptedChildFinalizationDeadline(acceptedAt);
    yield* TestClock.adjust(Duration.minutes(5));
    const success = yield* runEffectBeforeDeadline(Effect.succeed("observed"), deadline);
    expect(success).toEqual({
      _tag: "Completed",
      exit: Exit.succeed("observed"),
      completedAt: acceptedAt + 300_000,
    });
    yield* TestClock.adjust(Duration.millis(299_999));
    const failure = yield* runEffectBeforeDeadline(Effect.fail("unavailable"), deadline);
    if (failure._tag !== "Completed") throw new Error("Expected a timely failure");
    expect(failure.completedAt).toBe(deadline - 1);
    expect(Exit.isFailure(failure.exit) && Cause.squash(failure.exit.cause)).toBe("unavailable");
    yield* TestClock.adjust(Duration.millis(1));
    expect(acceptedChildFinalizationDeadline(acceptedAt)).toBe(deadline);
    expect(yield* runEffectBeforeDeadline(Effect.die("unexpected start"), deadline)).toEqual({
      _tag: "TimedOut",
      deadline,
    });
  }),
);

it.effect("does not start expired or non-finite observations", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    let starts = 0;
    const operation = Effect.sync(() => ++starts);
    for (const deadline of [now - 1, now, NaN, Infinity, -Infinity]) {
      expect(yield* runEffectBeforeDeadline(operation, deadline)).toEqual({
        _tag: "TimedOut",
        deadline,
      });
    }
    expect(starts).toBe(0);
  }),
);

it.effect("signals the observed fiber when the observer is interrupted", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const operation = Deferred.succeed(started, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
    );
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const observer = yield* Effect.forkChild(runEffectBeforeDeadline(operation, now + 5_000));
    yield* Deferred.await(started);
    yield* Fiber.interrupt(observer);
    expect(Exit.hasInterrupts(yield* Fiber.await(observer))).toBe(true);
    yield* Deferred.await(stopped);
  }),
);

it.effect("bounds an uninterruptible engine interrupt by the accepted child final deadline", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(5));
    const interruptStarted = yield* Deferred.make<void>();
    const releaseInterrupt = yield* Deferred.make<void>();
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () =>
        Deferred.succeed(interruptStarted, undefined).pipe(
          Effect.andThen(Effect.uninterruptible(Deferred.await(releaseInterrupt))),
        ),
      poll: () => Effect.succeedNone,
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
      markRun: (runId, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { acceptedAtEpochMs: acceptedAt },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const execution = Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));
    const fiber = yield* Effect.exit(execution).pipe(Effect.forkDetach);

    const interruptStart = yield* Effect.raceFirst(
      Deferred.await(interruptStarted).pipe(Effect.as({ _tag: "Requested" } as const)),
      Fiber.join(fiber).pipe(Effect.map((exit) => ({ _tag: "Finished", exit }) as const)),
    );
    let interruptStartResult = "requested";
    if (interruptStart._tag === "Finished") {
      interruptStartResult = Exit.isFailure(interruptStart.exit)
        ? Cause.pretty(interruptStart.exit.cause)
        : "finished without interrupt";
    }
    expect(interruptStartResult).toBe("requested");
    yield* TestClock.adjust(Duration.minutes(5));
    yield* Effect.yieldNow;

    yield* Effect.ensuring(
      Effect.gen(function* () {
        const outerFiberExit = fiber.pollUnsafe();
        expect(outerFiberExit).not.toBeUndefined();
        if (outerFiberExit === undefined) return;
        expect(Exit.isSuccess(outerFiberExit)).toBe(true);
        if (Exit.isFailure(outerFiberExit)) return;
        const executorExit = outerFiberExit.value;
        expect(Exit.isFailure(executorExit)).toBe(true);
        if (Exit.isFailure(executorExit)) {
          const error = Option.getOrThrow(Cause.findErrorOption(executorExit.cause));
          expect(error).toBeInstanceOf(WorkflowCancellationDeadlineExpired);
          if (error instanceof WorkflowCancellationDeadlineExpired)
            expect(error.runId).toBe("run-1");
        }
        expect(yield* Ref.get(marked)).toEqual([]);
      }),
      Deferred.succeed(releaseInterrupt, undefined),
    );
  }),
);

it.effect("bounds unclaimed-start suppression by the immutable child deadline", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(5));
    const suppressionStarted = yield* Deferred.make<void>();
    const releaseSuppression = yield* Deferred.make<void>();
    let suppressionCompleted = false;
    let interrupts = 0;
    let pollCalls = 0;
    let terminalWrites = 0;
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.sync(() => void interrupts++),
      poll: () => Effect.sync(() => void pollCalls++).pipe(Effect.as(Option.none())),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
      suppressUnclaimedStart: () =>
        Deferred.succeed(suppressionStarted, undefined).pipe(
          Effect.andThen(Effect.uninterruptible(Deferred.await(releaseSuppression))),
          Effect.tap(() => Effect.sync(() => void (suppressionCompleted = true))),
          Effect.as(true),
        ),
      markRunBeforeDeadline: () => Effect.sync(() => void terminalWrites++).pipe(Effect.as(true)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const cancellation: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { acceptedAtEpochMs: acceptedAt },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const execution = Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(cancellation);
    }).pipe(Effect.provide(runtimeLayer));
    const fiber = yield* Effect.forkChild(Effect.exit(execution));

    yield* Deferred.await(suppressionStarted);
    yield* TestClock.adjust(Duration.minutes(5));
    yield* Effect.yieldNow;
    const completedBeforeUnblock = fiber.pollUnsafe() !== undefined;
    yield* Deferred.succeed(releaseSuppression, undefined);
    const result = yield* Fiber.join(fiber);

    expect(completedBeforeUnblock).toBe(true);
    expect(Exit.isFailure(result)).toBe(true);
    expect(suppressionCompleted).toBe(false);
    expect(interrupts).toBe(0);
    expect(pollCalls).toBe(0);
    expect(terminalWrites).toBe(0);
  }),
);

it.effect("recovers a legacy null-payload cancellation from the exact durable run", () =>
  Effect.gen(function* () {
    let runReads = 0;
    let interrupts = 0;
    const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.sync(() => void interrupts++),
      poll: () =>
        Effect.succeedSome(new Workflow.Complete({ exit: Exit.failCause(Cause.interrupt()) })),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () =>
        Effect.sync(() => void runReads++).pipe(
          Effect.andThen(
            Effect.succeed({
              ...stuckRun,
              createdAt: new Date(acceptedAt),
            }),
          ),
        ),
      markRun: (runId, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: null,
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const result = yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer), Effect.exit);

    expect(Exit.isSuccess(result)).toBe(true);
    expect(runReads).toBe(2);
    expect(interrupts).toBe(1);
    expect(yield* Ref.get(marked)).toEqual(["run-1:cancelled"]);
  }),
);

it.effect("uses claimed run metadata for arbitrary cancellation payloads and terminal proof", () =>
  Effect.gen(function* () {
    const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const payload = {
      reason: "operator request",
      acceptedAtEpochMs: acceptedAtEpochMs + Duration.toMillis(Duration.minutes(1)),
    };
    const terminalWrites = yield* Ref.make<ReadonlyArray<string>>([]);
    let acceptedAtSeen: number | undefined;
    let deadlineSeen: number | undefined;
    let interruptCalls = 0;
    let pollCalls = 0;
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.sync(() => void interruptCalls++),
      poll: () =>
        Effect.sync(() => void pollCalls++).pipe(
          Effect.andThen(
            Effect.succeedSome(new Workflow.Complete({ exit: Exit.failCause(Cause.interrupt()) })),
          ),
        ),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAtEpochMs) }),
      suppressUnclaimedStart: (input) =>
        Effect.sync(() => {
          acceptedAtSeen = input.acceptedAtEpochMs;
          deadlineSeen = input.deadlineEpochMs;
          return false;
        }),
      markRunBeforeDeadline: ({ runId }, status) =>
        Ref.update(terminalWrites, (current) => [...current, `${runId}:${status}`]).pipe(
          Effect.as(true),
        ),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload,
      acceptedAtEpochMs,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };

    const result = yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer), Effect.exit);

    expect(Exit.isSuccess(result)).toBe(true);
    expect(command.payload).toEqual(payload);
    expect(acceptedAtSeen).toBe(acceptedAtEpochMs);
    expect(deadlineSeen).toBe(acceptedAtEpochMs + Duration.toMillis(Duration.minutes(10)));
    expect(interruptCalls).toBe(1);
    expect(pollCalls).toBe(1);
    expect(yield* Ref.get(terminalWrites)).toEqual(["run-1:cancelled"]);
  }),
);

it.effect("fails closed when a cancellation lacks its claimed acceptance metadata", () =>
  Effect.gen(function* () {
    const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    let runReads = 0;
    let interruptCalls = 0;
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.sync(() => void interruptCalls++),
      poll: () => Effect.succeedNone,
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.sync(() => void runReads++).pipe(Effect.as(undefined)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-missing-acceptance",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { acceptedAtEpochMs },
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const result = yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer), Effect.exit);

    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) {
      expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toMatchObject({
        message: "Cancellation command is missing its claimed acceptance time",
      });
    }
    expect(runReads).toBe(0);
    expect(interruptCalls).toBe(0);
  }),
);

it.effect("consumes atomic never-claimed suppression without interrupting the engine", () =>
  Effect.gen(function* () {
    const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const interruptions = yield* Ref.make(0);
    const polls = yield* Ref.make(0);
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Ref.update(interruptions, (count) => count + 1),
      poll: () => Ref.update(polls, (count) => count + 1).pipe(Effect.as(Option.none())),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () =>
        Effect.succeed({ ...stuckRun, status: "pending", createdAt: new Date(acceptedAt) }),
      suppressUnclaimedStart: () => Effect.succeed(true),
      markRunBeforeDeadline: ({ runId }, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]).pipe(Effect.as(true)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: {
        reason: "operator request",
        acceptedAtEpochMs: acceptedAt + Duration.toMillis(Duration.minutes(1)),
      },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };

    yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));

    expect(yield* Ref.get(interruptions)).toBe(0);
    expect(yield* Ref.get(polls)).toBe(0);
    expect(yield* Ref.get(marked)).toEqual([]);
  }),
);

it.effect("does not execute a claimed start after its durable cancellation request exists", () =>
  Effect.gen(function* () {
    const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    let startCalls = 0;
    let runWrites = 0;
    let suppressionProofs = 0;
    const workflow = {
      ...TestWorkflow,
      execute: () => Effect.sync(() => void startCalls++).pipe(Effect.as("execution-1")),
      poll: () => Effect.succeedNone,
      interrupt: () => Effect.void,
      resume: () => Effect.void,
    };
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.void,
      poll: () => Effect.succeedNone,
    });
    const storeLayer = testWorkflowStoreLayer({
      beginClaimedStart: () => Effect.succeed(false),
      suppressClaimedStart: (claimed) =>
        Effect.sync(() => {
          expect(claimed.attempts).toBe(1);
          suppressionProofs++;
        }).pipe(Effect.as(true)),
      markRun: () => Effect.sync(() => void runWrites++),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [workflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "start:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "start",
      payload: { value: "accepted" },
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
      acceptedAtEpochMs,
    };

    yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));

    expect(startCalls).toBe(0);
    expect(suppressionProofs).toBe(1);
    expect(runWrites).toBe(0);
  }),
);

it.effect(
  "does not infer a claimed-start skip after a prior attempt may have reached the engine",
  () =>
    Effect.gen(function* () {
      let startCalls = 0;
      let suppressionCalls = 0;
      const workflow = {
        ...TestWorkflow,
        execute: () => Effect.sync(() => void startCalls++).pipe(Effect.as("execution-1")),
        poll: () => Effect.succeedNone,
        interrupt: () => Effect.void,
        resume: () => Effect.void,
      };
      const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [workflow] })),
        Layer.provide(
          Layer.mock(WorkflowEngine.WorkflowEngine)({
            interrupt: () => Effect.void,
            poll: () => Effect.succeedNone,
          }),
        ),
        Layer.provide(
          testWorkflowStoreLayer({
            beginClaimedStart: () => Effect.succeed(false),
            suppressClaimedStart: () =>
              Effect.sync(() => void suppressionCalls++).pipe(Effect.as(false)),
          }),
        ),
      );
      const command: WorkflowCommand = {
        commandId: "start:run-1",
        runId: "run-1",
        workflowName: TestWorkflow.name,
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "start",
        payload: { value: "accepted" },
        status: "delivering",
        attempts: 2,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 2,
        acceptedAtEpochMs: yield* Effect.clockWith((clock) => clock.currentTimeMillis),
      };
      const result = yield* Effect.gen(function* () {
        const executor = yield* WorkflowCommandExecutor;
        yield* executor.execute(command);
      }).pipe(Effect.provide(runtimeLayer), Effect.exit);

      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toBeInstanceOf(
          WorkflowStartAcceptanceUncertain,
        );
      }
      expect(startCalls).toBe(0);
      expect(suppressionCalls).toBe(0);
    }),
);

it.effect("records accepted engine execution when cancellation arrives during acceptance", () =>
  Effect.gen(function* () {
    const acceptedAtEpochMs = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    let startCalls = 0;
    let runWrites = 0;
    let cancellationArrivedDuringExecute = false;
    const workflow = {
      ...TestWorkflow,
      execute: () =>
        Effect.sync(() => {
          startCalls++;
          cancellationArrivedDuringExecute = true;
        }).pipe(Effect.as("execution-1")),
      poll: () => Effect.succeedNone,
      interrupt: () => Effect.void,
      resume: () => Effect.void,
    };
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.void,
      poll: () => Effect.succeedNone,
    });
    const storeLayer = testWorkflowStoreLayer({
      beginClaimedStart: () => Effect.succeed(true),
      hasCancellationRequest: () => Effect.sync(() => cancellationArrivedDuringExecute),
      markRun: () => Effect.sync(() => void runWrites++),
      markAcceptedStart: () =>
        Effect.sync(() => {
          expect(cancellationArrivedDuringExecute).toBe(true);
          runWrites++;
        }).pipe(Effect.as(true)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [workflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "start:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "start",
      payload: { value: "accepted" },
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
      acceptedAtEpochMs,
    };

    yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));

    expect(startCalls).toBe(1);
    expect(runWrites).toBe(1);
  }),
);

it.effect(
  "keeps mixed accepted-start persistence failure uncertain at the final dispatch attempt",
  () =>
    Effect.gen(function* () {
      const databaseFailure = new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          cause: new Error("accepted start write acknowledgement failed"),
          message: "accepted start write failed",
          operation: "persist accepted workflow start",
        }),
      });
      const mixedCause = Cause.combine(Cause.fail(databaseFailure), Cause.interrupt());
      const result = yield* dispatchAcceptedStartWithPersistenceFailure(() =>
        Effect.failCause(mixedCause),
      );

      expect(Exit.isSuccess(result.dispatchExit)).toBe(true);
      expect(result.starts).toBe(1);
      expect(result.acceptanceWrites).toBe(1);
      expect(result.retries).toBe(0);
      expect(result.failures).toBe(0);
      expect(result.deliveries).toBe(0);
    }),
);

it.effect("propagates pure accepted-start interruption without settling the command", () =>
  Effect.gen(function* () {
    const result = yield* dispatchAcceptedStartWithPersistenceFailure(() => Effect.interrupt);

    expect(Exit.isFailure(result.dispatchExit)).toBe(true);
    if (Exit.isFailure(result.dispatchExit))
      expect(Cause.hasInterruptsOnly(result.dispatchExit.cause)).toBe(true);
    expect(result.starts).toBe(1);
    expect(result.acceptanceWrites).toBe(1);
    expect(result.retries).toBe(0);
    expect(result.failures).toBe(0);
    expect(result.deliveries).toBe(0);
  }),
);

it.effect("keeps an ordinary accepted-start persistence failure fenced", () =>
  Effect.gen(function* () {
    const databaseFailure = new SqlError.SqlError({
      reason: new SqlError.UnknownError({
        cause: new Error("accepted start write failed"),
        message: "accepted start write failed",
        operation: "persist accepted workflow start",
      }),
    });
    const result = yield* dispatchAcceptedStartWithPersistenceFailure(() =>
      Effect.fail(databaseFailure),
    );

    expect(Exit.isSuccess(result.dispatchExit)).toBe(true);
    expect(result.starts).toBe(1);
    expect(result.acceptanceWrites).toBe(1);
    expect(result.retries).toBe(0);
    expect(result.failures).toBe(0);
    expect(result.deliveries).toBe(0);
  }),
);

for (const refused of [true, false])
  it.effect(
    `keeps a post-deadline engine acceptance uncertain without a run write refused=${refused}`,
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const executeStarted = yield* Deferred.make<void>();
        const releaseExecute = yield* Deferred.make<void>();
        const interrupted: string[] = [];
        let executeCalls = 0;
        let runWrites = 0;
        let cancellationArrivedDuringExecute = false;
        const workflow = {
          ...TestWorkflow,
          execute: () =>
            Effect.gen(function* () {
              executeCalls++;
              yield* Deferred.succeed(executeStarted, undefined);
              yield* Deferred.await(releaseExecute);
              return "execution-1";
            }),
          poll: () => Effect.succeedNone,
          interrupt: (id: string) =>
            Effect.sync(() => {
              interrupted.push(id);
            }),
          resume: () => Effect.void,
        };
        const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
          Layer.provide(workflowRuntimeLayer({ workflows: [workflow] })),
          Layer.provide(
            Layer.mock(WorkflowEngine.WorkflowEngine)({
              interrupt: () => Effect.void,
              poll: () => Effect.succeedNone,
            }),
          ),
          Layer.provide(
            testWorkflowStoreLayer({
              beginClaimedStart: () => Effect.succeed(true),
              markRun: () => Effect.sync(() => void runWrites++),
              markAcceptedStart: (claimed, onRefused) =>
                Effect.sync(() => {
                  expect(cancellationArrivedDuringExecute).toBe(true);
                  return false;
                }).pipe(
                  Effect.tap(() =>
                    refused && claimed === command ? (onRefused ?? Effect.void) : Effect.void,
                  ),
                ),
            }),
          ),
        );
        const command: WorkflowCommand = {
          commandId: "start:run-1",
          runId: "run-1",
          workflowName: TestWorkflow.name,
          definitionVersion: "1",
          executionId: "execution-1",
          kind: "start",
          payload: { value: "accepted" },
          status: "delivering",
          attempts: 1,
          maxAttempts: 3,
          leaseOwner: "worker-1",
          leaseToken: 1,
          acceptedAtEpochMs: now,
        };
        const execution = Effect.gen(function* () {
          const executor = yield* WorkflowCommandExecutor;
          yield* executor.execute(command);
        }).pipe(Effect.provide(runtimeLayer));
        const fiber = yield* Effect.forkChild(execution);
        yield* Deferred.await(executeStarted);
        yield* TestClock.adjust(Duration.minutes(9));
        cancellationArrivedDuringExecute = true;
        yield* TestClock.adjust(Duration.minutes(1));
        yield* TestClock.adjust(Duration.millis(1));
        yield* Deferred.succeed(releaseExecute, undefined);
        const result = yield* Fiber.join(fiber).pipe(Effect.exit);

        expect(Exit.isFailure(result)).toBe(true);
        if (Exit.isFailure(result)) {
          expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toBeInstanceOf(
            WorkflowStartAcceptanceUncertain,
          );
        }
        expect(executeCalls).toBe(1);
        expect(runWrites).toBe(0);
        expect(interrupted).toEqual(refused ? ["execution-1"] : []);
      }),
  );

it.effect("repeats the exact interrupt while a previously claimed start becomes accepted", () =>
  Effect.gen(function* () {
    const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const secondInterrupt = yield* Deferred.make<void>();
    const firstPoll = yield* Deferred.make<void>();
    const interruptCount = yield* Ref.make(0);
    const accepted = yield* Ref.make(false);
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () =>
        Ref.updateAndGet(interruptCount, (count) => count + 1).pipe(
          Effect.tap((count) => (count === 2 ? Ref.set(accepted, true) : Effect.void)),
          Effect.tap((count) =>
            count === 2 ? Deferred.succeed(secondInterrupt, undefined) : Effect.void,
          ),
        ),
      poll: () =>
        Deferred.succeed(firstPoll, undefined).pipe(
          Effect.andThen(
            Ref.get(accepted).pipe(
              Effect.map((isAccepted) =>
                isAccepted
                  ? Option.some(new Workflow.Complete({ exit: Exit.failCause(Cause.interrupt()) }))
                  : Option.none(),
              ),
            ),
          ),
        ),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
      suppressUnclaimedStart: () => Effect.succeed(false),
      markRunBeforeDeadline: ({ runId }, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]).pipe(Effect.as(true)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { reason: "operator request" },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const execution = Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));
    const fiber = yield* Effect.forkChild(execution);

    yield* Deferred.await(firstPoll);
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.yieldNow;
    yield* Deferred.await(secondInterrupt);
    yield* Fiber.join(fiber);
    expect(yield* Ref.get(interruptCount)).toBe(2);
    expect(yield* Ref.get(marked)).toEqual(["run-1:cancelled"]);
  }),
);

it.effect("acknowledges only an exact terminal legacy run inside the original deadline", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(11));
    const interrupts = yield* Ref.make(0);
    const marks = yield* Ref.make(0);
    const terminalRun: WorkflowRun = {
      ...stuckRun,
      status: "succeeded",
      createdAt: new Date(acceptedAt),
      updatedAt: new Date(acceptedAt + Duration.toMillis(Duration.minutes(10))),
    };
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Ref.update(interrupts, (count) => count + 1),
      poll: () => Effect.succeedNone,
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed(terminalRun),
      markRunBeforeDeadline: () => Ref.update(marks, (count) => count + 1).pipe(Effect.as(true)),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: null,
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));

    expect(yield* Ref.get(interrupts)).toBe(0);
    expect(yield* Ref.get(marks)).toBe(0);
  }),
);

it.effect("does not cancel a nonterminal or late-updated legacy run after its deadline", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(11));
    const deadline = acceptedAt + Duration.toMillis(Duration.minutes(10));
    for (const run of [
      { ...stuckRun, status: "running" as const, updatedAt: new Date(now) },
      { ...stuckRun, status: "succeeded" as const, updatedAt: new Date(deadline + 1) },
    ]) {
      let interrupts = 0;
      let suppressions = 0;
      const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
        interrupt: () => Effect.sync(() => void interrupts++),
        poll: () => Effect.succeedNone,
      });
      const storeLayer = testWorkflowStoreLayer({
        getRun: () => Effect.succeed({ ...run, createdAt: new Date(acceptedAt) }),
        suppressUnclaimedStart: () => Effect.sync(() => void suppressions++).pipe(Effect.as(false)),
      });
      const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
        Layer.provide(engineLayer),
        Layer.provide(storeLayer),
      );
      const command: WorkflowCommand = {
        commandId: "cancel:run-1",
        runId: "run-1",
        workflowName: TestWorkflow.name,
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "cancel",
        payload: null,
        acceptedAtEpochMs: acceptedAt,
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 1,
      };
      const result = yield* Effect.gen(function* () {
        const executor = yield* WorkflowCommandExecutor;
        yield* executor.execute(command);
      }).pipe(Effect.provide(runtimeLayer), Effect.exit);

      expect(Exit.isFailure(result)).toBe(true);
      expect(interrupts).toBe(0);
      expect(suppressions).toBe(0);
    }
  }),
);

it.effect("surfaces an expired unresolved cancellation without polling or writing", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const deadline = now - 1;
    const acceptedAt = deadline - Duration.toMillis(Duration.minutes(10));
    const run = {
      ...stuckRun,
      createdAt: new Date(acceptedAt),
      cancellationDeadline: new Date(deadline),
    };
    const marks = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
    let pollAttempts = 0;
    const poll: PollMethod = () =>
      Effect.sync(() => void pollAttempts++).pipe(Effect.andThen(Effect.die("must not poll")));

    const result = yield* runReconcile(poll, marks, {
      listRuns: () => Effect.succeed([run]),
      getRunForReconciliation: () =>
        Effect.succeed({
          run: { ...run, createdAt: run.createdAt },
          cancellation: {
            commandId: "cancel:run-1",
            attempts: 1,
            leaseOwner: "worker-1",
            leaseToken: 1,
            acceptedAtEpochMs: acceptedAt,
            payloadJson: JSON.stringify({ reason: "operator request" }),
            legacyNullPayload: false,
          },
        }),
    });

    expect(result).toBe(1);
    expect(pollAttempts).toBe(0);
    expect(yield* Ref.get(marks)).toEqual([]);
  }),
);

it.effect("normalizes post-deadline read failures and identity uncertainty", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(11));
    const readError = new SqlError.SqlError({
      reason: new SqlError.UnknownError({
        cause: new Error("workflow store unavailable"),
        message: "workflow store unavailable",
        operation: "get workflow run",
      }),
    });
    const wrongIdentity = {
      ...stuckRun,
      executionId: "another-execution",
      createdAt: new Date(acceptedAt),
    };

    for (const getRun of [() => Effect.fail(readError), () => Effect.succeed(wrongIdentity)]) {
      const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
        interrupt: () => Effect.die("post-deadline cancellation must not interrupt"),
        poll: () => Effect.die("post-deadline cancellation must not poll"),
      });
      const storeLayer = testWorkflowStoreLayer({ getRun });
      const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
        Layer.provide(engineLayer),
        Layer.provide(storeLayer),
      );
      const cancellation: WorkflowCommand = {
        commandId: "cancel:run-1",
        runId: "run-1",
        workflowName: TestWorkflow.name,
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "cancel",
        payload: { acceptedAtEpochMs: acceptedAt },
        acceptedAtEpochMs: acceptedAt,
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 1,
      };
      const result = yield* Effect.gen(function* () {
        const executor = yield* WorkflowCommandExecutor;
        yield* executor.execute(cancellation);
      }).pipe(Effect.provide(runtimeLayer), Effect.exit);

      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        expect(Option.getOrUndefined(Cause.findErrorOption(result.cause))).toBeInstanceOf(
          WorkflowCancellationDeadlineExpired,
        );
      }
    }
  }),
);

it.effect(
  "keeps terminal run persistence unconfirmed when its deadline guard rejects the write",
  () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      let persistenceAttempts = 0;
      let currentToken = 1;
      let persisted: WorkflowCommand | undefined;
      const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
        interrupt: () => Effect.void,
        poll: () =>
          Effect.sync(() => {
            currentToken++;
            return Option.some(new Workflow.Complete({ exit: Exit.void }));
          }),
      });
      const storeLayer = testWorkflowStoreLayer({
        getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
        markRunBeforeDeadline: (claim) =>
          Effect.sync(() => {
            persisted = claim;
            persistenceAttempts++;
            return claim.leaseToken === currentToken;
          }),
      });
      const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
        Layer.provide(engineLayer),
        Layer.provide(storeLayer),
      );
      const command: WorkflowCommand = {
        commandId: "cancel:run-1",
        runId: "run-1",
        workflowName: TestWorkflow.name,
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "cancel",
        payload: { acceptedAtEpochMs: acceptedAt },
        acceptedAtEpochMs: acceptedAt,
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 1,
      };
      const result = yield* Effect.gen(function* () {
        const executor = yield* WorkflowCommandExecutor;
        yield* executor.execute(command);
      }).pipe(Effect.provide(runtimeLayer), Effect.exit);

      expect(Exit.isFailure(result)).toBe(true);
      expect(persistenceAttempts).toBe(1);
      expect(persisted).toEqual(command);
      expect(currentToken).toBe(2);
    }),
);

it.effect(
  "accepts an exact terminal readback only when it was updated before the cancellation deadline",
  () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const deadline = acceptedAt + Duration.toMillis(Duration.minutes(10));
      for (const updatedAt of [deadline - 1, deadline + 1]) {
        let runReads = 0;
        const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
          interrupt: () => Effect.void,
          poll: () => Effect.succeedSome(new Workflow.Complete({ exit: Exit.void })),
        });
        const storeLayer = testWorkflowStoreLayer({
          getRun: () =>
            Effect.sync(() => {
              runReads++;
              return runReads < 3
                ? { ...stuckRun, createdAt: new Date(acceptedAt) }
                : {
                    ...stuckRun,
                    status: "succeeded" as const,
                    createdAt: new Date(acceptedAt),
                    updatedAt: new Date(updatedAt),
                  };
            }),
          markRunBeforeDeadline: () => Effect.succeed(false),
        });
        const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
          Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
          Layer.provide(engineLayer),
          Layer.provide(storeLayer),
        );
        const command: WorkflowCommand = {
          commandId: "cancel:run-1",
          runId: "run-1",
          workflowName: TestWorkflow.name,
          definitionVersion: "1",
          executionId: "execution-1",
          kind: "cancel",
          payload: { acceptedAtEpochMs: acceptedAt },
          acceptedAtEpochMs: acceptedAt,
          status: "delivering",
          attempts: 1,
          maxAttempts: 3,
          leaseOwner: "worker-1",
          leaseToken: 1,
        };
        const result = yield* Effect.gen(function* () {
          const executor = yield* WorkflowCommandExecutor;
          yield* executor.execute(command);
        }).pipe(Effect.provide(runtimeLayer), Effect.exit);

        expect(runReads).toBe(3);
        expect(Exit.isSuccess(result)).toBe(updatedAt < deadline);
      }
    }),
);

it.effect("fails closed for a legacy cancellation whose durable run cannot be matched", () =>
  Effect.gen(function* () {
    let interrupts = 0,
      polls = 0;
    const reads: string[] = [];
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.sync(() => void interrupts++),
      poll: () =>
        Effect.sync(() => {
          polls++;
          return Option.none();
        }),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: (id) =>
        Effect.sync(() => {
          reads.push(id);
          return undefined;
        }),
      markRun: () => Effect.void,
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: null,
      acceptedAtEpochMs: yield* Effect.clockWith((clock) => clock.currentTimeMillis),
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const result = yield* Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer), Effect.exit);

    expect(Exit.isFailure(result)).toBe(true);
    expect(interrupts).toBe(0);
    expect(polls).toBe(0);
    expect(reads).toEqual([command.runId]);
  }),
);

it.effect(
  "rejects legacy cancellation lookup results with stale or colliding durable identities",
  () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const matchingRun = { ...stuckRun, createdAt: new Date(acceptedAt) };
      const runWithoutCreatedAt: WorkflowRun = {
        runId: matchingRun.runId,
        workflowName: matchingRun.workflowName,
        definitionVersion: matchingRun.definitionVersion,
        executionId: matchingRun.executionId,
        status: matchingRun.status,
        result: matchingRun.result,
        error: matchingRun.error,
        updatedAt: matchingRun.updatedAt,
      };
      const candidates: ReadonlyArray<WorkflowRun | undefined> = [
        undefined,
        { ...matchingRun, workflowName: "other.workflow" },
        { ...matchingRun, definitionVersion: "stale-version" },
        { ...matchingRun, executionId: "colliding-execution" },
        runWithoutCreatedAt,
      ];
      for (const candidate of candidates) {
        let interrupts = 0;
        const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
          interrupt: () => Effect.sync(() => void interrupts++),
          poll: () => Effect.succeedNone,
        });
        const storeLayer = testWorkflowStoreLayer({
          getRun: () => Effect.succeed(candidate),
          markRun: () => Effect.void,
        });
        const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
          Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
          Layer.provide(engineLayer),
          Layer.provide(storeLayer),
        );
        const command: WorkflowCommand = {
          commandId: "cancel:run-1",
          runId: "run-1",
          workflowName: TestWorkflow.name,
          definitionVersion: "1",
          executionId: "execution-1",
          kind: "cancel",
          payload: null,
          acceptedAtEpochMs: acceptedAt,
          status: "delivering",
          attempts: 1,
          maxAttempts: 3,
          leaseOwner: "worker-1",
          leaseToken: 1,
        };
        const result = yield* Effect.gen(function* () {
          const executor = yield* WorkflowCommandExecutor;
          yield* executor.execute(command);
        }).pipe(Effect.provide(runtimeLayer), Effect.exit);

        expect(Exit.isFailure(result)).toBe(true);
        if (Exit.isFailure(result)) {
          expect(Option.getOrThrow(Cause.findErrorOption(result.cause))).toMatchObject({
            message: "Cancellation command no longer matches its accepted child",
          });
        }
        expect(interrupts).toBe(0);
      }
    }),
);

it.effect("bounds an uninterruptible terminal poll by the same accepted child deadline", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(5));
    const polling = yield* Deferred.make<void>();
    const completed = yield* Deferred.make<void>();
    const releasePoll = yield* Deferred.make<void>();
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.void,
      poll: () =>
        Deferred.succeed(polling, undefined).pipe(
          Effect.andThen(
            Effect.uninterruptible(
              Deferred.await(releasePoll)
                .pipe(Effect.as(Option.some(new Workflow.Complete({ exit: Exit.void }))))
                .pipe(Effect.ensuring(Deferred.succeed(completed, undefined))),
            ),
          ),
        ),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
      markRun: (runId, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { acceptedAtEpochMs: acceptedAt },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const execution = Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));
    const fiber = yield* Effect.exit(execution).pipe(Effect.forkDetach);

    const pollStart = yield* Effect.raceFirst(
      Deferred.await(polling).pipe(Effect.as({ _tag: "Polled" } as const)),
      Fiber.join(fiber).pipe(Effect.map((exit) => ({ _tag: "Finished", exit }) as const)),
    );
    yield* Effect.ensuring(
      Effect.gen(function* () {
        expect(pollStart._tag).toBe("Polled");
        yield* TestClock.adjust(Duration.millis(300001));
        const result = yield* Fiber.join(fiber);
        expect(Exit.isFailure(result)).toBe(true);
        if (Exit.isFailure(result)) {
          const error = Option.getOrThrow(Cause.findErrorOption(result.cause));
          expect(error).toBeInstanceOf(WorkflowCancellationDeadlineExpired);
          expect(error).toMatchObject({ runId: command.runId });
        }
        yield* Deferred.succeed(releasePoll, undefined);
        yield* Deferred.await(completed);
        expect(yield* Ref.get(marked)).toEqual([]);
      }),
      Deferred.succeed(releasePoll, undefined),
    );
  }),
);

it.effect("keeps an exact-deadline terminal race consistent with its persisted mark", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(5));
    const polling = yield* Deferred.make<void>();
    const pendingPoll = yield* Effect.never.pipe(Effect.forkScoped({ startImmediately: true }));
    const terminalFiber = yield* Effect.raceFirst(
      Fiber.join(pendingPoll),
      Effect.sleep(Duration.minutes(5)).pipe(Effect.as(new Workflow.Complete({ exit: Exit.void }))),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.void,
      poll: () =>
        Deferred.succeed(polling, undefined).pipe(
          Effect.andThen(Fiber.join(terminalFiber)),
          Effect.map(Option.some),
        ),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
      markRun: (runId, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { acceptedAtEpochMs: acceptedAt },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const execution = Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));
    const fiber = yield* Effect.exit(execution).pipe(Effect.forkChild);

    yield* Deferred.await(polling);
    yield* Effect.yieldNow;
    yield* TestClock.adjust(Duration.minutes(5));
    yield* Fiber.join(terminalFiber);
    const result = yield* Fiber.join(fiber);

    expect(yield* Ref.get(marked)).toEqual(Exit.isSuccess(result) ? ["run-1:succeeded"] : []);
  }),
);

it.effect("does not accept a terminal poll that completes after the final deadline", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAt = now - Duration.toMillis(Duration.minutes(5));
    const polling = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const releasePoll = yield* Deferred.make<void>();
    const marked = yield* Ref.make<ReadonlyArray<string>>([]);
    const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
      interrupt: () => Effect.void,
      poll: () =>
        Deferred.succeed(polling, undefined).pipe(
          Effect.andThen(
            Effect.uninterruptible(
              Deferred.await(releasePoll).pipe(
                Effect.as(Option.some(new Workflow.Complete({ exit: Exit.void }))),
                Effect.ensuring(Deferred.succeed(finished, undefined)),
              ),
            ),
          ),
        ),
    });
    const storeLayer = testWorkflowStoreLayer({
      getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
      markRun: (runId, status) =>
        Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
    });
    const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(engineLayer),
      Layer.provide(storeLayer),
    );
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: { acceptedAtEpochMs: acceptedAt },
      acceptedAtEpochMs: acceptedAt,
      status: "delivering",
      attempts: 1,
      maxAttempts: 3,
      leaseOwner: "worker-1",
      leaseToken: 1,
    };
    const execution = Effect.gen(function* () {
      const executor = yield* WorkflowCommandExecutor;
      yield* executor.execute(command);
    }).pipe(Effect.provide(runtimeLayer));
    const fiber = yield* Effect.exit(execution).pipe(Effect.forkChild);

    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* Deferred.await(polling);
        yield* TestClock.adjust(Duration.millis(300001));
        yield* Deferred.succeed(releasePoll, undefined);
        yield* Deferred.await(finished);
        const result = yield* Fiber.join(fiber);
        expect(Exit.isFailure(result)).toBe(true);
        expect(yield* Ref.get(marked)).toEqual([]);
      }),
      Deferred.succeed(releasePoll, undefined),
    );
  }),
);

it("rejects duplicate workflow registrations", () => {
  expect(() => makeWorkflowRuntime({ workflows: [TestWorkflow, TestWorkflow] })).toThrow(
    "Duplicate workflow registration: example.v1",
  );
});

it.effect(
  "keeps cancellation unconfirmed until the workflow engine reports terminal completion",
  () =>
    Effect.gen(function* () {
      const acceptedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const interruptRequested = yield* Deferred.make<void>();
      const polling = yield* Deferred.make<void>();
      const marked = yield* Ref.make<ReadonlyArray<string>>([]);
      let terminated = false;
      const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
        interrupt: () => Deferred.succeed(interruptRequested, undefined),
        poll: () =>
          Effect.sync(() => {
            return terminated
              ? Option.some(new Workflow.Complete({ exit: Exit.void }))
              : Option.none();
          }).pipe(Effect.tap(() => Deferred.succeed(polling, undefined))),
      });
      const storeLayer = testWorkflowStoreLayer({
        getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
        markRun: (runId, status) =>
          Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
      });
      const command: WorkflowCommand = {
        commandId: "cancel:run-1",
        runId: "run-1",
        workflowName: TestWorkflow.name,
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "cancel",
        payload: { acceptedAtEpochMs: acceptedAt },
        acceptedAtEpochMs: acceptedAt,
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 1,
      };
      const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
        Layer.provide(engineLayer),
        Layer.provide(storeLayer),
      );
      const execution = Effect.gen(function* () {
        const executor = yield* WorkflowCommandExecutor;
        yield* executor.execute(command);
      }).pipe(Effect.provide(runtimeLayer));
      const fiber = yield* Effect.forkChild(execution);

      const interruptStart = yield* Effect.raceFirst(
        Deferred.await(interruptRequested).pipe(Effect.as({ _tag: "Requested" } as const)),
        Fiber.join(fiber).pipe(Effect.map((exit) => ({ _tag: "Finished", exit }) as const)),
      );
      expect(interruptStart._tag).toBe("Requested");
      const pollStart = yield* Effect.raceFirst(
        Deferred.await(polling).pipe(Effect.as({ _tag: "Polled" } as const)),
        Fiber.join(fiber).pipe(Effect.map((exit) => ({ _tag: "Finished", exit }) as const)),
      );
      expect(pollStart._tag).toBe("Polled");
      expect(fiber.pollUnsafe()).toBeUndefined();
      expect(yield* Ref.get(marked)).toEqual([]);

      terminated = true;
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Fiber.join(fiber);
      expect(yield* Ref.get(marked)).toEqual(["run-1:succeeded"]);
    }),
);

it.effect(
  "leaves the run unchanged when cancellation termination cannot be proved in five minutes",
  () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const acceptedAt = now - Duration.toMillis(Duration.minutes(5));
      const interruptRequested = yield* Deferred.make<void>();
      const marked = yield* Ref.make<ReadonlyArray<string>>([]);
      const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({
        interrupt: () => Deferred.succeed(interruptRequested, undefined),
        poll: () => Effect.succeedNone,
      });
      const storeLayer = testWorkflowStoreLayer({
        getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAt) }),
        markRun: (runId, status) =>
          Ref.update(marked, (current) => [...current, `${runId}:${status}`]),
      });
      const command: WorkflowCommand = {
        commandId: "cancel:run-1",
        runId: "run-1",
        workflowName: TestWorkflow.name,
        definitionVersion: "1",
        executionId: "execution-1",
        kind: "cancel",
        payload: { acceptedAtEpochMs: acceptedAt },
        acceptedAtEpochMs: acceptedAt,
        status: "delivering",
        attempts: 1,
        maxAttempts: 3,
        leaseOwner: "worker-1",
        leaseToken: 1,
      };
      const runtimeLayer = workflowRuntimeCommandExecutorLayer.pipe(
        Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
        Layer.provide(engineLayer),
        Layer.provide(storeLayer),
      );
      const execution = Effect.gen(function* () {
        const executor = yield* WorkflowCommandExecutor;
        yield* executor.execute(command);
      }).pipe(Effect.provide(runtimeLayer));
      const fiber = yield* Effect.forkChild(Effect.exit(execution));

      const interruptStart = yield* Effect.raceFirst(
        Deferred.await(interruptRequested).pipe(Effect.as({ _tag: "Requested" } as const)),
        Fiber.join(fiber).pipe(Effect.map((exit) => ({ _tag: "Finished", exit }) as const)),
      );
      expect(interruptStart._tag).toBe("Requested");
      yield* TestClock.adjust(Duration.minutes(5));
      yield* Effect.yieldNow;
      const result = yield* Fiber.join(fiber);

      expect(Exit.isFailure(result)).toBe(true);
      expect(yield* Ref.get(marked)).toEqual([]);
    }),
);

layer(Layer.empty)("reconcileWorkflowRuns", (it) => {
  it.effect("marks the run failed when persisted execution state cannot be decoded", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () =>
        Effect.orDie(
          Effect.fail(
            new ClusterError.MalformedMessage({
              cause: new Error("legacy defect serialization"),
            }),
          ),
        );

      yield* runReconcile(poll, marked);

      expectMarkedFailed(yield* Ref.get(marked), "could not be decoded");
    }),
  );

  it.effect("does not mark the run for other poll failures", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () => Effect.die(new Error("transient storage outage"));

      yield* runReconcile(poll, marked);

      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("bounds a cancellation-fenced reconciliation poll at the original deadline", () =>
    Effect.gen(function* () {
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      const deadline = now + Duration.toMillis(Duration.seconds(1));
      const started = yield* Deferred.make<void>();
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        });
      const reconcile = runReconcile(poll, marked, {
        listRuns: () => Effect.succeed([{ ...stuckRun, cancellationDeadline: new Date(deadline) }]),
      });
      const fiber = yield* Effect.timeoutOption(reconcile, Duration.seconds(10)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );

      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(1));
      const completedAtCancellationDeadline = fiber.pollUnsafe() !== undefined;
      expect(completedAtCancellationDeadline).toBe(true);
      const result = yield* Fiber.join(fiber);

      expect(result).toEqual(Option.some(1));
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect(
    "returns from a reconciliation batch when cancellation arrives after its run snapshot",
    () =>
      Effect.gen(function* () {
        const cancellationRequested = yield* Ref.make(false);
        const pollStarted = yield* Deferred.make<void>();
        const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
        const poll: PollMethod = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(pollStarted, undefined);
            return yield* Effect.never;
          });
        const reconcile = runReconcile(poll, marked, {
          listRuns: () =>
            Ref.get(cancellationRequested).pipe(
              Effect.map((cancelled) =>
                cancelled ? [{ ...stuckRun, cancellationDeadline: new Date(10_000) }] : [stuckRun],
              ),
            ),
        });
        const batch = yield* Effect.timeoutOption(reconcile, Duration.seconds(7)).pipe(
          Effect.forkChild({ startImmediately: true }),
        );

        yield* Deferred.await(pollStarted);
        yield* Ref.set(cancellationRequested, true);
        yield* TestClock.adjust(Duration.seconds(7));
        const result = yield* Fiber.join(batch);

        expect(result).toEqual(Option.some(1));
        expect(yield* Ref.get(marked)).toHaveLength(0);
      }),
  );

  it.effect(
    "passes the exact run snapshot to persistence after cancellation changes during poll",
    () =>
      Effect.gen(function* () {
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        const acceptedAtEpochMs = now - 598000;
        const run = {
          ...stuckRun,
          createdAt: new Date(acceptedAtEpochMs),
          cancellationDeadline: new Date(now + 2000),
        };
        const original = {
          commandId: "cancel:run-1",
          attempts: 1,
          leaseOwner: "first",
          leaseToken: 7,
          acceptedAtEpochMs,
          payloadJson: null,
          legacyNullPayload: true,
        };
        let live = original;
        const pollStarted = yield* Deferred.make<void>();
        const completePoll = yield* Deferred.make<void>();
        const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
        let persistedSnapshot: WorkflowReconciliationSnapshot | undefined;
        let persistedDeadline: number | undefined;
        const poll: PollMethod = () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(pollStarted, undefined);
            yield* Deferred.await(completePoll);
            return Option.some(new Workflow.Complete({ exit: Exit.succeed({ ok: true }) }));
          });
        const reconcile = runReconcile(poll, marked, {
          listRuns: () => Effect.succeed([run]),
          getRunForReconciliation: () => Effect.succeed({ run, cancellation: live }),
          markRunFromReconciliation: (snapshot, _status, operationDeadline, _details) =>
            Effect.sync(() => live.leaseToken !== snapshot.cancellation?.leaseToken).pipe(
              Effect.map((cancelled) => {
                persistedSnapshot = snapshot;
                persistedDeadline = operationDeadline;
                return !cancelled;
              }),
            ),
        });

        const batch = yield* Effect.forkChild(Effect.exit(reconcile), { startImmediately: true });
        yield* Deferred.await(pollStarted);
        live = { ...original, leaseOwner: "second", leaseToken: 8, attempts: 2 };
        yield* Deferred.succeed(completePoll, undefined);
        const exit = yield* Fiber.join(batch);

        expect(Exit.isSuccess(exit)).toBe(true);
        expect(persistedSnapshot?.run).toMatchObject({
          runId: stuckRun.runId,
          workflowName: stuckRun.workflowName,
          definitionVersion: stuckRun.definitionVersion,
          executionId: stuckRun.executionId,
          createdAt: run.createdAt,
        });
        expect(persistedSnapshot?.cancellation).toEqual(original);
        expect(persistedDeadline).toBe(now + 2000);
        expect(yield* Ref.get(marked)).toHaveLength(0);
      }),
  );

  it.effect("does not persist a detached uninterruptible poll after its observation deadline", () =>
    Effect.gen(function* () {
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      const pollReturned = yield* Deferred.make<void>();
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(pollStarted, undefined);
          yield* Effect.uninterruptible(
            Deferred.await(releasePoll).pipe(
              Effect.andThen(Deferred.succeed(pollReturned, undefined)),
            ),
          );
          return Option.some(new Workflow.Complete({ exit: Exit.succeed({ ok: true }) }));
        });
      const batch = yield* Effect.forkChild(runReconcile(poll, marked), { startImmediately: true });

      yield* Deferred.await(pollStarted);
      yield* TestClock.adjust(Duration.seconds(5));
      expect(yield* Fiber.join(batch)).toBe(1);
      expect(yield* Ref.get(marked)).toHaveLength(0);

      yield* Deferred.succeed(releasePoll, undefined);
      yield* Deferred.await(pollReturned);
      yield* Effect.yieldNow;
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("retains poll ownership across timed-out successive and concurrent batches", () =>
    Effect.gen(function* () {
      const pollStarted = yield* Deferred.make<void>();
      const releaseFirstPoll = yield* Deferred.make<void>();
      const firstPollReturned = yield* Deferred.make<void>();
      const firstPollInterrupted = yield* Deferred.make<void>();
      const resumedPollStarted = yield* Deferred.make<void>();
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      let pollCount = 0;
      const poll: PollMethod = (_workflow, executionId) =>
        Effect.gen(function* () {
          if (executionId !== stuckRun.executionId) return Option.none();
          pollCount += 1;
          if (pollCount === 1) {
            yield* Deferred.succeed(pollStarted, undefined);
            yield* Effect.uninterruptible(
              Deferred.await(releaseFirstPoll).pipe(
                Effect.andThen(Deferred.succeed(firstPollReturned, undefined)),
              ),
            );
            return Option.none();
          }
          yield* Deferred.succeed(resumedPollStarted, undefined);
          return Option.some(new Workflow.Complete({ exit: Exit.succeed({ resumed: true }) }));
        }).pipe(
          Effect.onInterrupt(() =>
            Deferred.succeed(firstPollInterrupted, undefined).pipe(Effect.asVoid),
          ),
        );
      const services = Layer.mergeAll(
        workflowRuntimeLayer({ workflows: [TestWorkflow] }),
        Layer.mock(WorkflowEngine.WorkflowEngine)({ poll }),
        testWorkflowStoreLayer({
          listRuns: () => Effect.succeed([stuckRun]),
          markRun: (runId, status, details) =>
            Ref.update(marked, (current) => [...current, { runId, status, error: details?.error }]),
        }),
      );
      const run = Effect.gen(function* () {
        const batch = () => reconcileWorkflowRuns({ concurrency: 2 });

        const firstBatch = yield* Effect.forkChild(Effect.exit(batch()), {
          startImmediately: true,
        });
        yield* Deferred.await(pollStarted);
        yield* TestClock.adjust(Duration.seconds(5));
        const firstResult = yield* Fiber.join(firstBatch);
        expect(Exit.isSuccess(firstResult)).toBe(true);
        if (Exit.isSuccess(firstResult)) expect(firstResult.value).toBe(1);
        expect(pollCount).toBe(1);
        expect(yield* Ref.get(marked)).toHaveLength(0);
        yield* Effect.yieldNow;

        const successiveBatch = yield* Effect.forkChild(Effect.exit(batch()), {
          startImmediately: true,
        });
        const concurrentBatchA = yield* Effect.forkChild(Effect.exit(batch()), {
          startImmediately: true,
        });
        const concurrentBatchB = yield* Effect.forkChild(Effect.exit(batch()), {
          startImmediately: true,
        });
        const skippedResults = yield* Effect.all(
          [Fiber.join(successiveBatch), Fiber.join(concurrentBatchA), Fiber.join(concurrentBatchB)],
          { concurrency: 3 },
        );
        expect(
          skippedResults.map((exit) => (Exit.isSuccess(exit) ? exit.value : undefined)),
        ).toEqual([1, 1, 1]);
        expect(pollCount).toBe(1);
        expect(yield* Ref.get(marked)).toHaveLength(0);

        yield* Deferred.succeed(releaseFirstPoll, undefined);
        yield* Deferred.await(firstPollReturned);
        yield* Deferred.await(firstPollInterrupted);
        yield* Effect.yieldNow;
        const resumedPollWaiter = yield* Effect.forkChild(
          Effect.timeoutOption(Deferred.await(resumedPollStarted), Duration.seconds(1)),
          { startImmediately: true },
        );
        const resumedBatch = yield* Effect.forkChild(Effect.exit(batch()), {
          startImmediately: true,
        });
        yield* TestClock.adjust(Duration.seconds(1));

        expect(yield* Fiber.join(resumedPollWaiter)).toEqual(Option.some(undefined));
        const resumedResult = yield* Fiber.join(resumedBatch);
        expect(Exit.isSuccess(resumedResult)).toBe(true);
        if (Exit.isSuccess(resumedResult)) expect(resumedResult.value).toBe(1);
        expect(pollCount).toBe(2);
        expect(yield* Ref.get(marked)).toEqual([
          { runId: stuckRun.runId, status: "succeeded", error: undefined },
        ]);
      });
      return yield* run.pipe(Effect.provide(services));
    }),
  );

  it.effect("preserves configured reconciliation concurrency for distinct executions", () =>
    Effect.gen(function* () {
      const blockedPollStarted = yield* Deferred.make<void>();
      const releaseBlockedPoll = yield* Deferred.make<void>();
      const blockedPollReturned = yield* Deferred.make<void>();
      const healthyRunPersisted = yield* Deferred.make<void>();
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const otherRun: WorkflowRun = {
        ...stuckRun,
        runId: "run-concurrent-healthy",
        executionId: "execution-concurrent-healthy",
      };
      let blockedPollCount = 0;
      let healthyPollCount = 0;
      const poll: PollMethod = (_workflow, executionId) => {
        if (executionId === stuckRun.executionId) {
          blockedPollCount += 1;
          return Effect.gen(function* () {
            yield* Deferred.succeed(blockedPollStarted, undefined);
            yield* Effect.uninterruptible(
              Deferred.await(releaseBlockedPoll).pipe(
                Effect.andThen(Deferred.succeed(blockedPollReturned, undefined)),
              ),
            );
            return Option.none();
          });
        }
        healthyPollCount += 1;
        return Effect.succeedSome(new Workflow.Complete({ exit: Exit.succeed({ healthy: true }) }));
      };
      const services = Layer.mergeAll(
        workflowRuntimeLayer({ workflows: [TestWorkflow] }),
        Layer.mock(WorkflowEngine.WorkflowEngine)({ poll }),
        testWorkflowStoreLayer({
          listRuns: () => Effect.succeed([stuckRun, otherRun]),
          markRun: (runId, status, details) =>
            (runId === otherRun.runId
              ? Deferred.succeed(healthyRunPersisted, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                Ref.update(marked, (current) => [
                  ...current,
                  { runId, status, error: details?.error },
                ]),
              ),
            ),
        }),
      );
      const run = Effect.gen(function* () {
        const batch = yield* Effect.forkChild(
          Effect.exit(reconcileWorkflowRuns({ concurrency: 2 })),
          { startImmediately: true },
        );
        yield* Deferred.await(blockedPollStarted);
        const healthyPersistWaiter = yield* Effect.forkChild(
          Effect.timeoutOption(Deferred.await(healthyRunPersisted), Duration.seconds(1)),
          { startImmediately: true },
        );
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Fiber.join(healthyPersistWaiter)).toEqual(Option.some(undefined));
        expect(blockedPollCount).toBe(1);
        expect(healthyPollCount).toBe(1);
        expect(yield* Deferred.isDone(blockedPollReturned)).toBe(false);

        yield* TestClock.adjust(Duration.seconds(4));
        const batchResult = yield* Fiber.join(batch);
        expect(Exit.isSuccess(batchResult)).toBe(true);
        if (Exit.isSuccess(batchResult)) expect(batchResult.value).toBe(2);
        expect(yield* Ref.get(marked)).toContainEqual({
          runId: otherRun.runId,
          status: "succeeded",
          error: undefined,
        });
        expect(yield* Ref.get(marked)).not.toContainEqual({
          runId: stuckRun.runId,
          status: "succeeded",
          error: undefined,
        });
        yield* Deferred.succeed(releaseBlockedPoll, undefined);
        yield* Deferred.await(blockedPollReturned);
        yield* Effect.yieldNow;
      }).pipe(Effect.ensuring(Deferred.succeed(releaseBlockedPoll, undefined).pipe(Effect.asVoid)));
      yield* run.pipe(Effect.provide(services));
    }),
  );

  it.effect("scopes poll ownership to the workflow engine instance", () =>
    Effect.gen(function* () {
      const firstPollStarted = yield* Deferred.make<void>();
      const secondPollStarted = yield* Deferred.make<void>();
      const releaseFirstPoll = yield* Deferred.make<void>();
      const releaseSecondPoll = yield* Deferred.make<void>();
      let firstPollCount = 0;
      let secondPollCount = 0;
      const pollLayer = (
        started: Deferred.Deferred<void>,
        release: Deferred.Deferred<void>,
        count: () => void,
      ) =>
        Layer.mock(WorkflowEngine.WorkflowEngine)({
          poll: () =>
            Effect.gen(function* () {
              count();
              yield* Deferred.succeed(started, undefined);
              yield* Effect.uninterruptible(Deferred.await(release));
              return Option.none();
            }),
        });
      const runWithEngine = (engineLayer: Layer.Layer<WorkflowEngine.WorkflowEngine>) =>
        reconcileWorkflowRuns().pipe(
          Effect.provide(
            Layer.mergeAll(
              workflowRuntimeLayer({ workflows: [TestWorkflow] }),
              engineLayer,
              testWorkflowStoreLayer({ listRuns: () => Effect.succeed([stuckRun]) }),
            ),
          ),
        );
      const firstEngine = pollLayer(
        firstPollStarted,
        releaseFirstPoll,
        () => (firstPollCount += 1),
      );
      const secondEngine = pollLayer(
        secondPollStarted,
        releaseSecondPoll,
        () => (secondPollCount += 1),
      );
      const run = Effect.gen(function* () {
        const first = yield* Effect.forkChild(Effect.exit(runWithEngine(firstEngine)), {
          startImmediately: true,
        });
        yield* Deferred.await(firstPollStarted);
        const second = yield* Effect.forkChild(Effect.exit(runWithEngine(secondEngine)), {
          startImmediately: true,
        });
        const secondStartedWaiter = yield* Effect.forkChild(
          Effect.timeoutOption(Deferred.await(secondPollStarted), Duration.seconds(1)),
          { startImmediately: true },
        );
        yield* TestClock.adjust(Duration.seconds(1));
        expect(yield* Fiber.join(secondStartedWaiter)).toEqual(Option.some(undefined));
        expect(firstPollCount).toBe(1);
        expect(secondPollCount).toBe(1);
        yield* Deferred.succeed(releaseFirstPoll, undefined);
        yield* Deferred.succeed(releaseSecondPoll, undefined);
        const exits = yield* Effect.all([Fiber.join(first), Fiber.join(second)], {
          concurrency: 2,
        });
        expect(exits.every(Exit.isSuccess)).toBe(true);
      }).pipe(
        Effect.ensuring(
          Effect.all(
            [
              Deferred.succeed(releaseFirstPoll, undefined),
              Deferred.succeed(releaseSecondPoll, undefined),
            ],
            { discard: true, concurrency: 2 },
          ),
        ),
      );
      yield* run;
    }),
  );

  it.effect("continues observing an ordinary long-running run in later batches", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      let pollCount = 0;
      const poll: PollMethod = () =>
        Effect.sync(() => {
          pollCount += 1;
          return pollCount === 1
            ? Option.none()
            : Option.some(new Workflow.Complete({ exit: Exit.succeed({ ok: true }) }));
        });

      expect(yield* runReconcile(poll, marked)).toBe(1);
      expect(yield* Ref.get(marked)).toHaveLength(0);
      expect(yield* runReconcile(poll, marked)).toBe(1);
      expect(yield* Ref.get(marked)).toEqual([
        { runId: stuckRun.runId, status: "succeeded", error: undefined },
      ]);
    }),
  );

  it.effect("marks interruption-only terminal runs cancelled", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () =>
        Effect.succeedSome(new Workflow.Complete({ exit: Exit.failCause(Cause.interrupt()) }));

      yield* runReconcile(poll, marked);

      expect(yield* Ref.get(marked)).toEqual([
        { runId: stuckRun.runId, status: "cancelled", error: undefined },
      ]);
    }),
  );

  it.effect("keeps a mixed interrupt and typed error terminal run failed", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const mixedCause = Cause.combine(Cause.interrupt(), Cause.fail(new Error("provider failed")));
      const poll: PollMethod = () =>
        Effect.succeedSome(new Workflow.Complete({ exit: Exit.failCause(mixedCause) }));

      yield* runReconcile(poll, marked);

      expect(yield* Ref.get(marked)).toHaveLength(1);
      expect(yield* Ref.get(marked)).toMatchObject([{ status: "failed" }]);
    }),
  );

  it.effect("falls back when terminal failure materialization throws", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const workflowCause = Cause.fail("workflow failed");
      const poll: PollMethod = () =>
        Effect.succeedSome(new Workflow.Complete({ exit: Exit.failCause(workflowCause) }));

      yield* runReconcile(poll, marked, {}, undefined, () => {
        throw new Error("materializer failed");
      });

      expectMarkedFailed(yield* Ref.get(marked), Cause.pretty(workflowCause));
    }),
  );

  it.effect("recovers from a failure to mark an undecodable run as failed", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () =>
        Effect.orDie(
          Effect.fail(
            new ClusterError.MalformedMessage({
              cause: new Error("legacy defect serialization"),
            }),
          ),
        );
      const markError = new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          cause: new Error("workflow store unavailable"),
          message: "workflow store unavailable",
          operation: "mark workflow run",
        }),
      });
      const attempts = yield* Ref.make(0);

      const listed = yield* runReconcile(poll, marked, {
        markRun: () =>
          Ref.update(attempts, (count) => count + 1).pipe(Effect.andThen(Effect.fail(markError))),
      });

      expect(listed).toBe(1);
      expect(yield* Ref.get(attempts)).toBe(1);
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("returns zero when listing workflow runs fails", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () => Effect.succeedNone;
      const listError = new SqlError.SqlError({
        reason: new SqlError.UnknownError({
          cause: new Error("workflow store unavailable"),
          message: "workflow store unavailable",
          operation: "list workflow runs",
        }),
      });

      const result = yield* runReconcile(poll, marked, {
        listRuns: () => Effect.fail(listError),
      });

      expect(result).toBe(0);
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("propagates interruption while reconciling a run", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const exit = yield* Effect.exit(runReconcile(() => Effect.interrupt, marked));

      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("propagates interruption while marking an undecodable run failed", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const poll: PollMethod = () =>
        Effect.orDie(
          Effect.fail(
            new ClusterError.MalformedMessage({
              cause: new Error("legacy defect serialization"),
            }),
          ),
        );
      const exit = yield* Effect.exit(
        runReconcile(poll, marked, { markRun: () => Effect.interrupt }),
      );

      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("propagates interruption while listing runs", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const exit = yield* Effect.exit(
        runReconcile(() => Effect.succeedNone, marked, {
          listRuns: () => Effect.interrupt,
        }),
      );

      expect(Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause)).toBe(true);
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("does not poll a run when its fresh cancellation snapshot is invalid", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const pollCalls = yield* Ref.make(0);
      const reconciled = yield* runReconcile(
        () => Ref.update(pollCalls, (count) => count + 1).pipe(Effect.as(Option.none())),
        marked,
        { getRunForReconciliation: () => Effect.succeed(undefined) },
      );

      expect(reconciled).toBe(1);
      expect(yield* Ref.get(pollCalls)).toBe(0);
      expect(yield* Ref.get(marked)).toHaveLength(0);
    }),
  );

  it.effect("advances and wraps its reconciliation cursor", () =>
    Effect.gen(function* () {
      const marked = yield* Ref.make<ReadonlyArray<MarkedRun>>([]);
      const cursors = yield* Ref.make<ReadonlyArray<WorkflowRunCursor | undefined>>([]);
      const cursor = yield* Ref.make<WorkflowRunCursor | undefined>(undefined);
      const program = runReconcile(
        () => Effect.succeedNone,
        marked,
        {
          listRuns: (_, __, currentCursor) =>
            Ref.update(cursors, (current) => [...current, currentCursor]).pipe(
              Effect.as(Predicate.isUndefined(currentCursor) ? [stuckRun] : []),
            ),
        },
        cursor,
      );

      expect(yield* program).toBe(1);
      expect(yield* program).toBe(0);
      expect(yield* program).toBe(1);
      expect(yield* Ref.get(cursors)).toEqual([
        undefined,
        { runId: stuckRun.runId, updatedAt: stuckRun.updatedAt },
        undefined,
      ]);
    }),
  );
});

it.effect("defers a briefly future cancellation at both attempt caps then acknowledges it", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAtEpochMs = now + 100;
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      payload: null,
      status: "delivering",
      attempts: 1,
      maxAttempts: 1,
      leaseOwner: "worker",
      leaseToken: 1,
      acceptedAtEpochMs,
    };
    const events: string[] = [];
    const store = testWorkflowStoreLayer({
      claim: () => Effect.succeed([command]),
      getRun: () =>
        Effect.sync(() => {
          events.push("read");
          return {
            ...stuckRun,
            status: "cancelled" as const,
            createdAt: new Date(acceptedAtEpochMs),
            updatedAt: new Date(acceptedAtEpochMs),
          };
        }),
      retryCommand: (_, delay, _error, deadline) =>
        Effect.sync(() => {
          events.push(
            "retry:" + Duration.toMillis(Duration.fromInputUnsafe(delay)) + ":" + deadline,
          );
          return true;
        }),
      failCommand: () =>
        Effect.sync(() => {
          events.push("failed");
          return true;
        }),
      markCommandDelivered: (_, deadline) =>
        Effect.sync(() => {
          events.push("delivered:" + deadline);
          return true;
        }),
    });
    const layer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(Layer.mock(WorkflowEngine.WorkflowEngine)({})),
      Layer.provideMerge(store),
    );
    const dispatch = dispatchWorkflowCommandBatch({
      maxAttempts: 1,
      retryDelay: () => Duration.zero,
    }).pipe(Effect.provide(layer));
    yield* dispatch;
    const deadline = acceptedChildFinalizationDeadline(acceptedAtEpochMs);
    expect(events).toEqual(["retry:100:" + deadline]);
    yield* TestClock.adjust(Duration.millis(100));
    yield* dispatch;
    expect(events).toEqual(["retry:100:" + deadline, "read", "delivered:" + deadline]);
  }),
);

it.effect("reports the durable run when repeated empty polls exhaust cancellation", () =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const acceptedAtEpochMs = now - 599999;
    const targets: string[] = [];
    const polled = yield* Deferred.make<void>();
    const command: WorkflowCommand = {
      commandId: "cancel:run-1",
      runId: "run-1",
      workflowName: TestWorkflow.name,
      definitionVersion: "1",
      executionId: "execution-1",
      kind: "cancel",
      status: "delivering",
      payload: null,
      acceptedAtEpochMs,
      attempts: 1,
      maxAttempts: 1,
      leaseOwner: "worker",
      leaseToken: 1,
    };
    const layer = workflowRuntimeCommandExecutorLayer.pipe(
      Layer.provide(workflowRuntimeLayer({ workflows: [TestWorkflow] })),
      Layer.provide(
        Layer.mock(WorkflowEngine.WorkflowEngine)({
          interrupt: (_, id) =>
            Effect.sync(() => {
              targets.push(id);
            }),
          poll: (_, id) =>
            Effect.sync(() => {
              targets.push(id);
            }).pipe(Effect.andThen(Deferred.succeed(polled, undefined)), Effect.as(Option.none())),
        }),
      ),
      Layer.provide(
        testWorkflowStoreLayer({
          getRun: () => Effect.succeed({ ...stuckRun, createdAt: new Date(acceptedAtEpochMs) }),
        }),
      ),
    );
    const fiber = yield* Effect.gen(function* () {
      return yield* (yield* WorkflowCommandExecutor).execute(command);
    }).pipe(Effect.provide(layer), Effect.exit, Effect.forkChild);
    yield* Deferred.await(polled);
    yield* TestClock.adjust(Duration.millis(1));
    const result = yield* Fiber.join(fiber);
    expect(Exit.isFailure(result)).toBe(true);
    if (Exit.isFailure(result)) {
      const error = Option.getOrThrow(Cause.findErrorOption(result.cause));
      expect(error).toBeInstanceOf(WorkflowCancellationDeadlineExpired);
      expect(error).toMatchObject({ runId: command.runId });
    }
    expect(targets).toEqual([command.executionId, command.executionId]);
  }),
);
