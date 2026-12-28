import { TestClock } from "effect/testing";
import { Cause, Effect, Duration, Fiber } from "effect";
import { runnerAutoscalingBlockReason } from "./owned-runner-autoscaling";
import { describe, expect, it } from "@effect/vitest";
import {
  ownedRunnerHpaAdmissionBindingName,
  ownedRunnerHpaAdmissionBlockReason,
  ownedRunnerHpaAdmissionContractAnnotation,
  ownedRunnerHpaAdmissionPolicyName,
  ownedRunnerHpaProtectedNamespaceNameAnnotation,
  ownedRunnerHpaProtectedNamespaceUidAnnotation,
} from "./owned-runner-hpa-admission";

const namespaceName = "tiara-owned-preview-runners";
const namespaceUid = "namespace-uid-fixture";

const namespaceObject = {
  apiVersion: "v1",
  kind: "Namespace",
  metadata: {
    name: namespaceName,
    uid: namespaceUid,
    resourceVersion: "namespace-rv-1",
    labels: { "kubernetes.io/metadata.name": namespaceName },
  },
};

const annotations = {
  [ownedRunnerHpaAdmissionContractAnnotation]: "deny-hpa-v1",
  [ownedRunnerHpaProtectedNamespaceNameAnnotation]: namespaceName,
  [ownedRunnerHpaProtectedNamespaceUidAnnotation]: namespaceUid,
};

const policy = {
  status: { observedGeneration: 1, typeChecking: {} },
  apiVersion: "admissionregistration.k8s.io/v1",
  kind: "ValidatingAdmissionPolicy",
  metadata: {
    name: ownedRunnerHpaAdmissionPolicyName,
    uid: "policy-uid-1",
    resourceVersion: "policy-rv-1",
    generation: 1,
    annotations,
  },
  spec: {
    failurePolicy: "Fail",
    matchConstraints: {
      matchPolicy: "Equivalent",
      resourceRules: [
        {
          operations: ["CREATE", "UPDATE"],
          apiGroups: ["autoscaling"],
          apiVersions: ["v1", "v2"],
          resources: ["horizontalpodautoscalers"],
          scope: "Namespaced",
        },
      ],
    },
    validations: [
      {
        expression: "false",
        message: "HorizontalPodAutoscaler objects are denied in protected runner namespaces",
        reason: "Forbidden",
      },
    ],
  },
};

const binding = {
  apiVersion: "admissionregistration.k8s.io/v1",
  kind: "ValidatingAdmissionPolicyBinding",
  metadata: {
    name: ownedRunnerHpaAdmissionBindingName,
    uid: "binding-uid-1",
    resourceVersion: "binding-rv-1",
    generation: 1,
    annotations,
  },
  spec: {
    policyName: ownedRunnerHpaAdmissionPolicyName,
    validationActions: ["Deny"],
    matchResources: {
      namespaceSelector: {
        matchLabels: { "kubernetes.io/metadata.name": namespaceName },
      },
    },
  },
};

const validEvidence = () => ({
  namespaceObject,
  policy,
  binding,
  namespace: namespaceName,
  namespaceUid,
});

