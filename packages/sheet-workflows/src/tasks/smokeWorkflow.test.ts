import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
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
