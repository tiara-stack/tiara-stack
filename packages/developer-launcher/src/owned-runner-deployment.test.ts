import { runnerStopPrecondition } from "./owned-runner-stop-precondition";
import { admissionFixture } from "./runner-admission.fixture";
import { inspect } from "node:util";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { observeRunnerDeployment } from "./owned-runner-deployment";
import { protectedRunnerNamespace as namespace } from "./owned-runner-hpa-admission";
const base = "/namespaces/" + namespace;
const paths = [
  "/api/v1" + base,
  "/api/v1" + base + "/services/runner",
  "/apis/apps/v1" + base + "/deployments/runner",
  "/apis/apps/v1" + base + "/replicasets?limit=500",
  "/api/v1" + base + "/pods?limit=500",
  "/apis/autoscaling/v2" + base + "/horizontalpodautoscalers?limit=500",
];
const labels = { runner: "mine" };
const annotations = {
  "tiara-stack.io/kubernetes-namespace-uid": "ns",
  "tiara-stack.io/runner-manifest-sha256": "a".repeat(64),
};
const pod = { serviceAccountName: "runner", containers: [{ name: "worker", image: "synthetic" }] };
const plan = {
  name: "runner",
  authorityId: "authority",
  namespaceUid: "ns",
  serviceUid: "svc",
  deploymentUid: "dep",
  manifestDigest: "a".repeat(64),
  desiredReplicas: 1,
  service: {
    metadata: { labels, annotations },
    spec: { type: "ClusterIP", selector: labels, ports: [{ port: 80 }] },
  },
  deployment: {
    metadata: { labels, annotations },
    spec: {
      replicas: 1,
      selector: { matchLabels: labels },
      template: { metadata: { labels, annotations }, spec: pod },
    },
  },
} as const;
const meta = { name: "runner", namespace, labels, annotations, resourceVersion: "rv" };
const ns = {
  kind: "Namespace",
  apiVersion: "v1",
  metadata: {
    name: namespace,
    uid: "ns",
    resourceVersion: "v",
    annotations: { "tiara-stack.io/owned-workflow-authority": "authority" },
  },
};
const svc = {
  kind: "Service",
  apiVersion: "v1",
  metadata: { ...meta, uid: "svc" },
  spec: {
    type: "ClusterIP",
    selector: labels,
    ports: [{ port: 80 }],
    clusterIP: "10.0.0.2",
    clusterIPs: ["10.0.0.2"],
    ipFamilies: ["IPv4"],
    sessionAffinity: "None",
  },
};
const dep = {
  kind: "Deployment",
  apiVersion: "apps/v1",
  metadata: { ...meta, uid: "dep", generation: 3 },
  spec: {
    replicas: 1,
    revisionHistoryLimit: 10,
    selector: { matchLabels: labels },
    template: {
      metadata: { labels, annotations, creationTimestamp: null },
      spec: { ...pod, serviceAccount: "runner", restartPolicy: "Always" },
    },
  },
  status: { observedGeneration: 3 },
};
const pages = [
  {
    apiVersion: "apps/v1",
    kind: "ReplicaSetList",
    metadata: { resourceVersion: "1" },
    items: [
      {
        metadata: {
          ...meta,
          name: "set",
          uid: "set",
          ownerReferences: [
            {
              kind: "Deployment",
              apiVersion: "apps/v1",
              controller: true,
              name: "runner",
              uid: "dep",
            },
          ],
        },
        spec: { replicas: 1 },
        status: { replicas: 1 },
      },
    ],
  },
  { apiVersion: "v1", kind: "PodList", metadata: { resourceVersion: "2" }, items: [] },
  {
    apiVersion: "autoscaling/v2",
    kind: "HorizontalPodAutoscalerList",
    metadata: { resourceVersion: "3" },
    items: [],
  },
];
const observe = (resources: unknown[], desiredReplicas: 0 | 1 = 1, calls: string[] = []) =>
  observeRunnerDeployment(
    (method, path) => {
      const body = resources[calls.length];
      calls.push(method + " " + path);
      return Effect.succeed({ body: structuredClone(body), status: 200 });
    },
    { ...plan, desiredReplicas },
    () => 123,
  );
