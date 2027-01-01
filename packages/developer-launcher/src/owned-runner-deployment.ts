import { isIP } from "node:net";
import { isDeepStrictEqual as same } from "node:util";
import { Cause, Effect, Redacted, Schema } from "effect";
import { readRunnerStopSnapshot } from "./owned-runner-child-inventory";
import { protectedRunnerNamespace as namespace } from "./owned-runner-hpa-admission";
import { get, type Read } from "./owned-runner-list";

const token = Schema.String.check(Schema.isPattern(/^\S+$/));
const labels = Schema.Record(token, token);
const annotations = Schema.Record(token, Schema.String);
const object = Schema.Record(Schema.String, Schema.Unknown);
const manifest = Schema.Struct({
  metadata: Schema.Struct({ labels, annotations }),
  spec: object,
});
const binding = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/)),
  authorityId: token,
  namespaceUid: token,
  serviceUid: token,
  deploymentUid: token,
  manifestDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  service: manifest,
  deployment: manifest,
  desiredReplicas: Schema.Literals([0, 1]),
});
const metadata = Schema.Struct({
  name: token,
  uid: token,
  resourceVersion: token,
  annotations,
  ownerReferences: Schema.optionalKey(Schema.Tuple([])),
  deletionTimestamp: Schema.optionalKey(Schema.Null),
});
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const status = Schema.Struct({
  observedGeneration: count,
  replicas: Schema.optionalKey(count),
  updatedReplicas: Schema.optionalKey(count),
  readyReplicas: Schema.optionalKey(count),
  availableReplicas: Schema.optionalKey(count),
  unavailableReplicas: Schema.optionalKey(count),
  terminatingReplicas: Schema.optionalKey(count),
});
const record = (value: unknown): Record<string, unknown> => (Schema.is(object)(value) ? value : {});
const defaults = (value: Record<string, unknown>, fields: Record<string, unknown>) => {
  for (const [key, field] of Object.entries(fields)) if (value[key] === field) delete value[key];
};
const deploymentSpec = (value: unknown) => {
  const spec = structuredClone(record(value));
  defaults(spec, { revisionHistoryLimit: 10, progressDeadlineSeconds: 600, paused: false });
  const template = record(spec.template);
  defaults(record(template.metadata), { creationTimestamp: null });
  const pod = record(template.spec);
  defaults(pod, {
    restartPolicy: "Always",
    dnsPolicy: "ClusterFirst",
    schedulerName: "default-scheduler",
    enableServiceLinks: true,
  });
  if (typeof pod.serviceAccountName === "string")
    defaults(pod, { serviceAccount: pod.serviceAccountName });
  if (Array.isArray(pod.containers))
    for (const item of pod.containers) {
      defaults(record(item), {
        terminationMessagePath: "/dev/termination-log",
        terminationMessagePolicy: "File",
      });
    }
  return spec;
};
export const serviceSpec = (value: unknown) => {
  const spec = structuredClone(record(value));
  defaults(spec, {
    sessionAffinity: "None",
    internalTrafficPolicy: "Cluster",
    ipFamilyPolicy: "SingleStack",
  });

  const ip = spec.clusterIP;
  if (typeof ip === "string" && isIP(ip)) {
    if (same(spec.clusterIPs, [ip])) delete spec.clusterIPs;
    if (same(spec.ipFamilies, ["IPv" + isIP(ip)])) delete spec.ipFamilies;
    delete spec.clusterIP;
  }
  return spec;
};
type Binding = typeof binding.Type;
const matches = (
  target: Binding,
  body: Record<string, unknown>,
  kind: "Deployment" | "Service",
) => {
  const deployment = kind === "Deployment";
  const expected = deployment ? target.deployment : target.service;
  const meta = record(body.metadata);
  const notes = { ...record(meta.annotations) };
  const revision = notes["deployment.kubernetes.io/revision"];
  if (deployment && typeof revision === "string" && /^[1-9]\d*$/.test(revision))
    delete notes["deployment.kubernetes.io/revision"];
  return [
    body.kind === kind,
    body.apiVersion === (deployment ? "apps/v1" : "v1"),
    Schema.is(metadata)(meta),
    meta.uid === (deployment ? target.deploymentUid : target.serviceUid),
    meta.name === target.name,
    meta.namespace === namespace,
    same(meta.labels, expected.metadata.labels),
    same(notes, expected.metadata.annotations),
    notes["tiara-stack.io/kubernetes-namespace-uid"] === target.namespaceUid,
    notes["tiara-stack.io/runner-manifest-sha256"] === target.manifestDigest,
  ].every(Boolean);
};
const validPlan = (target: Binding) => {
  const { service, deployment } = target;
  const expected = deployment.metadata.labels;
  const template = record(deployment.spec.template);
  return [
    Object.keys(expected).length > 0,
    same(service.metadata.labels, expected),
    service.spec.type === "ClusterIP",
    same(service.spec.selector, expected),
    deployment.spec.replicas === 1,
    same(deployment.spec.selector, { matchLabels: expected }),
    same(record(template.metadata).labels, expected),
    same(record(template.metadata).annotations, deployment.metadata.annotations),
    Schema.is(object)(template.spec),
    new Set([target.serviceUid, target.deploymentUid, target.namespaceUid]).size === 3,
  ].every(Boolean);
};
const reason = Schema.Literals([
  "plan",
  "namespace",
  "service",
  "deployment",
  "status",
  "generation",
  "inventory",
  "read-timeout",
  "read-failed",
]);
type Reason = typeof reason.Type;
class RunnerDeploymentError extends Schema.TaggedErrorClass<RunnerDeploymentError>()(
  "RunnerDeploymentError",
  { reason, cause: Schema.optionalKey(Schema.Redacted(Schema.Unknown)) },
) {}
// Schema and reader failures may include the complete resource or request.
const failed = (reason: Reason) => (cause: unknown) =>
  new RunnerDeploymentError({ reason, cause: Redacted.make(cause) });
