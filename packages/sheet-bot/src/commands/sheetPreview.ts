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
export type EditChoices = ReadonlyMap<number, string>;
export type EditInput = {
  choice?: number | undefined;
  choices?: EditChoices | undefined;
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

export const normalizedRoom = (room: string | undefined) => room?.trim().toLowerCase();

// Bind each private choice to the schedule that was shown, even if rows are reordered.
const choiceKey = (source: WebSheetConfiguration, row: SheetScheduleConfiguration, tabs: Tabs) =>
  JSON.stringify([
    source.spreadsheetId,
    row.entryId,
    row.channel,
    row.day,
    row.sheetId,
    tabTitle(tabs, row),
    row.hourRange,
  ]);

const matchingRooms = (rows: readonly SheetScheduleConfiguration[], room: string | undefined) => {
  if (room === undefined) return rows;
  const exact = rows.filter((row) => row.channel === room);
  if (exact.length) return exact;
  return rows.filter((row) => normalizedRoom(row.channel) === normalizedRoom(room));
};

const findSchedules = (input: EditInput, source: WebSheetConfiguration, tabs: Tabs) => {
  const group = matchingRooms(source.schedules, input.room).filter(
    (row) => input.day === undefined || row.day === input.day,
  );
  const matches = group.filter(
    (row) =>
      (input.tab === undefined || tabTitle(tabs, row) === input.tab) &&
      (input.hours === undefined || display(tabs, row, "hourRange") === input.hours),
  );
  if (input.choice !== undefined) {
    const key = input.choices?.get(input.choice);
    const selected = matches.filter((row) => choiceKey(source, row, tabs) === key);
    return { matches: selected, needsSelection: false };
  }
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

// Sorted extremes share the common prefix of the group. Keep a little context
// before the difference so a shorter name or a split surrogate remains readable.
const distinctiveStart = (names: readonly string[]) => {
  const first = names[0] ?? "";
  const last = names.at(-1) ?? "";
  let offset = 0;
  while (offset < first.length && first[offset] === last[offset]) offset++;
  return Math.max(0, offset - 8);
};

// Reserve literal labels too: a user-supplied room can look like a generated choice.
const makeDistinctLabel = (reserved: Set<string>) => {
  let position = 0;
  return (name: string, offset: number) => {
    const suffix = "…" + name.slice(-8).replace(/^[\uDC00-\uDFFF]/u, "");
    let label: string;
    do {
      const marker = `${++position}. …`;
      const fragment = name
        .slice(offset, offset + 56 - marker.length - suffix.length)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
      label = marker + fragment + suffix;
    } while (reserved.has(label));
    reserved.add(label);
    return label;
  };
};

// Compare names across the whole configuration so labels remain stable across pages.
const roomLabels = (rows: readonly SheetScheduleConfiguration[]) => {
  const labels = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const { channel } of rows) {
    if (labels.has(channel)) continue;
    const label = roomLabel(channel);
    labels.set(channel, label);
    const group = groups.get(label);
    if (group) group.push(channel);
    else groups.set(label, [channel]);
  }
  const distinctLabel = makeDistinctLabel(new Set(labels.values()));
  for (const key of Array.from(groups.keys()).sort()) {
    const names = groups.get(key) ?? [];
    if (names.length < 2) continue;
    names.sort();
    const offset = distinctiveStart(names);
    for (const name of names) {
      if (name !== key) labels.set(name, distinctLabel(name, offset));
    }
  }
  return (channel: string) => labels.get(channel) ?? roomLabel(channel);
};

const selectionPage = (
  matches: readonly SheetScheduleConfiguration[],
  input: EditInput,
  label: (row: SheetScheduleConfiguration) => string,
  record: (number: number, row: SheetScheduleConfiguration) => void,
) => {
  const pageSize = 5;
  const pages = Math.ceil(matches.length / pageSize);
  const page = Math.min(input.page ?? 1, pages);
  const start = (page - 1) * pageSize;
  return [
    "Use resume:true with the choice number below, or narrow by room, day and both tab and hours.",
    ...matches.slice(start, page * pageSize).map((row, index) => {
      const number = start + index + 1;
      record(number, row);
      return `choice:${number} · ${label(row)}`;
    }),
    ...(pages > 1 ? [`Page ${page} of ${pages}. Choose another page with page.`] : []),
  ].join("\n");
};

const proposedRange = (input: EditInput, title: string, sheetId: number) => {
  const range = input.range?.trim();
  const parsed =
    range && sheetTitleFromRange(range) === title ? parseSheetRange(range, sheetId) : undefined;
  if (parsed) return "Proposed: " + formatSheetRangeOption(title, parsed);
  return `${range ? "Invalid range. " : ""}Enter a tab-qualified range for ${title} in /sheet edit.`;
};

export const schedulePreview = (
  input: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
  choices: Map<number, string>,
) => {
  if (input.group !== undefined && input.group !== "schedules")
    return "Choose Schedules as the configuration group.";
  if (!Object.values(input).some(Boolean))
    return "Choose group:Schedules or enter a schedule room and day directly.";
  const source = draft ?? live;
  if (!source) return "No schedules available.";
  const { matches, needsSelection } = findSchedules(input, source, tabs);
  const row = matches[0];
  const labelForRoom = roomLabels(source.schedules);
  const label = (r: SheetScheduleConfiguration) =>
    `${labelForRoom(r.channel)} · Day ${r.day} · hours ${display(tabs, r, "hourRange")}`;
  if (input.choice !== undefined && matches.length !== 1)
    return "This choice is unavailable. Start a new /sheet edit.";
  if (!row)
    return "No match. Correct the room, day, tab or hours in /sheet edit. Nothing was created.";
  if (needsSelection)
    return selectionPage(matches, input, label, (number, row) =>
      choices.set(number, choiceKey(source, row, tabs)),
    );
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
    proposedRange(input, title, row.sheetId),
  ];
  return lines.join("\n");
};
