import { Equal, Schema } from "effect";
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
import type { EditInput, Tabs } from "./sheetPreview";

const mappings = (team: SheetTeamConfiguration) => ({
  "Team name": team.teamName,
  Users: team.userNames,
  ...(team.isv.kind === "combined"
    ? { ISV: team.isv.range }
    : { Lead: team.isv.lead, Backline: team.isv.backline, Talent: team.isv.talent }),
  Tags: team.tags.kind === "ranges" ? team.tags.range : team.tags.values.join(", ") || "none",
  Oshi: team.oshiRange ?? "unset",
});
const a1 = (team: SheetTeamConfiguration, cells: Cells, tabs: Tabs) => {
  const title = tabs.find((t) => t.sheetId === team.sheetId)?.title;
  const value = formatSheetRangeOption(title ?? "Tab", { ...cells, sheetId: team.sheetId });
  return title ? value : value?.split("!")[1];
};
const end = (r: Cells) => (r.endRow === "sheet-end" ? Infinity : r.endRow);
const ranges = (team: SheetTeamConfiguration) =>
  Object.values(mappings(team)).filter((v): v is Cells => typeof v === "object");
export const sharedCells = (teams: WebSheetConfiguration["teams"], tabs: Tabs = []) => {
  const warnings: string[] = [];
  for (const [index, left] of teams.entries()) {
    if (!left.name) continue;
    for (const right of teams.slice(index + 1)) {
      if (!right.name || left.sheetId !== right.sheetId) continue;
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
      if (shared.size)
        warnings.push(
          "Warning: " + left.name + " and " + right.name + " share cells " + [...shared].join(", "),
        );
      if (warnings.join("\n").length > 900)
        return warnings.join("\n").slice(0, 900) + "… Review all mappings in SheetWeb.";
    }
  }
  return warnings.join("\n");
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
    if (input.tags === undefined) return old?.tags ?? { kind: "constants", values: [] };
    if (input.tags.startsWith("range:"))
      return { kind: "ranges", range: read(input.tags.slice(6)) };
    return {
      kind: "constants",
      values: input.tags === "none" ? [] : input.tags.split(",").map((s) => s.trim()),
    };
  };
  let oshiRange = old?.oshiRange;
  if (input.oshi !== undefined) oshiRange = input.oshi === "unset" ? undefined : read(input.oshi);
  let teamName = old?.teamName ?? "auto";
  if (input.team_name !== undefined) {
    const value = input.team_name === "auto" ? "auto" : read(input.team_name);
    if (!value) return;
    teamName = value;
  }
  if (input.oshi !== undefined && input.oshi !== "unset" && !oshiRange) return;
  const team = {
    name,
    entryId,
    sheetId: tab.sheetId,
    teamName,
    userNames: input.users === undefined ? old?.userNames : read(input.users),
    isv: parseIsv(),
    tags: parseTags(),
    ...(oshiRange ? { oshiRange } : {}),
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
  runner.name +
  " · Schedule Hours " +
  (runner.hours.map((h) => h.start + "–" + h.end).join(", ") || "none");
const describeTeam = (team: SheetTeamConfiguration, tabs: Tabs) =>
  team.name +
  " · " +
  Object.entries(mappings(team))
    .map(
      ([label, v]) => label + " " + (typeof v === "string" ? v : (a1(team, v, tabs) ?? "invalid")),
    )
    .join(" · ");
const replace = <T extends { entryId: string }>(rows: readonly T[], row: T, adding: boolean) =>
  adding ? [...rows, row] : rows.map((r) => (r.entryId === row.entryId ? row : r));
export const entryPreview = (
  next: EditInput,
  source: WebSheetConfiguration,
  tabs: Tabs,
  key: string,
) => {
  const fail = (preview: string) => ({ next, preview });
  const teams = next.group === "teams";
  const rows = teams ? source.teams : source.runners;
  const target = next.name?.trim();
  if (!target)
    return fail(
      "Choose name to edit or add, or copy_from and a new name. Entries: " +
        rows
          .map((r) => r.name)
          .filter(Boolean)
          .join(", "),
    );
  const lookup = (next.copy_from ?? target).trim().toLowerCase();
  const matches = rows.filter((r) => r.name?.toLowerCase() === lookup);
  const old = matches[0];
  const adding = !old || next.copy_from !== undefined;
  const name = next.rename?.trim() ?? (adding ? target : (old.name ?? target));
  if (
    matches.length > 1 ||
    (!old && next.copy_from !== undefined) ||
    (adding && next.rename !== undefined) ||
    rows.some((r) => (adding || r !== old) && r.name?.toLowerCase() === name.toLowerCase())
  )
    return fail("Choose one existing source and a unique destination name.");
  const entryId = adding ? key : old.entryId;
  let configuration: WebSheetConfiguration;
  let preview: string;
  if (teams) {
    const original = source.teams.find((t) => t === old);
    const team = teamEdit(next, original, tabs, name, entryId);
    if (!team || next.hours !== undefined)
      return fail(
        "Choose tab and enter users and isv as A1 ranges. Use one ISV range or lead,backline,talent.",
      );
    configuration = { ...source, teams: replace(source.teams, team, adding) };
    preview = [
      original && describeTeam(original, tabs),
      "Proposed: " + describeTeam(team, tabs),
      sharedCells(configuration.teams, tabs),
    ]
      .filter(Boolean)
      .join("\n");
  } else {
    const original = source.runners.find((r) => r === old);
    const runner = runnerEdit(next, original, name, entryId);
    if (
      !runner ||
      [next.tab, next.users, next.isv, next.team_name, next.tags, next.oshi].some(
        (v) => v !== undefined,
      )
    )
      return fail("Enter runner Schedule Hours as 8-10,12-14 or none.");
    configuration = { ...source, runners: replace(source.runners, runner, adding) };
    preview = [original && describeRunner(original), "Proposed: " + describeRunner(runner)]
      .filter(Boolean)
      .join("\n");
  }
  if (!adding && Equal.equals(source, configuration))
    return fail(preview + "\nNo changes. Resume with new values.");
  return { next: { ...next, entryKey: key }, preview, configuration };
};
