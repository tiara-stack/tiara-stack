import { CleanupUnproved, type Launch } from "./browserCleanup";
import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { capturePreviewScreenshot } from "./previewCapture";
import { embedUrl } from "./target";

const invocation = "27326d65-56cf-419e-8f8c-5e0802e8ec0c";
const target = { spreadsheetId: "sheet_a", url: embedUrl("sheet_a", 42, "B2:D4") };
const token = {
  tokenType: "Bearer",
  scope: "workflow.enqueue",
  expiresAt: 1000,
  expiresIn: 1000,
  accessToken: Redacted.make("synthetic-private"),
};
const completed = new Uint8Array([1]);
const resources =
  <E>(
    capture: (actual: typeof target) => Effect.Effect<Uint8Array, E>,
    contextClose: () => Effect.Effect<void, unknown> = () => Effect.void,
    browserClose: () => Effect.Effect<void, unknown> = () => Effect.void,
  ) =>
  () =>
    Effect.succeed({
      newContext: () => Effect.succeed({ route: () => Effect.void, capture, close: contextClose }),
      close: browserClose,
    });
const fixture = () => {
  const events: string[] = [];
  const bodies: unknown[] = [];
  const host = {
    controller: "https://controller.invalid/nested",
    credential: () => Effect.succeed(token),
    launch: resources((actual: typeof target) =>
      Effect.sync(() => {
        events.push("capture");
        expect(actual).toEqual(target);
        return completed;
      }),
    ),
    http: HttpClient.make((request) =>
      Effect.gen(function* () {
        expect(request.method).toBe("POST");
        expect(request.headers.authorization === "Bearer synthetic-private").toBe(true);
        expect(
          request.url.startsWith("https://controller.invalid/_internal/preview/v1/target/work/"),
        ).toBe(true);
        const op = request.url.split("/").at(-1) ?? "";
        events.push(op);
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("missing request");
        bodies.push(JSON.parse(new TextDecoder().decode(request.body.body)));
        return HttpClientResponse.fromWeb(request, respond(op));
      }),
    ),
  };

  const success = (op: string) =>
    op === "admit"
      ? Response.json({ target: "logical-slot" }, { status: 202 })
      : Response.json({ [op === "settle" ? "settled" : "quarantined"]: true });
  let respond = success;
  return {
    host,
    events,
    bodies,
    reply: (fn: typeof respond) => {
      respond = fn;
    },
    success,
    run: () => capturePreviewScreenshot(host, invocation, target),
  };
};
it.effect("pins legacy and fresh identities and gives each execution its own attempt", () =>
  Effect.gen(function* () {
    for (const original of [{ url: target.url }, { ...target }]) {
      const f = fixture();
      const operation = capturePreviewScreenshot(f.host, invocation, original);
      original.url = "https://invalid.invalid/";
      f.host.controller = "https://other.invalid";
      yield* operation;
      yield* operation;
      expect(f.events).toEqual(["admit", "capture", "settle", "admit", "capture", "settle"]);
      for (const index of [0, 2]) {
        expect(f.bodies[index]).toEqual({
          consumer: "browser-navigation",
          kind: "spreadsheet",
          mode: "read",
          resourceId: "sheet_a",
          workId: "screenshot:" + invocation,
          admissionAttemptId: expect.any(String),
        });
        expect(f.bodies[index]).toMatchObject(f.bodies[index + 1] ?? {});
      }
      expect(f.bodies[1]).not.toEqual(f.bodies[3]);
    }
  }),
);
it.effect("refuses invalid inputs and unusable credentials without a request", () =>
  Effect.gen(function* () {
    const f = fixture();
    for (const bad of [null, { ...target, spreadsheetId: "other" }, { url: target.url + "#" }])
      expect(yield* Effect.isFailure(capturePreviewScreenshot(f.host, invocation, bad))).toBe(true);
    for (const controller of [
      "",
      "https://",
      "http://controller.invalid",
      "https://user@controller.invalid",
      "https://controller.invalid/?",
      "https://controller.invalid/#",
    ])
      expect(
        yield* Effect.isFailure(
          capturePreviewScreenshot({ ...f.host, controller }, invocation, target),
        ),
      ).toBe(true);
    for (const patch of [
      { scope: "other" },
      { tokenType: "Basic" },
      { expiresAt: 0 },
      { accessToken: Redacted.make(" ") },
      { expiresIn: 0 },
    ])
      expect(
        yield* Effect.isFailure(
          capturePreviewScreenshot(
            { ...f.host, credential: () => Effect.succeed({ ...token, ...patch }) },
            invocation,
            target,
          ),
        ),
      ).toBe(true);
    expect(f.events).toEqual([]);
  }),
);
it.effect("requires exact admission and settlement acknowledgements", () =>
  Effect.gen(function* () {
    for (const op of ["admit", "settle"]) {
      for (const bad of [
        () => new Response("private-body", { status: op === "admit" ? 202 : 200 }),
        () => Response.json({ quarantined: true }, { status: op === "admit" ? 202 : 200 }),
        () =>
          Response.json({ target: "slot", settled: true }, { status: op === "admit" ? 202 : 200 }),
        () => Response.json({ target: "slot", settled: true }, { status: 201 }),
      ]) {
        const f = fixture();
        f.reply((k) => (k === op ? bad() : f.success(k)));
        const error = yield* Effect.flip(f.run());
        expect(Cause.pretty(Cause.fail(error))).not.toMatch(/private|sheet_a/);
        expect(f.events).toEqual(
          op === "admit" ? ["admit", "quarantine"] : ["admit", "capture", "settle", "quarantine"],
        );
        expect(f.bodies[0]).toMatchObject(f.bodies.at(-1) ?? {});
      }
    }
  }),
);
it.effect("holds cleanup uncertainty and preserves capture failure when quarantine fails", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.reply((op) => (op === "admit" ? f.success(op) : Response.json({ settled: true })));
    const original = new Error("capture failed");
    expect(
      yield* Effect.flip(
        capturePreviewScreenshot(
          { ...f.host, launch: resources(() => Effect.fail(original)) },
          invocation,
          target,
        ),
      ),
    ).toBe(original);
    const missing = Object.assign({}, completed);
    Object.assign(missing, { cleanupConfirmed: false });
    expect(
      yield* Effect.isFailure(
        capturePreviewScreenshot(
          {
            ...f.host,
            launch: resources(
              () => Effect.succeed(missing),
              () => Effect.die("close failed"),
            ),
          },
          invocation,
          target,
        ),
      ),
    ).toBe(true);
    expect(f.events).toEqual(["admit", "quarantine", "admit", "quarantine"]);
  }),
);
it.effect("quarantines interrupted capture without losing cancellation", () =>
  Effect.gen(function* () {
    const f = fixture();
    const entered = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      capturePreviewScreenshot(
        {
          ...f.host,
          launch: resources(() =>
            Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
          ),
        },
        invocation,
        target,
      ),
    );
    yield* Deferred.await(entered);
    fiber.interruptUnsafe();
    const exit = yield* Fiber.await(fiber);
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.events).toEqual(["admit", "quarantine"]);
  }),
);
it.effect("bounds credential and stalled response reads and detaches cancellation", () =>
  Effect.gen(function* () {
    for (const status of [403, 202]) {
      const f = fixture();
      let cancelled = 0;
      f.host.credential = () => Effect.delay(Effect.succeed(token), "4 seconds");
      f.reply((op) =>
        op === "admit"
          ? new Response(
              new ReadableStream({
                cancel() {
                  cancelled++;
                  return new Promise<void>(() => {});
                },
              }),
              { status },
            )
          : f.success(op),
      );
      const fiber = yield* Effect.forkChild(f.run());
      yield* TestClock.adjust("5 seconds");
      expect(cancelled).toBe(1);
      yield* TestClock.adjust("5 seconds");
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
      expect(f.events).toEqual(status === 403 ? ["admit"] : ["admit", "quarantine"]);
    }
  }),
);

