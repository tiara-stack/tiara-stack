import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { captureApiLeader } from "./owned-api-process-identity";

const target = { processId: 42, processGroupId: 42, bindingDigest: "a".repeat(64) };
const boot = "12345678-1234-4abc-8123-123456789abc";
const stat = (ticks = "12345", group = "42", state = "S") =>
  `42 (api ) (with spaces)\n)) ${state} 1 ${group} ${Array(16).fill("0").join(" ")} ${ticks} ${Array(30).fill("0").join(" ")}\n`;
const fixture = () => {
  const data = { boot, stat: stat(), started: 123000, reads: 0 };
  const reader = {
    platform: "linux",
    boot: () =>
      Effect.sync(() => {
        data.reads++;
        return data.boot + "\n";
      }),
    stat: (id: number) =>
      Effect.sync(() => {
        expect(id).toBe(42);
        return data.stat;
      }),
    startedAt: (id: number, group: number) =>
      Effect.sync(() => {
        expect([id, group]).toEqual([42, 42]);
        return data.started;
      }),
  };
  return { data, reader };
};
it.effect("pins the source-compatible digest and compares only the original target", () =>
  Effect.gen(function* () {
    const { reader, data } = fixture();
    const supplied = { ...target };
    const effect = captureApiLeader(supplied, reader);
    supplied.processId = 99;
    const handle = yield* effect;
    expect(handle.identity).toEqual({
      processId: 42,
      processGroupId: 42,
      processStartedAt: 123000,
      processBirthIdentity: boot + ":12345",
      identityDigest: "b23c84f8466fc7e50c68ff527462f837ba57ba117718b79c711c66b683ae7cc8",
    });
    const check = handle.recheck(supplied);
    supplied.processId = 42;
    expect(yield* Effect.isFailure(check)).toBe(true);
    const initial = { ...handle.identity };
    handle.identity.processId = 99;
    expect(yield* handle.recheck(target)).toEqual(initial);
    const before = data.reads;
    for (const patch of [
      { processId: 43 },
      { processGroupId: 43 },
      { bindingDigest: "b".repeat(64) },
    ])
      expect(yield* Effect.isFailure(handle.recheck({ ...target, ...patch }))).toBe(true);
    expect(data.reads).toBe(before);
  }),
);
it.effect(
  "rejects unsafe IDs, nonleaders, invalid binding and unsupported platforms before I/O",
  () =>
    Effect.gen(function* () {
      const { reader, data } = fixture();
      for (const id of [0, -1, NaN, Infinity, 2.5, 2147483648, Number.MAX_SAFE_INTEGER + 1])
        expect(
          yield* Effect.isFailure(
            captureApiLeader({ ...target, processId: id, processGroupId: id }, reader),
          ),
        ).toBe(true);
      for (const patch of [{ processGroupId: 1 }, { bindingDigest: "wrong" }])
        expect(yield* Effect.isFailure(captureApiLeader({ ...target, ...patch }, reader))).toBe(
          true,
        );
      expect(
        yield* Effect.isFailure(captureApiLeader(target, { ...reader, platform: "darwin" })),
      ).toBe(true);
      expect(data.reads).toBe(0);
    }),
);
it.effect(
  "refuses replacement, missing leader with surviving peers, zombies and malformed birth data",
  () =>
    Effect.gen(function* () {
      for (const patch of [
        { started: 123001 },
        { started: NaN },
        { started: 0 },
        { boot: "bad" },
        { boot: "a" + boot.slice(1) },
        ...[
          stat("12346"),
          stat("0"),
          stat("1.2"),
          stat("18446744073709551616"),
          stat("12345", "9"),
          stat().replace("42 (", "43 ("),
          stat("12345", "42", "Z"),
          stat("12345", "42", "X"),
          "42 (bad",
          "42 () S 1 42",
          "",
        ].map((value) => ({ stat: value })),
      ]) {
        const { data, reader } = fixture();
        const handle = yield* captureApiLeader(target, reader);
        Object.assign(data, patch);
        expect(yield* Effect.isFailure(handle.recheck(target))).toBe(true);
      }
    }),
);
it.effect("rejects a reused PID while start evidence is pending", () =>
  Effect.gen(function* () {
    const { reader, data } = fixture();
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      captureApiLeader(target, {
        ...reader,
        startedAt: () =>
          Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.as(123000),
          ),
      }),
    );
    yield* Deferred.await(entered);
    data.stat = stat("12346");
    yield* Deferred.succeed(resume, undefined);
    expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
  }),
);
it.effect("bounds each sample, sanitizes inaccessible evidence and preserves cancellation", () =>
  Effect.gen(function* () {
    const { reader } = fixture();
    for (const key of ["boot", "stat", "startedAt"]) {
      const probe = (read: () => Effect.Effect<never, Error>) =>
        captureApiLeader(target, { ...reader, [key]: read });
      const error = yield* Effect.flip(probe(() => Effect.fail(new Error("private-marker"))));
      expect(Cause.pretty(Cause.fail(error))).not.toContain("private-marker");
      const stalled = yield* Effect.forkChild(probe(() => Effect.never));
      yield* TestClock.adjust("5 seconds");
      expect((yield* Fiber.await(stalled))._tag).toBe("Failure");
      const exit = yield* Effect.exit(probe(() => Effect.interrupt));
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
  }),
);
it.live("observes only an isolated disposable Linux leader and refuses after exit", () =>
  Effect.gen(function* () {
    if (process.platform !== "linux") return;
    const child = spawn(
      process.execPath,
      [
        "-e",
        "process.stdin.resume();process.stdin.on('end',()=>process.exit(0));setTimeout(()=>process.exit(1),4000)",
      ],
      { detached: true, stdio: ["pipe", "ignore", "ignore"], env: {} },
    );
    const spawned = once(child, "spawn");
    const exited = once(child, "exit");
    const finish = Effect.promise(async () => {
      if (!child.stdin.writableEnded) child.stdin.end();
      await exited;
    });
    yield* Effect.gen(function* () {
      yield* Effect.promise(() => spawned);
      if (!child.pid) return yield* Effect.die("no fixture PID");
      const live = { ...target, processId: child.pid, processGroupId: child.pid };
      const handle = yield* captureApiLeader(live);
      expect(yield* handle.recheck(live)).toEqual(handle.identity);
      yield* finish;
      expect(yield* Effect.isFailure(handle.recheck(live))).toBe(true);
    }).pipe(Effect.ensuring(finish));
  }),
);

it.effect("refuses inconsistent start samples and never follows a surviving member", () =>
  Effect.gen(function* () {
    const { reader } = fixture();
    let starts = 0;
    const handle = yield* captureApiLeader(target, {
      ...reader,
      startedAt: () => Effect.succeed(++starts === 4 ? 124000 : 123000),
    });
    expect(yield* Effect.isFailure(handle.recheck(target))).toBe(true);
    const members = new Set([42, 43]);
    const observed: number[] = [];
    const pinned = yield* captureApiLeader(target, {
      ...reader,
      stat: (id) =>
        Effect.suspend(() => {
          observed.push(id);
          return members.has(id) ? Effect.succeed(stat()) : Effect.fail(new Error("leader gone"));
        }),
    });
    members.delete(42);
    expect(yield* Effect.isFailure(pinned.recheck(target))).toBe(true);
    expect(observed.every((id) => id === 42)).toBe(true);
    expect(members.has(43)).toBe(true);
  }),
);
