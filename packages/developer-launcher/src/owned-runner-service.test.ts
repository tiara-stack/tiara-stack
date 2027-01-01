import { expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { recheckRunnerService, observeRunnerSourceTarget } from "./owned-runner-service";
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

const physical = { ...registration, serviceAccountUid: "account", workloadUid: "workload" };
const resources = [
  { resource: physical.resource, providerResourceId: physical.providerResourceId },
];
const trusted = {
  ...plan,
  expected: physical,
  role: "ordinary-runner",
  checkout: "/fixture",
  resources,
} as const;
const sample = () => {
  const { attemptId, sourceRevision, serviceUid, ...common } = physical;
  return {
    attempt: {
      sessionId: physical.sessionId,
      generation: 3,
      attemptId,
      sourceRevision,
      checkout: trusted.checkout,
      state: "starting",
      resourceBindings: JSON.stringify(resources),
    },
    registration: { ...physical },
    receipt: {
      ...common,
      schemaVersion: 1,
      recordedByAttemptId: attemptId,
      recordedSourceRevision: sourceRevision,
      providerUid: serviceUid,
      servicePort: 34431,
      observedAt: 100,
    },
  };
};
class Reader {
  #samples: unknown[];
  #service = fixture();
  reads = 0;
  constructor(...samples: unknown[]) {
    this.#samples = samples;
  }
  current(session: string) {
    expect(session).toBe("session");
    this.reads++;
    return Effect.succeed(this.#samples.shift());
  }
  read(method: "GET", path: string) {
    return this.#service.read(method, path);
  }
  get service() {
    return this.#service;
  }
}
it.effect("returns only the dispatch destination for a stable complete attempt", () =>
  Effect.gen(function* () {
    for (const state of ["starting", "ready"]) {
      const row = sample();
      row.attempt.state = state;
      const reader = new Reader(row, row);
      const pins = structuredClone(trusted);
      const effect = observeRunnerSourceTarget(pins, reader);
      Object.assign(pins.expected, { serviceUid: "changed" });
      reader.current = () => Effect.die("replaced");
      reader.read = () => Effect.die("replaced");
      expect(yield* effect).toEqual({
        identity: { sessionId: "session", generation: 3, role: "ordinary-runner" },
        endpoint: "https://runner-session-g3.tiara-owned-preview-runners.svc.cluster.local:34431",
        attemptId: "attempt",
        providerResourceId: "resource",
        providerUid: "service",
        ownerDigest: physical.ownerTokenDigest,
        sourceSnapshotDigest: plan.sourceSnapshotDigest,
      });
      expect(reader.reads).toBe(2);
      expect(reader.service.calls).toHaveLength(4);
    }
  }),
);
it.effect("fails before GET for missing, incomplete or foreign ledger evidence", () =>
  Effect.gen(function* () {
    const original = sample();
    const denied = Effect.fnUntraced(function* (candidate: unknown) {
      const reader = new Reader(candidate, original);
      expect(yield* Effect.isFailure(observeRunnerSourceTarget(trusted, reader))).toBe(true);
      expect(reader.service.calls).toHaveLength(0);
    });
    for (const value of [undefined, null, {}, { ...original, extra: true }]) yield* denied(value);
    for (const part of ["attempt", "registration", "receipt"] as const) {
      for (const key of Object.keys(original[part])) {
        for (const value of [undefined, "foreign"]) {
          yield* denied({ ...original, [part]: { ...original[part], [key]: value } });
        }
      }
    }
    for (const key of ["serviceAccountUid", "workloadUid"]) {
      const pins = structuredClone(trusted);
      Reflect.deleteProperty(pins.expected, key);
      expect(
        yield* Effect.isFailure(observeRunnerSourceTarget(pins, new Reader(original, original))),
      ).toBe(true);
    }
    const foreign = structuredClone(original);
    Object.assign(foreign.registration, { oauthClientId: "other" });
    Object.assign(foreign.receipt, { oauthClientId: "other" });
    yield* denied(foreign);
  }),
);
it.effect("rechecks after Service verification and rejects rotation and mutable aliases", () =>
  Effect.gen(function* () {
    const successor = sample();
    Object.assign(successor.attempt, { attemptId: "next" });
    Object.assign(successor.registration, { attemptId: "next" });
    Object.assign(successor.receipt, { recordedByAttemptId: "next" });
    for (const next of [
      successor,
      undefined,
      { ...sample(), receipt: { ...sample().receipt, observedAt: 101 } },
    ]) {
      const reader = new Reader(sample(), next);
      expect(yield* Effect.isFailure(observeRunnerSourceTarget(trusted, reader))).toBe(true);
      expect(reader.service.calls).toHaveLength(4);
      expect(reader.reads).toBe(2);
    }
    const shared = sample();
    const f = fixture();
    const effect = observeRunnerSourceTarget(trusted, {
      current: () => Effect.succeed(shared),
      read: (method, path) =>
        f.read(method, path).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              shared.receipt.observedAt = 200;
            }),
          ),
        ),
    });
    expect(yield* Effect.isFailure(effect)).toBe(true);
    for (const change of [{ ports: [] }, { selector: {} }, { clusterIP: "None" }]) {
      const reader = new Reader(sample(), sample());
      reader.service.bodies[3] = { ...svc, spec: { ...svc.spec, ...change } };
      expect(yield* Effect.isFailure(observeRunnerSourceTarget(trusted, reader))).toBe(true);
    }
  }),
);
it.effect("bounds withheld ledger evidence and preserves interruption without retries", () =>
  Effect.gen(function* () {
    for (const failure of [
      Effect.fail(new Error("private-marker")),
      Effect.interrupt,
      Effect.never,
    ]) {
      let calls = 0;
      const f = fixture();
      const fiber = yield* Effect.forkChild(
        observeRunnerSourceTarget(trusted, {
          read: f.read,
          current: () => (++calls === 1 ? Effect.succeed(sample()) : failure),
        }),
      );
      yield* TestClock.adjust("15 seconds");
      const exit = yield* Fiber.await(fiber);
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(failure === Effect.interrupt);
        expect(Cause.pretty(exit.cause)).not.toContain("private-marker");
      }
      expect(calls).toBe(2);
      expect(f.calls).toHaveLength(4);
    }
  }),
);
