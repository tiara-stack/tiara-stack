import { Zero } from "@rocicorp/zero";
import { createIsomorphicFn } from "@tanstack/react-start";
import { Duration, Effect, Match, Option, Predicate, Redacted, Schema, Stream } from "effect";
import { AsyncResult, Atom } from "effect/unstable/reactivity";
import {
  WorkflowObservationInvalidData,
  WorkflowTransportUnavailable,
  type WorkflowEnqueueError,
  type WorkflowObservationError,
} from "effect-zero-workflow/contract/transport";
import {
  type AnyWorkflowContract,
  type RunReference,
  type WorkflowClient,
  type WorkflowContractInput,
  type WorkflowRun,
} from "effect-zero-workflow/contract";
import { ZeroClient as BaseZeroClient } from "typhoon-zero/client";
import {
  makeSheetClient,
  mutators,
  schema,
  type Schema as SheetZeroSchema,
  type SheetClient,
} from "sheet-zero-api";
import { HttpClient, HttpClientError, HttpClientRequest } from "effect/unstable/http";
import { makeSheetWorkflowHttpClients } from "sheet-workflow-http-client";
import { authClientAtom, sessionAtom } from "#/lib/auth";
import { sheetWorkflowsBaseUrlAtom, sheetZeroBaseUrlAtom } from "#/lib/configAtoms";
import {
  ensureSheetWebOAuthAccessToken,
  isPreviewGatewayDependencyUrl,
  previewGatewayOAuthMarker,
  refreshSheetWebOAuthAccessToken,
} from "#/lib/oauth";
import { runtimeAtom } from "#/lib/runtime";
import { getAccount } from "sheet-auth/client";

class SheetWebZeroBrowserOnlyError extends Schema.TaggedErrorClass<SheetWebZeroBrowserOnlyError>()(
  "SheetWebZeroBrowserOnlyError",
  {
    message: Schema.Literal("Sheet Zero is available after browser hydration"),
  },
) {}

class SheetWebZeroUnauthorized extends Schema.TaggedErrorClass<SheetWebZeroUnauthorized>()(
  "SheetWebZeroUnauthorized",
  { message: Schema.String },
) {}

class SheetWebWorkflowFailure extends Schema.TaggedErrorClass<SheetWebWorkflowFailure>()(
  "SheetWebWorkflowFailure",
  {
    workflow: Schema.String,
    message: Schema.String,
    failure: Schema.Unknown,
  },
) {}

/** Returns a contract-declared workflow failure without exposing transport details to callers. */
export const declaredWorkflowFailure = (error: unknown): unknown => {
  if (!Predicate.isTagged("SheetWebWorkflowFailure")(error)) return undefined;
  if (!Predicate.hasProperty(error, "failure")) return undefined;
  const failure = error.failure;
  if (!Predicate.isTagged("Declared")(failure)) return undefined;
  return Predicate.hasProperty(failure, "error") ? failure.error : undefined;
};

type WorkflowZeroContext = {
  readonly principalId: string;
  readonly visibilityKey: string;
};
type BrowserZero = Zero<SheetZeroSchema, undefined, WorkflowZeroContext>;
type SheetWorkflowClients = ReturnType<typeof makeSheetWorkflowHttpClients>;
type WorkflowInvoker<Contract extends AnyWorkflowContract> = Pick<
  WorkflowClient<Contract, WorkflowEnqueueError, WorkflowObservationError>,
  "enqueue" | "get"
>;
const unavailable = (operation: "Enqueue" | "Observe", message: string) =>
  new WorkflowTransportUnavailable({ operation, retryable: true, message });

const invalidWorkflowData = (message: string) => new WorkflowObservationInvalidData({ message });

const workflowObservationInitialPollInterval = Duration.millis(250);
const workflowObservationMaxPollInterval = Duration.seconds(2);
const workflowObservationTimeout = Duration.seconds(60);

const isEmptyResponseBodyError = (error: unknown) =>
  HttpClientError.isHttpClientError(error) && Predicate.isTagged("EmptyBodyError")(error.reason);

