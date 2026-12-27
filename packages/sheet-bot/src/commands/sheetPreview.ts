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
  group?: string | undefined;
  page?: number | undefined;
  room?: string | undefined;
  day?: number | undefined;
  field?: string | undefined;
  range?: string | undefined;
  tab?: string | undefined;
  hours?: string | undefined;
  cancel?: boolean | undefined;
};
export type Tabs = readonly { sheetId: number; title: string }[];
const tabTitle = (tabs: Tabs, row: SheetScheduleConfiguration) =>
  tabs.find((t) => t.sheetId === row.sheetId)?.title;
const display = (
  tabs: Tabs,
  row: SheetScheduleConfiguration | undefined,
  path: (typeof paths)[keyof typeof paths],
) => {
  if (!row) return "none";
  const title = tabTitle(tabs, row);
  const coordinates = row[path];
  if (!coordinates || coordinates === "auto") return coordinates ?? "unset";
  return title
    ? (formatSheetRangeOption(title, sheetRangeFromCoordinates(row.sheetId, coordinates)) ??
        "invalid")
    : "tab unavailable";
};

const findSchedules = (input: EditInput, source: WebSheetConfiguration | null, tabs: Tabs) => {
  const group =
    source?.schedules.filter(
      (row) =>
        (input.room === undefined ||
          row.channel.toLowerCase() === input.room.trim().toLowerCase()) &&
        (input.day === undefined || row.day === input.day),
    ) ?? [];
  const matches = group.filter(
    (row) =>
      (input.tab === undefined || tabTitle(tabs, row) === input.tab) &&
      (input.hours === undefined || display(tabs, row, "hourRange") === input.hours),
  );
  return {
    matches,
    needsSelection: matches.length > 1 || (group.length > 1 && (!input.tab || !input.hours)),
  };
};

// Reserve space for five tab-qualified hours ranges, navigation and the resume hint.
// Only abbreviate the display name. Matching always uses the complete room name.
const roomLabel = (name: string) => {
  if (name.length <= 56) return name;
  // Keep distinguishing suffixes and avoid splitting UTF-16 surrogate pairs.
  const prefix = name.slice(0, 28).replace(/[\uD800-\uDBFF]$/u, "");
  const suffix = name.slice(-27).replace(/^[\uDC00-\uDFFF]/u, "");
  return prefix + "…" + suffix;
};

const selectionPage = (
  matches: readonly SheetScheduleConfiguration[],
  input: EditInput,
  label: (row: SheetScheduleConfiguration) => string,
) => {
  const pageSize = 5;
  const pages = Math.ceil(matches.length / pageSize);
  const page = Math.min(input.page ?? 1, pages);
  return [
    "Narrow by room or day, then enter both tab and hours (copy the full hours range).",
    ...matches.slice((page - 1) * pageSize, page * pageSize).map(label),
    ...(pages > 1 ? [`Page ${page} of ${pages}. Choose another page with page.`] : []),
  ].join("\n");
};

export const schedulePreview = (
  input: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
) => {
  if (input.group !== undefined && input.group !== "schedules")
    return "Choose Schedules as the configuration group.";
  if (!Object.values(input).some(Boolean))
    return "Choose group:Schedules or enter a schedule room and day directly.";
  const { matches, needsSelection } = findSchedules(input, draft ?? live, tabs);
  const row = matches[0];
  const label = (r: SheetScheduleConfiguration) =>
    `${roomLabel(r.channel)} · Day ${r.day} · hours ${display(tabs, r, "hourRange")}`;
  if (!row)
    return "No match. Correct the room, day, tab or hours in /sheet edit. Nothing was created.";
  if (needsSelection) return selectionPage(matches, input, label);
  const title = tabTitle(tabs, row);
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
