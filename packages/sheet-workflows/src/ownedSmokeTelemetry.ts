import { createHash, randomUUID } from "node:crypto";
import { Effect, Layer, Logger, Schema } from "effect";
import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
const ownedSmokeTelemetryPolicyId = "owned-smoke-inert-local-telemetry/v2" as const;
const processInstanceId = randomUUID();
const encoder = new TextEncoder();
const localLogMaximumEntries = 128;
const localLogMaximumBytes = 64 * 1024;
const localLogMaximumMessageBytes = 2048;
const missingManifestDigest = `sha256:${"0".repeat(64)}`;
const deploymentManifestDigestIsBound = (digest: string) =>
  /^sha256:[a-f0-9]{64}$/.test(digest) && digest !== missingManifestDigest;
const Digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * The owned local-only layer bounds logs in-process and installs no OTLP trace
 * exporter. Prometheus is provided separately and is outside this mode.
 */
const OwnedSmokeTelemetrySignalBoundary = {
  logs: "bounded-process-local-buffer/v1",
  traces: "otlp-exporter-not-installed-by-owned-smoke-layer",
  metrics: "externally-managed-prometheus-outside-owned-local-only-mode",
} as const;

const OwnedSmokeTelemetryFinalizationSchema = Schema.Struct({
  schema: Schema.Literal("owned-smoke-telemetry-finalization/v1"),
  status: Schema.Literals(["complete-local", "incomplete-local"]),
  policyId: Schema.Literal(ownedSmokeTelemetryPolicyId),
  bindingDigest: Digest,
  processInstanceId: Schema.NonEmptyString,
  processId: Schema.Int.check(Schema.isGreaterThan(0)),
  observedAtUtcMs: Schema.Number.check(Schema.isGreaterThan(0)),
  signalBoundary: Schema.Struct({
    logs: Schema.Literal(OwnedSmokeTelemetrySignalBoundary.logs),
    traces: Schema.Literal(OwnedSmokeTelemetrySignalBoundary.traces),
    metrics: Schema.Literal(OwnedSmokeTelemetrySignalBoundary.metrics),
  }),
  traceExporter: Schema.Literal("not-installed-by-owned-smoke-layer"),
  loggerSink: Schema.Struct({
    boundaryId: Schema.Literal("process-local-bounded-buffer/v1"),
    attemptedCount: Count,
    entryCount: Count,
    droppedCount: Count,
    lateWriteCount: Count,
    truncatedCount: Count,
    redactedCount: Count,
    retainedBytes: Count,
    maximumEntries: Schema.Int.check(Schema.isGreaterThan(0)),
    maximumBytes: Schema.Int.check(Schema.isGreaterThan(0)),
    contentDigest: Digest,
    forwarding: Schema.Literal("none-by-this-layer"),
  }),
  observationDigest: Digest,
});
type OwnedSmokeTelemetryFinalization = typeof OwnedSmokeTelemetryFinalizationSchema.Type;

const text = Schema.NonEmptyString.check(Schema.isTrimmed());
const identity = Schema.Struct({
  role: Schema.Literal("runner"),
  statePlanePolicy: Schema.Literal("owned-admission"),
  sessionId: text,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: text,
  sourceRevision: text,
  controllerUrl: Schema.String,
  workflowClusterStorePrefix: Schema.optionalKey(text),
  workflowGroupTarget: text,
  workflowStoreIdentityDigest: Digest,
  deploymentManifestDigest: Schema.String.check(Schema.makeFilter(deploymentManifestDigestIsBound)),
});
type Input = { role: string; statePlanePolicy: string; bindings?: unknown; expected?: unknown };
class Invalid extends Schema.TaggedErrorClass<Invalid>()("InvalidInertTelemetry", {}) {}
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const requestsInert = (input: Input) =>
  input.expected !== undefined ||
  (typeof input.bindings === "object" &&
    input.bindings !== null &&
    "ownedInertSmokeTarget" in input.bindings);

const ordinaryRunner = (input: Input) =>
  input.bindings === undefined &&
  input.expected === undefined &&
  input.statePlanePolicy !== "owned-admission";

// The supervisor authenticates the expected attempt and deployment before selection.
// Never turn a missing owned runner declaration into a forwarding fallback.
const select = Effect.fnUntraced(function* (input: Input) {
  if (input.role !== "runner") {
    if (requestsInert(input)) return yield* Effect.fail(new Invalid({}));
    return undefined;
  }
  if (ordinaryRunner(input)) return undefined;
  const strict = { onExcessProperty: "error" } as const;
  const b = yield* Schema.decodeUnknownEffect(OwnedPreviewRuntimeBindingsSchema)(
    input.bindings,
    strict,
  );
  if (input.statePlanePolicy !== b.statePlanePolicy) return yield* Effect.fail(new Invalid({}));
  if (!b.smokeEnabled && !b.ownedInertSmokeTarget && input.expected === undefined) return undefined;
  const pin = yield* Schema.decodeUnknownEffect(identity)(input.expected, strict);
  if (
    ![
      b.controllerUrl === pin.controllerUrl,
      b.workflowClusterStorePrefix === pin.workflowClusterStorePrefix,
      b.owner === pin.sessionId,
      b.sessionId === pin.sessionId,
      b.generation === pin.generation,
      b.sourceRevision === pin.sourceRevision,
      b.attemptId === pin.attemptId,
      b.smokeEnabled,
      b.ownedInertSmokeTarget !== undefined,
      b.triggers.length === 0,
      b.smokeTargets.length === 0,
    ].every(Boolean)
  )
    return yield* Effect.fail(new Invalid({}));
  return digest({
    policyId: ownedSmokeTelemetryPolicyId,
    ...pin,
    target: b.ownedInertSmokeTarget,
  });
});

