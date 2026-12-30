import { Effect, Layer, Schema } from "effect";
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

const allowedPrincipal = (identity: PreviewWorkloadAuthenticatedIdentity) => {
  const { role, sessionId, generation, oauthClientId } = identity;
  return !(
    (role !== "sheet-workflows-runner" && role !== "sheet-workflows-browser-runner") ||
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
const admit = (input: unknown, backend: Backend, principal: Principal) =>
  Effect.gen(function* () {
    if (
      !Schema.is(PreviewExternalTargetWorkRequest)(input) ||
      input.consumer !== "browser-navigation" ||
      input.kind !== "spreadsheet" ||
      input.mode !== "read" ||
      !/^[a-zA-Z0-9_-]{1,256}$/u.test(input.resourceId)
    )
      return empty(400);
    return yield* answer(admitted, backend.admit({ ...input, ...principal }), 202);
  });

const prefix = "screenshot:";
const validAttempt = (body: typeof attempt.Type) =>
  Schema.is(attempt)(body) &&
  body.workId.startsWith(prefix) &&
  Schema.is(InvocationId)(body.workId.slice(prefix.length));
const dispatch = (
  op: keyof Backend,
  backend: Backend,
  identity: PreviewWorkloadAuthenticatedIdentity,
  body: typeof attempt.Type,
) =>
  Effect.gen(function* () {
    const { workId, admissionAttemptId } = body;
    const principal = { ...identity, workId, admissionAttemptId };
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
    return yield* admit(body, backend, principal);
  });
const requestSchema = (op: keyof Backend) =>
  op === "admit" ? PreviewExternalTargetWorkRequest : attempt;
// Private opt-in only. No partial capability may start a lease.
export const browserTargetRoutes = (authority: Authority, backend: Backend) => {
  const route = (op: keyof Backend) =>
    HttpRouter.add(
      "POST",
      `${PreviewControllerHttpPrefix}${PreviewTargetWorkHttpRoutes[op]}` as const,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const exact = authority?.requireAuthorizedHeadersForTargetWork;
        if (typeof exact !== "function" || incomplete(authority, backend)) return empty(503);
        const body = yield* Effect.result(
          HttpServerRequest.schemaBodyJson(requestSchema(op), strict),
        );
        if (body._tag === "Failure") return empty(400);
        const { workId, admissionAttemptId } = body.success;
        if (!validAttempt(body.success)) return empty(400);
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
        if (!allowedPrincipal(auth.success)) return empty(403);
        return yield* dispatch(op, backend, auth.success, body.success);
      }).pipe(Effect.catchDefect(() => Effect.succeed(empty(503)))),
    );
  return Layer.mergeAll(route("admit"), route("settle"), route("quarantine"));
};
