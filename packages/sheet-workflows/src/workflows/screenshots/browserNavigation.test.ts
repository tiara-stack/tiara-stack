import { expect, it } from "@effect/vitest";
import { contextOptions, routeScreenshotRequest } from "./navigation";
import { Deferred, Effect, Fiber, Schema } from "effect";
import { ScreenshotRenderTargetSchema } from "./schema";
it("refuses a different spreadsheet and non-embed path", () => {
  for (const url of [
    "https://docs.google.com/spreadsheets/d/other/htmlembed",
    "https://docs.google.com/render",
  ])
    expect(Schema.is(ScreenshotRenderTargetSchema)({ spreadsheetId: "sheet", url })).toBe(false);
});
const base = "https://docs.google.com/spreadsheets/d/sheet/htmlembed";
const fixture = (locations: string[], initial = base, navigation = true) => {
  const events: string[] = [];
  const event = (name: string) => {
    events.push(name);
    return Promise.resolve();
  };
  const route = {
    request: () => ({
      isNavigationRequest: () => navigation,
      frame: () => ({ parentFrame: () => null }),
      url: () => initial,
    }),
    continue: () => event("continue"),
    abort: () => event("abort"),
    fetch: ({
      url,
      maxRedirects,
      timeout,
    }: {
      url: string;
      maxRedirects: number;
      timeout: number;
    }) => {
      expect(maxRedirects).toBe(0);
      expect(timeout).toBeGreaterThan(0);
      events.push(url);
      const location = locations.shift();
      return Promise.resolve({
        status: () => (location === undefined ? 200 : 302),
        headersArray: () => (location === undefined ? [] : [{ name: "Location", value: location }]),
        dispose: () => event("dispose"),
      });
    },
    fulfill: () => event("fulfill"),
  };
  return {
    events,
    route,
    run: () => routeScreenshotRequest(route, "sheet", performance.now() + 30000),
  };
};
it.effect("checks each hop before fetching and disposes every response", () =>
  Effect.gen(function* () {
    const f = fixture(["?gid=1", "/spreadsheets/d/sheet/htmlembed?gid=2"]);
    yield* f.run();
    expect(f.events).toEqual([
      base,
      "dispose",
      base + "?gid=1",
      "dispose",
      base + "?gid=2",
      "fulfill",
      "dispose",
    ]);
    for (const location of [
      "",
      base,
      "#fragment",
      "https://example.com/",
      "https://user@docs.google.com/spreadsheets/d/sheet/htmlembed",
      "/spreadsheets/d/other/htmlembed",
      "/edit",
      "?gid=1&gid=2",
      "?url=other",
      "/spreadsheets/d/other/../sheet/htmlembed",
      "//docs.google.com/spreadsheets/d/sheet/htmlembed",
      "https://[",
    ]) {
      const denied = fixture([location]);
      yield* denied.run();
      expect(denied.events).toEqual([base, "dispose", "abort"]);
    }
    const loop = fixture(Array.from({ length: 22 }, (_, i) => "?hop=" + i));
    yield* loop.run();
    expect(loop.events.filter((x) => x === "dispose")).toHaveLength(21);
    expect(loop.events.at(-1)).toBe("abort");
  }),
);
it.effect("blocks worker bypass, refuses unsafe navigation and allows ordinary assets", () =>
  Effect.gen(function* () {
    expect(contextOptions().serviceWorkers).toBe("block");
    const asset = fixture([], "https://fonts.gstatic.com/font", false);
    yield* asset.run();
    expect(asset.events).toEqual(["continue"]);
    const invalid = fixture([], base + "#");
    yield* invalid.run();
    expect(invalid.events).toEqual(["abort"]);
    const expired = fixture([]);
    yield* routeScreenshotRequest(expired.route, "sheet", performance.now());
    expect(expired.events).toEqual(["abort"]);
    for (const key of ["fetch", "fulfill", "dispose"]) {
      const f = fixture([]);
      const reject = () => Promise.reject(new Error("fixture"));
      const fetch = f.route.fetch;
      if (key === "dispose")
        f.route.fetch = async (options) => ({ ...(await fetch(options)), dispose: reject });
      else Object.assign(f.route, { [key]: reject });
      yield* f.run();
      expect(f.events.at(-1)).toBe("abort");
      if (key === "fulfill") expect(f.events).toContain("dispose");
    }
  }),
);
it.effect("disposes a response arriving during cancellation", () =>
  Effect.gen(function* () {
    const f = fixture([]);
    const entered = yield* Deferred.make<void>(),
      release = yield* Deferred.make<void>();
    const fetch = f.route.fetch;
    f.route.fetch = async (options) => {
      await Effect.runPromise(Deferred.succeed(entered, undefined));
      await Effect.runPromise(Deferred.await(release));
      return fetch(options);
    };
    const fiber = yield* Effect.forkChild(f.run());
    yield* Deferred.await(entered);
    fiber.interruptUnsafe();
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.await(fiber);
    expect(f.events).toContain("dispose");
    expect(f.events).not.toContain("fulfill");
  }),
);
it.effect("rejects missing or duplicated Location and disposes before abort", () =>
  Effect.gen(function* () {
    for (const fields of [
      [],
      [
        { name: "Location", value: "?gid=2" },
        { name: "location", value: "?gid=3" },
      ],
    ]) {
      const f = fixture(["?gid=2"]);
      const fetch = f.route.fetch;
      f.route.fetch = async (options) => ({
        ...(await fetch(options)),
        headersArray: () => fields,
      });
      yield* f.run();
      expect(f.events).toEqual([base, "dispose", "abort"]);
    }
  }),
);
