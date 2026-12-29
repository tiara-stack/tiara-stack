import { expect, it } from "@effect/vitest";
import { Effect, Layer, Logger, Schema, Fiber, Deferred } from "effect";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import { makeSmokeTelemetry } from "./ownedSmokeTelemetry";

const bindings = Schema.decodeUnknownSync(OwnedPreviewRuntimeBindingsSchema)({
  schemaVersion: 1,
  statePlanePolicy: "owned-admission",
  sessionId: "session",
  generation: 1,
  owner: "session",
  attemptId: "attempt",
  sourceRevision: "revision",
  controllerUrl: "",
  triggers: [],
  smokeEnabled: true,
  smokeTargets: [],
  ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "smoke.echo" },
});
const expected = {
  role: "runner",
  statePlanePolicy: "owned-admission",
  sessionId: "session",
  generation: 1,
  attemptId: "attempt",
  sourceRevision: "revision",
  controllerUrl: "",
  workflowGroupTarget: "workflow-execution:fixture",
  workflowStoreIdentityDigest: "a".repeat(64),
  deploymentManifestDigest: "sha256:" + "b".repeat(64),
};
const input = { role: "runner", statePlanePolicy: "owned-admission", bindings, expected };
const local = Effect.fnUntraced(function* (request = input) {
  const mode = yield* makeSmokeTelemetry(request, () => {
    throw new Error("unexpected defaults");
  });
  if (mode.mode !== "local-only") return yield* Effect.die("expected local");
  return mode;
});
it.effect("rejects incomplete inert requests before selecting defaults", () =>
  Effect.gen(function* () {
    let calls = 0;
    const defaults = () => {
      calls++;
      return Layer.empty;
    };
    const refuse = (patch: Partial<Parameters<typeof makeSmokeTelemetry>[0]>) =>
      Effect.isFailure(makeSmokeTelemetry({ ...input, ...patch }, defaults));
    for (const deploymentManifestDigest of ["", "bad", "sha256:" + "0".repeat(64)])
      expect(yield* refuse({ expected: { ...expected, deploymentManifestDigest } })).toBe(true);
    for (const patch of [
      { owner: "other" },
      { controllerUrl: "other" },
      { workflowClusterStorePrefix: "other" },
      { ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "other" } },
      { sessionId: "other" },
      { generation: 2 },
      { attemptId: "" },
      { attemptId: "other" },
      { sourceRevision: "next" },
      { smokeEnabled: false },
      { ownedInertSmokeTarget: undefined },
      { smokeTargets: ["external"] },
      { triggers: [{ name: "autoCheckin", targets: ["external"] }] },
    ])
      expect(yield* refuse({ bindings: { ...bindings, ...patch } })).toBe(true);
    for (const patch of [
      { bindings: undefined },
      { expected: undefined },
      { role: "producer" },
      { role: "api", expected: undefined },
      { statePlanePolicy: "shared-admission" },
    ])
      expect(yield* refuse(patch)).toBe(true);
    for (const patch of [
      { workflowStoreIdentityDigest: "bad" },
      { workflowGroupTarget: "" },
      { generation: 0 },
      { attemptId: " " },
    ]) {
      expect(yield* refuse({ expected: { ...expected, ...patch } })).toBe(true);
    }
    expect(calls).toBe(0);
    for (const role of ["producer", "browser-runner", "runner"])
      expect(
        (yield* makeSmokeTelemetry({ role, statePlanePolicy: "deployment-default" }, defaults))
          .mode,
      ).toBe("service-default");
    expect(calls).toBe(3);
  }),
);
it.effect("replaces ambient loggers and retains only local finalization evidence", () =>
  Effect.gen(function* () {
    const mode = yield* local();
    let forwarded = 0;
    const spy = Logger.make(() => {
      forwarded++;
    });
    const log = Effect.gen(function* () {
      expect(mode.snapshot()).toBeNull();
      yield* Effect.log("private-value");
      return yield* Logger.CurrentLoggers;
    });
    const retained = yield* log.pipe(
      Effect.provide(mode.layer),
      Effect.provide(Logger.layer([spy])),
    );
    expect(forwarded).toBe(0);
    const closed = mode.snapshot();
    expect(closed).toMatchObject({
      status: "complete-local",
      processId: process.pid,
      traceExporter: "not-installed-by-owned-smoke-layer",
      loggerSink: { attemptedCount: 1, entryCount: 1 },
    });
    expect(JSON.stringify(closed)).not.toContain("private-value");
    expect(mode.snapshot()).toEqual(closed);
    yield* Effect.log("late").pipe(Effect.provideService(Logger.CurrentLoggers, retained));
    expect(mode.snapshot()).toMatchObject({
      status: "incomplete-local",
      loggerSink: {
        entryCount: 1,
        attemptedCount: 2,
        lateWriteCount: 1,
        contentDigest: closed?.loggerSink.contentDigest,
      },
    });
    expect(yield* Effect.isFailure(Effect.void.pipe(Effect.provide(mode.layer)))).toBe(true);
    const other = yield* local({
      ...input,
      bindings: { ...bindings, attemptId: "next" },
      expected: { ...expected, attemptId: "next" },
    });
    yield* Effect.void.pipe(Effect.provide(other.layer));
    expect(other.snapshot()?.bindingDigest).not.toBe(closed?.bindingDigest);
    expect(other.snapshot()?.processInstanceId).toBe(closed?.processInstanceId);
  }),
);
it.effect("accounts for eviction, truncation and unsupported messages", () =>
  Effect.gen(function* () {
    const small = yield* local();
    yield* Effect.forEach(Array.from({ length: 130 }), () => Effect.log("x"), {
      discard: true,
    }).pipe(Effect.provide(small.layer));
    expect(small.snapshot()?.loggerSink).toMatchObject({ entryCount: 128, droppedCount: 2 });
    const large = yield* local();
    yield* Effect.gen(function* () {
      yield* Effect.log({
        toJSON() {
          throw new Error("secret");
        },
      });
      for (let i = 0; i < 50; i++) yield* Effect.log("界".repeat(10000));
    }).pipe(Effect.provide(large.layer));
    const sink = large.snapshot()?.loggerSink;
    expect(sink).toMatchObject({ attemptedCount: 51, truncatedCount: 50, redactedCount: 1 });
    expect(sink?.retainedBytes).toBeLessThanOrEqual(65536);
    expect(sink?.droppedCount).toBeGreaterThan(0);
    expect(large.snapshot()?.status).toBe("incomplete-local");
  }),
);
it.effect("closes on interruption", () =>
  Effect.gen(function* () {
    const mode = yield* local();
    const started = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      Effect.gen(function* () {
        yield* Effect.log("before");
        yield* Deferred.succeed(started, undefined);
        yield* Effect.never;
      }).pipe(Effect.provide(mode.layer)),
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(fiber);
    expect(mode.snapshot()?.loggerSink.entryCount).toBe(1);
  }),
);
