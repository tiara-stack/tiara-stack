import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Effect, Schema } from "effect";
import { RepositoryOwnedWorkflowProviderPlanSchema } from "./owned-workflow-provider-plan";
import { digestIdentity } from "./preview-sessions";
import { protectedRunnerNamespace } from "./owned-runner-hpa-admission";
import {
  PreviewWorkloadCredentialGrantSchema,
  type PreviewWorkloadCredentialError,
  type PreviewWorkloadCredentialGrant,
  previewWorkloadCredentialRequestedLifetimeSeconds as lifetime,
  validatePreviewWorkloadCredentialGrant,
} from "./preview-workload-credentials";

const attemptSchema = RepositoryOwnedWorkflowProviderPlanSchema.fields.attempt;
const grantSchema = Schema.Struct({
  ...PreviewWorkloadCredentialGrantSchema.fields,
  expirationSeconds: Schema.optionalKey(Schema.Literal(lifetime)),
});
const pairSchema = Schema.Struct({
  attempt: attemptSchema,
  ownerIdentityDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  api: grantSchema,
  runner: grantSchema,
});
type Pair = typeof pairSchema.Type;
type Attempt = Pair["attempt"];
type Grant = Pair["api"];
type Operation = {
  readonly checkout: string;
  readonly attempt: Attempt;
  readonly ownerIdentity: string;
  readonly now: () => number;
  readonly readCurrent?: (attempt: Attempt, ownerDigest: string) => Effect.Effect<unknown, unknown>;
  readonly bindOwnedRolePair?: (
    input: Pair & { readonly ownerIdentity: string; readonly verifyOnly: boolean },
  ) => Effect.Effect<void, unknown>;
};
class AssignmentError extends Schema.TaggedErrorClass<AssignmentError>()(
  "WorkflowAssignmentError",
  {
    reason: Schema.Literals(["assignment-unproved", "binding-unconfirmed"]),
  },
) {}
const denied = () => new AssignmentError({ reason: "assignment-unproved" });
const unconfirmed = () => new AssignmentError({ reason: "binding-unconfirmed" });
const strict = { onExcessProperty: "error" } as const;
const canonical = (file: string) =>
  posix.isAbsolute(file) &&
  !/\p{Cc}/u.test(file) &&
  !file.includes("\\") &&
  posix.resolve(file) === file;
const name = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const validIdentity = (g: Grant) => {
  const [namespace, account, ...extra] = g.serviceAccount.split("/");
  return [
    name.test(namespace ?? ""),
    name.test(account ?? ""),
    extra.length === 0,
    /^[^\s\p{Cc}]+$/u.test(g.oauthClientId),
    canonical(g.credentialFile),
  ].every(Boolean);
};
const hostMatches = (g: Grant) =>
  g.projectedVolume === undefined &&
  g.credentialFile.endsWith(
    `/${g.sessionId}/${g.generation}/sheet-workflows-api/workload-identity.token`,
  );
const projectionMatches = (g: Grant) => {
  const mountPath = `/var/run/tiara-preview/${g.sessionId}/${g.generation}/sheet-workflows-runner`;
  return (
    g.serviceAccount.startsWith(protectedRunnerNamespace + "/") &&
    g.credentialFile === mountPath + "/token" &&
    isDeepStrictEqual(g.projectedVolume, {
      name: `preview-${g.sessionId.slice(0, 8)}-sheet-workflows-runner`,
      mountPath,
      tokenPath: "token",
      audience: "sheet-workflows",
      expirationSeconds: lifetime,
    })
  );
};
const current = (pair: Pair, time: number) =>
  Effect.gen(function* () {
    if (!Number.isSafeInteger(time)) return yield* Effect.fail(denied());
    for (const side of ["api", "runner"] as const) {
      const g = pair[side];
      if (
        ![
          Number.isSafeInteger(g.issuedAt),
          Number.isSafeInteger(g.expiresAt),
          g.issuedAt > 0,
          g.issuedAt <= time,
        ].every(Boolean)
      )
        return yield* Effect.fail(denied());
      const validation: Effect.Effect<
        PreviewWorkloadCredentialGrant,
        PreviewWorkloadCredentialError
      > = validatePreviewWorkloadCredentialGrant(
        {
          sessionId: pair.attempt.sessionId,
          generation: pair.attempt.generation,
          credentialName: "workload-identity",
          serviceAccount: g.serviceAccount,
          audience: "sheet-workflows",
          expirationSeconds: lifetime,
          role: side === "api" ? "sheet-workflows-api" : "sheet-workflows-runner",
          kind: side === "api" ? "host-token-request" : "projected",
        },
        g,
        time,
      );
      yield* validation.pipe(Effect.mapError(denied));
    }
  });
