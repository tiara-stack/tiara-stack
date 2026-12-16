import {
  applicationPlaneDigest,
  makeOwnedApplicationResourceAdapter,
  requiredApplicationGrants,
  type ApplicationArtifacts,
  type OwnedApplicationProvider,
} from "./owned-application-plane";
import {
  makePreviewRelayResourceAdapter,
  previewRelayOwnerLabels,
  type PreviewRelayProviderApi,
  PreviewRelayProviderUnavailable,
  PreviewRelayProviderError,
} from "./preview-relay-provider";
import { it } from "@effect/vitest";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import path from "node:path";
import {
  Cause,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import type * as SqlClientType from "effect/unstable/sql/SqlClient";
import { SqlError } from "effect/unstable/sql";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import {
  DeletionRefused,
  DEFAULT_PREVIEW_ALLOCATION_CONFIG,
  DEFAULT_PREVIEW_RESOURCE_ADAPTER_TIMEOUT_MS,
  makeLocalFilesystemPreviewResourceAdapter,
  makePreviewAllocationController,
  parsePreviewAllocationConfig,
  previewCapacityDimensionsByGroup,
  type VerifiedAllocationResolution,
  type PreviewResourceAdapter,
} from "./preview-allocations";
import { makePreviewSessionController, type PreviewSessionControllerApi } from "./preview-sessions";

const withAllocations = <A, E>(
  run: (
    resources: Map<string, string>,
    sessions: PreviewSessionControllerApi,
    now: { value: number },
  ) => Effect.Effect<A, E, SqlClientType.SqlClient | FileSystem.FileSystem>,
) => {
  const resources = new Map<string, string>();
  const now = { value: Date.now() };
  return Effect.gen(function* () {
    const sessions = yield* makePreviewSessionController(() => now.value);
    return yield* run(resources, sessions, now);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
    ),
  );
};

const demand = [
  {
    dimension: "runner.cpu.millicores",
    amount: 1,
    provider: "test-adapter",
    identity: "disposable-cluster",
  },
] as const;
const observation = {
  provider: "test-adapter",
  identity: "disposable-cluster",
  dimension: "runner.cpu.millicores",
  observedAt: Date.now(),
  total: 1,
  inUse: 0,
  grantsVerified: true,
} as const;
const testAdapter = (overrides: Partial<PreviewResourceAdapter> = {}): PreviewResourceAdapter => ({
  planProfile: () => Effect.fail(new Error("demand not configured")),
  validateProfileAllocation: () => Effect.void,
  allocationOwnership: ({ sessionId, resource }) => ({ id: `${sessionId}/${resource}` }),
  allocate: ({ sessionId, resource }) => Effect.succeed(`${sessionId}/${resource}`),
  deleteOwned: () => Effect.void,
  proveCleanup: () => Effect.succeed(true),
  resolveUnknown: () => Effect.fail(new Error("provider resolution not configured")),
  ...overrides,
});

const makeDelayedCleanupTransactionSql = (sql: SqlClientType.SqlClient) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const originalWithTransaction = sql.withTransaction.bind(sql);
    let holdNextTransaction = false;
    const client = new Proxy(sql, {
      get(target, property, receiver) {
        if (property !== "withTransaction") return Reflect.get(target, property, receiver);
        return (effect: Parameters<typeof sql.withTransaction>[0]) => {
          if (!holdNextTransaction) return originalWithTransaction(effect);
          holdNextTransaction = false;
          return Effect.gen(function* () {
            yield* Deferred.succeed(reached, undefined);
            yield* Deferred.await(resume);
            return yield* originalWithTransaction(effect);
          });
        };
      },
    });
    return {
      client,
      reached,
      resume,
      holdNext: () => Effect.sync(() => (holdNextTransaction = true)),
    };
  });

const makeVerifiedAbsentAllocationAdapter = (
  now: () => number,
  resources: Map<string, string>,
  deletionCalls: { value: number },
) =>
  testAdapter({
    allocate: ({ sessionId, ownerToken, resource }) =>
      Effect.sync(() => {
        const providerResourceId = `${sessionId}/${resource}`;
        resources.set(providerResourceId, ownerToken);
        return providerResourceId;
      }),
    resolveUnknown: ({ sessionId, resource, ownerToken, providerIdentities }) => {
      const providerIdentity = providerIdentities[0];
      if (providerIdentity === undefined)
        return Effect.fail(new Error("provider identity missing"));
      return Effect.succeed({
        sessionId,
        resource,
        ownerToken,
        ...providerIdentity,
        verifiedAt: now(),
        allocationSettled: true,
        result: { status: "absent" as const },
      });
    },
    deleteOwned: () =>
      Effect.sync(() => {
        deletionCalls.value += 1;
      }),
  });

const makeVerifiedAbsentCleanupFixture = () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const delayedSql = yield* makeDelayedCleanupTransactionSql(sql);
    const resources = new Map<string, string>();
    const deletionCalls = { value: 0 };
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/cleanup-preserves-verified-absence",
      manifests: {},
      requestedRevision: "cleanup-preserves-verified-absence",
    });
    const allocations = yield* makePreviewAllocationController(
      makeVerifiedAbsentAllocationAdapter(now, resources, deletionCalls),
      now,
      undefined,
      true,
      10 * 60_000,
    ).pipe(Effect.provideService(SqlClient.SqlClient, delayedSql.client));
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sql`UPDATE preview_allocation_ledger SET provider_resource_id=NULL, state='quarantined' WHERE session_id=${started.session.id} AND resource='runner'`;
    yield* sessions.stop(started.session.id, started.ownerIdentity);
    return { allocations, delayedSql, deletionCalls, resources, started };
  });

const deletionAttemptStartRowsSchema = Schema.Array(
  Schema.Struct({ deletion_started_at: Schema.Number }),
);

it.effect("blocks missing, unverified, and stale provider measurements", () =>
  withAllocations(() =>
    Effect.gen(function* () {
      let now = 10_000;
      const allocations = yield* makePreviewAllocationController(testAdapter(), () => now, {
        maximumMeasurementAgeMs: 100,
      });
      const missing = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "missing",
          demands: demand,
          resources: ["resource"],
        }),
      );
      expect(missing._tag).toBe("Failure");
      yield* allocations.observeCapacity({
        ...observation,
        observedAt: now,
        grantsVerified: false,
      });
      const noGrant = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "no-grant",
          demands: demand,
          resources: ["resource"],
        }),
      );
      expect(noGrant._tag).toBe("Failure");
      yield* allocations.observeCapacity({
        ...observation,
        observedAt: now,
        total: 10,
        grantsVerified: true,
      });
      now += 99;
      const freshBeforeBoundary = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "fresh-before-boundary",
          demands: demand,
          resources: ["resource"],
        }),
      );
      expect(freshBeforeBoundary._tag).toBe("Success");
      now += 1;
      const freshAtBoundary = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "fresh-at-boundary",
          demands: demand,
          resources: ["resource"],
        }),
      );
      expect(freshAtBoundary._tag).toBe("Success");
      now += 1;
      const stale = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "stale",
          demands: demand,
          resources: ["resource"],
        }),
      );
      expect(stale._tag).toBe("Failure");
    }),
  ),
);

it.effect("uses a finite default and rejects invalid maximum measurement age configuration", () =>
  withAllocations(() =>
    Effect.gen(function* () {
      for (const maximumMeasurementAgeMs of [0, -1, 1.5, Number.NaN]) {
        const invalid = yield* Effect.result(
          makePreviewAllocationController(testAdapter(), Date.now, {
            maximumMeasurementAgeMs,
          }),
        );
        expect(invalid._tag).toBe("Failure");
      }
      expect(DEFAULT_PREVIEW_ALLOCATION_CONFIG.maximumMeasurementAgeMs).toBe(900_000);
      const configuredDefault = yield* makePreviewAllocationController(testAdapter());
      expect(configuredDefault).toBeDefined();
    }),
  ),
);

it("parses the optional maximum measurement age without coercing non-integer syntax", () => {
  expect(parsePreviewAllocationConfig(undefined)).toEqual({
    config: DEFAULT_PREVIEW_ALLOCATION_CONFIG,
  });
  expect(parsePreviewAllocationConfig("  ")).toEqual({
    config: DEFAULT_PREVIEW_ALLOCATION_CONFIG,
  });
  expect(parsePreviewAllocationConfig(" 900000 ")).toEqual({
    config: { maximumMeasurementAgeMs: 900_000 },
  });
  for (const invalid of ["0", "-1", "+1", "1.0", "1e3", "0x10", "9007199254740992"]) {
    expect(parsePreviewAllocationConfig(invalid).config).toBeUndefined();
  }
});

it.effect(
  "times out a nonresponsive provider allocation and retains its quarantine reservation",
  () =>
    Effect.gen(function* () {
      const now = Date.now();
      const allocationStarted = yield* Deferred.make<void>();
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocate: () =>
            Deferred.succeed(allocationStarted, undefined).pipe(Effect.andThen(Effect.never)),
        }),
        () => now,
        DEFAULT_PREVIEW_ALLOCATION_CONFIG,
        true,
        5,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now });
      const allocation = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "timeout-allocation",
          demands: demand,
          resources: ["runner"],
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(allocationStarted);
      yield* TestClock.adjust(Duration.millis(5));
      expect((yield* Fiber.join(allocation))._tag).toBe("Failure");
      const state = yield* allocations.inspect("timeout-allocation");
      expect(state.allocations[0]?.state).toBe("quarantined");
      expect(state.allocations[0]?.failure).toBe("allocation-failed");
      expect(state.reservations[0]?.releasedAt).toBeNull();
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

it.effect("does not resolve an in-flight allocation as absent", () =>
  Effect.gen(function* () {
    const now = { value: 100_000 };
    const resources = new Map<string, string>();
    const allocationStarted = yield* Deferred.make<void>();
    let finishProviderAllocation: (() => void) | undefined;
    let operationSettled = false;
    const sessions = yield* makePreviewSessionController(() => now.value);
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) => {
          const providerResourceId = `${sessionId}/${resource}`;
          return Effect.gen(function* () {
            yield* Deferred.succeed(allocationStarted, undefined);
            return yield* Effect.callback<string, Error>((resume) => {
              finishProviderAllocation = () => {
                resources.set(providerResourceId, ownerToken);
                resume(Effect.succeed(providerResourceId));
              };
            });
          });
        },
        resolveUnknown: ({ sessionId, resource, ownerToken, providerIdentities }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            const owned = resources.get(providerResourceId) === ownerToken;
            return {
              sessionId,
              resource,
              ownerToken,
              ...providerIdentities[0]!,
              verifiedAt: now.value,
              allocationSettled: operationSettled,
              result: owned
                ? { status: "found" as const, providerResourceId }
                : { status: "absent" as const },
            };
          }),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            if (resources.get(providerResourceId) !== ownerToken)
              throw new Error("provider owner mismatch");
            resources.delete(providerResourceId);
          }),
      }),
      () => now.value,
      DEFAULT_PREVIEW_ALLOCATION_CONFIG,
      true,
      5,
    );
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/in-flight-allocation-resolution",
      manifests: {},
      requestedRevision: "in-flight",
    });
    yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
    const allocation = yield* allocations
      .reserveAndAllocate({ sessionId: started.session.id, demands: demand, resources: ["runner"] })
      .pipe(Effect.result, Effect.forkChild);
    yield* Deferred.await(allocationStarted);
    yield* TestClock.adjust(Duration.millis(5));
    expect((yield* Fiber.join(allocation))._tag).toBe("Failure");
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    const unresolved = yield* Effect.result(
      allocations.resolveUnknownAllocation({ sessionId: started.session.id, resource: "runner" }),
    );
    expect(unresolved._tag).toBe("Failure");
    expect((yield* allocations.inspect(started.session.id)).allocations[0]?.state).toBe(
      "quarantined",
    );
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBeNull();

    finishProviderAllocation?.();
    operationSettled = true;
    // The callback outlived the interrupted adapter. Its late return is not
    // a durable completion or cancellation fence.
    expect(
      Exit.isFailure(
        yield* Effect.exit(
          allocations.resolveUnknownAllocation({
            sessionId: started.session.id,
            resource: "runner",
          }),
        ),
      ),
    ).toBe(true);
    now.value += 300001;
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
    expect(resources.has(`${started.session.id}/runner`)).toBe(true);
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBeNull();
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

it.effect("bounds proof, deletion, and unknown-owner resolution adapter calls", () =>
  Effect.gen(function* () {
    const now = { value: Date.now() };
    const sessions = yield* makePreviewSessionController(() => now.value);
    const sql = yield* SqlClient.SqlClient;
    const proofStarted = yield* Deferred.make<void>();
    const deletionStarted = yield* Deferred.make<void>();
    const resolutionStarted = yield* Deferred.make<void>();
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, resource }) => Effect.succeed(`${sessionId}/${resource}`),
        proveCleanup: ({ resources }) =>
          resources.some(({ resource }) => resource === "proof-hang")
            ? Deferred.succeed(proofStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(true),
        deleteOwned: ({ resource }) =>
          resource === "delete-hang"
            ? Deferred.succeed(deletionStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        resolveUnknown: () =>
          Deferred.succeed(resolutionStarted, undefined).pipe(Effect.andThen(Effect.never)),
      }),
      () => now.value,
      DEFAULT_PREVIEW_ALLOCATION_CONFIG,
      true,
      5,
    );
    yield* allocations.observeCapacity({ ...observation, observedAt: now.value, total: 10 });

    const proofSession = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/adapter-proof-timeout",
      manifests: {},
      requestedRevision: "timeout",
    });
    yield* allocations.reserveAndAllocate({
      sessionId: proofSession.session.id,
      demands: demand,
      resources: ["proof-hang"],
    });
    yield* sessions.stop(proofSession.session.id, proofSession.ownerIdentity);
    const proofFiber = yield* allocations
      .cleanup({ sessionId: proofSession.session.id })
      .pipe(Effect.forkChild);
    yield* Deferred.await(proofStarted);
    yield* TestClock.adjust(Duration.millis(5));
    expect(yield* Fiber.join(proofFiber)).toBe("waiting");
    expect((yield* allocations.inspect(proofSession.session.id)).reservations[0]?.releasedAt).toBe(
      null,
    );

    const deletionSession = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/adapter-delete-timeout",
      manifests: {},
      requestedRevision: "timeout",
    });
    yield* allocations.reserveAndAllocate({
      sessionId: deletionSession.session.id,
      demands: demand,
      resources: ["delete-hang"],
    });
    yield* sessions.stop(deletionSession.session.id, deletionSession.ownerIdentity);
    expect(yield* allocations.cleanup({ sessionId: deletionSession.session.id })).toBe("waiting");
    now.value += 5 * 60_000;
    const deletionFiber = yield* allocations
      .cleanup({ sessionId: deletionSession.session.id })
      .pipe(Effect.forkChild);
    yield* Deferred.await(deletionStarted);
    yield* TestClock.adjust(Duration.millis(5));
    expect(yield* Fiber.join(deletionFiber)).toBe("quarantined");
    expect(
      (yield* allocations.inspect(deletionSession.session.id)).reservations[0]?.releasedAt,
    ).toBeNull();

    const resolutionSession = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/adapter-resolution-timeout",
      manifests: {},
      requestedRevision: "timeout",
    });
    yield* allocations.reserveAndAllocate({
      sessionId: resolutionSession.session.id,
      demands: demand,
      resources: ["resolve-hang"],
    });
    yield* sessions.stop(resolutionSession.session.id, resolutionSession.ownerIdentity);
    yield* sql`UPDATE preview_allocation_ledger SET provider_resource_id=NULL, state='quarantined' WHERE session_id=${resolutionSession.session.id} AND resource='resolve-hang'`;
    const resolutionFiber = yield* Effect.result(
      allocations.resolveUnknownAllocation({
        sessionId: resolutionSession.session.id,
        resource: "resolve-hang",
      }),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(resolutionStarted);
    yield* TestClock.adjust(Duration.millis(10));
    expect((yield* Fiber.join(resolutionFiber))._tag).toBe("Failure");
    expect(
      (yield* allocations.inspect(resolutionSession.session.id)).reservations[0]?.releasedAt,
    ).toBeNull();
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

it.effect("matches imported profile selections independent of array order", () =>
  withAllocations(() =>
    Effect.gen(function* () {
      const allocations = yield* makePreviewAllocationController(testAdapter());
      yield* allocations.importBaseline({
        measurements: [],
        profiles: [
          {
            profile: "ordered-profile",
            selectedRoles: ["sheet-auth", "workflow"],
            ownedGroups: [],
            demands: [],
            resources: [],
          },
        ],
      });
      const plan = yield* allocations.planProfile({
        profile: "ordered-profile",
        selectedRoles: ["workflow", "sheet-auth"],
        ownedGroups: [],
      });
      expect(plan).toEqual({ demands: [], resources: [] });
    }),
  ),
);

it.effect("rejects incomplete and unsafe adapter profile demand plans", () =>
  withAllocations(() =>
    Effect.gen(function* () {
      const input = {
        profile: "adapter-profile-validation",
        selectedRoles: ["sheet-auth"],
        ownedGroups: ["auth"],
      };
      const validPlan = {
        demands: previewCapacityDimensionsByGroup.auth.map((dimension) => ({
          dimension,
          amount: 1,
          provider: "test-adapter",
          identity: "disposable-cluster",
        })),
        resources: ["auth"],
      };
      const invalidPlans = [
        {
          ...validPlan,
          demands: validPlan.demands.map((item, index) =>
            index === 0 ? { ...item, amount: 0 } : item,
          ),
        },
        {
          ...validPlan,
          demands: validPlan.demands.map((item, index) =>
            index === 0 ? { ...item, provider: "Bearer unsafe" } : item,
          ),
        },
      ];

      for (const plan of invalidPlans) {
        const allocations = yield* makePreviewAllocationController(
          testAdapter({ planProfile: () => Effect.succeed(plan) }),
        );
        const result = yield* Effect.result(allocations.planProfile(input));
        expect(result._tag).toBe("Failure");
      }
    }),
  ),
);

it.effect("serializes reservations so concurrent sessions cannot exceed measured capacity", () =>
  withAllocations(() =>
    Effect.gen(function* () {
      const allocations = yield* makePreviewAllocationController(testAdapter());
      yield* allocations.observeCapacity(observation);
      const outcomes = yield* Effect.all(
        [
          Effect.result(
            allocations.reserveAndAllocate({
              sessionId: "one",
              demands: demand,
              resources: ["runner"],
            }),
          ),
          Effect.result(
            allocations.reserveAndAllocate({
              sessionId: "two",
              demands: demand,
              resources: ["runner"],
            }),
          ),
        ],
        { concurrency: 2 },
      );
      expect(outcomes.filter((outcome) => outcome._tag === "Success")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome._tag === "Failure")).toHaveLength(1);
    }),
  ),
);

