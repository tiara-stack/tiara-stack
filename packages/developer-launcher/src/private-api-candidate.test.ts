import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Fiber, FileSystem } from "effect";
import { join } from "node:path";
import { withPrivateDirectory } from "./private-api-candidate";

it.live("cancels handoff during final verification before ownership transfers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const root = join(scratch, "original");
      yield* fs.makeDirectory(root);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let pause = false,
        candidate = "",
        accepted = false;
      const paused = {
        ...fs,
        realPath: (entry: string) =>
          Effect.gen(function* () {
            if (pause && entry === candidate) {
              pause = false;
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return yield* fs.realPath(entry);
          }),
      };
      const fiber = yield* Effect.forkChild(
        withPrivateDirectory(
          paused,
          root,
          (_, owned) => Effect.succeed({ checkout: owned.checkout }),
          (c) =>
            Effect.gen(function* () {
              candidate = c.checkout;
              pause = true;
              yield* c.handoff;
              accepted = true;
            }),
        ),
      );
      yield* Deferred.await(entered);
      fiber.interruptUnsafe();
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);
      const exit = yield* Fiber.await(fiber);
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(accepted).toBe(false);
      expect(yield* fs.exists(root)).toBe(true);
      expect(yield* fs.exists(candidate)).toBe(false);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const stage = (_: FileSystem.FileSystem, owned: { checkout: string }) =>
  Effect.succeed({ checkout: owned.checkout });
for (const action of ["cancel", "discard", "transfer"] as const) {
  it.live("serializes a paused verification with " + action, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const scratch = yield* fs.makeTempDirectoryScoped();
        const root = join(scratch, "original");
        yield* fs.makeDirectory(root);
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const queued = yield* Deferred.make<void>();
        let pause = "",
          attempts = 0;
        const handles: FileSystem.File[] = [];
        const observed = {
          ...fs,
          open: (...args: Parameters<typeof fs.open>) =>
            fs.open(...args).pipe(
              Effect.tap((handle) =>
                Effect.sync(() => {
                  handles.push(handle);
                }),
              ),
            ),
          realPath: (entry: string) =>
            Effect.gen(function* () {
              if (entry === pause) {
                pause = "";
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* fs.realPath(entry);
            }),
        };
        const stale = yield* withPrivateDirectory(observed, root, stage, (c) =>
          Effect.gen(function* () {
            pause = c.checkout;
            const operation = { cancel: c.verify, discard: c.discard, transfer: c.handoff }[action];
            const first = yield* Effect.forkChild(operation);
            yield* Deferred.await(entered);
            const waiting = yield* Effect.forkChild(
              Deferred.succeed(queued, undefined).pipe(
                Effect.andThen(action === "transfer" ? c.discard : c.handoff),
                Effect.tap(() =>
                  Effect.sync(() => {
                    attempts++;
                  }),
                ),
              ),
            );
            yield* Deferred.await(queued);
            if (action === "cancel") waiting.interruptUnsafe();
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(first);
            const result = yield* Fiber.await(waiting);
            if (action === "cancel") {
              expect(result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause)).toBe(true);
              yield* c.discard;
            } else expect(result._tag).toBe("Failure");
            return c;
          }),
        );
        expect(attempts).toBe(0);
        expect(yield* fs.exists(stale.checkout)).toBe(action === "transfer");
        expect(yield* Effect.isFailure(stale.handoff)).toBe(true);
        expect(yield* Effect.isFailure(stale.verify)).toBe(true);
        expect(handles.length).toBeGreaterThanOrEqual(3);
        for (const handle of handles) expect(yield* Effect.isFailure(handle.stat)).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
}
it.live("retains the transferred candidate after caller interruption or failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const root = join(scratch, "original");
      yield* fs.makeDirectory(root);
      for (const cancel of [true, false]) {
        const accepted = yield* Deferred.make<string>();
        const fiber = yield* Effect.forkChild(
          withPrivateDirectory(fs, root, stage, (c) =>
            Effect.gen(function* () {
              yield* c.handoff;
              yield* Deferred.succeed(accepted, c.checkout);
              return yield* cancel ? Effect.never : Effect.fail("after-transfer");
            }),
          ),
        );
        const path = yield* Deferred.await(accepted);
        if (cancel) fiber.interruptUnsafe();
        const exit = yield* Fiber.await(fiber);
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(cancel);
        expect(yield* fs.exists(path)).toBe(true);
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
