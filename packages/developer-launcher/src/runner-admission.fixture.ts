import {
  ownedRunnerHpaAdmissionBindingName,
  ownedRunnerHpaAdmissionContractAnnotation,
  ownedRunnerHpaAdmissionPolicyName,
  ownedRunnerHpaProtectedNamespaceNameAnnotation,
  ownedRunnerHpaProtectedNamespaceUidAnnotation,
} from "./owned-runner-hpa-admission";

const namespaceName = "tiara-owned-preview-runners";
export const admissionFixture = (namespaceUid: string) => {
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

  return { namespaceObject, annotations, policy, binding };
};
