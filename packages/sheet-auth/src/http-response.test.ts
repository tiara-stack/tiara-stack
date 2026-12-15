import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Scheduler,
  Schema,
} from "effect";
import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import {
  Headers,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";
import {
  closeUnreadHttpClientResponseBody,
  closeUnreadHttpClientResponseBodyDetached,
  withCancellableHttpClientResponseJson,
} from "./http-response";

it.effect("treats an absent native response body as already closed", () =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get("https://controller.example.test/no-body");
    const response = HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));

    yield* closeUnreadHttpClientResponseBody(response);
  }),
);

it.effect("finalizes an unread body and propagates unrelated cleanup failures", () =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get("https://controller.example.test/cleanup");
    let successfulCancelCount = 0;
    const successfulBody = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new TextEncoder().encode("unread"));
        },
        pull: () => new Promise<void>(() => undefined),
        cancel() {
          successfulCancelCount += 1;
        },
      },
      { highWaterMark: 0 },
    );
    yield* closeUnreadHttpClientResponseBody(
      HttpClientResponse.fromWeb(request, new Response(successfulBody)),
    );
    expect(successfulCancelCount).toBe(1);

    const failedBody = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new TextEncoder().encode("unread"));
        },
        pull: () => new Promise<void>(() => undefined),
        cancel() {
          throw new Error("unrelated cleanup failure");
        },
      },
      { highWaterMark: 0 },
    );
    const failedCleanup = yield* Effect.exit(
      closeUnreadHttpClientResponseBody(
        HttpClientResponse.fromWeb(request, new Response(failedBody)),
      ),
    );
    expect(Exit.isFailure(failedCleanup)).toBe(true);
    if (Exit.isFailure(failedCleanup)) expect(Cause.hasDies(failedCleanup.cause)).toBe(true);
  }),
);

it.live(
  "lets an interrupted cleanup caller finish before a gated stream cancellation",
  () => {
    let signalCancelStarted: () => void = () => undefined;
    let releaseCancel: () => void = () => undefined;
    let signalCancelFinished: () => void = () => undefined;
    let cancelCount = 0;
    let cancellationFinished = false;
    const cancelStarted = new Promise<void>((resolve) => {
      signalCancelStarted = resolve;
    });
    const cancelFinished = new Promise<void>((resolve) => {
      signalCancelFinished = resolve;
    });
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          controller.enqueue(new TextEncoder().encode("unread"));
        },
        pull: () => new Promise<void>(() => undefined),
        cancel() {
          cancelCount += 1;
          signalCancelStarted();
          return cancelGate.then(() => {
            cancellationFinished = true;
            signalCancelFinished();
          });
        },
      },
      { highWaterMark: 0 },
    );
    const response = HttpClientResponse.fromWeb(
      HttpClientRequest.get("https://controller.example.test/interrupted-cleanup"),
      new Response(body),
    );

    return Effect.gen(function* () {
      const helperReturned = yield* Deferred.make<void>();
      const holdCaller = yield* Deferred.make<void>();
      const caller = closeUnreadHttpClientResponseBodyDetached(response).pipe(
        Effect.tap(() => Deferred.succeed(helperReturned, undefined)),
        Effect.andThen(Deferred.await(holdCaller)),
      );
      const callerFiber = yield* caller.pipe(Effect.forkChild);
      const cancellationStarted = yield* Effect.promise(() => cancelStarted).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      expect(Option.isSome(cancellationStarted)).toBe(true);
      const helperCompleted = yield* Deferred.await(helperReturned).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      expect(Option.isSome(helperCompleted)).toBe(true);
      expect(cancellationFinished).toBe(false);

      const interrupted = yield* Fiber.interrupt(callerFiber).pipe(
        Effect.timeoutOption(Duration.seconds(2)),
      );
      expect(Option.isSome(interrupted)).toBe(true);
      expect(cancellationFinished).toBe(false);
      expect(cancelCount).toBe(1);
    }).pipe(
      Effect.ensuring(Effect.sync(() => releaseCancel())),
      Effect.andThen(
        Effect.promise(() => cancelFinished).pipe(Effect.timeoutOption(Duration.seconds(2))),
      ),
      Effect.tap((cleanupFinished) =>
        Effect.sync(() => {
          expect(Option.isSome(cleanupFinished)).toBe(true);
          expect(cancellationFinished).toBe(true);
          expect(cancelCount).toBe(1);
        }),
      ),
    );
  },
  7_000,
);

