import { issuedRegistration } from "./runner-cleanup";
import { it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Deferred, Duration, Effect, Fiber, FileSystem, Layer, Path } from "effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";
import { SqlClient } from "effect/unstable/sql";
import type * as SqlClientType from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import {
  makePreviewSessionController,
  makePreviewSessionAuthority,
  dispatchPreviewSessionProtocol,
  PreviewSessionController,
  type PreviewSessionControllerApi,
  previewSessionHeartbeatMs,
  previewSessionHeartbeatFailureLimit,
  previewSessionLeaseMs,
  previewSupervisorLeaseMs,
  PreviewSessionError,
  supervisePreviewSessionLease,
  timeoutPreviewSessionHeartbeat,
} from "./preview-sessions";

const withController = <A, E>(
  run: (now: { value: number }) => Effect.Effect<A, E, SqlClientType.SqlClient>,
) => {
  const now = { value: 1_000_000 };
  return run(now).pipe(
    Effect.provide(
      Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
    ),
  );
};

it.live("returns malformed persisted session rows as typed protocol failures", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: {},
        requestedRevision: "rev-a",
      });
      expect((yield* controller.status(created.session.id)).id).toBe(created.session.id);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE preview_sessions SET resource_ids='{' WHERE id=${created.session.id}`;

      const result = yield* Effect.exit(
        Effect.result(
          dispatchPreviewSessionProtocol(controller, {
            _tag: "Status",
            id: created.session.id,
          }),
        ),
      );

      expect(Exit.isSuccess(result)).toBe(true);
      if (Exit.isFailure(result)) return;
      expect(result.value._tag).toBe("Failure");
      if (result.value._tag === "Failure") {
        expect(result.value.failure).toBeInstanceOf(PreviewSessionError);
        expect(result.value.failure.reason).toBe("invalid-session-row");
      }
    }),
  ),
);

it.live("returns malformed existing workload identities as typed controller failures", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const manifests = { "sheet-workflows-runner": "sha256:runner" };
      const validSession = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests,
        requestedRevision: "rev-a",
      });
      const validReservation = yield* controller.authorizeCredentialIssue(
        validSession.session.id,
        validSession.session.generation,
        "sheet-workflows-runner",
      );
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO preview_session_workload_identities (session_id, generation, role, credential_name, service_account, oauth_client_id, credential_file) VALUES (${validSession.session.id}, ${validSession.session.generation}, ${"sheet-workflows-runner"}, ${"workload-identity"}, ${"tiara-stack-dev/preview-session-runner"}, ${"preview-session-runner-client"}, ${"/managed/session/runner/token"})`;
      const validExistingResult = yield* Effect.result(
        controller.registerCredentialIdentity({
          id: validSession.session.id,
          generation: validSession.session.generation,
          role: "sheet-workflows-runner",
          reservationId: validReservation.reservationId,
          credentialName: "workload-identity",
          serviceAccount: "tiara-stack-dev/preview-session-runner",
          oauthClientId: "preview-session-runner-client",
          credentialFile: "/managed/session/runner/token",
        }),
      );
      expect(validExistingResult._tag).toBe("Success");
      expect((yield* controller.status(validSession.session.id)).phase).toBe("pending");

      const malformedSession = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests,
        requestedRevision: "rev-a",
      });
      const malformedReservation = yield* controller.authorizeCredentialIssue(
        malformedSession.session.id,
        malformedSession.session.generation,
        "sheet-workflows-runner",
      );
      yield* sql`INSERT INTO preview_session_workload_identities (session_id, generation, role, credential_name, service_account, oauth_client_id, credential_file) VALUES (${malformedSession.session.id}, ${malformedSession.session.generation}, ${"sheet-workflows-runner"}, CAST(X'01' AS BLOB), ${"tiara-stack-dev/preview-session-runner"}, ${"preview-session-runner-client"}, ${"/managed/session/runner/token"})`;

      const malformedResult = yield* Effect.exit(
        Effect.result(
          controller.registerCredentialIdentity({
            id: malformedSession.session.id,
            generation: malformedSession.session.generation,
            role: "sheet-workflows-runner",
            reservationId: malformedReservation.reservationId,
            credentialName: "workload-identity",
            serviceAccount: "tiara-stack-dev/preview-session-runner",
            oauthClientId: "preview-session-runner-client",
            credentialFile: "/managed/session/runner/token",
          }),
        ),
      );

      expect(Exit.isSuccess(malformedResult)).toBe(true);
      if (Exit.isFailure(malformedResult)) return;
      expect(malformedResult.value._tag).toBe("Failure");
      if (malformedResult.value._tag === "Failure") {
        expect(malformedResult.value.failure).toBeInstanceOf(PreviewSessionError);
        expect(malformedResult.value.failure.reason).toBe("invalid-workload-identity-row");
      }
      expect((yield* controller.status(malformedSession.session.id)).phase).toBe("pending");
    }),
  ),
);

it.live("persists pending sessions and fences writes after restart and resume", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const firstController = yield* makePreviewSessionController(() => value);
      const created = yield* firstController.create({
        owner: "developer@example.test",
        checkout: "/worktrees/change",
        manifests: { "sheet-auth": "sha256:manifest" },
        requestedRevision: "rev-a",
      });
      expect(created.session.phase).toBe("pending");
      expect(created.session.generation).toBe(1);
      expect(created.session.leaseDeadline).toBe(value + previewSessionLeaseMs);

      const restartedController = yield* makePreviewSessionController(() => value);
      const beforeResume = yield* restartedController.status(created.session.id);
      expect(beforeResume.lastRenewedAt).toBe(value);
      value += previewSupervisorLeaseMs;
      const resumed = yield* restartedController.resume(created.session.id, created.ownerIdentity);
      expect(resumed.session.generation).toBe(2);
      expect(resumed.session.leaseDeadline).toBe(created.session.leaseDeadline);
      expect(resumed.session.lastRenewedAt).toBe(created.session.lastRenewedAt);
      const concurrentResume = yield* Effect.exit(
        restartedController.resume(created.session.id, created.ownerIdentity),
      );
      expect(concurrentResume._tag).toBe("Failure");
      const staleWrite = yield* Effect.exit(
        restartedController.heartbeat(created.session.id, created.supervisorIdentity, 1),
      );
      expect(staleWrite._tag).toBe("Failure");
      const active = yield* restartedController.activate(
        created.session.id,
        2,
        resumed.supervisorIdentity,
        "rev-a",
      );
      expect(active.phase).toBe("active");
      const admitted = yield* restartedController.admit(created.session.id, 2);
      expect(admitted.activeRevision).toBe("rev-a");
      expect(admitted.unsettled).toBe(1);
      value += 30_000;
      const recovered = yield* restartedController.resume(
        created.session.id,
        created.ownerIdentity,
      );
      expect(recovered.session.phase).toBe("pending");
      expect(recovered.session.generation).toBe(3);
      expect(recovered.session.leaseDeadline).toBe(created.session.leaseDeadline);
      expect(recovered.session.lastRenewedAt).toBe(created.session.lastRenewedAt);
      const oldSupervisor = yield* Effect.exit(
        restartedController.heartbeat(created.session.id, resumed.supervisorIdentity, 3),
      );
      expect(oldSupervisor._tag).toBe("Failure");
      const ownerCannotRenew = yield* Effect.exit(
        restartedController.heartbeat(created.session.id, created.ownerIdentity, 3),
      );
      expect(ownerCannotRenew._tag).toBe("Failure");
      yield* restartedController.settle(created.session.id, 2);
      expect((yield* restartedController.status(created.session.id)).unsettled).toBe(0);
      const staleSettlement = yield* Effect.exit(restartedController.settle(created.session.id, 2));
      expect(staleSettlement._tag).toBe("Failure");
    }),
  ),
);