describe("owned runner HPA admission evidence", () => {
  it("accepts the exact fail-closed policy and binding for the pinned namespace identity", () => {
    expect(ownedRunnerHpaAdmissionBlockReason(validEvidence())).toBeUndefined();
  });

  it("accepts API-defaulted empty selectors without relaxing non-empty selectors", () => {
    const policyWithDefaultedSelectors = {
      ...policy,
      spec: {
        ...policy.spec,
        matchConstraints: {
          ...policy.spec.matchConstraints,
          namespaceSelector: {},
          objectSelector: {},
        },
      },
    };
    const bindingWithDefaultedObjectSelector = {
      ...binding,
      spec: {
        ...binding.spec,
        matchResources: {
          ...binding.spec.matchResources,
          objectSelector: {},
        },
      },
    };

    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: policyWithDefaultedSelectors,
      }),
    ).toBeUndefined();
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        binding: bindingWithDefaultedObjectSelector,
      }),
    ).toBeUndefined();
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: policyWithDefaultedSelectors,
        binding: bindingWithDefaultedObjectSelector,
      }),
    ).toBeUndefined();

    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: {
          ...policyWithDefaultedSelectors,
          spec: {
            ...policyWithDefaultedSelectors.spec,
            matchConstraints: {
              ...policyWithDefaultedSelectors.spec.matchConstraints,
              namespaceSelector: { matchLabels: { environment: "other" } },
            },
          },
        },
      }),
    ).toBe("runner-hpa-admission-policy-mismatch");
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: {
          ...policyWithDefaultedSelectors,
          spec: {
            ...policyWithDefaultedSelectors.spec,
            matchConstraints: {
              ...policyWithDefaultedSelectors.spec.matchConstraints,
              objectSelector: { matchLabels: { environment: "other" } },
            },
          },
        },
      }),
    ).toBe("runner-hpa-admission-policy-mismatch");
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        binding: {
          ...bindingWithDefaultedObjectSelector,
          spec: {
            ...bindingWithDefaultedObjectSelector.spec,
            matchResources: {
              ...bindingWithDefaultedObjectSelector.spec.matchResources,
              objectSelector: { matchLabels: { environment: "other" } },
            },
          },
        },
      }),
    ).toBe("runner-hpa-admission-binding-mismatch");
  });

  it("rejects a missing, replaced, or mislabeled namespace identity", () => {
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        namespaceObject: {
          ...namespaceObject,
          metadata: { ...namespaceObject.metadata, uid: "replacement-uid" },
        },
      }),
    ).toBe("runner-hpa-protected-namespace-identity-mismatch");
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        namespaceObject: {
          ...namespaceObject,
          metadata: { ...namespaceObject.metadata, labels: {} },
        },
      }),
    ).toBe("runner-hpa-protected-namespace-identity-mismatch");
  });

  it("rejects an absent, fail-open, or incomplete served-version policy", () => {
    expect(ownedRunnerHpaAdmissionBlockReason({ ...validEvidence(), policy: undefined })).toBe(
      "runner-hpa-admission-policy-mismatch",
    );
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: {
          ...policy,
          spec: { ...policy.spec, failurePolicy: "Ignore" },
        },
      }),
    ).toBe("runner-hpa-admission-policy-mismatch");
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: {
          ...policy,
          spec: {
            ...policy.spec,
            matchConstraints: {
              ...policy.spec.matchConstraints,
              resourceRules: [
                {
                  ...policy.spec.matchConstraints.resourceRules[0],
                  apiVersions: ["v2"],
                },
              ],
            },
          },
        },
      }),
    ).toBe("runner-hpa-admission-policy-mismatch");
  });

  it("rejects a binding without Deny or exact namespace name and UID annotations", () => {
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        binding: { ...binding, spec: { ...binding.spec, validationActions: ["Audit"] } },
      }),
    ).toBe("runner-hpa-admission-binding-mismatch");
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        binding: {
          ...binding,
          metadata: {
            ...binding.metadata,
            annotations: { ...annotations, [ownedRunnerHpaProtectedNamespaceUidAnnotation]: "old" },
          },
        },
      }),
    ).toBe("runner-hpa-admission-binding-mismatch");
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        binding: {
          ...binding,
          spec: {
            ...binding.spec,
            matchResources: {
              namespaceSelector: {
                matchLabels: { "kubernetes.io/metadata.name": "tiara-stack-dev" },
              },
            },
          },
        },
      }),
    ).toBe("runner-hpa-admission-binding-mismatch");
  });
});

