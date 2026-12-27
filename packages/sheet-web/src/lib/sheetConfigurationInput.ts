import { AsyncResult } from "effect/unstable/reactivity";
export type RunnerHourInterval = {
  readonly start: number;
  readonly end: number;
};

export type RunnerHoursInputResult = {
  readonly hours: ReadonlyArray<RunnerHourInterval>;
  readonly error?: string;
};

const runnerHourIntervalPattern = /^(\d+)\s*-\s*(\d+)$/u;

/** Parses editable Runner hours without destroying partially typed input. */
export const parseRunnerHoursInput = (value: string): RunnerHoursInputResult => {
  if (value.trim().length === 0) return { hours: [] };
  const hours: Array<RunnerHourInterval> = [];
  const parts = value.split(",");
  for (const [index, part] of parts.entries()) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      return {
        hours,
        error:
          index === parts.length - 1
            ? "Finish the last interval, for example 12-14."
            : "Remove the empty interval between commas.",
      };
    }
    const match = runnerHourIntervalPattern.exec(trimmed);
    if (match === null) {
      return { hours, error: "Use comma-separated intervals like 8-10, 12-14." };
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
      return { hours, error: `${trimmed} must use safe whole-hour numbers.` };
    }
    if (start > end) {
      return { hours, error: `${trimmed} must end at or after its start.` };
    }
    hours.push({ start, end });
  }
  return { hours };
};

export const formatRunnerHours = (hours: ReadonlyArray<RunnerHourInterval>): string =>
  hours.map(({ start, end }) => `${start}-${end}`).join(", ");

type GridEntries = Record<"teams" | "schedules", ReadonlyArray<{ readonly entryId: string }>>;

/** Follow the selected entry across local moves. The replacement URL is ordinary studio navigation,
 * so a save refresh cannot revalidate the original handoff against its old position. */
export const gridLocationAfterChange = (
  section: string,
  path: string,
  before: GridEntries,
  after: GridEntries,
): { sheetSection: "teams" | "schedules" | "overview"; sheetField?: string } | undefined => {
  if (section !== "teams" && section !== "schedules") return undefined;
  const index = before[section].findIndex((_, position) =>
    path.startsWith(`${section}[${position}].`),
  );
  const selected = before[section][index];
  if (!selected) return undefined;
  const nextIndex = after[section].findIndex((entry) => entry.entryId === selected.entryId);
  if (nextIndex === index) return undefined;
  if (nextIndex < 0) return { sheetSection: "overview" };
  return { sheetSection: section, sheetField: path.replace(`[${index}]`, `[${nextIndex}]`) };
};

/** Validate explicit grid links against the loaded fields and, for lists, the original entry. */
export const matchesGridEntry = (
  search: {
    readonly sheetSection?: string | undefined;
    readonly sheetHandoff?: string | undefined;
    readonly sheetEntry?: string | undefined;
    readonly sheetField?: string | undefined;
  },
  configuration: GridEntries,
  targets: ReadonlyArray<{ readonly path: string }>,
): boolean => {
  const { sheetSection, sheetEntry, sheetField } = search;
  if (sheetField === undefined || !targets.some(({ path }) => path === sheetField)) return false;
  if (sheetSection === "users") {
    return (
      search.sheetHandoff === "grid" && sheetEntry === undefined && sheetField.startsWith("users.")
    );
  }
  if (sheetSection !== "teams" && sheetSection !== "schedules") return false;
  const index = configuration[sheetSection].findIndex(
    ({ entryId }) => `entry:${entryId}` === sheetEntry,
  );
  return index >= 0 && sheetField.startsWith(`${sheetSection}[${index}].`);
};

/** An unavailable configuration cannot establish whether the linked field still exists. */
export const gridEntryNotice = (
  matches: boolean | undefined,
  revisions: AsyncResult.AsyncResult<unknown, unknown>,
  refreshRevisions: () => void,
) => {
  if (matches === undefined && revisions.waiting)
    return { label: "Loading Sheet Mappings", busy: true };
  if (matches === undefined && AsyncResult.isFailure(revisions)) {
    return {
      label: "Could not load the sheet revision for this link.",
      retryLabel: "RETRY HISTORY",
      onRetry: refreshRevisions,
    };
  }
  if (!matches)
    return {
      label: "This sheet link is out of date. Request a new grid link with /sheet edit_range.",
    };
  return undefined;
};

export const requestGridChange = <A extends GridEntries>(options: {
  section: string;
  selectedPath: string;
  editing: A | null;
  next: A;
  hasPendingEditorState: boolean;
  confirmDiscard: (onConfirm: () => void) => void;
  clearPendingEditorState: () => void;
  updateStudioLocation: (section: "teams" | "schedules" | "overview", path?: string) => void;
  apply: (next: A) => void;
}) => {
  const location =
    options.editing &&
    gridLocationAfterChange(options.section, options.selectedPath, options.editing, options.next);
  const commit = () => {
    if (location) options.updateStudioLocation(location.sheetSection, location.sheetField);
    options.apply(options.next);
  };
  if (location && options.hasPendingEditorState) {
    options.confirmDiscard(() => {
      options.clearPendingEditorState();
      commit();
    });
    return;
  }
  commit();
};
