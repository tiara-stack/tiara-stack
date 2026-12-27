import { Schema } from "effect";

import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import { WorkflowExecutionEvidenceBindingSchema } from "./owned-workflow-execution";
import {
  OwnedWorkflowProviderResourceBindingsSchema,
  type OwnedWorkflowProviderResourceBinding,
} from "./owned-workflow-provider-evidence";

/** Non-secret identity needed to reconstruct one owned provider attempt after restart. */
export const RepositoryOwnedWorkflowProviderPlanSchema = Schema.Struct({
  attempt: Schema.Struct({
    sessionId: Schema.NonEmptyString,
    generation: Schema.Int.check(Schema.isGreaterThan(0)),
    attemptId: Schema.NonEmptyString,
    sourceRevision: Schema.NonEmptyString,
    checkout: Schema.NonEmptyString,
  }),
  resourceBindings: OwnedWorkflowProviderResourceBindingsSchema,
  providerAuthorityId: Schema.NonEmptyString,
  executionDatabaseIdentity: Schema.NonEmptyString,
  workflowStateBinding: WorkflowExecutionEvidenceBindingSchema,
  workflowRuntime: Schema.Struct({
    sessionId: Schema.NonEmptyString,
    generation: Schema.Int.check(Schema.isGreaterThan(0)),
    sourceRevision: Schema.NonEmptyString,
    role: Schema.Literal("ordinary-runner"),
    apiEndpoint: Schema.NonEmptyString,
    workflowGroupTarget: Schema.String.check(
      Schema.isPattern(/^workflow-execution:[A-Za-z0-9._:-]{1,512}$/),
    ),
    apiArtifactDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    deployedManifestDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    schemaArtifactDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    workflowContractCatalogDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    runnerAudience: Schema.Literal("sheet-workflows"),
    databaseCredentialSecretName: Schema.String.check(Schema.isPattern(/^wfpg-[a-f0-9]{24}$/)),
    runtimeBindings: OwnedPreviewRuntimeBindingsSchema,
  }),
  runnerImageDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  sourceSnapshotDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});

export type RepositoryOwnedWorkflowProviderPlan =
  typeof RepositoryOwnedWorkflowProviderPlanSchema.Type;

type Attempt = RepositoryOwnedWorkflowProviderPlan["attempt"];
const uniqueResources = (bindings: readonly OwnedWorkflowProviderResourceBinding[]) => {
  const byName = new Map(bindings.map((b) => [b.resource, b.providerResourceId]));
  const ids = bindings.flatMap((b) =>
    b.providerResourceId === null ? [] : [b.providerResourceId],
  );
  return byName.size === bindings.length && new Set(ids).size === ids.length ? byName : undefined;
};
export const repositoryOwnedWorkflowProviderPlanMatchesAttempt = (
  plan: RepositoryOwnedWorkflowProviderPlan,
  attempt: Attempt,
  bindings: readonly OwnedWorkflowProviderResourceBinding[],
) => {
  const expected = uniqueResources(bindings);
  return (
    workflowPlanBindingsAgree(plan) &&
    plan.attempt.sessionId === attempt.sessionId &&
    plan.attempt.generation === attempt.generation &&
    plan.attempt.sourceRevision === attempt.sourceRevision &&
    plan.attempt.checkout === attempt.checkout &&
    plan.attempt.attemptId === attempt.attemptId &&
    expected !== undefined &&
    uniqueResources(plan.resourceBindings)?.size === expected.size &&
    plan.resourceBindings.every((b) => expected.get(b.resource) === b.providerResourceId)
  );
};

export const workflowPlanBindingsAgree = (plan: RepositoryOwnedWorkflowProviderPlan) => {
  const attempt = plan.attempt;
  const runtime = plan.workflowRuntime;
  const nested = runtime.runtimeBindings;
  const sameAttempt = [plan.workflowStateBinding, runtime, nested].every(
    (value) =>
      value.sessionId === attempt.sessionId &&
      value.generation === attempt.generation &&
      value.sourceRevision === attempt.sourceRevision,
  );
  return (
    sameAttempt &&
    nested.attemptId === attempt.attemptId &&
    nested.owner === attempt.sessionId &&
    runtime.workflowGroupTarget === "workflow-execution:" + plan.workflowStateBinding.groupDigest &&
    nested.workflowClusterStorePrefix === plan.workflowStateBinding.ownershipRecordIds.clusterStore
  );
};
