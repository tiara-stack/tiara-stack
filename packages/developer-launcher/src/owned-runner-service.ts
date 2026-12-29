import { OwnedWorkflowProviderResourceBindingsSchema } from "./owned-workflow-provider-evidence";
import { createHash } from "node:crypto";
import { isIP, BlockList } from "node:net";
import { isDeepStrictEqual as same } from "node:util";
import { Effect, Schema } from "effect";
import { protectedRunnerNamespace as namespace } from "./owned-runner-hpa-admission";
import { get, type Read } from "./owned-runner-list";
import { serviceSpec, verifyNamespace } from "./owned-runner-deployment";

const token = Schema.String.check(Schema.isPattern(/^\S+$/));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const dns = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/));
const registration = Schema.Struct({
  sessionId: dns,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: dns,
  sourceRevision: token,
  resource: Schema.Literal("workflow-execution"),
  providerResourceId: token,
  namespace: Schema.Literal(namespace),
  namespaceUid: token,
  serviceName: dns,
  serviceUid: token,
  workloadManifestDigest: digest,
  ownerTokenDigest: digest,
  credentialName: Schema.Literal("workload-identity"),
  serviceAccount: token,
  oauthClientId: token,
  serviceAccountUid: Schema.optionalKey(token),
  workloadUid: Schema.optionalKey(token),
});
const plan = Schema.Struct({
  expected: registration,
  authorityId: token,
  runnerImageDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  sourceSnapshotDigest: digest,
  groupDigest: digest,
  servicePort: Schema.Literal(34431),
});
type Plan = typeof plan.Type;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const label = (hex: string) => "h" + Buffer.from(hex, "hex").toString("base64url") + "x";
const ownerLabels = (p: Plan) => {
  const r = p.expected;
  return {
    "app.kubernetes.io/managed-by": "tiara-stack-owned-workflow-provider",
    "tiara-stack.io/preview-session": r.sessionId,
    "tiara-stack.io/preview-generation": String(r.generation),
    "tiara-stack.io/preview-role": "sheet-workflows-runner",
    "tiara-stack.io/owned-workflow-attempt": r.attemptId,
    "tiara-stack.io/provider-resource-sha256": label(hash(r.providerResourceId)),
    "tiara-stack.io/allocation-owner-sha256": label(r.ownerTokenDigest),
    "tiara-stack.io/runner-service-account-sha256": label(hash(r.serviceAccount)),
    "tiara-stack.io/runner-oauth-client-sha256": label(hash(r.oauthClientId)),
    "tiara-stack.io/runner-image-sha256": p.runnerImageDigest.slice(7, 39),
    "tiara-stack.io/source-snapshot-sha256": p.sourceSnapshotDigest.slice(0, 32),
    "tiara-stack.io/workflow-group-sha256": p.groupDigest.slice(0, 32),
    "tiara-stack.io/source-revision-sha256": hash(r.sourceRevision).slice(0, 32),
  };
};
const service = Schema.Struct({
  kind: Schema.Literal("Service"),
  apiVersion: Schema.Literal("v1"),
  metadata: Schema.Struct({
    name: dns,
    namespace: Schema.Literal(namespace),
    uid: token,
    resourceVersion: token,
    ownerReferences: Schema.optionalKey(Schema.Tuple([])),
    deletionTimestamp: Schema.optionalKey(Schema.Null),
    labels: Schema.Record(token, Schema.String),
    annotations: Schema.Record(token, Schema.String),
  }),
  spec: Schema.Record(Schema.String, Schema.Unknown),
});
class Unproved extends Schema.TaggedErrorClass<Unproved>()("RunnerServiceUnproved", {
  reason: Schema.Literals(["binding", "namespace", "service", "changed", "timeout"]),
}) {}
const failure = (reason: Unproved["reason"]) => new Unproved({ reason });
const validBinding = (p: Plan) => {
  const r = p.expected;
  const ids = [r.namespaceUid, r.serviceUid, r.serviceAccountUid, r.workloadUid].filter(
    (v) => v !== undefined,
  );
  const [scope, account, ...extra] = r.serviceAccount.split("/");
  return [
    r.serviceName === `runner-${r.sessionId}-g${r.generation}`,
    scope === namespace,
    Schema.is(dns)(account),
    extra.length === 0,
    new Set(ids).size === ids.length,
  ].every(Boolean);
};
const matches = (p: Plan, s: typeof service.Type) => {
  const r = p.expected;
  const labels = ownerLabels(p);
  const notes = {
    "tiara-stack.io/runner-manifest-sha256": r.workloadManifestDigest,
    "tiara-stack.io/kubernetes-namespace-uid": r.namespaceUid,
  };
  const ports = [
    { name: "runner-source", protocol: "TCP", port: p.servicePort, targetPort: "runner-source" },
  ];
  return [
    s.metadata.uid === r.serviceUid,
    s.metadata.name === r.serviceName,
    same(s.metadata.labels, labels),
    same(s.metadata.annotations, notes),
    same(serviceSpec(s.spec), { type: "ClusterIP", selector: labels, ports }),
  ].every(Boolean);
};
// ClusterIPs must be unicast addresses. The authenticated cluster remains
// responsible for proving that the address belongs to its Service CIDR.
const excluded = new BlockList();
excluded.addSubnet("0.0.0.0", 8);
excluded.addSubnet("127.0.0.0", 8);
excluded.addSubnet("169.254.0.0", 16);
excluded.addSubnet("224.0.0.0", 3);
excluded.addAddress("::", "ipv6");
excluded.addAddress("::1", "ipv6");
excluded.addSubnet("fe80::", 10, "ipv6");
excluded.addSubnet("ff00::", 8, "ipv6");
const unicast = (ip: unknown) => {
  if (typeof ip !== "string" || ip.includes("%")) return false;
  const family = isIP(ip);
  return family !== 0 && !excluded.check(ip, family === 4 ? "ipv4" : "ipv6");
};
const observe = (read: Read, p: Plan) =>
  Effect.gen(function* () {
    const r = p.expected;
    yield* verifyNamespace(read, { namespaceUid: r.namespaceUid, authorityId: p.authorityId }).pipe(
      Effect.mapError(() => failure("namespace")),
    );
    const raw = yield* get(
      read,
      "/api/v1/namespaces/" + namespace + "/services/" + r.serviceName,
    ).pipe(Effect.mapError(() => failure("service")));
    const s = yield* Schema.decodeUnknownEffect(service)(raw).pipe(
      Effect.mapError(() => failure("service")),
    );
    const ip = s.spec.clusterIP;
    if (!unicast(ip) || !matches(p, s)) return yield* Effect.fail(failure("service"));
    return { ip, version: s.metadata.resourceVersion };
  }).pipe(
    Effect.timeoutOrElse({ duration: "5 seconds", orElse: () => Effect.fail(failure("timeout")) }),
  );
