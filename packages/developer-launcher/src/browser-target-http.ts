import { PreviewSessionBindingSchema } from "sheet-auth/preview-session";
import { connectedPreviewRoles } from "./types";
import { Effect, Layer, Schema, type Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { InvocationId } from "effect-zero-workflow/contract";
import type { OAuthResourceTokenAuthorizerApi } from "sheet-auth/oauth-resource-authorization";
import {
  PreviewControllerHttpPrefix,
  PreviewTargetWorkHttpRoutes,
  PreviewExternalTargetWorkRequest,
  PreviewExternalTargetWorkSettledResponse,
  PreviewExternalTargetWorkQuarantinedResponse,
} from "sheet-workflow-contracts";
import {
  authenticatePreviewWorkload,
  tokenMatches,
  type PreviewWorkloadAuthenticatedIdentity,
} from "./preview-session-http";

const attempt = Schema.Struct({
  workId: Schema.NonEmptyString,
  admissionAttemptId: Schema.String.check(Schema.isUUID()),
});
const admitted = Schema.Struct({
  target: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
type Principal = PreviewWorkloadAuthenticatedIdentity & typeof attempt.Type;
type Authority = Pick<
  OAuthResourceTokenAuthorizerApi<unknown>,
  "requireAuthorizedHeaders" | "requireAuthorizedHeadersForTargetWork"
>;
// The store must atomically verify the live session, allocation and exclusivity
// on admission, then compare the full principal and reservation on each transition.
interface Backend {
  admit(
    input: Principal & PreviewExternalTargetWorkRequest,
  ): Effect.Effect<typeof admitted.Type, unknown>;
  settle(
    input: Principal,
  ): Effect.Effect<typeof PreviewExternalTargetWorkSettledResponse.Type, unknown>;
  quarantine(
    input: Principal,
  ): Effect.Effect<typeof PreviewExternalTargetWorkQuarantinedResponse.Type, unknown>;
}
// The backend must verify independent non-execution evidence and compare the
// original guild reservation and full principal atomically before releasing.
const releaseProof = Schema.Struct({
  released: Schema.Literal(true),
  nonExecutionVerified: Schema.Literal(true),
});
interface GuildBackend extends Backend {
  releaseIfNotExecuted(input: Principal): Effect.Effect<typeof releaseProof.Type, unknown>;
}
type Operation = keyof typeof PreviewTargetWorkHttpRoutes;
const empty = (status: number) => HttpServerResponse.empty({ status });
const strict = { onExcessProperty: "error" } as const;
const answer = <A>(
  schema: Schema.Codec<A, unknown>,
  operation: Effect.Effect<A, unknown>,
  status: number,
) =>
  operation.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(schema, strict)),
    Effect.flatMap((value) => HttpServerResponse.json(value, { status })),
    Effect.catch(() => Effect.succeed(empty(503))),
  );

const allowedPrincipal = (identity: PreviewWorkloadAuthenticatedIdentity, guild: boolean) => {
  const { role, sessionId, generation, oauthClientId } = identity;
  return !(
    (role !== "sheet-workflows-runner" &&
      role !== (guild ? "sheet-bot" : "sheet-workflows-browser-runner")) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    !sessionId?.trim() ||
    !oauthClientId.trim()
  );
};
const incomplete = (authority: Authority, backend: Backend) =>
  typeof authority.requireAuthorizedHeaders !== "function" ||
  typeof backend?.admit !== "function" ||
  typeof backend.settle !== "function" ||
  typeof backend.quarantine !== "function";
const matchesTarget = (input: PreviewExternalTargetWorkRequest, guild: boolean) =>
  guild
    ? input.consumer === "bot-delivery" &&
      input.kind === "guild" &&
      input.mode === "write" &&
      /^[1-9][0-9]{0,19}$/u.test(input.resourceId)
    : input.consumer === "browser-navigation" &&
      input.kind === "spreadsheet" &&
      input.mode === "read" &&
      /^[a-zA-Z0-9_-]{1,256}$/u.test(input.resourceId);
const admit = (input: unknown, backend: Backend, principal: Principal, guild: boolean) =>
  Effect.gen(function* () {
    if (!Schema.is(PreviewExternalTargetWorkRequest)(input) || !matchesTarget(input, guild))
      return empty(400);
    return yield* answer(admitted, backend.admit({ ...input, ...principal }), 202);
  });
const guildPrefix = "bot-delivery:";
const deliveryKey = Schema.Trimmed.check(Schema.isNonEmpty());
const release = (backend: GuildBackend, principal: Principal) =>
  backend.releaseIfNotExecuted(principal).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(releaseProof, strict)),
    Effect.flatMap(() => HttpServerResponse.json({ released: true }, { status: 200 })),
    Effect.catch(() => Effect.succeed(empty(503))),
  );
const prefix = "screenshot:";
const validAttempt = (body: typeof attempt.Type) =>
  Schema.is(attempt)(body) &&
  body.workId.startsWith(prefix) &&
  Schema.is(InvocationId)(body.workId.slice(prefix.length));
