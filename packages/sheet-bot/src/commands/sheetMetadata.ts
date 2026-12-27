import { Effect, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";
import { GoogleAuth } from "google-auth-library";

const metadata = Schema.Struct({
  spreadsheetId: Schema.String,
  properties: Schema.Struct({ title: Schema.String }),
  sheets: Schema.Array(Schema.Struct({ properties: Schema.Struct({ title: Schema.String }) })),
});
export const readSheetMetadata = (id: string) =>
  Effect.gen(function* () {
    const token = yield* Effect.tryPromise(() =>
      new GoogleAuth({
        scopes: ["https://www.googleapis.com/auth/spreadsheets.readonly"],
      }).getAccessToken(),
    );
    if (!token) return yield* Effect.fail("credentials");
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(
      "https://sheets.googleapis.com/v4/spreadsheets/" + id,
    ).pipe(
      HttpClientRequest.bearerToken(token),
      HttpClientRequest.setUrlParam(
        "fields",
        "spreadsheetId,properties(title),sheets(properties(title))",
      ),
      HttpClientRequest.setHeader("cache-control", "no-cache"),
    );
    const response = yield* client
      .execute(request)
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    return yield* HttpClientResponse.schemaBodyJson(metadata)(response);
  }).pipe(Effect.provide(FetchHttpClient.layer));
