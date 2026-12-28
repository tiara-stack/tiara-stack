// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Effect } from "effect";
import { AsyncResult } from "effect/unstable/reactivity";
import { Suspense } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { resultValue } from "./asyncResult";
import { useSheetDescriptionResult, useSheetSnapshotResult } from "./sheetSnapshot";

const beforeObservation = vi.hoisted(() => vi.fn(() => Effect.void));
const simulate = vi.hoisted(() => vi.fn<() => Effect.Effect<unknown> | undefined>());
const calls = vi.hoisted(() => ({ describe: 0, snapshot: 0 }));
vi.mock("#/lib/sheetZero", async () => {
  const { Atom } = await import("effect/unstable/reactivity");
  return {
    sheetZeroClientAtom: Atom.make(
      Effect.succeed({
        workflows: { sheets: { describe: "describe", readSnapshot: "snapshot" } },
      }),
    ),
    runSheetWorkflow: (
      operation: keyof typeof calls,
      _input: unknown,
      _schema: unknown,
      onObservation?: () => void,
    ) =>
      Effect.gen(function* () {
        yield* beforeObservation();
        onObservation?.();
        const fixture = simulate();
        if (fixture) return yield* fixture;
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
afterEach(() => {
  cleanup();
  simulate.mockReset();
  vi.useRealTimers();
});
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

const sample = (formattedValue: string, expiresAtEpochMs?: number) => ({
  cells: [{ formattedValue }],
  recoveredPreview:
    expiresAtEpochMs === undefined
      ? undefined
      : {
          id: "proof",
          version: 1,
          revision: "live",
          remainingMs: expiresAtEpochMs - Date.now(),
          expiresAtEpochMs,
        },
});
it("expires only the recovered reader across concurrent identical mounts", async () => {
  vi.useFakeTimers();
  simulate
    .mockReturnValueOnce(Effect.succeed(sample("temporary", Date.now() + 500)))
    .mockReturnValueOnce(Effect.succeed(sample("normal")));
  render(
    <>
      <Sample sheetId={3} />
      <Sample sheetId={3} />
    </>,
  );
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(screen.getByText("temporary")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(450));
  expect(screen.queryByText("temporary")).toBeNull();
  expect(screen.getByText("normal")).toBeTruthy();
  expect(simulate).toHaveBeenCalledTimes(2);
});
it("rejects a snapshot completing after expiry", async () => {
  vi.useFakeTimers();
  const late = sample("late", Date.now() + 100);
  vi.setSystemTime(Date.now() - 60000);
  simulate.mockReturnValue(Effect.succeed(late).pipe(Effect.delay(200)));
  render(<Sample sheetId={3} />);
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(screen.queryByText("late")).toBeNull();
  expect(screen.getByText("expired")).toBeTruthy();
});
it("hides mounted previews on tab resume even when the timer has not fired", async () => {
  vi.useFakeTimers();
  simulate.mockReturnValue(Effect.succeed(sample("private", Date.now() + 1000)));
  render(<Sample sheetId={3} />);
  await act(() => vi.advanceTimersByTimeAsync(50));
  expect(screen.getByText("private")).toBeTruthy();
  vi.setSystemTime(Date.now() + 2000);
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(screen.queryByText("private")).toBeNull();
});

function Metadata() {
  const result = useSheetDescriptionResult({ ...input, refreshKey: "expiry" });
  if (AsyncResult.isFailure(result)) return <span>expired</span>;
  return <span>{resultValue(result)?.tabs[0]?.title}</span>;
}

it("removes recovered tab names while metadata stays mounted", async () => {
  vi.useFakeTimers();
  simulate.mockReturnValue(
    Effect.succeed({
      tabs: [{ title: "private tab" }],
      recoveredPreview: sample("unused", Date.now() + 1000).recoveredPreview,
    }),
  );
  render(
    <Suspense fallback="loading">
      <Metadata />
    </Suspense>,
  );
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(screen.getByText("private tab")).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(screen.queryByText("private tab")).toBeNull();
  expect(screen.getByText("expired")).toBeTruthy();
});

it("limits a slow browser to server time remaining despite clock rollback", async () => {
  vi.useFakeTimers();
  const value = sample("sensitive", Date.now() + 500);
  vi.setSystemTime(Date.now() - 60000);
  simulate.mockReturnValue(Effect.succeed(value));
  render(<Sample sheetId={3} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByText("sensitive")).toBeTruthy();
  vi.setSystemTime(Date.now() - 20000);
  await act(() => vi.advanceTimersByTimeAsync(400));
  expect(screen.queryByText("sensitive")).toBeNull();
});
it("cannot revive expired cells by rolling back time after resume", async () => {
  vi.useFakeTimers();
  const start = Date.now();
  simulate.mockReturnValue(Effect.succeed(sample("temporary", start + 500)));
  render(<Sample sheetId={3} />);
  await act(() => vi.advanceTimersByTimeAsync(100));
  expect(screen.getByText("temporary")).toBeTruthy();
  for (const time of [start + 1000, start - 1000]) {
    vi.setSystemTime(time);
    act(() => {
      window.dispatchEvent(new Event("pageshow"));
    });
    expect(screen.queryByText("temporary")).toBeNull();
  }
});

for (const kind of ["metadata", "cells"] as const) {
  it(
    "charges only final observation delivery against the remaining lifetime for " + kind,
    async () => {
      vi.useFakeTimers();
      beforeObservation.mockReturnValueOnce(Effect.sleep(600));
      const result = { ...sample("protected", Date.now() + 400), tabs: [{ title: "protected" }] };
      simulate.mockReturnValue(Effect.succeed(result).pipe(Effect.delay(100)));
      render(
        <Suspense fallback="loading">
          {kind === "metadata" ? <Metadata /> : <Sample sheetId={3} />}
        </Suspense>,
      );
      await act(() => vi.advanceTimersByTimeAsync(750));
      expect(screen.getByText("protected")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(249));
      expect(screen.getByText("protected")).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.queryByText("protected")).toBeNull();
      expect(screen.getByText("expired")).toBeTruthy();
    },
  );
}
