import { Schema } from "effect";
import {
  sheetScheduleFields as fields,
  sheetUserFields as userFields,
  userPaths,
  schedulePaths,
  scheduleDependencies,
  type WebSheetConfiguration,
} from "sheet-domain";
import { literalDraftText } from "./sheetChanges";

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
