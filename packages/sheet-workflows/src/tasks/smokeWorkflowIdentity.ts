import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  PreviewSmokeWorkflowExecutionBinding as Binding,
  PreviewSmokeWorkflowTerminalReceipt as Receipt,
} from "sheet-workflow-contracts";
import { SmokeWorkflow } from "../workflows/smoke";

const definitionVersion = "smoke.echo/v2";
const scope = Schema.Struct({
  owner: Schema.NonEmptyString,
  sourceRevision: Schema.NonEmptyString,
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.NonEmptyString,
  storeIdentityDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  targetIds: Schema.NonEmptyArray(Schema.NonEmptyString),
});
const payloadSchema = Schema.Struct({
  message: Schema.Literal("k3d-smoke"),
  runId: Schema.String,
  ...scope.fields,
});
const observation = Schema.Struct({
  binding: Binding,
  payload: payloadSchema,
  result: SmokeWorkflow.successSchema,
  observedAt: Schema.Finite.check(Schema.isGreaterThan(0)),
});
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const invalid = "owned-smoke-evidence-invalid";
const strict = { onExcessProperty: "error" } as const;

// The caller must supply an independently trusted scope. Store identity is bound
// by the payload digest, not by the v2 run key shared with durable readback.
export const prepareOwnedSmoke = (request: unknown) =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknownEffect(scope)(request, strict);
    const { owner, sourceRevision, generation, attemptId, sessionId, storeIdentityDigest } = input;
    const targetIds = Object.freeze(
      yield* Schema.decodeUnknownEffect(scope.fields.targetIds)(input.targetIds.slice().sort()),
    );
    if (owner !== sessionId || new Set(targetIds).size !== targetIds.length)
      return yield* Effect.fail(invalid);
    const runId = digest([
      definitionVersion,
      owner,
      sourceRevision,
      generation,
      attemptId,
      targetIds,
    ]);
    const payload = Object.freeze({
      message: "k3d-smoke" as const,
      runId,
      owner,
      sourceRevision,
      sessionId,
      generation,
      attemptId,
      storeIdentityDigest,
      targetIds,
    });
    const executionId = yield* SmokeWorkflow.executionId(payload);
    const binding = Object.freeze(
      yield* Schema.decodeUnknownEffect(Binding)({
        schemaVersion: 1,
        sessionId,
        generation,
        attemptId,
        sourceRevision,
        workId: `owned-smoke:${runId}`,
        runId,
        executionId,
        workflowName: SmokeWorkflow.name,
        definitionVersion,
        payloadDigest: digest(payload),
        storeIdentityDigest,
      }),
    );
    const verify = (evidence: unknown) =>
      Effect.gen(function* () {
        const actual = yield* Schema.decodeUnknownEffect(observation)(evidence, strict);
        const { message, runId: returnedRun, executionId: returnedExecution } = actual.result;
        if (
          !Schema.toEquivalence(Binding)(binding, actual.binding) ||
          digest(actual.payload) !== binding.payloadDigest ||
          message !== payload.message ||
          returnedRun !== runId ||
          returnedExecution !== executionId
        )
          return yield* Effect.fail(invalid);
        return yield* Schema.decodeUnknownEffect(Receipt)({
          schemaVersion: 1,
          binding,
          terminalStatus: "succeeded",
          observedAt: actual.observedAt,
          resultDigest: digest({ message, runId, executionId }),
        });
      }).pipe(Effect.mapError(() => invalid));
    return { payload, binding, verify };
  }).pipe(Effect.mapError(() => invalid));