it.effect(
  "quarantines attempted partial allocations and records later resources as unallocated",
  () =>
    withAllocations((resources, sessions, now) =>
      Effect.gen(function* () {
        const started = yield* sessions.create({
          owner: "owner",
          checkout: "/tmp/partial-allocation",
          manifests: {},
          requestedRevision: "partial",
        });
        let reportedProvider = "test-adapter";
        let failDatabaseDeletion = false;
        const allocations = yield* makePreviewAllocationController(
          testAdapter({
            allocate: ({ sessionId, resource, ownerToken }) => {
              const allocated = Effect.sync(() => {
                const id = `${sessionId}/${resource}`;
                resources.set(id, ownerToken);
                return id;
              });
              return Effect.flatMap(allocated, (providerResourceId) =>
                resource === "index"
                  ? Effect.fail(new Error("provider response was lost"))
                  : Effect.succeed(providerResourceId),
              );
            },
            deleteOwned: ({ providerResourceId, ownerToken }) =>
              failDatabaseDeletion && providerResourceId.endsWith("/database")
                ? Effect.fail(new DeletionRefused("provider deletion failed"))
                : Effect.sync(() => {
                    if (resources.get(providerResourceId) !== ownerToken)
                      throw new Error("provider owner mismatch");
                    resources.delete(providerResourceId);
                  }),
            resolveUnknown: ({ sessionId, resource, ownerToken, providerIdentities }) =>
              Effect.sync(() => {
                const providerResourceId = `${sessionId}/${resource}`;
                if (resources.get(providerResourceId) !== ownerToken)
                  throw new Error("provider did not verify exact allocation ownership");
                return {
                  sessionId,
                  resource,
                  ownerToken,
                  provider: reportedProvider,
                  identity: providerIdentities[0]!.identity,
                  verifiedAt: now.value,
                  allocationSettled: true,
                  result: { status: "found" as const, providerResourceId },
                };
              }),
          }),
          () => now.value,
        );
        yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
        const result = yield* Effect.result(
          allocations.reserveAndAllocate({
            sessionId: started.session.id,
            demands: demand,
            resources: ["database", "index", "runner"],
          }),
        );
        expect(result._tag).toBe("Failure");
        const retry = yield* Effect.result(
          allocations.reserveAndAllocate({
            sessionId: started.session.id,
            demands: demand,
            resources: ["database"],
          }),
        );
        expect(retry._tag).toBe("Failure");
        yield* sessions.stop(started.session.id, started.ownerIdentity);
        const cleanup = yield* allocations.cleanup({ sessionId: started.session.id });
        expect(cleanup).toBe("quarantined");
        now.value += 5 * 60_000;
        failDatabaseDeletion = true;
        expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
        expect(resources.has(`${started.session.id}/database`)).toBe(true);
        expect(resources.has(`${started.session.id}/index`)).toBe(true);
        let state = yield* allocations.inspect(started.session.id);
        expect(state.allocations.map(({ state: allocationState }) => allocationState)).toEqual([
          "owned",
          "quarantined",
          "not-allocated",
        ]);
        expect(state.reservations[0]?.releasedAt).toBeNull();
        reportedProvider = "asserted-without-provider-evidence";
        const unsupportedResolution = yield* Effect.result(
          allocations.resolveUnknownAllocation({
            sessionId: started.session.id,
            resource: "index",
          }),
        );
        expect(unsupportedResolution._tag).toBe("Failure");
        expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
          null,
        );
        reportedProvider = "test-adapter";
        expect(
          yield* allocations.resolveUnknownAllocation({
            sessionId: started.session.id,
            resource: "index",
          }),
        ).toBe("resolved-owned");
        state = yield* allocations.inspect(started.session.id);
        expect(state.allocations.find(({ resource }) => resource === "index")?.state).toBe("owned");
        expect(state.allocations.find(({ resource }) => resource === "database")?.state).toBe(
          "owned",
        );
        expect(state.cleanup).toBe("waiting");
        const sql = yield* SqlClient.SqlClient;
        const resolutionRows =
          yield* sql`SELECT * FROM preview_allocation_resolutions WHERE session_id=${started.session.id}`;
        expect(resolutionRows).toHaveLength(1);
        expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
        expect((yield* allocations.inspect(started.session.id)).cleanup).toBe("waiting");
        now.value += 5 * 60_000;
        failDatabaseDeletion = false;
        expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
        expect(resources.has(`${started.session.id}/database`)).toBe(false);
        expect(resources.has(`${started.session.id}/index`)).toBe(false);
        expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
          now.value,
        );
      }),
    ),
);

it.effect("deletes dependent allocation resources in reverse creation order", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const deleted: string[] = [];
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/reverse-allocation-cleanup",
        manifests: {},
        requestedRevision: "reverse-cleanup",
      });
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocationOwnership: ({ resource }) => ({ id: resource }),
          allocate: ({ resource }) => Effect.succeed(resource),
          deleteOwned: ({ resource }) =>
            Effect.sync(() => {
              deleted.push(resource);
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["relay-service", "relay-attachment"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
      expect(deleted).toEqual(["relay-attachment", "relay-service"]);
    }),
  ),
);

