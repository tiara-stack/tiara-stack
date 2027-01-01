import { Match, Schema } from "effect";
import {
  configurationBindingDiagnostics,
  type SheetConfigurationDiagnostic,
  type SheetRangeCoordinates,
  type WebSheetConfiguration,
} from "./configuration";

export const sheetScheduleFields = Schema.Literals([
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
export const schedulePaths = {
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
type Field = typeof sheetScheduleFields.Type;
export const scheduleDimensionError = (
  name: Field,
  rows: number,
  columns: number,
  expected: number,
) => {
  if (name === "visible")
    return rows === 1 && columns === 1
      ? undefined
      : `Expected 1 × 1 visible cell, got ${rows} × ${columns}.`;
  if (name === "hours")
    return columns === 1 ? undefined : `Expected 1 hours column, got ${columns}.`;
  if (expected > 0 && rows !== expected)
    return `Expected ${expected} hour rows, got ${rows} ${name} rows.`;
  return undefined;
};
export const scheduleDependencies = (field?: Field): readonly Field[] => {
  if (!field) return sheetScheduleFields.literals;
  // Visibility is a single cell and screenshot captures an independent rectangle.
  const followsHours = (name: Field) => name !== "visible" && name !== "screenshot";
  if (field === "hours") return sheetScheduleFields.literals.filter(followsHours);
  return followsHours(field) ? [field, "hours"] : [field];
};
export const sheetUserFields = Schema.Literals([
  "ids",
  "names",
  "notes",
  "monitor_ids",
  "monitor_names",
  "oshis",
]);
export const userPaths = {
  ids: "users.userIds",
  names: "users.userSheetNames",
  notes: "users.userNotes",
  monitor_ids: "users.monitors.ids",
  monitor_names: "users.monitors.names",
  oshis: "users.oshis",
} as const;
type Users = WebSheetConfiguration["users"];
export const userRanges = (u: Users) => ({
  ids: u.userIds,
  names: u.userSheetNames,
  notes: u.userNotes,
  monitor_ids: u.monitors?.ids,
  monitor_names: u.monitors?.names,
  oshis: u.oshis,
});
const invalid = (
  path: string,
  message: string,
  gridDependent = false,
): SheetConfigurationDiagnostic => ({
  severity: "error",
  code: gridDependent ? "GridDimensionMismatch" : "InvalidRange",
  path,
  message,
});

// Two open ranges on the same tab grow together, so resizing cannot
// change their relative heights. Width never depends on the grid.
const gridDependentRows = (
  left: SheetRangeCoordinates,
  right: SheetRangeCoordinates,
  sameTab: boolean,
) => {
  const a = left.endRow === "sheet-end";
  const b = right.endRow === "sheet-end";
  return a !== b || (a && b && !sameTab);
};

// Closed ranges can be compared during an outage. Open ends require fresh grid bounds.
const rows = (range: SheetRangeCoordinates, rowCount: number | undefined) => {
  const end = range.endRow === "sheet-end" ? rowCount : range.endRow;
  return end === undefined ? undefined : end - range.startRow;
};
const userDimensions = (config: WebSheetConfiguration, heights: ReadonlyMap<number, number>) => {
  const ranges = userRanges(config.users);
  return sheetUserFields.literals.flatMap((field) => {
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
    return [
      invalid(
        userPaths[field],
        `Expected ${expected} × 1, got ${actual} × 1.`,
        gridDependentRows(range, anchor, range.sheetId === anchor.sheetId),
      ),
    ];
  });
};

export const configurationDimensionDiagnostics = (
  config: WebSheetConfiguration,
  tabs: readonly { sheetId: number; rowCount: number }[],
) => {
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
      const error = scheduleDimensionError(
        field,
        actual ?? 0,
        range.endColumn - range.startColumn,
        expected ?? 0,
      );
      if (error)
        diagnostics.push(
          invalid(
            `schedules[${index}].${schedulePaths[field]}`,
            error,
            gridDependentRows(range, row.hourRange, true),
          ),
        );
    }
  });
  return diagnostics;
};

// Publication always uses both checks on the same fresh grid. Keep the two
// channels separate in /sheet check so local errors survive provider outages.
export const configurationPublicationDiagnostics = (
  configuration: WebSheetConfiguration,
  tabs: Parameters<typeof configurationBindingDiagnostics>[1],
) => [
  ...configurationBindingDiagnostics(configuration, tabs),
  ...configurationDimensionDiagnostics(configuration, tabs),
];
