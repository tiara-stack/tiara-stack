import {
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Match,
  Option,
  Predicate,
  Ref,
  Schema,
} from "effect";
import { ClusterError } from "effect/unstable/cluster";
import { Workflow, WorkflowEngine } from "effect/unstable/workflow";
import { WorkflowCommandExecutor } from "./dispatcher";
import {
  runEffectBeforeDeadline,
  workflowReconciliationObservationBudgetMillis,
  type DeadlineResult,
} from "./internal/deadline";
import {
  parseWorkflowEventId,
  WorkflowEventCommandPayload,
  type AnyWorkflowEvent,
  type WorkflowEventId,
} from "./event";
import { acceptedChildFinalizationDeadline } from "./contract";
import {
  WorkflowStore,
  WorkflowCancellationDeadlineExpired,
  WorkflowClockBehindAcceptance,
  WorkflowStartAcceptanceUncertain,
  isTerminalWorkflowRunStatus,
  type WorkflowCommand,
  type WorkflowJson,
  type WorkflowRun,
  type WorkflowRunCursor,
  type WorkflowReconciliationSnapshot,
  type WorkflowStoreService,
  workflowRunCursorFrom,
} from "./store";

type WorkflowPayloadSchema = Workflow.AnyStructSchema & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

type WorkflowResultSchema = Schema.Top & {
  readonly DecodingServices: never;
};

export type WorkflowDefinition = Omit<
  Workflow.Any,
  "errorSchema" | "payloadSchema" | "successSchema"
> & {
  readonly payloadSchema: WorkflowPayloadSchema;
  readonly successSchema: WorkflowResultSchema;
  readonly errorSchema: WorkflowResultSchema;
};

export type RunnableWorkflow = WorkflowDefinition & {
  readonly execute: (
    payload: unknown,
    options: { readonly discard: true },
  ) => Effect.Effect<string, never, WorkflowEngine.WorkflowEngine>;
  readonly poll: (
    executionId: string,
  ) => Effect.Effect<
    Option.Option<Workflow.Result<unknown, unknown>>,
    never,
    WorkflowEngine.WorkflowEngine
  >;
  readonly interrupt: (
    executionId: string,
  ) => Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>;
  readonly resume: (
    executionId: string,
  ) => Effect.Effect<void, never, WorkflowEngine.WorkflowEngine>;
};

export type WorkflowRuntimeOptions = {
  readonly workflows: ReadonlyArray<WorkflowDefinition>;
  readonly events?: ReadonlyArray<AnyWorkflowEvent> | undefined;
  readonly definitionVersion?: ((workflow: WorkflowDefinition) => string) | undefined;
  readonly materializeFailure?:
    | ((workflow: WorkflowDefinition, cause: Cause.Cause<unknown>) => WorkflowJson)
    | undefined;
};

export interface WorkflowRuntimeService {
  readonly registeredDefinitions?: ReadonlyArray<{
    readonly name: string;
    readonly version: string;
  }>;
  readonly workflow: (name: string) => Effect.Effect<RunnableWorkflow, Error>;
  readonly event: (eventId: WorkflowEventId) => Effect.Effect<AnyWorkflowEvent, Error>;
  readonly version: (workflow: WorkflowDefinition) => string;
  readonly materializeFailure: (
    workflow: WorkflowDefinition,
    cause: Cause.Cause<unknown>,
  ) => WorkflowJson;
}

export class WorkflowRuntime extends Context.Service<WorkflowRuntime, WorkflowRuntimeService>()(
  "effect-zero-workflow/WorkflowRuntime",
) {}

const asRunnableWorkflow = (workflow: WorkflowDefinition): RunnableWorkflow => {
  const operationNames = ["execute", "poll", "interrupt", "resume"] as const;
  for (const operationName of operationNames) {
    if (
      !Predicate.hasProperty(operationName)(workflow) ||
      !Predicate.isFunction(workflow[operationName])
    ) {
      throw new Error(`Workflow ${workflow.name} is missing operation: ${operationName}`);
    }
  }

  return workflow /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as RunnableWorkflow /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
};

export const makeWorkflowRuntime = (options: WorkflowRuntimeOptions): WorkflowRuntimeService => {
  const workflowsByName = new Map<string, RunnableWorkflow>();
  for (const workflow of options.workflows) {
    if (workflowsByName.has(workflow.name)) {
      throw new Error(`Duplicate workflow registration: ${workflow.name}`);
    }
    workflowsByName.set(workflow.name, asRunnableWorkflow(workflow));
  }
  const eventsByName = new Map<string, AnyWorkflowEvent>();
  for (const event of options.events ?? []) {
    if (eventsByName.has(event.name)) {
      throw new Error(`Duplicate workflow event registration: ${event.name}`);
    }
    eventsByName.set(event.name, event);
  }
  const version = options.definitionVersion ?? (() => "1");
  return {
    registeredDefinitions: options.workflows.map((workflow) => ({
      name: workflow.name,
      version: version(workflow),
    })),
    workflow: (name) =>
      Option.fromNullishOr(workflowsByName.get(name)).pipe(
        Option.match({
          onNone: () => Effect.fail(new Error(`Unknown workflow: ${name}`)),
          onSome: Effect.succeed,
        }),
      ),
    event: (eventId) =>
      parseWorkflowEventId(eventId).pipe(
        Effect.mapError((error) => new Error(error.message)),
        Effect.flatMap(({ eventName }) =>
          Option.fromNullishOr(eventsByName.get(eventName)).pipe(
            Option.match({
              onNone: () => Effect.fail(new Error(`Unknown workflow event: ${eventName}`)),
              onSome: Effect.succeed,
            }),
          ),
        ),
      ),
    version,
    materializeFailure:
      options.materializeFailure ?? ((_, cause) => ({ message: Cause.pretty(cause) })),
  };
};

