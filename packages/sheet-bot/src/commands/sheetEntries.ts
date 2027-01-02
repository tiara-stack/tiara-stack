import { Equal, Match, Option, Predicate, Schema } from "effect";
import {
  formatSheetRangeOption,
  parseSheetRange,
  normalizeRunnerIntervals,
  sheetRangeCoordinatesFrom,
  SheetTeamConfiguration,
  SheetRunnerConfiguration,
  type SheetRangeCoordinates as Cells,
  type WebSheetConfiguration,
} from "sheet-domain";
import { literalDraftJson, literalDraftText } from "./sheetChanges";
import type { EditInput, Tabs } from "./sheetPreview";

const literalTags = Schema.fromJsonString(Schema.Array(Schema.Trimmed.check(Schema.isNonEmpty())));
// Match draft normalization without filtering empty tags before schema validation.
const constantTags = (values: readonly string[]) => ({
  kind: "constants" as const,
  values: [...new Set(values)],
});
const mappings = (team: SheetTeamConfiguration) => ({
  "Team name": team.teamName,
  Users: team.userNames,
  ...Match.value(team.isv).pipe(
    Match.discriminator("kind")("combined", ({ range }) => ({ ISV: range })),
    Match.discriminator("kind")("split", ({ lead, backline, talent }) => ({
      Lead: lead,
      Backline: backline,
      Talent: talent,
    })),
    Match.exhaustive,
  ),
  Tags: Match.value(team.tags).pipe(
    Match.discriminator("kind")("ranges", ({ range }) => range),
    Match.discriminator("kind")(
      "constants",
      ({ values }) => "[" + values.map(literalDraftJson).join(",") + "]",
    ),
    Match.exhaustive,
  ),
  Oshi: team.oshiRange ?? "unset",
});
const a1 = (team: SheetTeamConfiguration, cells: Cells, tabs: Tabs) => {
  const title = tabs.find((t) => t.sheetId === team.sheetId)?.title;
  const value = formatSheetRangeOption(title ?? "Tab", { ...cells, sheetId: team.sheetId });
  if (!value) return;
  return title ? literalDraftText(value) : value.split("!")[1];
};
const end = (r: Cells) => (r.endRow === "sheet-end" ? Infinity : r.endRow);
const ranges = (team: SheetTeamConfiguration) =>
  Object.values(mappings(team)).flatMap((value) => (Predicate.isString(value) ? [] : [value]));
// Label the full draft before filtering peers. Never persist these display names.
const warningTeams = (teams: WebSheetConfiguration["teams"]) =>
  teams.map((team, index) => (team.name ? team : { ...team, name: `Unnamed team ${index + 1}` }));
const displayName = (row: { readonly name?: string | undefined }) =>
  literalDraftText(row.name ?? "(unnamed)");
const overlapLine = (left: SheetTeamConfiguration, right: SheetTeamConfiguration, tabs: Tabs) => {
  if (left.sheetId !== right.sheetId) return;
  const shared = new Set<string>();
  for (const a of ranges(left))
    for (const b of ranges(right)) {
      const bottom = Math.min(end(a), end(b));
      const value = a1(
        left,
        {
          startColumn: Math.max(a.startColumn, b.startColumn),
          endColumn: Math.min(a.endColumn, b.endColumn),
          startRow: Math.max(a.startRow, b.startRow),
          endRow: bottom === Infinity ? "sheet-end" : bottom,
        },
        tabs,
      );
      if (value) shared.add(value);
    }
  if (!shared.size) return;
  return (
    "Warning: " +
    displayName(left) +
    " and " +
    displayName(right) +
    " share cells " +
    [...shared].join(", ")
  );
};
function* teamPairs(teams: WebSheetConfiguration["teams"], focus?: SheetTeamConfiguration) {
  if (focus) {
    for (const peer of teams) yield [peer, focus] as const;
    return;
  }
  // Check recently appended copies before earlier pairs in draft summaries.
  for (let i = teams.length - 1; i > 0; i--) {
    for (let j = i - 1; j >= 0; j--) yield [teams[j]!, teams[i]!] as const;
  }
}
const overlapReport = (
  teams: WebSheetConfiguration["teams"],
  tabs: Tabs,
  focus?: SheetTeamConfiguration,
) => {
  const warnings: string[] = [];
  for (const [left, right] of teamPairs(teams, focus)) {
    const line = overlapLine(left, right, tabs);
    if (!line) continue;
    if ([...warnings, line].join("\n").length > 900)
      return {
        complete: false,
        text: [...warnings, "More shared cells. Review all mappings in SheetWeb."].join("\n"),
      };
    warnings.push(line);
  }
  return { complete: true, text: warnings.join("\n") };
};
// Only focused previews include provider tab titles.
export const sharedCells = (teams: WebSheetConfiguration["teams"]) =>
  overlapReport(warningTeams(teams), []);
