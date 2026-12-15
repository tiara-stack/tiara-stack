import { Cause, Context, Duration, Effect, Exit, Layer, Option, Predicate, Schema } from "effect";
import type { WorkflowCommand, WorkflowJson } from "./store";
import {
  WorkflowCancellationDeadlineExpired,
  WorkflowClockBehindAcceptance,
  WorkflowStartAcceptanceUncertain,
  WorkflowStore,
} from "./store";
import { acceptedChildFinalizationDeadline } from "./contract";
import { runEffectBeforeDeadline } from "./internal/deadline";

export interface WorkflowCommandExecutorService {
  readonly recoverLateStart?: Effect.Effect<void, unknown>;
  readonly execute: (command: WorkflowCommand) => Effect.Effect<void, unknown>;
}

export class WorkflowCommandExecutor extends Context.Service<
  WorkflowCommandExecutor,
  WorkflowCommandExecutorService
>()("effect-zero-workflow/WorkflowCommandExecutor") {
  static readonly testLayer = (service: WorkflowCommandExecutor["Service"]) =>
    Layer.succeed(WorkflowCommandExecutor, service);
}

export const workflowCommandExecutorLayer = (
  execute: WorkflowCommandExecutorService["execute"],
): Layer.Layer<WorkflowCommandExecutor> => WorkflowCommandExecutor.testLayer({ execute });

export type WorkflowDispatcherOptions = {
  readonly workerId?: string | undefined;
  readonly batchSize?: number | undefined;
  readonly concurrency?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly retryDelay?: ((attempt: number) => Duration.Input) | undefined;
  readonly pollInterval?: Duration.Input | undefined;
  readonly materializePermanentFailure?:
    | ((command: WorkflowCommand, cause: Cause.Cause<unknown>) => WorkflowJson)
    | undefined;
};

const errorJson = (cause: Cause.Cause<unknown>): WorkflowJson => {
  const error = Cause.findErrorOption(cause);
  const message = Option.match(error, {
    onNone: () => Cause.pretty(cause),
    onSome: (value) =>
      Predicate.isError(value)
        ? value.message
        : Option.match(Schema.decodeUnknownOption(Schema.Json)(value), {
            onNone: () => Cause.pretty(cause),
            onSome: (json) => (Predicate.isString(json) ? json : JSON.stringify(json)),
          }),
  });
  return {
    message,
  };
};

const logIfStale = (settled: boolean, message: string, command: WorkflowCommand) =>
  settled
    ? Effect.void
    : Effect.logWarning(message).pipe(
        Effect.annotateLogs({
          commandId: command.commandId,
          leaseToken: command.leaseToken,
        }),
      );

const defaultRetryDelay = (attempt: number): Duration.Duration => {
  const cappedExponentialSeconds = Math.min(2 ** attempt, 300);
  const jitterFactor = 0.5 + Math.random() * 0.5;
  return Duration.seconds(cappedExponentialSeconds * jitterFactor);
};

const materializePermanentFailure = (
  options: WorkflowDispatcherOptions,
  command: WorkflowCommand,
  cause: Cause.Cause<unknown>,
  fallback: WorkflowJson,
) => {
  const materializer = options.materializePermanentFailure;
  return Predicate.isUndefined(materializer)
    ? Effect.succeed(fallback)
    : Effect.sync(() => materializer(command, cause)).pipe(
        Effect.catchCause((materializationCause) =>
          Effect.logError("Failed to materialize permanent workflow command failure").pipe(
            Effect.annotateLogs({
              cause: Cause.pretty(materializationCause),
              commandId: command.commandId,
              runId: command.runId,
            }),
            Effect.as(fallback),
          ),
        ),
      );
};

const cancellationDeadline = (command: WorkflowCommand) => {
  const acceptedAt = command.acceptedAtEpochMs;
  return command.kind === "cancel" &&
    Predicate.isNotUndefined(acceptedAt) &&
    Number.isSafeInteger(acceptedAt)
    ? acceptedChildFinalizationDeadline(acceptedAt)
    : undefined;
};

const effectiveMaxAttempts = (command: WorkflowCommand, options: WorkflowDispatcherOptions) => {
  const configured = options.maxAttempts;
  if (Predicate.isUndefined(configured) || !Number.isFinite(configured)) return command.maxAttempts;
  return Math.min(command.maxAttempts, Math.max(1, Math.trunc(configured)));
};