export const workflowRuntimeLayer = (
  options: WorkflowRuntimeOptions,
): Layer.Layer<WorkflowRuntime> => Layer.sync(WorkflowRuntime, () => makeWorkflowRuntime(options));

const encodeWorkflowPayload = (workflow: WorkflowDefinition, payload: unknown) =>
  Schema.encodeUnknownEffect(workflow.payloadSchema)(payload).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
  );

export type EnqueueWorkflowDefinitionOptions = {
  /** Stable invocation identity, generated by the caller before optimistic mutation. */
  readonly runId: string;
  readonly visibilityKey: string;
  readonly principal?: WorkflowJson | undefined;
  readonly maxAttempts?: number | undefined;
  readonly runAfter?: Date | undefined;
};

export const enqueueWorkflowDefinition = (
  workflow: WorkflowDefinition,
  payload: unknown,
  options: EnqueueWorkflowDefinitionOptions,
) =>
  Effect.gen(function* () {
    const store = yield* WorkflowStore;
    const runtime = yield* WorkflowRuntime;
    const executionId = yield* workflow.executionId(payload);
    const encodedPayload = yield* encodeWorkflowPayload(workflow, payload);
    return yield* store.enqueue({
      runId: options.runId,
      workflowName: workflow.name,
      definitionVersion: runtime.version(workflow),
      executionId,
      idempotencyKey: executionId,
      visibilityKey: options.visibilityKey,
      principal: options.principal,
      payload: encodedPayload,
      maxAttempts: options.maxAttempts,
      runAfter: options.runAfter,
    });
  });

const withWorkflowEngine =
  (engine: WorkflowEngine.WorkflowEngine["Service"]) =>
  <A, E>(effect: Effect.Effect<A, E, WorkflowEngine.WorkflowEngine>) =>
    effect.pipe(Effect.provideService(WorkflowEngine.WorkflowEngine, engine));

type ReconciliationPollWorkerResult<A, E> =
  | { readonly _tag: "NotStarted" }
  | { readonly _tag: "Started"; readonly exit: Exit.Exit<A, E> };

type ReconciliationPollObservation<A, E> =
  | DeadlineResult<A, E>
  | { readonly _tag: "AlreadyRunning" };

const activeReconciliationPolls = new WeakMap<object, Map<string, symbol>>();

const claimReconciliationPoll = (engine: object, executionId: string) => {
  let polls = activeReconciliationPolls.get(engine);
  if (polls === undefined) {
    polls = new Map();
    activeReconciliationPolls.set(engine, polls);
  }
  if (polls.has(executionId)) return undefined;

  const token = Symbol(executionId);
  polls.set(executionId, token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = activeReconciliationPolls.get(engine);
    if (current?.get(executionId) !== token) return;
    current.delete(executionId);
    if (current.size === 0) activeReconciliationPolls.delete(engine);
  };
};

const interruptReconciliationPollWithoutWaiting = (
  fiber: Fiber.Fiber<ReconciliationPollWorkerResult<unknown, unknown>, never>,
) => Effect.forkDetach(Fiber.interrupt(fiber)).pipe(Effect.asVoid);

const observeReconciliationPollBeforeDeadline = <A, E>(
  fiber: Fiber.Fiber<ReconciliationPollWorkerResult<A, E>, never>,
  deadline: number,
): Effect.Effect<DeadlineResult<A, E>> =>
  Effect.gen(function* () {
    const observation = yield* Effect.exit(runEffectBeforeDeadline(Fiber.join(fiber), deadline));
    if (Exit.isFailure(observation)) {
      yield* interruptReconciliationPollWithoutWaiting(fiber);
      return yield* Effect.failCause(observation.cause);
    }
    if (observation.value._tag === "TimedOut") {
      yield* interruptReconciliationPollWithoutWaiting(fiber);
      return observation.value;
    }
    if (Exit.isFailure(observation.value.exit))
      return yield* Effect.failCause(observation.value.exit.cause);
    const result = observation.value.exit.value;
    if (result._tag === "NotStarted") return { _tag: "TimedOut", deadline };
    return {
      _tag: "Completed",
      exit: result.exit,
      completedAt: observation.value.completedAt,
    };
  });

