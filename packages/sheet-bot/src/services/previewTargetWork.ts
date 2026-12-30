import { randomUUID } from "node:crypto";
import { Clock, Cause, Effect, Exit, Fiber, Redacted, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClientRequest,
  HttpClientResponse,
  type HttpClient,
} from "effect/unstable/http";
import {
  closeUnreadHttpClientResponseBodyDetached,
  withCancellableHttpClientResponseJson,
} from "sheet-auth/http-response";
import type { OAuthResourceTokenAuthorizerApi } from "sheet-auth/oauth-resource-authorization";
import { SendMessageInput, SendMessageReceipt } from "sheet-bot-api";
import {
  PreviewControllerHttpPrefix,
  PreviewTargetWorkHttpRoutes as paths,
  PreviewExternalTargetWorkRequest,
  PreviewExternalTargetWorkSettledResponse,
  PreviewExternalTargetWorkQuarantinedResponse,
} from "sheet-workflow-contracts";
import { authorizeSheetBotAdmission } from "../middlewares/discordHttpAuthorization/live";

const transition = Schema.Struct({
  workId: Schema.NonEmptyString,
  admissionAttemptId: Schema.String.check(Schema.isUUID()),
});
const admitted = Schema.Struct({
  target: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
});
const released = Schema.Struct({ released: Schema.Literal(true) });
const id = Schema.String.check(Schema.isPattern(/^[1-9][0-9]{0,19}$/u));
const strict = { onExcessProperty: "error" } as const;
export class PreviewDeliveryFailure extends Schema.TaggedErrorClass<PreviewDeliveryFailure>()(
  "PreviewDeliveryFailure",
  {
    outcome: Schema.Literals(["refused", "rejected", "uncertain"]),
    quarantine: Schema.Literals(["none", "requested", "confirmed"]),
  },
) {}
const refused = new PreviewDeliveryFailure({ outcome: "refused", quarantine: "none" });

interface Host {
  readonly controller: string;
  readonly http: HttpClient.HttpClient;
  readonly authority: Pick<
    OAuthResourceTokenAuthorizerApi<unknown>,
    "requireAuthorizedBearerToken"
  >;
  readonly clientId: string;
  readonly guildId: string;
  readonly target: string;
  readonly channel: (channelId: string) => Effect.Effect<{ id: string; guild_id: string }, unknown>;
  readonly sendMessage: (input: SendMessageInput) => Effect.Effect<SendMessageReceipt, unknown>;
}

// The worker performs only one step. A late reply cannot advance the caller.
const bounded = <A, E>(step: Effect.Effect<A, E>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const worker = yield* Effect.forkDetach(Effect.interruptible(step));
      return yield* restore(
        Effect.interruptible(Fiber.join(worker)).pipe(Effect.timeout(5000)),
      ).pipe(Effect.onError(() => Effect.sync(() => worker.interruptUnsafe())));
    }),
  );

const controllerClient = (http: HttpClient.HttpClient, origin: string, bearer: string) => {
  const execute = http.execute.bind(http);
  return <I, A>(
    path: string,
    request: Schema.Codec<I, unknown>,
    body: I,
    status: number,
    response: Schema.Decoder<A>,
  ) =>
    bounded(
      Effect.gen(function* () {
        const post = yield* HttpClientRequest.schemaBodyJson(request)(body)(
          HttpClientRequest.post(origin + PreviewControllerHttpPrefix + path).pipe(
            HttpClientRequest.bearerToken(bearer),
          ),
        );
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const reply = yield* restore(execute(post));
            if (reply.status !== status) {
              yield* closeUnreadHttpClientResponseBodyDetached(reply);
              return yield* Effect.fail(refused);
            }
            return yield* restore(
              HttpClientResponse.schemaBodyJson(
                response,
                strict,
              )(withCancellableHttpClientResponseJson(reply)),
            );
          }),
        );
      }).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
    );
};

const unexpired = (exp: number | undefined, now: number) =>
  exp === undefined || (Number.isFinite(exp) && exp * 1000 > now);
const authenticate = (verify: Host["authority"]["requireAuthorizedBearerToken"], bearer: string) =>
  Effect.gen(function* () {
    const token = yield* verify(bearer);
    yield* authorizeSheetBotAdmission("delivery", token);
    const session = token.previewSession;
    if (
      !session?.sessionId.trim() ||
      !Number.isSafeInteger(session.generation) ||
      session.generation < 1 ||
      !token.clientId?.trim() ||
      !["sheet-bot", "sheet-workflows-runner"].includes(session.role)
    )
      return yield* Effect.fail(refused);
    if (!unexpired(token.exp, yield* Clock.currentTimeMillis)) return yield* Effect.fail(refused);
    // Copy scalar claims: an authorizer may reuse a mutable cached binding.
    return {
      clientId: token.clientId,
      sessionId: session.sessionId,
      generation: session.generation,
      role: session.role,
      exp: token.exp,
    };
  });
type Caller = Effect.Success<ReturnType<typeof authenticate>>;
const sameCaller = (a: Caller, b: Caller) =>
  a.clientId === b.clientId &&
  a.sessionId === b.sessionId &&
  a.generation === b.generation &&
  a.role === b.role &&
  a.exp === b.exp;