it.effect("does not settle late capture or lose the primary failure to stalled quarantine", () =>
  Effect.gen(function* () {
    const f = fixture();
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const capture = () =>
      Effect.uninterruptible(
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(completed),
        ),
      );
    const fiber = yield* Effect.forkChild(
      capturePreviewScreenshot({ ...f.host, launch: resources(capture) }, invocation, target),
    );
    yield* Deferred.await(entered);
    yield* TestClock.adjust("120 seconds");
    yield* Deferred.succeed(release, undefined);
    expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    expect(f.events).toEqual(["admit", "quarantine"]);
    const g = fixture();
    let calls = 0;
    const original = new Error("cleanup");
    const blocked = yield* Deferred.make<void>();
    const stalled = yield* Effect.forkChild(
      capturePreviewScreenshot(
        {
          ...g.host,
          credential: () =>
            ++calls === 1
              ? Effect.succeed(token)
              : Deferred.succeed(blocked, undefined).pipe(Effect.andThen(Effect.never)),
          launch: resources(() => Effect.fail(original)),
        },
        invocation,
        target,
      ),
    );
    yield* Deferred.await(blocked);
    yield* TestClock.adjust("6 seconds");
    expect(Exit.isFailure(yield* Fiber.await(stalled))).toBe(true);
    expect(yield* Effect.flip(Fiber.join(stalled))).toBe(original);
    expect(calls).toBe(2);
  }),
);
it.effect("requires the right status even with a valid body and refuses credential timeouts", () =>
  Effect.gen(function* () {
    for (const op of ["admit", "settle"]) {
      const f = fixture();
      f.reply((k) =>
        k === op
          ? Response.json(op === "admit" ? { target: "logical" } : { settled: true }, {
              status: op === "admit" ? 200 : 202,
            })
          : f.success(k),
      );
      expect(yield* Effect.isFailure(f.run())).toBe(true);
      expect(f.events.at(-1)).toBe("quarantine");
    }
    const f = fixture();
    const fiber = yield* Effect.forkChild(
      capturePreviewScreenshot({ ...f.host, credential: () => Effect.never }, invocation, target),
    );
    yield* TestClock.adjust("5 seconds");
    expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    expect(f.events).toEqual([]);
  }),
);

