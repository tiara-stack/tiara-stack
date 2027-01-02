import { roomLabels } from "./roomLabels";
import { literalDraftText } from "./sheetChanges";
import {
  sheetScheduleFields as fields,
  schedulePaths,
  scheduleDimensionError as dimensionError,
  scheduleDependencies,
  sheetUserFields as userFields,
  userRanges,
  userPaths,
  type SheetUsersConfiguration as Users,
  formatSheetRange,
  formatSheetRangeOption,
  parseSheetRange,
  sheetTitleFromRange,
  sheetRangeFromCoordinates,
  sheetRangeCoordinatesFrom,
  type WebSheetConfiguration,
  SheetScheduleConfiguration,
  ScheduleEncoding,
} from "sheet-domain";
import { DateTime, Option, Schema, Equal, Predicate, Match } from "effect";

type EditChoices = ReadonlyMap<number, string>;
export type EditInput = {
  userKey?: string;
  name?: string | undefined;
  copy_from?: string | undefined;
  rename?: string | undefined;
  users?: string | undefined;
  team_name?: string | undefined;
  isv?: string | undefined;
  tags?: string | undefined;
  tags_json?: string | undefined;
  oshi?: string | undefined;
  retainedEdit?: EditInput | undefined;
  entryKey?: string | undefined;
  target?: { key: string; title?: string | undefined; room: string; day: number } | undefined;
  choice?: number | undefined;
  choices?: EditChoices | undefined;
  localStart?: string | undefined;
  timeZone?: string | undefined;
  currentZone?: string | undefined;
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
export type Tabs = readonly {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
}[];
const tabTitle = (tabs: Tabs, row: SheetScheduleConfiguration) =>
  tabs.find((t) => t.sheetId === row.sheetId)?.title;
const display = (
  tabs: Tabs,
  row: SheetScheduleConfiguration | undefined,
  path: (typeof schedulePaths)[keyof typeof schedulePaths],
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
const choiceKey = (source: WebSheetConfiguration, row: SheetScheduleConfiguration) =>
  JSON.stringify([
    source.spreadsheetId,
    row.entryId,
    row.channel,
    row.day,
    row.sheetId,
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
const canReleaseTarget = (previous: EditInput, source: WebSheetConfiguration) =>
  !previous.target ||
  source.schedules.some((row) => choiceKey(source, row) === previous.target?.key);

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
  if (selectionChanged(previous, input, merged) && canReleaseTarget(previous, source))
    merged.target = undefined;
  return merged;
};

const pageSize = 5;

const findSchedules = (input: EditInput, source: WebSheetConfiguration, tabs: Tabs) => {
  // A resume must still refer to the exact entry shown, even when a case-insensitive
  // search would now find a different schedule.
  if (input.target) {
    const matches = source.schedules.filter((row) => choiceKey(source, row) === input.target?.key);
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
    const selected = matches.filter((row) => choiceKey(source, row) === key);
    return { matches: selected, needsSelection: false };
  }
  return {
    matches,
    needsSelection: matches.length > 1 || (group.length > 1 && (!input.tab || !input.hours)),
  };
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
  if (parsed) return { parsed, a1: formatSheetRange(title, parsed) };
  return `${range ? "Invalid range. " : ""}Enter a tab-qualified range for ${literalDraftText(title)} in /sheet edit.`;
};

const workspaceCheck = (workspaceId: string) =>
  `Check workspace with /sheet check server:${workspaceId}.`;
type Field = typeof fields.Type;
type GridRange = SheetScheduleConfiguration["hourRange"];
const height = (range: GridRange, tab: Tabs[number]) =>
  (range.endRow === "sheet-end" ? tab.rowCount : range.endRow) - range.startRow;
const requiredField = (name: Field) => !["monitor", "note", "screenshot"].includes(name);
const emptyRectangle = (range: GridRange) =>
  range.endColumn <= range.startColumn ||
  (range.endRow !== "sheet-end" && range.endRow <= range.startRow);
const outsideGrid = (range: GridRange, tab: Tabs[number]) =>
  range.startRow >= tab.rowCount ||
  (range.endRow !== "sheet-end" && range.endRow > tab.rowCount) ||
  range.endColumn > tab.columnCount;
const rectangleError = (name: Field, range: GridRange, tab: Tabs[number]) => {
  if (emptyRectangle(range)) return name + " must be a non-empty rectangle. Check both endpoints.";
  if (outsideGrid(range, tab))
    return `${name} is outside the ${tab.rowCount} × ${tab.columnCount} grid.`;
  if (name === "visible" && range.endRow === "sheet-end")
    return "Use explicit bounds for exactly one visible cell.";
  return undefined;
};
const fieldError = (row: SheetScheduleConfiguration, tab: Tabs[number], name: Field) => {
  const range = row[schedulePaths[name]];
  if (!range) return requiredField(name) ? name + " is required. Enter its A1 range." : undefined;
  if (range === "auto") return undefined;
  const error = rectangleError(name, range, tab);
  if (error || name === "screenshot") return error;
  return dimensionError(
    name,
    height(range, tab),
    range.endColumn - range.startColumn,
    height(row.hourRange, tab),
  );
};
const focusedCheck = (
  workspaceId: string,
  row: SheetScheduleConfiguration,
  tab: Tabs[number],
  field?: Field,
) => {
  const findings = scheduleDependencies(field).flatMap((name) => {
    const message = fieldError(row, tab, name);
    return message ? [{ name, message }] : [];
  });
  const first = findings[0];
  const report = first
    ? "Focused check: " +
      findings.map((f) => f.message).join(" ") +
      " Use /sheet edit resume:true with field and range inside the grid."
    : "Focused check passed for this selection only.";
  const full = report + "\n" + workspaceCheck(workspaceId);
  const summaries = first ? [full, first.message + " " + workspaceCheck(workspaceId)] : [full];
  return { report: full, summaries, repair: first?.name };
};

const rangePrompt = (field: Field, range: string | undefined) =>
  range?.trim() === "" && requiredField(field) ? field + " is required. " : "";
const compactSummary = (input: EditInput, change: string, report: string) =>
  [input.field, input.range === undefined ? undefined : change, report].filter(Boolean).join("\n");

const renderSchedule = (
  workspaceId: string,
  row: SheetScheduleConfiguration,
  label: string,
  input: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
) => {
  const tab = tabs.find((t) => t.sheetId === row.sheetId);
  if (!tab)
    return {
      missingTab: true,
      preview:
        label +
        "\nSchedule tab unavailable. Replace the missing tab with field:tab and range:<new tab title> or in SheetWeb, even if the title is unchanged. " +
        workspaceCheck(workspaceId),
    };
  const title = tab.title;
  if (!Schema.is(fields)(input.field)) {
    const { report, repair, summaries } = focusedCheck(workspaceId, row, tab);
    return {
      preview:
        label + "\n" + report + "\nChoose a field in /sheet edit, for example fill or encoding.",
      repair,
      summaries,
    };
  }
  const path = schedulePaths[input.field];
  const current = live?.schedules.find((r) => r.entryId === row.entryId);
  const proposal = proposedRange(input, title, row.sheetId);
  const needsRange = typeof proposal === "string";
  const invalidProposal = needsRange && input.range !== undefined;
  const {
    report,
    repair,
    summaries: reports,
  } = invalidProposal
    ? {
        report: workspaceCheck(workspaceId),
        repair: input.field,
        summaries: [workspaceCheck(workspaceId)],
      }
    : focusedCheck(
        workspaceId,
        needsRange ? row : { ...row, [path]: proposal.parsed },
        tab,
        input.field,
      );
  const change = needsRange
    ? rangePrompt(input.field, input.range) + proposal
    : "Proposed: " + literalDraftText(proposal.a1);
  const lines = [
    label + " · " + input.field,
    "Live: " + literalDraftText(display(liveTabs, current, path)),
    "Pending: " + literalDraftText(display(tabs, draft ? row : undefined, path)),
    change,
    report,
  ];
  const preview = lines.join("\n");
  const summaries = reports.map((detail) => compactSummary(input, change, detail));
  if (needsRange) return { preview, repair, summaries };
  return {
    preview,
    repair,
    summaries,
    edit: {
      kind: "setRange",
      path: `schedules.${path}`,
      expectedSheetId: row.sheetId,
      entryId: row.entryId,
      a1: proposal.a1,
    } as const,
  };
};

const restoreRange = (previous: EditInput, sheetId: number, title: string | undefined) => {
  const oldTitle = previous.target?.title;
  if (!Schema.is(fields)(previous.field) || !oldTitle || !title || oldTitle === title)
    return previous.range;
  const prior = proposedRange(previous, oldTitle, sheetId);
  return typeof prior === "string" ? previous.range : formatSheetRange(title, prior.parsed);
};

const tabRenamed = (before: string | undefined, after: string | undefined) =>
  before && after && before !== after;
const bindTarget = (
  input: EditInput,
  previous: EditInput | undefined,
  range: string | undefined,
  row: SheetScheduleConfiguration,
  key: string,
  title: string | undefined,
) => {
  const same = previous?.target?.key === key;
  const oldTitle = previous?.target?.title;
  if (same && input.field !== undefined && input.field === previous.field)
    input.range = range ?? restoreRange(previous, row.sheetId, title);
  input.target = { key, title, room: row.channel, day: row.day };
  return same && tabRenamed(oldTitle, title) ? "Tab renamed. Same tab ID.\n" : "";
};

const gridTarget = (
  source: WebSheetConfiguration,
  row: SheetScheduleConfiguration,
  field?: Field,
) => {
  if (!field) return undefined;
  const path = schedulePaths[field];
  // SheetWeb only exposes persisted rectangles, never auto or absent fields.
  if (!row[path] || row[path] === "auto") return undefined;
  return { field: `schedules[${source.schedules.indexOf(row)}].${path}`, entryId: row.entryId };
};

const userDisplay = (tabs: Tabs, range?: Users["userIds"]) => {
  if (!range) return "none";
  const title =
    tabs.find((t) => t.sheetId === range.sheetId)?.title ?? "Missing tab " + range.sheetId;
  return literalDraftText(formatSheetRangeOption(title, range) ?? "invalid");
};
const userColumnHeight = (range: Users["userIds"] | undefined, tabs: Tabs) => {
  const tab = tabs.find((t) => t.sheetId === range?.sheetId);
  return range &&
    tab &&
    range.endColumn - range.startColumn === 1 &&
    !outsideGrid(range, tab) &&
    !emptyRectangle(range)
    ? height(range, tab)
    : undefined;
};

const userDependency = (
  field: typeof userFields.Type,
  ranges: ReturnType<typeof userRanges>,
  tabs: Tabs,
) => {
  if (field === "oshis")
    return { rows: undefined, guidance: "independent list of choices.", peers: [] };
  if (field === "ids" || field === "monitor_ids") {
    const linked: Array<typeof userFields.Type> = [
      field === "monitor_ids" ? "monitor_names" : "names",
    ];
    if (field === "ids" && ranges.notes) linked.push("notes");
    return {
      rows: undefined,
      guidance: "Sets the row count for " + linked.join(" and ") + ".",
      peers: linked.map((name) => ({ name, rows: userColumnHeight(ranges[name], tabs) })),
    };
  }
  const anchor = field === "monitor_names" ? "monitor_ids" : "ids";
  const rows = userColumnHeight(ranges[anchor], tabs);
  return {
    rows,
    guidance: rows
      ? "match " + anchor + " rows."
      : "configure or repair " + anchor + " before activation. Use one ID column.",
    peers: [],
  };
};
const resizeWarnings = (dependency: ReturnType<typeof userDependency>, count: number) =>
  dependency.peers
    .filter((peer) => peer.rows !== count)
    .map((peer) => "\nUpdate " + peer.name + " to " + count + " rows before activation.")
    .join("");

const mergeUserInput = (input: EditInput, previous?: EditInput): EditInput => {
  const field = input.field ?? previous?.field;
  return {
    group: "users",
    field,
    range: input.range ?? (previous && previous.field === field ? previous.range : undefined),
  };
};

const monitorPair = {
  key: "monitors",
  label: "monitor IDs and names together",
  fields: ["monitor_ids", "monitor_names"],
} as const;
const optionalUsers = {
  ids: undefined,
  names: undefined,
  notes: { key: "userNotes", label: "user notes", fields: ["notes"] },
  oshis: { key: "oshis", label: "preference values", fields: ["oshis"] },
  monitor_ids: monitorPair,
  monitor_names: monitorPair,
} as const;

const removalHint = (field: typeof userFields.Type) => {
  const mapping = optionalUsers[field];
  return mapping ? ["To remove " + mapping.label + ", use range:unset."] : [];
};

const userRemoval = (
  next: EditInput,
  field: typeof userFields.Type,
  source: WebSheetConfiguration,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
): ReturnType<typeof import("./sheetEntries").entryPreview> => {
  const mapping = optionalUsers[field];
  if (!mapping)
    return { next, preview: "User IDs and names are required. Enter a tab-qualified range." };
  const { key, label, fields: removed } = mapping;
  const { [key]: previous, ...users } = source.users;
  if (previous === undefined)
    return { next, preview: "Users · " + label + " already unset. Nothing to remove." };
  const lines = removed.map((name) =>
    [
      name,
      "Live: " + userDisplay(liveTabs, live ? userRanges(live.users)[name] : undefined),
      "Pending: " + userDisplay(tabs, draft ? userRanges(draft.users)[name] : undefined),
      "Proposed: unset",
    ].join(" · "),
  );
  return {
    next,
    preview: [
      "Users · workspace-wide · Remove " + label + "?",
      ...lines,
      "Activation stops using these mappings across the workspace. Spreadsheet data remains unchanged. Schedule Hours will not move.",
    ].join("\n"),
    configuration: { ...source, users },
    sheetId: undefined,
    warning: "",
  };
};

const usersPreview = (
  workspaceId: string,
  input: EditInput,
  source: WebSheetConfiguration,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
  previous?: EditInput,
): ReturnType<typeof reviewUserRange | typeof userRemoval> => {
  const next = mergeUserInput(input, previous);
  const { field } = next;
  const prompt = (preview: string) => ({ next, preview });
  if (!Schema.is(userFields)(field))
    return prompt("Choose a Users field: " + userFields.literals.join(", "));
  if (
    [input.room, input.day, input.choice, input.page, input.hours, input.tab].some(
      (v) => v !== undefined,
    )
  )
    return prompt("Omit schedule filters for Users.");
  if (next.range?.trim() === "unset")
    return userRemoval(next, field, source, draft, live, tabs, liveTabs);
  const ranges = userRanges(source.users);
  const dependency = userDependency(field, ranges, tabs);
  const lines = [
    "Users · " +
      field +
      " · workspace-wide. Activation changes lookups across the workspace. Schedule Hours will not move.",
    "Expected " + (dependency.rows ?? "one or more") + " × 1 (rows × columns).",
    "Live: " + userDisplay(liveTabs, live ? userRanges(live.users)[field] : undefined),
    "Pending: " + userDisplay(tabs, draft ? ranges[field] : undefined),
    "Proposed: " +
      literalDraftText(next.range?.trim() || "Enter a tab-qualified range, e.g. Users!C8:C."),
    "Dependencies: " + dependency.guidance,
    ...removalHint(field),
    workspaceCheck(workspaceId),
  ];
  const preview = lines.join("\n");
  return reviewUserRange(next, field, source.spreadsheetId, tabs, dependency, preview);
};

const reviewUserRange = (
  next: EditInput,
  field: typeof userFields.Type,
  spreadsheetId: string,
  tabs: Tabs,
  dependency: ReturnType<typeof userDependency>,
  preview: string,
) => {
  const prompt = (preview: string) => ({ next, preview });
  if (!next.range?.trim()) return prompt(preview);
  const title = sheetTitleFromRange(next.range.trim());
  const target = tabs.find((t) => t.title === title);
  if (!target) return prompt(preview + "\nInvalid range or missing tab. Check the tab name.");
  const proposal = proposedRange(next, target.title, target.sheetId);
  if (typeof proposal === "string") return prompt(preview + "\n" + proposal);
  const { parsed, a1 } = proposal;
  if (emptyRectangle(parsed) || outsideGrid(parsed, target))
    return prompt(preview + "\nUse a non-empty range inside the grid.");
  const count = height(parsed, target);
  const { rows } = dependency;
  const width = parsed.endColumn - parsed.startColumn;
  if (width !== 1 || (rows !== undefined && count !== rows))
    return prompt(preview + "\nWrong dimensions: got " + count + " × " + width + ".");
  next.userKey = JSON.stringify([spreadsheetId, target.sheetId, field, a1, count, dependency]);
  return {
    next,
    preview: preview + resizeWarnings(dependency, count),
    edit: {
      kind: "setRange",
      path: userPaths[field],
      entryId: null,
      expectedSheetId: target.sheetId,
      a1,
    } as const,
  };
};

export const rangePreview = (
  workspaceId: string,
  supplied: EditInput,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
  previous?: EditInput,
): ReturnType<typeof usersPreview | typeof schedulePreview> => {
  const source = draft ?? live;
  if (!source) return { preview: "No schedules available.", next: supplied };
  const group = supplied.group ?? previous?.group;
  if (group === "users")
    return usersPreview(
      workspaceId,
      supplied,
      source,
      draft,
      live,
      tabs,
      liveTabs,
      previous?.group === "users" ? previous : undefined,
    );
  if (group !== undefined && group !== "schedules")
    return { preview: "Choose Schedules or Users as the configuration group.", next: supplied };
  return schedulePreview(
    workspaceId,
    supplied,
    source,
    draft,
    live,
    tabs,
    liveTabs,
    previous?.group === undefined || previous.group === "schedules" ? previous : undefined,
  );
};

const lostSelection = (input: EditInput, count: number) =>
  (input.target !== undefined || input.choice !== undefined) && count !== 1;

// Discord already has 25 options on /sheet edit. Keep room/day/tab as
// selectors and take the replacement value from range, just like named moves.
export const scheduleSettings = Schema.Literals(["encoding", "room", "day", "tab"]);
const resetFields = Schema.Literals(["monitor", "screenshot", "note"]);
type Setting = typeof scheduleSettings.Type | typeof resetFields.Type | "break";
const isScheduleOrderAction = Schema.is(Schema.Literals(["move", "remove"]));
const scheduleSetting = ({ field, range }: EditInput): Setting | "move" | "remove" | undefined => {
  if (isScheduleOrderAction(field)) return field;
  if (Schema.is(scheduleSettings)(field)) return field;
  if (field === "break" && range?.trim() === "auto") return field;
  if (Schema.is(resetFields)(field) && range?.trim() === "unset") return field;
};
const encodingHelp = "Choose an encoding with range: " + ScheduleEncoding.literals.join(", ") + ".";
const settingValue = (tabs: Tabs, row: SheetScheduleConfiguration | undefined, field: Setting) => {
  if (!row) return "—";
  return Match.value(field).pipe(
    Match.when("encoding", () => row.encoding),
    Match.when("room", () => row.channel),
    Match.when("day", () => String(row.day)),
    Match.when("tab", () => (tabTitle(tabs, row) ?? "Unavailable") + " (tab " + row.sheetId + ")"),
    Match.orElse((name) => display(tabs, row, schedulePaths[name])),
  );
};

const changeSetting = (row: SheetScheduleConfiguration, tabs: Tabs, field: Setting, value = "") =>
  Match.value(field).pipe(
    Match.when("encoding", () =>
      Schema.is(ScheduleEncoding)(value) ? { ...row, encoding: value } : encodingHelp,
    ),
    Match.when("room", () =>
      value ? { ...row, channel: value } : "Enter the new room name with range.",
    ),
    Match.when("day", () =>
      /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
        ? { ...row, day: Number(value) }
        : "Enter a positive whole day with range.",
    ),
    Match.when("tab", () => {
      const tab = tabs.find((t) => t.title === value);
      if (!tab) return "Enter the new tab title with range.";
      return (
        fields.literals.map((name) => fieldError(row, tab, name)).find(Boolean) ?? {
          ...row,
          sheetId: tab.sheetId,
        }
      );
    }),
    Match.when("break", () => ({ ...row, breakRange: "auto" as const })),
    Match.orElse((name) => {
      const { [schedulePaths[name]]: _cleared, ...rest } = row;
      return rest;
    }),
  );

const settingPreview = (
  next: EditInput,
  source: WebSheetConfiguration,
  live: WebSheetConfiguration | null,
  draft: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
  row: SheetScheduleConfiguration,
  label: (row: SheetScheduleConfiguration) => string,
  notice: string,
  field: Setting | "move" | "remove",
): ReturnType<typeof import("./sheetEntries").entryPreview> => {
  if (isScheduleOrderAction(field)) return scheduleOrderPreview(next, source, tabs, row, label);
  const current = live?.schedules.find((r) => r.entryId === row.entryId);
  const lines = [
    notice + label(row) + " · " + field,
    "Live: " + literalDraftText(settingValue(liveTabs, current, field)),
    "Pending: " + literalDraftText(settingValue(tabs, draft ? row : undefined, field)),
  ];
  const prompt = (message: string) => ({ next, preview: [...lines, message].join("\n") });
  if (field !== "tab" && !tabTitle(tabs, row))
    return prompt("Schedule tab unavailable. Use field:tab to review a new binding.");
  const change = changeSetting(row, tabs, field, next.range);
  if (typeof change === "string") return prompt(change);
  if (!Schema.is(SheetScheduleConfiguration)(change)) return prompt("Invalid schedule value.");
  if (Equal.equals(change, row)) return prompt("No changes. Enter a different value with range.");
  if (field === "tab") {
    lines.push("All mappings move to the new tab with these coordinates:");
    lines.push(
      ...fields.literals.map(
        (f) => f + ": " + literalDraftText(display(tabs, change, schedulePaths[f])),
      ),
    );
  }
  lines.push("Proposed: " + literalDraftText(settingValue(tabs, change, field)));
  return {
    next,
    preview: lines.join("\n"),
    sheetId: change.sheetId,
    warning: "",
    configuration: { ...source, schedules: source.schedules.map((r) => (r === row ? change : r)) },
  };
};

const scheduleLabels = (source: WebSheetConfiguration, tabs: Tabs) => {
  // Reserve space for five tab-qualified ranges, navigation and the resume hint.
  const labelForRoom = roomLabels(
    source.schedules.map((row) => row.channel),
    56,
  );
  const context = (r: SheetScheduleConfiguration) =>
    `${literalDraftText(labelForRoom(r.channel))} · Day ${r.day}`;
  const label = (r: SheetScheduleConfiguration) =>
    `${context(r)} · hours ${literalDraftText(display(tabs, r, "hourRange"))}`;
  return { context, label };
};

const scheduleOrderPreview = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  row: SheetScheduleConfiguration,
  label: (row: SheetScheduleConfiguration) => string,
): ReturnType<typeof import("./sheetEntries").entryPreview> => {
  const prompt = (preview: string) => ({ next, preview });
  if (next.group !== "schedules")
    return prompt("Choose group:schedules to move or remove a schedule.");
  const schedules = [...source.schedules];
  const index = schedules.indexOf(row);
  const result = (preview: string) => ({
    next,
    preview,
    configuration: { ...source, schedules },
    sheetId: row.sheetId,
    warning: "",
  });
  if (next.field === "remove") {
    if (next.range !== undefined) return prompt("Omit range to remove a schedule.");
    if (!tabTitle(tabs, row))
      return prompt("Replace the missing tab before removing this schedule.");
    schedules.splice(index, 1);
    return result(
      [
        "Remove schedule: " + label(row),
        "Encoding: " + row.encoding,
        ...fields.literals.map(
          (f) => f + ": " + literalDraftText(display(tabs, row, schedulePaths[f])),
        ),
        "These mappings will be lost. Spreadsheet data remains unchanged.",
      ].join("\n"),
    );
  }
  const direction = next.range;
  if (direction !== "up" && direction !== "down")
    return prompt("Move this schedule with range:up or range:down.");
  const to = direction === "up" ? index - 1 : index + 1;
  const neighbor = schedules[to];
  if (!neighbor) return prompt("This schedule cannot move further " + direction + ".");
  schedules[index] = neighbor;
  schedules[to] = row;
  const first = Math.min(index, to);
  const order = schedules
    .slice(first, first + 2)
    .map((r, i) => String(first + i + 1) + ". " + label(r));
  return result(
    [
      "Move " + label(row) + " " + direction + ". Resulting order:",
      ...order,
      "Other entries, mappings and Schedule Hours remain unchanged.",
    ].join("\n"),
  );
};

const schedulePreview = (
  workspaceId: string,
  supplied: EditInput,
  source: WebSheetConfiguration,
  draft: WebSheetConfiguration | null,
  live: WebSheetConfiguration | null,
  tabs: Tabs,
  liveTabs: Tabs,
  previous?: EditInput,
) => {
  const input = mergeEditInput(previous, supplied, source);
  const prompt = (preview: string) => ({ preview, next: input });
  if (!Object.values(input).some(Boolean))
    return prompt(
      "Choose group:Schedules or group:Users, or enter a schedule room and day directly.",
    );
  const { matches, needsSelection } = findSchedules(input, source, tabs);
  const row = matches[0];
  if (lostSelection(input, matches.length))
    return {
      preview: "This choice is unavailable. Start a new /sheet edit.",
      next: previous ?? input,
    };

  if (!row)
    return prompt(
      "No match. Correct the room, day, tab or hours in /sheet edit. Nothing was created. Use field:add to create a schedule.",
    );
  const { context, label } = scheduleLabels(source, tabs);
  if (needsSelection) {
    const choices = new Map<number, string>();
    input.choices = choices;
    return prompt(
      selectionPage(matches, input, label, (number, row) =>
        choices.set(number, choiceKey(source, row)),
      ),
    );
  }
  if (input.choice === undefined) input.choices = undefined;
  const notice = bindTarget(
    input,
    previous,
    supplied.range,
    row,
    choiceKey(source, row),
    tabTitle(tabs, row),
  );
  const setting = scheduleSetting(input);
  if (setting)
    return settingPreview(input, source, live, draft, tabs, liveTabs, row, label, notice, setting);
  const result = renderSchedule(workspaceId, row, label(row), input, draft, live, tabs, liveTabs);
  return {
    ...result,
    grid: gridTarget(source, row, result.repair),
    preview: notice + result.preview,
    compact: result.summaries?.map((summary) => notice + context(row) + " · " + summary) ?? [],
    next: input,
  };
};

const isLocalStart = Schema.is(
  Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/)),
);

