import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { Interaction } from "dfx-discord-utils";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import type { Tabs } from "./sheetPreview";
import {
  sheetScheduleFields as fields,
  sheetUserFields as userFields,
  userPaths,
  schedulePaths,
  scheduleDependencies,
  scheduleDimensionError,
  sheetConfigurationRanges,
  type SheetConfigurationDiagnostic,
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
  roomKey?: string | undefined;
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

// A selector identifies a name within a server across draft and live sources.
// It is not an access grant. Never interpret a literal room option as a key.
const checkRoomKey = (workspaceId: string, room: string) =>
  fingerprint(["sheet-check-room", workspaceId, room]);
const plainRoom = Schema.is(
  Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/u)),
);
export const checkRoomArgument = (workspaceId: string, { room, roomKey }: CheckSelection) => {
  if (roomKey !== undefined) return "room_key:" + roomKey;
  if (room === undefined) return "";
  return room.length <= 100 && plainRoom(room)
    ? "room:" + room
    : "room_key:" + checkRoomKey(workspaceId, room);
};

// Stored names have no Discord input limit. Do not cut a surrogate pair or
// a Markdown escape, and keep the complete key in commands, not the label.
const checkRoomLabel = ({ room, roomKey }: CheckSelection) => {
  if (room === undefined) return "";
  if (room.length <= 100) {
    const escaped = literalDraftText(room);
    if (escaped.length <= 200) return escaped;
  }
  return roomKey ? "Room key " + roomKey.slice(0, 12) + "…" : "Room name omitted (long)";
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
    checkRoomLabel(selection),
    day === undefined ? "" : "Day " + day,
    count + " matched",
  ]
    .filter(Boolean)
    .join(" · ");
  return { label, includes: (path: string) => paths.has(path), teams: false };
};

const scopeForSelection = (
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

export const resolveCheckScope = (
  workspaceId: string,
  config: WebSheetConfiguration,
  selection: CheckSelection,
): CheckScope | string | undefined => {
  const { roomKey, room, focus } = selection;
  if (roomKey === undefined) return scopeForSelection(config, selection);
  if (room !== undefined) return "Choose either room or room_key, not both.";
  if (focus !== "schedules" && !Schema.is(fields)(focus))
    return "Choose a schedule focus when specifying room_key.";
  const match = config.schedules.find((row) => checkRoomKey(workspaceId, row.channel) === roomKey);
  if (!match) return "No schedules match this room key. Check the server and source.";
  return scopeForSelection(config, { ...selection, room: match.channel });
};

type CheckedSchedule = WebSheetConfiguration["schedules"][number];
const visibilitySize = (schedule: CheckedSchedule, tabs: Tabs | undefined) => {
  const range = schedule.visibleCell;
  const width = range.endColumn - range.startColumn;
  if (range.endRow !== "sheet-end")
    return scheduleDimensionError("visible", range.endRow - range.startRow, width, 1);
  const height = tabs?.find((tab) => tab.sheetId === schedule.sheetId)?.rowCount;
  const rows = height === undefined ? "unverified rows" : Math.max(0, height - range.startRow);
  return `Expected 1 × 1 visible cell, got ${rows} × ${width}. Use explicit bounds.`;
};

// Only enrich errors emitted by draft validation. Historical revisions intentionally
// read the first cell of a rectangle and must not acquire a new publication error.
export const explainVisibility = (
  configuration: WebSheetConfiguration,
  diagnostics: readonly SheetConfigurationDiagnostic[],
  tabs: Tabs | undefined,
) => {
  const cells = new Map<string, CheckedSchedule>(
    configuration.schedules.map(
      (schedule, index) => [`schedules[${index}].visibleCell`, schedule] as const,
    ),
  );
  return diagnostics.map((finding) => {
    if (finding.code !== "InvalidRange") return finding;
    const schedule = cells.get(finding.path);
    if (!schedule) return finding;
    const message = visibilitySize(schedule, tabs);
    return message ? { ...finding, dimensions: true, message } : finding;
  });
};

// The configuration records IDs, not previous titles. Compare only this caller's
// recent verified observations. The advisory cache never holds raw names.
const fingerprint = (values: readonly (string | number)[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest("hex");
const tabObservationTtlSeconds = 24 * 60 * 60;
const isObservation = Schema.is(
  Schema.Struct({ titleHash: Schema.String, observedAt: Schema.Number }),
);
const rememberTab = Effect.fn("sheet.rememberCheckedTab")(function* (
  storage: typeof Unstorage.Service,
  key: string,
  title: string,
  observedAt: number,
) {
  const previous = yield* Effect.tryPromise(() => storage.getItem(key));
  const current = { titleHash: fingerprint([key, title]), observedAt };
  const options = { ttl: tabObservationTtlSeconds };
  if (previous === null) {
    yield* Effect.tryPromise(() => storage.setItemIfAbsent(key, current, options));
    return false;
  }
  if (!isObservation(previous) || previous.observedAt > observedAt) return false;
  const updated = yield* Effect.tryPromise(() =>
    storage.compareAndSetItem(key, previous, current, options),
  );
  return (
    updated &&
    observedAt - previous.observedAt < tabObservationTtlSeconds * 1000 &&
    previous.titleHash !== current.titleHash
  );
});

export const checkedTabNotice = Effect.fn("sheet.checkedTabNotice")(
  function* (
    workspaceId: string,
    configuration: WebSheetConfiguration,
    scope: CheckScope | undefined,
    metadata: { tabs: Tabs; metadataFetchedAtEpochMs: number } | "sharing" | undefined,
  ) {
    if (!metadata || metadata === "sharing") return "";
    const caller = (yield* Interaction.user()).id;
    const storage = yield* Unstorage;
    const ids = new Set(
      sheetConfigurationRanges(configuration)
        .filter(([path]) => !scope || scope.includes(path))
        .map(([, range]) => range.sheetId),
    );
    const changes = yield* Effect.forEach(
      metadata.tabs.filter((tab) => ids.has(tab.sheetId)),
      ({ sheetId, title }) => {
        const key =
          "sheet-check-tab:" +
          fingerprint([caller, workspaceId, configuration.spreadsheetId, sheetId]);
        return rememberTab(storage, key, title, metadata.metadataFetchedAtEpochMs).pipe(
          Effect.map((changed) => (changed ? [sheetId] : [])),
        );
      },
      { concurrency: 4 },
    );
    const renamed = changes.flat();
    const first = renamed[0];
    if (first === undefined) return "";
    if (renamed.length === 1)
      return `Tab renamed. Same tab ID: ${first}. The rename needs no repair.`;
    return `${renamed.length} tabs renamed. Same tab IDs. These renames need no repair.`;
  },
  (effect) =>
    effect.pipe(
      Effect.timeout("1 second"),
      Effect.catch(() => Effect.succeed("")),
    ),
);