it.live("preserves a compatible sheet-web session generation on resume", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const created = yield* controller.create({
        owner: "developer@example.test",
        checkout: "/worktrees/web",
        manifests: { "sheet-web": "sha256:manifest" },
        requestedRevision: "rev-a",
      });
      yield* controller.activate(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        "rev-a",
      );
      const staleNoOp = yield* Effect.exit(
        controller.requestRevision(
          created.session.id,
          created.session.generation,
          created.ownerIdentity,
          "rev-a",
        ),
      );
      expect(staleNoOp._tag).toBe("Failure");
      value += previewSupervisorLeaseMs;
      const resumed = yield* controller.resume(
        created.session.id,
        created.ownerIdentity,
        created.supervisorIdentity,
      );
      expect(resumed.session.phase).toBe("pending");
      expect(resumed.session.generation).toBe(created.session.generation);
      expect(resumed.supervisorIdentity).not.toBe(created.supervisorIdentity);
      const oldHeartbeat = yield* Effect.exit(
        controller.heartbeat(
          created.session.id,
          created.supervisorIdentity,
          created.session.generation,
        ),
      );
      expect(oldHeartbeat._tag).toBe("Failure");
      const oldRevision = yield* Effect.exit(
        controller.requestRevision(
          created.session.id,
          created.session.generation,
          created.supervisorIdentity,
          "rev-b",
        ),
      );
      expect(oldRevision._tag).toBe("Failure");
      const staleStop = yield* Effect.exit(
        controller.stopSupervised(
          created.session.id,
          created.supervisorIdentity,
          created.session.generation,
        ),
      );
      expect(staleStop._tag).toBe("Failure");
      expect((yield* controller.status(created.session.id)).phase).toBe("pending");
      const activated = yield* controller.activate(
        created.session.id,
        resumed.session.generation,
        resumed.supervisorIdentity,
        resumed.session.requestedRevision,
      );
      expect(activated.generation).toBe(created.session.generation);
      const noOpRevision = yield* controller.requestRevision(
        created.session.id,
        resumed.session.generation,
        resumed.supervisorIdentity,
        "rev-a",
      );
      expect(noOpRevision.phase).toBe("active");
      expect(noOpRevision.activeRevision).toBe("rev-a");
      const staleNoOpAfterResume = yield* Effect.exit(
        controller.requestRevision(
          created.session.id,
          resumed.session.generation,
          created.supervisorIdentity,
          "rev-a",
        ),
      );
      expect(staleNoOpAfterResume._tag).toBe("Failure");
      const currentStop = yield* controller.stopSupervised(
        created.session.id,
        resumed.supervisorIdentity,
        resumed.session.generation,
      );
      expect(currentStop.phase).toBe("ended");
    }),
  ),
);

it.effect("renews on the test clock and cancels with its owning supervisor fiber", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const controller = yield* makePreviewSessionController(now);
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      manifests: {},
      requestedRevision: "rev-a",
    });
    const fiber = yield* supervisePreviewSessionLease(
      created.session.id,
      created.supervisorIdentity,
      1,
    ).pipe(Effect.provideService(PreviewSessionController, controller), Effect.forkChild);
    yield* Effect.yieldNow;
    yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
    const renewed = yield* controller.status(created.session.id);
    expect(renewed.lastRenewedAt).toBe(previewSessionHeartbeatMs);
    yield* Fiber.interrupt(fiber);
    const renewedAtInterrupt = renewed.lastRenewedAt;
    yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
    const after = yield* controller.status(created.session.id);
    expect(after.lastRenewedAt).toBe(renewedAtInterrupt);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        TestClock.layer(),
      ),
    ),
  ),
);

it.effect("retries a transient lease heartbeat and exits once the session is ended", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const controller = yield* makePreviewSessionController(() =>
      testClock.currentTimeMillisUnsafe(),
    );
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      manifests: {},
      requestedRevision: "rev-a",
    });
    yield* controller.activate(
      created.session.id,
      created.session.generation,
      created.supervisorIdentity,
      "rev-a",
    );
    let failuresRemaining = 1;
    let heartbeatCalls = 0;
    const flakyController = {
      ...controller,
      heartbeat: (id: string, supervisorIdentity: string, generation: number) => {
        heartbeatCalls += 1;
        if (failuresRemaining > 0) {
          failuresRemaining -= 1;
          return Effect.fail(new PreviewSessionError({ reason: "transient-heartbeat" }));
        }
        return controller.heartbeat(id, supervisorIdentity, generation);
      },
    } satisfies PreviewSessionControllerApi;
    const fiber = yield* supervisePreviewSessionLease(
      created.session.id,
      created.supervisorIdentity,
      created.session.generation,
    ).pipe(Effect.provideService(PreviewSessionController, flakyController), Effect.forkChild);
    yield* Effect.yieldNow;
    expect(heartbeatCalls).toBe(1);
    yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
    yield* Effect.yieldNow;
    expect(heartbeatCalls).toBe(2);
    expect((yield* controller.status(created.session.id)).phase).toBe("active");
    expect((yield* controller.status(created.session.id)).lastRenewedAt).toBe(
      previewSessionHeartbeatMs,
    );

    yield* controller.stopSupervised(
      created.session.id,
      created.supervisorIdentity,
      created.session.generation,
    );
    yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
    yield* Effect.yieldNow;
    const endedExit = yield* Effect.exit(Fiber.join(fiber));
    expect(Exit.isSuccess(endedExit)).toBe(true);
    expect((yield* controller.status(created.session.id)).phase).toBe("ended");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        TestClock.layer(),
      ),
    ),
  ),
);

it.effect("ends a fenced supervisor without retrying or ending the live session", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const controller = yield* makePreviewSessionController(() =>
      testClock.currentTimeMillisUnsafe(),
    );
    const fencedReasons = [
      "stale-supervisor",
      "identity-mismatch",
      "lease-expired-or-fenced",
    ] as const;

    for (const reason of fencedReasons) {
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: {},
        requestedRevision: "rev-a",
      });
      yield* controller.activate(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        "rev-a",
      );
      let heartbeatCalls = 0;
      const fencedController = {
        ...controller,
        heartbeat: () => {
          heartbeatCalls += 1;
          return Effect.fail(new PreviewSessionError({ reason }));
        },
      } satisfies PreviewSessionControllerApi;
      const fiber = yield* supervisePreviewSessionLease(
        created.session.id,
        created.supervisorIdentity,
        created.session.generation,
      ).pipe(Effect.provideService(PreviewSessionController, fencedController), Effect.forkChild);

      yield* Effect.yieldNow;
      const supervisorExit = yield* Effect.exit(Fiber.join(fiber));
      expect(Exit.isSuccess(supervisorExit)).toBe(true);
      expect(heartbeatCalls).toBe(1);
      const current = yield* controller.status(created.session.id);
      expect(current.phase).toBe("active");
      expect(current.endedAt).toBeNull();
      yield* controller.stop(created.session.id, created.ownerIdentity);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        TestClock.layer(),
      ),
    ),
  ),
);

it.effect("ends a rotated same-generation supervisor while its resumed session stays live", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const controller = yield* makePreviewSessionController(() =>
      testClock.currentTimeMillisUnsafe(),
    );
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      manifests: { "sheet-web": "sha256:manifest" },
      requestedRevision: "rev-a",
    });
    yield* TestClock.adjust(Duration.millis(previewSupervisorLeaseMs));
    const resumed = yield* controller.resume(
      created.session.id,
      created.ownerIdentity,
      created.supervisorIdentity,
    );
    expect(resumed.session.generation).toBe(created.session.generation);
    expect(resumed.supervisorIdentity).not.toBe(created.supervisorIdentity);

    let heartbeatCalls = 0;
    const countingController = {
      ...controller,
      heartbeat: (id: string, supervisorIdentity: string, generation: number) => {
        heartbeatCalls += 1;
        return controller.heartbeat(id, supervisorIdentity, generation);
      },
    } satisfies PreviewSessionControllerApi;
    const oldSupervisor = yield* supervisePreviewSessionLease(
      created.session.id,
      created.supervisorIdentity,
      created.session.generation,
    ).pipe(Effect.provideService(PreviewSessionController, countingController), Effect.forkChild);

    yield* Effect.yieldNow;
    const supervisorExit = yield* Effect.exit(Fiber.join(oldSupervisor));
    expect(Exit.isSuccess(supervisorExit)).toBe(true);
    expect(heartbeatCalls).toBe(1);
    const current = yield* controller.status(created.session.id);
    expect(current.phase).toBe("pending");
    expect(current.generation).toBe(created.session.generation);
    expect(current.endedAt).toBeNull();
    yield* controller.stop(created.session.id, created.ownerIdentity);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        TestClock.layer(),
      ),
    ),
  ),
);

it.effect("surfaces a lease supervisor after bounded unresponsive heartbeat effects", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const controller = yield* makePreviewSessionController(() =>
      testClock.currentTimeMillisUnsafe(),
    );
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      manifests: {},
      requestedRevision: "rev-a",
    });
    yield* controller.activate(
      created.session.id,
      created.session.generation,
      created.supervisorIdentity,
      "rev-a",
    );
    let heartbeatCalls = 0;
    let statusCalls = 0;
    const unavailableController = {
      ...controller,
      heartbeat: () => {
        heartbeatCalls += 1;
        return timeoutPreviewSessionHeartbeat(Effect.never);
      },
      status: (id: string) => {
        statusCalls += 1;
        return controller.status(id);
      },
    } satisfies PreviewSessionControllerApi;
    const fiber = yield* supervisePreviewSessionLease(
      created.session.id,
      created.supervisorIdentity,
      created.session.generation,
    ).pipe(
      Effect.provideService(PreviewSessionController, unavailableController),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    for (let failure = 1; failure <= previewSessionHeartbeatFailureLimit; failure += 1) {
      yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
      yield* Effect.yieldNow;
      if (failure < previewSessionHeartbeatFailureLimit) {
        yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
        yield* Effect.yieldNow;
      }
    }

    const terminal = yield* Effect.forkChild(
      Effect.timeoutOption(Fiber.await(fiber), Duration.millis(1)),
    );
    yield* Effect.yieldNow;
    yield* TestClock.adjust(Duration.millis(1));
    const terminalExit = yield* Fiber.join(terminal);
    if (Option.isNone(terminalExit)) yield* Fiber.interrupt(fiber);
    expect(Option.isSome(terminalExit)).toBe(true);
    const current = yield* controller.status(created.session.id);
    expect(current.phase).toBe("active");
    yield* controller.stop(created.session.id, created.ownerIdentity);
    if (Option.isNone(terminalExit)) return;

    expect(heartbeatCalls).toBe(previewSessionHeartbeatFailureLimit);
    expect(statusCalls).toBe(previewSessionHeartbeatFailureLimit);
    const supervisorExit = terminalExit.value;
    expect(Exit.isFailure(supervisorExit)).toBe(true);
    if (Exit.isFailure(supervisorExit))
      expect(Option.getOrUndefined(Cause.findErrorOption(supervisorExit.cause))).toMatchObject({
        reason: "lease-heartbeat-unconfirmed",
      });
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        TestClock.layer(),
      ),
    ),
  ),
);

