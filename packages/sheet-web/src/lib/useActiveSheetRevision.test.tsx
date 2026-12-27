// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/unstable/reactivity";
import type { SheetConfigurationRevision } from "sheet-domain";
import { afterEach, expect, it, vi } from "vitest";
import { gridEntryNotice, matchesGridEntry } from "./sheetConfigurationInput";
import { useActiveSheetRevision } from "./useActiveSheetRevision";

afterEach(cleanup);
const state = { workspaceId: "north", draftVersion: 4, activeRevisionId: "r1" };
const range = { sheetId: 0, startRow: 0, endRow: 5, startColumn: 0, endColumn: 1 };
const revision: SheetConfigurationRevision = {
  workspaceId: "north",
  revisionId: "r1",
  createdAtEpochMs: 0,
  createdBy: "manager",
  configuration: {
    schemaVersion: 1,
    spreadsheetId: "live",
    users: { userIds: range, userSheetNames: range, userNotes: range },
    teams: [],
    schedules: [],
    runners: [],
    event: { startTimeEpochMs: 0 },
  },
};
const loaded = AsyncResult.success([revision]);
const failed = AsyncResult.failure(Cause.empty, { previousSuccess: Option.some(loaded) });
const search = { sheetSection: "users", sheetField: "users.userNotes", sheetHandoff: "grid" };
function Handoff({
  history,
  scope = state,
  retry,
}: {
  history: Parameters<typeof useActiveSheetRevision>[1];
  scope?: typeof state;
  retry: () => void;
}) {
  const configuration = useActiveSheetRevision(scope, history);
  const matches =
    configuration &&
    matchesGridEntry(
      search,
      configuration,
      configuration.users.userNotes ? [{ path: search.sheetField }] : [],
    );
  const notice = gridEntryNotice(matches, history, retry);
  if (notice) return <button onClick={notice.onRetry}>{notice.retryLabel ?? notice.label}</button>;
  return <input defaultValue="saved" />;
}

it("keeps a local edit mounted through failed history, retry and recovery", () => {
  const retry = vi.fn();
  const view = render(<Handoff history={AsyncResult.failure(Cause.empty)} retry={retry} />);
  fireEvent.click(view.getByText("RETRY HISTORY"));
  expect(retry).toHaveBeenCalledOnce();
  view.rerender(<Handoff history={loaded} retry={retry} />);
  const input = view.getByRole("textbox");
  fireEvent.change(input, { target: { value: "unsaved" } });
  for (const history of [failed, AsyncResult.waiting(failed), loaded]) {
    view.rerender(<Handoff history={history} retry={retry} />);
    expect(view.getByDisplayValue("unsaved")).toBe(input);
  }
  view.rerender(<Handoff history={AsyncResult.success([])} retry={retry} />);
  expect(view.getByText(/out of date/)).toBeDefined();
});

it.each([{ workspaceId: "south" }, { draftVersion: 5 }, { activeRevisionId: "r2" }])(
  "does not carry the previous revision into %o",
  (change) => {
    const retry = vi.fn();
    const view = render(<Handoff history={loaded} retry={retry} />);
    view.rerender(<Handoff history={failed} scope={{ ...state, ...change }} retry={retry} />);
    expect(view.getByText("RETRY HISTORY")).toBeDefined();
    expect(view.queryByRole("textbox")).toBeNull();
  },
);
