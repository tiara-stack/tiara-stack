import { badArgument } from "effect/PlatformError";
import { fstatSync } from "node:fs";
import { lstat, rmdir } from "node:fs/promises";
import path from "node:path";
import { Cause, Effect, Exit, Schema, Semaphore, type FileSystem } from "effect";

type Fs = FileSystem.FileSystem;
class OwnershipError extends Schema.TaggedErrorClass<OwnershipError>()(
  "PrivateCandidateOwnershipError",
  {
    reason: Schema.Literals(["unverified", "closed", "discard-unconfirmed"]),
  },
) {}
const unknown = () => new OwnershipError({ reason: "unverified" });
const deny = () => Effect.fail(unknown());
const inspect = (directory: string) =>
  Effect.tryPromise({ try: () => lstat(directory, { bigint: true }), catch: unknown });
const privateEntry = (directory: string) =>
  Effect.gen(function* () {
    const info = yield* inspect(directory);
    if (
      ![
        info.isDirectory(),
        info.ino > 0n,
        info.uid === BigInt(process.geteuid?.() ?? -1),
        (info.mode & 0o5777n) === 0o700n,
      ].every(Boolean)
    )
      return yield* deny();
    return info;
  });
const pin = (fs: Fs, directory: string) =>
  Effect.gen(function* () {
    const before = yield* privateEntry(directory);
    const handle = yield* fs.open(directory, { flag: "r" });
    const verify = (entry: string) =>
      Effect.gen(function* () {
        const canonical = yield* fs.realPath(entry);
        const current = yield* privateEntry(entry);
        const held = yield* Effect.try({
          try: () => fstatSync(handle.fd, { bigint: true }),
          catch: unknown,
        });
        if (
          ![
            canonical === entry,
            held.isDirectory(),
            before.dev === held.dev,
            before.ino === held.ino,
            current.dev === held.dev,
            current.ino === held.ino,
          ].every(Boolean)
        )
          return yield* deny();
      }).pipe(Effect.mapError(unknown));
    yield* verify(directory);
    return verify;
  });
const ensurePrivate = (fs: Fs, directory: string) =>
  Effect.gen(function* () {
    if (!(yield* fs.exists(directory))) yield* fs.makeDirectory(directory, { mode: 0o700 });
    return yield* pin(fs, directory);
  });
// Requires a trusted checkout parent and exclusive private namespace. Path
// checks cannot exclude malicious same-UID swaps inside a filesystem call.
// A fresh empty quarantine directory avoids overwriting existing siblings.
const acquire = (fs: Fs, root: string) =>
  Effect.gen(function* () {
    const base = path.join(path.dirname(root), ".tiara-workflow-api-candidates");
    const parent = path.join(base, path.basename(root));
    const verifyBase = yield* ensurePrivate(fs, base);
    const verifyParent = yield* ensurePrivate(fs, parent);
    const parents = verifyBase(base).pipe(Effect.andThen(verifyParent(parent)));
    yield* parents;
    const checkout = yield* fs.makeTempDirectory({
      directory: parent,
      prefix: "tiara-workflow-api-candidate-",
    });
    if (
      path.dirname(checkout) !== parent ||
      !path.basename(checkout).startsWith("tiara-workflow-api-candidate-")
    )
      return yield* deny();
    const verifyTree = yield* pin(fs, checkout);
    const verify = parents.pipe(Effect.andThen(verifyTree(checkout)));
    const dispose = Effect.scoped(
      Effect.gen(function* () {
        yield* verify;
        const quarantine = yield* fs.makeTempDirectory({ directory: parent, prefix: ".discard-" });
        const verifyQuarantine = yield* pin(fs, quarantine);
        const isolated = path.join(quarantine, "candidate");
        yield* verify;
        yield* verifyQuarantine(quarantine);
        yield* fs.rename(checkout, isolated);
        yield* parents;
        yield* verifyQuarantine(quarantine);
        yield* verifyTree(isolated);
        yield* fs.remove(isolated, { recursive: true });
        yield* parents;
        yield* verifyQuarantine(quarantine);
        yield* Effect.tryPromise({ try: () => rmdir(quarantine), catch: unknown });
      }),
    ).pipe(Effect.mapError(() => new OwnershipError({ reason: "discard-unconfirmed" })));
    return { checkout, verify, dispose };
  }).pipe(Effect.mapError(unknown));

