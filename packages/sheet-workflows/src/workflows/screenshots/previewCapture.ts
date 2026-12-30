import { randomUUID } from "node:crypto";
import { Cause, Clock, Effect, Exit, Fiber, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClientRequest,
  HttpClientResponse,
  type HttpClient,
} from "effect/unstable/http";
import { InvocationId } from "effect-zero-workflow/contract";
import type { OAuthClientCredentialsToken } from "sheet-auth/client";
import {
  closeUnreadHttpClientResponseBodyDetached,
  withCancellableHttpClientResponseJson,
} from "sheet-auth/http-response";
import {
  PreviewControllerHttpPrefix,
  PreviewExternalTargetWorkRequest,
  PreviewTargetWorkHttpRoutes,
  PreviewExternalTargetWorkSettledResponse,
  PreviewExternalTargetWorkQuarantinedResponse,
} from "sheet-workflow-contracts";
import { normalizeScreenshotReplayTarget, type ScreenshotRenderTarget } from "./schema";

class Unproved extends Schema.TaggedErrorClass<Unproved>()("PreviewCaptureUnproved", {
  phase: Schema.Literals(["input", "credential", "denied", "unknown", "cleanup"]),
}) {}
const failure = (phase: Unproved["phase"]) => new Unproved({ phase });
const unknown = () => failure("unknown");
const transition = Schema.Struct({
  workId: Schema.NonEmptyString,
  admissionAttemptId: Schema.NonEmptyString,
});
const admitted = Schema.Struct({
  target: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
type Host<E> = {
  readonly controller: string;
  readonly http: HttpClient.HttpClient;
  readonly credential: () => Effect.Effect<OAuthClientCredentialsToken, unknown>;
  // A trusted preview implementation must confirm all resource cleanup.
  // The ordinary warning-only ScreenshotBrowser is deliberately incompatible.
  readonly capture: (
    target: ScreenshotRenderTarget,
  ) => Effect.Effect<{ bytes: Uint8Array; cleanupConfirmed: true }, E>;
};
const origin = (raw: string) => {
  if (!/^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/.test(raw)) return;
  const url = URL.parse(raw);
  return url?.protocol === "https:" ? url.origin : undefined;
};
const tokenFor = Effect.fnUntraced(function* (credential: Host<never>["credential"]) {
  const token = yield* credential().pipe(Effect.mapError(() => failure("credential")));
  const now = yield* Clock.currentTimeMillis;
  return yield* Effect.try({
    try: () => {
      const value = Redacted.value(token.accessToken);
      if (
        ![
          token.tokenType === "Bearer",
          token.scope === "workflow.enqueue",
          Number.isSafeInteger(token.expiresIn),
          token.expiresIn > 0,
          Number.isSafeInteger(token.expiresAt),
          token.expiresAt > now / 1000,
          typeof value === "string",
          /^[A-Za-z0-9._~+/-]+=*$/.test(value),
        ].every(Boolean)
      )
        throw unknown();
      return { value, expiresAt: token.expiresAt };
    },
    catch: () => failure("credential"),
  });
});
// Interrupt outstanding I/O without joining an uncooperative backend. A late
// completion of this one operation cannot advance the outer lifecycle.
const bounded = <A, E>(effect: Effect.Effect<A, E>, ms: number) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(Effect.interruptible(effect));
      return yield* restore(Effect.interruptible(Fiber.join(fiber)).pipe(Effect.timeout(ms))).pipe(
        Effect.onError(() => Effect.sync(() => fiber.interruptUnsafe())),
      );
    }),
  );
