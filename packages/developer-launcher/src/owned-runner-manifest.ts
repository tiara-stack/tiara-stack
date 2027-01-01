import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { renderRunnerEnvironment, checkRunnerEnvironment } from "./owned-runner-environment";
import { observeRunnerDeployment } from "./owned-runner-deployment";
import type { Read } from "./owned-runner-list";
import { previewWorkloadCredentialRequestedLifetimeSeconds } from "./preview-workload-credentials";

type Environment = Parameters<typeof renderRunnerEnvironment>[0];
const configurationSchema = Schema.Struct({
  runnerImageRepository: Schema.NonEmptyString,
  cpuRequestMillicores: Schema.Int.check(Schema.isBetween({ minimum: 50, maximum: 1000 })),
  cpuLimitMillicores: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 2000 })),
  memoryRequestMiB: Schema.Int.check(Schema.isBetween({ minimum: 128, maximum: 4096 })),
  memoryLimitMiB: Schema.Int.check(Schema.isBetween({ minimum: 256, maximum: 8192 })),
  workspaceStorageMiB: Schema.Int.check(Schema.isBetween({ minimum: 64, maximum: 4096 })),
});
const role = "sheet-workflows-runner";
const projectionSchema = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int,
  role: Schema.Literal(role),
  serviceAccount: Schema.NonEmptyString,
  audience: Schema.Literal("sheet-workflows"),
  credentialName: Schema.Literal("workload-identity"),
  kind: Schema.Literal("projected"),
  name: Schema.NonEmptyString,
  mountPath: Schema.NonEmptyString,
  tokenPath: Schema.Literal("token"),
  expirationSeconds: Schema.Literal(previewWorkloadCredentialRequestedLifetimeSeconds),
});
type Inputs = {
  environment: Environment;
  configuration: typeof configurationSchema.Type;
  ownerTokenDigest: string;
  projection: typeof projectionSchema.Type;
};
const ownedWorkflowRunnerServicePortName = "runner-source";
const ownedWorkflowRunnerServicePort = 34431;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const label = (hex: string) => "h" + Buffer.from(hex, "hex").toString("base64url") + "x";
const ownerLabels = ({ environment: { registration: r, plan }, ownerTokenDigest }: Inputs) => ({
  "app.kubernetes.io/managed-by": "tiara-stack-owned-workflow-provider",
  "tiara-stack.io/preview-session": r.sessionId,
  "tiara-stack.io/preview-generation": String(r.generation),
  "tiara-stack.io/preview-role": "sheet-workflows-runner",
  "tiara-stack.io/owned-workflow-attempt": r.attemptId,
  "tiara-stack.io/provider-resource-sha256": label(digest(r.providerResourceId)),
  "tiara-stack.io/allocation-owner-sha256": label(ownerTokenDigest),
  "tiara-stack.io/runner-service-account-sha256": label(digest(r.serviceAccount)),
  "tiara-stack.io/runner-oauth-client-sha256": label(digest(r.oauthClientId)),
  "tiara-stack.io/runner-image-sha256": plan.runnerImageDigest.slice(7, 39),
  "tiara-stack.io/source-snapshot-sha256": plan.sourceSnapshotDigest.slice(0, 32),
  "tiara-stack.io/workflow-group-sha256": plan.workflowStateBinding.groupDigest.slice(0, 32),
  "tiara-stack.io/source-revision-sha256": digest(r.sourceRevision).slice(0, 32),
});
const canonicalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, canonicalValue(item)]),
  );
};

const canonicalJson = (value: unknown) => JSON.stringify(canonicalValue(value));
const runnerImageIsPinnedDevelopment = (repository: string) =>
  repository.endsWith("/sheet-workflows-runner-development") &&
  /^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?\/[a-z0-9._/-]+$/.test(repository) &&
  !/(^|[./-])(prod|production|live)([./-]|$)/i.test(repository);

class Invalid extends Schema.TaggedErrorClass<Invalid>()("RunnerManifestUnverified", {}) {}
const deny = () => Effect.fail(new Invalid({}));
const strict = { onExcessProperty: "error" } as const;
const copy = <A>(value: A) =>
  Effect.try({ try: () => structuredClone(value), catch: () => new Invalid({}) });