type ReadCells = (value: string) => Cells | undefined;
const readTeamName = (
  value: string | undefined,
  old: SheetTeamConfiguration | undefined,
  read: ReadCells,
) => {
  if (value === undefined) return old?.teamName ?? "auto";
  return value === "auto" ? "auto" : read(value);
};
const optionalMappings = (
  input: EditInput,
  old: SheetTeamConfiguration | undefined,
  read: ReadCells,
) => {
  let oshiRange = old?.oshiRange;
  if (input.oshi !== undefined) oshiRange = input.oshi === "unset" ? undefined : read(input.oshi);
  const teamName = readTeamName(input.team_name, old, read);
  if (!teamName) return;
  if (input.oshi !== undefined && input.oshi !== "unset" && !oshiRange) return;
  return { teamName, ...(oshiRange ? { oshiRange } : {}) };
};
const teamEdit = (
  input: EditInput,
  old: SheetTeamConfiguration | undefined,
  tabs: Tabs,
  name: string,
  entryId: string,
) => {
  const tab = tabs.find((t) =>
    input.tab !== undefined ? t.title === input.tab : t.sheetId === old?.sheetId,
  );
  if (!tab) return;
  const read = (s: string) => {
    const r = parseSheetRange("'" + tab.title.replaceAll("'", "''") + "'!" + s.trim(), tab.sheetId);
    return r && sheetRangeCoordinatesFrom(r);
  };
  const parts = input.isv?.split(",").map(read);
  const parseIsv = () => {
    if (!parts) return old?.isv;
    if (parts.length === 1) return { kind: "combined", range: parts[0] };
    if (parts.length === 3)
      return { kind: "split", lead: parts[0], backline: parts[1], talent: parts[2] };
  };
  const parseTags = () => {
    if (input.tags_json !== undefined) {
      const parsed = Schema.decodeUnknownOption(literalTags)(input.tags_json);
      if (Option.isNone(parsed)) return;
      return constantTags(parsed.value);
    }
    if (input.tags === undefined) return old?.tags ?? { kind: "constants", values: [] };
    if (input.tags.startsWith("range:"))
      return { kind: "ranges", range: read(input.tags.slice(6)) };
    return constantTags(input.tags === "none" ? [] : input.tags.split(",").map((s) => s.trim()));
  };
  const tags = parseTags();
  if (!tags)
    return 'Use tags_json with a JSON array of nonempty strings, for example ["none","range:A1","red, gold"].';
  const optional = optionalMappings(input, old, read);
  if (!optional) return;
  const team = {
    name,
    entryId,
    sheetId: tab.sheetId,
    ...optional,
    userNames: input.users === undefined ? old?.userNames : read(input.users),
    isv: parseIsv(),
    tags,
  };
  return Schema.is(SheetTeamConfiguration)(team) ? team : undefined;
};
const runnerEdit = (
  input: EditInput,
  old: SheetRunnerConfiguration | undefined,
  name: string,
  entryId: string,
) => {
  const parseHours = () => {
    if (input.hours === undefined) return old?.hours;
    if (input.hours === "none") return [];
    return input.hours.split(",").map((s) => {
      const match = /^\s*(\d+)\s*[-–]\s*(\d+)\s*$/u.exec(s);
      if (!match || Number(match[1]) > Number(match[2])) return;
      return { start: Number(match[1]), end: Number(match[2]) };
    });
  };
  const runner = { name, entryId, hours: parseHours() };
  if (!Schema.is(SheetRunnerConfiguration)(runner)) return;
  return input.hours === undefined
    ? runner
    : { ...runner, hours: normalizeRunnerIntervals(runner.hours) };
};
const describeRunner = (runner: SheetRunnerConfiguration) =>
  displayName(runner) +
  " · Schedule Hours " +
  (runner.hours.map((h) => h.start + "–" + h.end).join(", ") || "none");