it.effect("bounds the status read after heartbeat failures", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const controller = yield* makePreviewSessionController(() =>
      testClock.currentTimeMillisUnsafe(),
    );
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      manifests: {},
      requestedRevision: "rev-a",
    });
    yield* controller.activate(
      created.session.id,
      created.session.generation,
      created.supervisorIdentity,
      "rev-a",
    );
    let heartbeatCalls = 0;
    let statusCalls = 0;
    const unavailableController = {
      ...controller,
      heartbeat: () => {
        heartbeatCalls += 1;
        return Effect.fail(new PreviewSessionError({ reason: "transient-heartbeat" }));
      },
      status: () => {
        statusCalls += 1;
        return Effect.never;
      },
    } satisfies PreviewSessionControllerApi;
    const fiber = yield* supervisePreviewSessionLease(
      created.session.id,
      created.supervisorIdentity,
      created.session.generation,
    ).pipe(
      Effect.provideService(PreviewSessionController, unavailableController),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;

    for (let failure = 1; failure <= previewSessionHeartbeatFailureLimit; failure += 1) {
      yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
      yield* Effect.yieldNow;
      if (failure < previewSessionHeartbeatFailureLimit) {
        yield* TestClock.adjust(Duration.millis(previewSessionHeartbeatMs));
        yield* Effect.yieldNow;
      }
    }

    expect(heartbeatCalls).toBe(previewSessionHeartbeatFailureLimit);
    expect(statusCalls).toBe(previewSessionHeartbeatFailureLimit);
    const terminalObservation = yield* Effect.forkChild(
      Effect.timeoutOption(Fiber.await(fiber), Duration.millis(1)),
    );
    yield* Effect.yieldNow;
    yield* TestClock.adjust(Duration.millis(1));
    const terminal = yield* Fiber.join(terminalObservation);
    if (Option.isNone(terminal)) yield* Fiber.interrupt(fiber);
    expect(Option.isSome(terminal)).toBe(true);
    if (Option.isNone(terminal)) return;
    const terminalExit = terminal.value;
    expect(Exit.isFailure(terminalExit)).toBe(true);
    if (Exit.isFailure(terminalExit))
      expect(Option.getOrUndefined(Cause.findErrorOption(terminalExit.cause))).toMatchObject({
        reason: "lease-heartbeat-unconfirmed",
      });
    const current = yield* controller.status(created.session.id);
    expect(current.phase).toBe("active");
    expect(current.endedAt).toBeNull();
    yield* controller.stop(created.session.id, created.ownerIdentity);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        SqliteClient.layer({ filename: ":memory:" }),
        NodeServices.layer,
        TestClock.layer(),
      ),
    ),
  ),
);

it.live("fences readiness across requested workflow API source revisions", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: { "sheet-workflows-api": "sha256:api" },
        requestedRevision: "revision-a",
      });
      const active = yield* controller.activate(
        created.session.id,
        1,
        created.supervisorIdentity,
        "revision-a",
      );
      expect(active.phase).toBe("active");

      const requested = yield* controller.requestRevision(
        created.session.id,
        1,
        created.supervisorIdentity,
        "revision-b",
      );
      expect(requested.phase).toBe("starting");
      expect(requested.requestedRevision).toBe("revision-b");
      expect(requested.activeRevision).toBe("revision-a");

      const staleReady = yield* Effect.exit(
        controller.activate(created.session.id, 1, created.supervisorIdentity, "revision-a"),
      );
      expect(staleReady._tag).toBe("Failure");

      const ready = yield* controller.activate(
        created.session.id,
        1,
        created.supervisorIdentity,
        "revision-b",
      );
      expect(ready.phase).toBe("active");
      expect(ready.activeRevision).toBe("revision-b");
    }),
  ),
);

it.live("recovers a session after closing and reopening the durable SQLite store", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "preview-controller-" });
    const filename = pathService.join(directory, "sessions.sqlite");
    const now = { value: 2_000_000 };
    const created = yield* Effect.scoped(
      Effect.gen(function* () {
        const controller = yield* makePreviewSessionController(() => now.value);
        return yield* controller.create({
          owner: "developer@example.test",
          checkout: "/checkout/worktree",
          manifests: { "sheet-auth": "sha256:manifest" },
          requestedRevision: "rev-pending",
        });
      }).pipe(Effect.provide(Layer.mergeAll(SqliteClient.layer({ filename }), NodeServices.layer))),
    );
    now.value += previewSupervisorLeaseMs;
    const resumed = yield* Effect.scoped(
      Effect.gen(function* () {
        const controller = yield* makePreviewSessionController(() => now.value);
        const persisted = yield* controller.status(created.session.id);
        expect(persisted.owner).toBe("developer@example.test");
        expect(persisted.requestedRevision).toBe("rev-pending");
        expect(persisted.phase).toBe("pending");
        return yield* controller.resume(created.session.id, created.ownerIdentity);
      }).pipe(Effect.provide(Layer.mergeAll(SqliteClient.layer({ filename }), NodeServices.layer))),
    );
    expect(resumed.session.generation).toBe(2);
    expect(resumed.session.leaseDeadline).toBe(created.session.leaseDeadline);
    expect(resumed.session.lastRenewedAt).toBe(created.session.lastRenewedAt);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("does not let status renew a lease and closes admission at the deadline", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: { "sheet-web": "sha256:web" },
        requestedRevision: "rev-a",
      });
      expect(
        (yield* controller.authorizeCredential(created.session.id, 1, "sheet-web")).phase,
      ).toBe("pending");
      const wrongRole = yield* Effect.exit(
        controller.authorizeCredential(created.session.id, 1, "sheet-bot"),
      );
      expect(wrongRole._tag).toBe("Failure");
      yield* controller.activate(created.session.id, 1, created.supervisorIdentity, "rev-a");
      const deadline = value + previewSessionLeaseMs;
      value = deadline - 1;
      const before = yield* controller.status(created.session.id);
      expect(before.leaseDeadline).toBe(deadline);
      value = deadline;
      const status = yield* controller.status(created.session.id);
      expect(status.phase).toBe("expired");
      const denied = yield* Effect.exit(controller.admit(created.session.id, 1));
      expect(denied._tag).toBe("Failure");
    }),
  ),
);

it.live("makes stop idempotent and permanently closes admission", () =>
  withController(({ value }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const controller = yield* makePreviewSessionController(() => value);
        const created = yield* controller.create({
          owner: "owner",
          checkout: "/checkout",
          manifests: {},
          requestedRevision: "rev-a",
        });
        yield* controller.activate(
          created.session.id,
          created.session.generation,
          created.supervisorIdentity,
          "rev-a",
        );
        const fenceStarted = yield* Deferred.make<void>();
        const finishFence = yield* Deferred.make<void>();
        const fenceFinished = yield* Deferred.make<void>();
        yield* controller.watchFences(
          created.session.id,
          Effect.gen(function* () {
            yield* Deferred.succeed(fenceStarted, undefined);
            yield* Deferred.await(finishFence);
            yield* Deferred.succeed(fenceFinished, undefined);
          }),
        );
        const stopped = yield* controller.stop(created.session.id, created.ownerIdentity);
        yield* Deferred.await(fenceStarted);
        expect(yield* Deferred.isDone(fenceFinished)).toBe(false);
        yield* Deferred.succeed(finishFence, undefined);
        yield* Deferred.await(fenceFinished);
        const stoppedAgain = yield* controller.stop(created.session.id, created.ownerIdentity);
        expect(stoppedAgain.endedAt).toBe(stopped.endedAt);
        const admission = yield* Effect.exit(controller.admit(created.session.id, 1));
        expect(admission._tag).toBe("Failure");
        const credentialRenewal = yield* Effect.exit(
          controller.authorizeCredential(created.session.id, 1, "sheet-web"),
        );
        expect(credentialRenewal._tag).toBe("Failure");
      }),
    ),
  ),
);