it.effect("quarantines an unknown dependent before deleting its known dependency", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const deleted: string[] = [];
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/unknown-dependent-cleanup",
        manifests: {},
        requestedRevision: "unknown-dependent-cleanup",
      });
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocationOwnership: ({ resource }) => ({ id: resource }),
          allocate: ({ resource }) => Effect.succeed(resource),
          deleteOwned: ({ resource }) => Effect.sync(() => deleted.push(resource)),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["relay-service", "relay-attachment"],
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE preview_allocation_ledger SET provider_resource_id=NULL WHERE session_id=${started.session.id} AND resource='relay-attachment'`;
      yield* sessions.stop(started.session.id, started.ownerIdentity);
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      expect(deleted).toEqual([]);
      const state = yield* allocations.inspect(started.session.id);
      expect(state.allocations.find(({ resource }) => resource === "relay-service")?.state).toBe(
        "owned",
      );
      expect(state.reservations[0]?.releasedAt).toBeNull();
    }),
  ),
);

it.effect("does not delete dependencies after a dependent cleanup fails", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const deleteAttempts: string[] = [];
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/stop-on-dependent-cleanup-failure",
        manifests: {},
        requestedRevision: "stop-cleanup",
      });
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocationOwnership: ({ resource }) => ({ id: resource }),
          allocate: ({ resource }) => Effect.succeed(resource),
          deleteOwned: ({ resource }) =>
            Effect.gen(function* () {
              deleteAttempts.push(resource);
              if (resource === "relay-attachment")
                return yield* Effect.fail(new Error("attachment detach failed"));
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["relay-service", "relay-attachment"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      expect(deleteAttempts).toEqual(["relay-attachment"]);
    }),
  ),
);

it.effect("starts the five-minute deletion delay after a slow successful cleanup proof", () =>
  withAllocations((resources, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/slow-cleanup-proof",
        manifests: {},
        requestedRevision: "slow-proof",
      });
      let proofCalls = 0;
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocate: ({ sessionId, ownerToken, resource }) =>
            Effect.sync(() => {
              const id = `${sessionId}/${resource}`;
              resources.set(id, ownerToken);
              return id;
            }),
          proveCleanup: () =>
            Effect.sync(() => {
              proofCalls += 1;
              if (proofCalls === 1) now.value += 5 * 60_000;
              return true;
            }),
          deleteOwned: ({ providerResourceId, ownerToken }) =>
            Effect.sync(() => {
              if (resources.get(providerResourceId) !== ownerToken)
                throw new Error("owner mismatch");
              resources.delete(providerResourceId);
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      expect(resources.has(`${started.session.id}/runner`)).toBe(true);
      expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
        null,
      );

      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
      expect(resources.has(`${started.session.id}/runner`)).toBe(false);
    }),
  ),
);

it.effect("keeps one deletion deadline in progress and permits a later explicit retry", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/shared-cleanup-deadline",
      manifests: {},
      requestedRevision: "shared-deadline",
    });
    const deletionStarted = yield* Deferred.make<void>();
    let deletionCalls = 0;
    let allowRetryDeletion = false;
    const refusal = yield* Deferred.make<void>();
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: () => Effect.succeed(true),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.gen(function* () {
            deletionCalls += 1;
            if (allowRetryDeletion) {
              expect(resources.get(providerResourceId)).toBe(ownerToken);
              resources.delete(providerResourceId);
              return;
            }
            yield* Deferred.succeed(deletionStarted, undefined);
            // Explicit terminal refusal, distinct from an unobserved timeout.
            yield* Deferred.await(refusal);
            return yield* Effect.fail(new DeletionRefused("provider refused deletion"));
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    );
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sessions.stop(started.session.id, started.ownerIdentity);
    yield* allocations.markCleanupUnconfirmed({
      sessionId: started.session.id,
      reason: "gateway-cleanup-unconfirmed",
    });
    const preDeletionDeadlineAt = now() + Duration.toMillis(Duration.minutes(5));
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt,
      }),
    ).toBe("waiting");
    expect(deletionCalls).toBe(0);
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(null);
    yield* TestClock.adjust(Duration.minutes(5));

    const cleanup = yield* allocations
      .cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: now() + Duration.toMillis(Duration.minutes(5)),
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(deletionStarted);
    expect(deletionCalls).toBe(1);
    yield* TestClock.adjust(Duration.minutes(4));
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: now() + Duration.toMillis(Duration.minutes(5)),
      }),
    ).toBe("waiting");
    expect(deletionCalls).toBe(1);
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(null);
    yield* Deferred.succeed(refusal, undefined);
    expect(yield* Fiber.join(cleanup)).toBe("quarantined");
    yield* TestClock.adjust(Duration.minutes(1));
    const failedAttempt = yield* allocations.inspect(started.session.id);
    expect(failedAttempt.allocations[0]?.state).toBe("quarantined");
    expect(failedAttempt.allocations[0]?.failure).toBe("deletion-failed:Error");
    expect(failedAttempt.reservations[0]?.releasedAt).toBe(null);
    expect(failedAttempt.cleanupTiming?.deletionAttempt.status).toBe("expired");
    allowRetryDeletion = true;
    const retryStartedAt = now();
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: now() + Duration.toMillis(Duration.minutes(5)),
      }),
    ).toBe("cleaned");
    expect(deletionCalls).toBe(2);
    const state = yield* allocations.inspect(started.session.id);
    expect(state.allocations[0]?.state).toBe("deleted");
    expect(state.reservations[0]?.releasedAt).not.toBe(null);
    expect(state.cleanupTiming?.deletionAttempt.status).toBe("complete");
    expect(state.cleanupTiming?.deletionAttempt.startedAt).toBe(retryStartedAt);
    expect(state.cleanupTiming?.totalElapsedMs).toBe(Duration.toMillis(Duration.minutes(10)));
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

it.effect("starts the persisted deletion phase only after cleanup proof is stable", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/post-proof-deletion-phase",
      manifests: {},
      requestedRevision: "post-proof-deletion-phase",
    });
    let deletionCalls = 0;
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: () => Effect.succeed(true),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    );
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    const preDeletionDeadlineAt = now() + Duration.toMillis(Duration.minutes(5));
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt,
      }),
    ).toBe("waiting");
    const pendingStatus = yield* allocations.inspect(started.session.id);
    expect(pendingStatus.cleanupTiming?.proofValidation.status).toBe("validating");
    expect(pendingStatus.cleanupTiming?.proofValidation.remainingMs).toBe(
      Duration.toMillis(Duration.minutes(5)),
    );
    expect(pendingStatus.cleanupTiming?.deletionAttempt.status).toBe("not-started");
    const pendingTiming =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    expect((pendingTiming[0] as Record<string, unknown> | undefined)?.deletion_started_at).toBe(
      null,
    );
    expect(deletionCalls).toBe(0);
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(null);

    yield* TestClock.adjust(Duration.minutes(5));
    const eligibleDeletionDeadlineAt = now() + Duration.toMillis(Duration.minutes(5));
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: eligibleDeletionDeadlineAt,
      }),
    ).toBe("cleaned");
    expect(deletionCalls).toBe(1);
    const eligibleTiming =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    expect(
      Number((eligibleTiming[0] as Record<string, unknown> | undefined)?.deletion_started_at),
    ).toBe(eligibleDeletionDeadlineAt - Duration.toMillis(Duration.minutes(5)));
    const completedStatus = yield* allocations.inspect(started.session.id);
    expect(completedStatus.cleanupTiming?.totalElapsedMs).toBe(
      Duration.toMillis(Duration.minutes(5)),
    );
    expect(completedStatus.cleanupTiming?.proofValidation.status).toBe("complete");
    expect(completedStatus.cleanupTiming?.deletionAttempt.status).toBe("complete");
    expect(completedStatus.cleanupTiming?.deletionAttempt.startedAt).toBe(
      eligibleDeletionDeadlineAt - Duration.toMillis(Duration.minutes(5)),
    );
    expect(resources.has(`${started.session.id}/runner`)).toBe(false);
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).not.toBe(
      null,
    );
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

it.effect("migrates a legacy pre-proof timer before the first deletion attempt", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/legacy-pre-proof-deletion-timer",
      manifests: {},
      requestedRevision: "legacy-pre-proof-deletion-timer",
    });
    let deletionCalls = 0;
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: () => Effect.succeed(true),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    );
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    const initialDeadline = now() + Duration.toMillis(Duration.minutes(5));
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: initialDeadline,
      }),
    ).toBe("waiting");
    const proofRows =
      yield* sql`SELECT proof_at FROM preview_cleanup_state WHERE session_id=${started.session.id}`;
    const proofAt = Number((proofRows[0] as Record<string, unknown> | undefined)?.proof_at);

    // A prior implementation could persist the shared timer while proof was still stabilizing.
    yield* TestClock.adjust(Duration.minutes(4));
    const legacyTimer = proofAt + 1;
    const proofStableAt = proofAt + Duration.toMillis(Duration.minutes(5));
    expect(legacyTimer).toBeLessThan(now());
    expect(legacyTimer + Duration.toMillis(Duration.minutes(5)) - proofStableAt).toBe(1);
    yield* sql`UPDATE preview_cleanup_timing SET deletion_started_at=${legacyTimer} WHERE session_id=${started.session.id}`;
    const pendingProofState = yield* allocations.inspect(started.session.id);
    expect(pendingProofState.cleanupTiming?.proofValidation.status).toBe("validating");
    expect(pendingProofState.cleanupTiming?.deletionAttempt.status).toBe("unverified");
    expect(pendingProofState.cleanupTiming?.deletionAttempt.startedAt).toBe(legacyTimer);
    expect(pendingProofState.allocations[0]?.state).toBe("owned");
    expect(pendingProofState.reservations[0]?.releasedAt).toBe(null);
    expect(deletionCalls).toBe(0);
    yield* TestClock.adjust(Duration.minutes(1));

    const eligibleAttemptAt = now();
    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: eligibleAttemptAt + Duration.toMillis(Duration.minutes(5)),
      }),
    ).toBe("cleaned");
    const timingRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    expect(
      Number((timingRows[0] as Record<string, unknown> | undefined)?.deletion_started_at),
    ).toBe(eligibleAttemptAt);
    expect(deletionCalls).toBe(1);
    const state = yield* allocations.inspect(started.session.id);
    const deletionStartedAt = state.cleanupTiming?.deletionAttempt.startedAt;
    expect(deletionStartedAt).toBe(eligibleAttemptAt);
    expect((deletionStartedAt ?? -1) + Duration.toMillis(Duration.minutes(5))).toBe(
      eligibleAttemptAt + Duration.toMillis(Duration.minutes(5)),
    );
    expect(state.reservations[0]?.releasedAt).not.toBe(null);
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

it.effect("does not rebase a legacy timer while a fresh deletion claim remains", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/legacy-pre-proof-claim",
      manifests: {},
      requestedRevision: "legacy-pre-proof-claim",
    });
    let deletionCalls = 0;
    let proofCalls = 0;
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: () =>
          Effect.sync(() => {
            proofCalls += 1;
            return true;
          }),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    );
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    expect(
      yield* allocations.cleanup({
        sessionId: started.session.id,
        preDeletionDeadlineAt: now() + Duration.toMillis(Duration.minutes(5)),
      }),
    ).toBe("waiting");
    const proofRows =
      yield* sql`SELECT proof_at FROM preview_cleanup_state WHERE session_id=${started.session.id}`;
    const proofAt = Number((proofRows[0] as Record<string, unknown> | undefined)?.proof_at);
    yield* TestClock.adjust(Duration.minutes(4));

    const legacyTimer = proofAt + 1;
    yield* sql`UPDATE preview_cleanup_timing SET deletion_started_at=${legacyTimer} WHERE session_id=${started.session.id}`;
    yield* sql`UPDATE preview_allocation_ledger SET state='deleting', updated_at=${now()} WHERE session_id=${started.session.id} AND resource='runner'`;
    yield* TestClock.adjust(Duration.minutes(1));
    expect(legacyTimer + Duration.toMillis(Duration.minutes(5)) - now()).toBe(1);

    const activeClaimOutcome = yield* allocations.cleanup({
      sessionId: started.session.id,
      preDeletionDeadlineAt: now() + Duration.toMillis(Duration.minutes(5)),
    });
    const activeClaimTimingRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    const activeClaimLedger = yield* allocations.inspect(started.session.id);
    expect(activeClaimOutcome).toBe("quarantined");
    expect(
      Number(
        (activeClaimTimingRows[0] as Record<string, unknown> | undefined)?.deletion_started_at,
      ),
    ).toBe(legacyTimer);
    expect(activeClaimLedger.allocations[0]?.state).toBe("deleting");
    expect(activeClaimLedger.reservations[0]?.releasedAt).toBe(null);
    expect(deletionCalls).toBe(0);

    yield* sql`UPDATE preview_allocation_ledger SET updated_at=${now() - 10 * 60_000 - 1} WHERE session_id=${started.session.id} AND resource='runner' AND state='deleting'`;
    const proofCallsBeforeRetry = proofCalls;
    const retryStartedAt = now();
    const retryOutcome = yield* allocations.cleanup({
      sessionId: started.session.id,
      preDeletionDeadlineAt: retryStartedAt + Duration.toMillis(Duration.minutes(5)),
    });
    const retryTimingRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    const retryState = yield* allocations.inspect(started.session.id);

    expect(retryOutcome).toBe("cleaned");
    expect(proofCalls).toBeGreaterThan(proofCallsBeforeRetry);
    expect(
      Number((retryTimingRows[0] as Record<string, unknown> | undefined)?.deletion_started_at),
    ).toBe(retryStartedAt);
    expect(deletionCalls).toBe(1);
    expect(resources.size).toBe(0);
    expect(retryState.reservations[0]?.releasedAt).not.toBe(null);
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

it.effect("preserves a committed deletion claim when outer timeout interrupts delayed SQL", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const claimWriteStarted = yield* Deferred.make<void>();
    let delayNextClaimReturn = true;
    const delayedClaimSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        const statement = Reflect.apply(target, thisArg, args);
        if (!delayNextClaimReturn || !statement.compile()[0].includes("SET state='deleting'"))
          return statement;
        return Effect.gen(function* () {
          yield* statement;
          delayNextClaimReturn = false;
          yield* Deferred.succeed(claimWriteStarted, undefined);
          // Simulate a committed claim whose SQL acknowledgment never arrives.
          return yield* Effect.never;
        });
      },
    });
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/outer-cleanup-timeout-before-adapter-timeout",
      manifests: {},
      requestedRevision: "outer-cleanup-timeout-before-adapter-timeout",
    });
    let deletionCalls = 0;
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: () => Effect.succeed(true),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      Duration.toMillis(Duration.minutes(10)),
    ).pipe(Effect.provideService(SqlClient.SqlClient, delayedClaimSql));
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
    yield* TestClock.adjust(Duration.minutes(5));

    const cleanupFiber = yield* Effect.forkChild(
      Effect.exit(allocations.cleanup({ sessionId: started.session.id })),
    );
    yield* Deferred.await(claimWriteStarted);
    const activeAttempt = yield* allocations.inspect(started.session.id);
    expect(activeAttempt.cleanupTiming?.deletionAttempt.status).toBe("in-progress");
    expect(activeAttempt.cleanupTiming?.deletionAttempt.startedAt).toBe(now());
    expect(activeAttempt.allocations[0]?.state).toBe("deleting");
    expect(activeAttempt.reservations[0]?.releasedAt).toBe(null);
    yield* TestClock.adjust(Duration.minutes(5));
    const firstAttempt = yield* Fiber.join(cleanupFiber);
    expect(Exit.isFailure(firstAttempt)).toBe(true);
    if (Exit.isFailure(firstAttempt)) {
      const failure = Option.getOrUndefined(Cause.findErrorOption(firstAttempt.cause));
      expect(failure).toMatchObject({ reason: "cleanup-deletion-deadline-exceeded" });
    }
    expect(deletionCalls).toBe(0);

    yield* allocations.markCleanupUnconfirmed({
      sessionId: started.session.id,
      reason: "cleanup-deadline-exceeded",
    });
    const unresolved = yield* allocations.inspect(started.session.id);
    expect(unresolved.cleanup).toBe("quarantined");
    expect(unresolved.allocations[0]?.state).toBe("deleting");
    expect(unresolved.reservations[0]?.releasedAt).toBe(null);

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
    expect(deletionCalls).toBe(0);
    expect((yield* allocations.inspect(started.session.id)).allocations[0]?.state).toBe("deleting");

    // The retry gets a new attempt only after the persisted claim is stale and proof is rechecked.
    yield* TestClock.adjust(Duration.minutes(5));
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
    expect(deletionCalls).toBe(1);
    const recovered = yield* allocations.inspect(started.session.id);
    expect(recovered.allocations[0]?.state).toBe("deleted");
    expect(recovered.reservations[0]?.releasedAt).not.toBe(null);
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

it.effect("does not delete after a concurrent failed proof invalidates a prepared cleanup", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const claimWriteReached = yield* Deferred.make<void>();
    const resumeClaimWrite = yield* Deferred.make<void>();
    let holdClaimWrite = true;
    const delayedClaimSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        const statement = Reflect.apply(target, thisArg, args);
        const [query] = statement.compile();
        if (!holdClaimWrite || !query.includes("SET state='deleting'")) return statement;
        holdClaimWrite = false;
        return Effect.gen(function* () {
          yield* Deferred.succeed(claimWriteReached, undefined);
          yield* Deferred.await(resumeClaimWrite);
          return yield* statement;
        });
      },
    });
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/cleanup-proof-invalidated-by-failed-proof",
      manifests: {},
      requestedRevision: "cleanup-proof-invalidated-by-failed-proof",
    });
    let proofCalls = 0;
    let deletionCalls = 0;
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: () =>
          Effect.sync(() => {
            proofCalls += 1;
            return proofCalls !== 3;
          }),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    ).pipe(Effect.provideService(SqlClient.SqlClient, delayedClaimSql));
    yield* allocations.observeCapacity({ ...observation, observedAt: now() });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["runner"],
    });
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
    yield* TestClock.adjust(Duration.minutes(5));

    const preparedCleanup = yield* allocations
      .cleanup({ sessionId: started.session.id })
      .pipe(Effect.forkChild);
    yield* Deferred.await(claimWriteReached);
    const startedTimerRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    const [startedTimer] = Schema.decodeUnknownSync(deletionAttemptStartRowsSchema)(
      startedTimerRows,
    );
    expect(startedTimer?.deletion_started_at).toBe(now());
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
    expect(proofCalls).toBe(3);

    yield* Deferred.succeed(resumeClaimWrite, undefined);
    const cleanupOutcome = yield* Fiber.join(preparedCleanup);
    expect(deletionCalls).toBe(0);
    expect(resources.has(`${started.session.id}/runner`)).toBe(true);
    const state = yield* allocations.inspect(started.session.id);
    expect(state.allocations[0]?.state).toBe("owned");
    expect(state.reservations[0]?.releasedAt).toBeNull();
    expect(state.cleanupTiming?.proofValidation.status).toBe("unverified");
    expect(state.cleanupTiming?.deletionAttempt.status).toBe("unverified");
    const timingRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    const [timingRow] = Schema.decodeUnknownSync(deletionAttemptStartRowsSchema)(timingRows);
    expect(timingRow?.deletion_started_at).toBe(now());
    expect(cleanupOutcome).toBe("waiting");

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
    expect(deletionCalls).toBe(0);
    yield* TestClock.adjust(Duration.minutes(5));
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
    expect(deletionCalls).toBe(1);
    expect(
      (yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt,
    ).not.toBeNull();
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

it.effect("does not delete a known resource after concurrent unknown-owner resolution", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const claimWriteReached = yield* Deferred.make<void>();
    const resumeClaimWrite = yield* Deferred.make<void>();
    let holdClaimWrite = true;
    const delayedClaimSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        const statement = Reflect.apply(target, thisArg, args);
        const [query] = statement.compile();
        if (!holdClaimWrite || !query.includes("SET state='deleting'")) return statement;
        holdClaimWrite = false;
        return Effect.gen(function* () {
          yield* Deferred.succeed(claimWriteReached, undefined);
          yield* Deferred.await(resumeClaimWrite);
          return yield* statement;
        });
      },
    });
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/cleanup-proof-invalidated-by-resolution",
      manifests: {},
      requestedRevision: "cleanup-proof-invalidated-by-resolution",
    });
    let deletionCalls = 0;
    const proofs: { readonly resource: string; readonly providerResourceId: string | null }[][] =
      [];
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: ({ resources: proofResources }) =>
          Effect.sync(() => {
            proofs.push(
              proofResources.map(({ resource, providerResourceId }) => ({
                resource,
                providerResourceId,
              })),
            );
            return true;
          }),
        resolveUnknown: ({ sessionId, resource, ownerToken, providerIdentities }) =>
          Effect.sync(() => ({
            sessionId,
            resource,
            ownerToken,
            ...providerIdentities[0]!,
            verifiedAt: now(),
            allocationSettled: true,
            result: {
              status: "found" as const,
              providerResourceId: `${sessionId}/${resource}`,
            },
          })),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    ).pipe(Effect.provideService(SqlClient.SqlClient, delayedClaimSql));
    yield* allocations.observeCapacity({ ...observation, observedAt: now(), total: 10 });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["unknown", "known"],
    });
    yield* sql`UPDATE preview_allocation_ledger SET provider_resource_id=NULL, state='quarantined' WHERE session_id=${started.session.id} AND resource='unknown'`;
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
    yield* TestClock.adjust(Duration.minutes(5));

    const preparedCleanup = yield* allocations
      .cleanup({ sessionId: started.session.id })
      .pipe(Effect.forkChild);
    yield* Deferred.await(claimWriteReached);
    const startedTimerRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    const [startedTimer] = Schema.decodeUnknownSync(deletionAttemptStartRowsSchema)(
      startedTimerRows,
    );
    expect(startedTimer?.deletion_started_at).toBe(now());
    expect(
      yield* allocations.resolveUnknownAllocation({
        sessionId: started.session.id,
        resource: "unknown",
      }),
    ).toBe("resolved-owned");

    yield* Deferred.succeed(resumeClaimWrite, undefined);
    const cleanupOutcome = yield* Fiber.join(preparedCleanup);
    expect(deletionCalls).toBe(0);
    expect(resources.has(`${started.session.id}/known`)).toBe(true);
    expect(resources.has(`${started.session.id}/unknown`)).toBe(true);
    const state = yield* allocations.inspect(started.session.id);
    expect(state.allocations.map(({ state: allocationState }) => allocationState)).toEqual([
      "owned",
      "owned",
    ]);
    expect(state.reservations[0]?.releasedAt).toBeNull();
    expect(state.cleanupTiming?.proofValidation.status).toBe("unverified");
    expect(state.cleanupTiming?.deletionAttempt.status).toBe("unverified");
    const timingRows =
      yield* sql`SELECT deletion_started_at FROM preview_cleanup_timing WHERE session_id=${started.session.id}`;
    const [timingRow] = Schema.decodeUnknownSync(deletionAttemptStartRowsSchema)(timingRows);
    expect(timingRow?.deletion_started_at).toBe(now());
    expect(cleanupOutcome).toBe("waiting");

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
    expect(deletionCalls).toBe(0);
    yield* TestClock.adjust(Duration.minutes(5));
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
    expect(deletionCalls).toBe(2);
    expect(proofs.at(-1)?.find(({ resource }) => resource === "unknown")?.providerResourceId).toBe(
      `${started.session.id}/unknown`,
    );
    expect(
      (yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt,
    ).not.toBeNull();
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

it.effect("preserves verified absence when stale cleanup reaches an unknown resource", () =>
  Effect.gen(function* () {
    const fixture = yield* makeVerifiedAbsentCleanupFixture();
    const { allocations, delayedSql, deletionCalls, resources, started } = fixture;

    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
    const providerResourceId = `${started.session.id}/runner`;
    resources.delete(providerResourceId);
    yield* TestClock.adjust(Duration.minutes(5));

    yield* delayedSql.holdNext();
    const staleCleanup = yield* allocations
      .cleanup({ sessionId: started.session.id })
      .pipe(Effect.forkChild);
    yield* Deferred.await(delayedSql.reached);
    expect(
      yield* allocations.resolveUnknownAllocation({
        sessionId: started.session.id,
        resource: "runner",
      }),
    ).toBe("verified-absent");
    const resolved = yield* allocations.inspect(started.session.id);
    expect(resolved.allocations.map(({ state, failure }) => ({ state, failure }))).toEqual([
      { state: "deleted", failure: "provider-verified-absent" },
    ]);
    expect(resolved.reservations.map(({ releasedAt }) => releasedAt)).toEqual([null]);

    yield* Deferred.succeed(delayedSql.resume, undefined);
    expect(yield* Fiber.join(staleCleanup)).toBe("waiting");
    const afterStaleCleanup = yield* allocations.inspect(started.session.id);
    expect(deletionCalls.value).toBe(0);
    expect(resources.has(providerResourceId)).toBe(false);
    expect(afterStaleCleanup.allocations.map(({ state, failure }) => ({ state, failure }))).toEqual(
      [{ state: "deleted", failure: "provider-verified-absent" }],
    );
    expect(afterStaleCleanup.cleanup).toBe("waiting");
    expect(afterStaleCleanup.reservations.map(({ releasedAt }) => releasedAt)).toEqual([null]);

    // A later explicit cleanup revalidates proof and safely finishes the same recorded session.
    yield* TestClock.adjust(Duration.minutes(5));
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
    expect(
      (yield* allocations.inspect(started.session.id)).reservations.map(
        ({ releasedAt }) => releasedAt,
      ),
    ).toEqual([null]);
    yield* TestClock.adjust(Duration.minutes(5));
    expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
    expect(deletionCalls.value).toBe(0);
    const recovered = yield* allocations.inspect(started.session.id);
    expect(recovered.allocations.map(({ state }) => state)).toEqual(["deleted"]);
    expect(recovered.reservations.map(({ releasedAt }) => releasedAt)).not.toContain(null);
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

it.effect("revalidates proof against the ledger snapshot before authorizing deletion", () =>
  Effect.gen(function* () {
    const testClock = yield* TestClock.testClockWith((clock) => Effect.succeed(clock));
    const now = () => testClock.currentTimeMillisUnsafe();
    const sql = yield* SqlClient.SqlClient;
    const authorizationSnapshotReached = yield* Deferred.make<void>();
    const resumeAuthorizationSnapshot = yield* Deferred.make<void>();
    let holdAuthorizationSnapshot = true;
    const delayedAuthorizationSnapshotSql = new Proxy(sql, {
      apply(target, thisArg, args) {
        const statement = Reflect.apply(target, thisArg, args);
        const [query] = statement.compile();
        const combinedSnapshot =
          query.includes("AS proof_generation") &&
          query.includes("LEFT JOIN preview_allocation_ledger");
        const legacyGenerationRead = query.includes(
          "SELECT generation FROM preview_cleanup_proof_fences",
        );
        if (!holdAuthorizationSnapshot || (!combinedSnapshot && !legacyGenerationRead))
          return statement;
        holdAuthorizationSnapshot = false;
        return Effect.gen(function* () {
          const rows = combinedSnapshot ? yield* statement : undefined;
          yield* Deferred.succeed(authorizationSnapshotReached, undefined);
          yield* Deferred.await(resumeAuthorizationSnapshot);
          if (combinedSnapshot) return rows;
          return yield* statement;
        });
      },
    });
    const resources = new Map<string, string>();
    const sessions = yield* makePreviewSessionController(now);
    const started = yield* sessions.create({
      owner: "owner",
      checkout: "/tmp/cleanup-proof-ledger-snapshot-coherence",
      manifests: {},
      requestedRevision: "cleanup-proof-ledger-snapshot-coherence",
    });
    const proofs: { readonly resource: string; readonly providerResourceId: string | null }[][] =
      [];
    let deletionCalls = 0;
    const allocations = yield* makePreviewAllocationController(
      testAdapter({
        allocate: ({ sessionId, ownerToken, resource }) =>
          Effect.sync(() => {
            const providerResourceId = `${sessionId}/${resource}`;
            resources.set(providerResourceId, ownerToken);
            return providerResourceId;
          }),
        proveCleanup: ({ resources: proofResources }) =>
          Effect.sync(() => {
            proofs.push(
              proofResources.map(({ resource, providerResourceId }) => ({
                resource,
                providerResourceId,
              })),
            );
            return true;
          }),
        resolveUnknown: ({ sessionId, resource, ownerToken, providerIdentities }) =>
          Effect.sync(() => {
            const providerIdentity = providerIdentities[0];
            if (providerIdentity === undefined) throw new Error("provider identity missing");
            return {
              sessionId,
              resource,
              ownerToken,
              ...providerIdentity,
              verifiedAt: now(),
              allocationSettled: true,
              result: {
                status: "found" as const,
                providerResourceId: `${sessionId}/${resource}`,
              },
            };
          }),
        deleteOwned: ({ providerResourceId, ownerToken }) =>
          Effect.sync(() => {
            expect(resources.get(providerResourceId)).toBe(ownerToken);
            deletionCalls += 1;
            resources.delete(providerResourceId);
          }),
      }),
      now,
      undefined,
      true,
      10 * 60_000,
    ).pipe(Effect.provideService(SqlClient.SqlClient, delayedAuthorizationSnapshotSql));
    yield* allocations.observeCapacity({ ...observation, observedAt: now(), total: 10 });
    yield* allocations.reserveAndAllocate({
      sessionId: started.session.id,
      demands: demand,
      resources: ["unknown", "known"],
    });
    yield* sql`UPDATE preview_allocation_ledger SET provider_resource_id=NULL, state='quarantined' WHERE session_id=${started.session.id} AND resource='unknown'`;
    yield* sessions.stop(started.session.id, started.ownerIdentity);

    const stalePreparedCleanup = yield* allocations
      .cleanup({ sessionId: started.session.id })
      .pipe(Effect.forkChild);
    yield* Deferred.await(authorizationSnapshotReached);
    expect(
      yield* allocations.resolveUnknownAllocation({
        sessionId: started.session.id,
        resource: "unknown",
      }),
    ).toBe("resolved-owned");
    yield* Deferred.succeed(resumeAuthorizationSnapshot, undefined);
    const staleCleanupOutcome = yield* Fiber.join(stalePreparedCleanup);

    expect(deletionCalls).toBe(0);
    expect(resources.has(`${started.session.id}/known`)).toBe(true);
    expect(resources.has(`${started.session.id}/unknown`)).toBe(true);
    expect(proofs[0]?.find(({ resource }) => resource === "unknown")?.providerResourceId).toBe(
      null,
    );
    const staleState = yield* allocations.inspect(started.session.id);
    expect(staleState.allocations.every(({ state }) => state === "owned")).toBe(true);
    expect(staleState.reservations[0]?.releasedAt).toBeNull();
    expect(staleCleanupOutcome).toBe("waiting");

    yield* TestClock.adjust(Duration.minutes(5));
    const unstableProofOutcome = yield* allocations.cleanup({ sessionId: started.session.id });
    expect(deletionCalls).toBe(0);
    expect(resources.has(`${started.session.id}/known`)).toBe(true);
    expect(resources.has(`${started.session.id}/unknown`)).toBe(true);
    expect(proofs.at(-1)?.find(({ resource }) => resource === "unknown")?.providerResourceId).toBe(
      `${started.session.id}/unknown`,
    );
    expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBeNull();
    expect(unstableProofOutcome).toBe("waiting");

    yield* TestClock.adjust(Duration.minutes(5));
    const finalCleanupOutcome = yield* allocations.cleanup({ sessionId: started.session.id });
    expect(deletionCalls).toBe(2);
    expect(resources.size).toBe(0);
    expect(
      (yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt,
    ).not.toBeNull();
    expect(finalCleanupOutcome).toBe("cleaned");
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

it.effect("resets the deletion delay when a later cleanup proof is revoked", () =>
  withAllocations((resources, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/revoked-cleanup-proof",
        manifests: {},
        requestedRevision: "revoked-proof",
      });
      let proofSucceeds = true;
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocate: ({ sessionId, ownerToken, resource }) =>
            Effect.sync(() => {
              const id = `${sessionId}/${resource}`;
              resources.set(id, ownerToken);
              return id;
            }),
          proveCleanup: () => Effect.succeed(proofSucceeds),
          deleteOwned: ({ providerResourceId, ownerToken }) =>
            Effect.sync(() => {
              if (resources.get(providerResourceId) !== ownerToken)
                throw new Error("owner mismatch");
              resources.delete(providerResourceId);
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 5 * 60_000;
      proofSucceeds = false;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      proofSucceeds = true;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      expect(resources.has(`${started.session.id}/runner`)).toBe(true);
      expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
        null,
      );

      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
      expect(resources.has(`${started.session.id}/runner`)).toBe(false);
    }),
  ),
);

it.effect("supports concurrent first cleanup calls for a session with no allocations", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/concurrent-empty-cleanup",
        manifests: {},
        requestedRevision: "concurrent-empty-cleanup",
      });
      const allocations = yield* makePreviewAllocationController(
        testAdapter({ proveCleanup: () => Effect.succeed(false) }),
        () => now.value,
      );
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      const outcomes = yield* Effect.all(
        [
          allocations.cleanup({ sessionId: started.session.id }),
          allocations.cleanup({ sessionId: started.session.id }),
        ],
        { concurrency: 2 },
      );

      expect(outcomes).toEqual(["waiting", "waiting"]);
      const state = yield* allocations.inspect(started.session.id);
      expect(state.cleanup).toBe("waiting");
      expect(state.allocations).toEqual([]);
      expect(state.reservations).toEqual([]);
    }),
  ),
);

it.effect("quarantines unsettled accepted work after the bounded recovery window", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/settlement-timeout",
        manifests: {},
        requestedRevision: "settlement-timeout",
      });
      const active = yield* sessions.activate(
        started.session.id,
        started.session.generation,
        started.supervisorIdentity,
        "settlement-timeout",
      );
      yield* sessions.admit(started.session.id, active.generation);
      const allocations = yield* makePreviewAllocationController(
        testAdapter({ proveCleanup: () => Effect.succeed(true) }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 10 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      const state = yield* allocations.inspect(started.session.id);
      expect(state.cleanup).toBe("quarantined");
      expect(state.reservations).toHaveLength(1);
      expect(state.reservations[0]?.releasedAt).toBe(null);
      expect(state.allocations[0]?.state).toBe("owned");
    }),
  ),
);

it.effect("clears only settlement quarantine after accepted work settles", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/settlement-quarantine-recovery",
        manifests: {},
        requestedRevision: "settlement-quarantine-recovery",
      });
      const active = yield* sessions.activate(
        started.session.id,
        started.session.generation,
        started.supervisorIdentity,
        "settlement-quarantine-recovery",
      );
      yield* sessions.admit(started.session.id, active.generation);
      const allocations = yield* makePreviewAllocationController(testAdapter(), () => now.value);
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 10 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      let cleanupRows =
        yield* sql`SELECT quarantine_reason FROM preview_cleanup_state WHERE session_id=${started.session.id}`;

      expect(
        (
          cleanupRows[0] /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
            string,
            unknown
          >
        ) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */
          .quarantine_reason,
      ).toBe("accepted-work-settlement-unproven");

      yield* sessions.settle(started.session.id, active.generation);
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      cleanupRows =
        yield* sql`SELECT quarantine_reason FROM preview_cleanup_state WHERE session_id=${started.session.id}`;

      expect(
        (
          cleanupRows[0] /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
            string,
            unknown
          >
        ) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */
          .quarantine_reason,
      ).toBe(null);

      yield* sql`UPDATE preview_cleanup_state SET quarantine_reason='deletion-failed' WHERE session_id=${started.session.id}`;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      cleanupRows =
        yield* sql`SELECT quarantine_reason FROM preview_cleanup_state WHERE session_id=${started.session.id}`;

      expect(
        (
          cleanupRows[0] /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Record<
            string,
            unknown
          >
        ) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */
          .quarantine_reason,
      ).toBe("deletion-failed");
      expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
        null,
      );
    }),
  ),
);

it.effect("serializes concurrent deletion claims and retains reservations until confirmation", () =>
  withAllocations((resources, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/concurrent-cleanup",
        manifests: {},
        requestedRevision: "concurrent-cleanup",
      });
      const deleteStarted = yield* Deferred.make<void>();
      const permitDelete = yield* Deferred.make<void>();
      let deleteCalls = 0;
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocate: ({ sessionId, ownerToken, resource }) =>
            Effect.sync(() => {
              const id = `${sessionId}/${resource}`;
              resources.set(id, ownerToken);
              return id;
            }),
          deleteOwned: ({ providerResourceId, ownerToken }) =>
            Effect.gen(function* () {
              yield* Effect.sync(() => {
                deleteCalls += 1;
              });
              yield* Deferred.succeed(deleteStarted, undefined);
              yield* Deferred.await(permitDelete);
              if (resources.get(providerResourceId) !== ownerToken)
                return yield* Effect.fail(new Error("owner mismatch"));
              yield* Effect.sync(() => resources.delete(providerResourceId));
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 5 * 60_000;

      const firstCleanup = yield* allocations
        .cleanup({ sessionId: started.session.id })
        .pipe(Effect.forkChild);
      yield* Deferred.await(deleteStarted);
      expect((yield* allocations.inspect(started.session.id)).allocations[0]?.failure).toBe(
        "deletion-dispatch-unresolved",
      );
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      expect(deleteCalls).toBe(1);
      expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
        null,
      );

      yield* Deferred.succeed(permitDelete, undefined);
      expect(yield* Fiber.join(firstCleanup)).toBe("cleaned");
      expect((yield* allocations.inspect(started.session.id)).allocations[0]?.failure).toBeNull();
      expect(resources.has(`${started.session.id}/runner`)).toBe(false);
      expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
        now.value,
      );
    }),
  ),
);

it.effect(
  "waits for ended settlement and the proof delay, then deletes only exact owned resources idempotently",
  () =>
    withAllocations((resources, sessions, now) =>
      Effect.gen(function* () {
        const started = yield* sessions.create({
          owner: "owner",
          checkout: "/tmp/owned",
          manifests: {},
          requestedRevision: "revision",
        });
        const allocations = yield* makePreviewAllocationController(
          testAdapter({
            allocate: ({ sessionId, ownerToken, resource }) =>
              Effect.sync(() => {
                const id = `${sessionId}/${resource}`;
                resources.set(id, ownerToken);
                return id;
              }),
            deleteOwned: ({ providerResourceId, ownerToken }) =>
              Effect.sync(() => {
                if (resources.get(providerResourceId) !== ownerToken)
                  throw new Error("owner mismatch");
                resources.delete(providerResourceId);
              }),
          }),
          () => now.value,
        );
        yield* allocations.observeCapacity(observation);
        yield* allocations.reserveAndAllocate({
          sessionId: started.session.id,
          demands: demand,
          resources: ["db"],
        });
        resources.set("other-session/db", "other-owner");
        const active = yield* sessions.activate(
          started.session.id,
          started.session.generation,
          started.supervisorIdentity,
          "revision",
        );
        yield* sessions.admit(started.session.id, active.generation);
        const live = yield* Effect.result(
          allocations.cleanup({
            sessionId: started.session.id,
          }),
        );
        expect(live._tag).toBe("Failure");
        yield* sessions.stop(started.session.id, started.ownerIdentity);
        expect(
          yield* allocations.cleanup({
            sessionId: started.session.id,
          }),
        ).toBe("waiting");
        yield* sessions.settle(started.session.id, active.generation);
        expect(
          yield* allocations.cleanup({
            sessionId: started.session.id,
          }),
        ).toBe("waiting");
        expect((yield* allocations.inspect(started.session.id)).cleanup).toBe("waiting");
        now.value += 5 * 60_000;
        expect(
          yield* allocations.cleanup({
            sessionId: started.session.id,
          }),
        ).toBe("cleaned");
        expect(resources.has(`${started.session.id}/db`)).toBe(false);
        expect(resources.get("other-session/db")).toBe("other-owner");
        expect(
          yield* allocations.cleanup({
            sessionId: started.session.id,
          }),
        ).toBe("cleaned");
      }),
    ),
);

it.effect("quarantines failed deletions and does not release their capacity", () =>
  withAllocations((_, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/quarantine",
        manifests: {},
        requestedRevision: "revision",
      });
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocationOwnership: () => ({ id: "provider-id" }),
          allocate: () => Effect.succeed("provider-id"),
          deleteOwned: () => Effect.fail(new Error("not found ambiguously")),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity(observation);
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["index"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);
      expect(
        yield* allocations.cleanup({
          sessionId: started.session.id,
        }),
      ).toBe("waiting");
      now.value += 5 * 60_000;
      expect(
        yield* allocations.cleanup({
          sessionId: started.session.id,
        }),
      ).toBe("quarantined");
      const blocked = yield* Effect.result(
        allocations.reserveAndAllocate({
          sessionId: "next",
          demands: demand,
          resources: ["next"],
        }),
      );
      expect(blocked._tag).toBe("Failure");
    }),
  ),
);

it.effect("quarantines when the deletion phase expires between owned resources", () =>
  withAllocations((resources, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/deletion-deadline",
        manifests: {},
        requestedRevision: "deletion-deadline",
      });
      let deleteCalls = 0;
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocate: ({ sessionId, ownerToken, resource }) =>
            Effect.sync(() => {
              const id = `${sessionId}/${resource}`;
              resources.set(id, ownerToken);
              return id;
            }),
          deleteOwned: ({ providerResourceId, ownerToken }) =>
            Effect.sync(() => {
              deleteCalls += 1;
              if (resources.get(providerResourceId) !== ownerToken)
                throw new Error("owner mismatch");
              resources.delete(providerResourceId);
              now.value += 5 * 60_000 + 1;
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["first", "second"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");

      const state = yield* allocations.inspect(started.session.id);
      expect(deleteCalls).toBe(1);
      expect(state.cleanup).toBe("quarantined");
      expect(
        state.allocations.filter(({ state: allocationState }) => allocationState === "deleted"),
      ).toHaveLength(1);
      const remaining = state.allocations.find(
        ({ state: allocationState }) => allocationState === "owned",
      );
      expect(remaining).toBeDefined();
      expect(state.reservations[0]?.releasedAt).toBe(null);

      expect(
        resources.has(
          `${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ started.session.id /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}/${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ remaining?.resource /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
        ),
      ).toBe(true);
    }),
  ),
);

