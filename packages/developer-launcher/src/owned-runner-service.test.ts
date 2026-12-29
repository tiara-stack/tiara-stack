import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { recheckRunnerService } from "./owned-runner-service";
import type { Read } from "./owned-runner-list";
const namespace = "tiara-owned-preview-runners";
const registration = {
  sessionId: "session",
  generation: 3,
  attemptId: "attempt",
  sourceRevision: "revision",
  resource: "workflow-execution",
  providerResourceId: "resource",
  namespace,
  namespaceUid: "ns",
  serviceName: "runner-session-g3",
  serviceUid: "service",
  ownerTokenDigest: "0".repeat(64),
  workloadManifestDigest: "a".repeat(64),
  credentialName: "workload-identity",
  serviceAccount: namespace + "/runner",
  oauthClientId: "client",
} as const;
const plan = {
  expected: registration,
  authorityId: "authority",
  runnerImageDigest: "sha256:" + "b".repeat(64),
  sourceSnapshotDigest: "c".repeat(64),
  groupDigest: "d".repeat(64),
  servicePort: 34431,
} as const;
const labels = {
  "app.kubernetes.io/managed-by": "tiara-stack-owned-workflow-provider",
  "tiara-stack.io/preview-session": "session",
  "tiara-stack.io/preview-generation": "3",
  "tiara-stack.io/preview-role": "sheet-workflows-runner",
  "tiara-stack.io/owned-workflow-attempt": "attempt",
  "tiara-stack.io/provider-resource-sha256": "hXelTGfF0Z-1txY5OCxbBGToTs11g3Ei88Gv2t77rvmwx",
  "tiara-stack.io/allocation-owner-sha256": "h" + "A".repeat(43) + "x",
  "tiara-stack.io/runner-service-account-sha256": "hPa38AuJxsUOe2KtzXxVAPQKp3yEMWMI2Bp8UTNSdyJcx",
  "tiara-stack.io/runner-oauth-client-sha256": "hlI_mA_YdwDa1xZbcCf484_PTDckPAkyF88gtssyrZ50x",
  "tiara-stack.io/runner-image-sha256": "b".repeat(32),
  "tiara-stack.io/source-snapshot-sha256": "c".repeat(32),
  "tiara-stack.io/workflow-group-sha256": "d".repeat(32),
  "tiara-stack.io/source-revision-sha256": "2b214ddf3326016519afcb268f63623b",
};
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
const annotations = {
  "tiara-stack.io/runner-manifest-sha256": "a".repeat(64),
  "tiara-stack.io/kubernetes-namespace-uid": "ns",
};
const port = { name: "runner-source", port: 34431, protocol: "TCP", targetPort: "runner-source" };
const svc = {
  apiVersion: "v1",
  kind: "Service",
  metadata: {
    name: "runner-session-g3",
    namespace,
    uid: "service",
    labels,
    annotations,
    resourceVersion: "opaque",
  },
  spec: {
    type: "ClusterIP",
    selector: labels,
    ports: [port],
    clusterIP: "10.0.0.1",
    clusterIPs: ["10.0.0.1"],
    ipFamilies: ["IPv4"],
    ipFamilyPolicy: "SingleStack",
    sessionAffinity: "None",
    internalTrafficPolicy: "Cluster",
  },
};
const fixture = () => {
  const calls: string[] = [];
  const bodies: unknown[] = structuredClone([ns, svc, ns, svc]);
  const read: Read = (method, path) =>
    Effect.sync(() => {
      const body = bodies[calls.length];
      calls.push(method + " " + path);
      return { status: 200, body };
    });
  return { calls, bodies, read };
};
it.effect("pins inputs before the first GET and derives only the cluster-local destination", () =>
  Effect.gen(function* () {
    const f = fixture();
    const pinned = structuredClone(plan);
    const candidate = structuredClone(registration);
    const before = structuredClone(f.bodies);
    const read: Read = (method, path) =>
      f.read(method, path).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            Object.assign(pinned.expected, { serviceName: "other" });
            Object.assign(candidate, { generation: 4 });
          }),
        ),
      );
    expect(yield* recheckRunnerService(read, pinned, candidate)).toEqual({
      servicePort: 34431,
      endpoint: "https://runner-session-g3.tiara-owned-preview-runners.svc.cluster.local:34431",
    });
    const base = "GET /api/v1/namespaces/" + namespace;
    const paths = [base, base + "/services/runner-session-g3"];
    expect(f.calls).toEqual([...paths, ...paths]);
    expect(f.bodies).toEqual(before);
  }),
);
it.effect("rejects a substituted registration or invalid plan before GET", () =>
  Effect.gen(function* () {
    const f = fixture();
    for (const key of Object.keys(registration)) {
      expect(
        yield* Effect.isFailure(
          recheckRunnerService(f.read, plan, { ...registration, [key]: "foreign" }),
        ),
        key,
      ).toBe(true);
    }
    for (const patch of [
      { sessionId: "../other" },
      { serviceName: "foreign" },
      { generation: 0 },
      { serviceAccount: "other/runner" },
      { serviceUid: "ns" },
      { endpoint: "https://other.invalid" },
    ]) {
      const expected = Object.assign({}, registration, patch);
      expect(
        yield* Effect.isFailure(recheckRunnerService(f.read, { ...plan, expected }, expected)),
      ).toBe(true);
    }
    expect(yield* Effect.isFailure(recheckRunnerService(f.read, plan, () => false))).toBe(true);
    expect(f.calls).toEqual([]);
  }),
);
const refuses = (index: number, body: unknown) =>
  Effect.gen(function* () {
    const f = fixture();
    f.bodies[index] = body;
    expect(yield* Effect.isFailure(recheckRunnerService(f.read, plan, registration))).toBe(true);
    expect(f.calls).toHaveLength(index + 1);
  });