const validPair = ({ api, runner }: Pair) =>
  [
    validIdentity(api),
    validIdentity(runner),
    hostMatches(api),
    projectionMatches(runner),
    api.oauthClientId !== runner.oauthClientId,
    api.serviceAccount !== runner.serviceAccount,
    api.credentialFile !== runner.credentialFile,
  ].every(Boolean);
const validScope = (attempt: Attempt, owner: string, checkout: string) =>
  [
    typeof owner === "string" && owner.trim().length > 0,
    checkout === attempt.checkout,
    canonical(attempt.checkout),
    name.test(attempt.sessionId),
    attempt.attemptId.trim().length > 0,
    attempt.sourceRevision.trim().length > 0,
  ].every(Boolean);
// Trusted host supplies existing grants. The injected writer must atomically
// recheck session, attempt, fences, conflicts and time after locking. Verify-only
// must never insert. Failure after dispatch is not proof of rollback.
export const bindStockRoles = ({
  attempt: submitted,
  checkout,
  ownerIdentity,
  readCurrent,
  bindOwnedRolePair,
  now,
}: Operation) => {
  const pinned = { ...submitted };
  return Effect.gen(function* () {
    const attempt = yield* Schema.decodeUnknownEffect(attemptSchema)(pinned, strict).pipe(
      Effect.mapError(denied),
    );
    if (
      typeof readCurrent !== "function" ||
      typeof bindOwnedRolePair !== "function" ||
      !validScope(attempt, ownerIdentity, checkout)
    )
      return yield* Effect.fail(denied());
    const digest = digestIdentity(ownerIdentity);
    const read = () =>
      Effect.gen(function* () {
        const raw = yield* readCurrent({ ...attempt }, digest).pipe(Effect.mapError(denied));
        const pair = yield* Schema.decodeUnknownEffect(pairSchema)(raw, strict).pipe(
          Effect.mapError(denied),
        );
        if (
          !isDeepStrictEqual(pair.attempt, attempt) ||
          pair.ownerIdentityDigest !== digest ||
          !validPair(pair)
        )
          return yield* Effect.fail(denied());
        return pair;
      });
    let lastTime = 0;
    const checkTime = (pair: Pair) => {
      const time = now();
      if (time < lastTime) return Effect.fail(denied());
      lastTime = time;
      return current(pair, time);
    };
    const initial = yield* read();
    const commit = (verifyOnly: boolean) =>
      Effect.gen(function* () {
        if (verifyOnly) yield* checkTime(initial);
        yield* bindOwnedRolePair({ ...structuredClone(initial), ownerIdentity, verifyOnly }).pipe(
          Effect.mapError(unconfirmed),
        );
        yield* checkTime(initial);
      });
    yield* checkTime(initial);
    yield* Effect.gen(function* () {
      yield* commit(false);
      const observed = yield* read();
      if (!isDeepStrictEqual(initial, observed)) return yield* Effect.fail(unconfirmed());
      yield* commit(true);
    }).pipe(Effect.mapError(unconfirmed));
  });
};