it.effect("does not release capacity when the final deletion ends after its phase deadline", () =>
  withAllocations((resources, sessions, now) =>
    Effect.gen(function* () {
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/final-deletion-deadline",
        manifests: {},
        requestedRevision: "final-deletion-deadline",
      });
      const allocations = yield* makePreviewAllocationController(
        testAdapter({
          allocate: ({ sessionId, ownerToken, resource }) =>
            Effect.sync(() => {
              const id = `${sessionId}/${resource}`;
              resources.set(id, ownerToken);
              return id;
            }),
          deleteOwned: ({ providerResourceId, ownerToken }) =>
            Effect.sync(() => {
              if (resources.get(providerResourceId) !== ownerToken)
                throw new Error("owner mismatch");
              resources.delete(providerResourceId);
              now.value += 5 * 60_000 + 1;
            }),
        }),
        () => now.value,
      );
      yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("waiting");
      now.value += 5 * 60_000;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      const quarantined = yield* allocations.inspect(started.session.id);
      expect(quarantined.allocations[0]?.state).toBe("deleted");
      expect(quarantined.reservations[0]?.releasedAt).toBe(null);

      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("cleaned");
      expect((yield* allocations.inspect(started.session.id)).reservations[0]?.releasedAt).toBe(
        now.value,
      );
    }),
  ),
);

it.effect("quarantines unledgered legacy resources and retains reservations", () =>
  withAllocations((_, sessions) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const started = yield* sessions.create({
        owner: "owner",
        checkout: "/tmp/legacy-resource",
        manifests: {},
        requestedRevision: "revision",
      });
      const allocations = yield* makePreviewAllocationController(testAdapter());
      yield* allocations.observeCapacity(observation);
      yield* allocations.reserveAndAllocate({
        sessionId: started.session.id,
        demands: demand,
        resources: ["runner"],
      });
      yield* sessions.stop(started.session.id, started.ownerIdentity);
      yield* sql`UPDATE preview_sessions SET resource_ids=${JSON.stringify({ legacy: "unknown-id" })} WHERE id=${started.session.id}`;
      expect(yield* allocations.cleanup({ sessionId: started.session.id })).toBe("quarantined");
      const state = yield* allocations.inspect(started.session.id);
      expect(state.cleanup).toBe("quarantined");
      expect(state.reservations[0]?.releasedAt).toBeNull();
    }),
  ),
);

