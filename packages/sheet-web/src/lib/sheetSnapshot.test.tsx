// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { Effect } from "effect";
import { AsyncResult } from "effect/unstable/reactivity";
import { Suspense } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { resultValue } from "./asyncResult";
import { useSheetDescriptionResult, useSheetSnapshotResult } from "./sheetSnapshot";

const calls = vi.hoisted(() => ({ describe: 0, snapshot: 0 }));
vi.mock("#/lib/sheetZero", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  return {
    sheetZeroClientAtom: Atom.make(
      Effect.succeed({
        workflows: { sheets: { describe: "describe", readSnapshot: "snapshot" } },
      }),
    ),
    runSheetWorkflow: (operation: keyof typeof calls) =>
      Effect.gen(function* () {
        calls[operation]++;
        if (operation === "snapshot" && calls.snapshot > 1) return yield* Effect.fail("expired");
        yield* Effect.sleep(1250);
        return operation === "describe"
          ? { tabs: [{ sheetId: 3 }] }
          : { cells: [{ formattedValue: "sample" }] };
      }),
  };
});

const input = {
  workspaceId: "w",
  spreadsheetId: "pending",
  readPolicy: "fresh",
  refreshKey: "activation-review",
} as const;
function Sample({ sheetId }: { readonly sheetId: number }) {
  const snapshot = useSheetSnapshotResult({
    ...input,
    sheetId,
    window: { startRow: 0, startColumn: 0, rowCount: 1, columnCount: 1 },
  });
  if (AsyncResult.isFailure(snapshot)) return <span>expired</span>;
  return <span>{resultValue(snapshot)?.cells[0]?.formattedValue}</span>;
}
function Tabs() {
  const tab = resultValue(useSheetDescriptionResult(input))?.tabs[0];
  return tab ? <Sample sheetId={tab.sheetId} /> : null;
}
afterEach(cleanup);
it("commits slow sequential activation reads without retrying metadata", async () => {
  const view = render(
    <Suspense fallback="loading">
      <Tabs />
    </Suspense>,
  );
  await screen.findByText("sample", {}, { timeout: 6000 });
  expect(calls).toEqual({ describe: 1, snapshot: 1 });
  view.unmount();
  render(<Sample sheetId={3} />);
  expect(screen.queryByText("sample")).toBeNull();
  await screen.findByText("expired");
  expect(calls.snapshot).toBe(2);
}, 8000);
