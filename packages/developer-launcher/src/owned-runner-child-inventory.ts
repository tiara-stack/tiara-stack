import { Effect, Schema } from "effect";
import { protectedRunnerNamespace } from "./owned-runner-hpa-admission";
import { readRunnerList, hpa, type Read } from "./owned-runner-list";

const text = Schema.String.check(Schema.isPattern(/^\S+$/));
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const deployment = Schema.Struct({
  namespace: Schema.Literal(protectedRunnerNamespace),
  namespaceUid: text,
  serviceUid: text,
  deploymentUid: text,
  deploymentName: text,
  deploymentResourceVersion: text,
  deploymentGeneration: Schema.Int.check(Schema.isGreaterThan(0)),
  observedGeneration: count,
  desiredReplicas: count,
  replicas: count,
  terminatingReplicas: Schema.optionalKey(count),
  updatedReplicas: count,
  readyReplicas: count,
  availableReplicas: count,
  manifestDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  labels: Schema.Record(text, text),
});
type Deployment = typeof deployment.Type;
const reference = Schema.Struct({
  apiVersion: text,
  kind: text,
  name: text,
  uid: text,
  controller: Schema.optionalKey(Schema.Boolean),
});
const metadata = Schema.Struct({
  namespace: Schema.Literal(protectedRunnerNamespace),
  name: text,
  uid: text,
  resourceVersion: text,
  labels: Schema.optionalKey(Schema.Record(text, Schema.String)),
  deletionTimestamp: Schema.optionalKey(Schema.Unknown),
  ownerReferences: Schema.optionalKey(Schema.Array(reference)),
});
const child = Schema.Struct({ apiVersion: text, kind: text, metadata });
const replica = Schema.Struct({
  spec: Schema.Struct({ replicas: count }),
  status: Schema.Struct({ replicas: count, terminatingReplicas: Schema.optionalKey(count) }),
});
const pod = Schema.Struct({
  status: Schema.Struct({ phase: Schema.Literals(["Running", "Pending", "Succeeded", "Failed"]) }),
});
class InventoryError extends Schema.TaggedErrorClass<InventoryError>()(
  "RunnerChildInventoryError",
  { reason: Schema.String },
) {}
const blocked = (reason: string) => Effect.fail(new InventoryError({ reason }));
const identity = ({ name, uid, resourceVersion }: typeof metadata.Type) => ({
  name,
  uid,
  resourceVersion,
});
const exactController = (
  owner: typeof reference.Type,
  kind: string,
  parents: ReadonlyMap<string, string>,
) => owner.apiVersion === "apps/v1" && owner.kind === kind && parents.get(owner.uid) === owner.name;
const classify = (
  meta: typeof metadata.Type,
  labels: Deployment["labels"],
  parents: ReadonlyMap<string, string>,
  names: ReadonlySet<string>,
  kind: string,
) => {
  const refs = meta.ownerReferences ?? [];
  const matches = Object.entries(labels).every(([key, value]) => meta.labels?.[key] === value);
  const relevant =
    matches || refs.some((r) => parents.has(r.uid) || (r.kind === kind && names.has(r.name)));
  if (!relevant) return undefined;
  const controllers = refs.filter((r) => r.controller);
  const owner = controllers[0];
  if (!matches || controllers.length !== 1 || !owner) return null;
  if (!exactController(owner, kind, parents)) return null;
  if (refs.some((r) => r !== owner && (parents.has(r.uid) || r.kind === kind))) return null;
  return owner.uid;
};
const childMetadata = (
  item: unknown,
  kind: "Pod" | "ReplicaSet",
  names: Set<string>,
  uids: Set<string>,
) =>
  Effect.gen(function* () {
    const parsed = yield* Schema.decodeUnknownEffect(child)(item);
    const meta = parsed.metadata;
    if (parsed.kind !== kind || parsed.apiVersion !== (kind === "Pod" ? "v1" : "apps/v1"))
      return yield* blocked("child-kind");
    if (names.has(meta.name) || uids.has(meta.uid)) return yield* blocked("duplicate-child");
    names.add(meta.name);
    uids.add(meta.uid);
    return meta;
  });