it.live("recovers a stale deletion claim after a controller restart", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "preview-deletion-claim-restart-",
    });
    const database = path.join(directory, "authority.sqlite");
    const resourceRoot = path.join(directory, "resources");
    const now = { value: Date.now() };
    const started = yield* Effect.scoped(
      Effect.gen(function* () {
        const sessions = yield* makePreviewSessionController(() => now.value);
        const allocations = yield* makePreviewAllocationController(
          makeLocalFilesystemPreviewResourceAdapter(resourceRoot),
          () => now.value,
        );
        const session = yield* sessions.create({
          owner: "owner",
          checkout: directory,
          manifests: {},
          requestedRevision: "deletion-claim-restart",
        });
        yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
        const resource = yield* allocations.reserveAndAllocate({
          sessionId: session.session.id,
          demands: demand,
          resources: ["runner"],
        });
        const stopped = yield* sessions.stop(session.session.id, session.ownerIdentity);
        expect(yield* allocations.cleanup({ sessionId: session.session.id })).toBe("waiting");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE preview_allocation_ledger SET state='deleting', updated_at=${now.value - DEFAULT_PREVIEW_RESOURCE_ADAPTER_TIMEOUT_MS - 1} WHERE session_id=${session.session.id} AND resource='runner'`;
        return {
          id: session.session.id,
          endedAt: stopped.endedAt!,
          resourcePath: resource.runner!,
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(SqliteClient.layer({ filename: database }), NodeServices.layer),
        ),
      ),
    );

    now.value = started.endedAt + 1;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const allocations = yield* makePreviewAllocationController(
          makeLocalFilesystemPreviewResourceAdapter(resourceRoot),
          () => now.value,
        );
        expect(yield* allocations.cleanup({ sessionId: started.id })).toBe("waiting");
        const recovered = yield* allocations.inspect(started.id);
        expect(recovered.allocations[0]?.state).toBe("deleting");
        expect(recovered.reservations[0]?.releasedAt).toBeNull();
        expect(yield* fileSystem.exists(started.resourcePath)).toBe(true);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(SqliteClient.layer({ filename: database }), NodeServices.layer),
        ),
      ),
    );

    now.value = started.endedAt + 5 * 60_000 + 1;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const allocations = yield* makePreviewAllocationController(
          makeLocalFilesystemPreviewResourceAdapter(resourceRoot),
          () => now.value,
        );
        expect(yield* allocations.cleanup({ sessionId: started.id })).toBe("cleaned");
        const recovered = yield* allocations.inspect(started.id);
        expect(recovered.allocations[0]?.state).toBe("deleted");
        expect(recovered.reservations[0]?.releasedAt).toBe(now.value);
        expect(yield* fileSystem.exists(started.resourcePath)).toBe(false);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(SqliteClient.layer({ filename: database }), NodeServices.layer),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "recovers the durable owner ledger after controller restart and releases only after deletion",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "preview-allocation-restart-",
      });
      const database = path.join(directory, "authority.sqlite");
      const resourceRoot = path.join(directory, "resources");
      const now = { value: Date.now() };
      const started = yield* Effect.scoped(
        Effect.gen(function* () {
          const sessions = yield* makePreviewSessionController(() => now.value);
          const allocations = yield* makePreviewAllocationController(
            makeLocalFilesystemPreviewResourceAdapter(resourceRoot),
            () => now.value,
          );
          const session = yield* sessions.create({
            owner: "owner",
            checkout: directory,
            manifests: {},
            requestedRevision: "restart-test",
          });
          yield* allocations.observeCapacity({
            ...observation,
            observedAt: now.value,
          });
          const resource = yield* allocations.reserveAndAllocate({
            sessionId: session.session.id,
            demands: demand,
            resources: ["runner"],
          });
          const stopped = yield* sessions.stop(session.session.id, session.ownerIdentity);
          return {
            id: session.session.id,
            endedAt: stopped.endedAt!,
            resourcePath: resource.runner!,
          };
        }).pipe(
          Effect.provide(
            Layer.mergeAll(SqliteClient.layer({ filename: database }), NodeServices.layer),
          ),
        ),
      );

      now.value = started.endedAt + 1;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const allocations = yield* makePreviewAllocationController(
            makeLocalFilesystemPreviewResourceAdapter(resourceRoot),
            () => now.value,
          );
          expect(yield* allocations.cleanup({ sessionId: started.id })).toBe("waiting");
          const recovered = yield* allocations.inspect(started.id);
          expect(recovered.allocations[0]?.state).toBe("owned");
          expect(recovered.reservations[0]?.releasedAt).toBeNull();
        }).pipe(
          Effect.provide(
            Layer.mergeAll(SqliteClient.layer({ filename: database }), NodeServices.layer),
          ),
        ),
      );

      now.value += 5 * 60_000;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const allocations = yield* makePreviewAllocationController(
            makeLocalFilesystemPreviewResourceAdapter(resourceRoot),
            () => now.value,
          );
          expect(yield* allocations.cleanup({ sessionId: started.id })).toBe("cleaned");
          const recovered = yield* allocations.inspect(started.id);
          expect(recovered.allocations[0]?.state).toBe("deleted");
          expect(recovered.reservations[0]?.releasedAt).toBe(now.value);
          expect(yield* fileSystem.exists(started.resourcePath)).toBe(false);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(SqliteClient.layer({ filename: database }), NodeServices.layer),
          ),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
it.live("keeps a dispatched filesystem create held across an absent read", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    const sessions = yield* makePreviewSessionController(Date.now);
    const created = yield* sessions.create({
      owner: "fixture",
      checkout: root,
      manifests: {},
      requestedRevision: "r",
    });
    const sessionId = created.session.id;
    const base = makeLocalFilesystemPreviewResourceAdapter(root);
    const entered = yield* Deferred.make<void>();
    const proceed = yield* Deferred.make<void>();
    const allocations = yield* makePreviewAllocationController({
      ...base,
      allocate: (input) =>
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(proceed)),
          Effect.andThen(base.allocate(input)),
        ),
    });
    yield* allocations.observeCapacity({ ...observation, observedAt: Date.now() });
    const create = yield* Effect.forkChild(
      allocations.reserveAndAllocate({ sessionId, demands: demand, resources: ["runner"] }),
    );
    yield* Deferred.await(entered);
    yield* sessions.stop(sessionId, created.ownerIdentity);
    expect(
      Exit.isFailure(
        yield* Effect.exit(allocations.resolveUnknownAllocation({ sessionId, resource: "runner" })),
      ),
    ).toBe(true);
    yield* Deferred.succeed(proceed, undefined);
    const result = yield* Fiber.join(create);
    expect(yield* fs.exists(result.runner!)).toBe(true);
    const state = yield* allocations.inspect(sessionId);
    expect(state.allocations[0]?.state).toBe("owned");
    expect(state.reservations[0]?.releasedAt).toBeNull();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
    ),
  ),
);

for (const delayed of ["found", "absent"] as const)
  it.effect("rejects delayed allocation resolution " + delayed + " after a terminal winner", () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const created = yield* sessions.create({
          owner: "fixture",
          checkout: "/tmp/test",
          manifests: {},
          requestedRevision: "r",
        });
        const sessionId = created.session.id;
        const entered = yield* Deferred.make<void>();
        const proceed = yield* Deferred.make<void>();
        let reads = 0;
        const allocations = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: () => ({ id: "physical" }),
            allocate: () => Effect.fail(new Error("unknown")),
            resolveUnknown: (input) =>
              Effect.gen(function* () {
                const first = ++reads === 1;
                if (first) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(proceed);
                }
                const result =
                  first === (delayed === "found")
                    ? { status: "found" as const, providerResourceId: "physical" }
                    : { status: "absent" as const };
                return {
                  ...input,
                  ...input.providerIdentities[0]!,
                  verifiedAt: now.value,
                  allocationSettled: true,
                  result,
                };
              }),
          }),
          () => now.value,
        );
        yield* allocations.observeCapacity({ ...observation, observedAt: now.value });
        yield* Effect.exit(
          allocations.reserveAndAllocate({ sessionId, demands: demand, resources: ["runner"] }),
        );
        yield* sessions.stop(sessionId, created.ownerIdentity);
        const resolve = () =>
          allocations.resolveUnknownAllocation({ sessionId, resource: "runner" });
        const late = yield* Effect.forkChild(Effect.exit(resolve()));
        yield* Deferred.await(entered);
        expect(yield* resolve()).toBe(delayed === "found" ? "verified-absent" : "resolved-owned");
        const sql = yield* SqlClient.SqlClient;
        const snapshot =
          () => sql`SELECT r.outcome,r.owner_token,r.verified_at,l.state,l.provider_resource_id,d.state AS dispatch,f.generation,c.released_at
          FROM preview_allocation_resolutions r JOIN preview_allocation_ledger l USING(session_id,resource,owner_token)
          JOIN preview_allocation_dispatch d USING(session_id,resource,owner_token)
          JOIN preview_cleanup_proof_fences f USING(session_id) JOIN preview_capacity_reservations c USING(session_id)
          WHERE r.session_id=${sessionId}`;
        const winner = yield* snapshot();
        expect(winner).toMatchObject([{ dispatch: "resolved", generation: 1, released_at: null }]);
        yield* Deferred.succeed(proceed, undefined);
        expect(Exit.isFailure(yield* Fiber.join(late))).toBe(true);
        expect(Exit.isFailure(yield* Effect.exit(resolve()))).toBe(true);
        expect((yield* allocations.inspect(sessionId)).allocations[0]?.state).toBe(
          delayed === "found" ? "deleted" : "owned",
        );
        expect(yield* snapshot()).toEqual(winner);
        expect(reads).toBe(2);
      }),
    ),
  );

it.effect("commits preparation before launch and fences a delayed launch after cleanup", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const created = yield* sessions.create({
        owner: "fixture",
        checkout: "local",
        manifests: {},
        requestedRevision: "r",
      });
      const sessionId = created.session.id;
      const gate = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      let paused = false;
      const delayed = new Proxy(sql, {
        get(target, key, receiver) {
          if (key !== "withTransaction") return Reflect.get(target, key, receiver);
          return (op: Parameters<typeof sql.withTransaction>[0]) =>
            target.withTransaction(op).pipe(
              Effect.tap(() =>
                Effect.gen(function* () {
                  if (paused) return;
                  const rows =
                    yield* sql`SELECT 1 FROM preview_allocation_dispatch WHERE session_id=${sessionId} AND state='prepared'`;
                  if (rows.length) {
                    paused = true;
                    yield* Deferred.succeed(gate, undefined);
                    yield* Deferred.await(release);
                  }
                }),
              ),
            );
        },
      });
      const adapter = testAdapter({
        allocate: () =>
          Effect.sync(() => {
            calls++;
            return "late";
          }),
      });
      const controller = yield* makePreviewAllocationController(adapter, () => now.value).pipe(
        Effect.provideService(SqlClient.SqlClient, delayed),
      );
      yield* controller.observeCapacity({ ...observation, observedAt: now.value });
      const input = { sessionId, demands: demand, resources: ["runner"] };
      expect(
        yield* Effect.isFailure(sql.withTransaction(controller.reserveAndAllocate(input))),
      ).toBe(true);
      const launch = yield* Effect.forkChild(Effect.exit(controller.reserveAndAllocate(input)));
      yield* Deferred.await(gate);
      yield* sessions.stop(sessionId, created.ownerIdentity);
      const cleaner = yield* makePreviewAllocationController(adapter, () => now.value);
      expect(yield* cleaner.cleanup({ sessionId })).toBe("waiting");
      yield* Deferred.succeed(release, undefined);
      expect(Exit.isFailure(yield* Fiber.join(launch))).toBe(true);
      expect(calls).toBe(0);
      const state = yield* cleaner.inspect(sessionId);
      expect(state.allocations[0]?.state).toBe("not-allocated");
      expect(state.reservations[0]?.releasedAt).toBeNull();
      now.value += 300001;
      expect(yield* cleaner.cleanup({ sessionId })).toBe("cleaned");
    }),
  ),
);

it.live("reopens an interrupted dispatch and cancels only untouched resources", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "dispatch.sqlite");
    const connect = <A, E>(
      op: Effect.Effect<A, E, SqlClientType.SqlClient | FileSystem.FileSystem>,
    ) => Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
    const entered = yield* Deferred.make<void>();
    const calls: string[] = [];
    const adapter = testAdapter({
      allocationOwnership: ({ resource }) => ({ id: resource }),
      allocate: ({ resource }) =>
        Effect.gen(function* () {
          calls.push(resource);
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
    });
    const id = yield* connect(
      Effect.gen(function* () {
        const sessions = yield* makePreviewSessionController(Date.now);
        const { session, ownerIdentity } = yield* sessions.create({
          owner: "fixture",
          checkout: "local",
          manifests: {},
          requestedRevision: "r",
        });
        const controller = yield* makePreviewAllocationController(adapter);
        yield* controller.observeCapacity({ ...observation, total: 4, observedAt: Date.now() });
        const fiber = yield* Effect.forkChild(
          controller.reserveAndAllocate({
            sessionId: session.id,
            demands: demand,
            resources: ["a", "b"],
          }),
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
        yield* sessions.stop(session.id, ownerIdentity);
        return session.id;
      }),
    );
    yield* connect(
      Effect.gen(function* () {
        const controller = yield* makePreviewAllocationController(adapter);
        expect(yield* controller.cleanup({ sessionId: id })).toBe("quarantined");
        const state = yield* controller.inspect(id);
        expect(state.allocations.map((row) => row.state)).toEqual(["quarantined", "not-allocated"]);
        expect(state.reservations[0]?.releasedAt).toBeNull();
        expect(
          yield* Effect.isFailure(
            controller.resolveUnknownAllocation({ sessionId: id, resource: "a" }),
          ),
        ).toBe(true);
        const sessions = yield* makePreviewSessionController(Date.now);
        const other = yield* physicalSession(sessions);
        const rival = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: () => ({ id: "a" }),
            allocate: () => Effect.die("duplicate dispatch"),
          }),
        );
        expect(
          yield* Effect.isFailure(rival.reserveAndAllocate(physicalRequest(other.session.id))),
        ).toBe(true);
        expect(calls).toEqual(["a"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

for (const scenario of ["legacy", "deadline"] as const) {
  it.effect("holds unknown allocation without current resolution authority: " + scenario, () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { session, ownerIdentity } = yield* sessions.create({
          owner: "fixture",
          checkout: "local",
          manifests: {},
          requestedRevision: "r",
        });
        const sessionId = session.id;
        let reads = 0;
        const controller = yield* makePreviewAllocationController(
          testAdapter({
            allocate: () => Effect.fail(new Error("lost")),
            resolveUnknown: (input) =>
              Effect.sync(() => {
                reads++;
                const verifiedAt = now.value;
                now.value += 1000;
                return {
                  ...input,
                  ...input.providerIdentities[0]!,
                  verifiedAt,
                  allocationSettled: true,
                  result: { status: "absent" as const },
                };
              }),
          }),
          () => now.value,
        );
        yield* controller.observeCapacity({ ...observation, observedAt: now.value });
        yield* Effect.exit(
          controller.reserveAndAllocate({ sessionId, demands: demand, resources: ["runner"] }),
        );
        yield* sessions.stop(sessionId, ownerIdentity);
        if (scenario === "legacy")
          yield* sql`DELETE FROM preview_allocation_dispatch WHERE session_id=${sessionId}`;
        expect(
          yield* Effect.isFailure(
            controller.resolveUnknownAllocation({
              sessionId,
              resource: "runner",
              preDeletionDeadlineAt: now.value + 6000,
            }),
          ),
        ).toBe(true);
        expect(reads).toBe(scenario === "legacy" ? 0 : 1);
        expect(
          yield* sql`SELECT * FROM preview_allocation_resolutions WHERE session_id=${sessionId}`,
        ).toEqual([]);
        const state = yield* controller.inspect(sessionId);
        expect(state.allocations[0]?.state).toBe("quarantined");
        expect(state.reservations[0]?.releasedAt).toBeNull();
      }),
    ),
  );
}

const resolutionState = (sql: SqlClientType.SqlClient, id: string) =>
  Effect.gen(function* () {
    return {
      claims: yield* sql`SELECT * FROM preview_physical_claims WHERE session_id=${id}`,
      dispatch: yield* sql`SELECT * FROM preview_allocation_dispatch WHERE session_id=${id}`,
      ledger: yield* sql`SELECT * FROM preview_allocation_ledger WHERE session_id=${id}`,
      evidence: yield* sql`SELECT * FROM preview_allocation_resolutions WHERE session_id=${id}`,
      reservations: yield* sql`SELECT * FROM preview_capacity_reservations WHERE session_id=${id}`,
      fence: yield* sql`SELECT * FROM preview_cleanup_proof_fences WHERE session_id=${id}`,
      cleanup: yield* sql`SELECT * FROM preview_cleanup_state WHERE session_id=${id}`,
    };
  });
it.effect("does not accept an in-flight absence from an application resource name alone", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const { session, ownerIdentity } = yield* sessions.create({
        owner: "fixture",
        checkout: "local",
        manifests: {},
        requestedRevision: "r",
      });
      const sessionId = session.id;
      const gate = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const sql = yield* SqlClient.SqlClient;
      const controller = yield* makePreviewAllocationController(
        testAdapter({
          allocationOwnership: () => ({ id: "physical" }),
          allocate: ({ resource, ownerToken }) =>
            Effect.gen(function* () {
              expect(Option.isNone(yield* Effect.serviceOption(sql.transactionService))).toBe(true);
              expect(
                yield* sql`SELECT state FROM preview_allocation_dispatch WHERE session_id=${sessionId} AND resource=${resource} AND owner_token=${ownerToken}`,
              ).toEqual([{ state: "dispatched" }]);
              yield* Deferred.succeed(gate, undefined);
              yield* Deferred.await(resume);
              return "physical";
            }),
          resolveUnknown: (input) =>
            Effect.succeed({
              ...input,
              ...input.providerIdentities[0]!,
              verifiedAt: now.value,
              allocationSettled: true,
              result: { status: "absent" as const },
            }),
        }),
        () => now.value,
      );
      yield* controller.observeCapacity({ ...observation, observedAt: now.value });
      const resource = "application-zero";
      const create = yield* Effect.forkChild(
        controller.reserveAndAllocate({ sessionId, demands: demand, resources: [resource] }),
      );
      yield* Deferred.await(gate);
      yield* sessions.stop(sessionId, ownerIdentity);
      const before = yield* resolutionState(sql, sessionId);
      expect(before.dispatch).toMatchObject([{ state: "dispatched", resource }]);
      expect(before.ledger).toMatchObject([
        { state: "allocating", resource, provider_resource_id: null },
      ]);
      expect(before.evidence).toEqual([]);
      expect(before.reservations).toMatchObject([{ released_at: null }]);
      const result = yield* Effect.result(
        controller.resolveUnknownAllocation({ sessionId, resource }),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "PreviewAllocationError", reason: "provider-allocation-not-settled" },
      });
      expect(yield* resolutionState(sql, sessionId)).toEqual(before);
      expect(yield* controller.cleanup({ sessionId })).toBe("quarantined");
      yield* Deferred.succeed(resume, undefined);
      expect(yield* Fiber.join(create)).toEqual({ [resource]: "physical" });
      expect((yield* controller.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
    }),
  ),
);

for (const scenario of ["before", "equal", "stale", "future", "initial-future"] as const) {
  it.effect("samples resolution authority once after the evidence write: " + scenario, () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { session, ownerIdentity } = yield* sessions.create({
          owner: "fixture",
          checkout: "local",
          manifests: {},
          requestedRevision: "r",
        });
        const sessionId = session.id;
        const start = now.value;
        const finalTime =
          start + { before: 99, equal: 100, stale: 101, future: -1, "initial-future": 0 }[scenario];
        let samples = 0;
        let armed = false;
        let retry = false;
        const clock = () => (armed ? finalTime + samples++ : now.value);
        const delayed = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement = Reflect.apply(target, receiver, args);
            if (!statement.compile()[0].includes("INSERT INTO preview_allocation_resolutions"))
              return statement;
            return statement.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  armed = !retry;
                }),
              ),
            );
          },
        });
        const controller = yield* makePreviewAllocationController(
          testAdapter({
            allocate: () => Effect.fail(new Error("lost")),
            resolveUnknown: (input) =>
              Effect.succeed({
                ...input,
                ...input.providerIdentities[0]!,
                verifiedAt: scenario === "initial-future" && !retry ? start + 1 : now.value,
                allocationSettled: true,
                result: { status: "absent" as const },
              }),
          }),
          clock,
          { maximumMeasurementAgeMs: scenario === "equal" ? 150 : 99 },
        ).pipe(Effect.provideService(SqlClient.SqlClient, delayed));
        yield* controller.observeCapacity({ ...observation, observedAt: start });
        yield* Effect.exit(
          controller.reserveAndAllocate({ sessionId, demands: demand, resources: ["runner"] }),
        );
        yield* sessions.stop(sessionId, ownerIdentity);
        const before = yield* resolutionState(sql, sessionId);
        const resolve = () =>
          controller.resolveUnknownAllocation({
            sessionId,
            resource: "runner",
            preDeletionDeadlineAt: now.value + (scenario === "stale" ? 5200 : 5100),
          });
        const result = yield* Effect.result(resolve());
        armed = false;
        if (scenario === "before") {
          expect(result).toMatchObject({ _tag: "Success", success: "verified-absent" });
          expect((yield* resolutionState(sql, sessionId)).ledger).toMatchObject([
            { updated_at: finalTime, state: "deleted" },
          ]);
        } else {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { reason: "provider-resolution-evidence-mismatch-or-stale" },
          });
          expect(yield* resolutionState(sql, sessionId)).toEqual(before);
          retry = true;
          now.value = start + 200;
          expect(yield* resolve()).toBe("verified-absent");
        }
        expect(samples).toBe(scenario === "initial-future" ? 0 : 1);
      }),
    ),
  );
}

it.effect("blocks a second physical owner before either create returns", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const calls: string[] = [];
      const adapter = testAdapter({
        allocationOwnership: ({ resource }) => ({ id: resource }),
        allocate: ({ sessionId, resource }) =>
          Effect.gen(function* () {
            calls.push(sessionId);
            if (calls.length === 1) {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }
            return resource;
          }),
      });
      const c = yield* makePreviewAllocationController(adapter, () => now.value);
      yield* c.observeCapacity({ ...observation, observedAt: now.value, total: 8 });
      const create = () =>
        sessions.create({
          owner: "fixture",
          checkout: "local",
          manifests: {},
          requestedRevision: "r",
        });
      const first = yield* create();
      const second = yield* create();
      const start = (sessionId: string, id: string) =>
        c.reserveAndAllocate({ sessionId, demands: demand, resources: [id] });
      const pending = yield* Effect.forkChild(start(first.session.id, "shared"));
      yield* Deferred.await(entered);
      expect(yield* Effect.isFailure(start(second.session.id, "shared"))).toBe(true);
      expect(calls).toEqual([first.session.id]);
      const third = yield* create();
      yield* start(third.session.id, "disjoint");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(pending);
      expect(calls).toEqual([first.session.id, third.session.id]);
    }),
  ),
);

it.effect("preclaims relay service and attachment before provider operations", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const effects: string[] = [];
      const base = testAdapter({
        allocationOwnership: ({ resource }) => ({ id: resource }),
        allocate: ({ resource }) => Effect.succeed(resource),
      });
      const service = "preview-relay-service-sheet-auth",
        attachment = "preview-relay-attachment-sheet-auth";
      const provider = {
        ...PreviewRelayProviderUnavailable(),
        configured: true,
        allocationId: (_identity: unknown, _listener: unknown, kind: string) => kind,
        createService: () => {
          effects.push("create");
          return Effect.die("unexpected create");
        },
        attach: () => {
          effects.push("attach");
          return Effect.die("unexpected attach");
        },
      };
      const controller = yield* makePreviewAllocationController(
        makePreviewRelayResourceAdapter(base, provider),
        () => now.value,
      );
      yield* controller.observeCapacity({ ...observation, total: 8, observedAt: now.value });
      const create = () =>
        sessions.create({
          owner: "owner",
          checkout: "/tmp/held",
          manifests: {},
          requestedRevision: "r",
        });
      const held = yield* create();
      yield* controller.reserveAndAllocate({
        sessionId: held.session.id,
        resources: ["service", "attachment"],
        demands: demand,
      });
      for (const resource of [service, attachment]) {
        const other = yield* create();
        const metadata = {
          kind: resource === service ? "preview-relay-service" : "preview-relay-attachment",
          role: "sheet-auth",
          processId: "p",
          host: "127.0.0.1",
          port: 4101,
        };
        const input = {
          sessionId: other.session.id,
          resources: [resource],
          resourceMetadata: { [resource]: metadata },
          demands: demand,
        };
        expect(Exit.isFailure(yield* Effect.exit(controller.reserveAndAllocate(input)))).toBe(true);
        const unsupported = makePreviewRelayResourceAdapter(
          base,
          PreviewRelayProviderUnavailable(),
        );
        expect(
          unsupported.allocationOwnership?.({
            sessionId: other.session.id,
            ownerToken: "unused",
            resource,
            metadata,
          }),
        ).toBeUndefined();
      }
      expect(effects).toEqual([]);
    }),
  ),
);

const relayRequest = (sessionId: string) => {
  const role = "sheet-auth",
    service = "preview-relay-service-" + role,
    attachment = "preview-relay-attachment-" + role;
  const common = { role, processId: "p", host: "127.0.0.1", port: 4101 };
  return {
    sessionId,
    demands: demand,
    resources: [service, attachment],
    resourceMetadata: {
      [service]: { ...common, kind: "preview-relay-service" },
      [attachment]: { ...common, kind: "preview-relay-attachment" },
    },
  };
};
const pausedRelay = (
  pause: "service" | "attachment",
  entered: Deferred.Deferred<void>,
  resume: Deferred.Deferred<void>,
  effects: string[],
): PreviewRelayProviderApi => {
  const step = (kind: string) =>
    Effect.gen(function* () {
      effects.push(kind);
      if (pause === kind) {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(resume);
      }
      effects.push(kind + "-complete");
    });
  return {
    ...PreviewRelayProviderUnavailable(),
    configured: true,
    allocationId: (_i, _l, kind) => kind,
    createService: ({ identity, ownerToken }) =>
      step("service").pipe(
        Effect.as({
          providerResourceId: "service",
          serviceName: "service",
          serviceFqdn: "relay.example.test",
          labels: previewRelayOwnerLabels(identity, ownerToken),
        }),
      ),
    attach: ({ identity, ownerToken, service, listener }) =>
      step("attachment").pipe(
        Effect.as({
          ...identity,
          ...listener,
          providerResourceId: "attachment",
          listenerReservationId: "reservation",
          serviceFqdn: service.serviceFqdn,
          labels: previewRelayOwnerLabels(identity, ownerToken),
        }),
      ),
    resolveUnknownResource: (input) =>
      Effect.sync(() => {
        effects.push("resolve");
        return {
          ...input,
          ...input.providerIdentities[0]!,
          verifiedAt: Date.now(),
          allocationSettled: true,
          result: { status: "found" as const, providerResourceId: pause },
        };
      }),
    verifyOwnedResource: () => Effect.succeed(true),
    deleteService: () =>
      Effect.sync(() => {
        effects.push("delete-service");
      }),
    deleteAttachment: () =>
      Effect.sync(() => {
        effects.push("delete-attachment");
      }),
  };
};
for (const pause of ["service", "attachment"] as const)
  it.effect("holds partial relay " + pause + " until dispatch completes", () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const effects: string[] = [];
        const entered = yield* Deferred.make<void>(),
          resume = yield* Deferred.make<void>();
        const provider = pausedRelay(pause, entered, resume, effects);
        const controller = yield* makePreviewAllocationController(
          makePreviewRelayResourceAdapter(testAdapter(), provider),
          () => now.value,
        );
        yield* controller.observeCapacity({ ...observation, total: 8, observedAt: now.value });
        const created = yield* sessions.create({
          owner: "test",
          checkout: "/tmp/relay",
          requestedRevision: "revision",
          manifests: {},
        });
        const sessionId = created.session.id;
        const fiber = yield* Effect.forkChild(
          Effect.exit(controller.reserveAndAllocate(relayRequest(sessionId))),
        );
        yield* Deferred.await(entered);
        yield* sessions.stop(sessionId, created.ownerIdentity);
        const resource = "preview-relay-" + pause + "-sheet-auth";
        expect(
          Exit.isFailure(
            yield* Effect.exit(controller.resolveUnknownAllocation({ sessionId, resource })),
          ),
        ).toBe(true);
        expect(effects).not.toContain("resolve");
        expect((yield* controller.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
        yield* Deferred.succeed(resume, undefined);
        expect(Exit.isSuccess(yield* Fiber.join(fiber))).toBe(pause === "attachment");
        const state = yield* controller.inspect(sessionId);
        expect(state.allocations.map((r) => r.state).sort((a, b) => a.localeCompare(b))).toEqual(
          pause === "service" ? ["not-allocated", "owned"] : ["owned", "owned"],
        );
        expect(effects).toEqual(
          pause === "service"
            ? ["service", "service-complete"]
            : ["service", "service-complete", "attachment", "attachment-complete"],
        );
        expect(yield* controller.cleanup({ sessionId })).toBe("waiting");
        now.value += 300001;
        expect(yield* controller.cleanup({ sessionId })).toBe("cleaned");
        expect((yield* controller.inspect(sessionId)).reservations[0]?.releasedAt).not.toBeNull();
        expect(effects.filter((e) => e.startsWith("delete-"))).toHaveLength(
          pause === "service" ? 1 : 2,
        );
      }),
    ),
  );

it.effect("settles a refused relay attachment only after its service sibling", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>(),
        resume = yield* Deferred.make<void>();
      yield* Deferred.succeed(resume, undefined);
      const events: string[] = [];
      const adapter = makePreviewRelayResourceAdapter(
        testAdapter({
          allocationOwnership: () => ({ id: "attachment" }),
          allocate: () => Effect.succeed("attachment"),
        }),
        pausedRelay("service", entered, resume, events),
      );
      const ledger = yield* makePreviewAllocationController(adapter, () => now.value);
      const create = () =>
        sessions.create({
          owner: "test",
          checkout: "/tmp/disjoint",
          requestedRevision: "revision",
          manifests: {},
        });
      const original = yield* create();
      yield* ledger.observeCapacity({ ...observation, total: 8, observedAt: now.value });
      yield* ledger.reserveAndAllocate({
        sessionId: original.session.id,
        resources: ["holder"],
        demands: demand,
      });
      for (let i = 0; i < 2; i++) {
        const other = yield* create();
        const sessionId = other.session.id;
        yield* ledger.observeCapacity({ ...observation, total: 8, observedAt: now.value });
        expect(
          Exit.isFailure(yield* Effect.exit(ledger.reserveAndAllocate(relayRequest(sessionId)))),
        ).toBe(true);
        const state = yield* ledger.inspect(sessionId);
        expect(state.allocations.find((r) => r.resource.includes("attachment"))?.state).toBe(
          "not-allocated",
        );
        expect(state.allocations.find((r) => r.resource.includes("service"))?.state).toBe("owned");
        yield* sessions.stop(sessionId, other.ownerIdentity);
        expect(yield* ledger.cleanup({ sessionId })).toBe("waiting");
        expect((yield* ledger.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
        now.value += 300001;
        expect(yield* ledger.cleanup({ sessionId })).toBe("cleaned");
        expect((yield* ledger.inspect(sessionId)).reservations[0]?.releasedAt).not.toBeNull();
      }
      expect(events).toEqual([
        "service",
        "service-complete",
        "delete-service",
        "service",
        "service-complete",
        "delete-service",
      ]);
      const held = yield* ledger.inspect(original.session.id);
      expect(held.allocations[0]?.state).toBe("owned");
      expect(held.reservations[0]?.releasedAt).toBeNull();
    }),
  ),
);

const physicalSession = (sessions: PreviewSessionControllerApi) =>
  sessions.create({ owner: "fixture", checkout: "local", manifests: {}, requestedRevision: "r" });
const physicalRequest = (sessionId: string, resource = "runner") => ({
  sessionId,
  demands: demand,
  resources: [resource],
});

it.effect(
  "rejects unsupported, malformed and drifting ownership without publishing or compensating",
  () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const c = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: ({ resource }) => {
              if (resource === "unsupported") return undefined;
              return { id: resource === "malformed" ? "{invalid" : "shared" };
            },
            allocate: ({ resource }) =>
              Effect.sync(() => {
                calls.push(resource);
                return "unexpected";
              }),
            deleteOwned: () => Effect.die("unauthorized cleanup"),
          }),
          () => now.value,
        );
        yield* c.observeCapacity({ ...observation, total: 8, observedAt: now.value });
        for (const resource of ["unsupported", "malformed", "drift", "held"]) {
          const { session, ownerIdentity } = yield* physicalSession(sessions);
          const sessionId = session.id;
          expect(
            yield* Effect.isFailure(c.reserveAndAllocate(physicalRequest(sessionId, resource))),
          ).toBe(true);
          const row = (yield* c.inspect(sessionId)).allocations[0];
          expect(row?.providerResourceId).toBeNull();
          expect(row?.state).toBe(resource === "drift" ? "quarantined" : "not-allocated");
          yield* sessions.stop(sessionId, ownerIdentity);
          if (resource === "drift") expect(yield* c.cleanup({ sessionId })).toBe("quarantined");
        }
        expect(calls).toEqual(["drift"]);
      }),
    ),
);

it.effect(
  "binds atomically assigned IDs and refuses colliding found evidence without consuming dispatch",
  () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const inventory = new Map<string, string>();
        const sql = yield* SqlClient.SqlClient;
        let expire = false;
        let observed = false;
        const delayed = new Proxy(sql, {
          apply(target, receiver, args) {
            const stmt = Reflect.apply(target, receiver, args);
            if (
              !expire ||
              !stmt.compile()[0].includes("INSERT INTO preview_allocation_resolutions")
            )
              return stmt;
            return Effect.gen(function* () {
              const rows =
                yield* sql`SELECT physical_id FROM preview_physical_claims WHERE resource='unknown'`;
              observed = rows[0]?.physical_id === "unknown";
              now.value += 1000;
              return yield* stmt;
            });
          },
        });
        let found = "assigned";
        const c = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: () => ({ atomicCreate: true }),
            allocate: ({ ownerToken, resource }) =>
              Effect.suspend(() => {
                // The synthetic provider checks and inserts synchronously without yielding.
                if (inventory.has(resource)) return Effect.fail(new Error("already owned"));
                inventory.set(resource, ownerToken);
                return resource === "unknown"
                  ? Effect.fail(new Error("lost reply"))
                  : Effect.succeed(resource);
              }),
            resolveUnknown: (input) =>
              Effect.succeed({
                ...input,
                ...input.providerIdentities[0]!,
                verifiedAt: now.value,
                allocationSettled: true,
                result: { status: "found" as const, providerResourceId: found },
              }),
          }),
          () => now.value,
        ).pipe(Effect.provideService(SqlClient.SqlClient, delayed));
        yield* c.observeCapacity({ ...observation, total: 4, observedAt: now.value });
        const first = yield* physicalSession(sessions);
        const second = yield* physicalSession(sessions);
        yield* c.reserveAndAllocate(physicalRequest(first.session.id, "assigned"));
        const sessionId = second.session.id;
        expect(
          yield* Effect.isFailure(c.reserveAndAllocate(physicalRequest(sessionId, "unknown"))),
        ).toBe(true);
        yield* sessions.stop(sessionId, second.ownerIdentity);
        const before = yield* resolutionState(sql, sessionId);
        const resolve = () => c.resolveUnknownAllocation({ sessionId, resource: "unknown" });
        expect(yield* Effect.isFailure(resolve())).toBe(true);
        expect(yield* resolutionState(sql, sessionId)).toEqual(before);
        found = "unknown";
        expire = true;
        expect(before.claims).toMatchObject([{ physical_id: null }]);
        expect(
          yield* Effect.isFailure(
            c.resolveUnknownAllocation({
              sessionId,
              resource: "unknown",
              preDeletionDeadlineAt: now.value + 6000,
            }),
          ),
        ).toBe(true);
        expect(observed).toBe(true);
        expect(yield* resolutionState(sql, sessionId)).toEqual(before);
        expire = false;
        expect(yield* resolve()).toBe("resolved-owned");
        expect((yield* c.inspect(sessionId)).allocations[0]?.providerResourceId).toBe(found);
      }),
    ),
);

it.effect(
  "excludes seeded application aliases across resources and reuses only after verified cleanup",
  () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const id = "owned-application:example";
        const calls: string[] = [];
        const c = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: ({ resource }) => ({
              id: resource === "first" ? id : id + ":seed=test;status=complete",
            }),
            allocate: ({ resource }) =>
              Effect.sync(() => {
                calls.push(resource);
                return id;
              }),
          }),
          () => now.value,
        );
        const first = yield* physicalSession(sessions);
        const sessionId = first.session.id;
        yield* c.observeCapacity({ ...observation, total: 8, observedAt: now.value });
        expect(
          yield* Effect.isFailure(
            c.reserveAndAllocate({ ...physicalRequest(sessionId), resources: ["first", "alias"] }),
          ),
        ).toBe(true);
        expect(calls).toEqual(["first"]);
        yield* sessions.stop(sessionId, first.ownerIdentity);
        expect(yield* c.cleanup({ sessionId })).toBe("waiting");
        now.value += 300001;
        expect(yield* c.cleanup({ sessionId })).toBe("cleaned");
        yield* c.reserveAndAllocate(
          physicalRequest((yield* physicalSession(sessions)).session.id, "alias"),
        );
        expect(calls).toEqual(["first", "alias"]);
      }),
    ),
);

it.effect(
  "retains a legacy physical ID and denies deletion without the exact persisted claim",
  () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let deletes = 0;
        const adapter = testAdapter({
          allocationOwnership: () => ({ id: "legacy" }),
          allocate: () => Effect.succeed("legacy"),
          deleteOwned: () =>
            Effect.sync(() => {
              deletes++;
            }),
        });
        const c = yield* makePreviewAllocationController(adapter, () => now.value);
        const { session, ownerIdentity } = yield* physicalSession(sessions);
        const sessionId = session.id;
        yield* c.observeCapacity({ ...observation, total: 4, observedAt: now.value });
        yield* c.reserveAndAllocate(physicalRequest(sessionId));
        // Remove only new evidence to model a pre-upgrade ledger. No ownership is seeded.
        yield* sql`DELETE FROM preview_physical_claims WHERE session_id=${sessionId}`;
        const reopened = yield* makePreviewAllocationController(adapter, () => now.value);
        expect(
          yield* Effect.isFailure(
            reopened.reserveAndAllocate(
              physicalRequest((yield* physicalSession(sessions)).session.id),
            ),
          ),
        ).toBe(true);
        yield* sessions.stop(sessionId, ownerIdentity);
        yield* reopened.cleanup({ sessionId });
        now.value += 300001;
        expect(yield* reopened.cleanup({ sessionId })).toBe("quarantined");
        expect(deletes).toBe(0);
        expect((yield* reopened.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
        expect((yield* reopened.inspect(sessionId)).cleanup).toBe("quarantined");
      }),
    ),
);

for (const kind of ["service", "attachment"] as const)
  it.effect("blocks cleanup against a competing legacy wrapped relay " + kind, () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const session = yield* physicalSession(sessions);
        const sessionId = session.session.id;
        const physical =
          kind === "service"
            ? "shared-service"
            : "dev/attachment/current/4101/preview-listener-0123456789ab-4101";
        let deletes = 0;
        let conflict = false;
        // Simulate the read shape of an older writer without creating any ownership.
        const legacy = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement = Reflect.apply(target, receiver, args);
            if (!conflict || !statement.compile()[0].includes("LEFT JOIN preview_physical_claims"))
              return statement;
            const reference = JSON.stringify({
              version: 1,
              kind,
              sessionId: "legacy",
              role: "sheet-auth",
              processId: "old",
              ownerTokenDigest: "a".repeat(63),
              providerResourceId: physical.replace("/current/", "/old/"),
            });
            return statement.pipe(
              Effect.map((rows: readonly unknown[]) => [
                ...rows,
                { provider_resource_id: reference, physical_id: null },
              ]),
            );
          },
        });
        const c = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: () => ({ id: physical }),
            allocate: () => Effect.succeed(physical),
            deleteOwned: () =>
              Effect.sync(() => {
                deletes++;
              }),
          }),
          () => now.value,
        ).pipe(Effect.provideService(SqlClient.SqlClient, legacy));
        yield* c.observeCapacity({ ...observation, observedAt: now.value });
        yield* c.reserveAndAllocate(physicalRequest(sessionId));
        yield* sessions.stop(sessionId, session.ownerIdentity);
        expect(yield* c.cleanup({ sessionId })).toBe("waiting");
        now.value += 300001;
        conflict = true;
        expect(yield* c.cleanup({ sessionId })).toBe("quarantined");
        expect(deletes).toBe(0);
        const state = yield* c.inspect(sessionId);
        expect(state.allocations[0]?.state).toBe("quarantined");
        expect(state.reservations[0]?.releasedAt).toBeNull();
        expect(state.cleanup).toBe("quarantined");
        conflict = false;
        expect(yield* c.cleanup({ sessionId })).toBe("cleaned");
        expect((yield* c.inspect(sessionId)).cleanup).toBe("cleaned");
        expect(deletes).toBe(1);
      }),
    ),
  );

it.effect(
  "retains completed dispatch after rejected physical binding and resolves exactly once",
  () =>
    withAllocations((_resources, sessions, now) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const { session, ownerIdentity } = yield* physicalSession(sessions);
        const sessionId = session.id;
        let found = "drift";
        let creates = 0;
        const c = yield* makePreviewAllocationController(
          testAdapter({
            allocationOwnership: () => ({ id: "exact" }),
            allocate: () =>
              Effect.sync(() => {
                creates++;
                return "drift";
              }),
            resolveUnknown: (input) =>
              Effect.succeed({
                ...input,
                ...input.providerIdentities[0]!,
                verifiedAt: now.value,
                allocationSettled: true,
                result: { status: "found" as const, providerResourceId: found },
              }),
            deleteOwned: () => Effect.die("unexpected compensation"),
          }),
          () => now.value,
        );
        yield* c.observeCapacity({ ...observation, observedAt: now.value });
        expect(yield* Effect.isFailure(c.reserveAndAllocate(physicalRequest(sessionId)))).toBe(
          true,
        );
        yield* sessions.stop(sessionId, ownerIdentity);
        const before = yield* resolutionState(sql, sessionId);
        expect(before.dispatch).toMatchObject([{ state: "completed" }]);
        expect(before.ledger).toMatchObject([{ state: "quarantined", provider_resource_id: null }]);
        const resolve = () => c.resolveUnknownAllocation({ sessionId, resource: "runner" });
        expect(yield* Effect.isFailure(resolve())).toBe(true);
        expect(yield* resolutionState(sql, sessionId)).toEqual(before);
        found = "exact";
        expect(yield* resolve()).toBe("resolved-owned");
        expect(yield* Effect.isFailure(resolve())).toBe(true);
        expect(creates).toBe(1);
      }),
    ),
);

it.effect("excludes a shared relay listener across service names until cleanup", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const c = yield* makePreviewAllocationController(
        testAdapter({
          allocationOwnership: ({ resource }) => ({ id: resource }),
          allocate: ({ resource }) =>
            Effect.sync(() => {
              calls.push(resource);
              return resource;
            }),
        }),
        () => now.value,
      );
      yield* c.observeCapacity({ ...observation, total: 8, observedAt: now.value });
      const start = (id: string, name: string, port = 4101, ns = "dev") =>
        c.reserveAndAllocate(
          physicalRequest(
            id,
            `${ns}/attachment/${name}/${port}/preview-listener-0123456789ab-${port}`,
          ),
        );
      const first = yield* physicalSession(sessions);
      yield* start(first.session.id, "one");
      expect(
        yield* Effect.isFailure(start((yield* physicalSession(sessions)).session.id, "two")),
      ).toBe(true);
      expect(calls.length).toBe(1);
      yield* start((yield* physicalSession(sessions)).session.id, "three", 4102);
      yield* start((yield* physicalSession(sessions)).session.id, "four", 4101, "other");
      yield* sessions.stop(first.session.id, first.ownerIdentity);
      const cleanup = () => c.cleanup({ sessionId: first.session.id });
      expect(yield* cleanup()).toBe("waiting");
      now.value += 300001;
      expect(yield* cleanup()).toBe("cleaned");
      yield* start((yield* physicalSession(sessions)).session.id, "five");
      expect(calls.length).toBe(4);
    }),
  ),
);

for (const invalidator of ["proof", "resolution"] as const)
  for (const order of ["revoke", "start"] as const) {
    it.effect("orders deletion start against peer " + invalidator + ": " + order, () =>
      withAllocations((_resources, sessions, now) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { session, ownerIdentity } = yield* physicalSession(sessions);
          const sessionId = session.id;
          const reached = yield* Deferred.make<void>();
          const proceed = yield* Deferred.make<void>();
          let scans = 0;
          let calls = 0;
          const delayed = new Proxy(sql, {
            apply(target, receiver, args) {
              const statement = Reflect.apply(target, receiver, args);
              const [query] = statement.compile();
              if (query.includes("SELECT 1 FROM preview_physical_claims")) scans++;
              if (order !== "revoke" || !query.includes("SET state='deleting'")) return statement;
              // Pause after the provisional ledger claim, before the writer
              // transaction that verifies ownership and records adapter start.
              return statement.pipe(
                Effect.tap(() =>
                  Deferred.succeed(reached, undefined).pipe(
                    Effect.andThen(Deferred.await(proceed)),
                  ),
                ),
              );
            },
          });
          const adapter = testAdapter({
            resolveUnknown: (input) =>
              Effect.succeed({
                ...input,
                ...input.providerIdentities[0]!,
                verifiedAt: now.value,
                allocationSettled: true,
                result: { status: "absent" as const },
              }),
            deleteOwned: () =>
              Effect.gen(function* () {
                expect(Option.isNone(yield* Effect.serviceOption(sql.transactionService))).toBe(
                  true,
                );
                calls++;
                if (order === "start") {
                  yield* Deferred.succeed(reached, undefined);
                  yield* Deferred.await(proceed);
                }
              }),
          });
          const c = yield* makePreviewAllocationController(adapter, () => now.value).pipe(
            Effect.provideService(SqlClient.SqlClient, delayed),
          );
          const peer = yield* makePreviewAllocationController(
            { ...adapter, proveCleanup: () => Effect.succeed(false) },
            () => now.value,
          );
          yield* c.observeCapacity({ ...observation, observedAt: now.value });
          if (invalidator === "proof") yield* c.reserveAndAllocate(physicalRequest(sessionId));
          else {
            yield* c.reserveAndAllocate({
              ...physicalRequest(sessionId),
              resources: ["unknown", "runner"],
            });
            yield* sql`UPDATE preview_allocation_ledger SET provider_resource_id=NULL,state='quarantined' WHERE session_id=${sessionId} AND resource='unknown'`;
          }
          yield* sessions.stop(sessionId, ownerIdentity);
          yield* c.cleanup({ sessionId });
          now.value += 300001;
          const fiber = yield* Effect.forkChild(c.cleanup({ sessionId }));
          yield* Deferred.await(reached);
          const resolve = () => peer.resolveUnknownAllocation({ sessionId, resource: "unknown" });
          if (invalidator === "proof") yield* peer.cleanup({ sessionId });
          else
            expect((yield* Effect.exit(resolve()))._tag).toBe(
              order === "start" ? "Failure" : "Success",
            );
          const fence = (yield* resolutionState(sql, sessionId)).fence;
          yield* Deferred.succeed(proceed, undefined);
          yield* Fiber.join(fiber);
          expect([calls, scans]).toEqual(order === "start" ? [1, 1] : [0, 0]);
          expect(fence).toEqual([{ session_id: sessionId, generation: order === "start" ? 0 : 1 }]);
          expect((yield* c.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
          if (invalidator === "resolution" && order === "start")
            expect(yield* resolve()).toBe("verified-absent");
          expect((yield* resolutionState(sql, sessionId)).fence).toMatchObject([{ generation: 1 }]);
        }),
      ),
    );
  }

for (const mode of ["interrupt", "deadline"] as const) {
  it.live("retains durable deletion authority after reopen: " + mode, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "delete.sqlite");
      const connect = <A, E>(
        op: Effect.Effect<A, E, SqlClientType.SqlClient | FileSystem.FileSystem>,
      ) => Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
      let time = 10000;
      const now = () => time;
      let calls = 0;
      const entered = yield* Deferred.make<void>();
      const adapter = testAdapter({
        deleteOwned: () =>
          Effect.gen(function* () {
            calls++;
            if (mode === "interrupt") {
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.never;
            }
          }),
      });
      const sessionId = yield* connect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sessions = yield* makePreviewSessionController(now);
          const { session, ownerIdentity } = yield* physicalSession(sessions);
          const sessionId = session.id;
          const delayed = new Proxy(sql, {
            apply(target, receiver, args) {
              const stmt = Reflect.apply(target, receiver, args);
              if (
                mode !== "deadline" ||
                !stmt.compile()[0].includes("SELECT 1 FROM preview_physical_claims")
              )
                return stmt;
              return stmt.pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    time += 300001;
                  }),
                ),
              );
            },
          });
          const c = yield* makePreviewAllocationController(adapter, now).pipe(
            Effect.provideService(SqlClient.SqlClient, delayed),
          );
          yield* c.observeCapacity({ ...observation, observedAt: time });
          yield* c.reserveAndAllocate(physicalRequest(sessionId));
          yield* sessions.stop(sessionId, ownerIdentity);
          yield* c.cleanup({ sessionId });
          time += 300001;
          if (mode === "deadline") expect(yield* c.cleanup({ sessionId })).toBe("quarantined");
          else {
            const fiber = yield* Effect.forkChild(c.cleanup({ sessionId }));
            yield* Deferred.await(entered);
            yield* Fiber.interrupt(fiber);
          }
          return sessionId;
        }),
      );
      yield* connect(
        Effect.gen(function* () {
          const c = yield* makePreviewAllocationController(adapter, now);
          const prior = yield* c.inspect(sessionId);
          expect(prior.reservations[0]?.releasedAt).toBeNull();
          time += 900001;
          if (mode === "interrupt") {
            expect(prior.cleanup).toBe("quarantined");
            expect(prior.allocations[0]?.failure).toBe("deletion-dispatch-unresolved");
          }
          if (mode === "deadline") {
            expect(prior.cleanup).toBe("quarantined");
            expect(prior.allocations[0]?.state).toBe("quarantined");
            expect(yield* c.cleanup({ sessionId })).toBe("cleaned");
            expect((yield* c.inspect(sessionId)).cleanup).toBe("cleaned");
          } else {
            expect(yield* c.cleanup({ sessionId })).not.toBe("cleaned");
            expect((yield* c.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
          }
          expect(calls).toBe(1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.effect("holds the full relay attachment and listener across unresolved dispatch", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const events: string[] = [];
      const entered = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const base = pausedRelay("attachment", entered, resume, events);
      const id = (name: string) => `dev/attachment/${name}/4101/preview-listener-aabbccddeeff-4101`;
      const adapter = makePreviewRelayResourceAdapter(testAdapter(), {
        ...base,
        allocationId: (identity, _listener, kind) =>
          kind === "service" ? identity.sessionId : id(identity.sessionId),
        createService: (input) =>
          base.createService(input).pipe(
            Effect.map((service) => ({
              ...service,
              providerResourceId: input.identity.sessionId,
            })),
          ),
        attach: (input) =>
          base
            .attach(input)
            .pipe(Effect.map((receipt) => ({ ...receipt, providerResourceId: id("wrong") }))),
      });
      const c = yield* makePreviewAllocationController(adapter, () => now.value);
      yield* c.observeCapacity({ ...observation, total: 6, observedAt: now.value });
      const first = yield* physicalSession(sessions);
      const allocate = (sessionId: string) => c.reserveAndAllocate(relayRequest(sessionId));
      const pending = yield* Effect.forkChild(Effect.exit(allocate(first.session.id)));
      yield* Deferred.await(entered);
      expect(yield* Effect.isFailure(allocate((yield* physicalSession(sessions)).session.id))).toBe(
        true,
      );
      yield* Deferred.succeed(resume, undefined);
      expect(Exit.isFailure(yield* Fiber.join(pending))).toBe(true);
      expect(yield* Effect.isFailure(allocate((yield* physicalSession(sessions)).session.id))).toBe(
        true,
      );
      expect(events.filter((e) => e === "attachment")).toHaveLength(1);
      const state = yield* c.inspect(first.session.id);
      expect(state.allocations.find((r) => r.resource.includes("attachment"))).toMatchObject({
        state: "quarantined",
        providerResourceId: null,
      });
    }),
  ),
);

it.live("holds a controller deletion timeout through late callback, retry and SQLite reopen", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "timeout.sqlite");
    const connect = <A, E>(
      op: Effect.Effect<A, E, SqlClientType.SqlClient | FileSystem.FileSystem>,
    ) => Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
    const clock = yield* TestClock.testClockWith((c) => Effect.succeed(c));
    const now = () => clock.currentTimeMillisUnsafe();
    const entered = yield* Deferred.make<() => void>();
    let calls = 0;

    const adapter = testAdapter({
      allocationOwnership: () => ({ id: "held" }),
      allocate: () => Effect.succeed("held"),
      deleteOwned: () =>
        Effect.gen(function* () {
          calls++;
          if (calls > 1) return;

          yield* Effect.callback<void>((resume) => {
            Deferred.doneUnsafe(
              entered,
              Effect.succeed(() => resume(Effect.void)),
            );
          });
        }),
    });
    const open = makePreviewAllocationController(adapter, now, undefined, true, 50);
    const { sessionId, start, late } = yield* connect(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const c = yield* open;
        const sessions = yield* makePreviewSessionController(now);
        const { session, ownerIdentity } = yield* physicalSession(sessions);
        const sessionId = session.id;
        yield* c.observeCapacity({ ...observation, total: 3, observedAt: now() });
        yield* c.reserveAndAllocate(physicalRequest(sessionId));
        yield* sessions.stop(sessionId, ownerIdentity);
        expect((yield* c.inspect(sessionId)).cleanup).toBeNull();
        yield* c.cleanup({ sessionId });
        yield* TestClock.adjust(Duration.minutes(5));
        const fiber = yield* Effect.forkChild(c.cleanupWithDeadline({ sessionId }));
        const late = yield* Deferred.await(entered);
        expect(typeof late).toBe("function");
        expect((yield* c.inspect(sessionId)).cleanupTiming?.deletionAttempt.status).toBe(
          "in-progress",
        );
        const start =
          yield* sql`SELECT * FROM preview_cleanup_delete_dispatch WHERE session_id=${sessionId}`;
        expect(start).toHaveLength(1);
        yield* TestClock.adjust(Duration.millis(50));
        expect((yield* Fiber.join(fiber)).outcome).toBe("quarantined");
        expect(
          yield* sql`SELECT * FROM preview_cleanup_delete_dispatch WHERE session_id=${sessionId}`,
        ).toEqual(start);
        const peer = yield* makePreviewAllocationController(
          { ...adapter, proveCleanup: () => Effect.succeed(false) },
          now,
        );
        yield* peer.cleanup({ sessionId });
        expect((yield* c.inspect(sessionId)).cleanup).toBe("quarantined");
        return { sessionId, start, late };
      }),
    );
    late();
    yield* TestClock.adjust(Duration.minutes(20));
    yield* connect(
      Effect.gen(function* () {
        const c = yield* open;
        const sql = yield* SqlClient.SqlClient;
        const before = yield* c.inspect(sessionId);
        expect(before.cleanup).toBe("quarantined");
        expect(before.cleanupTiming?.deletionAttempt.status).toBe("expired");
        expect(before.allocations[0]?.failure).toBe("deletion-dispatch-unresolved");
        expect(JSON.stringify(before)).not.toContain(String(start[0]?.operation_id));
        expect(JSON.stringify(before)).not.toContain(String(start[0]?.owner_token));
        expect(yield* c.cleanup({ sessionId })).toBe("quarantined");
        expect(
          yield* sql`SELECT * FROM preview_cleanup_delete_dispatch WHERE session_id=${sessionId}`,
        ).toEqual([{ ...start[0], revoke_pending: 1 }]);
        expect((yield* c.inspect(sessionId)).reservations[0]?.releasedAt).toBeNull();
        const sessions = yield* makePreviewSessionController(now);
        yield* c.observeCapacity({ ...observation, total: 3, observedAt: now() });
        expect(
          yield* Effect.isFailure(
            c.reserveAndAllocate(physicalRequest((yield* physicalSession(sessions)).session.id)),
          ),
        ).toBe(true);
        expect(calls).toBe(1);
      }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
);

it.live("holds a relay deletion after provider-client-unavailable follows submission", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), "relay.sqlite");
    const connect = <A, E>(
      op: Effect.Effect<A, E, SqlClientType.SqlClient | FileSystem.FileSystem>,
    ) => Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
    const now = { value: Date.now() };
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    yield* Deferred.succeed(resume, undefined);
    let calls = 0;
    const adapter = makePreviewRelayResourceAdapter(testAdapter(), {
      ...pausedRelay("service", entered, resume, []),
      deleteAttachment: () =>
        Effect.suspend(() => {
          calls++;
          return Effect.fail(
            new PreviewRelayProviderError({ reason: "provider-client-unavailable" }),
          );
        }),
    });
    const sessionId = yield* connect(
      Effect.gen(function* () {
        const sessions = yield* makePreviewSessionController(() => now.value);
        const c = yield* makePreviewAllocationController(adapter, () => now.value);
        const { session, ownerIdentity } = yield* physicalSession(sessions);
        const sessionId = session.id;
        yield* c.observeCapacity({ ...observation, observedAt: now.value });
        yield* c.reserveAndAllocate(relayRequest(sessionId));
        yield* sessions.stop(sessionId, ownerIdentity);
        yield* c.cleanup({ sessionId });
        now.value += 300001;
        expect(yield* c.cleanup({ sessionId })).toBe("quarantined");
        return sessionId;
      }),
    );
    yield* connect(
      Effect.gen(function* () {
        const peer = yield* makePreviewAllocationController(adapter, () => now.value);
        now.value += 900001;
        expect(yield* peer.cleanup({ sessionId })).toBe("quarantined");
        expect(calls).toBe(1);
        const status = yield* peer.inspect(sessionId);
        expect(status.allocations.find((row) => row.resource.includes("attachment"))?.failure).toBe(
          "deletion-dispatch-unresolved",
        );
        expect(status.reservations[0]?.releasedAt).toBeNull();
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const applicationFixture = (
  base: PreviewResourceAdapter,
  now: { value: number },
  terminal: () => boolean,
) =>
  Effect.gen(function* () {
    const artifacts: ApplicationArtifacts = {
      generatedSchema: "1".repeat(64),
      callbacks: "2".repeat(64),
      authorization: "3".repeat(64),
      client: "4".repeat(64),
      deployment: "5".repeat(64),
      zeroVersion: "1.5.0",
      migrations: [{ id: 1, name: "initial", digest: "6".repeat(64) }],
    };
    const demands = previewCapacityDimensionsByGroup["application-zero"].map((dimension) => ({
      dimension,
      amount: dimension === "postgres.roles.count" ? 3 : 1,
      provider: "synthetic",
      identity: "test-pg",
    }));

    const provider: OwnedApplicationProvider = {
      provider: "synthetic",
      server: "test-pg",
      demands,
      inspectAdmission: (plane) =>
        Effect.succeed({
          server: plane.server,
          observedAt: now.value,
          development: true,
          grants: requiredApplicationGrants,
          artifacts,
          sharedDatabases: [],
          namesAvailable: true,
          scopedCredentials: true,
          planeDigest: applicationPlaneDigest(plane),
        }),
      provision: () => Effect.fail(new Error("lost")),
      migrate: () => Effect.die("unused"),
      start: () => Effect.die("unused"),
      ready: () => Effect.die("unused"),
      fence: () => Effect.void,
      inventory: (plane) =>
        Effect.succeed({
          server: plane.server,
          database: plane.database,
          app: plane.app,
          ownerToken: plane.ownerToken,
          operationsTerminal: terminal(),
          writersTerminated: terminal(),
          objects: [],
        }),
      remove: () => Effect.die("unexpected removal"),
    };
    const adapter = yield* makeOwnedApplicationResourceAdapter(base, provider, {
      profile: "owned-test",
      artifacts,
      now: () => now.value,
      destinations: (id) => ({
        callbackOrigin: `https://${id}-db.test`,
        cacheOrigin: `https://${id}-cache.test`,
      }),
    });
    return { adapter, artifacts, demands };
  });

