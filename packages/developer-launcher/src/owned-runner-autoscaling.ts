import { Effect, Schema } from "effect";
import {
  ownedRunnerHpaAdmissionBlockReason,
  ownedRunnerHpaAdmissionBindingName,
  ownedRunnerHpaAdmissionPolicyName,
  protectedRunnerNamespace,
} from "./owned-runner-hpa-admission";

import { get, hpa, readRunnerList, type Read } from "./owned-runner-list";
type Target = { readonly read: Read; readonly namespace: string; readonly namespaceUid: string };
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

const pageBlockReason = (items: readonly unknown[], namespace: string) => {
  if (items.some((item) => !Schema.is(hpa)(item) || item.metadata.namespace !== namespace))
    return "runner-autoscaler-scope-ambiguous-before-scale";
  if (items.length) return "runner-autoscaler-present-before-scale";
  return undefined;
};
const runnerStopAutoscalerBlockReason = ({ read, namespace }: Target) =>
  readRunnerList(read, namespace, "HorizontalPodAutoscaler", true).pipe(
    Effect.map((list) => pageBlockReason(list.items, namespace)),
    Effect.catch(() => Effect.succeed("runner-autoscaler-recheck-unavailable")),
  );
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
