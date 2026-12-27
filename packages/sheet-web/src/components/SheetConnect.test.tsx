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
const fetch = vi.fn(async () => Response.json(begin));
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
