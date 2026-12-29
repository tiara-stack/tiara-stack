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
