import { isDeepStrictEqual as same } from "node:util";
import { resolve } from "node:path";
import { Effect, Redacted, Schema } from "effect";
import { digestIdentity, PreviewSessionSchema } from "./preview-sessions";
import {
  RepositoryOwnedWorkflowProviderPlanSchema as Plan,
  repositoryOwnedWorkflowProviderPlanMatchesAttempt,
} from "./owned-workflow-provider-plan";
import {
  credentialReferencesMatchAuthority,
  PreviewWorkflowApiAuthorityPayloadSchema as Authority,
  validateAuthorityPayload,
} from "./preview-workflow-api-authority";

const text = Schema.String.check(Schema.isPattern(/^[^\s\p{Cc}]+$/u));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const assignment = Schema.Struct({
  sessionId: text,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  role: Schema.Literal("sheet-workflows-api"),
  credentialName: Schema.Literal("workload-identity"),
  serviceAccount: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+\/[a-z0-9-]+$/)),
  oauthClientId: text,
});
const scope = Schema.Struct({
  assignment,
  attempt: Plan.fields.attempt,
  planDigest: digest,
  owner: text,
  ownerIdentityDigest: digest,
  clientReference: text,
  workloadReference: text,
  databaseReference: text,
  authIssuer: text,
});
const credentials = Schema.Struct({
  authIssuer: text,
  oauthClientId: text,
  oauthClientSecret: Schema.Redacted(Schema.NonEmptyString),
  trustedDelegationClientIds: Schema.NonEmptyArray(text),
  botGatewayServiceId: text,
  botGatewayOAuthClientId: text,
  autoCheckinServiceId: text,
  autoCheckinOAuthClientId: text,
});
const grant = Schema.Struct({
  ...scope.fields,
  grantId: text,
  version: Schema.Int.check(Schema.isGreaterThan(0)),
  issuedAt: Schema.Int.check(Schema.isGreaterThan(0)),
  expiresAt: Schema.Int,
  credentials,
});
const evidence = Schema.Struct({
  authority: Authority,
  session: PreviewSessionSchema,
  assignment,
  ownerIdentityDigest: digest,
  attempt: Plan.fields.attempt,
  state: Schema.Literals(["starting", "ready"]),
  plan: Plan,
  planDigest: digest,
  revision: Schema.Literal(1),
  resourceBindings: Plan.fields.resourceBindings,
  eligible: Schema.Literal(true),
  validUntil: Schema.Int,
});
const request = Schema.Struct({
  expected: evidence,
  checkout: text,
  ownerIdentity: text,
  references: Schema.Struct({
    "internal-oauth-client": text,
    "workload-identity": text,
    "workflow-database": text,
  }),
});
type Scope = typeof scope.Type;
type Grant = typeof grant.Type;
type Evidence = typeof evidence.Type;
type Material = (scope: Scope) => Effect.Effect<unknown, unknown>;
type Dependencies = {
  readonly now: () => number;
  readonly inspect?: (attempt: Scope["attempt"]) => Effect.Effect<unknown, unknown>;
  readonly read?: Material;
  readonly readCurrent?: Material;
};
class Unproved extends Schema.TaggedErrorClass<Unproved>()("OwnedApiCredentialUnproved", {}) {}
const deny = () => new Unproved({});
const fail = () => Effect.fail(deny());
const strict = { onExcessProperty: "error" } as const;
const sessionMatches = ({ attempt: a, session: s, assignment: g, plan: p }: Evidence) =>
  [
    Schema.is(text)(s.owner),
    Number.isSafeInteger(s.leaseDeadline),
    s.id === a.sessionId,
    s.generation === a.generation,
    s.checkout === a.checkout,
    s.phase === "active",
    s.endedAt === null,
    s.activeRevision === a.sourceRevision,
    s.requestedRevision === a.sourceRevision,
    s.manifests[g.role] === p.workflowRuntime.apiArtifactDigest,
    s.manifests["deployed-manifest"] === p.workflowRuntime.deployedManifestDigest,
    g.sessionId === s.id,
    g.generation === s.generation,
  ].every(Boolean);
