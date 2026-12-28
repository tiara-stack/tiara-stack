import { useAtomSuspense, useAtomValue } from "@effect/atom-react";
import { Effect, Predicate, Schema } from "effect";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  SheetsDescribeInput,
  SheetsDescribeSuccess,
  SheetsReadSnapshotInput,
  SheetsReadSnapshotSuccess,
  SheetSnapshotWindow,
} from "sheet-workflow-contracts";
import type { RecoveredPreviewScope, SheetSnapshotReadPolicy } from "sheet-workflow-contracts";
import { runSheetWorkflow, sheetZeroClientAtom } from "#/lib/sheetZero";

const normalizeSpreadsheetId = (spreadsheetId: string | undefined): string | undefined => {
  if (Predicate.isUndefined(spreadsheetId)) return undefined;
  const trimmed = spreadsheetId.trim();
  return trimmed.length === 0 ? undefined : trimmed;
};

const spreadsheetIdField = (spreadsheetId: string | undefined) => {
  const normalized = normalizeSpreadsheetId(spreadsheetId);
  return normalized === undefined ? {} : { spreadsheetId: normalized };
};

type PreviewResult = { readonly recoveredPreview?: typeof RecoveredPreviewScope.Type | undefined };
const lifetimes = new WeakMap<PreviewResult, () => number>();

// Each GET replaces the timing anchor. The server already deducted enqueue,
// execution and previous polls from the terminal response's budget.
// Browser monotonic time resists clock adjustments. Elapsed wall time also
// counts system sleep on platforms where performance.now() pauses.
const timedRead = <A extends PreviewResult, E, R>(
  read: (onObservationStart: () => void) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    let start = Number.NEGATIVE_INFINITY;
    let wall = Number.NEGATIVE_INFINITY;
    const value = yield* read(() => {
      start = performance.now();
      wall = Date.now();
    });
    if (!value.recoveredPreview || lifetimes.has(value)) return value;
    const budget = value.recoveredPreview.remainingMs ?? 0;
    let remaining = budget;
    lifetimes.set(value, () => {
      const elapsed = Math.max(performance.now() - start, Date.now() - wall);
      remaining = Math.min(remaining, budget - elapsed);
      return remaining;
    });
    return value;
  });

const sheetDescriptionAtom = Atom.family(
  (input: {
    readonly workspaceId: string;
    readonly spreadsheetId?: string | undefined;
    readonly readPolicy: SheetSnapshotReadPolicy;
    readonly refreshKey: string | number;
  }) =>
    Atom.make<Schema.Schema.Type<typeof SheetsDescribeSuccess>, unknown>(
      Effect.fnUntraced(function* (get) {
        const runtime = yield* get.result(sheetZeroClientAtom);
        const decoded = yield* Schema.decodeUnknownEffect(SheetsDescribeInput)({
          workspaceId: input.workspaceId,
          ...spreadsheetIdField(input.spreadsheetId),
          readPolicy: input.readPolicy,
        });
        return yield* timedRead((onObservationStart) =>
          runSheetWorkflow(
            runtime.workflows.sheets.describe,
            decoded,
            SheetsDescribeSuccess,
            onObservationStart,
          ),
        );
      }),
    ).pipe(Atom.setIdleTTL(0)),
);

const makeSheetSnapshotAtom = (input: {
  readonly workspaceId: string;
  readonly sheetId: number;
  readonly spreadsheetId?: string | undefined;
  readonly window: SheetSnapshotWindow;
  readonly readPolicy: SheetSnapshotReadPolicy;
  readonly refreshKey: string | number;
}) =>
  Atom.make<Schema.Schema.Type<typeof SheetsReadSnapshotSuccess>, unknown>(
    Effect.fnUntraced(function* (get) {
      const runtime = yield* get.result(sheetZeroClientAtom);
      const decoded = yield* Schema.decodeUnknownEffect(SheetsReadSnapshotInput)({
        workspaceId: input.workspaceId,
        sheetId: input.sheetId,
        window: input.window,
        ...spreadsheetIdField(input.spreadsheetId),
        readPolicy: input.readPolicy,
      });
      return yield* timedRead((onObservationStart) =>
        runSheetWorkflow(
          runtime.workflows.sheets.readSnapshot,
          decoded,
          SheetsReadSnapshotSuccess,
          onObservationStart,
        ),
      );
    }),
  ).pipe(Atom.setIdleTTL(0));