const legacyRoute = (route: string, base: PreviewResourceAdapter, relay: PreviewResourceAdapter) =>
  Effect.gen(function* () {
    if (route === "raw") return base;
    if (route === "relay" || route === "application-zero") return relay;
    const { adapter } = yield* applicationFixture(relay, { value: Date.now() }, () => false);
    const nested = makePreviewRelayResourceAdapter(adapter, PreviewRelayProviderUnavailable());
    if (route === "nested") return nested;
    let saved: VerifiedAllocationResolution | undefined;
    const delegate: PreviewResourceAdapter = {
      ...nested,
      resolveUnknown: (input) =>
        Effect.gen(function* () {
          if (saved) return saved;
          const answer = yield* nested.resolveUnknown!(input);
          if (route === "replay") {
            saved = answer;
            return yield* Effect.fail(new Error("lost"));
          }
          return route === "copied"
            ? { ...answer }
            : { ...answer, result: { status: "found" as const, providerResourceId: "other" } };
        }),
    };
    return delegate;
  });

for (const route of [
  "raw",
  "relay",
  "application-zero",
  "nested",
  "copied",
  "altered",
  "replay",
] as const)
  it.live(
    "resolves a verified legacy filesystem allocation only by explicit found evidence: " + route,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* makePreviewSessionController(Date.now);
        const { session, ownerIdentity } = yield* physicalSession(sessions);
        const sessionId = session.id;
        const base = makeLocalFilesystemPreviewResourceAdapter(root);
        const resource = route === "application-zero" ? route : "runner";
        const c = yield* makePreviewAllocationController({
          ...base,
          allocate: (r) => base.allocate(r).pipe(Effect.andThen(Effect.fail(new Error("lost")))),
        });
        yield* c.observeCapacity({ ...observation, observedAt: Date.now() });
        expect(
          yield* Effect.isFailure(c.reserveAndAllocate(physicalRequest(sessionId, resource))),
        ).toBe(true);
        yield* sessions.stop(sessionId, ownerIdentity);
        yield* sql`DELETE FROM preview_physical_claims WHERE session_id=${sessionId}`;
        const relay = makePreviewRelayResourceAdapter(base, PreviewRelayProviderUnavailable());
        const wrapped = yield* legacyRoute(route, base, relay);
        const reopened = yield* makePreviewAllocationController(wrapped);
        expect(yield* reopened.cleanup({ sessionId })).toBe("quarantined");
        const prior = yield* resolutionState(sql, sessionId);
        expect(prior.claims).toEqual([]);
        const resolve = () => reopened.resolveUnknownAllocation({ sessionId, resource });
        if (["copied", "altered", "replay"].includes(route)) {
          expect(yield* Effect.isFailure(resolve())).toBe(true);
          if (route === "replay") expect(yield* Effect.isFailure(resolve())).toBe(true);
          expect(yield* resolutionState(sql, sessionId)).toEqual(prior);
          return;
        }
        expect(yield* resolve()).toBe("resolved-owned");
        const after = yield* resolutionState(sql, sessionId);
        expect(after.claims).toMatchObject([
          { physical_id: path.join(root, sessionId, resource + ".owner") },
        ]);
        expect(after.dispatch).toMatchObject([{ state: "resolved" }]);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
        ),
      ),
  );