const describeTeam = (team: SheetTeamConfiguration, tabs: Tabs) =>
  displayName(team) +
  " · " +
  Object.entries(mappings(team))
    .map(
      ([label, v]) => label + " " + (Predicate.isString(v) ? v : (a1(team, v, tabs) ?? "invalid")),
    )
    .join(" · ");
// Drafts can contain duplicate IDs. Match the exact row selected by name.
const replace = <T>(rows: readonly T[], row: T, original: T | undefined) =>
  original === undefined ? [...rows, row] : rows.map((r) => (r === original ? row : r));
type Entry = SheetTeamConfiguration | SheetRunnerConfiguration;
const hasName = (rows: readonly Entry[], name: string, except?: Entry) =>
  rows.some((row) => row !== except && row.name?.toLowerCase() === name.toLowerCase());
const selectEntry = (rows: readonly Entry[], next: EditInput, target: string, key: string) => {
  const lookup = (next.copy_from ?? target).trim().toLowerCase();
  const matches = rows.filter((r) => r.name?.toLowerCase() === lookup);
  const old = matches[0];
  if (matches.length > 1) return;
  if (next.copy_from !== undefined && !old) return;
  if (!old || next.copy_from !== undefined) {
    if (next.rename !== undefined || hasName(rows, target)) return;
    return { old, adding: true, name: target, entryId: key };
  }
  return selectExisting(rows, old, next, target);
};
const selectExisting = (rows: readonly Entry[], old: Entry, next: EditInput, target: string) => {
  const name = next.rename?.trim() ?? old.name ?? target;
  if (hasName(rows, name, old)) return;
  return { old, adding: false, name, entryId: old.entryId };
};
type Selected = NonNullable<ReturnType<typeof selectEntry>>;
const teamProposal = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  { old, adding, name, entryId }: Selected,
) => {
  const original = source.teams.find((t) => t === old);
  const team = teamEdit(next, original, tabs, name, entryId);
  if (Predicate.isString(team)) return team;
  if (!team || next.hours !== undefined)
    return "Choose tab and enter users and isv as A1 ranges. Use one ISV range or lead,backline,talent.";
  const configuration = {
    ...source,
    teams: replace(source.teams, team, adding ? undefined : original),
  };

  const peers = warningTeams(configuration.teams).filter((t) => t !== team && t !== original);
  if (adding && original) peers.unshift(original);
  const report = overlapReport(peers, tabs, team);
  const warning = report.text;
  if (!report.complete) return warning + "\nCannot save until all shared cells can be reviewed.";
  const preview = [
    original && describeTeam(original, tabs),
    "Proposed: " + describeTeam(team, tabs),
    warning,
  ]
    .filter(Boolean)
    .join("\n");

  return { configuration, preview, sheetId: team.sheetId, warning };
};
const runnerProposal = (
  next: EditInput,
  source: WebSheetConfiguration,
  { old, adding, name, entryId }: Selected,
) => {
  const original = source.runners.find((r) => r === old);
  const runner = runnerEdit(next, original, name, entryId);
  if (
    !runner ||
    [next.tab, next.users, next.isv, next.team_name, next.tags, next.tags_json, next.oshi].some(
      (v) => v !== undefined,
    )
  )
    return "Enter runner Schedule Hours as 8-10,12-14 or none.";
  const configuration = {
    ...source,
    runners: replace(source.runners, runner, adding ? undefined : original),
  };
  const preview = [original && describeRunner(original), "Proposed: " + describeRunner(runner)]
    .filter(Boolean)
    .join("\n");

  return { configuration, preview, sheetId: undefined, warning: "" };
};
export const namedActions = Schema.Literals(["before", "after", "remove"]);