// Never invoke caller-defined toJSON or string coercion. Effect supplies an
// argument array. Retain a single string and account for unsupported shapes.
const boundedMessage = (input: unknown) => {
  const value = Array.isArray(input) && input.length === 1 ? input[0] : input;
  if (typeof value !== "string") return { message: "[redacted]", redacted: true, truncated: false };
  const buffer = new Uint8Array(localLogMaximumMessageBytes);
  const { read, written } = encoder.encodeInto(value, buffer);
  return {
    message: new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(0, written)),
    truncated: read < value.length,
    redacted: false,
  };
};
const localLayer = (bindingDigest: string) => {
  let truncatedCount = 0,
    redactedCount = 0;
  const mode = {
    bindingDigest,
    policyId: ownedSmokeTelemetryPolicyId,
    processInstanceId,
    processId: process.pid,
  };
  const entries: Array<{ readonly line: string; readonly bytes: number }> = [];
  let retainedBytes = 0;
  let sequence = 0;
  let droppedCount = 0;
  let lateWriteCount = 0;
  let finalizedAtUtcMs: number | undefined;

  const makeFinalization = (): OwnedSmokeTelemetryFinalization | null => {
    if (finalizedAtUtcMs === undefined) return null;
    const loggerSink = {
      boundaryId: "process-local-bounded-buffer/v1" as const,
      attemptedCount: sequence,
      truncatedCount,
      redactedCount,
      entryCount: entries.length,
      droppedCount,
      lateWriteCount,
      retainedBytes,
      maximumEntries: localLogMaximumEntries,
      maximumBytes: localLogMaximumBytes,
      contentDigest: createHash("sha256")
        .update(entries.map(({ line }) => line).join("\n"))
        .digest("hex"),
      forwarding: "none-by-this-layer" as const,
    };
    const unsigned = {
      schema: "owned-smoke-telemetry-finalization/v1" as const,
      status:
        droppedCount + lateWriteCount + truncatedCount + redactedCount === 0
          ? ("complete-local" as const)
          : ("incomplete-local" as const),
      policyId: mode.policyId,
      bindingDigest: mode.bindingDigest,
      processInstanceId: mode.processInstanceId,
      processId: mode.processId,
      observedAtUtcMs: finalizedAtUtcMs,
      signalBoundary: OwnedSmokeTelemetrySignalBoundary,
      traceExporter: "not-installed-by-owned-smoke-layer" as const,
      loggerSink,
    };
    return Schema.decodeUnknownSync(OwnedSmokeTelemetryFinalizationSchema)({
      ...unsigned,
      observationDigest: createHash("sha256").update(JSON.stringify(unsigned)).digest("hex"),
    });
  };

  const logger = Logger.make<unknown, void>((options) => {
    sequence++;
    if (finalizedAtUtcMs !== undefined) {
      lateWriteCount++;
      return;
    }
    const { message, truncated, redacted } = boundedMessage(options.message);
    if (truncated) truncatedCount++;
    if (redacted) redactedCount++;
    const record = JSON.stringify({
      policyId: mode.policyId,
      bindingDigest: mode.bindingDigest,
      processInstanceId: mode.processInstanceId,
      processId: mode.processId,
      sequence,
      timestamp: options.date.toISOString(),
      level: String(options.logLevel),
      message,
    });
    const bytes = encoder.encode(record).byteLength + 1;
    if (bytes > localLogMaximumBytes) {
      droppedCount++;
      return;
    }
    while (
      entries.length >= localLogMaximumEntries ||
      retainedBytes + bytes > localLogMaximumBytes
    ) {
      const oldest = entries.shift();
      if (oldest === undefined) break;
      retainedBytes -= oldest.bytes;
      droppedCount++;
    }
    entries.push({ line: record, bytes });
    retainedBytes += bytes;
  });

  let opened = false;
  const acquire = Effect.acquireRelease(
    Effect.gen(function* () {
      if (opened) return yield* Effect.fail(new Invalid({}));
      opened = true;
      return logger;
    }),
    () =>
      Effect.sync(() => {
        finalizedAtUtcMs = Date.now();
      }),
  );
  return {
    mode: "local-only" as const,
    layer: Logger.layer([acquire]),
    snapshot: makeFinalization,
  };
};

export const makeSmokeTelemetry = (input: Input, defaults: () => Layer.Layer<never>) =>
  select(input).pipe(
    Effect.mapError(() => new Invalid({})),
    Effect.map((binding) =>
      binding === undefined
        ? { mode: "service-default" as const, layer: defaults() }
        : localLayer(binding),
    ),
  );
