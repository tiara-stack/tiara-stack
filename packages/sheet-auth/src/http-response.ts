import { Cause, Deferred, Effect, Fiber, Option, Redactable, Schema, Stream } from "effect";
import { HttpClientError, HttpClientResponse } from "effect/unstable/http";

// Prefetch may already be running before the child takes its first step.
// Start protected, acquire the Web reader and register its finalizer in one
// scope, then allow interruption throughout consumption, including pending reads.
const forkBody = Effect.forkDetach({ startImmediately: true, uninterruptible: true });

const consumeBody = <A>(
  response: HttpClientResponse.HttpClientResponse,
  consume: (
    stream: Stream.Stream<Uint8Array, HttpClientError.HttpClientError>,
  ) => Effect.Effect<A, HttpClientError.HttpClientError>,
) =>
  Effect.scoped(
    Effect.flatMap(Effect.uninterruptible(Stream.toPull(response.stream)), (pull) =>
      Effect.interruptible(consume(Stream.fromPull(Effect.succeed(pull)))),
    ),
  );

/** Read one chunk and finalize the stream so an unread response cannot retain its connection. */
export const closeUnreadHttpClientResponseBody = (
  response: HttpClientResponse.HttpClientResponse,
) =>
  consumeBody(response, (stream) => Stream.runDrain(Stream.take(stream, 1))).pipe(
    Effect.catch((error) =>
      HttpClientError.isHttpClientError(error) && error.reason._tag === "EmptyBodyError"
        ? Effect.void
        : Effect.fail(error),
    ),
  );

// Interrupt the child without joining its potentially stalled stream finalizer.
const cancelDetached = <A, E>(fiber: Fiber.Fiber<A, E>) =>
  Fiber.interrupt(fiber).pipe(Effect.forkDetach({ startImmediately: true }), Effect.asVoid);

/** Start unread-body cancellation without waiting on a potentially stalled stream finalizer. */
export const closeUnreadHttpClientResponseBodyDetached = (
  response: HttpClientResponse.HttpClientResponse,
) =>
  Effect.gen(function* () {
    const cleanupFiber = yield* closeUnreadHttpClientResponseBody(response).pipe(
      Effect.catchCause(() => Effect.void),
      forkBody,
    );
    yield* cancelDetached(cleanupFiber);
  }).pipe(Effect.uninterruptible, Effect.andThen(Effect.yieldNow));

/** Use the cancellable Effect stream instead of the platform Response.text() promise. */
export const withCancellableHttpClientResponseJson = (
  response: HttpClientResponse.HttpClientResponse,
): HttpClientResponse.HttpClientResponse => {
  const decodeBodyBytes = consumeBody(response, Stream.runCollect).pipe(
    Effect.map((chunks) => {
      const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    }),
    Effect.catchCause((cause) => {
      if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
      const failure = Option.getOrUndefined(Cause.findErrorOption(cause));
      if (HttpClientError.isHttpClientError(failure) && failure.reason._tag === "EmptyBodyError")
        return Effect.succeed(new Uint8Array(0));
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.DecodeError({
            request: response.request,
            response,
            cause: failure ?? cause,
          }),
        }),
      );
    }),
  );
  // Publish ownership and install cancellation together. Only the first reader
  // owns the stream. Followers can leave independently and retries share its exit.
  const result = Effect.runSync(Deferred.make<Uint8Array, HttpClientError.HttpClientError>());
  let started = false;
  const bodyBytes = Effect.uninterruptibleMask((restore) =>
    Effect.suspend(() => {
      if (started) return restore(Deferred.await(result));
      started = true;
      return Effect.gen(function* () {
        const reader = yield* forkBody(decodeBodyBytes);
        return yield* restore(Fiber.join(reader)).pipe(
          Effect.onInterrupt(() => cancelDetached(reader)),
          Effect.onExit((exit) => Deferred.done(result, exit)),
        );
      });
    }),
  );
  const bodyText = bodyBytes.pipe(Effect.map((bytes) => new TextDecoder().decode(bytes)));
  const json = bodyText.pipe(
    Effect.flatMap((text) =>
      text === ""
        ? Effect.succeed(null)
        : Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(text).pipe(
            Effect.mapError(
              (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({
                    request: response.request,
                    response,
                    cause,
                  }),
                }),
            ),
          ),
    ),
  );
  const arrayBuffer = bodyBytes.pipe(
    Effect.map((bytes) => {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    }),
  );
  // Effect's default inspection tries to run JSON/text accessors synchronously.
  // String and Node inspection also delegate to toJSON. Only explicit reads own the body.
  const toJSON = () => ({
    _id: "HttpClientResponse",
    request: response.request.toJSON(),
    status: response.status,
    headers: Redactable.redact(response.headers),
    remoteAddress: response.remoteAddress,
  });
  return new Proxy(response, {
    get(target, property, receiver) {
      if (property === "toJSON") return toJSON;
      if (property === "json") return json;
      if (property === "text") return bodyText;
      if (property === "arrayBuffer") return arrayBuffer;
      return Reflect.get(target, property, receiver);
    },
  });
};