const moveRelativeToAnchor = <T extends Entry>(
  rows: readonly T[],
  index: number,
  anchor: number,
  after: boolean,
) => {
  const row = rows[index]!;
  const rest = rows.filter((_, i) => i !== index);
  rest.splice(anchor - Number(index < anchor) + Number(after), 0, row);
  return rest;
};

const entryActionError = (next: EditInput, selected: Selected) => {
  const action = next.field;
  if (action !== undefined && !Schema.is(namedActions)(action))
    return "Choose before, after or remove for Teams or Runners.";
  if (!action && next.range !== undefined) return "Choose before or after to move an entry.";
  if (action && !selected.old) return "Choose an existing team or runner to move or remove.";
  if (action !== "remove") return;
  if (
    [
      next.range,
      next.copy_from,
      next.rename,
      next.tab,
      next.users,
      next.isv,
      next.team_name,
      next.tags,
      next.tags_json,
      next.oshi,
      next.hours,
    ].some(Predicate.isNotUndefined)
  )
    return "Choose one existing name without other changes to remove it.";
};
const removalPreview = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  selected: Selected,
) => {
  const fail = (preview: string) => ({ next, preview });

  const team = source.teams.find((row) => row === selected.old);
  const runner = source.runners.find((row) => row === selected.old);
  if (!team && !runner) return fail("Choose an existing name.");
  if (team && !tabs.some((tab) => tab.sheetId === team.sheetId))
    return fail("Cannot verify the team tab. Nothing was removed.");
  const hoursNotice = next.retainedEdit
    ? "Runners outside these changes keep their hours."
    : "Other runners keep their hours.";
  const lost = team ? describeTeam(team, tabs) : describeRunner(runner!);
  return {
    next,
    preview: "Remove: " + lost + "\nSpreadsheet data remains unchanged. " + hoursNotice,
    sheetId: team?.sheetId,
    warning: "",
    configuration: team
      ? { ...source, teams: source.teams.filter((row) => row !== team) }
      : { ...source, runners: source.runners.filter((row) => row !== runner) },
  };
};
const moveProposal = (
  next: EditInput,
  source: WebSheetConfiguration,
  selected: Selected,
  config: WebSheetConfiguration,
) => {
  const teams = next.group === "teams";
  const rows = teams ? source.teams : source.runners;
  const action = next.field;

  const anchorName = next.range?.trim().toLowerCase();
  const matches = rows.flatMap((row, i) =>
    anchorName && row.name?.toLowerCase() === anchorName ? [i] : [],
  );
  // Copies are appended by the proposal. Their source must stay in place.
  const index = selected.adding ? rows.length : rows.findIndex((row) => row === selected.old);
  const anchor = matches[0];
  if (matches.length !== 1 || anchor === undefined || index === anchor)
    return "Choose a different, unique existing name in range for before or after.";

  const moved = teams
    ? { ...config, teams: moveRelativeToAnchor(config.teams, index, anchor, action === "after") }
    : {
        ...config,
        runners: moveRelativeToAnchor(config.runners, index, anchor, action === "after"),
      };
  const order = (teams ? moved.teams : moved.runners).map(displayName).join(" → ");
  return { configuration: moved, order };
};
const proposalForEntry = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  selected: Selected,
) => {
  const proposal =
    next.group === "teams"
      ? teamProposal(next, source, tabs, selected)
      : runnerProposal(next, source, selected);
  if (typeof proposal === "string" || !next.field) return proposal;
  const moved = moveProposal(next, source, selected, proposal.configuration);
  if (typeof moved === "string") return moved;
  return {
    ...proposal,
    configuration: moved.configuration,
    preview: proposal.preview + "\nResulting order: " + moved.order,
  };
};
const singleEntryPreview = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  key: string,
):
  | { next: EditInput; preview: string }
  | {
      next: EditInput;
      preview: string;
      configuration: WebSheetConfiguration;
      sheetId: number | undefined;
      warning: string;
    } => {
  const fail = (preview: string) => ({ next, preview });
  const teams = next.group === "teams";
  const rows = teams ? source.teams : source.runners;
  const target = next.name?.trim();
  if (!target)
    return fail(
      "Choose name to edit or add, or copy_from and a new name. Entries: " +
        rows
          .map((r) => r.name)
          .filter(Predicate.isNotUndefined)
          .map(literalDraftText)
          .join(", "),
    );
  const selected = selectEntry(rows, next, target, key);
  if (!selected) return fail("Choose one existing source and a unique destination name.");
  const action = next.field;
  const error = entryActionError(next, selected);
  if (error) return fail(error);
  if (action === "remove") return removalPreview(next, source, tabs, selected);
  const proposal = proposalForEntry(next, source, tabs, selected);
  if (typeof proposal === "string") return fail(proposal);
  if (!selected.adding && Equal.equals(source, proposal.configuration))
    return fail(proposal.preview + "\nNo changes. Resume with new values.");
  return { next: { ...next, entryKey: key }, ...proposal };
};