it.live("does not stop a resumed generation with an earlier generation-bound stop", () =>
  withController((clock) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => clock.value);
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: {},
        requestedRevision: "rev-a",
      });
      yield* controller.activate(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        "rev-a",
      );

      clock.value += previewSupervisorLeaseMs + 1;
      const resumed = yield* controller.resume(created.session.id, created.ownerIdentity);
      expect(resumed.session.generation).toBe(created.session.generation + 1);
      expect(resumed.session.phase).toBe("pending");

      const staleStop = yield* Effect.exit(
        controller.stop(created.session.id, created.ownerIdentity, created.session.generation),
      );
      expect(Exit.isFailure(staleStop)).toBe(true);
      const current = yield* controller.status(created.session.id);
      expect(current.generation).toBe(resumed.session.generation);
      expect(current.phase).toBe("pending");
      expect(current.endedAt).toBeNull();
    }),
  ),
);

it.live(
  "binds auth exchange and resource checks to the recorded role client and live generation",
  () =>
    withController((clock) =>
      Effect.gen(function* () {
        const controller = yield* makePreviewSessionController(() => clock.value);
        const created = yield* controller.create({
          owner: "owner",
          checkout: "/checkout",
          manifests: { "sheet-workflows-runner": "sha256:runner" },
          requestedRevision: "rev-a",
        });
        const credentialIssue = yield* controller.authorizeCredentialIssue(
          created.session.id,
          created.session.generation,
          "sheet-workflows-runner",
        );
        yield* controller.registerCredentialIdentity({
          id: created.session.id,
          generation: 1,
          role: "sheet-workflows-runner",
          reservationId: credentialIssue.reservationId,
          credentialName: "workload-identity",
          serviceAccount: "tiara-stack-dev/preview-session-runner",
          oauthClientId: "preview-session-runner-client",
          credentialFile: "/managed/session/runner/token",
        });
        const authority = makePreviewSessionAuthority(controller);
        expect(
          yield* Effect.promise(() => authority.requiresBinding("preview-session-runner-client")),
        ).toBe(true);
        expect(yield* Effect.promise(() => authority.requiresBinding("unrelated-client"))).toBe(
          false,
        );
        const binding = {
          sessionId: created.session.id,
          generation: 1,
          role: "sheet-workflows-runner",
        };
        expect(
          yield* Effect.promise(() =>
            authority.authorize({ binding, clientId: "preview-session-runner-client" }),
          ),
        ).toBe(false);

        yield* controller.activate(created.session.id, 1, created.supervisorIdentity, "rev-a");
        expect(
          yield* Effect.promise(() =>
            authority.authorize({ binding, clientId: "preview-session-runner-client" }),
          ),
        ).toBe(true);
        expect(
          yield* Effect.promise(() => authority.authorize({ binding, clientId: "other-client" })),
        ).toBe(false);

        const prematureRemoval = yield* Effect.exit(
          controller.authorizeCredentialRemoval({
            id: created.session.id,
            generation: 1,
            role: "sheet-workflows-runner",
            oauthClientId: "preview-session-runner-client",
            serviceAccount: "tiara-stack-dev/preview-session-runner",
          }),
        );
        expect(prematureRemoval._tag).toBe("Failure");

        clock.value += previewSupervisorLeaseMs;
        const resumed = yield* controller.resume(created.session.id, created.ownerIdentity);
        expect(resumed.session.generation).toBe(2);
        expect(
          yield* Effect.promise(() =>
            authority.authorize({ binding, clientId: "preview-session-runner-client" }),
          ),
        ).toBe(false);

        yield* controller.stop(created.session.id, created.ownerIdentity);
        expect(
          yield* Effect.promise(() =>
            authority.authorize({ binding, clientId: "preview-session-runner-client" }),
          ),
        ).toBe(false);
        yield* controller.authorizeCredentialRemoval({
          id: created.session.id,
          generation: 1,
          role: "sheet-workflows-runner",
          oauthClientId: "preview-session-runner-client",
          serviceAccount: "tiara-stack-dev/preview-session-runner",
        });
        yield* controller.removeCredentialIdentity({
          id: created.session.id,
          generation: 1,
          role: "sheet-workflows-runner",
          oauthClientId: "preview-session-runner-client",
          serviceAccount: "tiara-stack-dev/preview-session-runner",
        });
        const afterRemoval = yield* Effect.promise(() =>
          authority.authorize({ binding, clientId: "preview-session-runner-client" }),
        );
        expect(afterRemoval).toBe(false);
      }),
    ),
);

it.live("settles only the original work admission after the session ends", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: { "sheet-workflows-runner": "sha256:runner" },
        requestedRevision: "rev-a",
        groups: ["workflow-execution"],
        endpoints: ["workflow-endpoint-a"],
        targets: ["development-target-a"],
      });
      const credentialIssue = yield* controller.authorizeCredentialIssue(
        created.session.id,
        created.session.generation,
        "sheet-workflows-runner",
      );
      yield* controller.registerCredentialIdentity({
        id: created.session.id,
        generation: 1,
        role: "sheet-workflows-runner",
        reservationId: credentialIssue.reservationId,
        credentialName: "workload-identity",
        serviceAccount: "tiara-stack-dev/preview-session-runner",
        oauthClientId: "preview-session-runner-client",
        credentialFile: "/private/session-a/runner/token",
      });
      yield* controller.activate(created.session.id, 1, created.supervisorIdentity, "rev-a");
      const admission = yield* controller.admitWorkload({
        sessionId: created.session.id,
        generation: 1,
        role: "sheet-workflows-runner",
        oauthClientId: "preview-session-runner-client",
        groupId: "workflow-execution",
        invocationId: "invocation-a",
        continuationId: null,
        endpoint: "workflow-endpoint-a",
        target: "development-target-a",
      });
      expect((yield* controller.status(created.session.id)).unsettled).toBe(1);
      yield* controller.stop(created.session.id, created.ownerIdentity);

      const tampered = yield* Effect.exit(
        controller.settleWorkload({ ...admission, target: "another-target" }),
      );
      expect(tampered._tag).toBe("Failure");
      yield* controller.settleWorkload(admission);
      expect((yield* controller.status(created.session.id)).unsettled).toBe(0);
      const replay = yield* Effect.exit(controller.settleWorkload(admission));
      expect(replay._tag).toBe("Failure");
    }),
  ),
);

it.live("allows a resumed producer to observe the original accepted shared invocation", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const target =
        "workflow-execution:state-a:manifest-a:api-a:catalog-a:notifications.loadSupportedClients:1";
      const endpoint = "https://session-api.dev.tiara-stack.moe";
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: {
          "sheet-workflows-api": "sha256:api",
          "shared-execution-mode": "producer-only",
          "schema-artifact": "sha256:schema",
        },
        requestedRevision: "revision-a",
        groups: ["workflow-execution"],
        endpoints: [endpoint],
        targets: [target],
      });
      const firstCredential = yield* controller.authorizeCredentialIssue(
        created.session.id,
        1,
        "sheet-workflows-api",
      );
      yield* controller.registerCredentialIdentity({
        id: created.session.id,
        generation: 1,
        role: "sheet-workflows-api",
        reservationId: firstCredential.reservationId,
        credentialName: "workload-identity",
        serviceAccount: "tiara-stack-dev/preview-api",
        oauthClientId: "preview-api-generation-1",
        credentialFile: "/private/session/api/generation-1",
      });
      yield* controller.authorizeWorkEndpoint(
        created.session.id,
        1,
        created.supervisorIdentity,
        endpoint,
      );
      yield* controller.activate(created.session.id, 1, created.supervisorIdentity, "revision-a");
      const original = yield* controller.admitWorkload({
        sessionId: created.session.id,
        generation: 1,
        role: "sheet-workflows-api",
        oauthClientId: "preview-api-generation-1",
        groupId: "workflow-execution",
        invocationId: "123e4567-e89b-42d3-a456-426614174000",
        continuationId: null,
        endpoint,
        target,
      });
      yield* controller.settleWorkload(original);

      value += previewSupervisorLeaseMs;
      const resumed = yield* controller.resume(created.session.id, created.ownerIdentity);
      const nextCredential = yield* controller.authorizeCredentialIssue(
        created.session.id,
        resumed.session.generation,
        "sheet-workflows-api",
      );
      yield* controller.registerCredentialIdentity({
        id: created.session.id,
        generation: resumed.session.generation,
        role: "sheet-workflows-api",
        reservationId: nextCredential.reservationId,
        credentialName: "workload-identity",
        serviceAccount: "tiara-stack-dev/preview-api",
        oauthClientId: "preview-api-generation-2",
        credentialFile: "/private/session/api/generation-2",
      });
      yield* controller.authorizeWorkEndpoint(
        created.session.id,
        resumed.session.generation,
        resumed.supervisorIdentity,
        endpoint,
      );
      yield* controller.activate(
        created.session.id,
        resumed.session.generation,
        resumed.supervisorIdentity,
        "revision-a",
      );
      const found = yield* controller.findWorkloadAdmission({
        sessionId: created.session.id,
        generation: resumed.session.generation,
        role: "sheet-workflows-api",
        oauthClientId: "preview-api-generation-2",
        groupId: "workflow-execution",
        invocationId: original.invocationId,
        endpoint,
        target,
      });
      const continuation = yield* controller.admitWorkload({
        sessionId: created.session.id,
        generation: resumed.session.generation,
        role: "sheet-workflows-api",
        oauthClientId: "preview-api-generation-2",
        groupId: "workflow-execution",
        invocationId: original.invocationId,
        continuationId: found.admissionId,
        endpoint,
        target,
      });

      expect(found.admissionId).toBe(original.admissionId);
      expect(continuation.invocationId).toBe(original.invocationId);
      expect(continuation.groupId).toBe(original.groupId);
      const { admissionId, ...scope } = continuation;
      for (const patch of [
        { continuationId: admissionId },
        { generation: 1 },
        { oauthClientId: original.oauthClientId },
        { role: "sheet-workflows-runner" as const },
        { invocationId: "another" },
        { groupId: "other" },
        { target: "other" },
        { endpoint: "other" },
      ]) {
        expect(yield* Effect.isFailure(controller.admitWorkload({ ...scope, ...patch }))).toBe(
          true,
        );
      }
      expect((yield* controller.status(created.session.id)).unsettled).toBe(1);
      expect(
        yield* Effect.isFailure(
          controller.settleWorkload({ ...continuation, continuationId: null }),
        ),
      ).toBe(true);
      yield* controller.settleWorkload(continuation);
      expect((yield* controller.status(created.session.id)).unsettled).toBe(0);
    }),
  ),
);