const planMatches = (e: Evidence) => {
  const runtime = e.plan.workflowRuntime;
  const target = e.authority.workflowExecution;
  return [
    repositoryOwnedWorkflowProviderPlanMatchesAttempt(e.plan, e.attempt, e.resourceBindings),
    e.resourceBindings.some((b) => b.resource === "workflow-execution" && !!b.providerResourceId),
    digestIdentity(JSON.stringify(e.plan)) === e.planDigest,
    runtime.apiEndpoint === target.workflowApiEndpoint,
    runtime.deployedManifestDigest === target.deployedManifestDigest,
    runtime.schemaArtifactDigest === target.schemaArtifactDigest,
    runtime.workflowContractCatalogDigest === target.workflowContractCatalogDigest,
  ].every(Boolean);
};
const scopeFor = ({ expected: e, ownerIdentity, checkout, references: r }: typeof request.Type) => {
  const target = e.authority.workflowExecution;
  if (
    ![
      checkout === resolve(checkout),
      checkout === e.attempt.checkout,
      digestIdentity(ownerIdentity) === e.ownerIdentityDigest,
      credentialReferencesMatchAuthority(target, r),
      sessionMatches(e),
      planMatches(e),
    ].every(Boolean)
  )
    return undefined;
  return {
    assignment: e.assignment,
    attempt: e.attempt,
    planDigest: e.planDigest,
    owner: e.session.owner,
    ownerIdentityDigest: e.ownerIdentityDigest,
    clientReference: r["internal-oauth-client"],
    workloadReference: r["workload-identity"],
    databaseReference: r["workflow-database"],
    authIssuer: target.authIssuer,
  };
};
const usable = (g: Grant, s: Scope, time: number) => {
  const { credentials: c, issuedAt, expiresAt, grantId: _id, version: _version, ...actual } = g;
  return [
    same(actual, s),
    issuedAt <= time,
    time < expiresAt,
    c.authIssuer === s.authIssuer,
    c.oauthClientId === s.assignment.oauthClientId,
    c.oauthClientId !== c.botGatewayOAuthClientId,
    c.oauthClientId !== c.autoCheckinOAuthClientId,
    Redacted.value(c.oauthClientSecret).trim().length > 0,
    !Redacted.value(c.oauthClientSecret).includes("\0"),
  ].every(Boolean);
};
const fingerprint = (g: Grant) =>
  JSON.stringify([g, digestIdentity(Redacted.value(g.credentials.oauthClientSecret))]);
const copy = (raw: unknown) => {
  try {
    return structuredClone(raw);
  } catch {
    return undefined;
  }
};
const captureReaders = (deps: Dependencies) => {
  try {
    const { now, inspect, read, readCurrent } = deps;
    if (
      typeof now !== "function" ||
      typeof inspect !== "function" ||
      typeof read !== "function" ||
      typeof readCurrent !== "function"
    )
      return undefined;
    return {
      now: now.bind(deps),
      inspect: inspect.bind(deps),
      read: read.bind(deps),
      readCurrent: readCurrent.bind(deps),
    };
  } catch {
    return undefined;
  }
};

const invoke = (operation: () => Effect.Effect<unknown, unknown>) =>
  Effect.try({ try: operation, catch: deny }).pipe(Effect.flatten);

// Trusted host must independently pin the signed authority and owner, and
// inspect a coherent current journal including fences and assignment. No
// historical lookup is valid for readCurrent. No guarantee after return.
export const resolveApiCredentials = (input: unknown, deps: Dependencies) => {
  const pinned = copy(input);
  const readers = captureReaders(deps);
  return Effect.gen(function* () {
    if (!readers) return yield* fail();
    const { now, inspect, read, readCurrent } = readers;
    const selected = yield* Schema.decodeUnknownEffect(request)(pinned, strict);
    const expected = selected.expected;
    const s = scopeFor(selected);
    if (!s) return yield* fail();
    let last = 0;
    const clock = () =>
      Effect.try({
        try: () => {
          const time = now();
          validateAuthorityPayload(expected.authority, time);
          if (
            time < last ||
            time < expected.authority.issuedAt ||
            time >= expected.session.leaseDeadline ||
            time >= expected.validUntil
          )
            throw deny();
          last = time;
          return time;
        },
        catch: deny,
      });
    const check = () =>
      Effect.gen(function* () {
        const value = yield* invoke(() => inspect({ ...s.attempt }));
        const current = yield* Schema.decodeUnknownEffect(evidence)(value, strict);
        if (!same(current, expected)) return yield* fail();
        return yield* clock();
      });
    const load = (reader: Material) =>
      Effect.gen(function* () {
        const value = yield* invoke(() => reader(structuredClone(s)));
        const decoded = yield* Schema.decodeUnknownEffect(grant)(value, strict);
        // Do not retain a backend-owned Redacted handle that can be wiped later.
        const secret = yield* Effect.try({
          try: () => Redacted.make(Redacted.value(decoded.credentials.oauthClientSecret)),
          catch: deny,
        });
        const snapshot = {
          ...decoded,
          credentials: { ...decoded.credentials, oauthClientSecret: secret },
        };
        if (!usable(snapshot, s, yield* clock())) return yield* fail();
        return snapshot;
      });
    yield* clock();
    yield* check();
    const material = yield* load(read);
    Object.freeze(material.credentials.trustedDelegationClientIds);
    Object.freeze(material.credentials);
    const key = fingerprint(material);
    const assertUsable = () =>
      Effect.gen(function* () {
        if (!usable(material, s, yield* check())) return yield* fail();
        const active = yield* load(readCurrent);
        if (fingerprint(active) !== key) return yield* fail();
        const time = yield* check();
        // Journal and grant readers are independent. Recheck the grant after
        // the journal wait, without claiming an atomic snapshot across them.
        if (!usable(material, s, time)) return yield* fail();
        const latest = yield* load(readCurrent);
        if (fingerprint(latest) !== key) return yield* fail();
        if (!usable(material, s, yield* clock()) || fingerprint(material) !== key)
          return yield* fail();
      }).pipe(Effect.timeout("5 seconds"), Effect.mapError(deny));
    yield* assertUsable();
    return { credentials: Redacted.make(material.credentials), assertUsable };
  }).pipe(Effect.timeout("5 seconds"), Effect.mapError(deny));
};