const children = <A>(
  read: Read,
  target: Deployment,
  kind: "Pod" | "ReplicaSet",
  parents: ReadonlyMap<string, string>,
  uids: Set<string>,
  record: (item: unknown, meta: typeof metadata.Type, owner: string) => A | undefined,
) =>
  Effect.gen(function* () {
    const list = yield* readRunnerList(read, target.namespace, kind);
    const parentNames = new Set(parents.values());
    const names = new Set<string>();
    const records: A[] = [];
    let ambiguous = 0;
    for (const item of list.items) {
      const meta = yield* childMetadata(item, kind, names, uids);
      const owner = classify(
        meta,
        target.labels,
        parents,
        parentNames,
        kind === "Pod" ? "ReplicaSet" : "Deployment",
      );
      if (owner === undefined) continue;
      const value =
        owner === null || meta.deletionTimestamp != null ? undefined : record(item, meta, owner);
      if (value === undefined) ambiguous++;
      else records.push(value);
    }
    return { records, ambiguous, version: list.resourceVersion };
  });
const byUid = (left: { uid: string }, right: { uid: string }) => left.uid.localeCompare(right.uid);
const readRunnerStopChildInventory = (read: Read, target: Deployment) =>
  Effect.gen(function* () {
    const uids = new Set([target.deploymentUid, target.namespaceUid, target.serviceUid]);
    const sets = yield* children(
      read,
      target,
      "ReplicaSet",
      new Map([[target.deploymentUid, target.deploymentName]]),
      uids,
      (item, meta) => {
        if (!Schema.is(replica)(item)) return undefined;
        return {
          ...identity(meta),
          desiredReplicas: item.spec.replicas,
          replicas: item.status.replicas,
          terminatingReplicas: item.status.terminatingReplicas ?? null,
        };
      },
    );
    const pods = yield* children(
      read,
      target,
      "Pod",
      new Map(sets.records.map((r) => [r.uid, r.name])),
      uids,
      (item, meta, replicaSetUid) => {
        if (!Schema.is(pod)(item)) return undefined;
        const phase = item.status.phase;
        return {
          ...identity(meta),
          replicaSetUid,
          phase,
          terminal: phase === "Succeeded" || phase === "Failed",
        };
      },
    );
    const list = yield* readRunnerList(read, target.namespace, "HorizontalPodAutoscaler");
    const names = new Set<string>();
    let matchingHpaCount = 0;
    for (const item of list.items) {
      const value = yield* Schema.decodeUnknownEffect(hpa)(item);
      const meta = yield* Schema.decodeUnknownEffect(child)(item).pipe(
        Effect.map((row) => row.metadata),
      );
      if (names.has(meta.name) || uids.has(meta.uid)) return yield* blocked("duplicate-autoscaler");
      names.add(meta.name);
      uids.add(meta.uid);
      const ref = value.spec.scaleTargetRef;
      if (ref.kind === "Deployment" && ref.name === target.deploymentName) {
        if (ref.apiVersion !== "apps/v1") return yield* blocked("ambiguous-target");
        matchingHpaCount++;
      }
    }
    const foreignControllerCount = sets.ambiguous + pods.ambiguous;
    return {
      replicaSets: sets.records.sort(byUid),
      pods: pods.records.sort(byUid),
      replicaSetListResourceVersion: sets.version,
      podListResourceVersion: pods.version,
      hpaListResourceVersion: list.resourceVersion,
      matchingHpaCount,
      namespaceHpaCount: list.items.length,
      foreignControllerCount,
      completeEnumeration: foreignControllerCount === 0,
    };
  });
// Caller must independently bind the namespace, service, Deployment and full
// label set. Lists are separate snapshots. Completeness proves neither
// termination nor admission safety; the fresh pre-scale guard remains required.
export const readRunnerStopSnapshot = (read: Read, bound: Deployment, now: () => number) =>
  Effect.gen(function* () {
    const target = yield* Schema.decodeUnknownEffect(deployment)(bound);
    if (
      new Set([target.namespaceUid, target.serviceUid, target.deploymentUid]).size !== 3 ||
      !Object.keys(target.labels).length
    )
      return yield* blocked("missing-labels");
    const inventory = yield* readRunnerStopChildInventory(read, target);
    return {
      ...target,
      ...inventory,
      terminatingReplicas: target.terminatingReplicas ?? null,
      observedAt: yield* Schema.decodeUnknownEffect(count)(now()),
    };
  }).pipe(Effect.mapError(() => new InventoryError({ reason: "runner-child-inventory-unproved" })));
