import { expect, it } from "@effect/vitest";
import { Effect } from "effect";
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