const runReconciliationPollBeforeDeadline = <A, E, R>(
  engine: WorkflowEngine.WorkflowEngine["Service"],
  executionId: string,
  operation: Effect.Effect<A, E, R>,
  deadline: number,
): Effect.Effect<ReconciliationPollObservation<A, E>, never, R> =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (!Number.isFinite(deadline) || now >= deadline)
      return { _tag: "TimedOut", deadline } as const;

    const release = yield* Effect.sync(() => claimReconciliationPoll(engine, executionId));
    if (release === undefined) return { _tag: "AlreadyRunning" } as const;
    let workerSpawned = false;
    return yield* Effect.gen(function* () {
      const worker = Effect.gen(function* () {
        const startedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        if (!Number.isFinite(deadline) || startedAt >= deadline)
          return { _tag: "NotStarted" } as const;
        return { _tag: "Started", exit: yield* Effect.exit(operation) } as const;
      }).pipe(Effect.ensuring(Effect.sync(release)));
      const spawned = yield* Effect.exit(Effect.forkDetach(worker));
      if (Exit.isFailure(spawned)) {
        release();
        return yield* Effect.failCause(spawned.cause);
      }
      workerSpawned = true;
      return yield* observeReconciliationPollBeforeDeadline(spawned.value, deadline);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!workerSpawned) release();
        }),
      ),
    );
  });

const preserveUncertainStartAcceptance = (cause: Cause.Cause<unknown>, runId: string) =>
  Cause.hasInterruptsOnly(cause)
    ? Effect.failCause(cause)
    : Effect.fail(new WorkflowStartAcceptanceUncertain({ runId }));

const requireClaimedStartCanExecute = (command: WorkflowCommand, store: WorkflowStoreService) =>
  Effect.gen(function* () {
    const started = yield* Effect.exit(store.beginClaimedStart(command));
    if (Exit.isSuccess(started) && started.value) return true;
    if (Exit.isFailure(started))
      return yield* preserveUncertainStartAcceptance(started.cause, command.runId);
    if (command.attempts !== 1)
      return yield* Effect.fail(new WorkflowStartAcceptanceUncertain({ runId: command.runId }));

    const suppressed = yield* Effect.exit(store.suppressClaimedStart(command));
    if (Exit.isSuccess(suppressed) && suppressed.value) return false;
    if (Exit.isFailure(suppressed))
      return yield* preserveUncertainStartAcceptance(suppressed.cause, command.runId);
    return yield* Effect.fail(new WorkflowStartAcceptanceUncertain({ runId: command.runId }));
  });

const persistAcceptedWorkflowStart = (
  command: WorkflowCommand,
  store: WorkflowStoreService,
  onRefused: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const marked = yield* Effect.exit(store.markAcceptedStart(command, onRefused));
    if (Exit.isFailure(marked))
      return yield* preserveUncertainStartAcceptance(marked.cause, command.runId);
    if (!marked.value)
      return yield* Effect.fail(new WorkflowStartAcceptanceUncertain({ runId: command.runId }));
  });

const executeStartCommand = (
  command: WorkflowCommand,
  workflow: RunnableWorkflow,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  store: WorkflowStoreService,
) =>
  Effect.gen(function* () {
    const canExecute = yield* requireClaimedStartCanExecute(command, store);
    if (!canExecute) return;
    const payload = yield* Schema.decodeUnknownEffect(workflow.payloadSchema)(command.payload);
    const executionId = yield* withWorkflowEngine(engine)(
      workflow.execute(payload, { discard: true }),
    );
    if (executionId !== command.executionId) {
      // A returned ID may identify someone else's existing execution.
      // Neither an interrupt nor another start is safe on a mismatch.
      return yield* Effect.fail(new WorkflowStartAcceptanceUncertain({ runId: command.runId }));
    }
    yield* persistAcceptedWorkflowStart(
      command,
      store,
      Effect.suspend(() => withWorkflowEngine(engine)(workflow.interrupt(executionId))),
    );
  });

const requestWorkflowInterruptBeforeDeadline = (
  workflow: RunnableWorkflow,
  command: Pick<WorkflowCommand, "executionId" | "runId">,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  deadline: number,
): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const interrupt = yield* runEffectBeforeDeadline(
      withWorkflowEngine(engine)(workflow.interrupt(command.executionId)),
      deadline,
    );
    if (interrupt._tag === "TimedOut")
      return yield* Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId }));
    if (Exit.isFailure(interrupt.exit) && Cause.hasInterruptsOnly(interrupt.exit.cause))
      return yield* Effect.interrupt;
  });

