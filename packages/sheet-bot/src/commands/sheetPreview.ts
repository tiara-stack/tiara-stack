import {
  formatSheetRangeOption,
  parseSheetRange,
  sheetTitleFromRange,
  sheetRangeFromCoordinates,
  type WebSheetConfiguration,
  type SheetScheduleConfiguration,
} from "sheet-domain";
import { Schema } from "effect";

export const fields = Schema.Literals([
  "fill",
  "hours",
  "break",
  "monitor",
  "overfill",
  "standby",
  "screenshot",
  "note",
  "visible",
]);
const paths = {
  fill: "fillRange",
  hours: "hourRange",
  break: "breakRange",
  monitor: "monitorRange",
  overfill: "overfillRange",
  standby: "standbyRange",
  screenshot: "screenshotRange",
  note: "noteRange",
  visible: "visibleCell",
} as const;
export type EditInput = {
  room?: string | undefined;
  day?: number | undefined;
  field?: string | undefined;
  range?: string | undefined;
  tab?: string | undefined;
  hours?: string | undefined;
  cancel?: boolean | undefined;
};
export type Tabs = readonly { sheetId: number; title: string }[];
const display = (
  tabs: Tabs,
  row: SheetScheduleConfiguration | undefined,
  path: (typeof paths)[keyof typeof paths],
) => {
  if (!row) return "none";
  const title = tabs.find((t) => t.sheetId === row.sheetId)?.title;
  const coordinates = row[path];
  if (!coordinates || coordinates === "auto") return coordinates ?? "unset";
  return title
    ? (formatSheetRangeOption(title, sheetRangeFromCoordinates(row.sheetId, coordinates)) ??
        "invalid")
    : "tab unavailable";
};

export const schedulePreview = (
  input: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
) => {
  const matches =
    (draft ?? live)?.schedules.filter(
      (row) =>
        (input.room === undefined ||
          row.channel.toLowerCase() === input.room.trim().toLowerCase()) &&
        (input.day === undefined || row.day === input.day) &&
        (input.tab === undefined ||
          tabs.some((t) => t.sheetId === row.sheetId && t.title === input.tab)) &&
        (input.hours === undefined || display(tabs, row, "hourRange") === input.hours),
    ) ?? [];
  const row = matches[0];
  const label = (r: SheetScheduleConfiguration) =>
    `${r.channel} · Day ${r.day} · hours ${display(tabs, r, "hourRange")}`;
  if (!row)
    return "No match. Correct the room, day, tab or hours in /sheet edit. Nothing was created.";
  if (matches.length > 1)
    return [
      "Narrow /sheet edit by room or day, then select by tab and hours (copy the full hours range).",
      ...matches.map(label),
    ]
      .join("\n")
      .slice(0, 1750);
  const title = tabs.find((t) => t.sheetId === row.sheetId)?.title;
  if (!title) return "Schedule tab unavailable. Check the spreadsheet and retry.";
  if (!Schema.is(fields)(input.field))
    return label(row) + "\nChoose a field in /sheet edit, for example fill.";
  const path = paths[input.field];
  const current = live?.schedules.find((r) => r.entryId === row.entryId);
  const lines = [
    label(row) + " · " + input.field,
    "Live: " + display(liveTabs, current, path),
    "Pending: " + display(tabs, draft ? row : undefined, path),
  ];
  const range = input.range?.trim();
  const parsed =
    range && sheetTitleFromRange(range) === title ? parseSheetRange(range, row.sheetId) : undefined;
  lines.push(
    parsed
      ? "Proposed: " + formatSheetRangeOption(title, parsed)
      : `${range ? "Invalid range. " : ""}Enter a tab-qualified range for ${title} in /sheet edit.`,
  );
  return lines.join("\n");
};
