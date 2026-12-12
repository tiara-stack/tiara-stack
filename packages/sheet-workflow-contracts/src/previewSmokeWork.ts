import { Schema } from "effect";

const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));

export const PreviewSmokeWorkflowExecutionBinding = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.NonEmptyString,
  sourceRevision: Schema.NonEmptyString,
  workId: Schema.String.check(Schema.isPattern(/^owned-smoke:[a-f0-9]{64}$/)),
  runId: Digest,
  executionId: Schema.NonEmptyString,
  workflowName: Schema.Literal("smoke.echo"),
  definitionVersion: Schema.Literal("smoke.echo/v2"),
  payloadDigest: Digest,
  storeIdentityDigest: Digest,
});
export type PreviewSmokeWorkflowExecutionBinding = typeof PreviewSmokeWorkflowExecutionBinding.Type;

export const PreviewSmokeWorkflowTerminalReceipt = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  binding: PreviewSmokeWorkflowExecutionBinding,
  terminalStatus: Schema.Literal("succeeded"),
  resultDigest: Digest,
  observedAt: Schema.Number.check(Schema.isGreaterThan(0)),
});
export type PreviewSmokeWorkflowTerminalReceipt = typeof PreviewSmokeWorkflowTerminalReceipt.Type;

export const PreviewSmokeWorkBeginRequest = Schema.Struct({
  owner: Schema.NonEmptyString,
  targets: Schema.NonEmptyArray(Schema.NonEmptyString),
  workId: Schema.String.check(Schema.isPattern(/^owned-smoke:[a-f0-9]{64}$/)),
  executionBinding: Schema.optionalKey(PreviewSmokeWorkflowExecutionBinding),
});

export type PreviewSmokeWorkBeginRequest = typeof PreviewSmokeWorkBeginRequest.Type;

export const PreviewSmokeWorkTransitionRequest = Schema.Struct({
  workId: Schema.String.check(Schema.isPattern(/^owned-smoke:[a-f0-9]{64}$/)),
});

export const PreviewSmokeWorkflowTerminalReceiptRequest = Schema.Struct({
  workId: Schema.String.check(Schema.isPattern(/^owned-smoke:[a-f0-9]{64}$/)),
  receipt: PreviewSmokeWorkflowTerminalReceipt,
});
export type PreviewSmokeWorkflowTerminalReceiptRequest =
  typeof PreviewSmokeWorkflowTerminalReceiptRequest.Type;

export const PreviewSmokeWorkBeginResponse = Schema.Struct({
  state: Schema.Literals(["active", "settled"]),
});

export const PreviewSmokeWorkflowTerminalReceiptResponse = Schema.Struct({
  recorded: Schema.Literal(true),
});