const pollWorkflowTerminationBeforeDeadline = (
  workflow: RunnableWorkflow,
  command: Pick<WorkflowCommand, "executionId" | "runId">,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  deadline: number,
): Effect.Effect<Option.Option<Workflow.Complete<unknown, unknown>>, unknown> =>
  Effect.gen(function* () {
    const observed = yield* runEffectBeforeDeadline(
      withWorkflowEngine(engine)(workflow.poll(command.executionId)),
      deadline,
    );
    if (observed._tag === "TimedOut")
      return yield* Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId }));
    if (Exit.isFailure(observed.exit)) return yield* Effect.failCause(observed.exit.cause);
    const result = observed.exit.value;
    if (Option.isSome(result) && result.value._tag === "Complete") return Option.some(result.value);
    return Option.none();
  });

const awaitWorkflowTerminationProof = (
  workflow: RunnableWorkflow,
  command: Pick<WorkflowCommand, "executionId" | "runId">,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  deadline: number,
): Effect.Effect<Workflow.Complete<unknown, unknown>, unknown> =>
  Effect.gen(function* () {
    while (true) {
      yield* requestWorkflowInterruptBeforeDeadline(workflow, command, engine, deadline);
      const proof = yield* pollWorkflowTerminationBeforeDeadline(
        workflow,
        command,
        engine,
        deadline,
      );
      if (Option.isSome(proof)) return proof.value;
      const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      if (now >= deadline)
        return yield* Effect.fail(
          new WorkflowCancellationDeadlineExpired({ runId: command.runId }),
        );
      yield* Effect.sleep(Duration.millis(Math.min(1_000, deadline - now)));
    }
  });

const acceptedAtForCancellation = (command: WorkflowCommand) =>
  Predicate.isNotUndefined(command.acceptedAtEpochMs)
    ? Effect.succeed(command.acceptedAtEpochMs)
    : Effect.fail(new Error("Cancellation command is missing its claimed acceptance time"));

const lateTerminalReadbackBudgetMillis = Duration.millis(
  workflowReconciliationObservationBudgetMillis,
);

const cancellationRunMatchesAcceptedChild = (
  run: WorkflowRun | undefined,
  command: WorkflowCommand,
  acceptedAt: number,
): run is WorkflowRun =>
  run !== undefined &&
  run.runId === command.runId &&
  run.workflowName === command.workflowName &&
  run.definitionVersion === command.definitionVersion &&
  run.executionId === command.executionId &&
  run.createdAt?.getTime() === acceptedAt;

const terminalRunWasUpdatedInsideDeadline = (run: WorkflowRun, deadline: number) =>
  isTerminalWorkflowRunStatus(run.status) && run.updatedAt.getTime() <= deadline;

const cancellationReadTimeoutError = (
  command: WorkflowCommand,
  startedAt: number,
  deadline: number,
) =>
  startedAt >= deadline
    ? new WorkflowCancellationDeadlineExpired({ runId: command.runId })
    : new Error("Accepted child identity could not be confirmed");

const cancellationReadDeadline = (startedAt: number, deadline: number) =>
  startedAt >= deadline
    ? startedAt + Duration.toMillis(lateTerminalReadbackBudgetMillis)
    : deadline;

const failCancellationRead = (
  command: WorkflowCommand,
  startedAt: number,
  deadline: number,
  cause: Cause.Cause<unknown>,
) => {
  if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
  if (startedAt >= deadline) {
    return Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId }));
  }
  return Effect.failCause(cause);
};

const cancellationRunFromRead = <Error>(
  result: DeadlineResult<WorkflowRun | undefined, Error>,
  command: WorkflowCommand,
  startedAt: number,
  deadline: number,
) => {
  if (result._tag === "TimedOut") {
    return Effect.fail(cancellationReadTimeoutError(command, startedAt, deadline));
  }
  if (Exit.isFailure(result.exit)) {
    return failCancellationRead(command, startedAt, deadline, result.exit.cause);
  }
  return Effect.succeed(result.exit.value);
};

const cancellationIdentityError = (command: WorkflowCommand, startedAt: number, deadline: number) =>
  startedAt >= deadline
    ? new WorkflowCancellationDeadlineExpired({ runId: command.runId })
    : new Error("Cancellation command no longer matches its accepted child");

const acceptedChildCancellationDeadline = (command: WorkflowCommand) =>
  Effect.gen(function* () {
    const acceptedAt = yield* acceptedAtForCancellation(command);
    if (
      !Number.isSafeInteger(acceptedAt) ||
      !Number.isFinite(new Date(acceptedChildFinalizationDeadline(acceptedAt)).getTime())
    ) {
      return yield* Effect.fail(new Error("Cancellation command has an invalid acceptance time"));
    }
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (acceptedAt > now) {
      return yield* Effect.fail(new WorkflowClockBehindAcceptance({ acceptedAt }));
    }
    return {
      acceptedAt,
      deadline: acceptedChildFinalizationDeadline(acceptedAt),
    };
  });

const resolveCancellationOperation = <Value, Error>(
  result: DeadlineResult<Value, Error>,
  runId: string,
): Effect.Effect<Value, Error | WorkflowCancellationDeadlineExpired> => {
  if (result._tag === "TimedOut") {
    return Effect.fail(new WorkflowCancellationDeadlineExpired({ runId }));
  }
  if (Exit.isFailure(result.exit)) return Effect.failCause(result.exit.cause);
  return Effect.succeed(result.exit.value);
};