it.effect("holds interrupted admission and settlement using the same attempt", () =>
  Effect.gen(function* () {
    for (const op of ["admit", "settle"]) {
      const f = fixture();
      const entered = yield* Deferred.make<void>();
      let cancelled = 0;
      f.reply((key) =>
        key === op
          ? new Response(
              new ReadableStream({
                pull() {
                  Deferred.doneUnsafe(entered, Exit.succeed(undefined));
                  return new Promise<void>(() => {});
                },
                cancel() {
                  cancelled++;
                },
              }),
              { status: op === "admit" ? 202 : 200 },
            )
          : f.success(key),
      );
      const fiber = yield* Effect.forkChild(f.run());
      yield* Deferred.await(entered);
      fiber.interruptUnsafe();
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(f.events).toEqual(
        op === "admit" ? ["admit", "quarantine"] : ["admit", "capture", "settle", "quarantine"],
      );
      expect(f.bodies[0]).toMatchObject(f.bodies.at(-1) ?? {});
      expect(cancelled).toBe(1);
    }
  }),
);

it.effect(
  "requires both closes in order even when ordinary capture would warn and return bytes",
  () =>
    Effect.gen(function* () {
      for (const fault of ["none", "context", "browser", "stall", "primary"]) {
        const f = fixture();
        const original = new Error("primary");
        const closing = yield* Deferred.make<void>();
        const close = (name: string) => () =>
          Effect.suspend(() => {
            f.events.push(name);
            if (fault === "stall" && name === "context")
              return Deferred.succeed(closing, undefined).pipe(Effect.andThen(Effect.never));
            if (fault === name || fault === "primary") return Effect.fail("private-close");
            return Effect.void;
          });
        const launch = resources(
          () => (fault === "primary" ? Effect.fail(original) : Effect.succeed(completed)),
          close("context"),
          close("browser"),
        );
        const fiber = yield* Effect.forkChild(
          capturePreviewScreenshot({ ...f.host, launch }, invocation, target),
        );
        if (fault === "stall") {
          yield* Deferred.await(closing);
          yield* TestClock.adjust("6 seconds");
        }
        const exit = yield* Fiber.await(fiber);
        expect(f.events).toEqual([
          "admit",
          "context",
          "browser",
          fault === "none" ? "settle" : "quarantine",
        ]);
        expect(Exit.isSuccess(exit)).toBe(fault === "none");
        if (fault !== "none" && fault !== "primary")
          expect(yield* Effect.flip(Fiber.join(fiber))).toBeInstanceOf(CleanupUnproved);
        if (fault === "primary") expect(yield* Effect.flip(Fiber.join(fiber))).toBe(original);
        expect(JSON.stringify(f.bodies)).not.toContain("private-close");
      }
    }),
);