export const makeSheetWebOAuthHttpClient = ({
  httpClient,
  getAccessToken,
  refreshAccessToken,
}: {
  readonly httpClient: HttpClient.HttpClient;
  readonly getAccessToken: () => string;
  readonly refreshAccessToken: () => Promise<string>;
}): HttpClient.HttpClient => {
  let refreshInFlight: Promise<string> | undefined;

  const refreshAccessTokenOnce = () => {
    if (refreshInFlight !== undefined) return refreshInFlight;

    const pending = Promise.resolve().then(refreshAccessToken);
    refreshInFlight = pending;
    void pending.then(
      () => {
        if (refreshInFlight === pending) refreshInFlight = undefined;
      },
      () => {
        if (refreshInFlight === pending) refreshInFlight = undefined;
      },
    );
    return pending;
  };

  const executeWithToken = (request: HttpClientRequest.HttpClientRequest, token: string) =>
    httpClient.execute(HttpClientRequest.bearerToken(request, token));

  return HttpClient.make((request) => {
    const requestedToken = getAccessToken();
    return executeWithToken(request, requestedToken).pipe(
      Effect.flatMap((response) => {
        if (response.status !== 401) return Effect.succeed(response);

        return Effect.gen(function* () {
          const token = yield* (
            getAccessToken() === requestedToken
              ? Effect.tryPromise(() => refreshAccessTokenOnce())
              : Effect.succeed(getAccessToken())
          ).pipe(
            Effect.map(Option.some),
            Effect.catch(() => Effect.succeed(Option.none<string>())),
          );

          return yield* Option.match(token, {
            onNone: () => Effect.succeed(response),
            onSome: (freshToken) =>
              Stream.runDrain(response.stream).pipe(
                Effect.catchIf(isEmptyResponseBodyError, () => Effect.void),
                Effect.flatMap(() => executeWithToken(request, freshToken)),
              ),
          });
        });
      }),
    );
  });
};

const nextWorkflowObservationPollInterval = (current: Duration.Duration) =>
  Duration.min(Duration.times(current, 2), workflowObservationMaxPollInterval);

const observeWorkflowUntilTerminal = <Contract extends AnyWorkflowContract>(
  workflow: WorkflowInvoker<Contract>,
  reference: RunReference<Contract>,
  onObservationStart: (() => void) | undefined,
  pollInterval: Duration.Duration = workflowObservationInitialPollInterval,
): Effect.Effect<Option.Option<WorkflowRun<Contract>>, WorkflowObservationError> =>
  Stream.suspend(() => {
    onObservationStart?.();
    return workflow.get(reference);
  }).pipe(
    Stream.filter((run): run is Option.Some<WorkflowRun<Contract>> => Option.isSome(run)),
    Stream.map((run) => run.value),
    Stream.takeUntil((run) => run.result._tag !== "Pending"),
    Stream.runLast,
    Effect.flatMap((observed) => {
      const pollAgain = Effect.sleep(pollInterval).pipe(
        Effect.flatMap(() =>
          Effect.suspend(() =>
            observeWorkflowUntilTerminal(
              workflow,
              reference,
              onObservationStart,
              nextWorkflowObservationPollInterval(pollInterval),
            ),
          ),
        ),
      );
      return Option.match(observed, {
        onNone: () => pollAgain,
        onSome: (run) =>
          run.result._tag === "Pending" ? pollAgain : Effect.succeed(Option.some(run)),
      });
    }),
  );

const sheetZeroAuthReconnectMaxAttempts = 3;
const sheetZeroAuthReconnectBaseDelayMs = 250;

const isZeroApiServerError = (reason: string) =>
  reason.includes("Fetch from API server returned non-OK status");

export const shouldReconnectSheetZeroAuth = (
  state: BrowserZero["connection"]["state"]["current"],
) =>
  Match.value(state).pipe(
    Match.when({ name: "needs-auth" }, () => true),
    Match.when({ name: "error" }, ({ reason }) => isZeroApiServerError(reason)),
    Match.orElse(() => false),
  );

