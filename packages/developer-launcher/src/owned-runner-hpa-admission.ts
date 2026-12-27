const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const protectedRunnerNamespace = "tiara-owned-preview-runners";
const emptyList = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.length === 0);

export const ownedRunnerHpaAdmissionPolicyName = "tiara-owned-runner-hpa-deny";
export const ownedRunnerHpaAdmissionBindingName = "tiara-owned-runner-hpa-deny-binding";
export const ownedRunnerHpaAdmissionContractAnnotation = "tiara.stack.io/guard-contract";
export const ownedRunnerHpaProtectedNamespaceNameAnnotation =
  "tiara.stack.io/protected-namespace-name";
export const ownedRunnerHpaProtectedNamespaceUidAnnotation =
  "tiara.stack.io/protected-namespace-uid";

const hpaAdmissionContractVersion = "deny-hpa-v1";

const metadataMatches = (value: unknown, expectedName: string) => {
  if (!isRecord(value)) return false;
  if (value.name !== expectedName) return false;
  if (typeof value.uid !== "string" || value.uid.trim().length === 0) return false;
  if (typeof value.resourceVersion !== "string" || value.resourceVersion.trim().length === 0)
    return false;
  if (value.deletionTimestamp !== undefined) return false;
  return true;
};

const annotationsMatch = (
  metadata: Record<string, unknown>,
  namespace: string,
  namespaceUid: string,
) => {
  const annotations = isRecord(metadata.annotations) ? metadata.annotations : {};
  return (
    annotations[ownedRunnerHpaAdmissionContractAnnotation] === hpaAdmissionContractVersion &&
    annotations[ownedRunnerHpaProtectedNamespaceNameAnnotation] === namespace &&
    annotations[ownedRunnerHpaProtectedNamespaceUidAnnotation] === namespaceUid
  );
};

const exactStringMembers = (value: unknown, expected: readonly string[]) =>
  Array.isArray(value) &&
  value.length === expected.length &&
  value.every((item) => typeof item === "string") &&
  [...value].sort().join("\u0000") === [...expected].sort().join("\u0000");

const selectorIsAbsentOrDefaultedEmpty = (value: unknown) =>
  value === undefined || (isRecord(value) && Object.keys(value).length === 0);

const isAdmissionPolicyHeader = (value: unknown) =>
  isRecord(value) &&
  value.apiVersion === "admissionregistration.k8s.io/v1" &&
  value.kind === "ValidatingAdmissionPolicy";

const isAdmissionBindingHeader = (value: unknown) =>
  isRecord(value) &&
  value.apiVersion === "admissionregistration.k8s.io/v1" &&
  value.kind === "ValidatingAdmissionPolicyBinding";

const policyMetadataMatches = (input: {
  readonly metadata: unknown;
  readonly namespace: string;
  readonly namespaceUid: string;
}) =>
  metadataMatches(input.metadata, ownedRunnerHpaAdmissionPolicyName) &&
  isRecord(input.metadata) &&
  annotationsMatch(input.metadata, input.namespace, input.namespaceUid);

const policyResourceRuleMatches = (value: unknown) => {
  if (!isRecord(value)) return false;
  return [
    emptyList(value.resourceNames),
    exactStringMembers(value.operations, ["CREATE", "UPDATE"]),
    exactStringMembers(value.apiGroups, ["autoscaling"]),
    exactStringMembers(value.apiVersions, ["v1", "v2"]),
    exactStringMembers(value.resources, ["horizontalpodautoscalers"]),
    value.scope === "Namespaced",
  ].every(Boolean);
};

const policyResourceRulesMatch = (value: unknown) =>
  Array.isArray(value) && value.length === 1 && policyResourceRuleMatches(value[0]);

const policyConstraintsMatch = (value: unknown) => {
  if (!isRecord(value)) return false;
  return [
    emptyList(value.excludeResourceRules),
    value.matchPolicy === "Equivalent",
    selectorIsAbsentOrDefaultedEmpty(value.namespaceSelector),
    selectorIsAbsentOrDefaultedEmpty(value.objectSelector),
    policyResourceRulesMatch(value.resourceRules),
  ].every(Boolean);
};

const policyValidationMatches = (value: unknown) => {
  if (!isRecord(value)) return false;
  return [
    value.expression === "false",
    value.reason === "Forbidden",
    value.message === "HorizontalPodAutoscaler objects are denied in protected runner namespaces",
  ].every(Boolean);
};

const policyValidationsMatch = (value: unknown) =>
  Array.isArray(value) && value.length === 1 && policyValidationMatches(value[0]);

