import { TestClock } from "effect/testing";
import {
  renderRunnerManifest,
  checkRunnerManifest,
  observeReadyRunnerDeployment,
} from "./owned-runner-manifest";
import { expect, it } from "@effect/vitest";
import { Effect, Cause, Fiber, Deferred } from "effect";
import { workflowExecutionGroupDigest as digest } from "./owned-workflow-execution";
import { protectedRunnerNamespace as namespace } from "./owned-runner-hpa-admission";
import { checkRunnerEnvironment, renderRunnerEnvironment } from "./owned-runner-environment";
import type { RepositoryOwnedWorkflowProviderPlan as Plan } from "./owned-workflow-provider-plan";
// Synthetic plan vector shared with the inert runner configuration checks.
const plan: Plan = {
  attempt: {
    sessionId: "00000000-0000-4000-8000-000000000223",
    generation: 7,
    sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    checkout: "/tmp/synthetic",
    attemptId: "attempt-7",
  },
  resourceBindings: [
    { resource: "workflow-execution", providerResourceId: "execution-resource-test" },
  ],
  providerAuthorityId: "workflow-postgres-authority-test",
  executionDatabaseIdentity:
    "sha256:75f784ba42b591ef90456ebff214b4f6123215a3598659ebfaafc0ce2acc5da1",
  workflowStateBinding: {
    sessionId: "00000000-0000-4000-8000-000000000223",
    generation: 7,
    sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    artifactsDigest: "b958497e57dce9a70f84548c972042f1fe43bd9b624c11d07bd0b146281d9754",
    groupDigest: "22e84e47a1946ae3d09b71a74a99ec5440de5f450da12edd18b2eaae2d5c0fd3",
    ownershipRecordIds: {
      database: "p96d06f845774dd8202901aec2205b69f_db",
      applicationStore: "wf6911c4b5799f2e1821dbc8c_application",
      commandStore: "wf6911c4b5799f2e1821dbc8c_command",
      runStore: "wf6911c4b5799f2e1821dbc8c_run",
      clusterStore: "wf6911c4b5799f2e1821dbc8c_cluster",
    },
  },
  workflowRuntime: {
    sessionId: "00000000-0000-4000-8000-000000000223",
    generation: 7,
    sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    role: "ordinary-runner",
    apiEndpoint: "https://api.fixture.invalid",
    workflowGroupTarget:
      "workflow-execution:22e84e47a1946ae3d09b71a74a99ec5440de5f450da12edd18b2eaae2d5c0fd3",
    apiArtifactDigest: "sha256:7777777777777777777777777777777777777777777777777777777777777777",
    deployedManifestDigest:
      "sha256:88b1dad911b80d8b6bc4dc70181f4c7daab2e2014d369cee66ee73133ab6a993",
    schemaArtifactDigest: "sha256:9999999999999999999999999999999999999999999999999999999999999999",
    workflowContractCatalogDigest:
      "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    runnerAudience: "sheet-workflows",
    databaseCredentialSecretName: "wfpg-15779f2359fb41d0f1635728",
    runtimeBindings: {
      schemaVersion: 1,
      statePlanePolicy: "owned-admission",
      sessionId: "00000000-0000-4000-8000-000000000223",
      generation: 7,
      attemptId: "attempt-7",
      owner: "00000000-0000-4000-8000-000000000223",
      sourceRevision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      workflowClusterStorePrefix: "wf6911c4b5799f2e1821dbc8c_cluster",
      controllerUrl: "https://controller.fixture.invalid/owned%23route",
      triggers: [],
      smokeEnabled: true,
      smokeTargets: [],
      ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "smoke.echo" },
    },
  },
  runnerImageDigest: "sha256:5555555555555555555555555555555555555555555555555555555555555555",
  sourceSnapshotDigest: "6666666666666666666666666666666666666666666666666666666666666666",
};
const registration = {
  ...plan.attempt,
  namespace,
  namespaceUid: "fixture-namespace",
  serviceName: `runner-${plan.attempt.sessionId}-g7`,
  serviceAccount: namespace + "/runner",
  credentialName: "workload-identity" as const,
  oauthClientId: "fixture-client",
  providerResourceId: "execution-resource-test",
} as const;
const { checkout, ...record } = registration;
const input = {
  configuration: {
    authorityId: plan.providerAuthorityId,
    serverEndpoint: "postgres://workflow.tiara-stack-dev.svc.cluster.local:5432/workflow_control",
    controlDatabase: "workflow_control",
  },
  attempt: { ...plan.attempt, checkout },
  resources: structuredClone(plan.resourceBindings),
  namespaceUid: record.namespaceUid,
  plan,
  registration: record,
  planDigest: digest(plan),
  registrationDigest: digest(record),
};
const runtime = plan.workflowRuntime;
const bindings = runtime.runtimeBindings;
const withRuntime = (patch: Partial<typeof runtime>) => {
  const changed = { ...plan, workflowRuntime: { ...runtime, ...patch } };
  return { ...input, plan: changed, planDigest: digest(changed) };
};
const withBindings = (patch: Partial<typeof bindings>) =>
  withRuntime({ runtimeBindings: { ...bindings, ...patch } });
