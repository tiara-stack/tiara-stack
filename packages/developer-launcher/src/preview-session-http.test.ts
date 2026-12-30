import { TestClock } from "effect/testing";
import { describe, expect, it } from "@effect/vitest";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import {
  Headers,
  HttpClient,
  HttpClientError,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
} from "effect/unstable/http";
import {
  makePreviewSessionControllerHttpClient,
  PreviewSessionControllerHttpRoutes,
  type PreviewSessionControllerHttpOptions,
} from "./preview-session-http";
import { PreviewSessionError, type PreviewSessionControllerApi } from "./preview-sessions";

const deadController = (): PreviewSessionControllerApi => ({
  watchFences: () => Effect.void,
  create: () => Effect.die("unexpected controller call"),
  status: () => Effect.die("unexpected controller call"),
  heartbeat: () => Effect.die("unexpected controller call"),
  resume: () => Effect.die("unexpected controller call"),
  requestRevision: () => Effect.die("unexpected controller call"),
  activate: () => Effect.die("unexpected controller call"),
  authorizeWorkEndpoint: () => Effect.die("unexpected controller call"),
  stop: () => Effect.die("unexpected controller call"),
  stopSupervised: () => Effect.die("unexpected controller call"),
  admit: () => Effect.die("unexpected controller call"),
  settle: () => Effect.die("unexpected controller call"),
  authorizeCredential: () => Effect.die("unexpected controller call"),
  authorizeCredentialIssue: () => Effect.die("unexpected controller call"),
  releaseCredentialIssue: () => Effect.die("unexpected controller call"),
  registerCredentialIdentity: () => Effect.die("unexpected controller call"),
  authorizeWorkload: () => Effect.die("unexpected controller call"),
  isPreviewOAuthClient: () => Effect.die("unexpected controller call"),
  authorizeCredentialRemoval: () => Effect.die("unexpected controller call"),
  removeCredentialIdentity: () => Effect.die("unexpected controller call"),
  isCredentialIdentityRegistered: () => Effect.die("unexpected controller call"),
  admitWorkload: () => Effect.die("unexpected controller call"),
  findWorkloadAdmission: () => Effect.die("unexpected controller call"),
  settleWorkload: () => Effect.die("unexpected controller call"),
});

const makeHandler = (
  controller: PreviewSessionControllerApi,
  authenticateWorkload: PreviewSessionControllerHttpOptions["authenticateWorkload"],
) =>
  PreviewSessionControllerHttpRoutes(controller, {
    authorityToken: Redacted.make("auth-authority-token"),
    administrationToken: Redacted.make("controller-admin-token"),
    authenticateWorkload,
  }).pipe(Layer.provide(HttpRouter.layer));