it.live("authorizes non-producer API endpoints with the same key used by admission", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const endpoint = "https://session-api.dev.tiara-stack.moe";
      const target = "workflow-execution:state-a:manifest-a:api-a:catalog-a:workflow:1";
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: { "sheet-workflows-api": "sha256:api" },
        requestedRevision: "revision-a",
        groups: ["workflow-execution"],
        endpoints: [endpoint],
        targets: [target],
      });
      const issuance = yield* controller.authorizeCredentialIssue(
        created.session.id,
        created.session.generation,
        "sheet-workflows-api",
      );
      yield* controller.registerCredentialIdentity({
        id: created.session.id,
        generation: created.session.generation,
        role: "sheet-workflows-api",
        reservationId: issuance.reservationId,
        credentialName: "workload-identity",
        serviceAccount: "tiara-stack-dev/api",
        oauthClientId: "api-client",
        credentialFile: "/private/session/api",
      });
      yield* controller.authorizeWorkEndpoint(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        endpoint,
      );
      const sql = yield* SqlClient.SqlClient;
      const rows =
        yield* sql`SELECT value FROM preview_session_allowed_work WHERE session_id=${created.session.id} AND kind='endpoint'`;
      expect(rows).toEqual([{ value: endpoint }]);
      yield* controller.activate(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        "revision-a",
      );
      const admission = yield* controller.admitWorkload({
        sessionId: created.session.id,
        generation: created.session.generation,
        role: "sheet-workflows-api",
        oauthClientId: "api-client",
        groupId: "workflow-execution",
        invocationId: "123e4567-e89b-42d3-a456-426614174000",
        continuationId: null,
        endpoint,
        target,
      });
      expect(admission.endpoint).toBe(endpoint);
    }),
  ),
);

it.live("authorizes the exact HTTPS origin under any approved development gateway domain", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const endpoint = "https://session-api.preview.dev.example.test";
      const target = "workflow-execution:state-a:manifest-a:api-a:catalog-a:workflow:1";
      const created = yield* controller.create({
        owner: "approved-alternate-domain",
        checkout: "/checkout",
        manifests: { "sheet-workflows-api": "sha256:api" },
        requestedRevision: "revision-a",
        groups: ["workflow-execution"],
        endpoints: [endpoint],
        targets: [target],
      });

      yield* controller.authorizeWorkEndpoint(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        endpoint,
      );

      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql`SELECT value FROM preview_session_allowed_work
        WHERE session_id=${created.session.id} AND kind='endpoint'`;
      expect(rows).toEqual([{ value: endpoint }]);
    }),
  ),
);

it.live("does not let an old generation endpoint row authorize new producer work", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const endpoint = "https://session-api.dev.tiara-stack.moe";
      const target = "workflow-execution:state-a:manifest-a:api-a:catalog-a:workflow:1";
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: {
          "sheet-workflows-api": "sha256:api",
          "shared-execution-mode": "producer-only",
          "schema-artifact": "sha256:schema",
        },
        requestedRevision: "revision-a",
        groups: ["workflow-execution"],
        endpoints: [endpoint],
        targets: [target],
      });

      yield* controller.authorizeWorkEndpoint(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        endpoint,
      );
      value += previewSupervisorLeaseMs;
      const expiredSupervisorAuthorization = yield* Effect.exit(
        controller.authorizeWorkEndpoint(
          created.session.id,
          1,
          created.supervisorIdentity,
          endpoint,
        ),
      );
      expect(Exit.isFailure(expiredSupervisorAuthorization)).toBe(true);
      if (Exit.isFailure(expiredSupervisorAuthorization)) {
        const error = Option.getOrUndefined(
          Cause.findErrorOption(expiredSupervisorAuthorization.cause),
        );
        expect(error).toMatchObject({ reason: "stale-supervisor-or-expired" });
      }
      const resumed = yield* controller.resume(created.session.id, created.ownerIdentity);
      const sql = yield* SqlClient.SqlClient;
      const oldGenerationEndpoint = `generation:${created.session.generation}:${endpoint}`;
      const staleRows =
        yield* sql`SELECT value FROM preview_session_allowed_work WHERE session_id=${created.session.id} AND kind='endpoint' AND value=${oldGenerationEndpoint}`;
      expect(staleRows).toHaveLength(1);
      const issuance = yield* controller.authorizeCredentialIssue(
        created.session.id,
        resumed.session.generation,
        "sheet-workflows-api",
      );
      yield* controller.registerCredentialIdentity({
        id: created.session.id,
        generation: resumed.session.generation,
        role: "sheet-workflows-api",
        reservationId: issuance.reservationId,
        credentialName: "workload-identity",
        serviceAccount: "tiara-stack-dev/preview-api",
        oauthClientId: "preview-api-generation-2",
        credentialFile: "/private/session/api/generation-2",
      });
      yield* controller.activate(
        created.session.id,
        resumed.session.generation,
        resumed.supervisorIdentity,
        "revision-a",
      );

      const staleEndpointAdmission = yield* Effect.exit(
        controller.admitWorkload({
          sessionId: created.session.id,
          generation: resumed.session.generation,
          role: "sheet-workflows-api",
          oauthClientId: "preview-api-generation-2",
          groupId: "workflow-execution",
          invocationId: "123e4567-e89b-42d3-a456-426614174000",
          continuationId: null,
          endpoint,
          target,
        }),
      );
      expect(Exit.isFailure(staleEndpointAdmission)).toBe(true);
      if (Exit.isFailure(staleEndpointAdmission)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(staleEndpointAdmission.cause));
        expect(error).toMatchObject({ reason: "unapproved-work-endpoint" });
      }
    }),
  ),
);

it.live("persists overlapping target declarations once and refuses credential reissue", () =>
  withController(({ value }) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => value);
      const created = yield* controller.create({
        owner: "owner",
        checkout: "/checkout",
        manifests: { "sheet-workflows-runner": "sha256:runner" },
        requestedRevision: "rev-a",
        groups: ["workflow-execution", "workflow-execution"],
        endpoints: ["workflow-endpoint-a", "workflow-endpoint-a"],
        targets: ["development-target-a", "development-target-a"],
      });
      const firstReservation = yield* controller.authorizeCredentialIssue(
        created.session.id,
        created.session.generation,
        "sheet-workflows-runner",
      );
      const concurrentIssue = yield* Effect.exit(
        controller.authorizeCredentialIssue(
          created.session.id,
          created.session.generation,
          "sheet-workflows-runner",
        ),
      );
      expect(concurrentIssue._tag).toBe("Failure");
      yield* controller.releaseCredentialIssue({
        id: created.session.id,
        generation: created.session.generation,
        role: "sheet-workflows-runner",
        reservationId: firstReservation.reservationId,
      });
      const reservation = yield* controller.authorizeCredentialIssue(
        created.session.id,
        created.session.generation,
        "sheet-workflows-runner",
      );
      yield* controller.releaseCredentialIssue({
        id: created.session.id,
        generation: created.session.generation,
        role: "sheet-workflows-runner",
        reservationId: firstReservation.reservationId,
      });
      const stillReserved = yield* Effect.exit(
        controller.authorizeCredentialIssue(
          created.session.id,
          created.session.generation,
          "sheet-workflows-runner",
        ),
      );
      expect(stillReserved._tag).toBe("Failure");
      yield* controller.registerCredentialIdentity({
        id: created.session.id,
        generation: created.session.generation,
        role: "sheet-workflows-runner",
        reservationId: reservation.reservationId,
        credentialName: "workload-identity",
        serviceAccount: "tiara-stack-dev/preview-session-runner",
        oauthClientId: "preview-session-runner-client",
        credentialFile: "/private/session-a/runner/token",
      });
      const reissue = yield* Effect.exit(
        controller.authorizeCredentialIssue(
          created.session.id,
          created.session.generation,
          "sheet-workflows-runner",
        ),
      );
      expect(reissue._tag).toBe("Failure");
      expect(
        (yield* controller.authorizeCredential(
          created.session.id,
          created.session.generation,
          "sheet-workflows-runner",
        )).id,
      ).toBe(created.session.id);
      yield* controller.activate(
        created.session.id,
        created.session.generation,
        created.supervisorIdentity,
        "rev-a",
      );
      const admission = yield* controller.admitWorkload({
        sessionId: created.session.id,
        generation: created.session.generation,
        role: "sheet-workflows-runner",
        oauthClientId: "preview-session-runner-client",
        groupId: "workflow-execution",
        invocationId: "invocation-a",
        continuationId: null,
        endpoint: "workflow-endpoint-a",
        target: "development-target-a",
      });
      expect(admission.admissionId).not.toBe("");
    }),
  ),
);

