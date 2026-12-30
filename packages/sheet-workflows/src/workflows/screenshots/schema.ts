import { allowed, legacyId, spreadsheetId } from "./target";
import { Effect, Schema } from "effect";
import { RespondReceipt } from "sheet-bot-api";
import { ScreenshotsCaptureAndDeliver } from "sheet-workflow-contracts";
import { workflowContractExecutionSchema } from "../shared/execution";

const url = Schema.String.check(Schema.isMaxLength(2048));
export const ScreenshotRenderTargetSchema = Schema.Struct({ spreadsheetId, url }).check(
  Schema.makeFilter((t) => allowed(t.spreadsheetId, t.url)),
);
export type ScreenshotRenderTarget = typeof ScreenshotRenderTargetSchema.Type;
// Version 2 also persisted URL-only results. Only the historical generator
// can supply a missing ID. A present field must validate independently.
const replay = Schema.Struct({ spreadsheetId: Schema.optionalKey(spreadsheetId), url }).check(
  Schema.makeFilter((t) =>
    t.spreadsheetId === undefined ? legacyId(t.url) !== undefined : allowed(t.spreadsheetId, t.url),
  ),
);
export const normalizeScreenshotReplayTarget = (raw: unknown) =>
  Schema.decodeUnknownEffect(replay)(raw).pipe(
    Effect.flatMap((t) =>
      Schema.decodeUnknownEffect(ScreenshotRenderTargetSchema)({
        spreadsheetId: t.spreadsheetId ?? legacyId(t.url),
        url: t.url,
      }),
    ),
  );

export const maximumScreenshotPngByteLength = 8 * 1024 * 1024;

export const ScreenshotExecution = workflowContractExecutionSchema(ScreenshotsCaptureAndDeliver);

export const ScreenshotCaptureExecution = Schema.Struct({
  ...ScreenshotExecution.fields,
  target: replay,
});

export const ScreenshotCaptureResult = Schema.Struct({
  receipt: RespondReceipt,
  byteLength: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: maximumScreenshotPngByteLength }),
  ),
});