const safeCopy = <A>(value: A) => {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
};
// A trusted host must supply the plan independently of the registration and
// authenticate the reader. Two samples cannot establish routing or future authority.
export const recheckRunnerService = (read: Read, trusted: Plan, candidate: unknown) => {
  const pinned = safeCopy({ trusted, candidate });
  return Effect.gen(function* () {
    if (!pinned) return yield* Effect.fail(failure("binding"));
    const p = yield* Schema.decodeUnknownEffect(plan)(pinned.trusted, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => failure("binding")));
    if (!validBinding(p) || !same(p.expected, pinned.candidate))
      return yield* Effect.fail(failure("binding"));
    const initial = yield* observe(read, p);
    const current = yield* observe(read, p);
    if (!same(initial, current)) return yield* Effect.fail(failure("changed"));
    return {
      servicePort: p.servicePort,
      endpoint: `https://${p.expected.serviceName}.${namespace}.svc.cluster.local:${p.servicePort}`,
    };
  });
};

// Unlike a Service-only recheck, a source destination needs every physical pin.
const targetPlan = Schema.Struct({
  ...plan.fields,
  expected: Schema.Struct({ ...registration.fields, serviceAccountUid: token, workloadUid: token }),
  role: Schema.Literal("ordinary-runner"),
  checkout: Schema.NonEmptyString.check(Schema.isTrimmed()),
  resources: OwnedWorkflowProviderResourceBindingsSchema,
});
const strict = { onExcessProperty: "error" } as const;
type TargetPlan = typeof targetPlan.Type;
type Reader = {
  current: (sessionId: string) => Effect.Effect<unknown, Error>;
  read: Read;
};