// Intl also accepts signed offsets. Require a named zone before resolving aliases.
const startsWithZoneName = Schema.is(Schema.String.check(Schema.isPattern(/^[A-Za-z]/)));
const namedEventZone = (id: string | undefined) =>
  startsWithZoneName(id) ? DateTime.zoneMakeNamed(id) : Option.none<DateTime.TimeZone.Named>();

export const eventPreview = (
  input: EditInput,
  previous: EditInput | undefined,
  currentMs: number,
) => {
  const prior = previous?.group === "event" ? previous : undefined;
  const next: EditInput = {
    group: "event",
    localStart: input.localStart ?? prior?.localStart,
    timeZone: input.timeZone ?? prior?.timeZone,
    currentZone: input.currentZone ?? prior?.currentZone,
  };
  const { localStart } = next;
  const timeZone = namedEventZone(next.timeZone);
  const currentZone = namedEventZone(next.currentZone ?? next.timeZone);
  const invalid = {
    next,
    preview:
      "Enter local_start as YYYY-MM-DD HH:mm and use IANA names such as Asia/Bangkok for time_zone and optional current_zone. Choose an unambiguous, valid local time.",
  };
  if (Option.isNone(timeZone) || Option.isNone(currentZone) || !isLocalStart(localStart))
    return invalid;
  const current = DateTime.makeZoned(currentMs, { timeZone: currentZone.value });
  const proposed = DateTime.makeZoned(localStart.replace(" ", "T") + ":00Z", {
    timeZone: timeZone.value,
    adjustForTimeZone: true,
    disambiguation: "reject",
  });
  if (
    Option.isNone(current) ||
    Option.isNone(proposed) ||
    DateTime.formatIsoOffset(proposed.value).slice(0, 16) !== localStart.replace(" ", "T")
  )
    return invalid;
  const value = DateTime.toEpochMillis(proposed.value);
  const delta = value - currentMs;
  const describe = (start: DateTime.Zoned) =>
    DateTime.formatIsoZoned(start) + " · UTC " + DateTime.formatIso(start);
  const comparison = [
    "Current: " + describe(current.value),
    "Proposed: " + describe(proposed.value),
    "The Event Start Instant anchors Hour 1. Schedule Hours keep their numbers across all rooms.",
  ].join("\n");
  if (delta === 0)
    return { next, preview: comparison + "\nNo hours move. The instants are equivalent." };
  return {
    next,
    preview:
      comparison +
      "\nAll hours in all rooms move " +
      Math.abs(delta) / 60000 +
      " minutes " +
      (delta > 0 ? "later" : "earlier") +
      ".",
    edit: { kind: "setEventStartTime" as const, value },
  };
};

