import { Duration, Effect, Exit, Fiber } from "effect";

/** One read-only workflow observation bound; it never caps a workflow's lifetime. */
export const workflowReconciliationObservationBudgetMillis = Duration.toMillis(Duration.seconds(5));

export type DeadlineResult<A, E> =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<A, E>;
      readonly completedAt: number;
    }
  | { readonly _tag: "TimedOut"; readonly deadline: number };

/**
 * Observes an effect only until an absolute clock deadline. The observed effect
 * runs detached so an uninterruptible dependency cannot hold the caller after
 * the deadline; cleanup still signals interruption, but never waits for it.
 */
export const runEffectBeforeDeadline = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  deadline: number,
): Effect.Effect<DeadlineResult<A, E>, never, R> => {
  const observe = (fiber: Fiber.Fiber<Exit.Exit<A, E>, never>, operationStarted: () => boolean) =>
    Effect.gen(function* () {
      const timer = Effect.gen(function* () {
        const timerStartedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
        if (!Number.isFinite(deadline) || timerStartedAt >= deadline)
          return { _tag: "TimedOut" } as const;
        yield* Effect.sleep(Duration.millis(deadline - timerStartedAt));
        return { _tag: "TimedOut" } as const;
      });
      const winner = yield* Effect.raceFirst(
        Fiber.join(fiber).pipe(Effect.map((exit) => ({ _tag: "Completed", exit }) as const)),
        timer,
      );
      if (winner._tag === "TimedOut") return { _tag: "TimedOut", deadline } as const;
      if (!operationStarted()) return { _tag: "TimedOut", deadline } as const;
      const completedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      if (completedAt > deadline) return { _tag: "TimedOut", deadline } as const;
      return { _tag: "Completed", exit: winner.exit, completedAt } as const;
    });

  const interruptWithoutWaiting = (fiber: Fiber.Fiber<Exit.Exit<A, E>, never>) =>
    Effect.forkDetach(Fiber.interrupt(fiber)).pipe(Effect.asVoid);

  return Effect.gen(function* () {
    const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
    if (!Number.isFinite(deadline) || now >= deadline) {
      return { _tag: "TimedOut", deadline } as const;
    }
    let operationStarted = false;
    const guardedOperation = Effect.gen(function* () {
      const startedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      if (!Number.isFinite(deadline) || startedAt >= deadline) return yield* Effect.interrupt;
      operationStarted = true;
      return yield* effect;
    });

    return yield* Effect.acquireUseRelease(
      Effect.forkDetach(Effect.exit(guardedOperation)),
      (fiber) => observe(fiber, () => operationStarted),
      interruptWithoutWaiting,
    );
  });
};