type SheetZeroAuthReconnectOptions = {
  readonly reconnect: (forceRefresh: boolean) => Promise<void>;
  readonly isClosed: () => boolean;
  readonly sleep?: (delayMs: number) => Promise<void>;
  readonly log?: (
    message: string,
    details: { readonly attempt: number; readonly error: unknown },
  ) => void;
};

export const runSheetZeroAuthReconnect = async ({
  reconnect,
  isClosed,
  sleep = (delayMs) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
  log = (message, details) => console.warn(message, details),
}: SheetZeroAuthReconnectOptions): Promise<boolean> => {
  for (let attempt = 1; attempt <= sheetZeroAuthReconnectMaxAttempts; attempt += 1) {
    if (isClosed()) return false;
    if (attempt > 1) {
      await sleep(sheetZeroAuthReconnectBaseDelayMs * 2 ** (attempt - 2));
    }
    if (isClosed()) return false;

    try {
      await reconnect(attempt === 1);
      return true;
    } catch (error) {
      log("Sheet Zero authentication reconnect attempt failed", { attempt, error });
    }
  }
  return false;
};

export interface SheetWebZeroClient {
  readonly principalId: string;
  readonly endpoint: URL;
  readonly zero: BrowserZero;
  readonly sheet: SheetClient;
  readonly workflows: SheetWorkflowClients;
  readonly refreshAuth: (accessToken: string) => void;
  readonly close: () => void;
}

type SheetWebZeroOptions = {
  readonly principalId: string;
  readonly endpoint: URL;
  readonly workflowEndpoint: URL;
  readonly accessToken: string;
  readonly httpClient: HttpClient.HttpClient;
};

const makeSheetWebZeroClient = (
  options: SheetWebZeroOptions,
  onClientStateNotFound: () => void,
): SheetWebZeroClient => {
  const previewGatewayMediated = isPreviewGatewayDependencyUrl(options.endpoint);
  let currentAccessToken = previewGatewayMediated ? previewGatewayOAuthMarker : options.accessToken;
  const zero = new Zero({
    cacheURL: options.endpoint.href.replace(/\/$/, ""),
    userID: options.principalId,
    onClientStateNotFound,
    auth: currentAccessToken,
    schema,
    mutators,
    context: {
      principalId: options.principalId,
      visibilityKey: `account:${options.principalId}`,
    },
  });
  const zeroClient = Effect.runSync(
    BaseZeroClient.ZeroClient<SheetZeroSchema, undefined, WorkflowZeroContext>().make(zero),
  );
  const sheet = Effect.runSync(makeSheetClient(zeroClient));
  const workflowHttpClient = makeSheetWebOAuthHttpClient({
    httpClient: options.httpClient,
    getAccessToken: () => currentAccessToken,
    refreshAccessToken: async () => {
      if (previewGatewayMediated) return previewGatewayOAuthMarker;
      const accessToken = await Effect.runPromise(refreshSheetWebOAuthAccessToken());
      if (Option.isNone(accessToken)) {
        throw new Error("Sheet web OAuth refresh returned no access token");
      }
      currentAccessToken = accessToken.value;
      return currentAccessToken;
    },
  });
  const allWorkflows = makeSheetWorkflowHttpClients(workflowHttpClient, {
    baseUrl: options.workflowEndpoint.href,
  });
  let closed = false;
  let refreshing = false;

  const reconnect = async () => {
    if (closed || refreshing) return;
    refreshing = true;
    try {
      await runSheetZeroAuthReconnect({
        isClosed: () => closed,
        reconnect: async (forceRefresh) => {
          const accessToken = await Effect.runPromise(
            forceRefresh ? refreshSheetWebOAuthAccessToken() : ensureSheetWebOAuthAccessToken(),
          );
          if (Option.isNone(accessToken)) {
            throw new Error("Sheet Zero authentication refresh returned no access token");
          }
          currentAccessToken = accessToken.value;
          await zero.connection.connect({ auth: accessToken.value });
          if (zero.connection.state.current.name !== "connected") {
            throw new Error("Sheet Zero remained unauthenticated after reconnect");
          }
        },
      });
    } finally {
      refreshing = false;
    }
  };

  const unsubscribe = zero.connection.state.subscribe((state) => {
    if (shouldReconnectSheetZeroAuth(state)) void reconnect().catch(() => undefined);
  });

  return {
    principalId: options.principalId,
    endpoint: options.endpoint,
    zero,
    sheet,
    workflows: allWorkflows,
    refreshAuth: (accessToken) => {
      if (closed || accessToken === currentAccessToken) return;
      currentAccessToken = accessToken;
      void zero.connection.connect({ auth: accessToken });
    },
    close: () => {
      if (closed) return;
      closed = true;
      unsubscribe();
      void zero.close();
    },
  };
};

