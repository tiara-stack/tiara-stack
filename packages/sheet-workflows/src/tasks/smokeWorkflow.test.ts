import { Workflow } from "effect/unstable/workflow";
import { expect, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import { SmokeWorkflow } from "../workflows/smoke";
import { prepareOwnedSmoke } from "./smokeWorkflowIdentity";

const request = {
  owner: "session",
  sessionId: "session",
  sourceRevision: "revision",
  generation: 2,
  attemptId: "attempt",
  storeIdentityDigest: "a".repeat(64),
  targetIds: ["b", "a"],
};
const evidence = ({ payload, binding }: Effect.Success<ReturnType<typeof prepareOwnedSmoke>>) => ({
  payload,
  binding,
  observedAt: 42,
  result: { message: payload.message, runId: payload.runId, executionId: binding.executionId },
});
it.effect("matches the v2 vector and real smoke.echo execution without scheduling", () =>
  Effect.gen(function* () {
    const targetIds = [...request.targetIds];
    const prepared = yield* prepareOwnedSmoke({ ...request, targetIds });
    expect(targetIds).toEqual(["b", "a"]);
    targetIds.pop();
    const observed = evidence(prepared);
    expect(prepared.payload.targetIds).toEqual(["a", "b"]);
    expect(prepared.binding).toMatchObject({
      workflowName: "smoke.echo",
      definitionVersion: "smoke.echo/v2",
      runId: "e445f16ef8e021a0652b68886fb35d7f4b41a3e9069d3fbe44f609c3ed6d0e0a",
      executionId: "c40d40309db9313af853c3988b0a0ffe",
    });
    expect(
      yield* SmokeWorkflow.executionId({ message: "k3d-smoke", runId: prepared.payload.runId }),
    ).toBe(prepared.binding.executionId);
    const receipt = yield* prepared.verify(observed);
    expect(receipt).toMatchObject({
      terminalStatus: "succeeded",
      binding: prepared.binding,
      observedAt: 42,
    });
    const again = yield* prepareOwnedSmoke({ ...request, targetIds: ["a", "b"] });
    expect(yield* again.verify(observed)).toEqual(receipt);
  }),
);
it.effect("rejects ambiguous requests and coherent evidence from another attempt or store", () =>
  Effect.gen(function* () {
    const prepared = yield* prepareOwnedSmoke(request);
    for (const patch of [
      { owner: "other" },
      { sessionId: "other" },
      { targetIds: [] },
      { targetIds: ["a", "a"] },
      { targetIds: undefined },
      { generation: 0 },
      { storeIdentityDigest: "private" },
    ]) {
      expect(yield* Effect.flip(prepareOwnedSmoke({ ...request, ...patch }))).toBe(
        "owned-smoke-evidence-invalid",
      );
    }
    for (const patch of [
      { owner: "other", sessionId: "other" },
      { attemptId: "other" },
      { generation: 3 },
      { sourceRevision: "other" },
      { targetIds: ["a"] },
      { storeIdentityDigest: "b".repeat(64) },
    ]) {
      const other = evidence(yield* prepareOwnedSmoke({ ...request, ...patch }));
      expect(yield* Effect.isFailure(prepared.verify(other))).toBe(true);
    }
  }),
);
it.effect(
  "requires exact observed payload, binding and successful result and redacts failures",
  () =>
    Effect.gen(function* () {
      const prepared = yield* prepareOwnedSmoke(request);
      const original = evidence(prepared);
      for (const part of ["binding", "payload", "result"] as const) {
        for (const field of Object.keys(original[part])) {
          const changed = { ...original, [part]: { ...original[part], [field]: "private" } };
          expect(yield* Effect.flip(prepared.verify(changed))).toBe("owned-smoke-evidence-invalid");
        }
      }
      for (const patch of [
        { result: null },
        { result: { ...original.result, error: "private" } },
        { observedAt: Infinity },
        { observedAt: 0 },
        { payload: { ...original.payload, targetIds: ["b", "a"] } },
      ]) {
        expect(yield* Effect.isFailure(prepared.verify({ ...original, ...patch }))).toBe(true);
      }
      expect((yield* prepared.verify(original)).terminalStatus).toBe("succeeded");
    }),
);

const terminalCodec = Schema.toCodecJson(
  Schema.Exit(
    Workflow.Result({ success: SmokeWorkflow.successSchema, error: SmokeWorkflow.errorSchema }),
    Schema.Unknown,
    Schema.Defect,
  ),
);
const history = Effect.fnUntraced(function* (
  prepared: Effect.Success<ReturnType<typeof prepareOwnedSmoke>>,
) {
  const { binding, observedAt, result } = evidence(prepared);
  const terminal = yield* Schema.encodeEffect(terminalCodec)(
    Exit.succeed(new Workflow.Complete({ exit: Exit.succeed(result) })),
  );
  return {
    binding,
    observedAt,
    request: prepared.encodedRequest,
    terminal: JSON.stringify(terminal),
  };
});

it.effect(
  "round-trips the v2 request and pinned Effect exit while the active codec remains legacy",
  () =>
    Effect.gen(function* () {
      const mutable = { ...request, targetIds: [...request.targetIds] };
      const p = yield* prepareOwnedSmoke(mutable);
      mutable.targetIds.pop();
      mutable.storeIdentityDigest = "b".repeat(64);
      const wire = yield* history(p);
      expect(p.binding.payloadDigest).toBe(
        "725da485842fa5292aa6fa314542b346e5c31dac75f47893fc215750b43a44dd",
      );
      expect(JSON.parse(wire.request)).toEqual(p.payload);
      const receipt = yield* p.readback(wire);
      expect(receipt).toEqual(yield* p.verify(evidence(p)));
      expect(yield* p.readback(wire)).toEqual(receipt);
      const legacy = yield* Schema.encodeEffect(SmokeWorkflow.payloadSchema)(p.payload);
      const decoded = yield* Schema.decodeUnknownEffect(SmokeWorkflow.payloadSchema)(legacy);
      expect(Object.keys(decoded).sort()).toEqual(["message", "runId"]);
      expect(yield* SmokeWorkflow.executionId(decoded)).toBe(p.binding.executionId);
      expect(
        yield* Effect.isFailure(p.readback({ ...wire, request: JSON.stringify(legacy) })),
      ).toBe(true);
    }),
);

it.effect(
  "never fills missing scope or accepts a substituted request from the same execution",
  () =>
    Effect.gen(function* () {
      const p = yield* prepareOwnedSmoke(request);
      const wire = yield* history(p);
      for (const [field, value] of Object.entries({
        owner: "other",
        sessionId: "other",
        generation: 3,
        attemptId: "next",
        sourceRevision: "next",
        targetIds: ["a", "c"],
        storeIdentityDigest: "b".repeat(64),
      })) {
        const partial: Record<string, unknown> = { ...p.payload };
        delete partial[field];
        for (const body of [partial, { ...p.payload, [field]: value }]) {
          expect(
            yield* Effect.isFailure(p.readback({ ...wire, request: JSON.stringify(body) })),
          ).toBe(true);
        }
      }
      for (const targetIds of [["b", "a"], ["a", "a"], []]) {
        expect(
          yield* Effect.isFailure(
            p.readback({ ...wire, request: JSON.stringify({ ...p.payload, targetIds }) }),
          ),
        ).toBe(true);
      }
      for (const patch of [
        { attemptId: "next" },
        { generation: 3 },
        { sourceRevision: "next" },
        { storeIdentityDigest: "b".repeat(64) },
      ]) {
        const q = yield* prepareOwnedSmoke({ ...request, ...patch });
        const other = yield* history(q);
        expect(q.binding.executionId === p.binding.executionId).toBe(
          "storeIdentityDigest" in patch,
        );
        expect(yield* Effect.isFailure(p.readback(other))).toBe(true);
        expect(yield* Effect.isFailure(p.readback({ ...other, binding: p.binding }))).toBe(true);
        expect(yield* Effect.isFailure(p.readback({ ...wire, binding: q.binding }))).toBe(true);
      }
    }),
);
it.effect("requires exact nested terminal history and refuses ambiguous or partial JSON", () =>
  Effect.gen(function* () {
    const p = yield* prepareOwnedSmoke(request);
    const wire = yield* history(p);
    const result = evidence(p).result;
    const success = (value: unknown) => ({ _tag: "Success", value });
    const complete = (exit: unknown) => success({ _tag: "Complete", exit });
    const fail = { _tag: "Failure", cause: [] };
    for (const body of [
      result,
      success(result),
      fail,
      success({ _tag: "Suspended" }),
      complete(fail),
      complete(success({ ...result, private: true })),
      complete(success({ ...result, executionId: "other" })),
      complete(success({ ...result, runId: "other" })),
      complete(success({ ...result, message: "other" })),
      { ...complete(success(result)), extra: true },
    ]) {
      expect(yield* Effect.isFailure(p.readback({ ...wire, terminal: JSON.stringify(body) }))).toBe(
        true,
      );
    }
    for (const patch of [
      { request: '{"private":true,' + wire.request.slice(1) },
      { request: '{"own\\u0065r":"private",' + wire.request.slice(1) },
      { terminal: '{"_tag":"Failure",' + wire.terminal.slice(1) },
      { terminal: "private" },
      { terminal: undefined },
      { binding: undefined },
      { observedAt: 0 },
      { observedAt: Infinity },
      { observedAt: NaN },
      { success: true },
    ]) {
      expect(yield* Effect.flip(p.readback({ ...wire, ...patch }))).toBe(
        "owned-smoke-evidence-invalid",
      );
    }
  }),
);