const isCancellationDeadlineFailure = (cause: Cause.Cause<unknown>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => false,
    onSome: (failure) => failure instanceof WorkflowCancellationDeadlineExpired,
  });

const isStartAcceptanceUncertain = (cause: Cause.Cause<unknown>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => false,
    onSome: (failure) => failure instanceof WorkflowStartAcceptanceUncertain,
  });

const settleCancellationBeforeDeadline = (
  operation: Effect.Effect<boolean, unknown>,
  command: WorkflowCommand,
  deadline: number,
  message: string,
) =>
  runEffectBeforeDeadline(operation, deadline).pipe(
    Effect.flatMap((result) => {
      if (result._tag === "TimedOut") {
        return Effect.logWarning(
          `${message}; cancellation settlement is uncertain, so re-read durable state before treating its fences as held or released`,
        ).pipe(Effect.annotateLogs({ commandId: command.commandId, runId: command.runId }));
      }
      if (Exit.isFailure(result.exit)) {
        return Effect.logError(`${message}; command settlement is uncertain`).pipe(
          Effect.annotateLogs({
            cause: Cause.pretty(result.exit.cause),
            commandId: command.commandId,
            runId: command.runId,
          }),
        );
      }
      return logIfStale(result.exit.value, message, command);
    }),
  );

// No engine operation was attempted. Preserve the command even on its
// last configured attempt, with a positive delay measured on the SQL clock.
const clockLagDelay = (cause: Cause.Cause<unknown>, command: WorkflowCommand, now: number) => {
  const failure = Cause.findErrorOption(cause);
  if (
    Option.isNone(failure) ||
    !(failure.value instanceof WorkflowClockBehindAcceptance) ||
    failure.value.acceptedAt !== command.acceptedAtEpochMs
  )
    return undefined;
  return Duration.millis(Math.max(100, Math.min(5000, failure.value.acceptedAt - now)));
};

const handleCancellationFailure = (
  store: WorkflowStore["Service"],
  options: WorkflowDispatcherOptions,
  command: WorkflowCommand,
  cause: Cause.Cause<unknown>,
  error: WorkflowJson,
  deadline: number,
) =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (now >= deadline) {
      return yield* Effect.logWarning(
        "Expired cancellation is uncertain; no post-deadline retry or persistence was started",
      ).pipe(Effect.annotateLogs({ commandId: command.commandId, runId: command.runId }));
    }
    const delay = clockLagDelay(cause, command, now);
    if (delay !== undefined) {
      return yield* settleCancellationBeforeDeadline(
        store.retryCommand(command, delay, error, deadline),
        command,
        deadline,
        "Ignored stale clock-lag deferral",
      );
    }
    const cancellationDeadlineExpired = isCancellationDeadlineFailure(cause);
    const maxAttempts = effectiveMaxAttempts(command, options);
    if (cancellationDeadlineExpired || command.attempts >= maxAttempts) {
      const finalError = cancellationDeadlineExpired
        ? error
        : yield* materializePermanentFailure(options, command, cause, error);
      return yield* settleCancellationBeforeDeadline(
        store.failCommand(command, finalError, deadline),
        command,
        deadline,
        "Ignored expired workflow cancellation",
      );
    }
    return yield* settleCancellationBeforeDeadline(
      store.retryCommand(
        command,
        options.retryDelay?.(command.attempts) ?? defaultRetryDelay(command.attempts),
        error,
        deadline,
      ),
      command,
      deadline,
      "Ignored stale workflow cancellation retry",
    );
  });

const handleRetryableFailure = (
  store: WorkflowStore["Service"],
  options: WorkflowDispatcherOptions,
  command: WorkflowCommand,
  cause: Cause.Cause<unknown>,
  error: WorkflowJson,
) =>
  command.attempts >= effectiveMaxAttempts(command, options)
    ? materializePermanentFailure(options, command, cause, error).pipe(
        Effect.flatMap((materialized) => store.failCommand(command, materialized)),
        Effect.flatMap((settled) => logIfStale(settled, "Ignored stale workflow failure", command)),
      )
    : store
        .retryCommand(
          command,
          options.retryDelay?.(command.attempts) ?? defaultRetryDelay(command.attempts),
          error,
        )
        .pipe(
          Effect.flatMap((settled) => logIfStale(settled, "Ignored stale workflow retry", command)),
        );