it.effect("preserves the native Effect response contract while replacing JSON decoding", () =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get("https://controller.example.test/response");
    const native = HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify({ value: "accepted" }), {
        status: 201,
        headers: { "Content-Type": "application/json", "X-Controller": "preview" },
      }),
    );
    const response = withCancellableHttpClientResponseJson(native);

    expect(Object.getPrototypeOf(response)).toBe(Object.getPrototypeOf(native));
    expect(response[HttpClientResponse.TypeId]).toBe(HttpClientResponse.TypeId);
    expect(response.request).toBe(request);
    expect(response.status).toBe(201);
    expect(Option.getOrUndefined(Headers.get(response.headers, "x-controller"))).toBe("preview");
    expect(response.pipe((value) => value.status)).toBe(201);
    expect(response.stream).toBeDefined();
    expect(yield* HttpClientResponse.filterStatusOk(response)).toBe(response);

    const decoded = yield* HttpClientResponse.schemaBodyJson(
      Schema.Struct({ value: Schema.String }),
    )(response);
    expect(decoded).toEqual({ value: "accepted" });

    const decodedAgain = yield* HttpClientResponse.schemaBodyJson(
      Schema.Struct({ value: Schema.String }),
    )(response);
    expect(decodedAgain).toEqual({ value: "accepted" });
  }),
);

it.effect("shares one cancellable body cache across text, JSON, and arrayBuffer reads", () =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get("https://controller.example.test/mixed-body");
    const text = JSON.stringify({ value: "accepted" });
    const expectedBytes = [...new TextEncoder().encode(text)];
    for (const order of ["json-first", "text-first", "arrayBuffer-first"] as const) {
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
      const response = withCancellableHttpClientResponseJson(
        HttpClientResponse.fromWeb(request, new Response(body)),
      );
      if (order === "json-first") {
        expect(yield* response.json).toEqual({ value: "accepted" });
        expect(yield* response.text).toBe(text);
        expect([...new Uint8Array(yield* response.arrayBuffer)]).toEqual(expectedBytes);
      } else if (order === "text-first") {
        expect(yield* response.text).toBe(text);
        expect(yield* response.json).toEqual({ value: "accepted" });
        expect([...new Uint8Array(yield* response.arrayBuffer)]).toEqual(expectedBytes);
      } else {
        expect([...new Uint8Array(yield* response.arrayBuffer)]).toEqual(expectedBytes);
        expect(yield* response.text).toBe(text);
        expect(yield* response.json).toEqual({ value: "accepted" });
      }
      expect(yield* response.text).toBe(text);
      expect(yield* response.json).toEqual({ value: "accepted" });
      expect([...new Uint8Array(yield* response.arrayBuffer)]).toEqual(expectedBytes);
      expect(pulls).toBe(1);
    }
  }),
);

it.effect("preserves the native empty-body text and JSON accessors", () =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get("https://controller.example.test/empty-body");
    const response = withCancellableHttpClientResponseJson(
      HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
    );

    expect(yield* response.text).toBe("");
    expect(yield* response.json).toBeNull();
    expect(yield* response.text).toBe("");
  }),
);

it.effect("keeps a body-read failure typed when the stream cancel finalizer rejects", () =>
  Effect.gen(function* () {
    const request = HttpClientRequest.get("https://controller.example.test/errored-body");
    const readError = new Error("body read failed");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(readError);
      },
    });
    const response = withCancellableHttpClientResponseJson(
      HttpClientResponse.fromWeb(request, new Response(body)),
    );

    const decoded = yield* Effect.exit(response.json);
    expect(Exit.isFailure(decoded)).toBe(true);
    if (Exit.isFailure(decoded)) {
      const typed = Option.getOrUndefined(Cause.findErrorOption(decoded.cause));
      if (!HttpClientError.isHttpClientError(typed)) throw new Error("Expected HttpClientError");
      expect(typed.reason._tag).toBe("DecodeError");
      // Web cancellation rejects with the same error on an errored stream.
      const cause = typed.cause;
      if (!Cause.isCause(cause)) throw new Error("Expected nested Cause");
      expect(Result.getOrThrow(Cause.findDefect(cause))).toBe(readError);
      expect(Cause.hasDies(decoded.cause)).toBe(false);
    }
  }),
);

