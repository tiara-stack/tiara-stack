import { Schema } from "effect";

export const PreviewControllerHttpPrefix = "/_internal/preview/v1";
export const PreviewTargetWorkHttpRoutes = {
  admit: "/target/work/admit",
  settle: "/target/work/settle",
  releaseRejected: "/target/work/release-rejected",
  quarantine: "/target/work/quarantine",
} as const;

export const PreviewTargetWorkConsumer = Schema.Literals(["bot-delivery", "browser-navigation"]);
export const PreviewTargetKind = Schema.Literals(["spreadsheet", "guild"]);
export const PreviewTargetMode = Schema.Literals(["read", "write"]);

export const PreviewExternalTargetWorkRequest = Schema.Struct({
  consumer: PreviewTargetWorkConsumer,
  kind: PreviewTargetKind,
  resourceId: Schema.NonEmptyString,
  mode: PreviewTargetMode,
  workId: Schema.NonEmptyString,
  admissionAttemptId: Schema.NonEmptyString,
});
export type PreviewExternalTargetWorkRequest = typeof PreviewExternalTargetWorkRequest.Type;

export const PreviewExternalTargetWorkSettledResponse = Schema.Struct({
  settled: Schema.Literal(true),
});

export const PreviewExternalTargetWorkQuarantinedResponse = Schema.Struct({
  quarantined: Schema.Literal(true),
});