const leaseFixture: import("./preview-sessions").CreatePreviewSession = {
  owner: "ordinary",
  checkout: "/synthetic",
  requestedRevision: "revision",
  manifests: { "sheet-workflows-runner": "sha256:runner" },
  groups: ["workflow-execution"],
  endpoints: ["local"],
  targets: ["ordinary"],
};

const ordinaryWork = (controller: PreviewSessionControllerApi) =>
  Effect.gen(function* () {
    const created = yield* controller.create(leaseFixture);
    const { id, generation } = created.session;
    const role = "sheet-workflows-runner" as const;
    const oauthClientId = "synthetic-runner";
    const issue = yield* controller.authorizeCredentialIssue(id, generation, role);
    yield* controller.registerCredentialIdentity({
      id,
      generation,
      role,
      oauthClientId,
      reservationId: issue.reservationId,
      credentialName: "ordinary",
      serviceAccount: "local/runner",
      credentialFile: "/synthetic/runner",
    });
    yield* controller.activate(id, generation, created.supervisorIdentity, "revision");
    const input = {
      sessionId: id,
      generation,
      role,
      oauthClientId,
      groupId: "workflow-execution",
      invocationId: "original",
      endpoint: "local",
      target: "ordinary",
      continuationId: null,
    };
    const accepted = yield* controller.admitWorkload(input);
    return { created, input, accepted };
  });

for (const race of ["renew", "replace"] as const) {
  it.live("rechecks a competing lease after losing expiry: " + race, () =>
    withController((clock) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const peer = yield* makePreviewSessionController(() => clock.value);
          const created = yield* peer.create(leaseFixture);
          const { id, leaseDeadline } = created.session;
          clock.value = leaseDeadline - 1;
          let armed = true;
          const competing = new Proxy(sql, {
            apply(target, receiver, args) {
              const statement = Reflect.apply(target, receiver, args);
              const [query] = statement.compile();
              if (!armed || !query.includes("SET phase='expired'")) return statement;
              armed = false;
              const change =
                race === "renew"
                  ? peer.heartbeat(id, created.supervisorIdentity, 1).pipe(Effect.asVoid)
                  : peer.resume(id, created.ownerIdentity).pipe(Effect.asVoid);
              return change.pipe(Effect.andThen(statement));
            },
          });
          const controller = yield* makePreviewSessionController(() => leaseDeadline).pipe(
            Effect.provideService(SqlClient.SqlClient, competing),
          );
          const signal = yield* Deferred.make<void>();
          yield* controller.watchFences(id, Deferred.succeed(signal, undefined));
          if (race === "renew") {
            expect(yield* controller.status(id)).toMatchObject({
              phase: "pending",
              endedAt: null,
              leaseDeadline: clock.value + previewSessionLeaseMs,
            });
          } else {
            expect(
              yield* Effect.flip(controller.authorizeCredential(id, 1, "sheet-workflows-runner")),
            ).toMatchObject({ reason: "stale-supervisor" });
            expect(yield* peer.status(id)).toMatchObject({ generation: 2, endedAt: null });
          }
          expect(armed).toBe(false);
          expect(yield* Deferred.isDone(signal)).toBe(false);
        }),
      ),
    ),
  );
}

it.live("commits ordinary expiry before rejection and independent fence readback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "expiry-" });
      const filename = path.join(directory, "session.sqlite");
      const connect = () =>
        Effect.gen(function* () {
          const scope = yield* Effect.scope;
          return yield* SqlClient.SqlClient.pipe(
            Effect.provideContext(
              yield* Layer.buildWithMemoMap(
                SqliteClient.layer({ filename }),
                Layer.makeMemoMapUnsafe(),
                scope,
              ),
            ),
          );
        });
      let now = 1000000;
      const { created, accepted } = yield* Effect.scoped(
        Effect.gen(function* () {
          const writer = yield* connect();
          const reader = yield* connect();
          const controller = yield* makePreviewSessionController(() => now).pipe(
            Effect.provideService(SqlClient.SqlClient, writer),
          );
          const work = yield* ordinaryWork(controller);
          const { id, leaseDeadline } = work.created.session;
          const observed = yield* Deferred.make<ReadonlyArray<Record<string, unknown>>>();
          yield* controller.watchFences(
            id,
            reader`SELECT phase,ended_at,unsettled FROM preview_sessions WHERE id=${id}`.pipe(
              Effect.flatMap((rows) => Deferred.succeed(observed, rows)),
              Effect.asVoid,
            ),
          );
          now = leaseDeadline;
          let forwarded = false;
          const result = yield* Effect.exit(
            controller.admitWorkload({ ...work.input, invocationId: "late" }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  forwarded = true;
                }),
              ),
            ),
          );
          expect(Exit.isFailure(result)).toBe(true);
          expect(forwarded).toBe(false);
          expect(yield* Deferred.await(observed).pipe(Effect.timeout("2 seconds"))).toEqual([
            { phase: "expired", ended_at: now, unsettled: 1 },
          ]);
          return work;
        }),
      );
      const reopened = yield* connect();
      expect(
        yield* reopened`SELECT phase,ended_at,unsettled FROM preview_sessions WHERE id=${created.session.id}`,
      ).toEqual([{ phase: "expired", ended_at: now, unsettled: 1 }]);
      expect(
        yield* reopened`SELECT admission_id,settled_at FROM preview_session_work_items`,
      ).toEqual([{ admission_id: accepted.admissionId, settled_at: null }]);
      const controller = yield* makePreviewSessionController(() => now).pipe(
        Effect.provideService(SqlClient.SqlClient, reopened),
      );
      yield* controller.settleWorkload(accepted);
      expect((yield* controller.status(created.session.id)).unsettled).toBe(0);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rolls back an inserted workload before reconciling the crossed deadline", () =>
  withController((clock) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let cutoff: number | undefined;
      let inserted = false;
      const crossing = new Proxy(sql, {
        apply(target, receiver, args) {
          const statement = Reflect.apply(target, receiver, args);
          const [query] = statement.compile();
          if (cutoff === undefined || !query.includes("INSERT INTO preview_session_work_items"))
            return statement;
          const deadline = cutoff;
          return statement.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                inserted = true;
                clock.value = deadline;
              }),
            ),
          );
        },
      });
      const controller = yield* makePreviewSessionController(() => clock.value).pipe(
        Effect.provideService(SqlClient.SqlClient, crossing),
      );
      const { created, input, accepted } = yield* ordinaryWork(controller);
      cutoff = created.session.leaseDeadline;
      let forwarded = false;
      expect(
        yield* Effect.isFailure(
          controller.admitWorkload({ ...input, invocationId: "crossing" }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                forwarded = true;
              }),
            ),
          ),
        ),
      ).toBe(true);
      expect(inserted).toBe(true);
      expect(forwarded).toBe(false);
      expect(yield* sql`SELECT phase,unsettled,ended_at FROM preview_sessions`).toEqual([
        { phase: "expired", unsettled: 1, ended_at: cutoff },
      ]);
      expect(yield* sql`SELECT admission_id FROM preview_session_work_items`).toEqual([
        { admission_id: accepted.admissionId },
      ]);
    }),
  ),
);