type CachedSheetWebZeroClient = {
  readonly client: SheetWebZeroClient;
  readonly holders: Set<() => void>;
  cached: boolean;
};

type SheetWebZeroClientLease = {
  readonly client: SheetWebZeroClient;
  readonly release: () => void;
};

const clients = new Map<string, CachedSheetWebZeroClient>();

const clientKey = (principalId: string, endpoint: URL, workflowEndpoint: URL) =>
  `${principalId}:${endpoint.href}:${workflowEndpoint.href}`;

const closeWhenUnused = (entry: CachedSheetWebZeroClient) => {
  if (entry.cached || entry.holders.size > 0) return;
  entry.client.close();
};

const retireClient = (key: string, entry: CachedSheetWebZeroClient) => {
  if (clients.get(key) === entry) clients.delete(key);
  entry.cached = false;
  closeWhenUnused(entry);
};

const clearSheetZeroClients = () => {
  for (const [key, entry] of clients) retireClient(key, entry);
  clients.clear();
};

const leaseClient = (
  key: string,
  entry: CachedSheetWebZeroClient,
  refresh: () => void,
): SheetWebZeroClientLease => {
  const holder = () => refresh();
  entry.holders.add(holder);
  return {
    client: entry.client,
    release: () => {
      if (entry.holders.delete(holder) && entry.holders.size === 0) retireClient(key, entry);
    },
  };
};

export const acquireSheetWebZeroClient = (
  options: SheetWebZeroOptions,
  refresh: () => void,
): SheetWebZeroClientLease => {
  const key = clientKey(options.principalId, options.endpoint, options.workflowEndpoint);
  const existing = clients.get(key);
  if (Predicate.isNotUndefined(existing)) {
    existing.client.refreshAuth(options.accessToken);
    return leaseClient(key, existing, refresh);
  }

  for (const [existingKey, entry] of clients) {
    if (existingKey !== key) {
      retireClient(existingKey, entry);
    }
  }

  const entry: CachedSheetWebZeroClient = {
    client: makeSheetWebZeroClient(options, () => {
      // Zero has disabled the missing group. Evict before refreshing so even
      // synchronous subscribers acquire a fresh group without a page reload.
      if (clients.get(key) !== entry) return;
      retireClient(key, entry);
      for (const notify of entry.holders) notify();
    }),
    holders: new Set(),
    cached: true,
  };
  clients.set(key, entry);
  return leaseClient(key, entry, refresh);
};

const browserSheetZeroClient = createIsomorphicFn()
  .server((_options: SheetWebZeroOptions, _refresh: () => void) =>
    Effect.fail(
      new SheetWebZeroBrowserOnlyError({
        message: "Sheet Zero is available after browser hydration",
      }),
    ),
  )
  .client((options: SheetWebZeroOptions, refresh: () => void) =>
    Effect.try({
      try: () => acquireSheetWebZeroClient(options, refresh),
      catch: () => new SheetWebZeroUnauthorized({ message: "Sheet Zero could not be initialized" }),
    }),
  );

// A waiting success can still contain the client whose lease was just released.
// Expose it as pending so both reactive queries and one-shot mutations wait.
export const settledSheetZeroClient = <E>(
  result: AsyncResult.AsyncResult<SheetWebZeroClient, E>,
): AsyncResult.AsyncResult<SheetWebZeroClient, E> =>
  result.waiting ? AsyncResult.initial(true) : result;