const policySpecMatches = (value: unknown) => {
  if (!isRecord(value)) return false;
  const conditionsAreEmpty =
    value.matchConditions === undefined ||
    (Array.isArray(value.matchConditions) && value.matchConditions.length === 0);
  return [
    value.failurePolicy === "Fail",
    emptyList(value.variables),
    value.paramKind === undefined,
    conditionsAreEmpty,
    policyConstraintsMatch(value.matchConstraints),
    policyValidationsMatch(value.validations),
  ].every(Boolean);
};

const policyStatusMatches = (policy: Record<string, unknown>) => {
  if (!isRecord(policy.metadata) || !isRecord(policy.status)) return false;
  const generation = policy.metadata.generation;
  const status = policy.status;
  return (
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    generation > 0 &&
    status.observedGeneration === generation &&
    emptyList(status.conditions) &&
    isRecord(status.typeChecking) &&
    emptyList(status.typeChecking.expressionWarnings)
  );
};
const policyMatches = (input: {
  readonly policy: unknown;
  readonly namespace: string;
  readonly namespaceUid: string;
}) => {
  if (!isAdmissionPolicyHeader(input.policy) || !isRecord(input.policy)) return false;
  return [
    policyMetadataMatches({
      metadata: input.policy.metadata,
      namespace: input.namespace,
      namespaceUid: input.namespaceUid,
    }),
    policyStatusMatches(input.policy),
    policySpecMatches(input.policy.spec),
  ].every(Boolean);
};

const bindingMetadataMatches = (input: {
  readonly metadata: unknown;
  readonly namespace: string;
  readonly namespaceUid: string;
}) =>
  metadataMatches(input.metadata, ownedRunnerHpaAdmissionBindingName) &&
  isRecord(input.metadata) &&
  annotationsMatch(input.metadata, input.namespace, input.namespaceUid);

const unrestrictedBinding = (value: Record<string, unknown>) =>
  emptyList(value.resourceRules) &&
  emptyList(value.excludeResourceRules) &&
  (value.matchPolicy === undefined || value.matchPolicy === "Equivalent");

const bindingNamespaceSelectorMatches = (input: {
  readonly value: unknown;
  readonly namespace: string;
}) => {
  if (!isRecord(input.value) || !selectorIsAbsentOrDefaultedEmpty(input.value.objectSelector))
    return false;
  if (!unrestrictedBinding(input.value)) return false;
  const selector = input.value.namespaceSelector;
  if (!isRecord(selector) || !emptyList(selector.matchExpressions)) return false;
  const labels = selector.matchLabels;
  return (
    isRecord(labels) &&
    Object.keys(labels).length === 1 &&
    labels["kubernetes.io/metadata.name"] === input.namespace
  );
};

const bindingSpecMatches = (input: { readonly value: unknown; readonly namespace: string }) => {
  if (!isRecord(input.value)) return false;
  return [
    input.value.paramRef === undefined,
    input.value.policyName === ownedRunnerHpaAdmissionPolicyName,
    exactStringMembers(input.value.validationActions, ["Deny"]),
    bindingNamespaceSelectorMatches({
      value: input.value.matchResources,
      namespace: input.namespace,
    }),
  ].every(Boolean);
};

const bindingMatches = (input: {
  readonly binding: unknown;
  readonly namespace: string;
  readonly namespaceUid: string;
}) => {
  if (!isAdmissionBindingHeader(input.binding) || !isRecord(input.binding)) return false;
  return [
    bindingMetadataMatches({
      metadata: input.binding.metadata,
      namespace: input.namespace,
      namespaceUid: input.namespaceUid,
    }),
    bindingSpecMatches({ value: input.binding.spec, namespace: input.namespace }),
  ].every(Boolean);
};

/** Returns a reason unless the exact namespace and fail-closed HPA policy are currently readable. */
export const ownedRunnerHpaAdmissionBlockReason = (input: {
  readonly namespaceObject: unknown;
  readonly policy: unknown;
  readonly binding: unknown;
  readonly namespace: string;
  readonly namespaceUid: string;
}): string | undefined => {
  if (input.namespace !== protectedRunnerNamespace) return "runner-hpa-protected-namespace-invalid";
  const namespace = input.namespaceObject;
  if (!isRecord(namespace) || namespace.apiVersion !== "v1" || namespace.kind !== "Namespace")
    return "runner-hpa-protected-namespace-invalid";
  const metadata = namespace.metadata;
  if (!isRecord(metadata) || !metadataMatches(metadata, input.namespace))
    return "runner-hpa-protected-namespace-invalid";
  const labels = isRecord(metadata.labels) ? metadata.labels : {};
  if (
    metadata.uid !== input.namespaceUid ||
    labels["kubernetes.io/metadata.name"] !== input.namespace
  )
    return "runner-hpa-protected-namespace-identity-mismatch";
  if (!policyMatches(input)) return "runner-hpa-admission-policy-mismatch";
  if (!bindingMatches(input)) return "runner-hpa-admission-binding-mismatch";
  return undefined;
};