it.effect("rejects invalid expected plans before reading any resource", () =>
  Effect.gen(function* () {
    const spec = plan.deployment.spec;
    for (const expected of [
      { ...plan, name: "Runner/invalid" },
      { ...plan, manifestDigest: "abc" },
      { ...plan, namespaceUid: plan.serviceUid },
      { ...plan, deploymentUid: plan.namespaceUid },
      { ...plan, serviceUid: plan.deploymentUid },
      ...[{ replicas: 0 }, { replicas: 2 }, { selector: {} }].map((patch) => ({
        ...plan,
        deployment: { ...plan.deployment, spec: { ...spec, ...patch } },
      })),
    ]) {
      let reads = 0;
      const error = yield* Effect.flip(
        observeRunnerDeployment(
          () => {
            reads++;
            return Effect.succeed({ status: 200, body: ns });
          },
          expected,
          () => 123,
        ),
      );
      expect(reads).toBe(0);
      expect(error).toMatchObject({ _tag: "RunnerDeploymentError", reason: "plan" });
    }
  }),
);

it.effect("ignores only a positive decimal Deployment revision", () =>
  Effect.gen(function* () {
    const revision = (value: string) => ({
      ...annotations,
      "deployment.kubernetes.io/revision": value,
    });
    const deployment = (value: string) => ({
      ...dep,
      metadata: { ...dep.metadata, annotations: revision(value) },
    });
    const snapshot = yield* observe([ns, svc, deployment("12"), ...pages]);
    expect(snapshot.completeEnumeration).toBe(true);
    for (const value of ["", "0", "-1", "1.2", "abc"]) {
      const error = yield* Effect.flip(observe([ns, svc, deployment(value), ...pages]));
      expect(error.reason).toBe("deployment");
    }
    const drift = {
      ...dep,
      metadata: { ...dep.metadata, annotations: { ...revision("12"), extra: "drift" } },
    };
    expect((yield* Effect.flip(observe([ns, svc, drift, ...pages]))).reason).toBe("deployment");
    const service = { ...svc, metadata: { ...svc.metadata, annotations: revision("12") } };
    expect((yield* Effect.flip(observe([ns, service, dep, ...pages]))).reason).toBe("service");
  }),
);

it.effect("reports the failed check without disclosing read or schema details", () =>
  Effect.gen(function* () {
    const stale = { ...dep, status: { observedGeneration: 2 } };
    for (const [reason, resources] of [
      ["namespace", [null]],
      ["service", [ns, null]],
      ["deployment", [ns, svc, null]],
      [
        "deployment",
        [ns, svc, { ...dep, metadata: { ...dep.metadata, generation: "private-value" } }],
      ],
      ["status", [ns, svc, { ...dep, status: { observedGeneration: "private-value" } }]],
      ["generation", [ns, svc, stale]],
      ["inventory", [ns, svc, dep, null]],
    ] as const) {
      const error = yield* Effect.flip(observe([...resources]));
      expect(error).toMatchObject({ _tag: "RunnerDeploymentError", reason });
      expect(
        [JSON.stringify(error), inspect(error), Cause.pretty(Cause.fail(error))].join(" "),
      ).not.toContain("private-value");
    }
    const error = yield* Effect.flip(
      observeRunnerDeployment(
        () =>
          Effect.fail(
            Object.assign(new Error("private-value"), {
              _tag: "RunnerDeploymentError",
              reason: "generation",
            }),
          ),
        plan,
        () => 123,
      ),
    );
    expect(error.reason).toBe("read-failed");
    expect(
      [JSON.stringify(error), inspect(error), Cause.pretty(Cause.fail(error))].join(" "),
    ).not.toContain("private-value");
  }),
);

