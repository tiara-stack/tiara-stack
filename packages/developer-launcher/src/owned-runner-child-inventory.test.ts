import { expect, it } from "@effect/vitest";
import { Cause, Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { readRunnerStopSnapshot } from "./owned-runner-child-inventory";
import { protectedRunnerNamespace as namespace } from "./owned-runner-hpa-admission";
const labels = { runner: "ours", attempt: "current" };
const target = {
  namespace,
  namespaceUid: "ns",
  serviceUid: "svc",
  deploymentUid: "dep",
  deploymentName: "runner",
  deploymentResourceVersion: "rv",
  deploymentGeneration: 3,
  observedGeneration: 2,
  desiredReplicas: 1,
  replicas: 1,
  updatedReplicas: 1,
  readyReplicas: 0,
  availableReplicas: 0,
  manifestDigest: "a".repeat(64),
  labels,
} as const;
const owner = (kind: string, name: string, uid: string) => ({
  apiVersion: "apps/v1",
  kind,
  name,
  uid,
  controller: true,
});
const meta = (uid: string) => ({
  uid,
  name: "name-" + uid,
  namespace,
  resourceVersion: "rv-" + uid,
  labels,
});
const rs = (uid: string) => ({
  kind: "ReplicaSet",
  apiVersion: "apps/v1",
  metadata: { ...meta(uid), ownerReferences: [owner("Deployment", "runner", "dep")] },
  spec: { replicas: 1 },
  status: { replicas: 1 },
});
const pod = (uid: string, parent: string) => ({
  kind: "Pod",
  apiVersion: "v1",
  metadata: { ...meta(uid), ownerReferences: [owner("ReplicaSet", "name-" + parent, parent)] },
  status: { phase: "Running" },
});
const hpa = (uid: string, name: string) => ({
  kind: "HorizontalPodAutoscaler",
  apiVersion: "autoscaling/v2",
  metadata: meta(uid),
  spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name } },
});
const page = (index: number, items: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  apiVersion: ["apps/v1", "v1", "autoscaling/v2"][index],
  kind: ["ReplicaSetList", "PodList", "HorizontalPodAutoscalerList"][index],
  metadata: { resourceVersion: "list-" + index, ...extra },
  items,
});
const observe = (
  pages: unknown[],
  bound: Parameters<typeof readRunnerStopSnapshot>[1] = target,
) => {
  let index = 0;
  return readRunnerStopSnapshot(
    (method, path) => {
      expect(method).toBe("GET");
      expect(path).toContain("/namespaces/" + namespace + "/");
      return Effect.succeed({ status: 200, body: pages[index++] });
    },
    bound,
    () => 123,
  );
};
it.effect("binds both edges across pages and separates matching and namespace HPAs", () =>
  Effect.gen(function* () {
    const paths: string[] = [];
    const pages = [
      page(0, [rs("b")], { continue: "n/+", remainingItemCount: 1 }),
      page(0, [rs("a")]),
      page(1, [pod("y", "a")], { continue: "n/+" }),
      page(1, [{ ...pod("x", "b"), status: { phase: "Succeeded" } }]),
      page(2, [hpa("h", "other")], { continue: "n/+" }),
      page(2, [hpa("i", "runner")]),
    ];
    const result = yield* readRunnerStopSnapshot(
      (method, path) => {
        expect(method).toBe("GET");
        return Effect.succeed({ status: 200, body: pages[paths.push(path) - 1] });
      },
      target,
      () => 123,
    );
    expect(paths).toEqual(
      [
        "/apis/apps/v1/namespaces/" + namespace + "/replicasets",
        "/api/v1/namespaces/" + namespace + "/pods",
        "/apis/autoscaling/v2/namespaces/" + namespace + "/horizontalpodautoscalers",
      ].flatMap((p) => [p + "?limit=500", p + "?limit=500&continue=n%2F%2B"]),
    );
    expect(result).toMatchObject({
      ...target,
      completeEnumeration: true,
      observedAt: 123,
      foreignControllerCount: 0,
      matchingHpaCount: 1,
      namespaceHpaCount: 2,
      replicaSetListResourceVersion: "list-0",
      podListResourceVersion: "list-1",
      hpaListResourceVersion: "list-2",
      replicaSets: [{ uid: "a", resourceVersion: "rv-a", replicas: 1 }, { uid: "b" }],
      pods: [
        { uid: "x", replicaSetUid: "b", terminal: true },
        { uid: "y", replicaSetUid: "a", terminal: false },
      ],
    });
  }),
);
it.effect("separates empty and unrelated lists from ownership conflicts", () =>
  Effect.gen(function* () {
    const unrelated = {
      ...meta("other"),
      labels: { runner: "another" },
      ownerReferences: [owner("Deployment", "another", "foreign")],
    };
    for (const items of [[], [{ ...rs("other"), metadata: unrelated }]]) {
      const result = yield* observe([page(0, items), page(1), page(2)]);
      expect(result).toMatchObject({
        completeEnumeration: true,
        replicaSets: [],
        pods: [],
        namespaceHpaCount: 0,
      });
    }
  }),
);
for (const edge of ["Deployment", "ReplicaSet"] as const) {
  it.effect("refuses drift and ambiguous control on " + edge, () =>
    Effect.gen(function* () {
      const item = edge === "Deployment" ? rs("a") : pod("p", "a");
      const ref = item.metadata.ownerReferences[0]!;
      for (const change of [
        { labels: {} },
        { ownerReferences: [] },
        { ownerReferences: [ref, ref] },
        { ownerReferences: [{ ...ref, controller: false }] },
        { ownerReferences: [{ ...ref, uid: "stale" }] },
        { ownerReferences: [{ ...ref, uid: "stale" }], labels: {} },
        { ownerReferences: [{ ...ref, name: "reused" }] },
        { ownerReferences: [{ ...ref, apiVersion: "other" }] },
        { ownerReferences: [{ ...ref, kind: "Job" }] },
      ]) {
        const drift = { ...item, metadata: { ...item.metadata, ...change } };
        const result = yield* observe([
          page(0, [edge === "Deployment" ? drift : rs("a")]),
          page(1, edge === "ReplicaSet" ? [drift] : []),
          page(2),
        ]);
        expect(result.completeEnumeration).toBe(false);
        expect(result.foreignControllerCount).toBe(1);
      }
    }),
  );
}
it.effect("holds missing replica counts and unknown pod phases", () =>
  Effect.gen(function* () {
    for (const status of [{}, { replicas: -1 }, { replicas: 1, terminatingReplicas: null }]) {
      expect(
        (yield* observe([page(0, [{ ...rs("a"), status }]), page(1), page(2)])).completeEnumeration,
      ).toBe(false);
    }
    for (const phase of ["Unknown", "future", undefined]) {
      expect(
        (yield* observe([
          page(0, [rs("a")]),
          page(1, [{ ...pod("p", "a"), status: { phase } }]),
          page(2),
        ])).completeEnumeration,
      ).toBe(false);
    }
  }),
);
it.effect("rejects malformed identities, duplicates and inconsistent page evidence", () =>
  Effect.gen(function* () {
    const set = rs("a");
    for (const first of [
      null,
      { ...page(0), kind: "PodList" },
      page(0, [set, set]),
      page(0, [set, { ...rs("b"), metadata: { ...meta("b"), name: set.metadata.name } }]),
      page(0, [{ ...set, kind: "Job" }]),
      page(0, [{ ...set, metadata: { ...set.metadata, namespace: "other" } }]),
      page(0, [{ ...set, metadata: { ...set.metadata, resourceVersion: "" } }]),
      page(0, [], { remainingItemCount: 1 }),
    ])
      expect(yield* Effect.isFailure(observe([first, page(1), page(2)]))).toBe(true);
    for (const last of [
      page(2, [{}]),
      page(2, [hpa("h", "runner"), hpa("h", "runner")]),
      page(2, [], { continue: "loop" }),
      page(2, [], { resourceVersion: "changed" }),
    ])
      expect(
        yield* Effect.isFailure(
          observe([page(0), page(1), page(2, [], { continue: "loop" }), last]),
        ),
      ).toBe(true);
    expect(
      yield* Effect.isFailure(observe([page(0), page(1), page(2)], { ...target, labels: {} })),
    ).toBe(true);
  }),
);
it.effect("bounds page count and each read and preserves interruption", () =>
  Effect.gen(function* () {
    let calls = 0;
    const loop = readRunnerStopSnapshot(
      () => Effect.succeed({ status: 200, body: page(0, [], { continue: String(++calls) }) }),
      target,
      () => 123,
    );
    expect(yield* Effect.isFailure(loop)).toBe(true);
    expect(calls).toBe(20);
    const stalled = yield* Effect.forkChild(
      readRunnerStopSnapshot(
        () => Effect.never,
        target,
        () => 123,
      ),
    );
    yield* TestClock.adjust(Duration.seconds(30));
    expect((yield* Fiber.await(stalled))._tag).toBe("Failure");
    const exit = yield* Effect.exit(
      readRunnerStopSnapshot(
        () => Effect.interrupt,
        target,
        () => 123,
      ),
    );
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    for (const status of [403, 410, 500])
      expect(
        yield* Effect.isFailure(
          readRunnerStopSnapshot(
            () => Effect.succeed({ status, body: page(0) }),
            target,
            () => 123,
          ),
        ),
      ).toBe(true);
  }),
);