const newScheduleInput = (key: string, input: EditInput, previous?: EditInput) => {
  const prior = previous?.field === "add" ? previous : {};
  const next: EditInput = {
    group: "schedules",
    field: "add",
    entryKey: key,
    room: input.room ?? prior.room,
    day: input.day ?? prior.day,
    tab: input.tab ?? prior.tab,
    range: input.range ?? prior.range,
  };
  return next;
};
const matchesSchedule = (row: SheetScheduleConfiguration) => (r: SheetScheduleConfiguration) =>
  r.channel === row.channel &&
  r.day === row.day &&
  r.sheetId === row.sheetId &&
  Equal.equals(r.hourRange, row.hourRange);

// Creation is explicit. A failed lookup never turns into a new entry.
export const addSchedulePreview = (
  source: WebSheetConfiguration,
  tabs: Tabs,
  key: string,
  input: EditInput,
  previous?: EditInput,
): ReturnType<typeof import("./sheetEntries").entryPreview> => {
  const next = newScheduleInput(key, input, previous);
  const prompt = (preview: string) => ({ next, preview });
  const tab = tabs.find((t) => t.title === next.tab);
  const room = next.room?.trim();
  if ([input.choice, input.page, input.hours].some(Predicate.isNotUndefined))
    return prompt("Omit lookup filters when adding a schedule.");
  if (!room || !next.day || !tab || !next.range)
    return prompt(
      "Add a schedule with room, day, tab and five comma-separated ranges for hours, fill, overfill, standby and visibility. Example: B8:B,C8:C,D8:D,E8:E,F8. Optionally append an encoding: none, regex, bold, underline.",
    );
  const values = next.range.split(",");
  const encoding = values.length === 6 ? values.pop()?.trim() : "none";
  if (!Schema.is(ScheduleEncoding)(encoding)) return prompt(encodingHelp);
  const parts = values.map((value) => {
    const r = parseSheetRange(
      "'" + tab.title.replaceAll("'", "''") + "'!" + value.trim(),
      tab.sheetId,
    );
    return r && sheetRangeCoordinatesFrom(r);
  });
  const [hourRange, fillRange, overfillRange, standbyRange, visibleCell] = parts;
  const row = {
    entryId: key,
    channel: room,
    day: next.day,
    sheetId: tab.sheetId,
    hourRange,
    fillRange,
    overfillRange,
    standbyRange,
    visibleCell,
    encoding,
    breakRange: "auto",
  };
  if (parts.length !== 5 || !Schema.is(SheetScheduleConfiguration)(row))
    return prompt("Enter five valid ranges on the selected tab and a positive day.");
  const error = fields.literals.map((f) => fieldError(row, tab, f)).find(Boolean);
  if (error) return prompt(error);
  if (source.schedules.some(matchesSchedule(row)))
    return prompt("This schedule already exists. Select it without field:add.");
  return {
    next,
    configuration: { ...source, schedules: [...source.schedules, row] },
    sheetId: tab.sheetId,
    warning: "",
    preview: `Add ${literalDraftText(room)} · Day ${row.day} · ${literalDraftText(tab.title)} (tab ${tab.sheetId})
Hours, fill, overfill, standby, visibility: ${literalDraftText(values.join(","))}
Breaks: auto. Encoding: ${encoding}.`,
  };
};
