import { parseJsonWithoutDuplicateKeys } from "./owned-workflow-postgres-infisical";
import { Effect, Option, Redacted, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
  type HttpClient,
} from "effect/unstable/http";
import {
  controllerPost,
  tokenMatches,
  PreviewSessionControllerHttpClientError,
} from "./preview-session-http";
import { makeDevelopmentTargetRegistry, VerifiedDevelopmentTarget } from "./preview-targets";

// Decode the original wire text before duplicate fields can be collapsed.
const registrationJson = (text: string) =>
  Effect.try({
    try: () => parseJsonWithoutDuplicateKeys(text),
    catch: () => new Error("invalid-registration-json"),
  });
const path = "/target/register";
const registered = Schema.Struct({ registered: Schema.Literal(true) });
const configured = Schema.is(Schema.NonEmptyString.check(Schema.isTrimmed()));
const empty = (status: number) => HttpServerResponse.empty({ status });
const invalid = () =>
  new PreviewSessionControllerHttpClientError({ reason: "invalid-registration-configuration" });

// Private opt-in only. The operator attests prior checks. Neither this
// endpoint nor its client obtains credentials or verifies live permissions.
export const targetRegistrationRoutes = ({
  administrationToken,
  googleIdentity,
  botIdentity,
}: {
  readonly administrationToken: Redacted.Redacted<string>;
  readonly googleIdentity: string;
  readonly botIdentity: string;
}) =>
  Effect.gen(function* () {
    if (
      !configured(Redacted.value(administrationToken)) ||
      !configured(googleIdentity) ||
      !configured(botIdentity)
    )
      return yield* Effect.fail(invalid());
    const sql = yield* SqlClient.SqlClient;
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
      return yield* Effect.fail(invalid());
    const registry = yield* makeDevelopmentTargetRegistry(googleIdentity).pipe(
      Effect.mapError(invalid),
    );
    return HttpRouter.add(
      "POST",
      "/_internal/preview/v1/target/register",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!tokenMatches(request.headers, administrationToken)) return empty(401);
        const decoded = yield* Effect.result(
          request.text.pipe(
            Effect.flatMap(registrationJson),
            Effect.flatMap(
              Schema.decodeUnknownEffect(VerifiedDevelopmentTarget, { onExcessProperty: "error" }),
            ),
          ),
        );
        if (decoded._tag === "Failure") return empty(400);
        const proof = decoded.success;
        if (proof.credentialIdentity !== (proof.kind === "guild" ? botIdentity : googleIdentity))
          return empty(403);
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return empty(503);
        const result = yield* Effect.result(registry.registerVerified(proof));
        if (result._tag === "Failure")
          return empty(result.failure._tag === "DevelopmentTargetError" ? 403 : 503);
        return yield* HttpServerResponse.json({ registered: true });
      }).pipe(Effect.catchDefect(() => Effect.succeed(empty(503)))),
    );
  });

export const targetRegistrationClient = ({
  controllerUrl,
  httpClient,
  administrationToken,
}: {
  readonly controllerUrl: string;
  readonly httpClient: HttpClient.HttpClient;
  readonly administrationToken: Redacted.Redacted<string>;
}) => {
  const url = URL.parse(controllerUrl);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !configured(Redacted.value(administrationToken))
  )
    throw invalid();
  const post = controllerPost({ controllerUrl, httpClient });
  return (input: VerifiedDevelopmentTarget) =>
    Schema.decodeUnknownEffect(VerifiedDevelopmentTarget, { onExcessProperty: "error" })(
      input,
    ).pipe(
      Effect.mapError(
        () => new PreviewSessionControllerHttpClientError({ reason: "request-encoding-failed" }),
      ),
      Effect.flatMap((body) =>
        post({
          path,
          token: administrationToken,
          body,
          requestSchema: VerifiedDevelopmentTarget,
          responseSchema: registered,
          exactStatus: 200,
          parseResponse: registrationJson,
        }),
      ),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.asVoid,
      Effect.catchDefect(() =>
        Effect.fail(
          new PreviewSessionControllerHttpClientError({ reason: "controller-request-failed" }),
        ),
      ),
    );
};