const operationBeforeCancellationDeadline = <Value, Error, Requirements>(
  operation: Effect.Effect<Value, Error, Requirements>,
  deadline: number,
  runId: string,
): Effect.Effect<Value, Error | WorkflowCancellationDeadlineExpired, Requirements> =>
  runEffectBeforeDeadline(operation, deadline).pipe(
    Effect.flatMap((result) => resolveCancellationOperation(result, runId)),
  );

const readAcceptedChildForCancellation = (
  command: WorkflowCommand,
  store: WorkflowStoreService,
  acceptedAt: number,
  deadline: number,
) =>
  Effect.gen(function* () {
    const startedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const readAcceptedChild =
      startedAt >= deadline
        ? store.getRunForCurrentCancellationAcknowledgement(command)
        : store.getRun(command.runId);
    const readResult = yield* runEffectBeforeDeadline(
      readAcceptedChild,
      cancellationReadDeadline(startedAt, deadline),
    );
    const run = yield* cancellationRunFromRead(readResult, command, startedAt, deadline);
    if (!cancellationRunMatchesAcceptedChild(run, command, acceptedAt)) {
      return yield* Effect.fail(cancellationIdentityError(command, startedAt, deadline));
    }
    if (startedAt >= deadline && !terminalRunWasUpdatedInsideDeadline(run, deadline))
      return yield* Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId }));
    return run;
  });

const persistTerminationProof = (
  command: WorkflowCommand,
  workflow: RunnableWorkflow,
  store: WorkflowStoreService,
  runtime: WorkflowRuntimeService,
  proof: Workflow.Complete<unknown, unknown>,
  acceptedAt: number,
  deadline: number,
) => {
  const persistOrReadExactTerminal = (
    status: WorkflowRun["status"],
    details?: Parameters<WorkflowStoreService["markRun"]>[2],
  ) =>
    operationBeforeCancellationDeadline(
      store.markRunBeforeDeadline(command, status, deadline, details),
      deadline,
      command.runId,
    ).pipe(
      Effect.flatMap((persisted) => {
        if (persisted) return Effect.void;
        return operationBeforeCancellationDeadline(
          store.getRun(command.runId),
          deadline,
          command.runId,
        ).pipe(
          Effect.flatMap((observed) =>
            observed !== undefined &&
            cancellationRunMatchesAcceptedChild(observed, command, acceptedAt) &&
            isTerminalWorkflowRunStatus(observed.status) &&
            terminalRunWasUpdatedInsideDeadline(observed, deadline)
              ? Effect.void
              : Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId })),
          ),
        );
      }),
    );

  return Match.valueTags(proof.exit, {
    Success: ({ value }) =>
      persistOrReadExactTerminal("succeeded", { result: jsonOrDescription(value) }),
    Failure: ({ cause }) =>
      Cause.hasInterruptsOnly(cause)
        ? persistOrReadExactTerminal("cancelled")
        : Effect.sync(() => runtime.materializeFailure(workflow, cause)).pipe(
            Effect.catchCause((materializationCause) =>
              Effect.logError("Failed to materialize cancelled workflow failure").pipe(
                Effect.annotateLogs({
                  cause: Cause.pretty(materializationCause),
                  executionId: command.executionId,
                  runId: command.runId,
                  workflowName: command.workflowName,
                }),
                Effect.as({ message: Cause.pretty(cause) }),
              ),
            ),
            Effect.flatMap((error) => persistOrReadExactTerminal("failed", { error })),
          ),
  });
};

const cancelAndPersistAfterProof = (
  command: WorkflowCommand,
  workflow: RunnableWorkflow,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  store: WorkflowStoreService,
  runtime: WorkflowRuntimeService,
  acceptedAt: number,
  deadline: number,
) =>
  Effect.gen(function* () {
    const proof = yield* awaitWorkflowTerminationProof(workflow, command, engine, deadline);
    return yield* persistTerminationProof(
      command,
      workflow,
      store,
      runtime,
      proof,
      acceptedAt,
      deadline,
    );
  });