it.live(
  "does not signal a provisional expiry inside a caller transaction or for a stale owner",
  () =>
    withController((clock) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const controller = yield* makePreviewSessionController(() => clock.value);
          const created = yield* controller.create(leaseFixture);
          const { id, leaseDeadline } = created.session;
          const signal = yield* Deferred.make<void>();
          yield* controller.watchFences(id, Deferred.succeed(signal, undefined));
          clock.value = leaseDeadline;
          expect(yield* Effect.flip(controller.stop(id, "wrong", 1))).toMatchObject({
            reason: "identity-mismatch",
          });
          expect(yield* Effect.flip(controller.stop(id, created.ownerIdentity, 2))).toMatchObject({
            reason: "stale-session-generation",
          });
          expect(yield* Effect.isFailure(sql.withTransaction(controller.status(id)))).toBe(true);
          expect(yield* sql`SELECT ended_at FROM preview_sessions`).toEqual([{ ended_at: null }]);
          expect(yield* Deferred.isDone(signal)).toBe(false);
          expect(yield* controller.status(id)).toMatchObject({
            phase: "expired",
            endedAt: leaseDeadline,
          });
          yield* Deferred.await(signal).pipe(Effect.timeout("2 seconds"));
        }),
      ),
    ),
);

it.live(
  "commits exact expiry on rejected endpoint, credential, admission and lookup operations",
  () =>
    withController((clock) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const controller = yield* makePreviewSessionController(() => clock.value);
        const role = "sheet-workflows-runner" as const;
        const check = (
          operation: (
            created: Effect.Success<ReturnType<typeof controller.create>>,
            reservationId: string,
          ) => Effect.Effect<unknown, unknown>,
        ) =>
          Effect.gen(function* () {
            const created = yield* controller.create(leaseFixture);
            const { id, leaseDeadline } = created.session;
            const { reservationId } = yield* controller.authorizeCredentialIssue(id, 1, role);
            clock.value = leaseDeadline;
            expect(yield* Effect.isFailure(operation(created, reservationId))).toBe(true);
            expect(
              yield* sql`SELECT phase,ended_at,unsettled FROM preview_sessions WHERE id=${id}`,
            ).toEqual([{ phase: "expired", ended_at: leaseDeadline, unsettled: 0 }]);
          });
        yield* check(({ session, supervisorIdentity }) =>
          controller.authorizeWorkEndpoint(
            session.id,
            1,
            supervisorIdentity,
            "https://session-api.dev.tiara-stack.moe",
          ),
        );
        yield* check(({ session }) => controller.authorizeCredentialIssue(session.id, 1, role));
        yield* check(({ session }, reservationId) =>
          controller.registerCredentialIdentity({
            id: session.id,
            generation: 1,
            role,
            reservationId,
            credentialName: "ordinary",
            serviceAccount: "local/runner",
            oauthClientId: "expired",
            credentialFile: "/synthetic/runner",
          }),
        );
        yield* check(({ session }) => controller.admit(session.id, 1));
        yield* check(({ session, supervisorIdentity }) =>
          controller.heartbeat(session.id, supervisorIdentity, 1),
        );
        yield* check(({ session, ownerIdentity }) => controller.resume(session.id, ownerIdentity));
        const { created, input } = yield* ordinaryWork(controller);
        clock.value = created.session.leaseDeadline;
        expect(yield* Effect.isFailure(controller.findWorkloadAdmission(input))).toBe(true);
        expect(
          yield* sql`SELECT phase,unsettled FROM preview_sessions WHERE id=${input.sessionId}`,
        ).toEqual([{ phase: "expired", unsettled: 1 }]);
      }),
    ),
);

it.live(
  "does not expire a rotated sheet-web supervisor with the same generation and deadline",
  () =>
    withController((clock) =>
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const peer = yield* makePreviewSessionController(() => clock.value);
          const created = yield* peer.create({
            ...leaseFixture,
            manifests: { "sheet-web": "web" },
          });
          const { id, leaseDeadline } = created.session;
          clock.value = leaseDeadline - 1;
          let rotations = 0;
          const racing = new Proxy(sql, {
            apply(target, receiver, args) {
              const statement = Reflect.apply(target, receiver, args);
              const [query] = statement.compile();
              if (!query.includes("SET phase='expired'")) return statement;
              rotations++;
              return peer
                .resume(id, created.ownerIdentity, created.supervisorIdentity)
                .pipe(Effect.andThen(statement));
            },
          });
          const stale = yield* makePreviewSessionController(() => leaseDeadline).pipe(
            Effect.provideService(SqlClient.SqlClient, racing),
          );
          const fenced = yield* Deferred.make<void>();
          yield* stale.watchFences(id, Deferred.succeed(fenced, undefined));
          expect(yield* Effect.flip(stale.status(id))).toMatchObject({
            reason: "lease-expired-or-fenced",
          });
          expect(rotations).toBe(1);
          expect(yield* peer.status(id)).toMatchObject({
            phase: "pending",
            generation: 1,
            leaseDeadline,
            endedAt: null,
          });
          expect(yield* Deferred.isDone(fenced)).toBe(false);
        }),
      ),
    ),
);

const declaredCheckin = { name: "autoCheckin" as const, targets: ["sheet-b", "sheet-a"] };
const declaredCleanup = { name: "autoRoleCleanup" as const, targets: ["guild"] };
const triggerRequest = {
  ...leaseFixture,
  targets: ["sheet-a", "sheet-b", "guild"],
  triggers: [declaredCheckin, declaredCleanup],
};

it.live("rejects invalid named trigger intent through direct and protocol creation", () =>
  withController((clock) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => clock.value);
      const sql = yield* SqlClient.SqlClient;
      for (const triggers of [
        [{ ...declaredCheckin, targets: [] }],
        [declaredCheckin, declaredCheckin],
        [{ ...declaredCheckin, targets: ["sheet-a", "sheet-a"] }],
        [{ ...declaredCheckin, targets: ["other"] }],
        [{ ...declaredCheckin, targets: ["smoke.echo"] }],
      ]) {
        const request = { ...triggerRequest, triggers };
        expect(yield* Effect.isFailure(controller.create(request))).toBe(true);
        expect(
          yield* Effect.isFailure(
            dispatchPreviewSessionProtocol(controller, { _tag: "Create", input: request }),
          ),
        ).toBe(true);
      }
      for (const triggers of [
        [{ name: "unknown", targets: ["sheet-a"] }],
        null,
        [{ name: "autoCheckin", targets: [""] }],
      ]) {
        expect(
          yield* Effect.isFailure(
            dispatchPreviewSessionProtocol(controller, {
              _tag: "Create",
              input: { ...triggerRequest, triggers },
            }),
          ),
        ).toBe(true);
      }
      expect(
        yield* Effect.isFailure(controller.create({ ...leaseFixture, targets: ["smoke.echo"] })),
      ).toBe(true);
      expect(yield* sql`SELECT id FROM preview_sessions`).toEqual([]);
      expect(yield* sql`SELECT value FROM preview_session_allowed_work`).toEqual([]);
    }),
  ),
);

it.live("keeps a protocol trigger declaration pending before any ownership transition", () =>
  withController((clock) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => clock.value);
      const created = yield* dispatchPreviewSessionProtocol(controller, {
        _tag: "Create",
        input: triggerRequest,
      });
      if (created._tag !== "Created") return yield* Effect.die("missing session");
      const { id, generation } = created.session;
      const verify = controller.verifyNamedTriggerIntent;
      if (!verify) return yield* Effect.die("missing intent reader");
      yield* verify(id, triggerRequest.triggers);
      expect(
        yield* Effect.isFailure(
          controller.activate(
            id,
            generation,
            created.supervisorIdentity,
            triggerRequest.requestedRevision,
          ),
        ),
      ).toBe(true);
      expect(yield* Effect.isFailure(controller.admit(id, generation))).toBe(true);
      expect(yield* controller.status(id)).toMatchObject({
        phase: "pending",
        unsettled: 0,
        activeRevision: null,
      });
    }),
  ),
);

