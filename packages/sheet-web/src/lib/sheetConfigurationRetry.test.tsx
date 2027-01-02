// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AsyncResult } from "effect/unstable/reactivity";
import { afterEach, expect, it, vi } from "vitest";
import type { SheetConfigurationRevision } from "sheet-domain";
import type { SheetConfigurationSaveDraftInput } from "sheet-workflow-contracts";
import type { SheetConfigurationState } from "./sheetConfiguration";
import { Route } from "../routes/_authenticated/dashboard/guilds/$guildId.settings.sheet";

const services = vi.hoisted(() => ({
  state: vi.fn<() => SheetConfigurationState>(),
  manage: vi.fn(() => true),
  save: vi.fn<(input: SheetConfigurationSaveDraftInput) => Promise<SheetConfigurationState>>(),
  revision: vi.fn(),
  history: vi.fn<() => readonly SheetConfigurationRevision[]>(() => []),
  rollback: vi.fn(),
  activate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useParams: () => ({ guildId: "workspace-1" }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
  Link: () => null,
  useBlocker: () => ({ status: "idle" }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomRefresh: () => vi.fn() }));
vi.mock("#/lib/atomRegistry", () => ({}));
vi.mock("#/lib/sheetSnapshot", () => ({}));
vi.mock("#/lib/useActiveSheetRevision", () => ({ useActiveSheetRevision: () => undefined }));
vi.mock("#/lib/guildConfig", () => ({
  useGuildPermissionsResult: () => AsyncResult.success({}),
  guildPermissionsAtom: vi.fn(),
  permissionsFromResult: vi.fn(),
  guildCapabilities: () => ({ canManage: services.manage() }),
}));
vi.mock("#/lib/sheetConfiguration", () => ({
  useSheetConfigurationResult: () => AsyncResult.success(services.state()),
  useSheetConfigurationRevisionsResult: () => AsyncResult.success(services.history()),
  useRefreshSheetConfiguration: vi.fn(),
  useRefreshSheetConfigurationRevisions: vi.fn(),
  useSaveSheetConfigurationDraft: () => services.save,
  useSaveSheetConfigurationRevision: () => services.revision,
  useActivateSheetConfiguration: () => services.activate,
  useImportLegacyConfiguration: vi.fn(),
  useDiscardSheetConfigurationDraft: vi.fn(),
  useRollbackSheetConfiguration: () => services.rollback,
  usePreviewSheetConfigurationScheduleTimeReference: vi.fn(),
  useApplySheetConfigurationScheduleTimeReference: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const Editor = Route.options.component!;
const providerError = {
  code: "ProviderRejected",
  severity: "error",
  path: "spreadsheetId",
  message: "Check sharing and retry.",
} as const;
const retry = { name: "Retry verification" };
const review = { name: "Review activation before making the draft live" };

const missingTab = {
  ...providerError,
  code: "SheetMissing",
  path: "users.userIds",
  message: "Missing tab",
} as const;
const smallGrid = {
  ...providerError,
  code: "SheetOutOfBounds",
  path: "users.userIds",
  message: "Range outside grid",
} as const;

const setup = (bindingError: SheetConfigurationState["diagnostics"][number] = providerError) => {
  let state: SheetConfigurationState = {
    workspaceId: "workspace-1",
    draftVersion: 3,
    source: { kind: "owned", revisionId: null },
    legacyBinding: null,
    activeRevisionId: null,
    baseRevisionId: null,
    baselineDigest: null,
    configuration: null,
    diagnostics: [],
    updatedAtEpochMs: 1,
  };
  let bindingFailed = true;
  services.state.mockImplementation(() => state);
  services.save.mockImplementation(async (input) => {
    if (input.expectedDraftVersion !== state.draftVersion)
      throw new Error("Draft version conflict");
    state = {
      ...state,
      configuration: input.configuration,
      draftVersion: state.draftVersion + 1,
      diagnostics: bindingFailed ? [...input.diagnostics, bindingError] : input.diagnostics,
    };
    return state;
  });
  const view = render(<Editor />);
  const submit = async (name: string) => {
    const version = state.draftVersion;
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => expect(state.draftVersion).toBe(version + 1));
    view.rerender(<Editor />);
  };
  fireEvent.change(screen.getByLabelText("Spreadsheet ID"), { target: { value: "test-sheet" } });
  fireEvent.click(screen.getByRole("button", { name: "CREATE DRAFT" }));
  return {
    submit,
    view,
    recover: () => {
      bindingFailed = false;
    },
    advanceVersion: (changes: Partial<SheetConfigurationState> = {}) => {
      state = { ...state, ...changes, draftVersion: state.draftVersion + 1 };
    },
  };
};

for (const [bindingError, guidance] of [
  [providerError, "Check Google Sheets sharing"],
  [missingTab, "Restore the original tab"],
  [smallGrid, "Expand the grid"],
] as const) {
  it(
    "rechecks the unchanged draft after " + bindingError.code + " without publishing",
    async () => {
      const { submit, recover } = setup(bindingError);
      await submit("Save draft");
      expect(screen.getByText(bindingError.message)).toBeDefined();
      expect(screen.getByText(new RegExp(guidance))).toBeDefined();
      expect(screen.getByRole("button", review).hasAttribute("disabled")).toBe(true);
      await submit(retry.name);
      expect(screen.getByText(bindingError.message)).toBeDefined();
      expect(screen.getByText(new RegExp(guidance))).toBeDefined();
      expect(screen.getByRole("button", review).hasAttribute("disabled")).toBe(true);
      recover();
      await submit(retry.name);
      expect(screen.queryByText(bindingError.message)).toBeNull();
      expect(screen.queryByText(new RegExp(guidance))).toBeNull();
      expect(screen.getByText(/Saved draft · review activation/)).toBeDefined();
      expect(screen.queryByRole("button", retry)).toBeNull();
      expect(screen.getByRole("button", review).hasAttribute("disabled")).toBe(false);
      const inputs = services.save.mock.calls.map(([input]) => input);
      expect(inputs.map((input) => input.expectedDraftVersion)).toEqual([3, 4, 5]);
      for (const input of inputs) expect(input.configuration).toEqual(inputs[0]?.configuration);
      expect(services.revision).not.toHaveBeenCalled();
      expect(services.activate).not.toHaveBeenCalled();
    },
  );
}
it("keeps local errors blocking activation when provider verification recovers", async () => {
  const { submit, recover, view, advanceVersion } = setup();
  await submit("Save draft");
  const saved = services.state();
  const configuration = saved.configuration!;
  const invalid = {
    ...configuration,
    users: { ...configuration.users, userIds: { ...configuration.users.userIds, endColumn: 1 } },
  };
  advanceVersion({
    configuration: invalid,
    diagnostics: [
      providerError,
      {
        path: "users.userIds",
        code: "InvalidRange",
        severity: "error",
        message: "Invalid user range",
      },
    ],
  });
  view.rerender(<Editor />);
  recover();
  expect(screen.getByText("Invalid user range")).toBeDefined();
  await submit(retry.name);
  expect(screen.queryByText(providerError.message)).toBeNull();
  expect(screen.getByText(/non-empty half-open rectangle/)).toBeDefined();
  expect(screen.getByText(/Resolve the remaining configuration errors/)).toBeDefined();
  expect(screen.queryByRole("button", retry)).toBeNull();
  expect(screen.getByRole("button", review).hasAttribute("disabled")).toBe(true);
});

it("preserves pending input and hides private controls on access loss", async () => {
  const { submit, view } = setup(missingTab);
  await submit("Save draft");
  const input = screen.getByLabelText(/Event start \(UTC\)/);
  fireEvent.change(input, { target: { value: "" } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(screen.queryByRole("button", retry)).toBeNull();
  expect(screen.queryByRole("button", review)).toBeNull();
  services.manage.mockReturnValue(false);
  view.rerender(<Editor />);
  expect(screen.getByText(/Manage Server permission is required/)).toBeDefined();
  expect(screen.queryByText(missingTab.message)).toBeNull();
  expect(services.save).toHaveBeenCalledTimes(1);
});

it("keeps a stale retry blocked without overwriting a newer draft", async () => {
  const { submit, advanceVersion } = setup(smallGrid);
  await submit("Save draft");
  advanceVersion();
  fireEvent.click(screen.getByRole("button", retry));
  expect(await screen.findByText("Draft version conflict")).toBeDefined();
  expect(screen.getByRole("button", review).hasAttribute("disabled")).toBe(true);
  expect(services.save).toHaveBeenCalledTimes(2);
  expect(services.activate).not.toHaveBeenCalled();
});

it("restores a historical visibility rectangle by ID without republishing it", async () => {
  const { submit, recover, advanceVersion, view } = setup();
  recover();
  await submit("Save draft");
  const state = services.state();
  const range = { startRow: 7, endRow: "sheet-end" as const, startColumn: 2, endColumn: 4 };
  services.history.mockReturnValue([
    {
      workspaceId: state.workspaceId,
      revisionId: "history",
      createdAtEpochMs: 1,
      createdBy: "manager",
      configuration: {
        ...state.configuration!,
        schedules: [
          {
            entryId: "schedule",
            channel: "main",
            day: 1,
            sheetId: 0,
            hourRange: range,
            breakRange: "auto",
            encoding: "none",
            fillRange: range,
            overfillRange: range,
            standbyRange: range,
            visibleCell: range,
          },
        ],
      },
    },
  ]);
  advanceVersion({ activeRevisionId: "live", source: { kind: "owned", revisionId: "live" } });
  view.rerender(<Editor />);
  fireEvent.click(screen.getByRole("button", { name: "ROLL BACK" }));
  expect(services.rollback).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", { name: "ROLL BACK REVISION" }));
  await waitFor(() =>
    expect(services.rollback).toHaveBeenCalledWith({
      workspaceId: state.workspaceId,
      revisionId: "history",
      expectedDraftVersion: state.draftVersion + 1,
    }),
  );
  expect(services.revision).not.toHaveBeenCalled();
  expect(services.save).toHaveBeenCalledTimes(1);
});

it("allows review after external grid repair without another draft write", async () => {
  const { submit } = setup({
    ...providerError,
    code: "GridDimensionMismatch",
    path: "schedules[0].fillRange",
    message: "Expected 93 hour rows, got 92 fill rows.",
  });
  await submit("Save draft");
  fireEvent.click(screen.getByRole("button", review));
  expect(
    await screen.findByText("Grid dimensions will be checked again before activation"),
  ).toBeDefined();
  expect(screen.getByRole("button", { name: "ACTIVATE DRAFT" }).hasAttribute("disabled")).toBe(
    false,
  );
  expect(services.save).toHaveBeenCalledTimes(1);
  expect(services.revision).not.toHaveBeenCalled();
});