const executeCancelCommand = (
  command: WorkflowCommand,
  workflow: RunnableWorkflow,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  store: WorkflowStoreService,
  runtime: WorkflowRuntimeService,
) =>
  Effect.gen(function* () {
    const { acceptedAt, deadline } = yield* acceptedChildCancellationDeadline(command);
    const run = yield* readAcceptedChildForCancellation(command, store, acceptedAt, deadline);
    if (isTerminalWorkflowRunStatus(run.status)) return;
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (now >= deadline)
      return yield* Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId }));
    const startSuppressed = yield* operationBeforeCancellationDeadline(
      store.suppressUnclaimedStart({
        command,
        runId: command.runId,
        workflowName: command.workflowName,
        definitionVersion: command.definitionVersion,
        executionId: command.executionId,
        acceptedAtEpochMs: acceptedAt,
        deadlineEpochMs: deadline,
      }),
      deadline,
      command.runId,
    );
    if (startSuppressed) return;
    const afterSuppressionAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (afterSuppressionAt >= deadline)
      return yield* Effect.fail(new WorkflowCancellationDeadlineExpired({ runId: command.runId }));
    const currentRun = yield* operationBeforeCancellationDeadline(
      store.getRun(command.runId),
      deadline,
      command.runId,
    );
    if (!cancellationRunMatchesAcceptedChild(currentRun, command, acceptedAt))
      return yield* Effect.fail(cancellationIdentityError(command, afterSuppressionAt, deadline));
    if (isTerminalWorkflowRunStatus(currentRun.status)) return;
    return yield* cancelAndPersistAfterProof(
      command,
      workflow,
      engine,
      store,
      runtime,
      acceptedAt,
      deadline,
    );
  });

const executeWorkflowCommand = (
  command: WorkflowCommand,
  runtime: WorkflowRuntimeService,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  store: WorkflowStoreService,
) =>
  Effect.gen(function* () {
    const workflow = yield* runtime.workflow(command.workflowName);
    const currentVersion = runtime.version(workflow);
    if (currentVersion !== command.definitionVersion) {
      return yield* Effect.fail(
        new Error(
          `Workflow definition version mismatch for ${command.workflowName}: queued ${command.definitionVersion}, registered ${currentVersion}`,
        ),
      );
    }
    return yield* Match.value(command.kind).pipe(
      Match.when("start", () => executeStartCommand(command, workflow, engine, store)),
      Match.when("cancel", () => executeCancelCommand(command, workflow, engine, store, runtime)),
      Match.when("resume", () =>
        withWorkflowEngine(engine)(workflow.resume(command.executionId)).pipe(
          Effect.andThen(store.markRun(command.runId, "running")),
        ),
      ),
      Match.when("event", () =>
        Effect.gen(function* () {
          const payload = yield* Schema.decodeUnknownEffect(WorkflowEventCommandPayload)(
            command.payload,
          );
          const parsed = yield* parseWorkflowEventId(payload.eventId);
          if (
            parsed.workflowName !== command.workflowName ||
            parsed.executionId !== command.executionId
          ) {
            return yield* Effect.fail(
              new Error(
                `Workflow event ${payload.eventId} does not belong to execution ${command.executionId}`,
              ),
            );
          }
          const event = yield* runtime.event(payload.eventId);
          yield* withWorkflowEngine(engine)(event.sendUnknown(payload.eventId, payload.value));
          yield* store.markRun(command.runId, "running");
        }),
      ),
      Match.exhaustive,
    );
  });

export const workflowRuntimeCommandExecutorLayer = Layer.effect(
  WorkflowCommandExecutor,
  Effect.gen(function* () {
    const runtime = yield* WorkflowRuntime;
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const store = yield* WorkflowStore;
    return {
      execute: (command: WorkflowCommand) =>
        executeWorkflowCommand(command, runtime, engine, store),
      recoverLateStart: Effect.suspend(
        () =>
          store.recoverLateStart?.(
            (name, version, id) =>
              Effect.gen(function* () {
                const workflow = yield* runtime.workflow(name);
                if (runtime.version(workflow) !== version)
                  return yield* Effect.fail(new Error("Late admission definition changed"));
                yield* withWorkflowEngine(engine)(workflow.interrupt(id));
              }),
            runtime.registeredDefinitions ?? [],
          ) ?? Effect.void,
      ),
    };
  }),
);

const jsonOrDescription = (value: unknown): WorkflowJson =>
  Option.match(Schema.decodeUnknownOption(Schema.Json)(value), {
    onNone: () => {
      try {
        return { description: JSON.stringify(value) ?? String(value) };
      } catch {
        return { description: String(value) };
      }
    },
    onSome: (json) => json,
  });

const hasMalformedMessageDefect = (cause: Cause.Cause<unknown>) =>
  cause.reasons.some(
    (reason) =>
      (Cause.isFailReason(reason) && ClusterError.MalformedMessage.is(reason.error)) ||
      (Cause.isDieReason(reason) && ClusterError.MalformedMessage.is(reason.defect)),
  );

