import { Effect, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse, Headers } from "effect/unstable/http";
import { describe, expect, it } from "@effect/vitest";
import {
  assertPreviewSessionAuthorityConfiguration,
  makeHttpPreviewSessionAuthority,
} from "./preview-session";

describe("preview session authority HTTP client", () => {
  it("rejects partially configured controller authority", () => {
    expect(() => assertPreviewSessionAuthorityConfiguration(false, false)).not.toThrow();
    expect(() => assertPreviewSessionAuthorityConfiguration(true, true)).not.toThrow();
    expect(() => assertPreviewSessionAuthorityConfiguration(true, true, true)).not.toThrow();
    expect(() => assertPreviewSessionAuthorityConfiguration(true, false)).toThrow(
      "must be configured together",
    );
    expect(() => assertPreviewSessionAuthorityConfiguration(false, true)).toThrow(
      "must be configured together",
    );
    expect(() => assertPreviewSessionAuthorityConfiguration(false, false, true)).toThrow(
      "must be configured when token-exchange binding is required",
    );
  });

  it("uses the HTTPS RPC and sends the exact controller binding", async () => {
    const client = HttpClient.make((request) => {
      expect(request.url).toBe("https://preview-controller.dev/_internal/preview/v1/authorize");
      expect(Option.getOrUndefined(Headers.get(request.headers, "authorization"))).toBe(
        "Bearer auth-authority-only-token",
      );
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ authorized: true }), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );
    });
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev/base/",
      authorityToken: Redacted.make("auth-authority-only-token"),
      httpClient: client,
    });
    await expect(
      authority.authorize({
        binding: {
          sessionId: "session-a",
          generation: 2,
          role: "sheet-workflows-runner",
        },
        clientId: "runner-client-a",
      }),
    ).resolves.toBe(true);
  });

  it("authorizes post-fence transitions only through the accepted-work controller route", async () => {
    let observed:
      | {
          readonly url: string;
          readonly authorization: string | undefined;
          readonly body: Record<string, unknown>;
        }
      | undefined;
    const client = HttpClient.make((request) => {
      const body = request.body;
      const bytes = body._tag === "Uint8Array" ? body.body : undefined;
      observed = {
        url: request.url,
        authorization: Option.getOrUndefined(Headers.get(request.headers, "authorization")),
        body:
          bytes instanceof Uint8Array
            ? Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
                JSON.parse(new TextDecoder().decode(bytes)),
              )
            : {},
      };
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ authorized: true }), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );
    });
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev/base",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });
    const binding = {
      sessionId: "session-a",
      generation: 3,
      role: "sheet-bot",
    };
    const authorizeExternalTargetWorkTransition = authority.authorizeExternalTargetWorkTransition;
    expect(authorizeExternalTargetWorkTransition).toBeDefined();
    if (authorizeExternalTargetWorkTransition === undefined)
      throw new Error("Expected accepted target-work authority method");

    await expect(
      authorizeExternalTargetWorkTransition({
        binding,
        clientId: "preview-bot-client",
        workId: "bot-delivery:stable-key",
        admissionAttemptId: "bot-delivery:attempt-1",
      }),
    ).resolves.toBe(true);
    expect(observed).toEqual({
      url: "https://preview-controller.dev/_internal/preview/v1/target/work/authorize-transition",
      authorization: "Bearer authority-token",
      body: {
        binding,
        clientId: "preview-bot-client",
        workId: "bot-delivery:stable-key",
        admissionAttemptId: "bot-delivery:attempt-1",
      },
    });
  });

  it("forwards exact trigger and smoke identities to the post-fence accepted-work endpoint", async () => {
    const requests: Array<{ readonly url: string; readonly body: Record<string, unknown> }> = [];
    const client = HttpClient.make((request) => {
      const bytes = request.body._tag === "Uint8Array" ? request.body.body : undefined;
      requests.push({
        url: request.url,
        body:
          bytes instanceof Uint8Array
            ? Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
                JSON.parse(new TextDecoder().decode(bytes)),
              )
            : {},
      });
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ authorized: true }), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );
    });
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });
    const authorizeAcceptedWorkTransition = authority.authorizeAcceptedWorkTransition;
    expect(authorizeAcceptedWorkTransition).toBeDefined();
    if (authorizeAcceptedWorkTransition === undefined)
      throw new Error("Expected accepted-work authority method");
    const binding = { sessionId: "session-a", generation: 4, role: "sheet-workflows-runner" };
    const acceptedWork = [
      { kind: "trigger" as const, workId: "trigger-work-a" },
      { kind: "smoke" as const, workId: `owned-smoke:${"a".repeat(64)}` },
    ];
    for (const { kind, workId } of acceptedWork) {
      await expect(
        authorizeAcceptedWorkTransition({ binding, clientId: "runner-client", kind, workId }),
      ).resolves.toBe(true);
    }
    expect(requests).toEqual(
      acceptedWork.map(({ kind, workId }) => ({
        url: "https://preview-controller.dev/_internal/preview/v1/accepted-work/authorize-transition",
        body: { binding, clientId: "runner-client", kind, workId },
      })),
    );
  });

  it("cancels an unread rejected authorization response body", async () => {
    let bodyCancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("denied"));
      },
      pull: () => new Promise<void>(() => undefined),
      cancel: () => {
        bodyCancelled = true;
      },
    });
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 403 }))),
    );
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });

    await expect(
      authority.authorize({
        binding: { sessionId: "session-a", generation: 2, role: "sheet-web" },
        clientId: "web-client-a",
      }),
    ).resolves.toBe(false);
    expect(bodyCancelled).toBe(true);
  });

  it("returns a known authorization rejection while response-body cancellation remains pending", async () => {
    let bodyCancelRequested = false;
    let releaseCancel: (() => void) | undefined;
    const cancelPending = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("denied"));
      },
      pull: () => new Promise<void>(() => undefined),
      cancel: () => {
        bodyCancelRequested = true;
        return cancelPending;
      },
    });
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 403 }))),
    );
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });
    const operation = authority.authorize({
      binding: { sessionId: "session-a", generation: 2, role: "sheet-web" },
      clientId: "web-client-a",
    });
    let resolvedBeforeCancel: boolean | undefined;
    try {
      resolvedBeforeCancel = await Promise.race([
        operation,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100)),
      ]);
    } finally {
      releaseCancel?.();
    }
    if (resolvedBeforeCancel === undefined) await operation;

    expect(resolvedBeforeCancel).toBe(false);
    expect(bodyCancelRequested).toBe(true);
  });

  it("refuses plaintext controller URLs and fails closed on rejected authority checks", async () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }))),
    );
    expect(() =>
      makeHttpPreviewSessionAuthority({
        controllerUrl: "http://preview-controller.dev",
        authorityToken: Redacted.make("secret"),
        httpClient: client,
      }),
    ).toThrow("HTTPS");
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("secret"),
      httpClient: client,
    });
    await expect(
      authority.authorize({
        binding: { sessionId: "session-a", generation: 2, role: "sheet-web" },
        clientId: "web-client-a",
      }),
    ).resolves.toBe(false);
  });

  it("rejects an empty authority credential", () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 401 }))),
    );
    expect(() =>
      makeHttpPreviewSessionAuthority({
        controllerUrl: "https://preview-controller.dev",
        authorityToken: Redacted.make(""),
        httpClient: client,
      }),
    ).toThrow("authority token must be configured");
  });

  it("sends the controller field name when checking whether a binding is required", async () => {
    let observedRequest:
      | {
          readonly url: string;
          readonly authorization: string | undefined;
          readonly body: Record<string, unknown>;
        }
      | undefined;
    const client = HttpClient.make((request) => {
      const body = request.body;
      const bytes = body._tag === "Uint8Array" ? body.body : undefined;
      observedRequest = {
        url: request.url,
        authorization: Option.getOrUndefined(Headers.get(request.headers, "authorization")),
        body:
          bytes instanceof Uint8Array
            ? (JSON.parse(
                new TextDecoder().decode(bytes),
              ) /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
                string,
                unknown
              >) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */
            : {},
      };
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ required: false }), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );
    });
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });
    await expect(authority.requiresBinding("preview-client-a")).resolves.toBe(false);
    expect(observedRequest).toEqual({
      url: "https://preview-controller.dev/_internal/preview/v1/client-requires-binding",
      authorization: "Bearer authority-token",
      body: { oauthClientId: "preview-client-a" },
    });
  });

  it("allows ordinary clients when the controller says a binding is not required", async () => {
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ required: false }), {
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });
    await expect(authority.requiresBinding("ordinary-client-a")).resolves.toBe(false);
  });

  it.live(
    "fails closed when either controller authorization request times out",
    () =>
      Effect.gen(function* () {
        const client = HttpClient.make(() => Effect.never);
        const authority = makeHttpPreviewSessionAuthority({
          controllerUrl: "https://preview-controller.dev",
          authorityToken: Redacted.make("authority-token"),
          httpClient: client,
        });
        const [bindingRequired, authorized] = yield* Effect.promise(() =>
          Promise.all([
            authority.requiresBinding("preview-client-a"),
            authority.authorize({
              binding: { sessionId: "session-a", generation: 1, role: "sheet-web" },
              clientId: "preview-client-a",
            }),
          ]),
        );
        expect(bindingRequired).toBe(true);
        expect(authorized).toBe(false);
      }),
    10_000,
  );

  it("returns within the whole-call deadline when a successful response body cannot be cancelled", async () => {
    const cancelReleases: Array<() => void> = [];
    let cancelCalls = 0;
    const pendingBody = () =>
      new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
          },
          pull: () => new Promise<void>(() => undefined),
          cancel: () => {
            cancelCalls++;
            return new Promise<void>((resolve) => cancelReleases.push(resolve));
          },
        },
        { highWaterMark: 0 },
      );
    const client = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(pendingBody(), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    const authority = makeHttpPreviewSessionAuthority({
      controllerUrl: "https://preview-controller.dev",
      authorityToken: Redacted.make("authority-token"),
      httpClient: client,
    });
    const startedAt = Date.now();

    const [bindingRequired, authorized] = await Promise.all([
      authority.requiresBinding("preview-client-a"),
      authority.authorize({
        binding: { sessionId: "session-a", generation: 1, role: "sheet-web" },
        clientId: "preview-client-a",
      }),
    ]);

    expect(bindingRequired).toBe(true);
    expect(authorized).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(6_000);
    expect(cancelCalls).toBe(2);
    for (const release of cancelReleases) release();
  }, 10_000);
});