it.effect("inherits omitted list item types across pages without changing the wire data", () =>
  Effect.gen(function* () {
    const sets = [rs("b"), rs("a")];
    const pods = [pod("y", "a"), pod("x", "b")];
    const autoscalers = [hpa("other", "foreign"), hpa("match", "runner")];
    const typed = yield* observe([page(0, sets), page(1, pods), page(2, autoscalers)]);
    for (const explicit of [{}, { kind: true }, { apiVersion: true }]) {
      const pages = [sets, pods, autoscalers].flatMap((items, index) => {
        const [first, second] = items;
        const { kind, apiVersion, ...fields } = second!;
        const item = Object.freeze({
          ...fields,
          ...(explicit.kind ? { kind } : {}),
          ...(explicit.apiVersion ? { apiVersion } : {}),
        });
        return [page(index, [first], { continue: "next" }), page(index, [item])];
      });
      const original = structuredClone(pages);
      expect(yield* observe(pages)).toEqual(typed);
      expect(pages).toEqual(original);
    }
    expect(typed).toMatchObject({
      completeEnumeration: true,
      matchingHpaCount: 1,
      namespaceHpaCount: 2,
    });
  }),
);
it.effect("never repairs contradictory item types or missing nested ownership", () =>
  Effect.gen(function* () {
    const set = rs("a");
    const items = [set, pod("p", "a"), hpa("h", "runner")];
    for (const [index, item] of items.entries()) {
      const pages = items.map((entry, i) => page(i, [entry]));
      for (const value of [null, "", "wrong", undefined]) {
        for (const field of ["kind", "apiVersion"]) {
          pages[index] = page(index, [{ ...item, [field]: value }]);
          expect(yield* Effect.isFailure(observe(pages))).toBe(true);
        }
      }
      for (const value of [null, [], 42, {}]) {
        pages[index] = page(index, [value]);
        expect(yield* Effect.isFailure(observe(pages))).toBe(true);
      }
      for (const field of ["kind", "apiVersion"]) {
        pages[index] = { ...page(index, [item]), [field]: "wrong" };
        expect(yield* Effect.isFailure(observe(pages))).toBe(true);
      }
    }
    const incomplete = {
      metadata: {
        ...set.metadata,
        ownerReferences: [{ name: "runner", uid: "dep", controller: true }],
      },
      spec: set.spec,
      status: set.status,
    };
    expect(yield* Effect.isFailure(observe([page(0, [incomplete]), page(1), page(2)]))).toBe(true);
    const missingTarget = { metadata: meta("h"), spec: { scaleTargetRef: { name: "runner" } } };
    expect(yield* Effect.isFailure(observe([page(0), page(1), page(2, [missingTarget])]))).toBe(
      true,
    );
  }),
);