const checkSettlement = (sql: SqlClientType.SqlClient, id: string, held: boolean) =>
  Effect.gen(function* () {
    const dispatch =
      yield* sql`SELECT d.* FROM preview_cleanup_delete_dispatch d JOIN preview_allocation_ledger l USING(session_id,resource,owner_token,provider_resource_id) WHERE d.session_id=${id} AND l.state='deleting' AND d.claim_time=l.updated_at`;
    const reservations =
      yield* sql`SELECT released_at FROM preview_capacity_reservations WHERE session_id=${id}`;
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.released_at).toEqual(held ? null : expect.any(Number));
    expect(dispatch).toHaveLength(held ? 1 : 0);
    expect(
      yield* sql`SELECT * FROM preview_cleanup_delete_dispatch WHERE session_id=${id}`,
    ).toEqual(dispatch);
    return dispatch;
  });

for (const fault of [
  "once",
  "lost",
  "receipt-loss",
  "commit-loss",
  "permanent",
  "restart",
  "unwitnessed",
] as const) {
  it.live("settles a witnessed deletion without provider replay: " + fault, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "settlement.sqlite");
      const connect = <A, E>(
        op: Effect.Effect<A, E, SqlClientType.SqlClient | FileSystem.FileSystem>,
      ) => Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
      let time = 10000;
      let calls = 0;
      let writes = 0;
      const now = () => time;
      const adapter = testAdapter({
        deleteOwned: () =>
          Effect.sync(() => {
            calls++;
          }),
      });
      const { sessionId, dispatch, held } = yield* connect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          let loseCommit = false;
          const db = new Proxy(sql, {
            get(target, key, receiver) {
              if (key !== "withTransaction") return Reflect.get(target, key, receiver);
              return (op: Parameters<typeof sql.withTransaction>[0]) =>
                target.withTransaction(op).pipe(
                  Effect.tap(() =>
                    Effect.suspend(() => {
                      if (!loseCommit) return Effect.void;
                      loseCommit = false;
                      return Effect.fail(
                        new SqlError.SqlError({
                          reason: new SqlError.LockTimeoutError({ cause: "committed reply lost" }),
                        }),
                      );
                    }),
                  ),
                );
            },
            apply(target, receiver, args) {
              const stmt = Reflect.apply(target, receiver, args);
              const query = stmt.compile()[0];
              if (
                !query.includes(
                  ["unwitnessed", "receipt-loss", "permanent"].includes(fault)
                    ? "INSERT INTO preview_cleanup_delete_results"
                    : "DELETE FROM preview_cleanup_delete_dispatch",
                )
              )
                return stmt;
              return Effect.suspend(() => {
                writes++;
                const fail = Effect.fail(
                  new SqlError.SqlError({
                    reason: new SqlError.LockTimeoutError({ cause: "busy" }),
                  }),
                );
                if (fault === "commit-loss") {
                  loseCommit = writes === 1;
                  return stmt;
                }
                if (fault === "permanent")
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.ConstraintError({ cause: "constraint" }),
                    }),
                  );
                if (["lost", "receipt-loss"].includes(fault) && writes === 1)
                  return stmt.pipe(Effect.andThen(fail));
                if (fault === "restart" || fault === "unwitnessed" || writes === 1) return fail;
                return stmt;
              });
            },
          });
          const sessions = yield* makePreviewSessionController(now);
          const { session, ownerIdentity } = yield* physicalSession(sessions);
          const sessionId = session.id;
          const c = yield* makePreviewAllocationController(adapter, now).pipe(
            Effect.provideService(SqlClient.SqlClient, db),
          );
          yield* c.observeCapacity({ ...observation, observedAt: time });
          yield* c.reserveAndAllocate(physicalRequest(sessionId));
          yield* sessions.stop(sessionId, ownerIdentity);
          yield* c.cleanup({ sessionId });
          time += 300001;
          const report = yield* c.cleanupWithDeadline({ sessionId });
          expect(writes).toBe(fault === "permanent" ? 1 : 2);
          expect(calls).toBe(1);
          expect(report.outcome).toBe(
            ["restart", "unwitnessed", "permanent"].includes(fault) ? "quarantined" : "cleaned",
          );
          const held = ["restart", "unwitnessed", "permanent"].includes(fault);
          const dispatch = yield* checkSettlement(sql, sessionId, held);
          return { sessionId, dispatch, held };
        }),
      );
      yield* connect(
        Effect.gen(function* () {
          const c = yield* makePreviewAllocationController(adapter, now);
          const sql = yield* SqlClient.SqlClient;
          expect(yield* checkSettlement(sql, sessionId, held)).toEqual(dispatch);
          time += 900001;
          const outcome = yield* c.cleanup({ sessionId });
          expect(outcome).toBe(
            ["unwitnessed", "permanent"].includes(fault) ? "quarantined" : "cleaned",
          );
          const after = yield* checkSettlement(sql, sessionId, outcome !== "cleaned");
          if (outcome !== "cleaned") expect(after).toEqual(dispatch);
          expect(calls).toBe(1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

for (const mode of ["conflict", "stale", "owner", "dispatch", "expired", "unsupported"] as const) {
  it.live("refuses unsafe legacy adoption: " + mode, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* makePreviewSessionController(Date.now);
      const { session, ownerIdentity } = yield* physicalSession(sessions);
      const sessionId = session.id;
      const base = makeLocalFilesystemPreviewResourceAdapter(root);
      const id = path.join(root, sessionId, "runner.owner");
      const c = yield* makePreviewAllocationController({
        ...base,
        allocate: (r) => base.allocate(r).pipe(Effect.andThen(Effect.fail(new Error("lost")))),
      });
      yield* c.observeCapacity({ ...observation, total: 4, observedAt: Date.now() });
      yield* Effect.exit(c.reserveAndAllocate(physicalRequest(sessionId)));
      yield* sessions.stop(sessionId, ownerIdentity);
      yield* sql`DELETE FROM preview_physical_claims WHERE session_id=${sessionId}`;
      if (mode === "dispatch")
        yield* sql`DELETE FROM preview_allocation_dispatch WHERE session_id=${sessionId}`;
      if (mode === "owner") yield* fs.writeFileString(id, "{}");
      const other = yield* physicalSession(sessions);
      if (mode === "conflict") {
        const peer = yield* makePreviewAllocationController(
          testAdapter({ allocationOwnership: () => ({ id }), allocate: () => Effect.succeed(id) }),
        );
        yield* peer.reserveAndAllocate(physicalRequest(other.session.id));
      }
      const before = yield* resolutionState(sql, sessionId);
      const peerBefore = yield* resolutionState(sql, other.session.id);
      const start = Date.now();
      let time = start;
      const proxy = new Proxy(sql, {
        apply(target, receiver, args) {
          const stmt = Reflect.apply(target, receiver, args);
          if (
            mode !== "expired" ||
            !stmt.compile()[0].includes("INSERT INTO preview_allocation_resolutions")
          )
            return stmt;
          return stmt.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                time = start + 1000;
              }),
            ),
          );
        },
      });
      const adapter =
        mode === "unsupported"
          ? testAdapter({
              allocationOwnership: () => ({ id }),
              resolveUnknown: (input) =>
                Effect.succeed({
                  ...input,
                  ...input.providerIdentities[0]!,
                  verifiedAt: time,
                  allocationSettled: true,
                  result: { status: "found" as const, providerResourceId: id },
                }),
            })
          : base;
      const reopened = yield* makePreviewAllocationController(adapter, () =>
        mode === "stale" ? start + 2000000 : Math.max(time, Date.now()),
      ).pipe(Effect.provideService(SqlClient.SqlClient, proxy));
      expect(
        yield* Effect.isFailure(
          reopened.resolveUnknownAllocation({
            sessionId,
            resource: "runner",
            preDeletionDeadlineAt: start + 6000 + (mode === "stale" ? 2000000 : 0),
          }),
        ),
      ).toBe(true);
      expect(yield* resolutionState(sql, sessionId)).toEqual(before);
      expect(yield* resolutionState(sql, other.session.id)).toEqual(peerBefore);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
      ),
    ),
  );
}

