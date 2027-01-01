import { Effect } from "effect";
import { allowed } from "./target";

export const contextOptions = () => ({
  permissions: ["local-fonts"],
  serviceWorkers: "block" as const,
});
type Response = {
  status: () => number;
  headersArray: () => ReadonlyArray<{ name: string; value: string }>;
  dispose: () => Promise<void>;
};
type Route<R extends Response> = {
  request: () => {
    url: () => string;
    isNavigationRequest: () => boolean;
    frame: () => { parentFrame: () => unknown };
  };
  fetch: (options: { url: string; maxRedirects: number; timeout: number }) => Promise<R>;
  abort: () => Promise<void>;
  continue: () => Promise<void>;
  fulfill: (options: { response: R }) => Promise<void>;
};
const refused = () => new Error("Unverified screenshot navigation");
const safeLocation = (value: string) => {
  const path = value.split("?")[0] ?? "";
  return (
    !/[\\#,\s\p{Cc}]/u.test(value) &&
    !path.startsWith("//") &&
    !path.includes("%") &&
    !path.split("/").includes("..") &&
    (!path.includes(":") || path.startsWith("https://docs.google.com/"))
  );
};
const redirect = (response: Response, current: string) => {
  const locations = response.headersArray().filter((h) => h.name.toLowerCase() === "location");
  const value = locations[0]?.value;
  if (locations.length !== 1 || !value || !safeLocation(value)) throw refused();
  const resolved = new URL(value, current);
  return resolved.href;
};
const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: refused });
const step = <R extends Response>(
  route: Route<R>,
  url: string,
  timeout: number,
  deadline: number,
) =>
  Effect.acquireUseRelease(
    attempt(() => route.fetch({ url, maxRedirects: 0, timeout })),
    (response) =>
      Effect.gen(function* () {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return yield* Effect.fail(refused());
        const status = response.status();
        if ([301, 302, 303, 307, 308].includes(status))
          return yield* Effect.try({ try: () => redirect(response, url), catch: refused });
        if (!Number.isInteger(status) || status < 200 || status >= 300)
          return yield* Effect.fail(refused());
        yield* attempt(() => route.fulfill({ response })).pipe(Effect.timeout(remaining));
        return undefined;
      }),
    (response) => attempt(() => response.dispose()).pipe(Effect.timeout("5 seconds"), Effect.orDie),
  );
// A single deadline covers all redirects. Native fetch is bounded and acquired
// under the release mask so a late response still gets disposed on cancellation.
export const verifiedRoute = <R extends Response>(route: Route<R>, id: string, deadline: number) =>
  Effect.gen(function* () {
    const request = route.request();
    if (!request.isNavigationRequest() || request.frame().parentFrame() != null)
      return yield* attempt(() => route.continue());
    const seen = new Set<string>();
    let url: string | undefined = request.url();
    while (url !== undefined) {
      const timeout = Math.floor(deadline - performance.now());
      if (timeout <= 0 || seen.size > 20 || seen.has(url) || !allowed(id, url))
        return yield* Effect.fail(refused());
      seen.add(url);
      url = yield* step(route, url, timeout, deadline);
    }
  }).pipe(
    Effect.onError(() =>
      attempt(() => route.abort()).pipe(Effect.timeout("5 seconds"), Effect.ignore),
    ),
  );

export const routeScreenshotRequest = <R extends Response>(
  route: Route<R>,
  id: string,
  deadline: number,
) => verifiedRoute(route, id, deadline).pipe(Effect.ignoreCause);