const dispatch = (
  op: Operation,
  backend: Backend,
  guild: GuildBackend | undefined,
  identity: PreviewWorkloadAuthenticatedIdentity,
  body: typeof attempt.Type,
) =>
  Effect.gen(function* () {
    const { workId, admissionAttemptId } = body;
    const principal = { ...identity, workId, admissionAttemptId };
    if (op === "releaseRejected") return guild ? yield* release(guild, principal) : empty(400);
    if (op === "settle")
      return yield* answer(
        PreviewExternalTargetWorkSettledResponse,
        backend.settle(principal),
        200,
      );
    if (op === "quarantine")
      return yield* answer(
        PreviewExternalTargetWorkQuarantinedResponse,
        backend.quarantine(principal),
        200,
      );
    return yield* admit(body, backend, principal, guild !== undefined);
  });
const requestSchema = (op: Operation) =>
  op === "admit" ? PreviewExternalTargetWorkRequest : attempt;
// Private opt-in only. No partial capability may start a lease.
const selectBackend = (body: typeof attempt.Type, browser: Backend, guild?: GuildBackend) => {
  if (validAttempt(body)) return { backend: browser, guild: undefined };
  if (
    !guild ||
    !Schema.is(attempt)(body) ||
    !body.workId.startsWith(guildPrefix) ||
    !Schema.is(deliveryKey)(body.workId.slice(guildPrefix.length))
  )
    return;
  return { backend: guild, guild };
};
const available = (authority: Authority, selected: NonNullable<ReturnType<typeof selectBackend>>) =>
  typeof authority.requireAuthorizedHeadersForTargetWork === "function" &&
  !incomplete(authority, selected.backend) &&
  (!selected.guild || typeof selected.guild.releaseIfNotExecuted === "function");
const directRequest = Schema.Struct({
  ...attempt.fields,
  binding: PreviewSessionBindingSchema,
  clientId: Schema.NonEmptyString,
});
const acceptedRequest = Schema.Struct({
  ...directRequest.fields,
  kind: Schema.Literal("external-target"),
});
export const browserTargetRoutes = (
  authority: Authority,
  browser: Backend,
  guild?: GuildBackend,
  lookup?: {
    token: Redacted.Redacted<string>;
    check: (p: Principal, mode: "read" | "write") => Effect.Effect<boolean, unknown>;
  },
) => {
  const route = (op: Operation) =>
    HttpRouter.add(
      "POST",
      `${PreviewControllerHttpPrefix}${PreviewTargetWorkHttpRoutes[op]}` as const,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const exact = authority?.requireAuthorizedHeadersForTargetWork;
        if (typeof exact !== "function") return empty(503);
        const body = yield* Effect.result(
          HttpServerRequest.schemaBodyJson(requestSchema(op), strict),
        );
        if (body._tag === "Failure") return empty(400);
        const { workId, admissionAttemptId } = body.success;
        const selected = selectBackend(body.success, browser, guild);
        if (!selected) return empty(400);
        if (!available(authority, selected)) return empty(503);
        const auth = yield* Effect.result(
          authenticatePreviewWorkload(
            op === "admit"
              ? authority
              : {
                  requireAuthorizedHeaders: (headers) =>
                    exact.call(authority, headers, workId, admissionAttemptId),
                },
          )(request.headers),
        );
        if (auth._tag === "Failure") return empty(401);
        if (!allowedPrincipal(auth.success, selected.guild !== undefined)) return empty(403);
        return yield* dispatch(op, selected.backend, selected.guild, auth.success, body.success);
      }).pipe(Effect.catchDefect(() => Effect.succeed(empty(503)))),
    );
  const routes = Layer.mergeAll(route("admit"), route("settle"), route("quarantine"));
  const mutations = guild ? Layer.merge(routes, route("releaseRejected")) : routes;
  if (!lookup) return mutations;
  const authorize = (preferred: boolean) =>
    HttpRouter.add(
      "POST",
      preferred
        ? "/_internal/preview/v1/accepted-work/authorize-transition"
        : "/_internal/preview/v1/target/work/authorize-transition",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!tokenMatches(request.headers, lookup.token)) return empty(401);
        const body = yield* Effect.result(
          HttpServerRequest.schemaBodyJson(preferred ? acceptedRequest : directRequest, strict),
        );
        if (body._tag === "Failure") return empty(400);
        const { binding, clientId, workId, admissionAttemptId } = body.success;
        const selected = selectBackend(body.success, browser, guild);
        const role = connectedPreviewRoles.find((r) => r === binding.role);
        if (!role || !selected || !available(authority, selected)) return empty(403);
        const principal = {
          sessionId: binding.sessionId,
          generation: binding.generation,
          role,
          oauthClientId: clientId,
          workId,
          admissionAttemptId,
        };
        const write = selected.guild !== undefined;
        if (!allowedPrincipal(principal, write)) return empty(403);
        const authorized = yield* lookup
          .check(principal, write ? "write" : "read")
          .pipe(Effect.catch(() => Effect.succeed(false)));
        return yield* HttpServerResponse.json({ authorized });
      }).pipe(Effect.catchDefect(() => Effect.succeed(empty(503)))),
    );
  return Layer.mergeAll(mutations, authorize(false), authorize(true));
};