it.live("rolls back the entire pending session when the second intent cannot persist", () =>
  withController((clock) =>
    Effect.gen(function* () {
      const controller = yield* makePreviewSessionController(() => clock.value);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TRIGGER reject_second_intent BEFORE INSERT ON preview_session_trigger_intents
   WHEN NEW.trigger_name='autoRoleCleanup' BEGIN SELECT RAISE(ABORT,'synthetic conflict'); END`;
      expect(yield* Effect.isFailure(controller.create(triggerRequest))).toBe(true);
      expect(yield* sql`SELECT id FROM preview_sessions`).toEqual([]);
      expect(yield* sql`SELECT value FROM preview_session_allowed_work`).toEqual([]);
      expect(yield* sql`SELECT trigger_name FROM preview_session_trigger_intents`).toEqual([]);
    }),
  ),
);

it.live(
  "checks the complete trigger selection after file reopen and refuses activation after resume",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filename = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "trigger-intent-" }),
          "controller.sqlite",
        );
        const connect = <A, E>(operation: Effect.Effect<A, E, SqlClientType.SqlClient>) =>
          Effect.scoped(operation.pipe(Effect.provide(SqliteClient.layer({ filename }))));
        let time = 1000000;
        const open = makePreviewSessionController(() => time);
        const { declared, ordinary } = yield* connect(
          Effect.gen(function* () {
            const controller = yield* open;
            const declared = yield* controller.create(triggerRequest);
            const ordinary = yield* controller.create({ ...triggerRequest, triggers: [] });
            return { declared, ordinary };
          }),
        );
        yield* connect(
          Effect.gen(function* () {
            const controller = yield* open;
            const verify = controller.verifyNamedTriggerIntent;
            if (!verify) return yield* Effect.die("missing intent reader");
            const { id } = declared.session;
            yield* verify(id, [
              declaredCleanup,
              { ...declaredCheckin, targets: ["sheet-a", "sheet-b"] },
            ]);
            yield* verify(ordinary.session.id, []);
            for (const selection of [
              [],
              [declaredCheckin],
              [declaredCleanup, declaredCleanup],
              [declaredCleanup, { ...declaredCheckin, targets: ["sheet-b", "other"] }],
              [declaredCleanup, { ...declaredCheckin, targets: ["sheet-a", "sheet-b", "guild"] }],
            ]) {
              expect(yield* Effect.isFailure(verify(id, selection))).toBe(true);
            }
            expect(yield* Effect.isFailure(verify("missing", []))).toBe(true);
            expect(
              yield* Effect.isFailure(verify(ordinary.session.id, triggerRequest.triggers)),
            ).toBe(true);
            expect(
              yield* Effect.isFailure(
                controller.activate(id, 1, declared.supervisorIdentity, "revision"),
              ),
            ).toBe(true);
            expect(
              (yield* controller.activate(
                ordinary.session.id,
                1,
                ordinary.supervisorIdentity,
                "revision",
              )).phase,
            ).toBe("active");
            time += previewSupervisorLeaseMs;
            const resumed = yield* controller.resume(id, declared.ownerIdentity);
            yield* verify(id, triggerRequest.triggers);
            expect(
              yield* Effect.isFailure(
                controller.activate(
                  id,
                  resumed.session.generation,
                  resumed.supervisorIdentity,
                  "revision",
                ),
              ),
            ).toBe(true);
            expect(yield* controller.status(id)).toMatchObject({
              phase: "pending",
              unsettled: 0,
              generation: 2,
            });
            time = declared.session.leaseDeadline;
            expect((yield* controller.status(id)).phase).toBe("expired");
          }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("upgrades an ordinary session without deriving trigger intent from its allowlist", () =>
  withController((clock) =>
    Effect.gen(function* () {
      const initial = yield* makePreviewSessionController(() => clock.value);
      const created = yield* initial.create({ ...leaseFixture, targets: ["sheet-a", "guild"] });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE preview_session_trigger_intents`;
      yield* sql`ALTER TABLE preview_sessions DROP COLUMN trigger_count`;
      const controller = yield* makePreviewSessionController(() => clock.value);
      const verify = controller.verifyNamedTriggerIntent;
      if (!verify) return yield* Effect.die("missing intent reader");
      yield* verify(created.session.id, []);
      expect(
        (yield* controller.activate(created.session.id, 1, created.supervisorIdentity, "revision"))
          .phase,
      ).toBe("active");
    }),
  ),
);

it.live(
  "keeps exact registration claims and competing legacy reservations across SQLite reopen",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filename = path.join(yield* fs.makeTempDirectoryScoped(), "claims.sqlite");
        const connect = <A, E>(op: Effect.Effect<A, E, SqlClientType.SqlClient>) =>
          Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
        const open = makePreviewSessionController(() => 10000);
        const role = "sheet-workflows-runner";
        const create = {
          owner: "owner",
          checkout: "/checkout",
          requestedRevision: "rev",
          manifests: { [role]: "runner" },
        };
        const { g, key, other } = yield* connect(
          Effect.gen(function* () {
            const c = yield* open;
            const { session } = yield* c.create(create);
            const second = yield* c.create(create);
            const slot = yield* c.authorizeCredentialIssue(session.id, 1, role);
            const next = yield* c.authorizeCredentialIssue(second.session.id, 1, role);
            const g = {
              sessionId: session.id,
              generation: 1,
              role,
              credentialName: "identity",
              serviceAccount: "synthetic/runner",
              kind: "projected",
              audience: "test",
              expirationSeconds: 600,
              credentialFile: "/synthetic/file",
              oauthClientId: "synthetic-client",
              issuedAt: 10000,
              expiresAt: 20000,
            } as const;
            return {
              g,
              key: slot.reservationId,
              other: {
                id: second.session.id,
                generation: 1,
                role: g.role,
                reservationId: next.reservationId,
              },
            };
          }),
        );
        yield* connect(
          Effect.gen(function* () {
            const c = yield* open;
            const claims = c.credentialClaims;
            if (!claims) return yield* Effect.die("missing claims");
            expect(yield* Effect.isFailure(claims.begin({ ...g, generation: 2 }, key))).toBe(true);
            expect(yield* Effect.isFailure(claims.begin(g, other.reservationId))).toBe(true);
            yield* claims.begin(g, key);
            yield* claims.prepare(g, key, "pending");
            const sql = yield* SqlClient.SqlClient;
            expect(
              yield* Effect.isFailure(
                sql.withTransaction(c.registerCredentialIdentity(issuedRegistration(key, g))),
              ),
            ).toBe(true);
            expect(
              yield* Effect.isFailure(
                c.registerCredentialIdentity(issuedRegistration(key, { ...g, expiresAt: 22000 })),
              ),
            ).toBe(true);
            const distinct = {
              ...other,
              credentialName: g.credentialName,
              serviceAccount: "other",
              oauthClientId: "other",
              credentialFile: "other",
            };
            for (const field of ["serviceAccount", "oauthClientId", "credentialFile"] as const) {
              const peer = yield* c.create(create);
              const id = peer.session.id;
              const { reservationId } = yield* c.authorizeCredentialIssue(id, 1, role);
              const candidate = { ...distinct, id, reservationId, [field]: g[field] };
              expect(yield* Effect.isFailure(c.registerCredentialIdentity(candidate))).toBe(true);
              expect(yield* c.isCredentialIdentityRegistered(id, 1, role)).toBe(false);
              yield* c.releaseCredentialIssue(candidate);
            }
            yield* c.registerCredentialIdentity(distinct);
            yield* c.registerCredentialIdentity(issuedRegistration(key, g));
          }),
        );
        yield* connect(
          Effect.gen(function* () {
            const c = yield* open;
            const claims = c.credentialClaims;
            if (!claims) return yield* Effect.die("missing claims");
            expect(yield* claims.outcome(g, key)).toBe("committed");
            expect(
              yield* Effect.isFailure(c.registerCredentialIdentity(issuedRegistration(key, g))),
            ).toBe(true);
            expect(yield* c.isCredentialIdentityRegistered(other.id, 1, role)).toBe(true);
          }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "refuses stopped claims and retains uncertain issuance beyond the reservation deadline",
  () =>
    withController((now) =>
      Effect.gen(function* () {
        const c = yield* makePreviewSessionController(() => now.value);
        const claims = c.credentialClaims;
        if (!claims) return yield* Effect.die("missing claims");
        const role = "sheet-workflows-runner";
        const reserve = Effect.gen(function* () {
          const { session, ownerIdentity, supervisorIdentity } = yield* c.create({
            owner: "owner",
            checkout: "/checkout",
            requestedRevision: "rev",
            manifests: { [role]: "runner" },
          });
          const { reservationId } = yield* c.authorizeCredentialIssue(session.id, 1, role);
          const grant = {
            sessionId: session.id,
            generation: 1,
            role,
            credentialName: "test",
            serviceAccount: "synthetic/" + session.id,
            kind: "projected",
            audience: "test",
            expirationSeconds: 600,
            credentialFile: "/synthetic/file",
            oauthClientId: "synthetic-client",
            issuedAt: now.value,
            expiresAt: now.value + 600000,
          } as const;
          return {
            grant,
            reservationId,
            supervisorIdentity,
            stop: c.stop(session.id, ownerIdentity, 1),
          };
        });
        const stopped = yield* reserve;
        yield* stopped.stop;
        expect(yield* Effect.isFailure(claims.begin(stopped.grant, stopped.reservationId))).toBe(
          true,
        );
        const mid = yield* reserve;
        yield* claims.begin(mid.grant, mid.reservationId);
        yield* mid.stop;
        expect(
          yield* Effect.isFailure(claims.prepare(mid.grant, mid.reservationId, "compensating")),
        ).toBe(true);
        const { grant, reservationId, supervisorIdentity } = yield* reserve;
        yield* claims.begin(grant, reservationId);
        yield* claims.prepare(grant, reservationId, "pending");
        for (let tick = 0; tick < 10; tick++) {
          now.value += 60000;
          yield* c.heartbeat(grant.sessionId, supervisorIdentity, 1);
        }
        expect(
          yield* Effect.isFailure(
            c.registerCredentialIdentity(issuedRegistration(reservationId, grant)),
          ),
        ).toBe(true);
        expect(yield* claims.outcome(grant, reservationId)).toBe("unresolved");
        expect(yield* Effect.isFailure(c.authorizeCredentialIssue(grant.sessionId, 1, role))).toBe(
          true,
        );
      }),
    ),
);
