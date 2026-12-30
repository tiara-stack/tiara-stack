import { Effect, Exit, Fiber, Data } from "effect";
import { contextOptions, verifiedRoute } from "./navigation";
import type { ScreenshotRenderTarget } from "./schema";
export const bounded = <A, E>(effect: Effect.Effect<A, E>, ms: number) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(Effect.interruptible(effect));
      return yield* restore(Effect.interruptible(Fiber.join(fiber)).pipe(Effect.timeout(ms))).pipe(
        Effect.onError(() => Effect.sync(() => fiber.interruptUnsafe())),
      );
    }),
  );

export class CleanupUnproved extends Data.TaggedError("ScreenshotCleanupUnproved") {}
type Resource = { close: () => Effect.Effect<void, unknown> };
type Handler = (route: Parameters<typeof verifiedRoute>[0]) => Promise<void>;
type CaptureContext<E> = Resource & {
  route: (pattern: "**/*", handler: Handler) => Effect.Effect<void, E>;
  capture: (target: ScreenshotRenderTarget) => Effect.Effect<Uint8Array, E>;
};
export type Launch<E> = () => Effect.Effect<
  Resource & {
    newContext: (options: ReturnType<typeof contextOptions>) => Effect.Effect<CaptureContext<E>, E>;
  },
  E
>;

const close = (resource: Resource) =>
  bounded(
    Effect.suspend(() => resource.close()),
    5000,
  ).pipe(Effect.catchCause(() => Effect.fail(new CleanupUnproved())));

// Transfer ownership under the mask. An acquisition that outlives its waiter
// retains responsibility for closing the late handle, never for using it.
const usingResource = <R extends Resource, E, A, F>(
  acquire: () => Effect.Effect<R, E>,
  ms: number,
  use: (resource: R) => Effect.Effect<A, F>,
) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let abandoned = false;
      let ready: R | undefined;
      const worker = yield* Effect.forkDetach(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const resource = yield* Effect.suspend(acquire);
            if (abandoned) yield* close(resource);
            else ready = resource;
            return resource;
          }),
        ),
      );
      const acquired = yield* Effect.exit(
        restore(Effect.interruptible(Fiber.join(worker)).pipe(Effect.timeout(ms))),
      );
      if (Exit.isFailure(acquired)) {
        abandoned = true;
        if (ready) yield* close(ready).pipe(Effect.ignore);
        return yield* Effect.failCause(acquired.cause);
      }
      const result = yield* Effect.exit(restore(Effect.suspend(() => use(acquired.value))));
      const closed = yield* Effect.exit(close(acquired.value));
      if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      if (Exit.isFailure(closed)) return yield* Effect.failCause(closed.cause);
      return result.value;
    }),
  );

export const strictCapture = <E>(launch: Launch<E>, target: ScreenshotRenderTarget) =>
  usingResource(launch, 30000, (browser) =>
    Effect.gen(function* () {
      const controller = new AbortController();
      let active = 0;
      let failed = false;
      const deadline = performance.now() + 29000;
      const bytes = yield* usingResource(
        () => browser.newContext(contextOptions()),
        10000,
        (context) =>
          Effect.gen(function* () {
            yield* context.route("**/*", async (route) => {
              if (controller.signal.aborted) return;
              active++;
              try {
                await Effect.runPromise(verifiedRoute(route, target.spreadsheetId, deadline), {
                  signal: controller.signal,
                });
              } catch {
                failed = true;
              } finally {
                active--;
              }
            });
            return yield* context.capture(target);
          }).pipe(Effect.ensuring(Effect.sync(() => controller.abort()))),
      );
      if (active !== 0 || failed) return yield* Effect.fail(new CleanupUnproved());
      return bytes;
    }),
  );
