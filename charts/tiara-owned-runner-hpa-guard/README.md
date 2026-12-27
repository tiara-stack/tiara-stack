# Owned runner HPA guard

This separate, opt-in Helm release is owned by the Kubernetes platform operator.
It installs a fail-closed `ValidatingAdmissionPolicy` and binding for the
dedicated `tiara-owned-preview-runners` namespace used by the launcher. The
application chart does not install, update, or remove these cluster-scoped
resources. The release namespace is not used to select the protected namespace.

The policy denies HPA `CREATE` and `UPDATE` in `autoscaling/v1` and
`autoscaling/v2`. Kubernetes processes HPA PATCH requests as UPDATE admission
requests, so the same rule covers create, patch, and retarget operations. The
policy is bound by the immutable `kubernetes.io/metadata.name` namespace label.
The configured namespace UID is recorded on both resources and is checked by
the launcher against a fresh Namespace read before a protected scale request.

## Source and deployment

The chart defaults to disabled. Merging its source makes the chart available in
this repository. The application deployment workflow installs only
`charts/tiara-stack`. Installing this companion release requires a separate
platform operator action with explicit enrollment values.

Source review and CI can run before the dedicated namespace exists. Enable
protected runner use only after verifying deployed admission enforcement, the
exact namespace identity, deployed RBAC, and exclusion of policy, binding and
selector changes during protected use.

## Operator prerequisites

- Kubernetes 1.30 or newer with `admissionregistration.k8s.io/v1` enabled.
- A pre-created, dedicated `tiara-owned-preview-runners` namespace. Do not
  target `default`, a system namespace, the shared `tiara-stack-dev` or
  `tiara-stack-prod` namespace, or a namespace containing unrelated workloads.
- The namespace UID from the actual Namespace object, supplied explicitly in
  the values file. A namespace recreated with a different UID must be
  re-enrolled with its new UID before launcher use.
- The exact service account used for the launcher's `scopedReadToken`, supplied
  explicitly as `reader.namespace` and `reader.serviceAccountName`. This chart
  grants that identity GET-only access to the exact Namespace, policy, and
  binding names. It grants no HPA or admission-policy write permission.
- A platform RBAC audit establishing that application workloads, the launcher,
  autoscalers, and ordinary release automation cannot update or delete the
  policy, binding, reader ClusterRole, namespace labels, or other selector
  configuration. This chart's GET-only grant does not cancel broader existing
  grants; the platform owner must control those separately.

Create a values file with explicit identity values:

```yaml
policy:
  enabled: true
  protectedNamespace:
    name: tiara-owned-preview-runners
    uid: <exact-namespace-uid>
    dedicatedConfirmed: true
reader:
  namespace: <scoped-read-service-account-namespace>
  serviceAccountName: <scoped-read-service-account-name>
```

Install this chart as a separate operator-owned release. Helm's release
namespace does not select or create the target namespace:

```sh
helm upgrade --install tiara-owned-runner-hpa-guard \
  charts/tiara-owned-runner-hpa-guard \
  --namespace <platform-operator-release-namespace> \
  --values <operator-owned-values-file>
```

The policy and binding carry Helm's `keep` resource policy. An uninstall does
not silently remove the HPA deny; the orphaned guard and its consequences must
be handled by the platform operator. Do not change or remove the guard while a
protected owned-runner attempt is active. The application Helm release and its
rollback path must not install, update, or remove it.

The policy does not remove an existing HPA. The internal launcher guard checks
the exact namespace, policy and binding, then reads a fresh HPA list. The reader
also needs namespace-wide HPA list permission, which this chart does not grant.
The guard requires the current policy generation to have a type-checking
result without warnings or outstanding conditions. It accepts only an empty
inventory at one resource version within 20 pages of 500, with a 30-second
timeout per read. Any HPA or incomplete evidence blocks the check.

This read-only check cannot stop a runner, change replicas or release resources.
The operator must resolve pre-existing HPAs separately. The caller must ensure
the injected reader serves fresh API responses and honors cancellation.

## Validation limits

`helm lint`, rendering, and the local launcher fixture tests establish package
shape and fail-closed readback behavior. They do not prove that a Kubernetes
API server enforces the policy. Before enabling protected use, a private
admission-enabled API-server test must use an authorized HPA writer to verify
that CREATE and UPDATE/retarget are denied through the final HPA LIST-to-scale
PATCH interval, while an authorized manual Deployment scale and an unrelated
namespace remain unaffected. The test must also cover an existing HPA, policy
or binding drift, and a wrong namespace UID. A sequential read of the policy
and binding is not writer exclusion evidence.