it.effect("renders ordered current runner settings with references only", () =>
  Effect.gen(function* () {
    const env = yield* renderRunnerEnvironment(input);
    expect(env.map((x) => x.name)).toEqual([
      "SHEET_WORKFLOWS_ROLE",
      "WORKFLOWS_STATE_PLANE_POLICY",
      "WORKFLOWS_TRIGGER_CONTROLLER_URL",
      "SHEET_AUTH_OAUTH_CLIENT_ID",
      "WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES",
      "WORKFLOWS_SMOKE_WORKFLOW_ENABLED",
      "WORKFLOWS_PREVIEW_SESSION_ID",
      "WORKFLOWS_PREVIEW_GENERATION",
      "WORKFLOWS_PREVIEW_ATTEMPT_ID",
      "WORKFLOWS_SOURCE_REVISION",
      "WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY",
      "WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST",
      "WORKFLOWS_PREVIEW_API_ENDPOINT",
      "WORKFLOWS_PREVIEW_GROUP_TARGET",
      "WORKFLOWS_PREVIEW_API_ARTIFACT_DIGEST",
      "WORKFLOWS_PREVIEW_MANIFEST_DIGEST",
      "WORKFLOWS_PREVIEW_SCHEMA_ARTIFACT_DIGEST",
      "WORKFLOWS_PREVIEW_CATALOG_DIGEST",
      "WORKFLOWS_OWNED_PREVIEW_BINDINGS",
      "WORKFLOWS_RUNNER_HOST",
      "WORKFLOWS_RUNNER_PORT",
      "WORKFLOWS_RUNNER_LISTEN_HOST",
      "WORKFLOWS_RUNNER_LISTEN_PORT",
      "POSTGRES_URL",
      "POD_NAMESPACE",
    ]);
    const values = Object.fromEntries(env.map((x) => [x.name, x.value]));
    expect(values).toMatchObject({
      SHEET_WORKFLOWS_ROLE: "runner",
      WORKFLOWS_STATE_PLANE_POLICY: "owned-admission",
      WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "",
      WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "true",
      WORKFLOWS_TRIGGER_CONTROLLER_URL: bindings.controllerUrl,
      SHEET_AUTH_OAUTH_CLIENT_ID: record.oauthClientId,
      WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify(bindings),
      WORKFLOWS_RUNNER_HOST: record.serviceName + "." + namespace + ".svc.cluster.local",
      WORKFLOWS_RUNNER_PORT: "34431",
    });
    expect(env.slice(-2)).toEqual([
      {
        name: "POSTGRES_URL",
        valueFrom: {
          secretKeyRef: {
            name: runtime.databaseCredentialSecretName,
            key: "POSTGRES_URL",
            optional: false,
          },
        },
      },
      { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
    ]);
    expect(yield* checkRunnerEnvironment(input, { env })).toEqual({ environmentMatches: true });
    const { ownedInertSmokeTarget, ...rest } = bindings;
    expect(ownedInertSmokeTarget?.target).toBe("smoke.echo");
    const idle = withRuntime({
      runtimeBindings: { ...rest, controllerUrl: "", smokeEnabled: false },
    });
    const off = yield* renderRunnerEnvironment(idle);
    expect(off.find((x) => x.name === "WORKFLOWS_SMOKE_WORKFLOW_ENABLED")?.value).toBe("false");
    const defaults = off.map((x) => (x.value === "" ? { name: x.name } : x));
    yield* checkRunnerEnvironment(idle, {
      env: [
        ...defaults.slice(0, -1),
        {
          name: "POD_NAMESPACE",
          valueFrom: { fieldRef: { apiVersion: "v1", fieldPath: "metadata.namespace" } },
        },
      ],
    });
  }),
);
it.effect("refuses changed pins, invalid registrations and unsafe plan values", () =>
  Effect.gen(function* () {
    const reject = (candidate: Parameters<typeof renderRunnerEnvironment>[0]) =>
      Effect.isFailure(renderRunnerEnvironment(candidate));
    for (const patch of [
      { generation: 8 },
      { attemptId: "other" },
      { sourceRevision: "other" },
      { sessionId: "other" },
      { checkout: "other" },
    ])
      expect(yield* reject({ ...input, attempt: { ...input.attempt, ...patch } })).toBe(true);
    for (const patch of [
      { serviceName: "other" },
      { namespaceUid: "other" },
      { serviceAccount: "other/runner" },
      { oauthClientId: "$(POD_NAMESPACE)" },
      { providerResourceId: "other" },
      { sourceRevision: "other" },
    ]) {
      const changed = { ...record, ...patch };
      expect(
        yield* reject({ ...input, registration: changed, registrationDigest: digest(changed) }),
      ).toBe(true);
    }
    for (const candidate of [
      { ...input, registration: { ...record, oauthClientId: "other" } },
      { ...input, resources: [] },
      { ...input, configuration: { ...input.configuration, authorityId: "other" } },
      { ...input, plan: { ...plan, executionDatabaseIdentity: "sha256:" + "f".repeat(64) } },
      {
        ...input,
        plan: {
          ...plan,
          workflowRuntime: { ...runtime, deployedManifestDigest: "sha256:" + "f".repeat(64) },
        },
      },
      withRuntime({ workflowGroupTarget: "workflow-execution:other" }),
      withRuntime({ deployedManifestDigest: "sha256:" + "0".repeat(64) }),
      withRuntime({ apiEndpoint: "http://fixture.invalid" }),
      withBindings({ controllerUrl: "https://fixture.invalid?" }),
      withBindings({ controllerUrl: "https://fixture.invalid/$$" }),
      withBindings({ controllerUrl: "" }),
      withBindings({ workflowClusterStorePrefix: "other" }),
      withBindings({ owner: "other" }),
      withBindings({ smokeEnabled: false }),
      withBindings({ smokeTargets: ["outside"] }),
      withBindings({ triggers: [{ name: "autoCheckin", targets: ["outside"] }] }),
    ])
      expect(yield* reject(candidate)).toBe(true);
  }),
);
it.effect("compares a fresh projection and rejects every reorder, override or omission", () =>
  Effect.gen(function* () {
    const env = yield* renderRunnerEnvironment(input);
    const replace = (index: number, value: unknown) =>
      env.map((x, i) => (i === (index + env.length) % env.length ? value : x));
    const reject = (actual: unknown) => Effect.isFailure(checkRunnerEnvironment(input, actual));
    for (const [i, x] of env.entries()) {
      expect(yield* reject({ env: env.filter((_, j) => j !== i) })).toBe(true);
      expect(yield* reject({ env: [...env, x] })).toBe(true);
      expect(yield* reject({ env: replace(i, { ...x, value: "private" }) })).toBe(true);
    }
    expect(yield* reject({ env: [...env].reverse() })).toBe(true);
    expect(yield* reject({ env, envFrom: [] })).toBe(true);
    expect(
      yield* reject({
        env: replace(-1, {
          name: "POD_NAMESPACE",
          valueFrom: { fieldRef: { apiVersion: "v2", fieldPath: "metadata.namespace" } },
        }),
      }),
    ).toBe(true);
    expect(
      yield* reject({
        env: replace(-2, {
          name: "POSTGRES_URL",
          valueFrom: {
            configMapKeyRef: { name: runtime.databaseCredentialSecretName, key: "POSTGRES_URL" },
          },
        }),
      }),
    ).toBe(true);
    const first = env[0];
    if (!first) return yield* Effect.die("empty");
    const operation = checkRunnerEnvironment(input, { env });
    first.value = "private";
    expect(JSON.stringify(yield* Effect.flip(operation))).not.toContain("private");
    expect((yield* renderRunnerEnvironment(input))[0]?.value).toBe("runner");
  }),
);

const settings = {
  runnerImageRepository: "registry.fixture.invalid/sheet-workflows-runner-development",
  cpuRequestMillicores: 100,
  cpuLimitMillicores: 500,
  memoryRequestMiB: 256,
  memoryLimitMiB: 1024,
  workspaceStorageMiB: 128,
};
const projection = {
  sessionId: record.sessionId,
  generation: record.generation,
  role: "sheet-workflows-runner",
  serviceAccount: record.serviceAccount,
  credentialName: "workload-identity",
  kind: "projected",
  audience: "sheet-workflows",
  expirationSeconds: 600,
  tokenPath: "token",
  name: "preview-00000000-sheet-workflows-runner",
  mountPath: "/var/run/tiara-preview/" + record.sessionId + "/7/sheet-workflows-runner",
} as const;
const manifestInput = {
  environment: input,
  configuration: settings,
  projection,
  ownerTokenDigest: "d".repeat(64),
};
type Manifest = Effect.Success<ReturnType<typeof renderRunnerManifest>>;
const resources = (
  m: Manifest,
  change?: (pod: Manifest["deployment"]["spec"]["template"]["spec"]) => void,
) => {
  const dep = structuredClone(m.deployment);
  change?.(dep.spec.template.spec);
  const bodies: unknown[] = [
    {
      kind: "Namespace",
      apiVersion: "v1",
      metadata: {
        name: namespace,
        uid: record.namespaceUid,
        resourceVersion: "1",
        annotations: { "tiara-stack.io/owned-workflow-authority": plan.providerAuthorityId },
      },
    },
    {
      ...m.service,
      metadata: { ...m.service.metadata, uid: "service", resourceVersion: "2" },
      spec: { ...m.service.spec, clusterIP: "10.0.0.2" },
    },
    {
      ...dep,
      metadata: { ...dep.metadata, uid: "workload", resourceVersion: "3", generation: 1 },
      status: { observedGeneration: 1 },
    },
    ...[
      ["apps/v1", "ReplicaSetList"],
      ["v1", "PodList"],
      ["autoscaling/v2", "HorizontalPodAutoscalerList"],
    ].map(([apiVersion, kind]) => ({
      apiVersion,
      kind,
      metadata: { resourceVersion: "4" },
      items: [],
    })),
  ];
  return bodies;
};
const observe = (
  m: Manifest,
  source = manifestInput,
  override: Record<string, string> = {},
  change?: (pod: Manifest["deployment"]["spec"]["template"]["spec"]) => void,
) => {
  const bodies = resources(m, change);
  return checkRunnerManifest(
    source,
    {
      manifestDigest: m.manifestDigest,
      serviceUid: "service",
      deploymentUid: "workload",
      ...override,
    },
    (method) => {
      expect(method).toBe("GET");
      return Effect.succeed({ status: 200, body: bodies.shift() });
    },
    () => 100,
  );
};
it.effect("binds both current objects to one namespace and generation", () =>
  Effect.gen(function* () {
    const m = yield* renderRunnerManifest(manifestInput);
    expect(m).toEqual(yield* renderRunnerManifest(manifestInput));
    expect(m.manifestDigest).toBe(
      "35822e2163d0aa6e0998d68e3f6218fa02f7d520a62eff5190c3be027fb1e0ce",
    );
    expect(m.service.spec.selector).toEqual(m.deployment.spec.selector.matchLabels);
    expect(m.service.spec.ports).toEqual([
      { name: "runner-source", port: 34431, targetPort: "runner-source", protocol: "TCP" },
    ]);
    expect(yield* observe(m)).toEqual({ manifestDigest: m.manifestDigest, observedAt: 100 });
    const { ownedInertSmokeTarget, ...rest } = bindings;
    expect(ownedInertSmokeTarget).toBeDefined();
    const idle = {
      ...manifestInput,
      environment: withRuntime({
        runtimeBindings: { ...rest, controllerUrl: "", smokeEnabled: false },
      }),
    };
    const other = yield* renderRunnerManifest(idle);
    expect(other.manifestDigest).not.toBe(m.manifestDigest);
    yield* observe(other, idle);
    expect(yield* Effect.isFailure(observe(other))).toBe(true);
  }),
);

it.effect("requires the exact projected runner identity and bounded development resources", () =>
  Effect.gen(function* () {
    for (const change of [
      { sessionId: "other" },
      { generation: 8 },
      { serviceAccount: namespace + "/other" },
      { mountPath: projection.mountPath.replace("/7/", "/") },
      { name: "other" },
      { audience: "other" },
      { role: "other" },
      { tokenPath: "private" },
      { expirationSeconds: 900 },
    ]) {
      const candidate = structuredClone(manifestInput);
      Object.assign(candidate.projection, change);
      expect(yield* Effect.isFailure(renderRunnerManifest(candidate))).toBe(true);
    }
    for (const change of [
      { cpuLimitMillicores: 40 },
      { cpuRequestMillicores: 600 },
      { memoryRequestMiB: 2048 },
      { workspaceStorageMiB: 0 },
      { runnerImageRepository: "registry.prod.invalid/sheet-workflows-runner-development" },
    ]) {
      expect(
        yield* Effect.isFailure(
          renderRunnerManifest({ ...manifestInput, configuration: { ...settings, ...change } }),
        ),
      ).toBe(true);
    }
    const m = yield* renderRunnerManifest(manifestInput);
    for (const override of [
      { manifestDigest: "0".repeat(64) },
      { serviceUid: "workload" },
      { deploymentUid: "other" },
      { serviceUid: "" },
    ]) {
      expect(yield* Effect.isFailure(observe(m, manifestInput, override))).toBe(true);
    }
    expect(
      yield* Effect.isFailure(observe(m, { ...manifestInput, ownerTokenDigest: "e".repeat(64) })),
    ).toBe(true);
  }),
);

it.effect("rejects changed objects even when their annotations still match", () =>
  Effect.gen(function* () {
    const canonical = yield* renderRunnerManifest(manifestInput);
    for (const change of [
      (m: Manifest) => Object.assign(m.service.spec, { type: "NodePort" }),
      (m: Manifest) => Object.assign(m.service.spec.ports[0] ?? {}, { port: 80 }),
      (m: Manifest) => Object.assign(m.service.spec, { selector: {} }),
      (m: Manifest) => Object.assign(m.service.metadata, { labels: {} }),
      (m: Manifest) => Object.assign(m.deployment.metadata, { annotations: {} }),
      (m: Manifest) => Object.assign(m.deployment.spec.template.metadata, { labels: {} }),
      (m: Manifest) => Object.assign(m.deployment.spec, { replicas: 2 }),
    ]) {
      const altered = structuredClone(canonical);
      change(altered);
      expect(yield* Effect.isFailure(observe(altered))).toBe(true);
    }
    const pod = canonical.deployment.spec.template.spec;
    const [container] = pod.containers;
    if (!container) return yield* Effect.die("missing runner");
    for (const change of [
      { image: "private" },
      { securityContext: {} },
      { volumeMounts: [] },
      { readinessProbe: {} },
      { livenessProbe: {} },
      { resources: {} },
      { env: container.env.slice(2) },
      { envFrom: [] },
      { ports: [] },
    ]) {
      const failure = yield* Effect.flip(
        observe(canonical, manifestInput, {}, (p) => Object.assign(p.containers[0] ?? {}, change)),
      );
      expect(JSON.stringify(failure)).not.toContain("private");
    }
    for (const change of [
      { containers: [container, container] },
      { automountServiceAccountToken: true },
      { volumes: [] },
      { serviceAccountName: "other" },
      { securityContext: {} },
    ]) {
      expect(
        yield* Effect.isFailure(
          observe(canonical, manifestInput, {}, (p) => Object.assign(p, change)),
        ),
      ).toBe(true);
    }
    expect(yield* renderRunnerManifest(manifestInput)).toEqual(canonical);
  }),
);

it.effect("normalizes only supported defaults on a private observation copy", () =>
  Effect.gen(function* () {
    const m = yield* renderRunnerManifest(manifestInput);
    const defaults =
      (mode: number) => (pod: Manifest["deployment"]["spec"]["template"]["spec"]) => {
        const [c] = pod.containers;
        const projected = pod.volumes[1]?.projected;
        if (!c || !projected) throw new Error("missing fixture");
        Object.assign(projected, { defaultMode: mode });
        Object.assign(c.readinessProbe, { successThreshold: 1 });
        Object.assign(c.readinessProbe.httpGet, { scheme: "HTTP" });
        Object.assign(c, {
          env: c.env.map((entry) => (entry.value === "" ? { name: entry.name } : entry)),
        });
      };
    yield* observe(m, manifestInput, {}, defaults(420));
    expect(yield* Effect.isFailure(observe(m, manifestInput, {}, defaults(511)))).toBe(true);
  }),
);

it.effect(
  "keeps observed mutations separate from the expected manifest and rejects forged pins before GET",
  () =>
    Effect.gen(function* () {
      const candidate = structuredClone(manifestInput);
      const m = yield* renderRunnerManifest(candidate);
      m.deployment.spec.template.spec.containers[0]?.env.pop();
      expect(yield* Effect.isFailure(observe(m, candidate))).toBe(true);
      expect((yield* renderRunnerManifest(candidate)).manifestDigest).toBe(m.manifestDigest);
      let calls = 0;
      const operation = checkRunnerManifest(
        candidate,
        { serviceUid: "svc", deploymentUid: "dep", manifestDigest: m.manifestDigest },
        () => {
          calls++;
          return Effect.die("unexpected read");
        },
        () => 100,
      );
      candidate.configuration.cpuLimitMillicores = 600;
      expect(yield* Effect.isFailure(operation)).toBe(true);
      expect(calls).toBe(0);
    }),
);

const readyStatus = {
  observedGeneration: 1,
  updatedReplicas: 1,
  readyReplicas: 1,
  availableReplicas: 1,
};
const sample = (
  m: Manifest,
  status: unknown,
  options: {
    change?: (rows: unknown[]) => void;
    pins?: Record<string, string>;
    calls?: string[];
    onInventory?: () => void;
  } = {},
) => {
  const bodies = resources(m);
  const dep = bodies[2];
  if (typeof dep !== "object" || !dep) throw new Error("missing fixture");
  Object.assign(dep, { status });
  options.change?.(bodies);
  return observeReadyRunnerDeployment(
    manifestInput,
    {
      manifestDigest: m.manifestDigest,
      serviceUid: "service",
      deploymentUid: "workload",
      ...options.pins,
    },
    (method, path) => {
      expect(method).toBe("GET");
      options.calls?.push(path);
      if (path.includes("/replicasets")) options.onInventory?.();
      return Effect.succeed({ status: 200, body: bodies.shift() });
    },
    () => 100,
  );
};
it.effect("distinguishes exact manifest identity from one ready controller sample", () =>
  Effect.gen(function* () {
    const m = yield* renderRunnerManifest(manifestInput);
    yield* observe(m);
    for (const status of [
      readyStatus,
      { ...readyStatus, replicas: 1, unavailableReplicas: 0, terminatingReplicas: 0 },
    ]) {
      const calls: string[] = [];
      expect(yield* sample(m, status, { calls })).toEqual({
        manifestDigest: m.manifestDigest,
        observedAt: 100,
        oneReadyReplicaObserved: true,
      });
      expect(calls.filter((path) => path.includes("/deployments/"))).toHaveLength(1);
    }
    for (const status of [
      undefined,
      null,
      { observedGeneration: 1 },
      { ...readyStatus, observedGeneration: 2 },
    ]) {
      expect(yield* Effect.isFailure(sample(m, status))).toBe(true);
    }
    for (const field of [
      "updatedReplicas",
      "readyReplicas",
      "availableReplicas",
      "replicas",
      "unavailableReplicas",
      "terminatingReplicas",
    ]) {
      const zero = field === "unavailableReplicas" || field === "terminatingReplicas";
      for (const value of [zero ? 1 : 0, 2, -1, null, "1", 0.5]) {
        expect(yield* Effect.isFailure(sample(m, { ...readyStatus, [field]: value })), field).toBe(
          true,
        );
      }
    }
  }),
);
it.effect("rejects unrelated or ambiguous evidence even with ready counts", () =>
  Effect.gen(function* () {
    const m = yield* renderRunnerManifest(manifestInput);
    for (const pins of [
      { serviceUid: "other" },
      { deploymentUid: "other" },
      { manifestDigest: "e".repeat(64) },
    ]) {
      expect(yield* Effect.isFailure(sample(m, readyStatus, { pins }))).toBe(true);
    }
    const meta = {
      namespace,
      name: "other",
      uid: "foreign",
      resourceVersion: "4",
      labels: m.deployment.metadata.labels,
    };
    const page = (kind: string, item: unknown) => ({
      kind: kind + "List",
      apiVersion: kind === "Pod" ? "v1" : "autoscaling/v2",
      metadata: { resourceVersion: "4" },
      items: [item],
    });
    const hpa = {
      kind: "HorizontalPodAutoscaler",
      apiVersion: "autoscaling/v2",
      metadata: meta,
      spec: {
        scaleTargetRef: { kind: "Deployment", apiVersion: "apps/v1", name: record.serviceName },
      },
    };
    const foreign = { kind: "Pod", apiVersion: "v1", metadata: meta, status: { phase: "Running" } };
    for (const [index, value] of [
      [
        2,
        {
          ...m.deployment,
          metadata: {
            ...m.deployment.metadata,
            uid: "workload",
            generation: 1,
            resourceVersion: "3",
            deletionTimestamp: "now",
          },
          status: readyStatus,
        },
      ],
      [4, undefined],
      [4, page("Pod", foreign)],
      [5, page("HorizontalPodAutoscaler", hpa)],
    ] as const) {
      expect(
        yield* Effect.isFailure(
          sample(m, readyStatus, {
            change: (rows) => {
              rows[index] = value;
            },
          }),
        ),
      ).toBe(true);
    }
    const drift = structuredClone(m);
    drift.deployment.spec.replicas = 2;
    expect(yield* Effect.isFailure(sample(drift, readyStatus))).toBe(true);
    const status = { ...readyStatus };
    yield* sample(m, status, {
      onInventory: () => {
        status.readyReplicas = 0;
      },
    });
    expect(status.readyReplicas).toBe(0);
  }),
);
it.effect("bounds the whole observation and preserves interruption without retry", () =>
  Effect.gen(function* () {
    const m = yield* renderRunnerManifest(manifestInput);
    const pins = {
      manifestDigest: m.manifestDigest,
      serviceUid: "service",
      deploymentUid: "workload",
    };
    const error = yield* Effect.flip(
      observeReadyRunnerDeployment(
        manifestInput,
        pins,
        () => Effect.fail(new Error("private")),
        () => 100,
      ),
    );
    expect(JSON.stringify(error)).not.toContain("private");
    const rows = resources(m);
    let calls = 0;
    const gate = yield* Deferred.make<void>();
    const slow = observeReadyRunnerDeployment(
      manifestInput,
      pins,
      () => {
        calls++;
        return calls === 1
          ? Deferred.await(gate).pipe(Effect.as({ status: 200, body: rows.shift() }))
          : Effect.never;
      },
      () => 100,
    );
    const fiber = yield* Effect.forkChild(slow);
    yield* TestClock.adjust(20000);
    yield* Deferred.succeed(gate, undefined);
    yield* TestClock.adjust(10000);
    expect((yield* Fiber.await(fiber))._tag).toBe("Failure");
    expect(calls).toBe(2);
    const blocked = yield* Effect.forkChild(
      observeReadyRunnerDeployment(
        manifestInput,
        pins,
        () => Effect.never,
        () => 100,
      ),
    );
    yield* TestClock.adjust(1);
    yield* Fiber.interrupt(blocked);
    const exit = yield* Fiber.await(blocked);
    expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  }),
);