const paths = [
  "/api/v1/namespaces/" + namespaceName,
  "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/tiara-owned-runner-hpa-deny",
  "/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/tiara-owned-runner-hpa-deny-binding",
  "/apis/autoscaling/v2/namespaces/" + namespaceName + "/horizontalpodautoscalers?limit=500",
];
const page = (metadata: Record<string, unknown> = {}, items: unknown[] = []) => ({
  apiVersion: "autoscaling/v2",
  kind: "HorizontalPodAutoscalerList",
  metadata: { resourceVersion: "42", ...metadata },
  items,
});
const autoscaler = {
  apiVersion: "autoscaling/v2",
  kind: "HorizontalPodAutoscaler",
  metadata: { namespace: namespaceName },
  spec: { scaleTargetRef: { apiVersion: "apps/v1", kind: "Deployment", name: "runner" } },
};
const check = (pages: unknown[], fault = -1, fail = false) => {
  const calls: string[] = [];
  const bodies = [namespaceObject, policy, binding, ...pages];
  const result = runnerAutoscalingBlockReason({
    namespace: namespaceName,
    namespaceUid,
    read: (method, path) =>
      Effect.suspend(() => {
        expect(method).toBe("GET");
        const index = calls.push(path) - 1;
        if (index === fault && fail) return Effect.fail(new Error("unavailable"));
        return Effect.succeed({ status: index === fault ? 403 : 200, body: bodies[index] });
      }),
  });
  return { result, calls };
};
it.effect("reads admission before fresh complete inventory on every invocation", () =>
  Effect.gen(function* () {
    const probe = check([
      page({ continue: "a+/=" }),
      page({ continue: "", remainingItemCount: 0 }),
    ]);
    expect(yield* probe.result).toBeUndefined();
    expect(probe.calls).toEqual([...paths, paths[3] + "&continue=a%2B%2F%3D"]);
    probe.calls.length = 0;
    expect(yield* probe.result).toBeUndefined();
    expect(probe.calls).toHaveLength(5);
  }),
);
it.effect("blocks a runner when an HPA appears during the policy read", () =>
  Effect.gen(function* () {
    const inventory: unknown[] = [];
    const result = yield* runnerAutoscalingBlockReason({
      namespace: namespaceName,
      namespaceUid,
      read: (_, path) => {
        if (path === paths[1]) inventory.push(autoscaler);
        const body = [namespaceObject, policy, binding, page({}, inventory)][paths.indexOf(path)];
        return Effect.succeed({ status: 200, body });
      },
    });
    expect(result).toBe("runner-autoscaler-present-before-scale");
  }),
);
it.effect("blocks foreign, ambiguous and late-page autoscalers", () =>
  Effect.gen(function* () {
    for (const name of ["runner", "unrelated"]) {
      const item = {
        ...autoscaler,
        spec: { scaleTargetRef: { ...autoscaler.spec.scaleTargetRef, name } },
      };
      expect(yield* check([page({ continue: "next" }), page({}, [item])]).result).toBe(
        "runner-autoscaler-present-before-scale",
      );
    }
    for (const item of [{}, null, { ...autoscaler, metadata: { namespace: "other" } }])
      expect(yield* check([page({}, [item])]).result).toBe(
        "runner-autoscaler-scope-ambiguous-before-scale",
      );
  }),
);
it.effect("refuses missing pages, inconsistent snapshots, malformed lists and loops", () =>
  Effect.gen(function* () {
    const next = page({ continue: "next" });
    for (const pages of [
      [null],
      [{ ...page(), items: null }],
      [{ ...page(), kind: "List" }],
      [page({ continue: null })],
      [page({ resourceVersion: "" })],
      [page({ remainingItemCount: 1 })],
      [next],
      [next, next],
      [next, page({ resourceVersion: "43" })],
    ]) {
      expect(yield* check(pages).result).toBe("runner-autoscaler-recheck-unavailable");
    }
    const probe = check(Array.from({ length: 21 }, (_, i) => page({ continue: String(i) })));
    expect(yield* probe.result).toBe("runner-autoscaler-recheck-unavailable");
    expect(probe.calls).toHaveLength(23);
  }),
);
it.effect("stops on failed status or transport and preserves interruption", () =>
  Effect.gen(function* () {
    for (const fail of [false, true])
      for (let index = 0; index < 5; index++) {
        const probe = check([page({ continue: "next" }), page()], index, fail);
        expect(yield* probe.result).toBe(
          index < 3
            ? "runner-hpa-admission-evidence-unavailable"
            : "runner-autoscaler-recheck-unavailable",
        );
        expect(probe.calls).toHaveLength(index + 1);
      }
    const exit = yield* Effect.exit(
      runnerAutoscalingBlockReason({
        namespace: namespaceName,
        namespaceUid,
        read: () => Effect.interrupt,
      }),
    );
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  }),
);
it("rejects stale policy status, deleted metadata and narrowed coverage", () => {
  const constraints = policy.spec.matchConstraints;
  const rule = constraints.resourceRules[0];
  for (const patch of [
    { status: undefined },
    { status: { ...policy.status, observedGeneration: 2 } },
    { status: { ...policy.status, typeChecking: { expressionWarnings: [{}] } } },
    { metadata: { ...policy.metadata, deletionTimestamp: "now" } },
    { metadata: { ...policy.metadata, resourceVersion: "" } },
  ])
    expect(
      ownedRunnerHpaAdmissionBlockReason({ ...validEvidence(), policy: { ...policy, ...patch } }),
    ).toBe("runner-hpa-admission-policy-mismatch");
  for (const patch of [
    { excludeResourceRules: [rule] },
    { resourceRules: [{ ...rule, resourceNames: ["one"] }] },
    { resourceRules: [{ ...rule, operations: ["CREATE"] }] },
  ])
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        policy: {
          ...policy,
          spec: { ...policy.spec, matchConstraints: { ...constraints, ...patch } },
        },
      }),
    ).toBe("runner-hpa-admission-policy-mismatch");
  for (const patch of [
    { resourceRules: [rule] },
    { excludeResourceRules: [rule] },
    { matchPolicy: "Exact" },
  ])
    expect(
      ownedRunnerHpaAdmissionBlockReason({
        ...validEvidence(),
        binding: {
          ...binding,
          spec: { ...binding.spec, matchResources: { ...binding.spec.matchResources, ...patch } },
        },
      }),
    ).toBe("runner-hpa-admission-binding-mismatch");
});

