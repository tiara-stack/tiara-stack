// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Effect, Option } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { SheetConnect } from "./SheetConnect";

const base = new URL("https://workflow.example.org");
vi.mock("@effect/atom-react", () => ({ useAtomSuspense: () => ({ value: base }) }));
vi.mock("#/lib/configAtoms", () => ({ sheetWorkflowsBaseUrlAtom: {} }));
vi.mock("#/lib/oauth", () => ({
  ensureSheetWebOAuthAccessToken: () => Effect.succeed(Option.some("simulated")),
}));
const first = "123e4567-e89b-42d3-a456-426614174000";
const second = "123e4567-e89b-42d3-a456-426614174001";
const open = (ticket: string) =>
  act(() => {
    window.history.replaceState(null, "", "#" + ticket);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
const load = async () => {
  const script = document.querySelector('script[src*="accounts.google.com"]');
  if (!script) throw new Error("missing consent script");
  fireEvent.load(script);
  return screen.findByText("Verify with Google");
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const begin = { state: first, clientId: "simulated" };
const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(begin));
const setup = () => {
  const callbacks: Array<(response: { code: string }) => void> = [];
  vi.stubGlobal("google", {
    accounts: {
      oauth2: {
        initCodeClient: (options: { callback: (response: { code: string }) => void }) => ({
          requestCode: () => callbacks.push(options.callback),
        }),
      },
    },
  });
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  open(first);
  render(<SheetConnect />);
  return { fetch, callbacks };
};
it("resets on fragment navigation and ignores the previous popup callback", async () => {
  const { fetch, callbacks } = setup();
  fireEvent.click(await load());
  open(second);
  await load();
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => callbacks[0]?.({ code: "stale" }));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Verify with Google").hasAttribute("disabled")).toBe(false);
});
it("clears private details only when the ticket changes", async () => {
  const { fetch, callbacks } = setup();
  fireEvent.click(await load());
  fetch.mockResolvedValueOnce(
    Response.json({
      spreadsheetId: "sheet",
      title: "Private title",
      tabNames: ["Roster"],
      verifiedAt: "now",
    }),
  );
  await act(async () => callbacks[0]?.({ code: "simulated" }));
  await screen.findByText("Private title");
  open(first);
  expect(screen.queryByText("Private title")).not.toBeNull();
  open(second);
  expect(screen.queryByText("Private title")).toBeNull();
});
it("waits for cancellation and reports staging in another tab", async () => {
  const { fetch } = setup();
  await load();
  fetch.mockResolvedValueOnce(Response.json({ cancelled: false }));
  fireEvent.click(screen.getByText("Cancel"));
  expect(screen.queryByText("Cancelled. Nothing was staged.")).toBeNull();
  await screen.findByText(/already staged/);
});

const showPreview = async () => {
  const { fetch, callbacks } = setup();
  fireEvent.click(await load());
  fetch.mockResolvedValueOnce(
    Response.json({
      spreadsheetId: "private-123456",
      title: "Tournament",
      tabNames: ["Players", "Scores"],
      verifiedAt: "2026-12-01T10:00:00Z",
    }),
  );
  await act(async () => callbacks[0]?.({ code: "preview-code" }));
  await screen.findByText("Tournament");
  return { fetch, callbacks };
};
it("shows tab names, verification time and the full ID on demand, then stages only after confirmation", async () => {
  const { fetch, callbacks } = await showPreview();
  expect(screen.getByText("Tabs · Players, Scores")).toBeTruthy();
  expect(screen.getByText("Verified 2026-12-01T10:00:00Z")).toBeTruthy();
  const summary = screen.getByText("ID ending in 123456");
  const details = summary.closest("details");
  expect(details?.open).toBe(false);
  fireEvent.click(summary);
  expect(details?.open).toBe(true);
  expect(details?.textContent).toContain("private-123456");
  fireEvent.click(screen.getByText("Verify and stage draft"));
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockResolvedValueOnce(Response.json({ staged: true }));
  await act(async () => callbacks[1]?.({ code: "stage-code" }));
  await screen.findByText(/Incomplete setup staged.*Live is unchanged.*sheet status/);
  expect(screen.queryByText("Tournament")).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
});
it("confirms successful cancellation and clears the private preview", async () => {
  const { fetch } = await showPreview();
  fetch.mockResolvedValueOnce(Response.json({ cancelled: true }));
  fireEvent.click(screen.getByText("Cancel"));
  await screen.findByText("Cancelled. Nothing was staged.");
  expect(screen.queryByText("Tournament")).toBeNull();
});
it("explains retry without exposing a provider error", async () => {
  const { fetch, callbacks } = setup();
  fireEvent.click(await load());
  fetch.mockResolvedValueOnce(new Response("private provider details", { status: 403 }));
  await act(async () => callbacks[0]?.({ code: "preview-code" }));
  await screen.findByText(/Viewer access.*retry/);
  expect(screen.queryByText(/private provider details/)).toBeNull();
  expect(screen.queryByText("Verify and stage draft")).toBeNull();
});
it("removes previously disclosed details when access is revoked before staging", async () => {
  const { fetch, callbacks } = await showPreview();
  fireEvent.click(screen.getByText("Verify and stage draft"));
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await act(async () => callbacks[1]?.({ code: "stage-code" }));
  await screen.findByText(/Viewer access.*retry/);
  expect(document.body.textContent).not.toMatch(
    /Tournament|private-123456|Players|Scores|Incomplete setup staged/,
  );
});

it("explains preview-only access before Google consent and never offers a replacement write", async () => {
  const { fetch, callbacks } = setup();
  fetch.mockResolvedValueOnce(Response.json({ ...begin, previewOnly: true }));
  const button = await load();
  expect(screen.getByText(/Preview only.*mapping review/)).toBeTruthy();
  fireEvent.click(button);
  fetch.mockResolvedValueOnce(
    Response.json({
      title: "Other file",
      spreadsheetId: "new-file",
      tabNames: ["Roster"],
      verifiedAt: "now",
      previewOnly: true,
    }),
  );
  await act(async () => callbacks[0]?.({ code: "preview" }));
  await screen.findByText("Other file");
  expect(screen.queryByText(/Verify and stage/)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockResolvedValueOnce(Response.json({ cancelled: true }));
  fireEvent.click(screen.getByText("Cancel"));
  await screen.findByText("Cancelled. Nothing was staged.");
});

it("explicitly re-verifies an existing replacement draft without offering staging", async () => {
  const { fetch, callbacks } = setup();
  fetch.mockResolvedValueOnce(Response.json({ ...begin, previewOnly: true, recoverable: true }));
  const script = document.querySelector('script[src*="accounts.google.com"]');
  if (!script) throw new Error("missing consent script");
  fireEvent.load(script);
  fireEvent.click(await screen.findByText("Re-verify draft preview"));
  fetch.mockResolvedValueOnce(
    Response.json({
      title: "Pending event",
      spreadsheetId: "pending",
      tabNames: ["Roster"],
      verifiedAt: "now",
      previewOnly: true,
    }),
  );
  await act(async () => callbacks[0]?.({ code: "simulated" }));
  await screen.findByText(/Draft preview restored for your account/);
  expect(screen.queryByText(/Verify and stage/)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(2);
});

type ExpectedReviewRequest =
  | { ticket: string; action: "preview" }
  | { ticket: string; action: "replace" | "approve"; fingerprint: string; approved: number };

const stageReplacement = async () => {
  const { fetch, callbacks } = setup();
  const info = {
    title: "Tournament",
    spreadsheetId: "new-123456",
    tabNames: ["Roster"],
    verifiedAt: "now",
    previewOnly: true,
  };
  const review = {
    liveId: "old-123456",
    pendingId: "pending",
    fingerprint: "digest",
    approved: 0,
    total: 2,
    staged: false,
    path: "users.userIds",
    liveRange: "tab 7!A1:A4",
    proposed: "Roster!A1:A4",
    repair: false,
  };
  fetch.mockResolvedValueOnce(Response.json({ ...begin, previewOnly: true }));
  fireEvent.click(await load());
  const respond = async (index: number, expected: ExpectedReviewRequest, value: object) => {
    const before = fetch.mock.calls.length;
    fetch.mockResolvedValueOnce(Response.json({ ...info, review: { ...review, ...value } }));
    await act(async () => callbacks[index]?.({ code: "simulated" }));
    // The consent request precedes the optional refresh of the Google state.
    const call = fetch.mock.calls[before];
    if (!call) throw new Error("Missing consent request");
    const request = new Request(...call);
    expect(request.method).toBe("POST");
    expect(request.url).toBe("https://workflow.example.org/sheet-connect");
    expect(await request.json()).toStrictEqual({
      ...expected,
      state: begin.state,
      code: "simulated",
    });
  };
  await respond(0, { ticket: first, action: "preview" }, {});
  await screen.findByText("Live ID · old-123456");
  expect(screen.getByText("Pending ID · pending")).toBeTruthy();
  expect(screen.getByText("Replacement ID · new-123456")).toBeTruthy();
  fireEvent.click(screen.getByText("Stage replacement"));
  const staged = { staged: true, pendingId: info.spreadsheetId };
  await respond(
    1,
    { ticket: first, action: "replace", fingerprint: "digest", approved: 0 },
    staged,
  );
  await screen.findByText("Pending ID · new-123456");
  expect(screen.queryByText("Pending ID · pending")).toBeNull();
  expect(screen.getByText("0 of 2 approved")).toBeTruthy();
  return { respond, staged, fetch };
};

it("stops a staged review without claiming that the pending draft was discarded", async () => {
  const { fetch } = await stageReplacement();
  fetch.mockResolvedValueOnce(Response.json({ cancelled: true }));
  fireEvent.click(screen.getByText("Cancel"));
  await screen.findByText("Review stopped. The pending draft remains. Live is unchanged.");
  expect(screen.queryByText(/Approve users/)).toBeNull();
  expect(screen.queryByText(/new-123456/)).toBeNull();
});

it("requires repair, then reviews the corrected mappings from a new private link", async () => {
  const { respond, staged, fetch } = await stageReplacement();
  fireEvent.click(screen.getByText("Approve users.userIds"));
  await respond(
    2,
    { ticket: first, action: "approve", fingerprint: "digest", approved: 0 },
    { ...staged, approved: 1, path: "users.userSheetNames", repair: true },
  );
  await screen.findByText("1 of 2 approved");
  expect(screen.queryByText(/^Approve /)).toBeNull();
  expect(screen.getByText(/Repair this range/)).toBeTruthy();

  // Saving the corrected draft invalidates the old ticket and both approvals.
  open(second);
  fetch.mockResolvedValueOnce(Response.json({ ...begin, previewOnly: true, recoverable: true }));
  const script = document.querySelector('script[src*="accounts.google.com"]');
  if (!script) throw new Error("missing consent script");
  fireEvent.load(script);
  fireEvent.click(await screen.findByText("Review replacement"));
  const corrected = { pendingId: staged.pendingId, fingerprint: "corrected" };
  await respond(3, { ticket: second, action: "preview" }, corrected);
  await screen.findByText("0 of 2 approved");
  fireEvent.click(screen.getByText("Stage replacement"));
  await respond(
    4,
    { ticket: second, action: "replace", fingerprint: "corrected", approved: 0 },
    { ...corrected, staged: true },
  );
  fireEvent.click(await screen.findByText("Approve users.userIds"));
  await respond(
    5,
    { ticket: second, action: "approve", fingerprint: "corrected", approved: 0 },
    {
      ...corrected,
      staged: true,
      approved: 1,
      path: "users.userSheetNames",
      proposed: "Roster!B1:B4",
    },
  );
  await screen.findByText("Proposed · Roster!B1:B4");
  fireEvent.click(screen.getByText("Approve users.userSheetNames"));
  await respond(
    6,
    { ticket: second, action: "approve", fingerprint: "corrected", approved: 1 },
    { ...corrected, staged: true, approved: 2, path: "" },
  );
  await screen.findByText("2 of 2 approved");
  expect(screen.getByText(/All ranges approved.*sheet check.*Live is unchanged/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("requests Google consent for just the mapping selected in Discord", async () => {
  const { fetch, callbacks } = setup();
  const review = {
    liveId: "old",
    pendingId: "new",
    fingerprint: "same-title",
    approved: 0,
    total: 2,
    staged: true,
    path: "users.userIds",
    liveRange: "tab 7!A1:A4",
    proposed: "Roster!A1:A4",
    repair: false,
  };
  fetch.mockResolvedValueOnce(
    Response.json({ ...begin, previewOnly: true, chat: { action: "approve", review } }),
  );
  const script = document.querySelector('script[src*="accounts.google.com"]');
  if (!script) throw new Error("missing consent script");
  fireEvent.load(script);
  fireEvent.click(await screen.findByText("Authorize the Discord request with Google"));
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockResolvedValueOnce(
    Response.json({
      title: "Tournament",
      spreadsheetId: "new",
      tabNames: ["Roster"],
      verifiedAt: "now",
      previewOnly: true,
      review: { ...review, approved: 1, path: "users.userSheetNames" },
    }),
  );
  await act(async () => callbacks[0]?.({ code: "simulated" }));
  expect(await screen.findByText("1 of 2 approved")).toBeTruthy();
  expect(screen.queryByText(/^Approve /)).toBeNull();
  const request = fetch.mock.calls[1];
  if (!request) throw new Error("Missing consent request");
  expect(await new Request(...request).json()).toMatchObject({
    ticket: first,
    action: "approve",
    fingerprint: "same-title",
    approved: 0,
    state: first,
  });
});
