import { Effect, Exit, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import { describe, expect, it } from "@effect/vitest";
import { afterEach, vi } from "vitest";
import { makeOAuthResourceTokenAuthorizer } from "./oauth-resource-authorization";
import { makeHttpPreviewSessionAuthority } from "./preview-session";

const { verifyAccessToken } = vi.hoisted(() => ({
  verifyAccessToken: vi.fn(),
}));

vi.mock("@better-auth/oauth-provider/resource-client", () => ({
  oauthProviderResourceClient: () => ({
    getActions: () => ({
      verifyAccessToken,
    }),
  }),
}));

describe("makeOAuthResourceTokenAuthorizer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it.live("uses authorization server metadata issuer while keeping internal jwks url", () =>
    Effect.gen(function* () {
      const fetch = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              issuer: "https://auth.example.com",
            }),
            {
              headers: {
                "Content-Type": "application/json",
              },
            },
          ),
      );
      vi.stubGlobal("fetch", fetch);
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "sheet-workflows",
        exp: Math.floor(Date.now() / 1000) + 60,
        iss: "https://auth.example.com",
        scope: "workflow.enqueue",
      });

      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
      });
      yield* authorizer.requireAuthorizedBearerToken("access-token-1");

      expect(fetch).toHaveBeenCalledWith(
        "http://sheet-auth-service/.well-known/oauth-authorization-server",
        expect.objectContaining({
          headers: {
            Accept: "application/json",
          },
          signal: expect.any(AbortSignal),
        }),
      );
      expect(verifyAccessToken).toHaveBeenCalledWith(
        "access-token-1",
        expect.objectContaining({
          jwksUrl: "http://sheet-auth-service/jwks",
          verifyOptions: {
            audience: "sheet-workflows",
            issuer: "https://auth.example.com",
          },
        }),
      );
    }),
  );

  it.live("falls back to the base issuer when authorization server metadata fails", () =>
    Effect.gen(function* () {
      const fetch = vi.fn(async () => new Response(null, { status: 404 }));
      vi.stubGlobal("fetch", fetch);
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "sheet-workflows",
        exp: Math.floor(Date.now() / 1000) + 60,
        iss: "http://sheet-auth-service",
        scope: "workflow.enqueue",
      });

      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
      });
      yield* authorizer.requireAuthorizedBearerToken("access-token-1");

      expect(verifyAccessToken).toHaveBeenCalledWith(
        "access-token-1",
        expect.objectContaining({
          verifyOptions: {
            audience: "sheet-workflows",
            issuer: "http://sheet-auth-service",
          },
        }),
      );
    }),
  );

  it.live("keeps the discovery timeout active while reading the metadata body", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        let aborted = false;
        vi.stubGlobal("fetch", async (_url: string, { signal }: { signal: AbortSignal }) => ({
          ok: true,
          json: async () => {
            await vi.advanceTimersByTimeAsync(5_000);
            aborted = signal.aborted;
            signal.throwIfAborted();
            return { issuer: "https://auth.example.com" };
          },
        }));
        yield* makeOAuthResourceTokenAuthorizer({
          issuer: "http://sheet-auth-service",
          audience: "sheet-zero",
          requiredScopes: ["workflow.enqueue"],
        });
        expect(aborted).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    }),
  );

  it.effect("recovers browser workflow authorization after issuer discovery fails at startup", () =>
    Effect.gen(function* () {
      const issuer = "https://auth.example.com";
      const fetch = vi
        .fn(async () => Response.json({ issuer }))
        .mockRejectedValueOnce(new Error("connection refused"));
      vi.stubGlobal("fetch", fetch);
      verifyAccessToken.mockImplementation(
        async (_token: string, options: { verifyOptions: { issuer: string } }) => {
          if (options.verifyOptions.issuer !== issuer) throw new Error("invalid access token");
          return { scope: "workflow.enqueue" };
        },
      );
      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-zero",
        requiredScopes: ["workflow.enqueue"],
      });
      const authorize = authorizer.requireAuthorizedBearerToken;
      expect(Exit.isFailure(yield* Effect.exit(authorize("browser-token")))).toBe(true);
      expect(Exit.isFailure(yield* Effect.exit(authorize("refreshed-token")))).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);

      yield* TestClock.adjust("10 seconds");
      yield* authorize("browser-token");
      yield* TestClock.adjust("10 seconds");
      yield* authorize("another-token");
      expect(fetch).toHaveBeenCalledTimes(2);
    }),
  );

  it.live("requires a configured trusted client when requested", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ issuer: "https://auth.example.com" }), {
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows-http",
        azp: "untrusted-client",
        exp: Math.floor(Date.now() / 1000) + 60,
        iss: "https://auth.example.com",
        scope: "service rollout.gate.write",
      });

      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows-http",
        requiredScopes: ["service", "rollout.gate.write"],
        trustedClientIds: new Set(["trusted-client"]),
      });
      const denied = yield* Effect.exit(authorizer.requireAuthorizedBearerToken("untrusted-token"));

      expect(Exit.isFailure(denied)).toBe(true);

      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows-http",
        azp: "trusted-client",
        exp: Math.floor(Date.now() / 1000) + 60,
        iss: "https://auth.example.com",
        scope: "service rollout.gate.write",
      });
      const authorized = yield* authorizer.requireAuthorizedBearerToken("trusted-token");

      expect(authorized.clientId).toBe("trusted-client");
    }),
  );

  it.live("rechecks preview session generation after JWT verification cache hits", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ issuer: "https://auth.example.com" }), {
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "preview-runner-client",
        exp: Math.floor(Date.now() / 1000) + 300,
        iss: "https://auth.example.com",
        scope: "workflow.enqueue",
        tiara_preview_session: {
          sessionId: "session-a",
          generation: 4,
          role: "sheet-workflows-runner",
        },
      });
      let active = true;
      const authorize = vi.fn(async ({ binding, clientId }) => {
        expect(binding).toEqual({
          sessionId: "session-a",
          generation: 4,
          role: "sheet-workflows-runner",
        });
        expect(clientId).toBe("preview-runner-client");
        return active;
      });
      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
        requirePreviewSession: true,
        previewSessionAuthority: { authorize, requiresBinding: async () => true },
      });

      yield* authorizer.requireAuthorizedBearerToken("still-cryptographically-valid-token");
      active = false;
      const denied = yield* Effect.exit(
        authorizer.requireAuthorizedBearerToken("still-cryptographically-valid-token"),
      );
      expect(Exit.isFailure(denied)).toBe(true);
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(verifyAccessToken).toHaveBeenCalledTimes(1);
    }),
  );

  it.live("rejects malformed preview binding claims even when bindings are optional", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ issuer: "https://auth.example.com" }), {
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "ordinary-client",
        exp: Math.floor(Date.now() / 1000) + 60,
        iss: "https://auth.example.com",
        scope: "workflow.enqueue",
        tiara_preview_session: { sessionId: 42, generation: "invalid", role: "sheet-web" },
      });

      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
      });
      const result = yield* Effect.exit(
        authorizer.requireAuthorizedBearerToken("malformed-preview-binding-token"),
      );
      expect(Exit.isFailure(result)).toBe(true);
    }),
  );

  it.live("denies a cached unexpired preview JWT after the HTTPS controller reports stop", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ issuer: "https://auth.example.com" }), {
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "preview-runner-client",
        exp: Math.floor(Date.now() / 1000) + 300,
        iss: "https://auth.example.com",
        scope: "workflow.enqueue",
        tiara_preview_session: {
          sessionId: "session-a",
          generation: 4,
          role: "sheet-workflows-runner",
        },
      });
      let active = true;
      let authorityCalls = 0;
      const httpClient = HttpClient.make((request) => {
        authorityCalls += 1;
        expect(request.url).toBe("https://preview-controller.dev/_internal/preview/v1/authorize");
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ authorized: active }), {
              headers: { "Content-Type": "application/json" },
            }),
          ),
        );
      });
      const previewSessionAuthority = makeHttpPreviewSessionAuthority({
        controllerUrl: "https://preview-controller.dev",
        authorityToken: Redacted.make("authority-token"),
        httpClient,
      });
      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
        requirePreviewSession: true,
        previewSessionAuthority,
      });
      yield* authorizer.requireAuthorizedBearerToken("cached-jwt-with-unexpired-exp");
      active = false;
      const denied = yield* Effect.exit(
        authorizer.requireAuthorizedBearerToken("cached-jwt-with-unexpired-exp"),
      );
      expect(Exit.isFailure(denied)).toBe(true);
      expect(authorityCalls).toBe(2);
      expect(verifyAccessToken).toHaveBeenCalledTimes(1);
    }),
  );

  it.live("allows a stopped preview JWT only for its exact accepted target work", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ issuer: "https://auth.example.com" }), {
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "preview-runner-client",
        exp: Math.floor(Date.now() / 1000) + 300,
        iss: "https://auth.example.com",
        scope: "workflow.enqueue",
        tiara_preview_session: {
          sessionId: "session-a",
          generation: 4,
          role: "sheet-workflows-runner",
        },
      });
      const authorizeExternalTargetWorkTransition = vi.fn(
        async ({ binding, clientId, workId }) =>
          binding.sessionId === "session-a" &&
          binding.generation === 4 &&
          binding.role === "sheet-workflows-runner" &&
          clientId === "preview-runner-client" &&
          workId === "accepted-work-a",
      );
      const authority = {
        requiresBinding: async () => true,
        authorize: async () => false,
        authorizeExternalTargetWorkTransition,
      };
      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
        requirePreviewSession: true,
        previewSessionAuthority: authority,
      });

      const activeDenied = yield* Effect.exit(
        authorizer.requireAuthorizedBearerToken("cached-fenced-workload-token"),
      );
      expect(Exit.isFailure(activeDenied)).toBe(true);

      const accepted = yield* authorizer.requireAuthorizedTargetWorkBearerToken!(
        "cached-fenced-workload-token",
        "accepted-work-a",
        "attempt-a",
      );
      expect(accepted.previewSession).toEqual({
        sessionId: "session-a",
        generation: 4,
        role: "sheet-workflows-runner",
      });
      const unrelated = yield* Effect.exit(
        authorizer.requireAuthorizedTargetWorkBearerToken!(
          "cached-fenced-workload-token",
          "unrelated-work",
          "attempt-unrelated",
        ),
      );

      expect(Exit.isFailure(unrelated)).toBe(true);
      expect(authorizeExternalTargetWorkTransition).toHaveBeenNthCalledWith(1, {
        binding: {
          sessionId: "session-a",
          generation: 4,
          role: "sheet-workflows-runner",
        },
        clientId: "preview-runner-client",
        workId: "accepted-work-a",
        admissionAttemptId: "attempt-a",
      });
      expect(authorizeExternalTargetWorkTransition).toHaveBeenCalledTimes(2);
      expect(verifyAccessToken).toHaveBeenCalledTimes(1);
    }),
  );

  it.live("uses only persisted accepted-work authority for stopped trigger and smoke work", () =>
    Effect.gen(function* () {
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ issuer: "https://auth.example.com" }), {
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
      verifyAccessToken.mockResolvedValue({
        aud: "sheet-workflows",
        azp: "preview-runner-client",
        exp: Math.floor(Date.now() / 1000) + 300,
        iss: "https://auth.example.com",
        scope: "workflow.enqueue",
        tiara_preview_session: {
          sessionId: "session-a",
          generation: 4,
          role: "sheet-workflows-runner",
        },
      });
      const authorizeAcceptedWorkTransition = vi.fn(
        async ({ binding, clientId, kind, workId }) =>
          binding.sessionId === "session-a" &&
          binding.generation === 4 &&
          binding.role === "sheet-workflows-runner" &&
          clientId === "preview-runner-client" &&
          ((kind === "trigger" && workId === "trigger-work-a") ||
            (kind === "smoke" && workId === `owned-smoke:${"a".repeat(64)}`)),
      );
      const authorizer = yield* makeOAuthResourceTokenAuthorizer({
        issuer: "http://sheet-auth-service",
        audience: "sheet-workflows",
        requiredScopes: ["workflow.enqueue"],
        requirePreviewSession: true,
        previewSessionAuthority: {
          requiresBinding: async () => true,
          authorize: async () => false,
          authorizeAcceptedWorkTransition,
        },
      });

      const activeDenied = yield* Effect.exit(
        authorizer.requireAuthorizedBearerToken("cached-fenced-workload-token"),
      );
      expect(Exit.isFailure(activeDenied)).toBe(true);
      const trigger = yield* authorizer.requireAuthorizedAcceptedWorkBearerToken!(
        "cached-fenced-workload-token",
        "trigger",
        "trigger-work-a",
      );
      const smoke = yield* authorizer.requireAuthorizedAcceptedWorkBearerToken!(
        "cached-fenced-workload-token",
        "smoke",
        `owned-smoke:${"a".repeat(64)}`,
      );
      expect(trigger.previewSession?.generation).toBe(4);
      expect(smoke.previewSession?.sessionId).toBe("session-a");
      const unrelated = yield* Effect.exit(
        authorizer.requireAuthorizedAcceptedWorkBearerToken!(
          "cached-fenced-workload-token",
          "trigger",
          "unrelated-work",
        ),
      );
      expect(Exit.isFailure(unrelated)).toBe(true);
      expect(authorizeAcceptedWorkTransition).toHaveBeenCalledTimes(3);
      expect(verifyAccessToken).toHaveBeenCalledTimes(1);
    }),
  );
});
