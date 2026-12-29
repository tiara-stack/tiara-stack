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
              yield* c.handoff({ current: (checkout) => checkout === c.checkout });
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
            const operation = {
              cancel: c.verify,
              discard: c.discard,
              transfer: c.handoff({ current: (checkout) => checkout === c.checkout }),
            }[action];
            const first = yield* Effect.forkChild(operation);
            yield* Deferred.await(entered);
            const waiting = yield* Effect.forkChild(
              Deferred.succeed(queued, undefined).pipe(
                Effect.andThen(
                  action === "transfer"
                    ? c.discard
                    : c.handoff({ current: (checkout) => checkout === c.checkout }),
                ),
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
        expect(
          yield* Effect.isFailure(
            stale.handoff({ current: (checkout) => checkout === stale.checkout }),
          ),
        ).toBe(true);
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
              yield* c.handoff({ current: (checkout) => checkout === c.checkout });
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

it.live("checks the pinned live receiver only after the final directory wait", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const root = join(scratch, "original");
      yield* fs.makeDirectory(root);
      for (const mode of ["current", "rotate", "expire", "revoke"]) {
        const entered = yield* Deferred.make<void>(),
          release = yield* Deferred.make<void>();
        let candidate = "",
          calls = 0;
        const live = { version: 1, now: 9, active: true };
        class Host {
          #version = live.version;
          current(path: string) {
            calls++;
            return (
              path === candidate && live.version === this.#version && live.now < 10 && live.active
            );
          }
        }
        const host = new Host();
        let pause = false;
        const system = {
          ...fs,
          realPath: (p: string) =>
            Effect.gen(function* () {
              if (pause && p === candidate) {
                pause = false;
                yield* Deferred.succeed(entered, undefined);
                yield* Deferred.await(release);
              }
              return yield* fs.realPath(p);
            }),
        };
        const fiber = yield* Effect.forkChild(
          withPrivateDirectory(system, root, stage, (c) => {
            candidate = c.checkout;
            pause = true;
            return c.handoff(host);
          }),
        );
        yield* Deferred.await(entered);
        const prior = calls;
        Object.assign(host, { current: () => true });
        if (mode === "rotate") live.version++;
        if (mode === "expire") live.now++;
        if (mode === "revoke") live.active = false;
        yield* Deferred.succeed(release, undefined);
        const result = yield* Fiber.await(fiber);
        expect(prior).toBe(0);
        expect(calls).toBe(1);
        expect(result._tag === "Success").toBe(mode === "current");
        expect(yield* fs.exists(candidate)).toBe(mode === "current");
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
it.live("refuses missing, malformed, throwing and asynchronous guards without disclosure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const root = join(scratch, "original");
      yield* fs.makeDirectory(root);
      const thrown = () => {
        throw new Error("private-marker");
      };
      for (const invalid of [
        undefined,
        {},
        { current: 0 },
        {
          get current() {
            return thrown();
          },
        },
        { current: thrown },
        { current: () => 1 },
        { current: () => undefined },
        { current: () => Promise.resolve(true) },
        { current: () => Promise.reject(new Error("private-marker")) },
      ]) {
        let candidate = "";
        const error = yield* Effect.flip(
          withPrivateDirectory(fs, root, stage, (c) => {
            candidate = c.checkout;
            const runtime = { guard: { current: () => false } };
            Object.assign(runtime, { guard: invalid });
            return c.handoff(runtime.guard);
          }),
        );
        expect(error.reason).toBe("unverified");
        expect(Cause.pretty(Cause.fail(error))).not.toContain("private-marker");
        expect(yield* fs.exists(candidate)).toBe(false);
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("retains guard denial and uncertain disposal without a second guard call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const scratch = yield* fs.makeTempDirectoryScoped();
      const root = join(scratch, "original");
      yield* fs.makeDirectory(root);
      let calls = 0,
        candidate = "";
      const wrapped = {
        ...fs,
        realPath: (entry: string) => fs.realPath(calls === 0 ? entry : join(scratch, "missing")),
      };
      const exit = yield* Effect.exit(
        withPrivateDirectory(wrapped, root, stage, (c) => {
          candidate = c.checkout;
          return c.handoff({
            current: () => {
              calls++;
              return false;
            },
          });
        }),
      );
      expect(calls).toBe(1);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        const errors = exit.cause.reasons
          .filter(Cause.isFailReason)
          .map((reason) => reason.error.reason);
        expect(errors).toContain("unverified");
        expect(errors).toContain("discard-unconfirmed");
      }
      expect(yield* fs.exists(candidate)).toBe(true);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
