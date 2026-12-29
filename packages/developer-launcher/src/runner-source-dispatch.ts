import { isDeepStrictEqual as same } from "node:util";
import { Effect, Redacted, Schema } from "effect";
import type { HttpClient } from "effect/unstable/http";
import {
  StagedSourceSnapshotSchema,
  stagedSourceActivationTimeouts,
} from "sheet-workflow-contracts";
import { validateStagedSnapshot } from "./staged-source";
import { protectedRunnerNamespace } from "./owned-runner-hpa-admission";
import {
  guardedRunnerTransport,
  StagedRunnerSnapshotTransport,
  StagedRunnerSnapshotTransportError,
} from "./staged-source-transport";

const digest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/));
const text = Schema.String.check(Schema.isPattern(/^\S+$/));
const identity = Schema.Struct({
  sessionId: Schema.String.check(Schema.isPattern(/^[a-z0-9][-a-z0-9]*$/)),
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  role: Schema.Literal("ordinary-runner"),
});
const destination = Schema.Struct({
  identity,
  endpoint: text,
  attemptId: text,
  providerResourceId: text,
  providerUid: text,
  sourceSnapshotDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  ownerDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
const transition = Schema.Struct({
  revision: text,
  previousRevision: Schema.NullOr(text),
  runnerArtifactDigest: digest,
  deployedManifestDigest: digest,
});
const inputSchema = Schema.Struct({
  target: destination,
  transition,
  snapshot: StagedSourceSnapshotSchema,
  validUntil: Schema.Int,
});
type Target = typeof destination.Type;
type Token = Redacted.Redacted<string>;
type Dependencies = {
  readonly http: HttpClient.HttpClient;
  readonly now: () => number;
  readonly authorize: (
    request: typeof transition.Type,
    token: Token,
  ) => Effect.Effect<unknown, unknown>;
  readonly observe: () => Effect.Effect<Target, unknown>;
  // Synchronous grant and owner check against the trusted current handle.
  readonly current: (target: Target, token: Token) => boolean;
};
const denied = () => new StagedRunnerSnapshotTransportError({ reason: "runner-source-unproved" });
const fail = () => Effect.fail(denied());
const expectedProof = ({ target, transition: t }: typeof inputSchema.Type) => ({
  ...target.identity,
  role: "sheet-workflows-runner",
  phase: t.previousRevision === null || t.previousRevision === t.revision ? "active" : "starting",
  requestedRevision: t.revision,
  previousRevision: t.previousRevision ?? t.revision,
  runnerArtifactDigest: t.runnerArtifactDigest,
  deployedManifestDigest: t.deployedManifestDigest,
});
const canonical = ({ identity, endpoint }: Target) => {
  const name = `runner-${identity.sessionId}-g${identity.generation}`;
  return (
    name.length <= 63 &&
    endpoint === `https://${name}.${protectedRunnerNamespace}.svc.cluster.local:34431`
  );
};
const copyInput = (input: typeof inputSchema.Type) => {
  try {
    return structuredClone(input);
  } catch {
    return undefined;
  }
};
// The injected single-attempt client must not follow redirects or retry. The
// authorizer and observer must independently check live grants and ownership.
export const dispatchRunnerSource = (
  input: typeof inputSchema.Type,
  token: Token,
  { http, now, authorize, observe, current }: Dependencies,
) => {
  const pinned = copyInput(input);
  return Effect.gen(function* () {
    if (!pinned) return yield* fail();
    const request = yield* Schema.decodeUnknownEffect(inputSchema)(pinned, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(denied));
    const { target, transition, snapshot, validUntil } = request;
    if (
      !canonical(target) ||
      snapshot.revision !== transition.revision ||
      snapshot.completion.filesDigest !== target.sourceSnapshotDigest ||
      !Redacted.value(token).trim()
    )
      return yield* fail();
    yield* validateStagedSnapshot(snapshot).pipe(Effect.mapError(denied));
    let last = 0;
    const fresh = () => {
      const live = current(structuredClone(target), token);
      const time = now();
      if (live !== true || !Number.isSafeInteger(time) || time < last || time >= validUntil)
        return false;
      last = time;
      return true;
    };
    const check = () =>
      Effect.gen(function* () {
        if (!fresh()) return yield* fail();
        const actual = yield* observe().pipe(Effect.mapError(denied));
        if (!same(actual, target) || !fresh()) return yield* fail();
        const proof = yield* authorize({ ...transition }, token).pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError(denied),
        );
        if (!same(proof, expectedProof(request)) || !fresh()) return yield* fail();
      });
    yield* check();
    const guard = () =>
      Effect.gen(function* () {
        yield* check();
        const final = yield* observe().pipe(Effect.mapError(denied));
        if (!same(final, target) || !fresh()) return yield* fail();
      });
    const transport = yield* StagedRunnerSnapshotTransport.pipe(
      Effect.provide(guardedRunnerTransport(http, guard)),
    );
    const status = yield* transport.activate({
      target: { identity: target.identity, endpoint: target.endpoint, authorizationToken: token },
      snapshot,
    });
    if (
      !same(status, {
        requestedRevision: snapshot.revision,
        activeRevision: snapshot.revision,
        unavailableRoles: [],
        failure: null,
      })
    )
      return yield* fail();
    return status;
  }).pipe(Effect.timeout(stagedSourceActivationTimeouts.transportRequest), Effect.mapError(denied));
};

const managedGrant = Schema.Struct({
  source: Schema.Literal("launcher-managed-oauth"),
  sessionId: text,
  generation: identity.fields.generation,
  role: Schema.Literal("sheet-workflows-runner"),
  credentialName: Schema.Literal("workload-identity"),
  serviceAccount: text,
  oauthClientId: text,
  audience: Schema.Literal("sheet-workflows-http"),
  scopes: Schema.Tuple([Schema.Literal("workflow.observe")]),
  issuedAt: Schema.Int,
  expiresAt: Schema.Int,
  accessToken: Schema.declare<Token>(
    (v): v is Token => Redacted.isRedacted(v) && Schema.is(text)(Redacted.value(v)),
  ),
});
const dns = Schema.String.check(Schema.isPattern(/^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/));
const physical = Schema.Struct({
  sessionId: text,
  generation: identity.fields.generation,
  resource: Schema.Literal("workflow-execution"),
  providerResourceId: text,
  namespace: Schema.Literal(protectedRunnerNamespace),
  namespaceUid: text,
  serviceName: text,
  ownerTokenDigest: destination.fields.ownerDigest,
  credentialName: managedGrant.fields.credentialName,
  serviceAccount: text,
  oauthClientId: text,
  workloadManifestDigest: destination.fields.ownerDigest,
  serviceAccountUid: text,
  workloadUid: text,
});
const registration = Schema.Struct({
  ...physical.fields,
  attemptId: text,
  sourceRevision: text,
  serviceUid: text,
});
const receipt = Schema.Struct({
  ...physical.fields,
  schemaVersion: Schema.Literal(1),
  recordedByAttemptId: text,
  recordedSourceRevision: text,
  providerUid: text,
  servicePort: Schema.Literal(34431),
  observedAt: Schema.Int,
});
const strict = { onExcessProperty: "error" } as const;
const bindingMismatch = (
  request: typeof inputSchema.Type,
  r: typeof registration.Type,
  proof: typeof receipt.Type,
) => {
  const { attemptId, sourceRevision, serviceUid, ...common } = r;
  const { observedAt, ...actual } = proof;
  const { target } = request;
  return [
    !same(actual, {
      ...common,
      schemaVersion: 1,
      recordedByAttemptId: attemptId,
      recordedSourceRevision: sourceRevision,
      providerUid: serviceUid,
      servicePort: 34431,
    }),
    observedAt <= 0,
    new Set([serviceUid, r.namespaceUid, r.workloadUid, r.serviceAccountUid]).size !== 4,
    r.sessionId !== target.identity.sessionId,
    r.generation !== target.identity.generation,
    r.serviceName !== `runner-${r.sessionId}-g${r.generation}`,
    !r.serviceAccount.startsWith(r.namespace + "/"),
    r.serviceAccount.split("/").length !== 2,
    !Schema.is(dns)(r.serviceAccount.split("/")[1]),
    !Schema.is(dns)(r.attemptId),
    !Schema.is(dns)(r.sessionId),
    attemptId !== target.attemptId,
    sourceRevision !== request.transition.revision,
    serviceUid !== target.providerUid,
    r.providerResourceId !== target.providerResourceId,
    r.ownerTokenDigest !== target.ownerDigest,
  ].some(Boolean);
};
const prepareManaged = (
  input: typeof inputSchema.Type,
  grant: unknown,
  record: unknown,
  evidence: unknown,
  deps: Dependencies,
) => {
  try {
    const request = copyInput(input);
    if (!request || !Schema.is(inputSchema.fields.validUntil)(request.validUntil)) return;
    const r = Schema.decodeUnknownSync(registration)(record, strict);
    const proof = Schema.decodeUnknownSync(receipt)(evidence, strict);
    const credential = Schema.decodeUnknownSync(managedGrant)(grant, strict);
    const { issuedAt, expiresAt, accessToken } = credential;
    if (
      [
        bindingMismatch(request, r, proof),
        credential.sessionId !== r.sessionId,
        credential.generation !== r.generation,
        credential.serviceAccount !== r.serviceAccount,
        credential.oauthClientId !== r.oauthClientId,
        issuedAt < 0,
        expiresAt <= issuedAt,
        expiresAt - issuedAt > 300_000,
        !Redacted.value(accessToken).trim(),
      ].some(Boolean)
    )
      return;
    const now = deps.now.bind(deps);
    const current = deps.current.bind(deps);
    const observe = deps.observe.bind(deps);
    const authorize = deps.authorize.bind(deps);
    const http = deps.http;
    const deadline = Math.min(request.validUntil, expiresAt);
    return Effect.suspend(() => {
      const start = now();
      if (!Number.isSafeInteger(start) || start < 0 || start >= deadline || issuedAt > start + 1000)
        return fail();
      return dispatchRunnerSource({ ...request, validUntil: deadline }, accessToken, {
        http,
        observe,
        authorize,
        current,
        now: () => {
          const time = now();
          return time < start ? Number.NaN : time;
        },
      });
    });
  } catch {
    return undefined;
  }
};
// The host authenticates the grant independently, supplies trusted registration
// and physical receipt pins, and retains responsibility for live revocation.
export const dispatchManagedRunnerSource = (
  input: typeof inputSchema.Type,
  grant: unknown,
  record: unknown,
  evidence: unknown,
  deps: Dependencies,
) => prepareManaged(input, grant, record, evidence, deps) ?? fail();