const markRunFailedAfterPermanentReconciliationError = (
  snapshot: WorkflowReconciliationSnapshot,
  store: WorkflowStoreService,
  options: {
    readonly reconciliationCause: string;
    readonly errorMessage: string;
    readonly successLog: string;
    readonly failureLog: string;
    readonly operationDeadline: number;
  },
) => {
  const run = snapshot.run;
  const runAnnotations = {
    executionId: run.executionId,
    runId: run.runId,
    workflowName: run.workflowName,
  };
  return store
    .markRunFromReconciliation(snapshot, "failed", options.operationDeadline, {
      error: { message: options.errorMessage },
    })
    .pipe(
      Effect.flatMap((marked) =>
        marked
          ? Effect.logWarning(options.successLog).pipe(
              Effect.annotateLogs({
                ...runAnnotations,
                cause: options.reconciliationCause,
              }),
            )
          : Effect.logWarning(
              "Kept workflow run fenced because reconciliation was not persisted",
            ).pipe(
              Effect.annotateLogs({
                ...runAnnotations,
                cause: options.reconciliationCause,
              }),
            ),
      ),
      Effect.tapCause((markingCause) =>
        Effect.logError(options.failureLog).pipe(
          Effect.annotateLogs({
            ...runAnnotations,
            markingCause: Cause.pretty(markingCause),
            reconciliationCause: options.reconciliationCause,
          }),
        ),
      ),
      Effect.ignore,
    );
};

const persistReconciliationFailure = (
  cause: Cause.Cause<unknown>,
  runtime: WorkflowRuntimeService,
  workflow: RunnableWorkflow,
  run: WorkflowRun,
  snapshot: WorkflowReconciliationSnapshot,
  store: WorkflowStoreService,
  deadline: number,
) =>
  Cause.hasInterruptsOnly(cause)
    ? store.markRunFromReconciliation(snapshot, "cancelled", deadline)
    : Effect.sync(() => runtime.materializeFailure(workflow, cause)).pipe(
        Effect.catchCause((materializationCause) =>
          Effect.logError("Failed to materialize workflow run failure").pipe(
            Effect.annotateLogs({
              cause: Cause.pretty(materializationCause),
              executionId: run.executionId,
              runId: run.runId,
              workflowName: run.workflowName,
            }),
            Effect.as({ message: Cause.pretty(cause) }),
          ),
        ),
        Effect.flatMap((error) =>
          store.markRunFromReconciliation(snapshot, "failed", deadline, { error }),
        ),
      );

const persistReconciliationExit = (
  exit: Exit.Exit<unknown, unknown>,
  runtime: WorkflowRuntimeService,
  workflow: RunnableWorkflow,
  run: WorkflowRun,
  snapshot: WorkflowReconciliationSnapshot,
  store: WorkflowStoreService,
  deadline: number,
) =>
  Match.valueTags(exit, {
    Success: ({ value }) =>
      store.markRunFromReconciliation(snapshot, "succeeded", deadline, {
        result: jsonOrDescription(value),
      }),
    Failure: ({ cause }) =>
      persistReconciliationFailure(cause, runtime, workflow, run, snapshot, store, deadline),
  });

const persistReconciliationResult = (
  result: Workflow.Result<unknown, unknown>,
  runtime: WorkflowRuntimeService,
  workflow: RunnableWorkflow,
  run: WorkflowRun,
  snapshot: WorkflowReconciliationSnapshot,
  store: WorkflowStoreService,
  deadline: number,
) =>
  Match.valueTags(result, {
    Suspended: () => Effect.void,
    Complete: ({ exit }) =>
      persistReconciliationExit(exit, runtime, workflow, run, snapshot, store, deadline),
  });

const reconcileWorkflowPollResult = (
  result: Option.Option<Workflow.Result<unknown, unknown>>,
  runtime: WorkflowRuntimeService,
  workflow: RunnableWorkflow,
  run: WorkflowRun,
  snapshot: WorkflowReconciliationSnapshot,
  store: WorkflowStoreService,
  deadline: number,
) =>
  Option.match(result, {
    onNone: () => Effect.void,
    onSome: (value) =>
      persistReconciliationResult(value, runtime, workflow, run, snapshot, store, deadline),
  });

const recoverReconciliationPollFailure = (
  cause: Cause.Cause<unknown>,
  run: WorkflowRun,
  snapshot: WorkflowReconciliationSnapshot,
  store: WorkflowStoreService,
  deadline: number,
) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  // Workflow.poll converts remote result-decoding failures to defects with
  // Effect.orDie. The execution is already terminal in storage, so record
  // that defect once instead of warning on every reconciliation forever.
  if (hasMalformedMessageDefect(cause)) {
    const reconciliationCause = Cause.pretty(cause);
    return markRunFailedAfterPermanentReconciliationError(snapshot, store, {
      reconciliationCause,
      errorMessage: `Workflow execution state could not be decoded: ${reconciliationCause}`,
      successLog: "Marked workflow run as failed after undecodable execution state",
      failureLog: "Failed to mark workflow run after undecodable execution state",
      operationDeadline: deadline,
    });
  }
  return Effect.logWarning("Failed to reconcile workflow run").pipe(
    Effect.annotateLogs({
      cause: Cause.pretty(cause),
      executionId: run.executionId,
      runId: run.runId,
      workflowName: run.workflowName,
    }),
  );
};

const getFreshReconciliationSnapshot = (
  listedRun: WorkflowRun,
  store: WorkflowStoreService,
  observationDeadline: number,
) =>
  store
    .getRunForReconciliation(listedRun, observationDeadline)
    .pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning(
              "Kept workflow reconciliation fenced because fresh state could not be read",
              cause,
            ).pipe(Effect.as(undefined)),
      ),
    );

