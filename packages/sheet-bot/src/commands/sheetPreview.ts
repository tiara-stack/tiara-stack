import {
  formatSheetRange,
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
type EditChoices = ReadonlyMap<number, string>;
export type EditInput = {
  target?: { key: string; room: string; day: number } | undefined;
  choice?: number | undefined;
  choices?: EditChoices | undefined;
  group?: string | undefined;
  page?: number | undefined;
  room?: string | undefined;
  exactRoom?: boolean | undefined;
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

const normalizedRoom = (room: string | undefined) => room?.trim().toLowerCase();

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

const matchingRooms = (
  rows: readonly SheetScheduleConfiguration[],
  { room, exactRoom }: EditInput,
) => {
  if (room === undefined) return rows;
  const exact = rows.filter((row) => row.channel === room);
  if (exact.length || exactRoom) return exact;
  return rows.filter((row) => normalizedRoom(row.channel) === normalizedRoom(room));
};

const changesRoom = (
  previous: EditInput,
  room: string | undefined,
  source: WebSheetConfiguration,
) => {
  if (room === undefined || room === previous.room) return false;
  const selected = previous.target?.room ?? previous.room;
  if (normalizedRoom(room) !== normalizedRoom(selected)) return true;
  // A spelling change only retargets when it names a distinct exact room.
  return room !== selected && source.schedules.some((row) => row.channel === room);
};

const changesScope = (previous: EditInput, input: EditInput, source: WebSheetConfiguration) =>
  (input.day !== undefined && input.day !== (previous.target?.day ?? previous.day)) ||
  changesRoom(previous, input.room, source);

// Changing filters must not silently retarget a disappeared room through normalized lookup.
const canReleaseTarget = (previous: EditInput, source: WebSheetConfiguration, tabs: Tabs) =>
  !previous.target ||
  source.schedules.some((row) => choiceKey(source, row, tabs) === previous.target?.key);

const selectionChanged = (previous: EditInput, input: EditInput, merged: EditInput) => {
  const filtersChanged = (["tab", "hours", "page"] as const).some(
    (key) => input[key] !== undefined && input[key] !== previous[key],
  );
  if (filtersChanged) merged.choice = input.choice;
  return filtersChanged || merged.choice !== previous.choice;
};

// A numbered choice can resolve both dimensions without either being typed.
// Keep inherited room names exact even across an unsuccessful correction.
const correctedScope = (previous: EditInput, input: EditInput): EditInput => {
  const { room, day } = previous.target ?? previous;
  const exactRoom =
    (input.room === undefined || input.room === room) &&
    (previous.target !== undefined || previous.exactRoom === true);
  return { group: previous.group, room, exactRoom, day, field: previous.field };
};

// A displayed number identifies its own entry independently of the last target.
// Reapply only filters supplied with this choice. The saved key binds the rest.
const explicitChoice = (previous: EditInput, input: EditInput): EditInput => ({
  ...input,
  group: input.group ?? previous.group,
  field: input.field ?? previous.field,
  choices: previous.choices,
});

const mergeEditInput = (
  previous: EditInput | undefined,
  input: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
): EditInput => {
  if (!previous) return { ...input };
  if (input.choice !== undefined) return explicitChoice(previous, input);
  const supplied = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
  if (changesScope(previous, input, source)) {
    return { ...correctedScope(previous, input), ...supplied };
  }
  // Only restore a prior proposal after resolving both the entry and its field.
  const merged = { ...previous, ...supplied, range: input.range };
  if (selectionChanged(previous, input, merged) && canReleaseTarget(previous, source, tabs))
    merged.target = undefined;
  return merged;
};

const pageSize = 5;

const findSchedules = (input: EditInput, source: WebSheetConfiguration, tabs: Tabs) => {
  // A resume must still refer to the exact entry shown, even when a case-insensitive
  // search would now find a different schedule.
  if (input.target) {
    const matches = source.schedules.filter(
      (row) => choiceKey(source, row, tabs) === input.target?.key,
    );
    return { matches, needsSelection: false };
  }
  const group = matchingRooms(source.schedules, input).filter(
    (row) => input.day === undefined || row.day === input.day,
  );
  const matches = group.filter(
    (row) =>
      (input.tab === undefined || tabTitle(tabs, row) === input.tab) &&
      (input.hours === undefined || display(tabs, row, "hourRange") === input.hours),
  );
  if (input.choice !== undefined) {
    if (input.page !== undefined && input.page !== Math.ceil(input.choice / pageSize))
      return { matches: [], needsSelection: false };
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
  if (parsed) return { a1: formatSheetRange(title, parsed) };
  return `${range ? "Invalid range. " : ""}Enter a tab-qualified range for ${title} in /sheet edit.`;
};

const renderSchedule = (
  row: SheetScheduleConfiguration,
  label: string,
  input: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
) => {
  const title = tabTitle(tabs, row);
  if (!title) return { preview: "Schedule tab unavailable. Check the spreadsheet and retry." };
  if (!Schema.is(fields)(input.field))
    return { preview: label + "\nChoose a field in /sheet edit, for example fill." };
  const path = paths[input.field];
  const current = live?.schedules.find((r) => r.entryId === row.entryId);
  const proposal = proposedRange(input, title, row.sheetId);
  const lines = [
    label + " · " + input.field,
    "Live: " + display(liveTabs, current, path),
    "Pending: " + display(tabs, draft ? row : undefined, path),
    typeof proposal === "string" ? proposal : "Proposed: " + proposal.a1,
  ];
  const preview = lines.join("\n");
  if (typeof proposal === "string") return { preview };
  return {
    preview,
    edit: {
      kind: "setRange",
      path: `schedules.${path}`,
      entryId: row.entryId,
      a1: proposal.a1,
    } as const,
  };
};

export const schedulePreview = (
  supplied: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
  previous?: EditInput,
) => {
  const source = draft ?? live;
  if (!source) return { preview: "No schedules available.", next: supplied };
  const input = mergeEditInput(previous, supplied, source, tabs);
  const prompt = (preview: string) => ({ preview, next: input });
  if (input.group !== undefined && input.group !== "schedules")
    return prompt("Choose Schedules as the configuration group.");
  if (!Object.values(input).some(Boolean))
    return prompt("Choose group:Schedules or enter a schedule room and day directly.");
  const { matches, needsSelection } = findSchedules(input, source, tabs);
  const row = matches[0];
  if ((input.target || input.choice !== undefined) && matches.length !== 1)
    return {
      preview: "This choice is unavailable. Start a new /sheet edit.",
      next: previous ?? input,
    };

  if (!row)
    return prompt(
      "No match. Correct the room, day, tab or hours in /sheet edit. Nothing was created.",
    );
  const labelForRoom = roomLabels(source.schedules);
  const label = (r: SheetScheduleConfiguration) =>
    `${labelForRoom(r.channel)} · Day ${r.day} · hours ${display(tabs, r, "hourRange")}`;
  if (needsSelection) {
    const choices = new Map<number, string>();
    input.choices = choices;
    return prompt(
      selectionPage(matches, input, label, (number, row) =>
        choices.set(number, choiceKey(source, row, tabs)),
      ),
    );
  }
  const key = choiceKey(source, row, tabs);
  if (
    previous?.target?.key === key &&
    input.field !== undefined &&
    input.field === previous.field
  ) {
    input.range = supplied.range ?? previous.range;
  }
  input.target = { key, room: row.channel, day: row.day };
  if (input.choice === undefined) input.choices = undefined;
  const result = renderSchedule(row, label(row), input, draft, live, tabs, liveTabs);
  return { ...result, next: input };
};