const controllerCall =
  (base: string, http: HttpClient.HttpClient, credential: Host<never>["credential"]) =>
  <I, A>(
    path: string,
    request: Schema.Codec<I, unknown>,
    body: I,
    status: number,
    response: Schema.Decoder<A>,
    onSend?: () => void,
  ) =>
    bounded(
      Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + 5000;
        const token = yield* tokenFor(credential);
        const post = yield* HttpClientRequest.schemaBodyJson(request)(body)(
          HttpClientRequest.post(base + PreviewControllerHttpPrefix + path).pipe(
            HttpClientRequest.bearerToken(token.value),
          ),
        );
        const before = yield* Clock.currentTimeMillis;
        if (before >= deadline || token.expiresAt <= before / 1000)
          return yield* Effect.fail(failure("credential"));
        const result = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            onSend?.();
            const reply = yield* restore(http.execute(post));
            if (reply.status !== status) {
              yield* closeUnreadHttpClientResponseBodyDetached(reply);
              return yield* Effect.fail(
                failure([400, 401, 403].includes(reply.status) ? "denied" : "unknown"),
              );
            }
            return yield* restore(
              HttpClientResponse.schemaBodyJson(response, { onExcessProperty: "error" })(
                withCancellableHttpClientResponseJson(reply),
              ),
            );
          }),
        );
        const after = yield* Clock.currentTimeMillis;
        if (after < before || after >= deadline || token.expiresAt <= after / 1000)
          return yield* Effect.fail(unknown());
        return result;
      }).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
      5000,
    ).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterrupts(cause)) return Effect.interrupt;
        const error = Cause.findErrorOption(cause);
        return Effect.fail(
          error._tag === "Some" && error.value instanceof Unproved ? error.value : unknown(),
        );
      }),
    );

// Only for a single-attempt transport and a host-authenticated controller.
// No production caller until the controller and strict browser backend exist.
export const capturePreviewScreenshot = <E>(
  host: Host<E>,
  invocationId: string,
  input: unknown,
) => {
  const base = origin(host.controller);
  if (!base || !Schema.is(InvocationId)(invocationId)) return Effect.fail(failure("input"));
  if (typeof host.credential !== "function" || typeof host.capture !== "function")
    return Effect.fail(failure("input"));
  const call = controllerCall(base, host.http, host.credential.bind(host));
  const capture = host.capture.bind(host);
  const snapshot = Effect.runSyncExit(normalizeScreenshotReplayTarget(input));
  if (Exit.isFailure(snapshot)) return Effect.fail(failure("input"));
  const target = Object.freeze(snapshot.value);
  return Effect.suspend(() => {
    const attempt = { workId: "screenshot:" + invocationId, admissionAttemptId: randomUUID() };
    const paths = PreviewTargetWorkHttpRoutes;
    const quarantine = () =>
      call(
        paths.quarantine,
        transition,
        attempt,
        200,
        PreviewExternalTargetWorkQuarantinedResponse,
      ).pipe(Effect.ignoreCause);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let submitted = false;
        const admission = yield* Effect.exit(
          restore(
            call(
              paths.admit,
              PreviewExternalTargetWorkRequest,
              {
                ...attempt,
                consumer: "browser-navigation",
                kind: "spreadsheet",
                resourceId: target.spreadsheetId,
                mode: "read",
              },
              202,
              admitted,
              () => {
                submitted = true;
              },
            ),
          ),
        );
        if (Exit.isFailure(admission)) {
          const error = Cause.findErrorOption(admission.cause);
          if (submitted && (error._tag !== "Some" || error.value.phase === "unknown"))
            yield* quarantine();
          return yield* Effect.failCause(admission.cause);
        }
        const result = yield* Effect.exit(
          restore(
            Effect.gen(function* () {
              const completed = yield* bounded(
                Effect.suspend(() => capture(target)),
                120000,
              );
              if (completed.cleanupConfirmed !== true || !(completed.bytes instanceof Uint8Array))
                return yield* Effect.fail(failure("cleanup"));
              yield* call(
                paths.settle,
                transition,
                attempt,
                200,
                PreviewExternalTargetWorkSettledResponse,
              );
              return completed.bytes;
            }),
          ),
        );
        if (Exit.isFailure(result)) {
          yield* quarantine();
          return yield* Effect.failCause(result.cause);
        }
        return result.value;
      }),
    );
  });
};