// Check during render as well as on wakeup: a response may arrive late and
// browsers can defer timers while a tab is backgrounded.
const expiredLifetime = () => 0;
const usePreviewLifetime = <A extends PreviewResult>(
  result: AsyncResult.AsyncResult<A, unknown>,
) => {
  const remaining =
    AsyncResult.isSuccess(result) && result.value.recoveredPreview
      ? (lifetimes.get(result.value) ?? expiredLifetime)
      : undefined;
  const subscribe = useCallback(
    (notify: () => void) => {
      if (!remaining || remaining() <= 0) return () => {};
      let timer: number;
      const check = () => {
        window.clearTimeout(timer);
        const delay = remaining();
        if (delay <= 0) notify();
        else timer = window.setTimeout(check, Math.ceil(delay));
      };
      check();
      document.addEventListener("visibilitychange", check);
      window.addEventListener("pageshow", check);
      return () => {
        window.clearTimeout(timer);
        document.removeEventListener("visibilitychange", check);
        window.removeEventListener("pageshow", check);
      };
    },
    [remaining],
  );
  const expired = useSyncExternalStore(
    subscribe,
    () => remaining !== undefined && remaining() <= 0,
    () => remaining !== undefined,
  );
  return expired ? AsyncResult.fail<unknown, A>("Preview expired") : result;
};

export const useSheetDescriptionResult = (input: {
  readonly workspaceId: string;
  readonly spreadsheetId?: string | undefined;
  readonly readPolicy?: SheetSnapshotReadPolicy;
  readonly refreshKey?: string | number;
}) => {
  const spreadsheetId = normalizeSpreadsheetId(input.spreadsheetId);
  const descriptionInput = useMemo(
    () => ({
      workspaceId: input.workspaceId,
      ...spreadsheetIdField(spreadsheetId),
      readPolicy: input.readPolicy ?? "cached",
      refreshKey: input.refreshKey ?? 0,
    }),
    [input.readPolicy, input.refreshKey, input.workspaceId, spreadsheetId],
  );
  return usePreviewLifetime(
    useAtomSuspense(sheetDescriptionAtom(descriptionInput), {
      suspendOnWaiting: true,
      includeFailure: true,
    }),
  );
};

export const useSheetSnapshotResult = (input: {
  readonly workspaceId: string;
  readonly sheetId: number;
  readonly spreadsheetId?: string | undefined;
  readonly window: SheetSnapshotWindow;
  readonly readPolicy?: SheetSnapshotReadPolicy;
  readonly refreshKey?: string | number;
}) => {
  const spreadsheetId = normalizeSpreadsheetId(input.spreadsheetId);
  const { columnCount, rowCount, startColumn, startRow } = input.window;
  const snapshotAtom = useMemo(
    () =>
      makeSheetSnapshotAtom({
        workspaceId: input.workspaceId,
        sheetId: input.sheetId,
        ...spreadsheetIdField(spreadsheetId),
        window: { startRow, startColumn, rowCount, columnCount },
        readPolicy: input.readPolicy ?? "cached",
        refreshKey: input.refreshKey ?? 0,
      }),
    [
      columnCount,
      input.readPolicy,
      input.refreshKey,
      input.sheetId,
      input.workspaceId,
      rowCount,
      startColumn,
      startRow,
      spreadsheetId,
    ],
  );
  // Commit the metadata subscription while dependent windows load. Suspending
  // here can evict the idle metadata atom before a slow window completes.
  const result = useAtomValue(snapshotAtom);
  // Never display an earlier success while permissions are being revalidated.
  return usePreviewLifetime(result.waiting ? AsyncResult.initial(true) : result);
};
