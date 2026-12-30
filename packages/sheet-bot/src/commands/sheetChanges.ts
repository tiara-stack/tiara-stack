import { Equal, Match, Predicate, Schema } from "effect";
import {
  normalizeConfiguration,
  parseSheetRange,
  scheduleTimeReferenceMetadataForEvent,
  sheetRangeCoordinatesFrom,
  formatSheetRangeOption,
  SheetRangeCoordinates,
  type WebSheetConfiguration,
} from "sheet-domain";

import type { eventPreview, rangePreview } from "./sheetPreview";
import type { entryPreview } from "./sheetEntries";

const isRange = Schema.is(SheetRangeCoordinates);
const isGroup = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !isRange(value);
// Escape each value before composing the message so only layout code can start a new line.
const escapeDraftMarkdown = (text: string) =>
  text
    .replaceAll("\u0085", "\\u0085")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")
    .replaceAll(/[\\*_`~|[\]()<>]/gu, "\\$&")
    .replace(/^([ \t]*)([-+#])/u, "$1\\$2")
    .replace(/^([ \t]*\d+)\./u, "$1\\.");

// JSON already distinguishes line breaks from literal backslash sequences.
export const literalDraftJson = (value: unknown) =>
  escapeDraftMarkdown(
    JSON.stringify(value, (key, field: unknown) => (key === "entryId" ? undefined : field)),
  );

export const literalDraftText = (text: string) =>
  escapeDraftMarkdown(
    text.replaceAll("\\", "\\\\").replaceAll("\r", "\\r").replaceAll("\n", "\\n"),
  );

const valueLabel = (value: unknown) => {
  if (value === undefined) return "unset";
  if (isRange(value)) {
    const sheetId =
      "sheetId" in value && typeof value.sheetId === "number" ? value.sheetId : undefined;
    const range = formatSheetRangeOption("Tab", { ...value, sheetId: sheetId ?? 0 });
    if (range) return (sheetId === undefined ? "" : "tab " + sheetId + " · ") + range.split("!")[1];
  }
  return literalDraftJson(value);
};

// Keep every changed field visible. A review that cannot fit is never actionable.
export const draftChanges = (live: WebSheetConfiguration | null, draft: WebSheetConfiguration) => {
  const lines: string[] = [];
  const visit = (path: string, before: unknown, after: unknown) => {
    if (Equal.equals(before, after)) return;
    if (path.endsWith(".entryId")) {
      lines.push(path.slice(0, -8) + " replaced or reordered");
      return;
    }
    if (Array.isArray(before) && Array.isArray(after)) {
      for (let i = 0; i < Math.max(before.length, after.length); i++)
        visit(path + "[" + i + "]", before[i], after[i]);
    } else if (Predicate.isObject(before) && isGroup(after)) {
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
        visit([path, key].filter(Boolean).join("."), before[key], after[key]);
    } else lines.push(path + ": " + valueLabel(before) + " → " + valueLabel(after));
  };
  visit("", live ?? {}, draft);
  return lines.join("\n");
};

export const combinedDraft = (
  draft: WebSheetConfiguration,
  result: ReturnType<typeof rangePreview | typeof eventPreview | typeof entryPreview>,
): WebSheetConfiguration | undefined =>
  Match.value(result).pipe(
    Match.when({ configuration: Predicate.isNotUndefined }, ({ configuration }) =>
      normalizeConfiguration(configuration),
    ),
    Match.when({ edit: { kind: "setEventStartTime" } }, ({ edit }) => {
      const event = { startTimeEpochMs: edit.value };
      return normalizeConfiguration({
        ...draft,
        schemaVersion: 2,
        event: { ...event, scheduleTimeReference: scheduleTimeReferenceMetadataForEvent(event) },
      });
    }),
    Match.when({ edit: { kind: "setRange" } }, ({ edit }) => {
      const range = parseSheetRange(edit.a1, edit.expectedSheetId);
      if (!range) return;
      if (edit.entryId === null) {
        const [, field, monitor] = edit.path.split(".");
        if (!field) return;
        const value = monitor ? { ...draft.users.monitors, [monitor]: range } : range;
        return normalizeConfiguration({ ...draft, users: { ...draft.users, [field]: value } });
      }
      const field = edit.path.slice("schedules.".length);
      return normalizeConfiguration({
        ...draft,
        schedules: draft.schedules.map((row) =>
          row.entryId === edit.entryId
            ? { ...row, [field]: sheetRangeCoordinatesFrom(range) }
            : row,
        ),
      });
    }),
    Match.orElse(() => undefined),
  );
