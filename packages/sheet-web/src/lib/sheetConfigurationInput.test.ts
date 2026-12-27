import { Cause } from "effect";
import { AsyncResult } from "effect/unstable/reactivity";
import { describe, expect, it, vi } from "vitest";
import {
  formatRunnerHours,
  parseRunnerHoursInput,
  matchesGridEntry,
  gridLocationAfterChange,
  gridEntryNotice,
} from "./sheetConfigurationInput";

describe("parseRunnerHoursInput", () => {
  it("accepts comma-separated inclusive intervals", () => {
    expect(parseRunnerHoursInput("8-10, 12 - 14")).toEqual({
      hours: [
        { start: 8, end: 10 },
        { start: 12, end: 14 },
      ],
    });
  });

  it("preserves a partial interval as an error instead of dropping it", () => {
    expect(parseRunnerHoursInput("8-")).toEqual({
      hours: [],
      error: "Use comma-separated intervals like 8-10, 12-14.",
    });
  });

  it("accepts an intentionally empty interval list", () => {
    expect(parseRunnerHoursInput("   ")).toEqual({ hours: [] });
  });

  it("reports reversed intervals", () => {
    expect(parseRunnerHoursInput("12-8")).toEqual({
      hours: [],
      error: "12-8 must end at or after its start.",
    });
  });

  it("reports a trailing comma without discarding completed intervals", () => {
    expect(parseRunnerHoursInput("8-10,")).toEqual({
      hours: [{ start: 8, end: 10 }],
      error: "Finish the last interval, for example 12-14.",
    });
  });

  it("reports an empty interval between commas", () => {
    expect(parseRunnerHoursInput("8-10,,12-14")).toEqual({
      hours: [{ start: 8, end: 10 }],
      error: "Remove the empty interval between commas.",
    });
  });

  it("rejects bounds that cannot be represented safely", () => {
    expect(parseRunnerHoursInput("9007199254740992-9007199254740992")).toEqual({
      hours: [],
      error: "9007199254740992-9007199254740992 must use safe whole-hour numbers.",
    });
  });
});

describe("formatRunnerHours", () => {
  it("formats runner intervals for the editor", () => {
    expect(
      formatRunnerHours([
        { start: 8, end: 10 },
        { start: 12, end: 14 },
      ]),
    ).toBe("8-10, 12-14");
  });
});

describe("indexed grid handoffs", () => {
  for (const [sheetSection, field] of [
    ["teams", "userNames"],
    ["schedules", "hourRange"],
  ] as const) {
    it(`keeps the selected ${sheetSection} entry after local reorder and save refresh`, () => {
      const a = { entryId: "001" },
        b = { entryId: "002" };
      const before = { teams: [a, b], schedules: [a, b] };
      const saved = { ...before, [sheetSection]: [b, a] };
      const sheetField = `${sheetSection}[0].${field}`;
      const link = { sheetSection, sheetField, sheetEntry: "entry:001" };
      const targets = [{ path: sheetField }, { path: `${sheetSection}[1].${field}` }];
      expect(matchesGridEntry(link, before, targets)).toBe(true);
      const location = gridLocationAfterChange(sheetSection, sheetField, before, saved);
      expect(location).toEqual({ sheetSection, sheetField: targets[1]?.path });
      expect(matchesGridEntry({ ...location, sheetEntry: link.sheetEntry }, saved, targets)).toBe(
        true,
      );
      expect(matchesGridEntry(link, saved, targets)).toBe(false);
      expect(gridLocationAfterChange(sheetSection, sheetField, before, before)).toBeUndefined();
      expect(
        gridLocationAfterChange(sheetSection, sheetField, before, {
          ...before,
          [sheetSection]: [b],
        }),
      ).toEqual({ sheetSection: "overview" });
    });

    it(`rejects reordered or removed ${sheetSection} even when another entry occupies the position`, () => {
      const a = { entryId: "001" },
        b = { entryId: "002" };
      const sheetField = `${sheetSection}[0].${field}`;
      const search = { sheetSection, sheetField, sheetEntry: "entry:001" };
      const matches = (entries: (typeof a)[], targets = [{ path: sheetField }]) =>
        matchesGridEntry(search, { teams: entries, schedules: entries }, targets);
      expect(matches([a, b])).toBe(true);
      expect(matches([b, a])).toBe(false);
      expect(matches([b])).toBe(false);
      expect(matches([a, b], [])).toBe(false);
    });
  }
});

it("retries failed history before deciding whether an indexed link is stale", () => {
  const refresh = vi.fn();
  const failure = AsyncResult.failure(Cause.empty);
  const notice = gridEntryNotice(undefined, failure, refresh);
  expect(notice?.retryLabel).toBe("RETRY HISTORY");
  expect(refresh).not.toHaveBeenCalled();
  notice?.onRetry?.();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(gridEntryNotice(undefined, AsyncResult.waiting(failure), refresh)?.busy).toBe(true);
  const sheetField = "teams[0].userNames";
  const search = { sheetSection: "teams", sheetEntry: "entry:001", sheetField };
  const recovered = (entryId: string) => {
    const configuration = { teams: [{ entryId }], schedules: [] };
    const matches = matchesGridEntry(search, configuration, [{ path: sheetField }]);
    return gridEntryNotice(matches, AsyncResult.success([configuration]), refresh);
  };
  expect(recovered("001")).toBeUndefined();
  expect(recovered("002")?.label).toContain("out of date");
  expect(gridEntryNotice(true, failure, refresh)).toBeUndefined();
  const history = AsyncResult.success([]);
  expect(gridEntryNotice(undefined, history, refresh)?.label).toContain("out of date");
});

it("rejects a removed user handoff field even when User IDs are still selectable", () => {
  const search = { sheetHandoff: "grid", sheetSection: "users", sheetField: "users.userNotes" };
  const configuration = { teams: [], schedules: [] };
  const ids = { path: "users.userIds" };
  expect(matchesGridEntry(search, configuration, [ids, { path: "users.userNotes" }])).toBe(true);
  const missing = matchesGridEntry(search, configuration, [ids]);
  expect(missing).toBe(false);
  expect(gridEntryNotice(missing, AsyncResult.success([]), vi.fn())?.label).toContain(
    "out of date",
  );
});