for (const [cut, atChild, highWaterMark, prefetching] of [
  ["unread", false, 0],
  ["json", false, 0],
  ["pending json", false, 0],
  ["unread", true, 0],
  ["json", true, 0],
  ["unread", true, 1],
  ["json", true, 1],
  ["unread", true, 1, true],
  ["json", true, 1, true],
] as const) {
  it.live(
    `cancels once without waiting for stream finalization at ${cut} ${atChild ? "child" : "parent"} handoff ${prefetching ? "before lock" : "at lock"} (prefetch ${highWaterMark})`,
    () =>
      Effect.gen(function* () {
        const pull = yield* Deferred.make<void>();
        const cancel = yield* Deferred.make<void>();
        let releaseCancel: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
          releaseCancel = resolve;
        });
        const finished = yield* Deferred.make<void>();
        let calls = 0;
        let done = false;
        const body = new ReadableStream<Uint8Array>(
          {
            pull() {
              Deferred.doneUnsafe(pull, Effect.void);
              return new Promise<void>(() => undefined);
            },
            cancel() {
              calls++;
              Deferred.doneUnsafe(cancel, Effect.void);
              return gate.then(() => {
                done = true;
                Deferred.doneUnsafe(finished, Effect.void);
              });
            },
          },
          { highWaterMark },
        );
        const native = HttpClientResponse.fromWeb(
          HttpClientRequest.get("https://controller.example.test/body"),
          new Response(body),
        );
        const response = withCancellableHttpClientResponseJson(native);
        if (prefetching) {
          yield* Deferred.await(pull);
          expect(body.locked).toBe(false);
        }
        let owner: Fiber.Fiber<unknown, unknown> | undefined;
        let child: Fiber.Fiber<unknown, unknown> | undefined;
        let hit = false;
        class AtLock extends Scheduler.MixedScheduler {
          override shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
            owner ??= fiber;
            if (owner !== fiber) child ??= fiber;
            if (
              cut === "pending json" ||
              (atChild ? child : owner) !== fiber ||
              hit ||
              body.locked !== !prefetching
            )
              return false;
            hit = true;
            return true;
          }
        }
        const task =
          cut === "unread"
            ? closeUnreadHttpClientResponseBodyDetached(native)
            : Effect.asVoid(response.json);
        const caller = Effect.runFork(task, { scheduler: new AtLock() });
        try {
          if (cut === "pending json") yield* Deferred.await(pull);
          else expect(hit).toBe(true);
          expect(body.locked).toBe(!prefetching);
          const follower = cut === "unread" ? undefined : Effect.runFork(response.text);
          if (prefetching && cut === "unread")
            yield* Fiber.join(caller).pipe(Effect.timeout("1 second"));
          else yield* Fiber.interrupt(caller).pipe(Effect.timeout("1 second"));
          yield* Deferred.await(cancel).pipe(Effect.timeout("1 second"));
          if (follower) {
            expect(
              Exit.hasInterrupts(yield* Fiber.await(follower).pipe(Effect.timeout("1 second"))),
            ).toBe(true);
            expect(Exit.hasInterrupts(yield* Effect.exit(response.arrayBuffer))).toBe(true);
          }
          expect(done).toBe(false);
          expect(calls).toBe(1);
        } finally {
          releaseCancel();
        }
        yield* Deferred.await(finished).pipe(Effect.timeout("1 second"));
        if (child) yield* Fiber.await(child).pipe(Effect.timeout("1 second"));
        expect(calls).toBe(1);
      }),
  );
}

it.effect("keeps the cached text after malformed JSON", () =>
  Effect.gen(function* () {
    const response = withCancellableHttpClientResponseJson(
      HttpClientResponse.fromWeb(
        HttpClientRequest.get("https://controller.example.test/body"),
        new Response("{"),
      ),
    );
    expect((yield* Effect.flip(response.json)).reason._tag).toBe("DecodeError");
    expect(yield* response.text).toBe("{");
  }),
);

it.live("interrupting a follower leaves the owner and cached result intact", () =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<ReadableStreamDefaultController<Uint8Array>>();
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          Deferred.doneUnsafe(ready, Effect.succeed(controller));
        },
      },
      { highWaterMark: 0 },
    );
    const response = withCancellableHttpClientResponseJson(
      HttpClientResponse.fromWeb(
        HttpClientRequest.get("https://controller.example.test/body"),
        new Response(body),
      ),
    );
    const owner = yield* Effect.forkChild(response.json);
    const controller = yield* Deferred.await(ready);
    const follower = yield* Effect.forkChild(response.text, { startImmediately: true });
    yield* Fiber.interrupt(follower);
    controller.enqueue(new TextEncoder().encode("42"));
    controller.close();
    expect(yield* Fiber.join(owner)).toBe(42);
    expect(yield* response.text).toBe("42");
  }),
);