describe("preview session controller HTTP routes", () => {
  it("refuses to configure routes with empty controller credentials", () => {
    expect(() =>
      PreviewSessionControllerHttpRoutes(deadController(), {
        authorityToken: Redacted.make(""),
        administrationToken: Redacted.make("admin-token"),
        authenticateWorkload: () => Effect.fail(new PreviewSessionError({ reason: "unused" })),
      }),
    ).toThrow("tokens must be configured");
  });

  it.effect("returns a client error for invalid authority request bodies", () =>
    Effect.gen(function* () {
      let authorizeCalls = 0;
      const controller: PreviewSessionControllerApi = {
        ...deadController(),
        authorizeWorkload: () => {
          authorizeCalls += 1;
          return Effect.die("invalid request reached the controller");
        },
      };
      const handler = yield* HttpRouter.toHttpEffect(
        makeHandler(controller, () => Effect.fail(new PreviewSessionError({ reason: "unused" }))),
      );
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/_internal/preview/v1/authorize", {
              method: "POST",
              headers: { authorization: "Bearer auth-authority-token" },
              body: JSON.stringify({ clientId: "client-a" }),
            }),
          ),
        ),
      );
      expect(response.status).toBe(400);
      expect(authorizeCalls).toBe(0);
    }),
  );

  it.effect("rejects unauthorized controller administration and settlement calls", () =>
    Effect.gen(function* () {
      let adminCalls = 0;
      let settlementCalls = 0;
      const controller: PreviewSessionControllerApi = {
        ...deadController(),
        removeCredentialIdentity: () => {
          adminCalls += 1;
          return Effect.void;
        },
        settleWorkload: () => {
          settlementCalls += 1;
          return Effect.void;
        },
      };
      const handler = yield* HttpRouter.toHttpEffect(
        makeHandler(controller, () =>
          Effect.fail(new PreviewSessionError({ reason: "bad-token" })),
        ),
      );
      const adminResponse = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/_internal/preview/v1/credential/removal/complete", {
              method: "POST",
              headers: { authorization: "Bearer wrong" },
              body: JSON.stringify({
                id: "session-a",
                generation: 1,
                role: "sheet-web",
                oauthClientId: "client-a",
                serviceAccount: "tiara-dev/preview-a-web",
              }),
            }),
          ),
        ),
      );
      const settleResponse = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/_internal/preview/v1/work/settle", {
              method: "POST",
              headers: { authorization: "Bearer wrong" },
              body: JSON.stringify({
                admissionId: "admission-a",
                sessionId: "session-a",
                generation: 1,
                role: "sheet-web",
                oauthClientId: "client-a",
                groupId: "application-zero",
                invocationId: "invocation-a",
                continuationId: null,
                endpoint: "endpoint-a",
                target: "target-a",
              }),
            }),
          ),
        ),
      );
      expect(adminResponse.status).toBe(401);
      expect(settleResponse.status).toBe(401);
      expect(adminCalls).toBe(0);
      expect(settlementCalls).toBe(0);
    }),
  );

  it.effect("uses separate admin and workload tokens over an HTTPS-only client", () =>
    Effect.gen(function* () {
      const root = "https://preview-controller.dev/_internal/preview/v1";
      const responses = [
        {
          path: "/credential/issue/reserve",
          body: {
            reservationId: "issue-reservation-a",
            session: {
              id: "session-a",
              owner: "owner",
              checkout: "/checkout",
              resources: {},
              manifests: { "sheet-web": "sha256:web" },
              requestedRevision: "rev-a",
              activeRevision: null,
              phase: "pending",
              generation: 1,
              leaseDeadline: 100_000,
              lastRenewedAt: 0,
              supervisorLeaseUntil: 30_000,
              unsettled: 0,
              endedAt: null,
            },
          },
        },
        { path: "/credential/register", body: { registered: true } },
        { path: "/credential/issue/release", body: { released: true } },
        {
          path: "/work/admit",
          body: {
            admissionId: "admission-a",
            sessionId: "session-a",
            generation: 1,
            role: "sheet-web",
            oauthClientId: "web-client-a",
            groupId: "application-zero",
            invocationId: "invoke-a",
            continuationId: null,
            endpoint: "endpoint-a",
            target: "target-a",
          },
        },
        { path: "/work/settle", body: { settled: true, admissionId: "admission-a" } },
      ];
      const observations: Array<{
        readonly url: string;
        readonly authorization: string | undefined;
      }> = [];
      const httpClient = HttpClient.make((request) => {
        observations.push({
          url: request.url,
          authorization: Option.getOrUndefined(Headers.get(request.headers, "authorization")),
        });
        const expected = responses[observations.length - 1];
        if (!expected) return Effect.die(new Error("Unexpected controller request"));
        expect(request.method).toBe("POST");
        expect(request.url).toBe(root + expected.path);
        const responseBody = expected.body;
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(responseBody), {
              headers: { "Content-Type": "application/json" },
            }),
          ),
        );
      });
      const client = makePreviewSessionControllerHttpClient({
        controllerUrl: "https://preview-controller.dev/base",
        administrationToken: Redacted.make("admin-only-token"),
        workloadToken: Redacted.make("workload-only-token"),
        httpClient,
      });
      const reservation = yield* client.authorizeCredentialIssue("session-a", 1, "sheet-web");
      yield* client.registerCredentialIdentity({
        id: "session-a",
        generation: 1,
        role: "sheet-web",
        reservationId: reservation.reservationId,
        credentialName: "preview-admission",
        serviceAccount: "tiara-dev/preview-a-web",
        oauthClientId: "web-client-a",
        credentialFile: "/private/session-a/web/token",
      });
      yield* client.releaseCredentialIssue({
        id: "session-a",
        generation: 1,
        role: "sheet-web",
        reservationId: reservation.reservationId,
      });
      const admission = yield* client.admitWorkload({
        groupId: "application-zero",
        invocationId: "invoke-a",
        continuationId: null,
        endpoint: "endpoint-a",
        target: "target-a",
      });
      yield* client.settleWorkload(admission);
      expect(observations.map(({ authorization }) => authorization)).toEqual([
        "Bearer admin-only-token",
        "Bearer admin-only-token",
        "Bearer admin-only-token",
        "Bearer workload-only-token",
        "Bearer admission-a",
      ]);
      expect(observations.every(({ url }) => url.startsWith("https://"))).toBe(true);
      expect(() =>
        makePreviewSessionControllerHttpClient({
          controllerUrl: "http://preview-controller.dev",
          administrationToken: Redacted.make("admin-only-token"),
          workloadToken: Redacted.make("workload-only-token"),
          httpClient,
        }),
      ).toThrow("HTTPS");
    }),
  );

  it.effect(
    "settles an exact prior admission with its one-time capability after workload auth ends",
    () =>
      Effect.gen(function* () {
        let settlementCalls = 0;
        const controller: PreviewSessionControllerApi = {
          ...deadController(),
          settleWorkload: (admission) => {
            settlementCalls += 1;
            expect(admission.target).toBe("target-a");
            return Effect.void;
          },
        };
        const handler = yield* HttpRouter.toHttpEffect(
          makeHandler(controller, () =>
            Effect.fail(new PreviewSessionError({ reason: "session-stopped" })),
          ),
        );
        const response = yield* handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("http://localhost/_internal/preview/v1/work/settle", {
                method: "POST",
                headers: { authorization: "Bearer admission-a" },
                body: JSON.stringify({
                  admissionId: "admission-a",
                  sessionId: "session-a",
                  generation: 4,
                  role: "sheet-workflows-runner",
                  oauthClientId: "runner-client-a",
                  groupId: "workflow-execution",
                  invocationId: "invocation-a",
                  continuationId: "continuation-a",
                  endpoint: "endpoint-a",
                  target: "target-a",
                }),
              }),
            ),
          ),
        );
        expect(response.status).toBe(200);
        expect(settlementCalls).toBe(1);
      }),
  );
});
describe("controller client response lifecycle", () => {
  const makeClient = (httpClient: HttpClient.HttpClient) =>
    makePreviewSessionControllerHttpClient({
      controllerUrl: "https://preview-controller.dev",
      administrationToken: Redacted.make("admin-token"),
      workloadToken: Redacted.make("workload-token"),
      httpClient,
    });

  const releaseCredentialIssue = {
    id: "session-a",
    generation: 1,
    role: "sheet-web" as const,
    reservationId: "reservation-a",
  };
  for (const stalled of [false, true]) {
    it.effect("rejects unread responses promptly with stalled cancellation: " + stalled, () =>
      Effect.gen(function* () {
        let cancelled = 0;
        let release: (() => void) | undefined;
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        const body = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
            },
            cancel() {
              cancelled++;
              if (stalled) return pending;
            },
          },
          { highWaterMark: 0 },
        );
        const client = makeClient(
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(body, { status: 403 })),
            ),
          ),
        );
        const fiber = yield* Effect.forkChild(
          Effect.flip(client.releaseCredentialIssue(releaseCredentialIssue)),
        );
        yield* TestClock.adjust(Duration.millis(1));
        const prompt = fiber.pollUnsafe() !== undefined;
        release?.();
        expect(prompt).toBe(true);
        expect(yield* Fiber.join(fiber)).toMatchObject({ reason: "controller-request-denied" });
        expect(cancelled).toBe(1);
      }),
    );
  }

  for (const interrupt of [false, true]) {
    it.effect(
      "bounds a stalled body after four seconds of execution, caller interrupt: " + interrupt,
      () =>
        Effect.gen(function* () {
          let calls = 0;
          let reading = false;
          let cancelled = false;
          const started = yield* Deferred.make<void>();
          const respond = yield* Deferred.make<void>();
          const body = new ReadableStream<Uint8Array>(
            {
              pull() {
                reading = true;
                return new Promise<void>(() => undefined);
              },
              cancel() {
                cancelled = true;
              },
            },
            { highWaterMark: 0 },
          );
          const client = makeClient(
            HttpClient.make((request) => {
              calls++;
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(respond)),
                Effect.as(HttpClientResponse.fromWeb(request, new Response(body))),
              );
            }),
          );
          const fiber = yield* Effect.forkChild(
            client.releaseCredentialIssue(releaseCredentialIssue),
          );
          yield* Deferred.await(started);
          yield* TestClock.adjust(Duration.seconds(4));
          expect(reading).toBe(false);
          yield* Deferred.succeed(respond, undefined);
          yield* TestClock.adjust(Duration.millis(999));
          expect(reading).toBe(true);
          expect(fiber.pollUnsafe()).toBeUndefined();
          if (interrupt) yield* Fiber.interrupt(fiber);
          else yield* TestClock.adjust(Duration.millis(1));
          const exit = fiber.pollUnsafe();
          if (!exit) yield* Fiber.interrupt(fiber);
          if (!exit || !Exit.isFailure(exit))
            return yield* Effect.die("expected failure by deadline");
          if (interrupt) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
          else
            expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toMatchObject({
              reason: "controller-request-failed",
            });
          expect(cancelled).toBe(true);
          expect(calls).toBe(1);
        }),
    );
  }

  it.effect("preserves request encoding, transport and response contracts", () =>
    Effect.gen(function* () {
      let calls = 0;
      const client = makeClient(
        HttpClient.make((request) => {
          calls++;
          if (calls === 1)
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request }),
              }),
            );
          const responses = ["{", '{"released":false}', '{"released":true}'];
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(responses[calls - 2])),
          );
        }),
      );
      const release = () => client.releaseCredentialIssue(releaseCredentialIssue);
      expect(
        yield* Effect.flip(
          client.releaseCredentialIssue({ ...releaseCredentialIssue, reservationId: "" }),
        ),
      ).toMatchObject({ reason: "request-encoding-failed" });
      expect(calls).toBe(0);
      expect(yield* Effect.flip(release())).toMatchObject({ reason: "controller-request-failed" });
      for (let i = 0; i < 2; i++)
        expect(yield* Effect.flip(release())).toMatchObject({
          reason: "invalid-controller-response",
        });
      yield* release();
      expect(calls).toBe(4);
    }),
  );
});

it.effect("leaves browser target work unmounted on the default controller", () =>
  Effect.gen(function* () {
    const handler = yield* HttpRouter.toHttpEffect(
      makeHandler(deadController(), () => Effect.die("unexpected authentication")),
    );
    for (const path of [
      "target/work/admit",
      "target/work/settle",
      "target/work/quarantine",
      "target/work/release-rejected",
      "target/work/authorize-transition",
      "accepted-work/authorize-transition",
    ]) {
      const request = new Request("https://controller.invalid/_internal/preview/v1/" + path, {
        method: "POST",
      });
      const result = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request),
        ),
        Effect.result,
      );
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") expect(result.failure.reason._tag).toBe("RouteNotFound");
    }
  }),
);