it.effect("adopts a legacy application claim only after exact plane fencing", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      let terminal = false;
      const { adapter, artifacts, demands } = yield* applicationFixture(
        testAdapter(),
        now,
        () => terminal,
      );
      const c = yield* makePreviewAllocationController(adapter, () => now.value);
      const { session, ownerIdentity } = yield* sessions.create({
        owner: "fixture",
        checkout: "local",
        requestedRevision: "r",
        manifests: {
          "application-zero": applicationPlaneDigest(artifacts),
          "deployed-manifest": artifacts.deployment,
        },
      });
      const sessionId = session.id;
      for (const item of demands)
        yield* c.observeCapacity({
          ...item,
          observedAt: now.value,
          total: 10,
          inUse: 0,
          grantsVerified: true,
        });
      expect(
        yield* Effect.isFailure(
          c.reserveAndAllocate({ sessionId, demands, resources: ["application-zero"] }),
        ),
      ).toBe(true);
      yield* sessions.stop(sessionId, ownerIdentity);
      yield* sql`DELETE FROM preview_physical_claims WHERE session_id=${sessionId}`;
      const resolve = () => c.resolveUnknownAllocation({ sessionId, resource: "application-zero" });
      expect(yield* Effect.isFailure(resolve())).toBe(true);
      expect((yield* resolutionState(sql, sessionId)).claims).toEqual([]);
      terminal = true;
      expect(yield* resolve()).toBe("resolved-owned");
      expect((yield* resolutionState(sql, sessionId)).claims).toMatchObject([
        { physical_id: "owned-application:" + sessionId },
      ]);
    }),
  ),
);

it.effect("does not apply a stale refusal to a successor dispatch", () =>
  withAllocations((_resources, sessions, now) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const { session, ownerIdentity } = yield* physicalSession(sessions);
      const sessionId = session.id;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const adapter = testAdapter({
        deleteOwned: () =>
          Effect.gen(function* () {
            calls++;
            if (calls === 1) return yield* Effect.fail(new DeletionRefused("refused"));
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(release);
          }),
      });
      const c = yield* makePreviewAllocationController(adapter, () => now.value);
      yield* c.observeCapacity({ ...observation, observedAt: now.value });
      yield* c.reserveAndAllocate(physicalRequest(sessionId));
      yield* sessions.stop(sessionId, ownerIdentity);
      yield* c.cleanup({ sessionId });
      now.value += 300001;
      expect(yield* c.cleanup({ sessionId })).toBe("quarantined");
      const [old] = yield* sql<{
        operation_id: string;
      }>`SELECT operation_id FROM preview_cleanup_delete_results WHERE session_id=${sessionId} AND outcome='refused' AND applied=1`;
      if (!old) return yield* Effect.die("missing terminal receipt");
      const successor = yield* Effect.forkChild(c.cleanup({ sessionId }));
      yield* Deferred.await(entered);
      const before =
        yield* sql`SELECT * FROM preview_cleanup_delete_dispatch WHERE session_id=${sessionId}`;
      expect(before).toHaveLength(1);
      expect(before[0]?.operation_id).not.toBe(old.operation_id);
      // Deliver the old recovery selection after its replacement has started.
      const stale = new Proxy(sql, {
        apply(target, receiver, args) {
          const stmt = Reflect.apply(target, receiver, args);
          return stmt
            .compile()[0]
            .includes("SELECT d.operation_id FROM preview_cleanup_delete_dispatch")
            ? Effect.succeed([old])
            : stmt;
        },
      });
      const peer = yield* makePreviewAllocationController(adapter, () => now.value).pipe(
        Effect.provideService(SqlClient.SqlClient, stale),
      );
      const snapshot = yield* resolutionState(sql, sessionId);
      const deadline = now.value + 300000;
      now.value += 100;
      expect(yield* peer.cleanupWithDeadline({ sessionId })).toMatchObject({
        outcome: "waiting",
        reportAttemptState: "known",
        deletionDeadlineAt: deadline,
        remainingDeletionMs: 299900,
      });
      const missing = new Proxy(stale, {
        apply(target, receiver, args) {
          const stmt = Reflect.apply(target, receiver, args);
          return String(args[0]).includes("SELECT timing.deletion_started_at")
            ? Effect.succeed([])
            : stmt;
        },
      });
      const unavailable = yield* makePreviewAllocationController(adapter, () => now.value).pipe(
        Effect.provideService(SqlClient.SqlClient, missing),
      );
      expect(yield* unavailable.cleanupWithDeadline({ sessionId })).toMatchObject({
        outcome: "waiting",
        reportAttemptState: "unknown",
        deletionDeadlineAt: null,
        remainingDeletionMs: null,
      });
      expect(yield* resolutionState(sql, sessionId)).toEqual(snapshot);
      expect(calls).toBe(2);
      expect(
        yield* sql`SELECT * FROM preview_cleanup_delete_dispatch WHERE session_id=${sessionId}`,
      ).toEqual(before);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(successor)).toBe("cleaned");
      const settled = yield* resolutionState(sql, sessionId);
      expect(yield* peer.cleanupWithDeadline({ sessionId })).toMatchObject({
        outcome: "waiting",
        reportAttemptState: "unknown",
        deletionDeadlineAt: null,
      });
      expect(yield* resolutionState(sql, sessionId)).toEqual(settled);
      expect(calls).toBe(2);
    }),
  ),
);

for (const stage of ["record", "apply"] as const)
  for (const outcome of [
    "deleted",
    "refused",
    "successor",
    "active",
    "later",
    "missing",
    "unavailable",
  ] as const) {
    const active = outcome !== "successor" && outcome !== "deleted" && outcome !== "refused";
    it.effect("reads exact peer settlement at " + stage + " for " + outcome, () =>
      withAllocations((_resources, sessions, now) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const { session, ownerIdentity } = yield* physicalSession(sessions);
          const sessionId = session.id;
          const recordedGate = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let calls = 0;
          const adapter = testAdapter({
            deleteOwned: () =>
              Effect.suspend(() => {
                calls++;
                if (active && calls === 2)
                  return Deferred.succeed(entered, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                  );
                return outcome === "deleted"
                  ? Effect.void
                  : Effect.fail(new DeletionRefused("terminal"));
              }),
          });
          const peer = yield* makePreviewAllocationController(adapter, () => now.value);
          let paused = false;
          const race = new Proxy(sql, {
            apply(target, receiver, args) {
              const stmt = Reflect.apply(target, receiver, args);
              if (stmt.compile()[0].includes("SELECT timing.deletion_started_at")) {
                if (outcome === "missing") return Effect.succeed([]);
                if (outcome === "unavailable")
                  return Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.LockTimeoutError({ cause: "busy" }),
                    }),
                  );
              }
              if (
                paused ||
                !stmt.compile()[0].includes("INSERT INTO preview_cleanup_delete_results")
              )
                return stmt;
              paused = true;
              return Effect.gen(function* () {
                const recorded = yield* stmt;
                yield* peer.cleanup({ sessionId });
                if (active) {
                  yield* Deferred.succeed(recordedGate, undefined);
                  yield* Deferred.await(resume);
                }
                if (outcome === "successor") yield* peer.cleanup({ sessionId });
                if (stage === "record")
                  return yield* Effect.fail(
                    new SqlError.SqlError({
                      reason: new SqlError.LockTimeoutError({ cause: "lost" }),
                    }),
                  );
                return recorded;
              });
            },
          });
          const c = yield* makePreviewAllocationController(adapter, () => now.value).pipe(
            Effect.provideService(SqlClient.SqlClient, race),
          );
          yield* c.observeCapacity({ ...observation, observedAt: now.value });
          yield* c.reserveAndAllocate(physicalRequest(sessionId));
          yield* sessions.stop(sessionId, ownerIdentity);
          yield* c.cleanup({ sessionId });
          now.value += 300001;
          if (active) {
            const original = yield* Effect.forkChild(c.cleanupWithDeadline({ sessionId }));
            yield* Deferred.await(recordedGate);
            if (outcome !== "active") now.value += 300001;
            const deadline = now.value + 300000;
            const successor = yield* Effect.forkChild(peer.cleanup({ sessionId }));
            yield* Deferred.await(entered);
            const dispatch = yield* checkSettlement(sql, sessionId, true);
            const snapshot = yield* resolutionState(sql, sessionId);
            now.value += 123;
            yield* Deferred.succeed(resume, undefined);
            const known = outcome === "active" || outcome === "later";
            expect(yield* Fiber.join(original)).toMatchObject({
              outcome: "waiting",
              reportAttemptState: known ? "known" : "unknown",
              deletionDeadlineAt: known ? deadline : null,
              remainingDeletionMs: known ? 299877 : null,
            });
            expect(yield* checkSettlement(sql, sessionId, true)).toEqual(dispatch);
            expect(yield* resolutionState(sql, sessionId)).toEqual(snapshot);
            expect(calls).toBe(2);
            yield* Deferred.succeed(release, undefined);
            expect(yield* Fiber.join(successor)).toBe("cleaned");
            yield* checkSettlement(sql, sessionId, false);
            expect(calls).toBe(2);
            return;
          }
          const result = yield* c.cleanup({ sessionId });
          expect(result).toBe(
            { deleted: "cleaned", refused: "quarantined", successor: "waiting" }[outcome],
          );
          expect(calls).toBe(outcome === "successor" ? 2 : 1);
        }),
      ),
    );
  }