const sameEntry = (next: EditInput, retained: EditInput) =>
  retained.group === next.group &&
  (!next.name || next.name.trim().toLowerCase() === retained.name?.trim().toLowerCase());

// Rebuild both changes from the current draft on every preview and confirmation.
// Removing first keeps the order and shared-cell warnings about surviving rows accurate.
export const entryPreview = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  key: string,
  previous?: EditInput,
): ReturnType<typeof singleEntryPreview> => {
  const retained = next.retainedEdit;
  if (retained && sameEntry(next, retained))
    return {
      next: previous ?? retained,
      preview: "Cannot edit and remove the same entry. Resume with another name or cancel.",
    };

  const removal = singleEntryPreview(next, source, tabs, key);
  if (!retained || !("configuration" in removal)) return removal;
  if (next.field !== "remove" || !retained.entryKey)
    return { next, preview: "Resume the removal or cancel this combined preview." };
  const edit = singleEntryPreview(retained, removal.configuration, tabs, retained.entryKey);
  if (!("configuration" in edit))
    return { next, preview: "Cannot combine the pending edit with this removal. " + edit.preview };
  return {
    ...edit,
    next,
    preview: edit.preview + "\n" + removal.preview,
    sheetId: edit.sheetId ?? removal.sheetId,
  };
};

// Optional team labels cannot be used as the identity of an unnamed team.
// Bind private numbers to the exact displayed entry and reject stale choices.
const teamLabelKey = (source: WebSheetConfiguration, team: SheetTeamConfiguration) =>
  JSON.stringify([source.spreadsheetId, team]);
const teamLabelPrompt = { group: "teams", field: "label" } as const;
const labelGuide = (page: number, count: number) =>
  `Page ${page} of ${count}. Use /sheet edit resume:true page:… to switch pages. Choose a team on this page with resume:true choice:… and rename or range:unset.`;

type LabelLine = { number: number; key: string; text: string };
const teamLabelLine = (
  team: SheetTeamConfiguration,
  number: number,
  tabs: Tabs,
  available: number,
) => {
  const range = a1(team, team.userNames, tabs) ?? "invalid";
  const line = (name: string) => `choice:${number} · ${name} · ${range}`;
  const full = line(displayName(team));
  if (full.length + 1 <= available || !team.name) return full;
  // Escape a whole Unicode prefix, never slice rendered markup or the range.
  return line(literalDraftText(Array.from(team.name).slice(0, 32).join("") + "…"));
};
const labelPages = (source: WebSheetConfiguration, tabs: Tabs, budget: number) => {
  // Allow for the widest possible navigation line. Measure after escaping
  // Discord markup so a line and its number always stay on the same page.
  const count = source.teams.length;
  const available = budget - labelGuide(count, count).length;
  const pages: LabelLine[][] = [];
  let lines: LabelLine[] = [];
  let used = 0;
  for (const [index, team] of source.teams.entries()) {
    const number = index + 1;
    const text = teamLabelLine(team, number, tabs, available);
    const cost = text.length + 1;
    if (cost > available) return;
    if (used + cost > available) {
      pages.push(lines);
      lines = [];
      used = 0;
    }
    lines.push({ number, key: teamLabelKey(source, team), text });
    used += cost;
  }
  if (lines.length) pages.push(lines);
  return pages;
};