const render = Effect.fnUntraced(function* (input: Inputs) {
  const { environment, ownerTokenDigest } = input;
  const env = yield* renderRunnerEnvironment(environment);
  const { plan, registration, namespaceUid } = environment;
  const projection = yield* Schema.decodeUnknownEffect(projectionSchema)(input.projection, strict);
  const configuration = yield* Schema.decodeUnknownEffect(configurationSchema)(
    input.configuration,
    strict,
  );
  if (
    ![
      /^[a-f0-9]{64}$/.test(ownerTokenDigest),
      /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(registration.attemptId),
      runnerImageIsPinnedDevelopment(configuration.runnerImageRepository),
      configuration.cpuRequestMillicores <= configuration.cpuLimitMillicores,
      configuration.memoryRequestMiB <= configuration.memoryLimitMiB,
      projection.sessionId === registration.sessionId,
      projection.generation === registration.generation,
      projection.serviceAccount === registration.serviceAccount,
      projection.name === `preview-${registration.sessionId.slice(0, 8)}-${role}`,
      projection.mountPath ===
        `/var/run/tiara-preview/${registration.sessionId}/${registration.generation}/${role}`,
    ].every(Boolean)
  )
    return yield* deny();
  const labels = ownerLabels(input);
  const deployment = {
    apiVersion: "apps/v1",
    kind: "Deployment",
    metadata: {
      name: registration.serviceName,
      namespace: registration.namespace,
      labels,
    },
    spec: {
      replicas: 1,
      strategy: { type: "Recreate" },
      selector: { matchLabels: labels },
      template: {
        metadata: { labels },
        spec: {
          serviceAccountName: registration.serviceAccount.split("/")[1] ?? "",
          automountServiceAccountToken: false,
          terminationGracePeriodSeconds: 20,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            runAsGroup: 1000,
            fsGroup: 1000,
            seccompProfile: { type: "RuntimeDefault" },
          },
          containers: [
            {
              name: "sheet-workflows-runner",
              image: `${configuration.runnerImageRepository}@${plan.runnerImageDigest}`,
              imagePullPolicy: "IfNotPresent",
              ports: [
                {
                  name: ownedWorkflowRunnerServicePortName,
                  containerPort: ownedWorkflowRunnerServicePort,
                  protocol: "TCP",
                },
              ],
              env,
              resources: {
                requests: {
                  cpu: `${configuration.cpuRequestMillicores}m`,
                  memory: `${configuration.memoryRequestMiB}Mi`,
                },
                limits: {
                  cpu: `${configuration.cpuLimitMillicores}m`,
                  memory: `${configuration.memoryLimitMiB}Mi`,
                },
              },
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                runAsNonRoot: true,
                capabilities: { drop: ["ALL"] },
                seccompProfile: { type: "RuntimeDefault" },
              },
              readinessProbe: {
                httpGet: { path: "/ready", port: ownedWorkflowRunnerServicePortName },
                periodSeconds: 3,
                timeoutSeconds: 2,
                failureThreshold: 6,
              },
              livenessProbe: {
                httpGet: { path: "/live", port: ownedWorkflowRunnerServicePortName },
                periodSeconds: 10,
                timeoutSeconds: 2,
                failureThreshold: 3,
              },
              volumeMounts: [
                { name: "workspace", mountPath: "/workspace", readOnly: false },
                { name: projection.name, mountPath: projection.mountPath, readOnly: true },
              ],
            },
          ],
          volumes: [
            {
              name: "workspace",
              emptyDir: { sizeLimit: `${configuration.workspaceStorageMiB}Mi` },
            },
            {
              name: projection.name,
              projected: {
                sources: [
                  {
                    serviceAccountToken: {
                      audience: projection.audience,
                      expirationSeconds: projection.expirationSeconds,
                      path: projection.tokenPath,
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    },
  };
  const service = {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: registration.serviceName,
      namespace: registration.namespace,
      labels,
    },
    spec: {
      type: "ClusterIP",
      selector: labels,
      ports: [
        {
          name: ownedWorkflowRunnerServicePortName,
          protocol: "TCP",
          port: ownedWorkflowRunnerServicePort,
          targetPort: ownedWorkflowRunnerServicePortName,
        },
      ],
    },
  };
  const planJson = canonicalJson({
    namespaceUid,
    deployment,
    service,
  });
  const manifestDigest = digest(planJson);
  const annotations = {
    "tiara-stack.io/runner-manifest-sha256": manifestDigest,
    "tiara-stack.io/kubernetes-namespace-uid": namespaceUid,
  };
  const template = deployment.spec.template;
  return {
    manifestDigest,
    service: { ...service, metadata: { ...service.metadata, annotations } },
    deployment: {
      ...deployment,
      metadata: { ...deployment.metadata, annotations },
      spec: { ...deployment.spec, template: { ...template, metadata: { labels, annotations } } },
    },
  };
});

// The host authenticates immutable plan, registration, allocation owner,
// projection and resource policy independently of observed objects.
export const renderRunnerManifest = (input: Inputs) =>
  copy(input).pipe(
    Effect.flatMap(render),
    Effect.mapError(() => new Invalid({})),
  );

const object = Schema.Record(Schema.String, Schema.Unknown);
const deploymentBody = Schema.Struct({
  spec: Schema.Struct({
    template: Schema.Struct({
      spec: Schema.Struct({
        containers: Schema.Tuple([object]),
        volumes: Schema.Tuple([object, object]),
      }),
    }),
  }),
});
const probeDefaults = (probe: unknown) => {
  if (!Schema.is(object)(probe)) return;
  if (probe.successThreshold === 1) Reflect.deleteProperty(probe, "successThreshold");
  if (Schema.is(object)(probe.httpGet) && probe.httpGet.scheme === "HTTP")
    Reflect.deleteProperty(probe.httpGet, "scheme");
};
const normalize = Effect.fnUntraced(function* (
  body: unknown,
  input: Inputs,
  env: Effect.Success<ReturnType<typeof renderRunnerEnvironment>>,
) {
  if (!Schema.is(deploymentBody)(body)) return yield* deny();

  const { containers, volumes } = body.spec.template.spec;
  const [container] = containers;
  if (Object.hasOwn(container, "envFrom")) return yield* deny();
  yield* checkRunnerEnvironment(input.environment, { env: container.env });
  Object.assign(container, { env });
  probeDefaults(container.readinessProbe);
  probeDefaults(container.livenessProbe);
  const projected = volumes[1].projected;
  if (Schema.is(object)(projected) && projected.defaultMode === 420)
    Reflect.deleteProperty(projected, "defaultMode");
  const mounts = container.volumeMounts;
  if (
    Array.isArray(mounts) &&
    Schema.is(object)(mounts[0]) &&
    !Object.hasOwn(mounts[0], "readOnly")
  )
    Object.assign(mounts[0], { readOnly: false });
});
// UID pins and the recorded current digest must come from a separate trusted
// snapshot. Sequential GET observations confer neither readiness nor stop rights.
// Check raw status before the inventory observer defaults missing counts.
// Total replicas may be omitted, but an explicit total must agree. Missing
// terminatingReplicas (feature gated) is not evidence of pod termination.
const oneReady = Schema.is(
  Schema.Struct({
    status: Schema.Struct({
      replicas: Schema.optionalKey(Schema.Literal(1)),
      updatedReplicas: Schema.Literal(1),
      readyReplicas: Schema.Literal(1),
      availableReplicas: Schema.Literal(1),
      unavailableReplicas: Schema.optionalKey(Schema.Literal(0)),
      terminatingReplicas: Schema.optionalKey(Schema.Literal(0)),
    }),
  }),
);

type Pins = { manifestDigest: string; serviceUid: string; deploymentUid: string };
const observeCurrent = (
  requireReady: boolean,
  input: Inputs,
  expected: Pins,
  read: Read,
  now: () => number,
) =>
  Effect.gen(function* () {
    const pinned = yield* copy({ input, expected });
    const manifest = yield* render(pinned.input);
    if (manifest.manifestDigest !== pinned.expected.manifestDigest) return yield* deny();
    const { registration, namespaceUid, plan } = pinned.input.environment;
    const env = manifest.deployment.spec.template.spec.containers[0]?.env;
    if (!env) return yield* deny();
    const guarded: Read = (method, path) =>
      Effect.gen(function* () {
        const response = yield* read(method, path);
        const body = yield* copy(response.body);
        if (path.endsWith("/deployments/" + registration.serviceName)) {
          if (requireReady && !oneReady(body)) return yield* deny();
          yield* normalize(body, pinned.input, env).pipe(Effect.mapError(() => new Invalid({})));
        }
        return { status: response.status, body };
      });
    const result = yield* observeRunnerDeployment(
      guarded,
      {
        ...manifest,
        name: registration.serviceName,
        authorityId: plan.providerAuthorityId,
        namespaceUid,
        desiredReplicas: 1,
        serviceUid: pinned.expected.serviceUid,
        deploymentUid: pinned.expected.deploymentUid,
      },
      now,
    );
    if (!result.completeEnumeration || result.matchingHpaCount !== 0) return yield* deny();
    return { manifestDigest: manifest.manifestDigest, observedAt: result.observedAt };
  }).pipe(Effect.mapError(() => new Invalid({})));

export const checkRunnerManifest = (input: Inputs, expected: Pins, read: Read, now: () => number) =>
  observeCurrent(false, input, expected, read, now);

// One bounded controller sample, not a routing, serving or lifecycle grant.
// The shared observer checks desired replicas and observedGeneration on this GET.
export const observeReadyRunnerDeployment = (
  input: Inputs,
  expected: Pins,
  read: Read,
  now: () => number,
) =>
  observeCurrent(true, input, expected, read, now).pipe(
    Effect.map((sample) => ({ ...sample, oneReadyReplicaObserved: true as const })),
    Effect.timeout("30 seconds"),
    Effect.mapError(() => new Invalid({})),
  );
