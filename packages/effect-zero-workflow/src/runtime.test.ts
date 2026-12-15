import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Predicate,
  Ref,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect, it, layer } from "@effect/vitest";
import { ClusterError } from "effect/unstable/cluster";
import { SqlError } from "effect/unstable/sql";
import { Workflow, WorkflowEngine } from "effect/unstable/workflow";
import { acceptedChildFinalizationDeadline } from "./contract";
import { runEffectBeforeDeadline } from "./internal/deadline";
import { makeWorkflowRuntime, reconcileWorkflowRuns, workflowRuntimeLayer } from "./runtime";
import { WorkflowStore, type WorkflowRun, type WorkflowRunCursor } from "./store";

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
}

const runReconcile = (
  poll: PollMethod,
  marked: Ref.Ref<ReadonlyArray<MarkedRun>>,
  overrides: StoreOverrides = {},
  cursor?: Ref.Ref<WorkflowRunCursor | undefined>,
  materializeFailure?: () => never,
) => {
  const engineLayer = Layer.mock(WorkflowEngine.WorkflowEngine)({ poll });
  const storeLayer = Layer.mock(WorkflowStore)({
    listRuns: overrides.listRuns ?? (() => Effect.succeed([stuckRun])),
    markRun:
      overrides.markRun ??
      ((runId, status, details) =>
        Ref.update(marked, (current) => [...current, { runId, status, error: details?.error }])),
  });

  return reconcileWorkflowRuns({ cursor }).pipe(
    Effect.provide(workflowRuntimeLayer({ workflows: [TestWorkflow], materializeFailure })),
    Effect.provide(engineLayer),
    Effect.provide(storeLayer),
  );
};

const expectMarkedFailed = (marks: ReadonlyArray<MarkedRun>, message: string) => {
  expect(marks).toHaveLength(1);
  expect(marks[0]?.runId).toBe("run-1");
  expect(marks[0]?.status).toBe("failed");
  const error = Schema.decodeUnknownSync(Schema.Struct({ message: Schema.String }))(
    marks[0]?.error,
  );
  expect(error.message).toContain(message);
};

it("rejects duplicate workflow registrations", () => {
  expect(() => makeWorkflowRuntime({ workflows: [TestWorkflow, TestWorkflow] })).toThrow(
    "Duplicate workflow registration: example.v1",
  );
});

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