export const sheetZeroClientAtom = runtimeAtom
  .atom(
    Effect.fnUntraced(function* (get) {
      const session = yield* get.result(sessionAtom);
      if (Option.isNone(session)) {
        clearSheetZeroClients();
        return yield* Effect.fail(
          new SheetWebZeroUnauthorized({
            message: "Sheet Zero requires an authenticated principal",
          }),
        );
      }

      const endpoint = yield* get.result(sheetZeroBaseUrlAtom);
      const previewGatewayMediated = isPreviewGatewayDependencyUrl(endpoint);
      const accessToken = previewGatewayMediated
        ? Option.some(previewGatewayOAuthMarker)
        : yield* ensureSheetWebOAuthAccessToken();
      if (Option.isNone(accessToken)) {
        clearSheetZeroClients();
        return yield* Effect.fail(
          new SheetWebZeroUnauthorized({ message: "Sheet Zero requires an OAuth access token" }),
        );
      }

      const authClient = yield* get.result(authClientAtom);
      const account = yield* getAccount(
        authClient,
        ["discord"],
        !previewGatewayMediated && Predicate.isNotUndefined(session.value.token)
          ? {
              Authorization: `Bearer ${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ Redacted.value(session.value.token) /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
            }
          : undefined,
      ).pipe(
        Effect.tapError(() => Effect.sync(clearSheetZeroClients)),
        Effect.mapError(
          () => new SheetWebZeroUnauthorized({ message: "Sheet Zero requires a Discord account" }),
        ),
      );
      const principalId = account.accountId;

      const workflowEndpoint = yield* get.result(sheetWorkflowsBaseUrlAtom);
      const httpClient = yield* HttpClient.HttpClient;
      const lease = yield* browserSheetZeroClient(
        { principalId, endpoint, workflowEndpoint, accessToken: accessToken.value, httpClient },
        () => get.refreshSelf(),
      );
      yield* Effect.addFinalizer(() => Effect.sync(lease.release));
      return lease.client;
    }),
  )
  .pipe(Atom.setIdleTTL(Duration.minutes(5)), Atom.map(settledSheetZeroClient));

export const runSheetWorkflow = <
  Contract extends AnyWorkflowContract,
  SuccessSchema extends Schema.Codec<unknown, unknown, never, never>,
>(
  workflow: WorkflowInvoker<Contract>,
  input: WorkflowContractInput<Contract>,
  successSchema: SuccessSchema,
  onObservationStart?: () => void,
) =>
  Effect.gen(function* () {
    const reference = yield* workflow.enqueue(input).pipe(
      Effect.timeoutOrElse({
        duration: Duration.seconds(30),
        orElse: () => Effect.fail(unavailable("Enqueue", "Sheet Zero workflow enqueue timed out")),
      }),
    );
    const terminal = yield* observeWorkflowUntilTerminal(
      workflow,
      reference,
      onObservationStart,
    ).pipe(
      Effect.timeoutOrElse({
        duration: workflowObservationTimeout,
        orElse: () =>
          Effect.fail(unavailable("Observe", "Sheet Zero workflow observation timed out")),
      }),
    );

    if (Option.isNone(terminal)) {
      return yield* Effect.fail(
        invalidWorkflowData("Sheet Zero completed observation without a workflow run"),
      );
    }

    return yield* Match.value(terminal.value.result).pipe(
      Match.discriminatorsExhaustive("_tag")({
        Success: ({ value }) => Schema.decodeUnknownEffect(successSchema)(value),
        Failure: ({ failure }) =>
          Effect.fail(
            new SheetWebWorkflowFailure({
              workflow: reference.contractIdentity,
              message: "The workflow did not complete successfully",
              failure,
            }),
          ),
        Pending: () =>
          Effect.fail(invalidWorkflowData("Sheet Zero returned a pending terminal workflow run")),
      }),
    );
  });
