import { Schema } from "effect";

export const OwnedAutonomousTriggerName = Schema.Literals(["autoCheckin", "autoRoleCleanup"]);

export const OwnedInertSmokeTargetSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  kind: Schema.Literal("owned-inert"),
  target: Schema.Literal("smoke.echo"),
});

export type OwnedInertSmokeTarget = typeof OwnedInertSmokeTargetSchema.Type;

export const ownedInertSmokeTargetId = "smoke.echo" as const;

export const ownedInertSmokeTargetMatches = (
  actual: OwnedInertSmokeTarget | undefined,
  expected: OwnedInertSmokeTarget | undefined,
) =>
  actual === undefined
    ? expected === undefined
    : expected !== undefined &&
      actual.schemaVersion === expected.schemaVersion &&
      actual.kind === expected.kind &&
      actual.target === expected.target;

export const OwnedAutonomousTriggerBindingSchema = Schema.Struct({
  name: OwnedAutonomousTriggerName,
  targets: Schema.NonEmptyArray(Schema.NonEmptyString),
});

/** Session-derived runtime input. The controller remains the source of authority. */
export const OwnedPreviewRuntimeBindingsSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  statePlanePolicy: Schema.Literal("owned-admission"),
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: Schema.optionalKey(Schema.NonEmptyString),
  owner: Schema.NonEmptyString,
  sourceRevision: Schema.NonEmptyString,
  /** Exact per-attempt Effect Cluster store prefix, supplied from the durable owned plan. */
  workflowClusterStorePrefix: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[a-z0-9_]{1,50}$/)),
  ),
  controllerUrl: Schema.String,
  triggers: Schema.Array(OwnedAutonomousTriggerBindingSchema),
  smokeEnabled: Schema.Boolean,
  smokeTargets: Schema.Array(Schema.NonEmptyString),
  ownedInertSmokeTarget: Schema.optionalKey(OwnedInertSmokeTargetSchema),
});

export type OwnedAutonomousTriggerName = typeof OwnedAutonomousTriggerName.Type;
export type OwnedAutonomousTriggerBinding = typeof OwnedAutonomousTriggerBindingSchema.Type;
export type OwnedPreviewRuntimeBindings = typeof OwnedPreviewRuntimeBindingsSchema.Type;