const listTeamLabels = (
  source: WebSheetConfiguration,
  tabs: Tabs,
  page: number,
  budget: number,
) => {
  const prompt = (preview: string) => ({ next: teamLabelPrompt, preview });
  if (!source.teams.length)
    return prompt("No teams yet. Start /sheet edit group:teams with a name and mappings.");
  const pages = labelPages(source, tabs, budget);
  if (!pages) return prompt("A team label is too long to display. No team was selected.");
  const lines = pages[page - 1];
  if (!lines)
    return prompt(`Choose a page from 1 to ${pages.length} with /sheet edit resume:true page:….`);
  const choices = new Map(lines.map(({ number, key }) => [number, key]));
  return {
    next: { ...teamLabelPrompt, page, choices },
    preview: [labelGuide(page, pages.length), ...lines.map((line) => line.text)].join("\n"),
  };
};

const labelOptions = new Set(["group", "field", "choice", "range", "rename", "page"]);
const labelRequestError = (input: EditInput) => {
  if (Object.entries(input).some(([key, value]) => value !== undefined && !labelOptions.has(key)))
    return "Use only a team choice with rename or range:unset.";
  if (input.page === undefined) return;
  if (input.choice !== undefined || input.rename !== undefined || input.range !== undefined)
    return "Choose a page first, then use a choice shown on that page.";
};
export const teamLabelPreview = (
  input: EditInput,
  previous: EditInput | undefined,
  source: WebSheetConfiguration,
  tabs: Tabs,
  budget: number,
): ReturnType<typeof entryPreview> => {
  const prior = previous?.field === "label" && previous.group === "teams" ? previous : undefined;
  const error = labelRequestError(input);
  if (error) return { next: teamLabelPrompt, preview: error };
  const choice = input.choice ?? prior?.choice;
  if (input.page !== undefined || choice === undefined)
    return listTeamLabels(source, tabs, input.page ?? prior?.page ?? 1, budget);
  const key = prior?.choices?.get(choice);
  const matches = source.teams.filter((team) => teamLabelKey(source, team) === key);
  const selected = matches[0];
  if (!selected || matches.length !== 1)
    return {
      next: teamLabelPrompt,
      preview:
        "This choice is unavailable. Use /sheet edit resume:true page:1 to refresh the team list.",
    };
  const editing =
    input.choice !== undefined || input.rename !== undefined || input.range !== undefined;
  const next: EditInput = editing
    ? {
        group: "teams",
        field: "label",
        choices: prior?.choices,
        page: prior?.page,
        choice,
        rename: input.rename,
        range: input.range,
      }
    : (prior ?? {});
  return reviewTeamLabel(next, source, tabs, selected);
};
const validLabel = (
  next: EditInput,
  teams: WebSheetConfiguration["teams"],
  selected: SheetTeamConfiguration,
) => {
  if (next.range !== undefined) return next.range === "unset" && next.rename === undefined;
  const name = next.rename?.trim();
  return name && !hasName(teams, name, selected);
};
const reviewTeamLabel = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  selected: SheetTeamConfiguration,
): ReturnType<typeof entryPreview> => {
  const fail = (preview: string) => ({ next, preview });
  if (!tabs.some((t) => t.sheetId === selected.sheetId))
    return fail("Cannot verify the team tab. Nothing was changed.");
  const name = next.rename?.trim();
  if (!validLabel(next, source.teams, selected))
    return fail("Choose a unique rename or range:unset.");
  const { name: old, ...mapping } = selected;
  if (old === name) return fail("No changes. Choose a different team label.");
  const updated = name ? { ...mapping, name } : mapping;
  if (!Schema.is(SheetTeamConfiguration)(updated))
    return fail("Enter a valid team label of at most 256 characters.");
  const teams = replace(source.teams, updated, selected);
  const report = overlapReport(warningTeams(teams), tabs);
  if (!report.complete) return fail(report.text);
  const preview = [
    name ? "Rename team" : "Clear team label",
    describeTeam(selected, tabs),
    "Proposed: " + describeTeam(updated, tabs),
    "Mappings remain unchanged.",
    report.text,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    next,
    preview,
    configuration: { ...source, teams },
    sheetId: selected.sheetId,
    warning: report.text,
  };
};