it.effect("checks namespace and exact service ownership again before return", () =>
  Effect.gen(function* () {
    for (const i of [0, 2]) {
      for (const patch of [
        { uid: "other" },
        { name: "other" },
        { deletionTimestamp: "now" },
        { annotations: {} },
      ])
        yield* refuses(i, { ...ns, metadata: { ...ns.metadata, ...patch } });
    }
    for (const patch of [
      { uid: "other" },
      { namespace: "other" },
      { name: "foreign" },
      { deletionTimestamp: "now" },
      { ownerReferences: [{}] },
      { annotations: {} },
      { annotations: { ...annotations, "tiara-stack.io/runner-manifest-sha256": "b".repeat(64) } },
      { resourceVersion: "new" },
    ])
      yield* refuses(3, { ...svc, metadata: { ...svc.metadata, ...patch } });
    for (const key of Object.keys(labels)) {
      const changed = { ...labels, [key]: "other" };
      yield* refuses(1, { ...svc, metadata: { ...svc.metadata, labels: changed } });
      yield* refuses(3, { ...svc, spec: { ...svc.spec, selector: changed } });
    }
  }),
);
it.effect("rejects unsafe routing, port ambiguity and destination changes", () =>
  Effect.gen(function* () {
    for (const patch of [
      { type: "ExternalName" },
      { type: "NodePort" },
      { clusterIP: "None" },
      ...["127.0.0.1", "0.0.0.0", "169.254.0.1", "224.0.0.1", "::1", "ff02::1"].map(
        (clusterIP) => ({
          clusterIP,
          clusterIPs: [clusterIP],
          ipFamilies: [clusterIP.includes(":") ? "IPv6" : "IPv4"],
        }),
      ),
      { clusterIP: undefined },
      { clusterIPs: ["10.0.0.2"] },
      { clusterIP: "10.0.0.2", clusterIPs: ["10.0.0.2"] },
      { externalIPs: ["10.0.0.2"] },
      { externalName: "other.invalid" },
      { ports: [] },
      { ports: [port, port] },
      ...[{ name: "x" }, { protocol: "UDP" }, { port: 443 }, { targetPort: 34431 }].map((x) => ({
        ports: [{ ...port, ...x }],
      })),
    ])
      yield* refuses(3, { ...svc, spec: { ...svc.spec, ...patch } });
  }),
);
it.effect("bounds reads and keeps raw failures private without swallowing interruption", () =>
  Effect.gen(function* () {
    const check = (read: Read) => recheckRunnerService(read, plan, registration);
    yield* refuses(1, null);
    for (const read of [
      () => Effect.fail(new Error("private-marker")),
      () => Effect.succeed({ status: 404, body: "private-marker" }),
    ]) {
      const error = yield* Effect.flip(check(read));
      expect(Cause.pretty(Cause.fail(error))).not.toContain("private-marker");
    }
    const stalled = yield* Effect.forkChild(Effect.flip(check(() => Effect.never)));
    yield* TestClock.adjust("5 seconds");
    expect((yield* Fiber.join(stalled)).reason).toBe("timeout");
    const exit = yield* Effect.exit(check(() => Effect.interrupt));
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  }),
);
