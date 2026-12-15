import { Cache, Clock, Duration, Effect, Exit, Option, Predicate, Schema } from "effect";
import * as Data from "effect/Data";
import { Headers } from "effect/unstable/http";
import type { JWTPayload } from "jose";
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import { Unauthorized } from "typhoon-core/error";
export { getBearerToken } from "./utils/bearer-token";
import { getBearerToken } from "./utils/bearer-token";
import { oauthResourceMetadataMappings } from "./oauth-resource-metadata";
import {
  authorizePreviewSession,
  PreviewSessionBindingSchema,
  type PreviewAcceptedWorkKind,
  type PreviewSessionAuthority,
  type PreviewSessionBinding,
} from "./preview-session";

class OAuthResourceAuthorizationError extends Data.TaggedError("OAuthResourceAuthorizationError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

const defaultHeaderName = "authorization";

export interface OAuthResourceTokenAuthorizerOptions<E = Unauthorized> {
  readonly issuer: string;
  readonly audience: string;
  readonly requiredScopes: readonly string[];
  readonly trustedClientIds?: ReadonlySet<string> | undefined;
  readonly headerName?: string;
  readonly jwksUrl?: string;
  readonly makeUnauthorized?: (input: { readonly message: string; readonly cause?: unknown }) => E;
  readonly cacheCapacity?: number;
  readonly successfulTokenTtlCap?: Duration.Duration;
  readonly failedTokenTtl?: Duration.Duration;
  readonly previewSessionAuthority?: PreviewSessionAuthority;
  readonly requirePreviewSession?: boolean;
}

export interface VerifiedOAuthResourceToken {
  readonly accountId: string | undefined;
  readonly actorClientId: string | undefined;
  readonly actorSub: string | undefined;
  readonly clientId: string | undefined;
  readonly exp: number | undefined;
  readonly scopes: ReadonlySet<string>;
  readonly sub: string | undefined;
  readonly previewSession?: PreviewSessionBinding | undefined;
}

export interface OAuthResourceTokenAuthorizerApi<E = Unauthorized> {
  readonly requireAuthorizedHeaders: (
    headers: Headers.Headers,
  ) => Effect.Effect<VerifiedOAuthResourceToken, E>;
  readonly requireAuthorizedBearerToken: (
    token: string | undefined,
  ) => Effect.Effect<VerifiedOAuthResourceToken, E>;
  readonly requireAuthorizedHeadersForTargetWork?: (
    headers: Headers.Headers,
    workId: string,
    admissionAttemptId: string,
  ) => Effect.Effect<VerifiedOAuthResourceToken, E>;
  readonly requireAuthorizedTargetWorkBearerToken?: (
    token: string | undefined,
    workId: string,
    admissionAttemptId: string,
  ) => Effect.Effect<VerifiedOAuthResourceToken, E>;
  readonly requireAuthorizedHeadersForAcceptedWork?: (
    headers: Headers.Headers,
    kind: PreviewAcceptedWorkKind,
    workId: string,
    admissionAttemptId?: string,
  ) => Effect.Effect<VerifiedOAuthResourceToken, E>;
  readonly requireAuthorizedAcceptedWorkBearerToken?: (
    token: string | undefined,
    kind: PreviewAcceptedWorkKind,
    workId: string,
    admissionAttemptId?: string,
  ) => Effect.Effect<VerifiedOAuthResourceToken, E>;
}

interface CachedOAuthResourceToken extends VerifiedOAuthResourceToken {
  readonly ttl: Duration.Duration;
}

const splitScopeSet = (scope: unknown) =>
  new Set(typeof scope === "string" ? scope.split(" ").filter((value) => value.length > 0) : []);

const payloadClientId = (payload: JWTPayload) =>
  typeof payload.azp === "string" // oxlint-disable-line no-nested-ternary -- inherited master site
    ? payload.azp
    : typeof payload.client_id === "string"
      ? payload.client_id
      : undefined;

const payloadStringProperty = <const Key extends PropertyKey>(payload: JWTPayload, key: Key) =>
  Predicate.hasProperty(payload, key) && Predicate.isString(payload[key])
    ? payload[key]
    : undefined;

const payloadActor = (payload: JWTPayload) => {
  const actor = payload.act;
  if (!Predicate.isObject(actor) || Array.isArray(actor)) {
    return {
      actorClientId: undefined,
      actorSub: undefined,
    };
  }

  return {
    actorClientId:
      Predicate.hasProperty(actor, "client_id") && Predicate.isString(actor.client_id)
        ? actor.client_id
        : undefined,
    actorSub:
      Predicate.hasProperty(actor, "sub") && Predicate.isString(actor.sub) ? actor.sub : undefined,
  };
};

const payloadExpiration = (payload: JWTPayload) =>
  typeof payload.exp === "number" ? payload.exp : undefined;

const payloadPreviewSession = (payload: JWTPayload): PreviewSessionBinding | null | undefined => {
  if (!Predicate.hasProperty(payload, "tiara_preview_session")) return undefined;
  try {
    return Schema.decodeUnknownSync(PreviewSessionBindingSchema)(payload.tiara_preview_session);
  } catch {
    return null;
  }
};

const tokenTtl = (exp: number | undefined, now: number, successfulTokenTtlCap: Duration.Duration) =>
  typeof exp === "number"
    ? Duration.min(successfulTokenTtlCap, Duration.millis(exp * 1000 - now))
    : successfulTokenTtlCap;

const getAuthorizationServerIssuer = (issuer: string) => {
  const issuerBaseUrl = issuer.replace(/\/$/, "");

  return Effect.tryPromise({
    try: async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);
      let metadata: unknown;
      try {
        const response = await fetch(`${issuerBaseUrl}/.well-known/oauth-authorization-server`, {
          headers: {
            Accept: "application/json",
          },
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Authorization server metadata request failed with ${response.status}`);
        }
        metadata = await response.json();
      } finally {
        clearTimeout(timeout);
      }

      if (
        typeof metadata !== "object" ||
        metadata === null ||
        !("issuer" in metadata) ||
        typeof metadata.issuer !== "string" ||
        metadata.issuer.length === 0
      ) {
        throw new Error("Authorization server metadata is missing issuer");
      }

      return metadata.issuer.replace(/\/$/, "");
    },
    catch: (cause) => new OAuthResourceAuthorizationError({ message: String(cause), cause }),
  }).pipe(
    Effect.tapError((cause) =>
      Effect.logWarning("Failed to resolve OAuth authorization server issuer", {
        cause,
        issuer,
      }),
    ),
  );
};

export const makeOAuthResourceTokenAuthorizer = <E = Unauthorized>(
  options: OAuthResourceTokenAuthorizerOptions<E>,
): Effect.Effect<OAuthResourceTokenAuthorizerApi<E>> =>
  Effect.gen(function* () {
    const {
      issuer,
      audience,
      requiredScopes,
      trustedClientIds,
      headerName = defaultHeaderName,
      jwksUrl = `${issuer.replace(/\/$/, "")}/jwks`,
      cacheCapacity = 100,
      successfulTokenTtlCap = Duration.minutes(5),
      failedTokenTtl = Duration.seconds(1),
      previewSessionAuthority,
      requirePreviewSession = false,
    } = options;
    const makeUnauthorized =
      options.makeUnauthorized ??
      (({ message, cause }: { readonly message: string; readonly cause?: unknown }) =>
        new Unauthorized({
          message,
          cause,
        }) /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as E) /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
    const requireScopes = (scope: unknown): Effect.Effect<ReadonlySet<string>, E> => {
      const scopeSet = splitScopeSet(scope);
      const missingScopes = requiredScopes.filter((scopeName) => !scopeSet.has(scopeName));
      if (missingScopes.length > 0) {
        return Effect.fail(
          makeUnauthorized({
            message: `Missing OAuth resource token scope: ${missingScopes.join(", ")}`,
          }),
        );
      }
      return Effect.succeed(scopeSet);
    };
    const requireTrustedClient = (clientId: string | undefined): Effect.Effect<void, E> => {
      if (trustedClientIds && (clientId === undefined || !trustedClientIds.has(clientId))) {
        return Effect.fail(
          makeUnauthorized({ message: "OAuth resource token client is not trusted" }),
        );
      }
      return Effect.void;
    };
    const requireUnexpiredToken = (
      exp: number | undefined,
      time: number,
    ): Effect.Effect<void, E> => {
      if (typeof exp === "number" && exp * 1000 <= time) {
        return Effect.fail(makeUnauthorized({ message: "Expired OAuth resource token" }));
      }
      return Effect.void;
    };
    const requirePreviewBinding = (
      previewSession: PreviewSessionBinding | undefined,
    ): Effect.Effect<void, E> => {
      if (requirePreviewSession && previewSession === undefined) {
        return Effect.fail(makeUnauthorized({ message: "Preview session binding is required" }));
      }
      return Effect.void;
    };
    const verifier = oauthProviderResourceClient().getActions().verifyAccessToken;
    // A rolling deployment can briefly leave discovery unavailable. Keep the
    // configured fallback only until discovery can be retried on a token miss.
    const issuerCache = yield* Cache.makeWith(getAuthorizationServerIssuer, {
      capacity: 1,
      timeToLive: Exit.match({
        onFailure: () => Duration.seconds(5),
        onSuccess: () => Duration.infinity,
      }),
    });
    const resolveIssuer = Cache.get(issuerCache, issuer).pipe(
      Effect.orElseSucceed(() => issuer.replace(/\/$/, "")),
    );
    yield* resolveIssuer;

    const toCachedVerifiedToken = (
      payload: JWTPayload,
    ): Effect.Effect<CachedOAuthResourceToken, E> =>
      Effect.gen(function* () {
        const scopeSet = yield* requireScopes(payload.scope);
        const clientId = payloadClientId(payload);
        yield* requireTrustedClient(clientId);

        const now = yield* Clock.currentTimeMillis;
        const exp = payloadExpiration(payload);
        yield* requireUnexpiredToken(exp, now);

        const { actorClientId, actorSub } = payloadActor(payload);
        const previewSessionClaim = payloadPreviewSession(payload);
        if (previewSessionClaim === null) {
          return yield* Effect.fail(
            makeUnauthorized({ message: "Invalid preview session binding claim" }),
          );
        }
        const previewSession = previewSessionClaim;
        yield* requirePreviewBinding(previewSession);

        return {
          accountId: payloadStringProperty(payload, "account_id"),
          actorClientId,
          actorSub,
          clientId,
          exp,
          scopes: scopeSet,
          sub: payloadStringProperty(payload, "sub"),
          ...(previewSession === undefined ? {} : { previewSession }),
          ttl: tokenTtl(exp, now, successfulTokenTtlCap),
        };
      });

    const verifyToken = (token: string, authorizationServerIssuer: string) =>
      Effect.tryPromise({
        try: () => {
          const resourceMetadataMappings = oauthResourceMetadataMappings(issuer, audience);
          return verifier(token, {
            jwksUrl,
            verifyOptions: {
              audience,
              issuer: authorizationServerIssuer,
            },
            ...(resourceMetadataMappings === undefined ? {} : { resourceMetadataMappings }),
            scopes: [...requiredScopes],
          });
        },
        catch: (cause) => new OAuthResourceAuthorizationError({ message: String(cause), cause }),
      }).pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Failed to verify OAuth resource token", {
            audience,
            cause,
            requiredScopes,
          }),
        ),
        Effect.mapError((cause) =>
          makeUnauthorized({ message: "Invalid OAuth resource token", cause }),
        ),
        Effect.flatMap(toCachedVerifiedToken),
      );

    const tokenCache = yield* Cache.makeWith(
      (token: string) => Effect.flatMap(resolveIssuer, (resolved) => verifyToken(token, resolved)),
      {
        capacity: cacheCapacity,
        timeToLive: Exit.match({
          onFailure: () => failedTokenTtl,
          onSuccess: ({ ttl }: CachedOAuthResourceToken) => ttl,
        }),
      },
    );

    const verifyBearerToken = (token: string | undefined) =>
      Effect.gen(function* () {
        if (!token) {
          return yield* Effect.fail(makeUnauthorized({ message: "Missing OAuth authorization" }));
        }
        const { ttl: _ttl, ...verifiedToken } = yield* Cache.get(tokenCache, token);
        return verifiedToken;
      });

    const requireAuthorizedBearerToken = Effect.fn(
      "OAuthResourceTokenAuthorizer.requireAuthorizedBearerToken",
    )(function* (token: string | undefined) {
      const verifiedToken = yield* verifyBearerToken(token);
      const previewSession = verifiedToken.previewSession;
      if (previewSession !== undefined) {
        if (!previewSessionAuthority) {
          return yield* Effect.fail(
            makeUnauthorized({ message: "Preview session authority is unavailable" }),
          );
        }
        const authorized = yield* Effect.tryPromise({
          try: () =>
            authorizePreviewSession(
              previewSessionAuthority,
              previewSession,
              verifiedToken.clientId,
            ),
          catch: (cause) => cause,
        }).pipe(
          Effect.mapError((cause) =>
            makeUnauthorized({ message: "Preview session authority is unavailable", cause }),
          ),
        );
        if (!authorized) {
          return yield* Effect.fail(
            makeUnauthorized({ message: "Preview session is stopped, expired, or fenced" }),
          );
        }
      }
      return verifiedToken;
    });

    const requireAuthorizedTargetWorkBearerToken = Effect.fn(
      "OAuthResourceTokenAuthorizer.requireAuthorizedTargetWorkBearerToken",
    )(function* (token: string | undefined, workId: string, admissionAttemptId: string) {
      const verifiedToken = yield* verifyBearerToken(token);
      const previewSession = verifiedToken.previewSession;
      const authorizeTargetWork = previewSessionAuthority?.authorizeExternalTargetWorkTransition;
      const authorizeAcceptedWork = previewSessionAuthority?.authorizeAcceptedWorkTransition;
      if (
        previewSession === undefined ||
        (authorizeTargetWork === undefined && authorizeAcceptedWork === undefined)
      ) {
        return yield* Effect.fail(
          makeUnauthorized({ message: "Accepted preview target work authority is unavailable" }),
        );
      }
      const authorized = yield* Effect.tryPromise({
        try: () => {
          if (authorizeAcceptedWork !== undefined)
            return authorizeAcceptedWork({
              binding: previewSession,
              clientId: verifiedToken.clientId,
              kind: "external-target",
              workId,
              admissionAttemptId,
            });
          if (authorizeTargetWork !== undefined)
            return authorizeTargetWork({
              binding: previewSession,
              clientId: verifiedToken.clientId,
              workId,
              admissionAttemptId,
            });
          return Promise.resolve(false);
        },
        catch: (cause) => cause,
      }).pipe(
        Effect.mapError((cause) =>
          makeUnauthorized({
            message: "Accepted preview target work authority is unavailable",
            cause,
          }),
        ),
      );
      if (!authorized)
        return yield* Effect.fail(
          makeUnauthorized({ message: "OAuth token is not bound to this accepted target work" }),
        );
      return verifiedToken;
    });

    const requireAuthorizedAcceptedWorkBearerToken = Effect.fn(
      "OAuthResourceTokenAuthorizer.requireAuthorizedAcceptedWorkBearerToken",
    )(function* (
      token: string | undefined,
      kind: PreviewAcceptedWorkKind,
      workId: string,
      admissionAttemptId?: string,
    ) {
      const verifiedToken = yield* verifyBearerToken(token);
      const previewSession = verifiedToken.previewSession;
      const authorizeAcceptedWork = previewSessionAuthority?.authorizeAcceptedWorkTransition;
      if (previewSession === undefined || authorizeAcceptedWork === undefined) {
        return yield* Effect.fail(
          makeUnauthorized({ message: "Accepted preview work authority is unavailable" }),
        );
      }
      const authorized = yield* Effect.tryPromise({
        try: () =>
          authorizeAcceptedWork({
            binding: previewSession,
            clientId: verifiedToken.clientId,
            kind,
            workId,
            ...(admissionAttemptId === undefined ? {} : { admissionAttemptId }),
          }),
        catch: (cause) => cause,
      }).pipe(
        Effect.mapError((cause) =>
          makeUnauthorized({
            message: "Accepted preview work authority is unavailable",
            cause,
          }),
        ),
      );
      if (!authorized)
        return yield* Effect.fail(
          makeUnauthorized({ message: "OAuth token is not bound to this accepted preview work" }),
        );
      return verifiedToken;
    });

    const hasTargetWorkAuthority =
      previewSessionAuthority?.authorizeExternalTargetWorkTransition !== undefined ||
      previewSessionAuthority?.authorizeAcceptedWorkTransition !== undefined;
    const hasAcceptedWorkAuthority =
      previewSessionAuthority?.authorizeAcceptedWorkTransition !== undefined;

    return {
      requireAuthorizedHeaders: Effect.fn("OAuthResourceTokenAuthorizer.requireAuthorizedHeaders")(
        function* (headers: Headers.Headers) {
          return yield* requireAuthorizedBearerToken(
            getBearerToken(Option.getOrUndefined(Headers.get(headers, headerName))),
          );
        },
      ),
      requireAuthorizedBearerToken,
      ...(hasTargetWorkAuthority
        ? {
            requireAuthorizedHeadersForTargetWork: Effect.fn(
              "OAuthResourceTokenAuthorizer.requireAuthorizedHeadersForTargetWork",
            )(function* (headers: Headers.Headers, workId: string, admissionAttemptId: string) {
              return yield* requireAuthorizedTargetWorkBearerToken(
                getBearerToken(Option.getOrUndefined(Headers.get(headers, headerName))),
                workId,
                admissionAttemptId,
              );
            }),
            requireAuthorizedTargetWorkBearerToken,
          }
        : {}),
      ...(hasAcceptedWorkAuthority
        ? {
            requireAuthorizedHeadersForAcceptedWork: Effect.fn(
              "OAuthResourceTokenAuthorizer.requireAuthorizedHeadersForAcceptedWork",
            )(function* (
              headers: Headers.Headers,
              kind: PreviewAcceptedWorkKind,
              workId: string,
              admissionAttemptId?: string,
            ) {
              return yield* requireAuthorizedAcceptedWorkBearerToken(
                getBearerToken(Option.getOrUndefined(Headers.get(headers, headerName))),
                kind,
                workId,
                admissionAttemptId,
              );
            }),
            requireAuthorizedAcceptedWorkBearerToken,
          }
        : {}),
    };
  });