const matches = (receipt: SendMessageReceipt, input: SendMessageInput) => {
  const actual = receipt.target.message.conversation;
  const expected = input.conversation;
  return (
    receipt.deliveryKey === input.deliveryKey &&
    Schema.is(id)(receipt.target.message.messageId) &&
    actual.conversationId === expected.conversationId &&
    actual.workspace.workspaceId === expected.workspace.workspaceId &&
    actual.workspace.client.platform === "discord" &&
    actual.workspace.client.clientId === expected.workspace.client.clientId
  );
};
const textOnly = Schema.Struct({ content: Schema.String.check(Schema.isPattern(/\S/u)) });
const validateMessage = (host: Host, input: SendMessageInput) => {
  const { workspace, conversationId } = input.conversation;
  if (
    ![conversationId, host.guildId, host.clientId].every(Schema.is(id)) ||
    workspace.workspaceId !== host.guildId ||
    workspace.client.platform !== "discord" ||
    workspace.client.clientId !== host.clientId
  )
    throw refused;
  if (
    !Schema.is(admitted)({ target: host.target }) ||
    !Schema.is(textOnly)(input.message) ||
    Object.keys(input.message).length !== 1
  )
    throw refused;
};
const snapshot = (host: Host, credential: Redacted.Redacted<string>, raw: unknown) => {
  const origin = URL.parse(host.controller);
  const bearer = Redacted.value(credential);
  const input = Schema.decodeUnknownSync(SendMessageInput, strict)(structuredClone(raw));

  if (
    !origin ||
    origin.protocol !== "https:" ||
    host.controller !== origin.origin ||
    !/^[-A-Za-z0-9._~+/]+=*$/u.test(bearer)
  )
    throw refused;
  validateMessage(host, input);
  return {
    input,
    bearer,
    expected: host.target,
    verify: host.authority.requireAuthorizedBearerToken.bind(host.authority),
    lookup: host.channel.bind(host),
    send: host.sendMessage.bind(host),
    call: controllerClient(host.http, origin.origin, bearer),
  };
};

// Private, one-shot, trusted single-attempt transport and provider only.
// The controller must enforce stable work-key exclusion across invocations.
export const deliverPreviewGuildMessage = (
  host: Host,
  credential: Redacted.Redacted<string>,
  raw: unknown,
) => {
  const pinned = Effect.runSyncExit(
    Effect.try({ try: () => snapshot(host, credential, raw), catch: () => refused }),
  );
  if (Exit.isFailure(pinned)) return Effect.fail(refused);
  const { input, bearer, expected, verify, lookup, send, call } = pinned.value;
  const channel = input.conversation.conversationId;
  const resourceId = input.conversation.workspace.workspaceId;
  let started = false;
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      if (started) return yield* Effect.fail(refused);
      started = true;
      const work = {
        workId: "bot-delivery:" + input.deliveryKey,
        admissionAttemptId: randomUUID(),
      };
      let submitted = false;
      const result = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            const original = yield* bounded(authenticate(verify, bearer));
            submitted = true;
            const ack = yield* call(
              paths.admit,
              PreviewExternalTargetWorkRequest,
              { ...work, resourceId, consumer: "bot-delivery", kind: "guild", mode: "write" },
              202,
              admitted,
            );
            if (ack.target !== expected) return yield* Effect.fail(refused);
            const found = yield* bounded(Effect.suspend(() => lookup(channel)));
            if (found.id !== channel || found.guild_id !== resourceId) {
              // The provider write has provably never been invoked.
              yield* call(paths.releaseRejected, transition, work, 200, released);
              return undefined;
            }
            // Live authority is required to start a write, not to finish its exact receipt.
            // Keep dispatch outside the detached verifier so a late result cannot send.
            const message = structuredClone(input);
            const current = yield* bounded(authenticate(verify, bearer));
            if (!sameCaller(original, current)) return yield* Effect.fail(refused);
            const receipt = yield* bounded(
              Effect.gen(function* () {
                if (!unexpired(original.exp, yield* Clock.currentTimeMillis))
                  return yield* Effect.fail(refused);
                return yield* send(message);
              }),
            );
            const verified = Schema.decodeUnknownSync(
              SendMessageReceipt,
              strict,
            )(structuredClone(receipt));
            if (!matches(verified, input)) return yield* Effect.fail(refused);
            yield* call(
              paths.settle,
              transition,
              work,
              200,
              PreviewExternalTargetWorkSettledResponse,
            );
            return verified;
          }),
        ),
      );
      if (Exit.isSuccess(result)) {
        if (result.value === undefined)
          return yield* Effect.fail(
            new PreviewDeliveryFailure({ outcome: "rejected", quarantine: "none" }),
          );
        return result.value;
      }
      const quarantine = submitted
        ? yield* Effect.exit(
            call(
              paths.quarantine,
              transition,
              work,
              200,
              PreviewExternalTargetWorkQuarantinedResponse,
            ),
          )
        : undefined;
      if (Cause.hasInterrupts(result.cause)) return yield* Effect.interrupt;
      if (!quarantine) return yield* Effect.fail(refused);
      return yield* Effect.fail(
        new PreviewDeliveryFailure({
          outcome: "uncertain",
          quarantine: Exit.isSuccess(quarantine) ? "confirmed" : "requested",
        }),
      );
    }),
  );
};
