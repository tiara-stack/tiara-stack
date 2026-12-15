import { Cause, Effect, Redacted, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import {
  closeUnreadHttpClientResponseBodyDetached,
  withCancellableHttpClientResponseJson,
} from "./http-response";

export const PreviewSessionBindingSchema = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  generation: Schema.Number.check(Schema.isGreaterThan(0)),
  role: Schema.NonEmptyString,
});
export type PreviewSessionBinding = typeof PreviewSessionBindingSchema.Type;

const PreviewAcceptedWorkKindSchema = Schema.Literals(["external-target", "trigger", "smoke"]);
export type PreviewAcceptedWorkKind = typeof PreviewAcceptedWorkKindSchema.Type;

export const assertPreviewSessionAuthorityConfiguration = (
  controllerUrlConfigured: boolean,
  authorityTokenConfigured: boolean,
  requirePreviewSessionForTokenExchange = false,
) => {
  if (controllerUrlConfigured !== authorityTokenConfigured) {
    throw new Error(
      "Preview session controller URL and authority token must be configured together",
    );
  }
  if (
    requirePreviewSessionForTokenExchange &&
    (!controllerUrlConfigured || !authorityTokenConfigured)
  ) {
    throw new Error(
      "Preview session controller URL and authority token must be configured when token-exchange binding is required",
    );
  }
};

/** Injected bridge to the durable preview-session controller. */
export interface PreviewSessionAuthority {
  readonly requiresBinding: (clientId: string) => Promise<boolean>;
  readonly authorize: (input: {
    readonly binding: PreviewSessionBinding;
    readonly clientId: string | undefined;
  }) => Promise<boolean>;
  readonly authorizeExternalTargetWorkTransition?: (input: {
    readonly binding: PreviewSessionBinding;
    readonly clientId: string | undefined;
    readonly workId: string;
    readonly admissionAttemptId: string;
  }) => Promise<boolean>;
  readonly authorizeAcceptedWorkTransition?: (input: {
    readonly binding: PreviewSessionBinding;
    readonly clientId: string | undefined;
    readonly kind: PreviewAcceptedWorkKind;
    readonly workId: string;
    readonly admissionAttemptId?: string | undefined;
  }) => Promise<boolean>;
}

const PreviewSessionAuthorityResponse = Schema.Struct({ authorized: Schema.Boolean });
const PreviewSessionBindingRequiredResponse = Schema.Struct({ required: Schema.Boolean });
const PreviewAcceptedWorkTransitionRequest = Schema.Struct({
  binding: PreviewSessionBindingSchema,
  clientId: Schema.NonEmptyString,
  kind: PreviewAcceptedWorkKindSchema,
  workId: Schema.NonEmptyString,
  admissionAttemptId: Schema.optional(Schema.NonEmptyString),
});

/** HTTPS-only RPC client for the controller's narrow authorization endpoint. */
export const makeHttpPreviewSessionAuthority = (options: {
  readonly controllerUrl: string;
  readonly authorityToken: Redacted.Redacted<string>;
  readonly httpClient: HttpClient.HttpClient;
}): PreviewSessionAuthority => {
  if (Redacted.value(options.authorityToken).trim().length === 0) {
    throw new Error("Preview session authority token must be configured");
  }
  const endpoint = new URL(options.controllerUrl);
  if (endpoint.protocol !== "https:") {
    throw new Error("Preview session controller URL must use HTTPS");
  }
  const url = `${endpoint.origin.replace(/\/$/, "")}/_internal/preview/v1/authorize`;
  const filterStatusOk = (response: HttpClientResponse.HttpClientResponse) =>
    HttpClientResponse.filterStatusOk(response).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : closeUnreadHttpClientResponseBodyDetached(response).pipe(
              Effect.andThen(Effect.failCause(cause)),
            ),
      ),
    );
  const authorizeRequest = async (
    request: Effect.Effect<HttpClientRequest.HttpClientRequest, unknown, never>,
  ) => {
    const program = request.pipe(
      Effect.flatMap(options.httpClient.execute),
      Effect.flatMap(filterStatusOk),
      Effect.flatMap((response) =>
        HttpClientResponse.schemaBodyJson(PreviewSessionAuthorityResponse)(
          withCancellableHttpClientResponseJson(response),
        ),
      ),
      Effect.timeout("5 seconds"),
    );
    try {
      const response = await Effect.runPromise(program);
      return response.authorized;
    } catch {
      return false;
    }
  };
  return {
    requiresBinding: async (clientId) => {
      if (!clientId) return false;
      const program = HttpClientRequest.post(
        `${endpoint.origin}/_internal/preview/v1/client-requires-binding`,
      ).pipe(
        HttpClientRequest.bearerToken(options.authorityToken),
        HttpClientRequest.schemaBodyJson(Schema.Struct({ oauthClientId: Schema.NonEmptyString }))({
          oauthClientId: clientId,
        }),
        Effect.flatMap(options.httpClient.execute),
        Effect.flatMap(filterStatusOk),
        Effect.flatMap((response) =>
          HttpClientResponse.schemaBodyJson(PreviewSessionBindingRequiredResponse)(
            withCancellableHttpClientResponseJson(response),
          ),
        ),
        Effect.timeout("5 seconds"),
      );
      try {
        const response = await Effect.runPromise(program);
        return response.required;
      } catch {
        return true;
      }
    },
    authorize: async (input) => {
      if (!input.clientId) return false;
      const body = { binding: input.binding, clientId: input.clientId };
      const request = HttpClientRequest.post(url).pipe(
        HttpClientRequest.bearerToken(options.authorityToken),
        HttpClientRequest.schemaBodyJson(
          Schema.Struct({
            binding: PreviewSessionBindingSchema,
            clientId: Schema.NonEmptyString,
          }),
        )(body),
      );
      return await authorizeRequest(request);
    },
    authorizeExternalTargetWorkTransition: async (input) => {
      if (!input.clientId) return false;
      const body = {
        binding: input.binding,
        clientId: input.clientId,
        workId: input.workId,
        admissionAttemptId: input.admissionAttemptId,
      };
      const request = HttpClientRequest.post(
        `${endpoint.origin}/_internal/preview/v1/target/work/authorize-transition`,
      ).pipe(
        HttpClientRequest.bearerToken(options.authorityToken),
        HttpClientRequest.schemaBodyJson(
          Schema.Struct({
            binding: PreviewSessionBindingSchema,
            clientId: Schema.NonEmptyString,
            workId: Schema.NonEmptyString,
            admissionAttemptId: Schema.NonEmptyString,
          }),
        )(body),
      );
      return await authorizeRequest(request);
    },
    authorizeAcceptedWorkTransition: async (input) => {
      if (!input.clientId) return false;
      const request = HttpClientRequest.post(
        `${endpoint.origin}/_internal/preview/v1/accepted-work/authorize-transition`,
      ).pipe(
        HttpClientRequest.bearerToken(options.authorityToken),
        HttpClientRequest.schemaBodyJson(PreviewAcceptedWorkTransitionRequest)({
          binding: input.binding,
          clientId: input.clientId,
          kind: input.kind,
          workId: input.workId,
          ...(input.admissionAttemptId === undefined
            ? {}
            : { admissionAttemptId: input.admissionAttemptId }),
        }),
      );
      return await authorizeRequest(request);
    },
  };
};

export const authorizePreviewSession = async (
  authority: PreviewSessionAuthority | undefined,
  binding: PreviewSessionBinding,
  clientId: string | undefined,
) => {
  if (!authority) return false;
  return await authority.authorize({ binding, clientId });
};