const handleCancellationSuccess = (
  store: WorkflowStore["Service"],
  command: WorkflowCommand,
  deadline: number,
) =>
  Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (now >= deadline) {
      return yield* Effect.logWarning(
        "Exact post-deadline terminal acknowledgement completed; cancellation command remains fenced",
      ).pipe(Effect.annotateLogs({ commandId: command.commandId, runId: command.runId }));
    }
    return yield* settleCancellationBeforeDeadline(
      store.markCommandDelivered(command, deadline),
      command,
      deadline,
      "Ignored stale workflow cancellation acknowledgement",
    );
  });

const handleCommandFailure = (
  store: WorkflowStore["Service"],
  options: WorkflowDispatcherOptions,
  command: WorkflowCommand,
  cause: Cause.Cause<unknown>,
) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
  if (command.kind === "start" && isStartAcceptanceUncertain(cause)) {
    return Effect.logWarning(
      "Workflow start acceptance is uncertain; its durable command and cancellation fences remain held",
    ).pipe(Effect.annotateLogs({ commandId: command.commandId, runId: command.runId }));
  }
  const error = errorJson(cause);
  const deadline = cancellationDeadline(command);
  if (command.kind === "cancel" && Predicate.isNotUndefined(deadline)) {
    return handleCancellationFailure(store, options, command, cause, error, deadline);
  }
  if (command.kind === "cancel" && isCancellationDeadlineFailure(cause)) {
    return store
      .failCommand(command, error)
      .pipe(
        Effect.flatMap((settled) =>
          logIfStale(settled, "Ignored expired workflow cancellation", command),
        ),
      );
  }
  return handleRetryableFailure(store, options, command, cause, error);
};

export const dispatchWorkflowCommandBatch = (
  options: WorkflowDispatcherOptions = {},
): Effect.Effect<number, never, WorkflowStore | WorkflowCommandExecutor> =>
  Effect.gen(function* () {
    const store = yield* WorkflowStore;
    const executor = yield* WorkflowCommandExecutor;
    if (executor.recoverLateStart)
      yield* executor.recoverLateStart.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Late admission recovery unavailable", cause),
        ),
      );
    const requestedBatchSize = options.batchSize;
    const batchSize =
      Predicate.isUndefined(requestedBatchSize) || !Number.isFinite(requestedBatchSize)
        ? 25
        : Math.max(1, Math.trunc(requestedBatchSize));
    const requestedConcurrency = options.concurrency;
    const concurrency =
      Predicate.isUndefined(requestedConcurrency) || !Number.isFinite(requestedConcurrency)
        ? Math.min(batchSize, 25)
        : Math.min(100, Math.max(1, Math.trunc(requestedConcurrency)));
    const commands = yield* store
      .claim(batchSize, options.workerId ?? "workflow-dispatcher")
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logError("Failed to claim workflow commands", cause).pipe(Effect.as([])),
        ),
      );

    yield* Effect.forEach(
      commands,
      (command) =>
        executor.execute(command).pipe(
          Effect.matchCauseEffect({
            onFailure: (cause) => handleCommandFailure(store, options, command, cause),
            onSuccess: () => {
              const deadline = cancellationDeadline(command);
              return command.kind === "cancel" && Predicate.isNotUndefined(deadline)
                ? handleCancellationSuccess(store, command, deadline)
                : store
                    .markCommandDelivered(command)
                    .pipe(
                      Effect.flatMap((settled) =>
                        logIfStale(settled, "Ignored stale workflow delivery", command),
                      ),
                    );
            },
          }),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logError("Failed to persist workflow command delivery", cause).pipe(
                  Effect.annotateLogs({
                    commandId: command.commandId,
                    runId: command.runId,
                  }),
                ),
          ),
        ),
      { concurrency, discard: true },
    );

    return commands.length;
  });

export const runWorkflowCommandDispatcher = (
  options: WorkflowDispatcherOptions = {},
): Effect.Effect<never, never, WorkflowStore | WorkflowCommandExecutor> => {
  const pollInterval = options.pollInterval ?? Duration.seconds(1);
  return dispatchWorkflowCommandBatch(options).pipe(
    Effect.flatMap((dispatched) => (dispatched === 0 ? Effect.sleep(pollInterval) : Effect.void)),
    Effect.forever,
  );
};