it.effect("binds both intended states before enumerating and retains unknown termination", () =>
  Effect.gen(function* () {
    for (const replicas of [0, 1] as const) {
      const calls: string[] = [];
      const result = yield* observe(
        [
          ns,
          svc,
          {
            ...dep,
            spec: { ...dep.spec, replicas },
            status: {
              ...dep.status,
              replicas: 1,
              ...(replicas === 0 ? { terminatingReplicas: 0 } : {}),
            },
          },
          ...pages,
        ],
        replicas,
        calls,
      );
      expect(calls).toEqual(paths.map((p) => "GET " + p));
      expect(result).toMatchObject({
        desiredReplicas: replicas,
        replicas: 1,
        terminatingReplicas: replicas === 0 ? 0 : null,
        completeEnumeration: true,
        observedAt: 123,
        deploymentGeneration: 3,
        updatedReplicas: 0,
        hpaListResourceVersion: "3",
      });
      expect(result.replicaSets).toHaveLength(1);
    }
  }),
);
it.effect("rejects replaced or deleting identities and conflicting control before lists", () =>
  Effect.gen(function* () {
    for (const [i, item] of [ns, svc, dep].entries()) {
      for (const patch of [
        { uid: "replacement" },
        { name: "wrong" },
        { resourceVersion: "" },
        { annotations: {} },
        { deletionTimestamp: "now" },
        { ownerReferences: [{ controller: true }] },
      ]) {
        const resources: unknown[] = [ns, svc, dep, ...pages];
        resources[i] = { ...item, metadata: { ...item.metadata, ...patch } };
        const calls: string[] = [];
        expect(yield* Effect.isFailure(observe(resources, 1, calls))).toBe(true);
        expect(calls.length).toBeLessThanOrEqual(3);
      }
    }
  }),
);
it.effect("rejects selector, workload, authority and default drift", () =>
  Effect.gen(function* () {
    for (const resources of [
      [
        {
          ...ns,
          metadata: {
            ...ns.metadata,
            annotations: { "tiara-stack.io/owned-workflow-authority": "other" },
          },
        },
        svc,
        dep,
      ],
      [ns, { ...svc, spec: { ...svc.spec, selector: {} } }, dep],
      [ns, { ...svc, spec: { ...svc.spec, externalIPs: ["10.0.0.1"] } }, dep],
      [ns, svc, { ...dep, metadata: { ...dep.metadata, namespace: "elsewhere" } }],
      [ns, svc, { ...dep, metadata: { ...dep.metadata, labels: {} } }],
      [
        ns,
        svc,
        {
          ...dep,
          metadata: {
            ...dep.metadata,
            annotations: {
              ...annotations,
              "tiara-stack.io/runner-manifest-sha256": "b".repeat(64),
            },
          },
        },
      ],
      ...[
        { replicas: 0 },
        { selector: {} },
        { paused: true },
        { template: { metadata: { labels, annotations }, spec: { ...pod, hostNetwork: true } } },
      ].map((p) => [ns, svc, { ...dep, spec: { ...dep.spec, ...p } }]),
    ])
      expect(yield* Effect.isFailure(observe([...resources, ...pages]))).toBe(true);
  }),
);
it.effect("refuses stale generations, malformed counts and incomplete pages", () =>
  Effect.gen(function* () {
    for (const key of [
      "observedGeneration",
      "replicas",
      "readyReplicas",
      "availableReplicas",
      "updatedReplicas",
      "terminatingReplicas",
    ]) {
      for (const value of [null, -1, 1.5, "0", false])
        expect(
          yield* Effect.isFailure(
            observe([ns, svc, { ...dep, status: { ...dep.status, [key]: value } }, ...pages]),
          ),
        ).toBe(true);
    }
    for (const status of [{}, null, { observedGeneration: 2 }, { observedGeneration: 4 }])
      expect(yield* Effect.isFailure(observe([ns, svc, { ...dep, status }, ...pages]))).toBe(true);
    expect(
      yield* Effect.isFailure(
        observe([
          ns,
          svc,
          dep,
          { ...pages[0], metadata: { resourceVersion: "1", remainingItemCount: 2 } },
          ...pages.slice(1),
        ]),
      ),
    ).toBe(true);
  }),
);
it.effect("bounds reads and preserves interruption", () =>
  Effect.gen(function* () {
    const stalled = yield* Effect.forkChild(
      Effect.flip(
        observeRunnerDeployment(
          () => Effect.never,
          plan,
          () => 123,
        ),
      ),
    );
    yield* TestClock.adjust("30 seconds");
    expect((yield* Fiber.join(stalled)).reason).toBe("read-timeout");
    const exit = yield* Effect.exit(
      observeRunnerDeployment(
        () => Effect.interrupt,
        plan,
        () => 123,
      ),
    );
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    const refused = yield* Effect.flip(
      observeRunnerDeployment(
        () => Effect.succeed({ status: 201, body: ns }),
        plan,
        () => 123,
      ),
    );
    expect(refused.reason).toBe("read-failed");
  }),
);