it.effect("closes late acquisitions without using them or settling", () =>
  Effect.gen(function* () {
    for (const late of ["launch", "context", "failure"]) {
      const f = fixture();
      const ready = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      const delay = Deferred.succeed(ready, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const close = (name: string) => () =>
        Effect.sync(() => {
          f.events.push(name);
        }).pipe(
          Effect.andThen(name === late ? Deferred.succeed(closed, undefined) : Effect.void),
          Effect.asVoid,
        );
      const context = {
        route: () => Effect.die("unexpected route"),
        capture: () => Effect.die("unexpected capture"),
        close: close("context"),
      };
      const browser = {
        newContext: () =>
          late === "failure" ? Effect.fail("context") : delay.pipe(Effect.as(context)),
        close: close("launch"),
      };
      const launch = () =>
        late === "launch" ? delay.pipe(Effect.as(browser)) : Effect.succeed(browser);
      const fiber = yield* Effect.forkChild(
        capturePreviewScreenshot({ ...f.host, launch }, invocation, target),
      );
      if (late !== "failure") {
        yield* Deferred.await(ready);
        yield* TestClock.adjust("31 seconds");
      }
      expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
      expect(f.events).toEqual(
        late === "launch" ? ["admit", "quarantine"] : ["admit", "launch", "quarantine"],
      );
      yield* Deferred.succeed(release, undefined);
      if (late !== "failure") {
        yield* Deferred.await(closed);
        expect(f.events.at(-1)).toBe(late);
      }
    }
  }),
);

it.effect("quarantines a rejected redirect even if the page returns bytes", () =>
  Effect.gen(function* () {
    const f = fixture();
    const launch: Launch<never> = () =>
      Effect.succeed({
        close: () => Effect.void,
        newContext: () =>
          Effect.succeed({
            close: () => Effect.void,
            route: (_, handle) =>
              Effect.promise(() =>
                handle({
                  request: () => ({
                    url: () => target.url,
                    isNavigationRequest: () => true,
                    frame: () => ({ parentFrame: () => null }),
                  }),
                  fetch: () =>
                    Promise.resolve({
                      status: () => 302,
                      headersArray: () => [{ name: "location", value: "https://other.invalid/" }],
                      dispose: () => Promise.resolve(),
                    }),
                  abort: () => {
                    f.events.push("abort");
                    return Promise.resolve();
                  },
                  continue: () => Promise.reject(new Error("unexpected continuation")),
                  fulfill: () => Promise.reject(new Error("unexpected fulfillment")),
                }),
              ),
            capture: () => Effect.succeed(completed),
          }),
      });
    expect(
      yield* Effect.isFailure(capturePreviewScreenshot({ ...f.host, launch }, invocation, target)),
    ).toBe(true);
    expect(f.events).toEqual(["admit", "abort", "quarantine"]);
  }),
);