it.live("direct cleanup registers cancellation before interruption at reader lock", () =>
  Effect.gen(function* () {
    let calls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
      cancel() {
        calls++;
      },
    });
    const response = HttpClientResponse.fromWeb(
      HttpClientRequest.get("https://controller.example.test/direct"),
      new Response(body),
    );
    let hit = false;
    class AtLock extends Scheduler.MixedScheduler {
      override shouldYield() {
        if (hit || !body.locked) return false;
        hit = true;
        return true;
      }
    }
    const caller = Effect.runFork(closeUnreadHttpClientResponseBody(response), {
      scheduler: new AtLock(),
    });
    expect(hit).toBe(true);
    yield* Fiber.interrupt(caller).pipe(Effect.timeout("1 second"));
    expect(calls).toBe(1);
  }),
);

it.live(
  "publishes failed reader acquisition to followers and retries without cancelling another reader",
  () =>
    Effect.gen(function* () {
      let calls = 0;
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          calls++;
        },
      });
      const native = HttpClientResponse.fromWeb(
        HttpClientRequest.get("https://controller.example.test/locked"),
        new Response(body),
      );
      const other = body.getReader();
      try {
        const response = withCancellableHttpClientResponseJson(native);
        let owner: Fiber.Fiber<unknown, unknown> | undefined;
        let hit = false;
        class PauseChild extends Scheduler.MixedScheduler {
          override shouldYield(fiber: Fiber.Fiber<unknown, unknown>) {
            owner ??= fiber;
            if (fiber === owner || hit) return false;
            hit = true;
            return true;
          }
        }
        const caller = Effect.runFork(response.json, { scheduler: new PauseChild() });
        expect(hit).toBe(true);
        const follower = yield* Effect.forkChild(response.text, { startImmediately: true });
        const failed = yield* Fiber.await(caller).pipe(Effect.timeout("1 second"));
        expect(Exit.isFailure(failed)).toBe(true);
        const followed = yield* Fiber.await(follower).pipe(Effect.timeout("1 second"));
        expect(followed).toEqual(failed);
        expect(yield* Effect.exit(response.arrayBuffer).pipe(Effect.timeout("1 second"))).toEqual(
          failed,
        );
        yield* closeUnreadHttpClientResponseBodyDetached(native).pipe(Effect.timeout("1 second"));
        expect(calls).toBe(0);
      } finally {
        other.releaseLock();
      }
    }),
);

const inspectMetadata = (response: HttpClientResponse.HttpClientResponse) => {
  const metadata = response.toJSON();
  expect(metadata).toMatchObject({
    _id: "HttpClientResponse",
    request: response.request.toJSON(),
    status: 202,
    remoteAddress: response.remoteAddress,
    headers: { "x-visible": "visible" },
  });
  expect(metadata).not.toHaveProperty("body");
  for (const rendered of [
    JSON.stringify(response),
    JSON.stringify(metadata),
    inspect(response),
    String(response),
  ]) {
    expect(rendered).toContain("visible");
    expect(rendered).not.toContain("private-header");
    expect(rendered).not.toContain("private-body");
  }
};

for (const type of [
  "application/json",
  "text/plain",
  "application/x-www-form-urlencoded",
  "application/octet-stream",
]) {
  it.live(`inspection leaves ${type} ownership with the explicit consumer`, () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      let pulls = 0;
      let cancels = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull() {
            pulls++;
            Deferred.doneUnsafe(started, Effect.void);
            return new Promise<void>(() => undefined);
          },
          cancel() {
            cancels++;
            Deferred.doneUnsafe(cancelled, Effect.void);
          },
        },
        { highWaterMark: 0 },
      );
      const request = HttpClientRequest.get("https://controller.example.test/inspect");
      const init = {
        status: 202,
        headers: { "content-type": type, "x-visible": "visible", authorization: "private-header" },
      };
      const wrap = (input: BodyInit) =>
        withCancellableHttpClientResponseJson(
          HttpClientResponse.fromWeb(request, new Response(input, init)),
        );
      const response = wrap(body);
      inspectMetadata(response);
      yield* Effect.yieldNow;
      expect(body.locked).toBe(false);
      expect(pulls).toBe(0);
      const owner = yield* Effect.forkChild(
        type === "application/json" ? Effect.asVoid(response.json) : Effect.asVoid(response.text),
      );
      yield* Deferred.await(started).pipe(Effect.timeout("1 second"));
      inspectMetadata(response);
      expect(cancels).toBe(0);
      yield* Fiber.interrupt(owner).pipe(Effect.timeout("1 second"));
      yield* Deferred.await(cancelled).pipe(Effect.timeout("1 second"));
      expect(pulls).toBe(1);
      expect(cancels).toBe(1);
      const complete = wrap('"private-body"');
      expect(yield* complete.json).toBe("private-body");
      inspectMetadata(complete);
      expect(yield* complete.text).toBe('"private-body"');
    }),
  );
}