const store = {
  databaseOid: "42",
  executionDatabaseIdentity: "sha256:" + "b".repeat(64),
  groupDigest: "c".repeat(64),
  runStore: "runs",
  commandStore: "commands",
};
const settled = {
  ...store,
  observedAt: 20000,
  readOnlySnapshot: true,
  providerCessationProven: false,
  runStatuses: { pending: 0, running: 0, failed: 0, cancelled: 0, succeeded: 1 },
  commandStatuses: { pending: 0, delivering: 0, failed: 0, cancelled: 0, delivered: 1 },
  unresolvedRunCount: 0,
  unresolvedCommandCount: 0,
  delayedCommands: 0,
  delayedRuns: 0,
  activeCommandLeases: 0,
};
const ready = {
  ...dep,
  status: {
    observedGeneration: 3,
    replicas: 1,
    updatedReplicas: 1,
    readyReplicas: 1,
    availableReplicas: 1,
    terminatingReplicas: 0,
  },
};
const setItem = (uid: string, n: number) => ({
  metadata: {
    ...meta,
    uid,
    name: uid,
    ownerReferences: [
      { name: "runner", uid: "dep", kind: "Deployment", apiVersion: "apps/v1", controller: true },
    ],
  },
  spec: { replicas: n },
  status: { replicas: n, terminatingReplicas: 0 },
});
const running = {
  metadata: {
    ...meta,
    name: "worker",
    uid: "worker",
    ownerReferences: [
      {
        name: "active",
        uid: "active",
        kind: "ReplicaSet",
        apiVersion: "apps/v1",
        controller: true,
      },
    ],
  },
  status: { phase: "Running" },
};
const frame = () => [
  ns,
  svc,
  ready,
  { ...pages[0], items: [setItem("active", 1), setItem("old", 0)] },
  { ...pages[1], items: [running] },
  pages[2],
];
const stopFixture = () => {
  const guard = admissionFixture("ns");
  const responses: unknown[] = structuredClone([
    ...frame(),
    ...frame(),
    guard.namespaceObject,
    guard.policy,
    guard.binding,
    pages[2],
  ]);
  const stores: unknown[] = [structuredClone(settled), structuredClone(settled)];
  const calls: string[] = [];
  const target = structuredClone(plan);
  const scope = { ...store };
  let index = 0;
  let checks = 0;
  const clock = { now: 20000 };
  const input: Parameters<typeof runnerStopPrecondition>[0] = {
    target,
    store: scope,
    now: () => clock.now,
    inspect: (expected) =>
      Effect.sync(() => {
        expect(expected).toEqual(store);
        calls.push("store");
        return stores[checks++];
      }),
    read: (method, path) => {
      expect(method).toBe("GET");
      calls.push(path);
      return Effect.succeed({ status: 200, body: responses[index++] });
    },
  };
  return { input, responses, stores, calls, clock, target, scope, guard };
};
it.effect(
  "compares sorted child identities and ends with fresh policy and namespace HPA reads",
  () =>
    Effect.gen(function* () {
      const f = stopFixture();
      f.responses[9] = {
        ...pages[0],
        metadata: { resourceVersion: "other-list" },
        items: [setItem("old", 0), setItem("active", 1)],
      };
      const before = structuredClone(f.responses);
      const check = runnerStopPrecondition(f.input);
      f.scope.databaseOid = "99";
      Object.assign(f.target, { name: "foreign" });
      expect(yield* check).toEqual({ observedAt: 20000, providerCessationProven: false });
      expect(f.responses).toEqual(before);
      expect(f.calls).toEqual([
        ...paths,
        "store",
        ...paths,
        "store",
        paths[0],
        "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/tiara-owned-runner-hpa-deny",
        "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/tiara-owned-runner-hpa-deny-binding",
        paths[5],
      ]);
    }),
);
it.effect("requires a current single ready runner in both observations", () =>
  Effect.gen(function* () {
    for (const i of [2, 8])
      for (const patch of [
        { observedGeneration: 2 },
        { replicas: 2 },
        { readyReplicas: 0 },
        { updatedReplicas: 0 },
        { availableReplicas: 0 },
        { unavailableReplicas: 1 },
        { unavailableReplicas: null },
        { terminatingReplicas: 1 },
        { terminatingReplicas: undefined },
      ]) {
        const f = stopFixture();
        f.responses[i] = { ...ready, status: { ...ready.status, ...patch } };
        expect(yield* Effect.isFailure(runnerStopPrecondition(f.input))).toBe(true);
      }
  }),
);
it.effect("refuses replacements, opaque version changes and incomplete child evidence", () =>
  Effect.gen(function* () {
    const active = setItem("active", 1);
    for (const [i, value] of [
      [6, { ...ns, metadata: { ...ns.metadata, uid: "other" } }],
      [7, { ...svc, metadata: { ...svc.metadata, uid: "other" } }],
      [8, { ...ready, metadata: { ...ready.metadata, uid: "other" } }],
      [8, { ...ready, metadata: { ...ready.metadata, resourceVersion: "rv2" } }],
      [
        8,
        {
          ...ready,
          metadata: { ...ready.metadata, generation: 4 },
          status: { ...ready.status, observedGeneration: 4 },
        },
      ],
      [9, { ...pages[0], items: [active, setItem("replacement", 0)] }],
      [
        9,
        {
          ...pages[0],
          items: [
            active,
            { ...setItem("old", 0), status: { replicas: 0, terminatingReplicas: 1 } },
          ],
        },
      ],
      [9, { ...pages[0], metadata: { resourceVersion: "1", remainingItemCount: 1 } }],
      ...[
        { uid: "replacement" },
        { deletionTimestamp: "pending" },
        { ownerReferences: [] },
        { resourceVersion: "rv2" },
      ].map(
        (patch) =>
          [
            10,
            { ...pages[1], items: [{ ...running, metadata: { ...running.metadata, ...patch } }] },
          ] as const,
      ),
      [10, pages[1]],
    ] as const) {
      const f = stopFixture();
      f.responses[i] = value;
      expect(yield* Effect.isFailure(runnerStopPrecondition(f.input))).toBe(true);
    }
  }),
);
it.effect("refuses missing, stale, changed and unsettled scoped store evidence", () =>
  Effect.gen(function* () {
    const { inspect: _inspect, ...missing } = stopFixture().input;
    expect(yield* Effect.isFailure(runnerStopPrecondition(missing))).toBe(true);
    for (const patch of [
      { databaseOid: "43" },
      { groupDigest: "d".repeat(64) },
      { executionDatabaseIdentity: "sha256:" + "e".repeat(64) },
      { commandStore: "other" },
      { runStore: "other" },
      { observedAt: 4999 },
      { observedAt: 21001 },
      { activeCommandLeases: 1 },
      { unresolvedRunCount: 1 },
      { delayedCommands: 1 },
      { providerCessationProven: true },
      { readOnlySnapshot: false },
      { runStatuses: { ...settled.runStatuses, succeeded: 2 } },
      { commandStatuses: { ...settled.commandStatuses, failed: 1 } },
    ]) {
      const f = stopFixture();
      f.stores[1] = { ...settled, ...patch };
      expect(yield* Effect.isFailure(runnerStopPrecondition(f.input))).toBe(true);
      expect(f.calls.at(-1)).toBe("store");
    }
  }),
);
it.effect("fails closed on late HPA, changed admission and expired observation", () =>
  Effect.gen(function* () {
    const hpa = {
      ...pages[2],
      items: [
        {
          apiVersion: "autoscaling/v2",
          kind: "HorizontalPodAutoscaler",
          metadata: { namespace, name: "other", uid: "other", resourceVersion: "rv" },
          spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "other" } },
        },
      ],
    };
    for (const i of [5, 11, 13, 14, 15]) {
      const f = stopFixture();
      f.responses[i] = i === 13 || i === 14 ? null : hpa;
      expect(yield* Effect.isFailure(runnerStopPrecondition(f.input))).toBe(true);
    }
    const f = stopFixture();
    const read: typeof f.input.read = (method, path) =>
      f.input.read(method, path).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (f.calls.length === 18) f.clock.now += 15001;
          }),
        ),
      );
    expect((yield* Effect.flip(runnerStopPrecondition({ ...f.input, read }))).reason).toBe("stale");
  }),
);
it.effect("bounds store waits, sanitizes errors and preserves cancellation", () =>
  Effect.gen(function* () {
    const stalled = yield* Effect.forkChild(
      runnerStopPrecondition({ ...stopFixture().input, inspect: () => Effect.never }),
    );
    yield* TestClock.adjust("5 seconds");
    expect((yield* Fiber.await(stalled))._tag).toBe("Failure");
    for (const key of ["read", "inspect"]) {
      const error = yield* Effect.flip(
        runnerStopPrecondition({
          ...stopFixture().input,
          [key]: () => Effect.fail(new Error("private-marker")),
        }),
      );
      expect(inspect(error)).not.toContain("private-marker");
      const exit = yield* Effect.exit(
        runnerStopPrecondition({ ...stopFixture().input, [key]: () => Effect.interrupt }),
      );
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    }
  }),
);
