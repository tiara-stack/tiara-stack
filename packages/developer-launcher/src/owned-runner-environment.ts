import { isDeepStrictEqual as same } from "node:util";
import { Effect, Schema } from "effect";
import { protectedRunnerNamespace } from "./owned-runner-hpa-admission";
import { workflowExecutionGroupDigest } from "./owned-workflow-execution";
import { ownedWorkflowPostgresIdentityForPlan } from "./owned-workflow-postgres";
import {
  RepositoryOwnedWorkflowProviderPlanSchema,
  repositoryOwnedWorkflowProviderPlanMatchesAttempt,
  type RepositoryOwnedWorkflowProviderPlan as Plan,
} from "./owned-workflow-provider-plan";

const text = Schema.NonEmptyString.check(Schema.isTrimmed());
const registrationSchema = Schema.Struct({
  sessionId: text,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  attemptId: text,
  sourceRevision: text,
  providerResourceId: text,
  namespace: Schema.Literal(protectedRunnerNamespace),
  namespaceUid: text,
  serviceName: text,
  serviceAccount: Schema.String.check(
    Schema.isPattern(/^tiara-owned-preview-runners\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
  ),
  credentialName: Schema.Literal("workload-identity"),
  oauthClientId: text,
});
type Registration = typeof registrationSchema.Type;
type Inputs = {
  configuration: Parameters<typeof ownedWorkflowPostgresIdentityForPlan>[0];
  attempt: Plan["attempt"];
  resources: Plan["resourceBindings"];
  namespaceUid: string;
  planDigest: string;
  registrationDigest: string;
  plan: Plan;
  registration: Registration;
};
class Invalid extends Schema.TaggedErrorClass<Invalid>()("RunnerEnvironmentUnverified", {}) {}
const deny = () => Effect.fail(new Invalid({}));
const strict = { onExcessProperty: "error" } as const;
const validController = (raw: string) => {
  if (!/^https:\/\/[^/@]+(?:\/|$)/u.test(raw) || /[?#\\\s]/u.test(raw)) return false;
  const url = URL.parse(raw);
  return url !== null && !url.username && !url.password;
};
const validMode = (plan: Plan) => {
  const b = plan.workflowRuntime.runtimeBindings;
  if (b.triggers.length || b.smokeTargets.length) return false;
  if (b.smokeEnabled)
    return b.ownedInertSmokeTarget !== undefined && validController(b.controllerUrl);
  return (
    b.ownedInertSmokeTarget === undefined &&
    (b.controllerUrl === "" || validController(b.controllerUrl))
  );
};
const validDeployment = (plan: Plan) => {
  const r = plan.workflowRuntime;
  return [
    /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?$/.test(r.apiEndpoint),
    URL.canParse(r.apiEndpoint),
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      plan.attempt.sessionId,
    ),
    /^(?:[a-f0-9]{40}|sha256:[a-f0-9]{64})$/.test(plan.attempt.sourceRevision),
    !/^(?:sha256:)?0+$/.test(plan.attempt.sourceRevision),
    [
      plan.sourceSnapshotDigest,
      plan.runnerImageDigest,
      plan.workflowStateBinding.groupDigest,
      r.apiArtifactDigest,
      r.deployedManifestDigest,
      r.workflowContractCatalogDigest,
      r.schemaArtifactDigest,
    ].every((value) => !/(?:^|:)0+$/.test(value)),
  ].every(Boolean);
};
const matches = (r: Registration, input: Inputs, resource: string) => {
  const a = input.attempt;
  return [
    r.sessionId === a.sessionId,
    r.generation === a.generation,
    r.sourceRevision === a.sourceRevision,
    r.attemptId === a.attemptId,
    r.providerResourceId === resource,
    r.namespaceUid === input.namespaceUid,
    r.serviceName === `runner-${a.sessionId}-g${a.generation}`,
    r.serviceName.length <= 63,
  ].every(Boolean);
};
const ownedWorkflowRunnerServicePort = 34431;
const entries = (plan: Plan, registration: Registration) => {
  const env = [
    { name: "SHEET_WORKFLOWS_ROLE", value: "runner" },
    { name: "WORKFLOWS_STATE_PLANE_POLICY", value: "owned-admission" },
    {
      name: "WORKFLOWS_TRIGGER_CONTROLLER_URL",
      value: plan.workflowRuntime.runtimeBindings.controllerUrl,
    },
    { name: "SHEET_AUTH_OAUTH_CLIENT_ID", value: registration.oauthClientId },
    { name: "WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES", value: "" },
    {
      name: "WORKFLOWS_SMOKE_WORKFLOW_ENABLED",
      value: plan.workflowRuntime.runtimeBindings.smokeEnabled ? "true" : "false",
    },
    { name: "WORKFLOWS_PREVIEW_SESSION_ID", value: plan.attempt.sessionId },
    { name: "WORKFLOWS_PREVIEW_GENERATION", value: String(plan.attempt.generation) },
    { name: "WORKFLOWS_PREVIEW_ATTEMPT_ID", value: plan.attempt.attemptId },
    { name: "WORKFLOWS_SOURCE_REVISION", value: plan.attempt.sourceRevision },
    {
      name: "WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY",
      value: plan.executionDatabaseIdentity,
    },
    {
      name: "WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST",
      value: plan.workflowStateBinding.groupDigest,
    },
    { name: "WORKFLOWS_PREVIEW_API_ENDPOINT", value: plan.workflowRuntime.apiEndpoint },
    { name: "WORKFLOWS_PREVIEW_GROUP_TARGET", value: plan.workflowRuntime.workflowGroupTarget },
    {
      name: "WORKFLOWS_PREVIEW_API_ARTIFACT_DIGEST",
      value: plan.workflowRuntime.apiArtifactDigest,
    },
    {
      name: "WORKFLOWS_PREVIEW_MANIFEST_DIGEST",
      value: plan.workflowRuntime.deployedManifestDigest,
    },
    {
      name: "WORKFLOWS_PREVIEW_SCHEMA_ARTIFACT_DIGEST",
      value: plan.workflowRuntime.schemaArtifactDigest,
    },
    {
      name: "WORKFLOWS_PREVIEW_CATALOG_DIGEST",
      value: plan.workflowRuntime.workflowContractCatalogDigest,
    },
    {
      name: "WORKFLOWS_OWNED_PREVIEW_BINDINGS",
      value: JSON.stringify(plan.workflowRuntime.runtimeBindings),
    },
    {
      name: "WORKFLOWS_RUNNER_HOST",
      value: `${registration.serviceName}.${registration.namespace}.svc.cluster.local`,
    },
    { name: "WORKFLOWS_RUNNER_PORT", value: String(ownedWorkflowRunnerServicePort) },
    { name: "WORKFLOWS_RUNNER_LISTEN_HOST", value: "0.0.0.0" },
    { name: "WORKFLOWS_RUNNER_LISTEN_PORT", value: String(ownedWorkflowRunnerServicePort) },
    {
      name: "POSTGRES_URL",
      valueFrom: {
        secretKeyRef: {
          name: plan.workflowRuntime.databaseCredentialSecretName,
          key: "POSTGRES_URL",
          optional: false,
        },
      },
    },
    { name: "POD_NAMESPACE", valueFrom: { fieldRef: { fieldPath: "metadata.namespace" } } },
  ];
  return env;
};

// The caller authenticates both canonical digests independently, pins the
// current namespace and allocation, and supplies immutable JSON snapshots.
// Reject all dollar expansion (including $$), even in serialized bindings.
export const renderRunnerEnvironment = (input: Inputs) =>
  Effect.gen(function* () {
    const pinned = yield* Effect.try({
      try: () => structuredClone(input),
      catch: () => new Invalid({}),
    });
    const plan = yield* Schema.decodeUnknownEffect(RepositoryOwnedWorkflowProviderPlanSchema)(
      pinned.plan,
      strict,
    );
    const registration = yield* Schema.decodeUnknownEffect(registrationSchema)(
      pinned.registration,
      strict,
    );
    if (
      workflowExecutionGroupDigest(plan) !== pinned.planDigest ||
      workflowExecutionGroupDigest(registration) !== pinned.registrationDigest
    )
      return yield* deny();
    if (!repositoryOwnedWorkflowProviderPlanMatchesAttempt(plan, pinned.attempt, pinned.resources))
      return yield* deny();
    if (!validDeployment(plan) || !validMode(plan)) return yield* deny();
    const id = yield* ownedWorkflowPostgresIdentityForPlan(pinned.configuration, plan);
    if (!matches(registration, pinned, id.providerResourceId)) return yield* deny();
    const env = entries(plan, registration);
    if (env.some((entry) => entry.value?.includes("$") || entry.value?.includes("\0")))
      return yield* deny();
    return env;
  }).pipe(Effect.mapError(() => new Invalid({})));

const equivalent = (expected: ReturnType<typeof entries>[number], actual: unknown) => {
  if (same(expected, actual)) return true;
  if (
    expected.value === "" &&
    (expected.name === "WORKFLOWS_TRIGGER_CONTROLLER_URL" ||
      expected.name === "WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES")
  )
    return same(actual, { name: expected.name });
  return (
    expected.name === "POD_NAMESPACE" &&
    same(actual, {
      name: expected.name,
      valueFrom: { fieldRef: { fieldPath: "metadata.namespace", apiVersion: "v1" } },
    })
  );
};

// Compare only the env/envFrom projection of one authenticated container.
// Image defaults, service links, referenced data and workload identity are
// separate supervisor checks. No prior-stop compatibility for admission.
export const checkRunnerEnvironment = (input: Inputs, observed: unknown) =>
  Effect.gen(function* () {
    const copy = yield* Effect.try({
      try: () => structuredClone(observed),
      catch: () => new Invalid({}),
    });
    const projection = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ env: Schema.Array(Schema.Unknown) }),
    )(copy, strict);
    const expected = yield* renderRunnerEnvironment(input);
    if (
      projection.env.length !== expected.length ||
      !expected.every((entry, i) => equivalent(entry, projection.env[i]))
    )
      return yield* deny();
    return { environmentMatches: true as const };
  }).pipe(Effect.mapError(() => new Invalid({})));