const getReconciliationOperationDeadline = (
  snapshot: WorkflowReconciliationSnapshot,
  afterReadAt: number,
  observationDeadline: number,
) =>
  Effect.gen(function* () {
    const run = snapshot.run;
    const cancellationDeadline = Predicate.isNotNullish(run.cancellationDeadline)
      ? run.cancellationDeadline.getTime()
      : undefined;
    if (Predicate.isNotUndefined(cancellationDeadline) && afterReadAt >= cancellationDeadline) {
      // The durable non-cancelled command and its immutable deadline remain
      // the uncertainty record. Do not open another engine-poll or mutation
      // window after the one exact bounded acknowledgement has elapsed.
      yield* Effect.logWarning(
        "Workflow run remains unresolved after its immutable cancellation deadline",
      ).pipe(
        Effect.annotateLogs({
          cancellationDeadline,
          executionId: run.executionId,
          runId: run.runId,
          workflowName: run.workflowName,
        }),
      );
      return undefined;
    }
    const admissionDeadline = acceptedChildFinalizationDeadline(run.createdAt.getTime());
    if (Predicate.isNotUndefined(cancellationDeadline))
      return Math.min(observationDeadline, cancellationDeadline);
    return afterReadAt < admissionDeadline
      ? Math.min(observationDeadline, admissionDeadline)
      : observationDeadline;
  });

const reconcileRun = (
  listedRun: WorkflowRun,
  runtime: WorkflowRuntimeService,
  engine: WorkflowEngine.WorkflowEngine["Service"],
  store: WorkflowStoreService,
) =>
  Effect.gen(function* () {
    const readStartedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const observationDeadline = readStartedAt + Duration.toMillis(lateTerminalReadbackBudgetMillis);
    const snapshot = yield* getFreshReconciliationSnapshot(listedRun, store, observationDeadline);
    if (Predicate.isUndefined(snapshot)) return;
    const run = snapshot.run;
    const afterReadAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const boundedDeadline = yield* getReconciliationOperationDeadline(
      snapshot,
      afterReadAt,
      observationDeadline,
    );
    if (Predicate.isUndefined(boundedDeadline)) return;
    const reconciliation = Effect.gen(function* () {
      const workflow = yield* runtime.workflow(run.workflowName);
      const result = yield* withWorkflowEngine(engine)(workflow.poll(run.executionId));
      yield* reconcileWorkflowPollResult(
        result,
        runtime,
        workflow,
        run,
        snapshot,
        store,
        boundedDeadline,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        recoverReconciliationPollFailure(cause, run, snapshot, store, boundedDeadline),
      ),
    );
    const observed = yield* runReconciliationPollBeforeDeadline(
      engine,
      run.executionId,
      reconciliation,
      boundedDeadline,
    );
    if (observed._tag === "AlreadyRunning" || observed._tag === "TimedOut") return;
    if (Exit.isFailure(observed.exit)) return yield* Effect.failCause(observed.exit.cause);
    return observed.exit.value;
  });

export type WorkflowReconciliationOptions = {
  readonly batchSize?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly cursor?: Ref.Ref<WorkflowRunCursor | undefined> | undefined;
};

export const reconcileWorkflowRuns = (options: WorkflowReconciliationOptions = {}) =>
  Effect.gen(function* () {
    const runtime = yield* WorkflowRuntime;
    const engine = yield* WorkflowEngine.WorkflowEngine;
    const store = yield* WorkflowStore;
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    const listDeadline = now + Duration.toMillis(lateTerminalReadbackBudgetMillis);
    const cursor = Predicate.isUndefined(options.cursor)
      ? undefined
      : yield* Ref.get(options.cursor);
    const listedObservation = yield* runEffectBeforeDeadline(
      store.listRuns("running", options.batchSize ?? 100, cursor, listDeadline).pipe(
        Effect.map(Option.some),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logError("Failed to list workflow runs for reconciliation", cause).pipe(
                Effect.as(Option.none<ReadonlyArray<WorkflowRun>>()),
              ),
        ),
      ),
      listDeadline,
    );
    if (listedObservation._tag === "TimedOut") return 0;
    if (Exit.isFailure(listedObservation.exit))
      return yield* Effect.failCause(listedObservation.exit.cause);
    const listed = listedObservation.exit.value;
    if (Option.isNone(listed)) {
      return 0;
    }
    const runs = listed.value;
    const lastRun = runs.at(-1);
    yield* Effect.forEach(runs, (run) => reconcileRun(run, runtime, engine, store), {
      concurrency: options.concurrency ?? 10,
      discard: true,
    });
    if (Predicate.isNotUndefined(options.cursor)) {
      yield* Ref.set(
        options.cursor,
        Predicate.isUndefined(lastRun) ? undefined : workflowRunCursorFrom(lastRun),
      );
    }
    return runs.length;
  });