const snapshotFor = (p: TargetPlan) => {
  const { attemptId, sourceRevision, serviceUid, ...common } = p.expected;
  const resources = p.resources.map(({ resource, providerResourceId }) => ({
    resource,
    providerResourceId,
  }));
  const names = new Set(resources.map((x) => x.resource));
  const ids = resources.flatMap((x) =>
    x.providerResourceId === null ? [] : [x.providerResourceId],
  );
  if (
    names.size !== resources.length ||
    new Set(ids).size !== ids.length ||
    !resources.some(
      (x) => x.resource === common.resource && x.providerResourceId === common.providerResourceId,
    )
  )
    return undefined;
  resources.sort((a, b) => (a.resource < b.resource ? -1 : 1));
  return {
    attempt: {
      sessionId: common.sessionId,
      generation: common.generation,
      attemptId,
      sourceRevision,
      checkout: p.checkout,
      resourceBindings: JSON.stringify(resources),
    },
    registration: p.expected,
    receipt: {
      schemaVersion: 1,
      ...common,
      recordedByAttemptId: attemptId,
      recordedSourceRevision: sourceRevision,
      providerUid: serviceUid,
      servicePort: p.servicePort,
    },
  };
};
const recordSchema = Schema.Record(Schema.String, Schema.Unknown);
const ledgerShape = Schema.Struct({
  attempt: recordSchema,
  registration: recordSchema,
  receipt: recordSchema,
});
const sampleLedger = Effect.fnUntraced(function* (
  current: Reader["current"],
  expected: NonNullable<ReturnType<typeof snapshotFor>>,
) {
  const raw = yield* Schema.decodeUnknownEffect(ledgerShape)(
    safeCopy(yield* current(expected.attempt.sessionId)),
    strict,
  );
  const { state, ...attempt } = raw.attempt;
  const { observedAt, ...receipt } = raw.receipt;
  if (
    (state !== "starting" && state !== "ready") ||
    !Schema.is(Schema.Int.check(Schema.isGreaterThan(0)))(observedAt) ||
    !same({ attempt, registration: raw.registration, receipt }, expected)
  )
    return yield* Effect.fail(failure("binding"));
  return raw;
});

// The host supplies independent authenticated pins and coherent, current
// ledger samples, including the latest attempt and its own registration and
// receipt. Sequential reads cannot rule out ABA or authorize a later send.
export const observeRunnerSourceTarget = (trusted: TargetPlan, reader: Reader) => {
  const pinned = safeCopy(trusted);
  const current = reader.current.bind(reader);
  const read = reader.read.bind(reader);
  return Effect.gen(function* () {
    const p = yield* Schema.decodeUnknownEffect(targetPlan)(pinned, strict);
    const {
      role,
      expected: registrationPin,
      authorityId,
      runnerImageDigest,
      sourceSnapshotDigest,
      groupDigest,
      servicePort,
    } = p;
    const servicePlan = {
      expected: registrationPin,
      authorityId,
      runnerImageDigest,
      sourceSnapshotDigest,
      groupDigest,
      servicePort,
    };
    const expected = snapshotFor(p);
    if (!expected || !validBinding(p)) return yield* Effect.fail(failure("binding"));
    const before = yield* sampleLedger(current, expected);
    const { endpoint } = yield* recheckRunnerService(read, servicePlan, before.registration);
    const after = yield* sampleLedger(current, expected);
    if (!same(before, after)) return yield* Effect.fail(failure("changed"));
    const { sessionId, generation, attemptId, providerResourceId, serviceUid, ownerTokenDigest } =
      p.expected;
    return {
      identity: { sessionId, generation, role },
      endpoint,
      attemptId,
      providerResourceId,
      providerUid: serviceUid,
      ownerDigest: ownerTokenDigest,
      sourceSnapshotDigest: p.sourceSnapshotDigest,
    };
  }).pipe(
    Effect.timeout("15 seconds"),
    Effect.mapError(() => failure("binding")),
  );
};