it.effect("does not list on admission drift and bounds a stalled list read", () =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const probe = (evidence: unknown) =>
      runnerAutoscalingBlockReason({
        namespace: namespaceName,
        namespaceUid,
        read: (_, path) => {
          calls.push(path);
          if (path === paths[3]) return Effect.never;
          return Effect.succeed({
            status: 200,
            body: [namespaceObject, evidence, binding][paths.indexOf(path)],
          });
        },
      });
    expect(yield* probe({ ...policy, status: undefined })).toBe(
      "runner-hpa-admission-policy-mismatch",
    );
    expect(calls).toEqual(paths.slice(0, 3));
    calls.length = 0;
    const fiber = yield* Effect.forkChild(probe(policy));
    yield* TestClock.adjust(Duration.seconds(30));
    expect(yield* Fiber.join(fiber)).toBe("runner-autoscaler-recheck-unavailable");
    expect(calls).toEqual(paths);
  }),
);

it.effect("blocks a type-omitted HPA as present on the first nonempty page", () =>
  Effect.gen(function* () {
    const { metadata, spec } = autoscaler;
    const item = Object.freeze({ metadata, spec });
    const probe = check([page({ continue: "next" }), page({ continue: "more" }, [item])]);
    expect(yield* probe.result).toBe("runner-autoscaler-present-before-scale");
    expect(probe.calls).toHaveLength(5);
    expect(item).not.toHaveProperty("kind");
    for (const invalid of [
      { ...item, kind: null },
      { ...item, apiVersion: "autoscaling/v1" },
      { ...item, kind: "" },
      { metadata, spec: { scaleTargetRef: { name: "runner" } } },
    ]) {
      expect(yield* check([page({}, [invalid])]).result).toBe(
        "runner-autoscaler-scope-ambiguous-before-scale",
      );
    }
  }),
);
