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
