import { Match, Schema } from "effect";
import type {
  SheetConfigurationDiagnostic,
  SheetRangeCoordinates,
  WebSheetConfiguration,
} from "sheet-domain";
import { literalDraftText } from "./sheetChanges";
import {
  fields,
  userFields,
  userPaths,
  userRanges,
  schedulePaths,
  scheduleDependencies,
  dimensionError,
  type Tabs,
} from "./sheetPreview";

export const checkFocus = Schema.Literals([
  "schedules",
  "users",
  "teams",
  "runners",
  "event",
  ...fields.literals,
  ...userFields.literals,
]);
export type CheckSelection = {
  focus?: string | undefined;
  room?: string | undefined;
  day?: number | undefined;
};
export type CheckScope = {
  label: string;
  includes: (path: string) => boolean;
  teams: boolean;
};
type UserField = typeof userFields.Type;
const userDependencies: Record<UserField, readonly UserField[]> = {
  ids: ["ids", "names", "notes"],
  names: ["names", "ids"],
  notes: ["notes", "ids"],
  monitor_ids: ["monitor_ids", "monitor_names"],
  monitor_names: ["monitor_names", "monitor_ids"],
  oshis: ["oshis"],
};

const userScope = (field: UserField): CheckScope => {
  const names = userDependencies[field];
  const paths = new Set<string>(names.map((name) => userPaths[name]));
  if (field === "monitor_ids" || field === "monitor_names") paths.add("users.monitors");
  return {
    label: "Users · " + names.join(" + "),
    includes: (path: string) => paths.has(path),
    teams: false,
  };
};

const scheduleScope = (
  config: WebSheetConfiguration,
  selection: CheckSelection,
  field?: typeof fields.Type,
): CheckScope | string => {
  const { room, day } = selection;
  const selected = scheduleDependencies(field);
  const paths = new Set<string>();
  let count = 0;
  config.schedules.forEach((row, index) => {
    if (room !== undefined && row.channel !== room) return;
    if (day !== undefined && row.day !== day) return;
    count++;
    const prefix = `schedules[${index}]`;
    paths.add(prefix);
    paths.add(prefix + ".entryId");
    for (const name of selected) paths.add(prefix + "." + schedulePaths[name]);
  });
  if (!count) return "No schedules match this focus. Check the room and day.";
  const label = [
    "Schedules",
    field ? selected.join(" + ") : "all fields",
    room === undefined ? "" : literalDraftText(room),
    day === undefined ? "" : "Day " + day,
    count + " matched",
  ]
    .filter(Boolean)
    .join(" · ");
  return { label, includes: (path: string) => paths.has(path), teams: false };
};

export const resolveCheckScope = (
  config: WebSheetConfiguration,
  selection: CheckSelection,
): CheckScope | string | undefined => {
  const { focus, room, day } = selection;
  if (focus === "schedules") return scheduleScope(config, selection);
  if (Schema.is(fields)(focus)) return scheduleScope(config, selection, focus);
  if (room !== undefined || day !== undefined)
    return "Choose a schedule focus when specifying room or day.";
  if (focus === undefined) return;
  if (Schema.is(userFields)(focus)) return userScope(focus);
  if (!Schema.is(checkFocus)(focus))
    return "Choose a listed focus or omit it for a complete check.";
  return {
    label: focus,
    teams: focus === "teams",
    includes: (path: string) =>
      path === focus || path.startsWith(focus + ".") || path.startsWith(focus + "["),
  };
};

const invalid = (
  path: string,
  message: string,
): SheetConfigurationDiagnostic & { dimensions: true } => ({
  dimensions: true,
  severity: "error",
  code: "InvalidRange",
  path,
  message,
});

// Closed ranges can be compared during an outage. Open ends require fresh grid bounds.
const rows = (range: SheetRangeCoordinates, rowCount: number | undefined) => {
  const end = range.endRow === "sheet-end" ? rowCount : range.endRow;
  return end === undefined ? undefined : end - range.startRow;
};
const userDimensions = (config: WebSheetConfiguration, heights: ReadonlyMap<number, number>) => {
  const ranges = userRanges(config.users);
  return userFields.literals.flatMap((field) => {
    const range = ranges[field];
    if (!range) return [];
    const width = range.endColumn - range.startColumn;
    if (width !== 1) return [invalid(userPaths[field], `Expected 1 column, got ${width}.`)];
    const anchor = Match.value(field).pipe(
      Match.whenOr("names", "notes", () => ranges.ids),
      Match.when("monitor_names", () => ranges.monitor_ids),
      Match.orElse(() => undefined),
    );
    if (!anchor) return [];
    const expected = rows(anchor, heights.get(anchor.sheetId));
    const actual = rows(range, heights.get(range.sheetId));
    if (expected === undefined || actual === undefined || actual === expected) return [];
    return [invalid(userPaths[field], `Expected ${expected} × 1, got ${actual} × 1.`)];
  });
};

export const dimensionFindings = (config: WebSheetConfiguration, tabs: Tabs) => {
  const heights = new Map(tabs.map((tab) => [tab.sheetId, tab.rowCount]));
  const diagnostics = userDimensions(config, heights);
  config.schedules.forEach((row, index) => {
    const height = heights.get(row.sheetId);
    const expected = rows(row.hourRange, height);
    for (const field of scheduleDependencies("hours")) {
      const range = row[schedulePaths[field]];
      if (!range || range === "auto") continue;
      const actual = rows(range, height);
      if (field !== "hours" && actual === undefined) continue;
      const error = dimensionError(
        field,
        actual ?? 0,
        range.endColumn - range.startColumn,
        expected ?? 0,
      );
      if (error) diagnostics.push(invalid(`schedules[${index}].${schedulePaths[field]}`, error));
    }
  });
  return diagnostics;
};