type Directory = Effect.Success<ReturnType<typeof acquire>>;
const captureGuard = (guard: { readonly current: (checkout: string) => boolean }) => {
  try {
    const current = guard.current;
    return typeof current === "function" ? current.bind(guard) : undefined;
  } catch {
    return undefined;
  }
};
const lifecycle = ({ checkout, verify, dispose }: Directory) => {
  const lock = Semaphore.makeUnsafe(1);
  let state: "owned" | "discarded" | "transferred" | "uncertain" = "owned";
  const check = Effect.suspend(() =>
    state === "owned" ? verify : Effect.fail(new OwnershipError({ reason: "closed" })),
  );
  const discard = (finalizing: boolean) =>
    Effect.uninterruptible(
      lock.withPermit(
        Effect.gen(function* () {
          if (state === "discarded" || (finalizing && state === "transferred")) return;
          if (state === "transferred")
            return yield* Effect.fail(new OwnershipError({ reason: "closed" }));
          if (state === "uncertain") return yield* deny();
          state = "uncertain";
          yield* dispose;
          state = "discarded";
        }),
      ),
    );
  // The trusted host must synchronously check its live authority for this
  // checkout. This cannot fence external changes or authorize a later launch.
  const handoff = (guard: { readonly current: (checkout: string) => boolean }) => {
    const current = captureGuard(guard);
    if (!current) return deny();
    return lock.withPermit(
      check.pipe(
        Effect.andThen(
          Effect.try({
            try: () => {
              const decision: unknown = current(checkout);
              if (decision !== true) {
                // A malformed async callback may reject after the refusal.
                if (decision instanceof Promise) void decision.catch(() => undefined);
                throw unknown();
              }
              state = "transferred";
            },
            catch: unknown,
          }),
        ),
      ),
    );
  };
  return {
    release: discard(true),
    publicControls: { discard: discard(false), handoff, verify: lock.withPermit(check) },
  };
};
// No capability escapes until staging and verification finish. Wait for each
// filesystem mutation to complete before honoring cancellation and disposing.
const stagingFs = (fs: Fs, verify: Directory["verify"]): Fs => {
  const guarded = <A, E>(operation: Effect.Effect<A, E>) =>
    Effect.uninterruptible(
      verify.pipe(
        Effect.mapError(() => badArgument({ module: "FileSystem", method: "private-candidate" })),
        Effect.andThen(operation),
      ),
    );
  return {
    ...fs,
    makeDirectory: (...args) => guarded(fs.makeDirectory(...args)),
    writeFile: (...args) => guarded(fs.writeFile(...args)),
    copyFile: (...args) => guarded(fs.copyFile(...args)),
    chmod: (...args) => guarded(fs.chmod(...args)),
    symlink: (...args) => guarded(fs.symlink(...args)),
  };
};
export const withPrivateDirectory = <A, E, R, S extends object, X>(
  fs: Fs,
  root: string,
  stage: (fs: Fs, owned: Pick<Directory, "checkout" | "verify">) => Effect.Effect<S, X>,
  use: (value: S & ReturnType<typeof lifecycle>["publicControls"]) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.acquireUseRelease(
      acquire(fs, root).pipe(
        Effect.map((directory) => ({ directory, controls: lifecycle(directory) })),
      ),
      ({ directory, controls }) =>
        Effect.gen(function* () {
          yield* directory.verify;
          const staged = yield* stage(stagingFs(fs, directory.verify), {
            checkout: directory.checkout,
            verify: directory.verify,
          });
          yield* controls.publicControls.verify;
          return yield* use({ ...staged, ...controls.publicControls });
        }),
      ({ controls }, exit) =>
        Effect.gen(function* () {
          const cleanup = yield* Effect.exit(controls.release);
          if (Exit.isFailure(cleanup))
            return yield* Effect.failCause(
              Exit.isFailure(exit) ? Cause.combine(exit.cause, cleanup.cause) : cleanup.cause,
            );
        }),
    ),
  );