const invalid = (reason: Reason) => Effect.fail(new RunnerDeploymentError({ reason }));
const readResource = (read: Read, path: string) =>
  // Classify reader failures before the shared GET timeout is applied. A
  // reader-supplied tag must not impersonate the observer's own deadline.
  get((method, url) => read(method, url).pipe(Effect.mapError(failed("read-failed"))), path).pipe(
    Effect.mapError((error) =>
      failed(Cause.isTimeoutError(error) ? "read-timeout" : "read-failed")(error),
    ),
  );
export const verifyNamespace = (
  read: Read,
  target: Pick<Binding, "namespaceUid" | "authorityId">,
) =>
  Effect.gen(function* () {
    const ns = record(yield* readResource(read, "/api/v1/namespaces/" + namespace));
    const meta = record(ns.metadata);
    if (
      ns.kind !== "Namespace" ||
      ns.apiVersion !== "v1" ||
      !Schema.is(metadata)(meta) ||
      meta.name !== namespace ||
      meta.uid !== target.namespaceUid ||
      meta.annotations["tiara-stack.io/owned-workflow-authority"] !== target.authorityId
    )
      return yield* invalid("namespace");
  });
const replicaCounts = (counts: typeof status.Type) => ({
  ...counts,
  replicas: counts.replicas ?? 0,
  updatedReplicas: counts.updatedReplicas ?? 0,
  readyReplicas: counts.readyReplicas ?? 0,
  availableReplicas: counts.availableReplicas ?? 0,
});
// The caller must supply immutable plan labels, annotations, specs and separately
// recorded UIDs. These sequential observations confer no stop or scale authority.
export const observeRunnerDeployment = (read: Read, expected: Binding, now: () => number) =>
  Effect.gen(function* () {
    const target = yield* Schema.decodeUnknownEffect(binding)(structuredClone(expected)).pipe(
      Effect.mapError(failed("plan")),
    );
    if (!validPlan(target)) return yield* invalid("plan");
    const base = "/namespaces/" + namespace;
    yield* verifyNamespace(read, target);
    const service = record(
      yield* readResource(read, "/api/v1" + base + "/services/" + target.name),
    );
    if (
      !matches(target, service, "Service") ||
      !same(serviceSpec(service.spec), serviceSpec(target.service.spec))
    )
      return yield* invalid("service");
    const dep = record(
      yield* readResource(read, "/apis/apps/v1" + base + "/deployments/" + target.name),
    );
    const desired = { ...deploymentSpec(target.deployment.spec), replicas: target.desiredReplicas };
    if (!matches(target, dep, "Deployment") || !same(deploymentSpec(dep.spec), desired))
      return yield* invalid("deployment");
    const deployment = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        generation: Schema.Int.check(Schema.isGreaterThan(0)),
        resourceVersion: token,
      }),
    )(dep.metadata).pipe(Effect.mapError(failed("deployment")));
    const counts = yield* Schema.decodeUnknownEffect(status)(dep.status).pipe(
      Effect.mapError(failed("status")),
    );
    if (counts.observedGeneration !== deployment.generation) return yield* invalid("generation");
    return yield* readRunnerStopSnapshot(
      read,
      {
        namespace,
        namespaceUid: target.namespaceUid,
        serviceUid: target.serviceUid,
        deploymentUid: target.deploymentUid,
        deploymentName: target.name,
        deploymentGeneration: deployment.generation,
        deploymentResourceVersion: deployment.resourceVersion,
        manifestDigest: target.manifestDigest,
        labels: target.deployment.metadata.labels,
        desiredReplicas: target.desiredReplicas,
        ...replicaCounts(counts),
      },
      now,
    ).pipe(
      Effect.mapError(failed("inventory")),
      Effect.map((snapshot) => ({
        ...snapshot,
        unavailableReplicas: counts.unavailableReplicas ?? 0,
      })),
    );
  });
