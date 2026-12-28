import { Effect, Schema } from "effect";
import {
  ownedRunnerHpaAdmissionBlockReason,
  ownedRunnerHpaAdmissionBindingName,
  ownedRunnerHpaAdmissionPolicyName,
  protectedRunnerNamespace,
} from "./owned-runner-hpa-admission";

type Read = (
  method: "GET",
  path: string,
) => Effect.Effect<{ readonly status: number; readonly body: unknown }, Error>;
type Target = { readonly read: Read; readonly namespace: string; readonly namespaceUid: string };
class EvidenceError extends Schema.TaggedErrorClass<EvidenceError>()("RunnerHpaEvidenceError", {
  reason: Schema.String,
}) {}
const invalid = (reason: string) => Effect.fail(new EvidenceError({ reason }));
const get = (read: Read, path: string) =>
  Effect.flatMap(read("GET", path).pipe(Effect.timeout("30 seconds")), (response) =>
    response.status === 200 ? Effect.succeed(response.body) : invalid("unavailable"),
  );
const admission = "/apis/admissionregistration.k8s.io/v1/";
const readRunnerHpaAdmissionBlockReason = ({ read, namespace, namespaceUid }: Target) =>
  Effect.gen(function* () {
    const namespaceObject = yield* get(read, "/api/v1/namespaces/" + namespace);
    const policy = yield* get(
      read,
      admission + "validatingadmissionpolicies/" + ownedRunnerHpaAdmissionPolicyName,
    );
    const binding = yield* get(
      read,
      admission + "validatingadmissionpolicybindings/" + ownedRunnerHpaAdmissionBindingName,
    );
    return ownedRunnerHpaAdmissionBlockReason({
      namespaceObject,
      policy,
      binding,
      namespace,
      namespaceUid,
    });
  }).pipe(Effect.catch(() => Effect.succeed("runner-hpa-admission-evidence-unavailable")));

const pageSchema = Schema.Struct({
  apiVersion: Schema.Literal("autoscaling/v2"),
  kind: Schema.Literal("HorizontalPodAutoscalerList"),
  metadata: Schema.Struct({
    resourceVersion: Schema.NonEmptyString,
    continue: Schema.optionalKey(Schema.String),
    remainingItemCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  items: Schema.Array(Schema.Unknown),
});
const hpa = Schema.Struct({
  apiVersion: Schema.Literal("autoscaling/v2"),
  kind: Schema.Literal("HorizontalPodAutoscaler"),
  metadata: Schema.Struct({ namespace: Schema.NonEmptyString }),
  spec: Schema.Struct({
    scaleTargetRef: Schema.Struct({
      apiVersion: Schema.NonEmptyString,
      kind: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
    }),
  }),
});
const pageBlockReason = (items: readonly unknown[], namespace: string) => {
  if (items.some((item) => !Schema.is(hpa)(item) || item.metadata.namespace !== namespace))
    return "runner-autoscaler-scope-ambiguous-before-scale";
  if (items.length) return "runner-autoscaler-present-before-scale";
  return undefined;
};
const validContinuation = (token: string, seen: ReadonlySet<string>) =>
  token.trim().length > 0 && !seen.has(token);
const runnerStopAutoscalerBlockReason = ({ read, namespace }: Target) =>
  Effect.gen(function* () {
    const path =
      "/apis/autoscaling/v2/namespaces/" + namespace + "/horizontalpodautoscalers?limit=500";
    const seen = new Set<string>();
    let suffix = "";
    let version: string | undefined;
    for (let page = 0; page < 20; page++) {
      const body = yield* get(read, path + suffix);
      const { metadata, items } = yield* Schema.decodeUnknownEffect(pageSchema)(body);
      version ??= metadata.resourceVersion;
      if (!version.trim() || version !== metadata.resourceVersion)
        return yield* invalid("snapshot");
      const reason = pageBlockReason(items, namespace);
      if (reason) return reason;
      // A positive remaining count already disproves a complete empty list.
      if (metadata.remainingItemCount) return yield* invalid("incomplete");
      const token = metadata.continue;
      if (!token) return undefined;
      if (!validContinuation(token, seen)) return yield* invalid("continuation");
      seen.add(token);
      suffix = yield* Effect.try({
        try: () => "&continue=" + encodeURIComponent(token),
        catch: () => new EvidenceError({ reason: "continuation" }),
      });
    }
    return yield* invalid("page-limit");
  }).pipe(Effect.catch(() => Effect.succeed("runner-autoscaler-recheck-unavailable")));

/** A point-in-time precondition only. The operator must separately guarantee
 * enforcement and stable namespace, selectors and policy throughout use. */
export const runnerAutoscalingBlockReason = (target: Target) =>
  Effect.gen(function* () {
    if (target.namespace !== protectedRunnerNamespace || !target.namespaceUid.trim())
      return "runner-hpa-protected-namespace-invalid";
    const block = yield* readRunnerHpaAdmissionBlockReason(target);
    if (block) return block;
    return yield* runnerStopAutoscalerBlockReason(target);
  });
