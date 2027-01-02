import {
  checkedTabNotice,
  explainVisibility,
  checkFocus,
  checkRoomArgument,
  resolveCheckScope,
  type CheckScope,
  type CheckSelection,
} from "./sheetCheck";
import { createHash } from "node:crypto";
import { inlineCode } from "@discordjs/formatters";
import { combinedDraft, draftChanges, literalDraftText } from "./sheetChanges";
import { entryPreview, namedActions, sharedCells, teamLabelPreview } from "./sheetEntries";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import { Ix } from "dfx";
import {
  eventPreview,
  rangePreview,
  addSchedulePreview,
  scheduleSettings,
  type Tabs,
  type EditInput,
} from "./sheetPreview";
import { enqueueWithReceipt, type RequestRecord } from "../utils/requestReceipt";
import {
  ApplicationIntegrationType,
  InteractionContextType,
  MessageFlags,
} from "discord-api-types/v10";
import { Interaction } from "dfx-discord-utils";
import {
  CommandHelper,
  InteractionResponse,
  type CommandInteractionResponseContext,
  type StringOptionBuilder,
} from "dfx-discord-utils/utils";
import {
  Cache,
  Cause,
  Clock,
  Context,
  Data,
  DateTime,
  Duration,
  Effect,
  Equal,
  Match,
  Option,
  Predicate,
  Random,
  Result,
  Schedule,
  Semaphore,
  Schema,
  Stream,
} from "effect";
import {
  FetchHttpClient,
  Headers,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";
import {
  migrateWebSheetConfiguration,
  normalizeConfiguration,
  normalizeScheduleTimeReference,
  scheduleTimeReferenceFromMetadata,
  scheduleTimeReferenceForDraft,
  scheduleTimeReferenceMetadataForEventFromSource,
  scheduleTimeReferenceMetadataForSource,
  inspectSheetConfigurationFileText,
  maximumSheetConfigurationFileBytes,
  formatSheetConfigurationSummary,
  serializeSheetConfigurationFile,
  sheetConfigurationRanges,
  configurationBindingDiagnostics,
  sheetScheduleFields as fields,
  sheetUserFields as userFields,
  configurationDimensionDiagnostics,
  configurationPublicationDiagnostics,
  decodeSheetDiagnostics,
  sheetPublicationDiagnostics,
  isGridDimensionMismatch,
  validateDecodedWebSheetConfiguration,
  validateStoredSheetConfigurationRevision,
  SheetConfigurationDiagnostic,
  SheetConfigurationSource,
  WebSheetConfiguration,
  sourceForLegacySettings,
} from "sheet-domain";
import {
  type SheetConnectCancellation,
  type SheetConnectContinuation,
  type SheetConnectPreview,
  SheetConfigurationEditDraftInput,
  SheetConfigurationSaveDraftInput,
  SpreadsheetId,
  WorkspaceCapabilities,
  WorkspaceId,
} from "sheet-workflow-contracts";
import {
  SheetWorkflowHttpRequestContext,
  SheetWorkflowHttpClient,
  SheetZeroClient,
  type SheetWorkflowHttpClientShape,
} from "../services";
import {
  decodeWorkflowWorkspaceId,
  requireString,
  resolveGuildId,
  isDiscordSnowflakeId,
} from "../utils/commandHelpers";
import { config } from "../config";

import { terminalRunFromSubscription } from "../utils/workflowObservation";

class SheetCommandError extends Data.TaggedError("SheetCommandError")<{
  readonly message: string;
  readonly cause?: unknown;
  readonly metadataUnavailable?: true;
}> {}

type SheetConfigurationState = {
  readonly legacySpreadsheetId?: string | undefined;
  readonly draftVersion: number;
  readonly source: typeof SheetConfigurationSource.Type;
  readonly baseRevisionId: string | null;
  readonly baselineDigest: string | null;
  readonly configuration: typeof WebSheetConfiguration.Type | null;
  readonly diagnostics: ReadonlyArray<typeof SheetConfigurationDiagnostic.Type>;
  readonly activeRevisionId: string | null;
};

type OwnedSheetConfigurationState = Omit<SheetConfigurationState, "source"> & {
  readonly source: Extract<SheetConfigurationState["source"], { readonly kind: "owned" }>;
};

type SheetConfigurationAuthorizationClient = Pick<
  SheetWorkflowHttpClientShape,
  "authorizationLoadWorkspaceCapabilities"
>;

const workflowObservationTimeout = Duration.seconds(60);
const postWriteReadTimeout = Duration.seconds(5);
type AuthorizationLoadWorkspaceCapabilitiesObserver =
  (typeof SheetZeroClient.Service)["observeAuthorizationLoadWorkspaceCapabilities"];
type SheetConfigurationZeroClient = Pick<
  typeof SheetZeroClient.Service,
  "getSheetConfiguration" | "getWorkspaceConfig" | "observeAuthorizationLoadWorkspaceCapabilities"
>;

const makeDefaultState = (
  source: typeof SheetConfigurationSource.Type,
): SheetConfigurationState => ({
  draftVersion: 0,
  source,
  baseRevisionId: null,
  baselineDigest: null,
  configuration: null,
  diagnostics: [],
  activeRevisionId: null,
});

const decodeValue = <A>(schema: Schema.Decoder<A, never>, value: unknown, message: string) =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError((cause) => new SheetCommandError({ message, cause })),
  );

const decodeStored = <A>(schema: Schema.Decoder<A, never>, value: unknown, label: string) =>
  decodeValue(schema, value, `Stored ${label} is invalid.`);

const loadConfigurationState = Effect.fn("sheet.loadConfigurationState")(function* (
  client: Pick<typeof SheetZeroClient.Service, "getSheetConfiguration" | "getWorkspaceConfig">,
  workspaceId: string,
  mode: "command" | "publication" = "command",
) {
  const row = yield* client.getSheetConfiguration(workspaceId);
  if (Option.isNone(row)) {
    const workspace = yield* client.getWorkspaceConfig(workspaceId);
    return Option.match(workspace, {
      onNone: () => makeDefaultState({ kind: "owned", revisionId: null }),
      onSome: ({ sheetId }) =>
        Predicate.isString(sheetId) && sheetId.trim().length > 0
          ? { ...makeDefaultState(sourceForLegacySettings()), legacySpreadsheetId: sheetId }
          : makeDefaultState({ kind: "owned", revisionId: null }),
    });
  }

  const source = yield* decodeStored(
    SheetConfigurationSource,
    row.value.source,
    "configuration source",
  );
  const configuration =
    row.value.draft === null
      ? null
      : yield* decodeStored(WebSheetConfiguration, row.value.draft, "configuration draft");
  // A corrupt draft diagnostic must block readiness without preventing a live check.
  const diagnostics =
    mode === "publication"
      ? Option.getOrElse(
          decodeSheetDiagnostics(row.value.diagnostics),
          (): SheetConfigurationState["diagnostics"] => [
            {
              severity: "error",
              code: "InvalidSchema",
              path: "diagnostics",
              message: "Invalid stored diagnostics.",
            },
          ],
        )
      : yield* decodeStored(
          Schema.Array(SheetConfigurationDiagnostic),
          row.value.diagnostics,
          "configuration diagnostics",
        );

  return {
    legacySpreadsheetId: undefined,
    draftVersion: row.value.draftVersion,
    source,
    baseRevisionId: row.value.baseRevisionId,
    baselineDigest: row.value.baselineDigest,
    configuration,
    diagnostics,
    activeRevisionId: row.value.activeRevisionId,
  } satisfies SheetConfigurationState;
});

const missingLiveConfigurationMessage = (revision: string | null, workspaceId: string) =>
  revision === null
    ? `No live configuration to check. Use /sheet status server:${workspaceId} to review setup.`
    : "The live revision is unavailable. Try again.";

const loadActiveConfiguration = Effect.fn("sheet.loadActiveConfiguration")(function* (
  client: Pick<typeof SheetZeroClient.Service, "getSheetConfigurationRevisions">,
  workspaceId: string,
  revisionId: string | null,
) {
  if (revisionId === null) return null;
  const revisions = yield* client.getSheetConfigurationRevisions(workspaceId);
  const revision = revisions.find((candidate) => candidate.revisionId === revisionId);
  return revision === undefined
    ? null
    : yield* decodeStored(WebSheetConfiguration, revision.configuration, "active configuration");
});

const hasConfigurationErrors = (
  diagnostics: ReadonlyArray<typeof SheetConfigurationDiagnostic.Type>,
) => diagnostics.some(({ severity }) => severity === "error");

const isSheetCommandError = (error: unknown): error is SheetCommandError =>
  Predicate.isTagged("SheetCommandError")(error) &&
  Predicate.hasProperty(error, "message") &&
  Predicate.isString(error.message);

const isCommandHelperError = (error: unknown): error is { readonly message: string } =>
  Predicate.isTagged("SheetBotUtilsCommandHelpersError")(error) &&
  Predicate.hasProperty(error, "message") &&
  Predicate.isString(error.message);

const configurationDiagnosticMessage = (
  diagnostics: ReadonlyArray<typeof SheetConfigurationDiagnostic.Type>,
): string => {
  return diagnostics.map(({ path, message }) => literalDraftText(path + ": " + message)).join("\n");
};

const ConfigurationAttachment = Schema.Struct({
  filename: Schema.String,
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  url: Schema.String,
  content_type: Schema.optional(Schema.String),
});
type ConfigurationAttachment = Schema.Schema.Type<typeof ConfigurationAttachment>;

const configurationAttachmentDownloadTimeout = Duration.seconds(30);

// fallow-ignore-next-line complexity
const isAllowedConfigurationAttachmentUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "cdn.discordapp.com" ||
        url.hostname.endsWith(".discordapp.com") ||
        url.hostname === "media.discordapp.net" ||
        url.hostname.endsWith(".media.discordapp.net"))
    );
  } catch {
    return false;
  }
};

const configurationDownloadError = (message: string, cause?: unknown) =>
  new SheetCommandError({ message, ...(cause === undefined ? {} : { cause }) });

const readConfigurationResponseBody = Effect.fn("sheet.readConfigurationResponseBody")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const declaredLength = Option.getOrUndefined(
    Headers.get(response.headers, "content-length").pipe(
      Option.flatMap((value) => {
        const length = Number(value);
        return Number.isSafeInteger(length) && length >= 0 ? Option.some(length) : Option.none();
      }),
    ),
  );
  if (declaredLength !== undefined && declaredLength > maximumSheetConfigurationFileBytes) {
    return yield* Effect.fail(
      configurationDownloadError("Configuration files must be 1 MiB or smaller."),
    );
  }
  const body = yield* response.stream.pipe(
    Stream.runFoldEffect(
      () => ({ chunks: [] as Array<Uint8Array>, size: 0 }),
      (accumulator, chunk) => {
        const size = accumulator.size + chunk.byteLength;
        if (size > maximumSheetConfigurationFileBytes) {
          return Effect.fail(
            configurationDownloadError("Configuration files must be 1 MiB or smaller."),
          );
        }
        accumulator.chunks.push(chunk);
        return Effect.succeed({ chunks: accumulator.chunks, size });
      },
    ),
    Effect.mapError((cause) =>
      isSheetCommandError(cause)
        ? cause
        : configurationDownloadError("The attached configuration file could not be read.", cause),
    ),
  );
  const bytes = new Uint8Array(body.size);
  let offset = 0;
  for (const chunk of body.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return yield* Effect.try({
    try: () => ({
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      digest: createHash("sha256").update(bytes).digest("hex"),
    }),
    catch: () => configurationDownloadError("The file is not valid UTF-8."),
  });
});

const rejectConfigurationResponse = (
  response: HttpClientResponse.HttpClientResponse,
  cause: unknown,
) =>
  readConfigurationResponseBody(response).pipe(
    Effect.timeoutOrElse({
      duration: configurationAttachmentDownloadTimeout,
      orElse: () => Effect.succeed(undefined),
    }),
    Effect.ignore,
    Effect.andThen(
      Effect.fail(
        configurationDownloadError(
          "The attached configuration file could not be downloaded.",
          cause,
        ),
      ),
    ),
  );

const downloadConfigurationAttachmentText = Effect.fn("sheet.downloadConfigurationAttachmentText")(
  function* (httpClient: HttpClient.HttpClient, attachment: ConfigurationAttachment) {
    const response = yield* httpClient.execute(HttpClientRequest.get(attachment.url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.mapError((cause) =>
        configurationDownloadError(
          "The attached configuration file could not be downloaded.",
          cause,
        ),
      ),
    );
    const responseOk = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.catch((cause) => rejectConfigurationResponse(response, cause)),
    );
    return yield* readConfigurationResponseBody(responseOk);
  },
);

// fallow-ignore-next-line complexity
/** @internal Kept exported so the bounded attachment transport can be tested independently. */
export const readConfigurationAttachment = Effect.fn("sheet.readConfigurationAttachment")(
  function* (httpClient: HttpClient.HttpClient, attachment: ConfigurationAttachment) {
    if (attachment.size > maximumSheetConfigurationFileBytes) {
      return yield* Effect.fail(
        configurationDownloadError("Configuration files must be 1 MiB or smaller."),
      );
    }
    if (
      !attachment.filename.toLowerCase().endsWith(".json") &&
      attachment.content_type !== "application/json"
    ) {
      return yield* Effect.fail(
        new SheetCommandError({ message: "Attach a JSON Sheet Configuration file." }),
      );
    }
    if (!isAllowedConfigurationAttachmentUrl(attachment.url)) {
      return yield* Effect.fail(
        new SheetCommandError({ message: "The attached file URL is not a Discord attachment." }),
      );
    }

    const content = yield* downloadConfigurationAttachmentText(httpClient, attachment).pipe(
      Effect.timeoutOrElse({
        duration: configurationAttachmentDownloadTimeout,
        orElse: () =>
          Effect.fail(
            configurationDownloadError(
              "The attached configuration file took too long to download.",
            ),
          ),
      }),
    );
    return { ...(yield* inspectSheetConfigurationFileText(content.text)), digest: content.digest };
  },
);

const saveConfigurationImport = (options: {
  readonly historyCopy?: NonNullable<typeof SheetConfigurationSaveDraftInput.Type.historyCopy>;
  readonly response: Pick<CommandInteractionResponseContext, "editReply">;
  readonly workflowClient: Pick<SheetWorkflowHttpClientShape, "enqueueSheetConfigurationSaveDraft">;
  readonly workspaceId: typeof WorkspaceId.Type;
  readonly state: SheetConfigurationState;
  readonly configuration: typeof WebSheetConfiguration.Type;
  readonly diagnostics: ReadonlyArray<typeof SheetConfigurationDiagnostic.Type>;
}) =>
  Effect.gen(function* () {
    const summary = formatSheetConfigurationSummary(options.configuration);
    const input = yield* decodeCommandValue(
      SheetConfigurationSaveDraftInput,
      {
        workspaceId: options.workspaceId,
        expectedDraftVersion: options.state.draftVersion,
        ...(options.historyCopy ? { historyCopy: options.historyCopy } : {}),
        source: options.state.source,
        legacyBinding: null,
        baseRevisionId: options.state.baseRevisionId ?? options.state.activeRevisionId,
        baselineDigest: options.state.baselineDigest,
        configuration: options.configuration,
        diagnostics: options.diagnostics,
      },
      "import",
    );
    return yield* enqueueAndReport(
      options.response,
      options.workspaceId,
      options.historyCopy ? "Sheet Configuration history copy" : "Sheet Configuration import",
      "sheetConfiguration.saveDraft",
      (dispatch) => options.workflowClient.enqueueSheetConfigurationSaveDraft(input, dispatch),
      `Saving ${summary} as the draft. The active source remains unchanged until activation.`,
    );
  });

// The user-facing error map preserves actionable messages while hiding provider details.
const workflowErrorMessages = {
  WorkflowInvocationUnauthorized:
    "You aren't allowed to manage Sheet Configuration in that server.",
  WorkflowInputRejected: "The Sheet Configuration request was rejected as invalid.",
  WorkflowTransportUnavailable:
    "The Sheet Configuration request could not reach the workflow service. Try again.",
} as const;

type WorkflowErrorTag = keyof typeof workflowErrorMessages;

const isWorkflowError = (error: unknown): error is { readonly _tag: WorkflowErrorTag } =>
  Object.keys(workflowErrorMessages).some((tag) => Predicate.isTagged(tag)(error));

const errorMessage = (error: unknown): string =>
  Match.value(error).pipe(
    Match.when(isWorkflowError, ({ _tag }) => workflowErrorMessages[_tag]),
    Match.when(isSheetCommandError, ({ message }) => message),
    Match.when(isCommandHelperError, ({ message }) => message),
    Match.orElse(() => "I couldn't complete that Sheet Configuration request. Try again."),
  );

const runCommand = <A, E, R>(
  response: Pick<CommandInteractionResponseContext, "editReply">,
  action: Effect.Effect<A, E, R>,
): Effect.Effect<void, unknown, R> =>
  action.pipe(
    Effect.catchCause((cause) => {
      const error = Cause.squash(cause);
      return Effect.logWarning("Sheet Configuration command failed", { error }).pipe(
        Effect.andThen(response.editReply({ payload: { content: errorMessage(error) } })),
        Effect.asVoid,
      );
    }),
    Effect.asVoid,
  );

const runDeferredCommand = <Command, A, E, R>(
  command: Command,
  action: (
    command: Command,
    response: Pick<CommandInteractionResponseContext, "editReply" | "editReplyWithFiles">,
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const response = yield* InteractionResponse;
    yield* response.deferReply({ flags: MessageFlags.Ephemeral });
    yield* runCommand(response, action(command, response));
  });

export const loadInteractionWorkspaceCapabilities = (
  workflowClient: SheetConfigurationAuthorizationClient,
  observe: AuthorizationLoadWorkspaceCapabilitiesObserver,
  workspaceId: string,
) =>
  SheetWorkflowHttpRequestContext.asInteractionUser(() =>
    Effect.gen(function* () {
      const typedWorkspaceId = yield* decodeValue(
        WorkspaceId,
        workspaceId,
        "Workspace ID is invalid.",
      );
      const reference = yield* workflowClient.authorizationLoadWorkspaceCapabilities
        .enqueue({ workspaceId: typedWorkspaceId })
        .pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(30),
            orElse: () =>
              Effect.fail(
                new SheetCommandError({
                  message: "The Sheet Configuration permission check timed out.",
                }),
              ),
          }),
        );
      const interactionUser = yield* Interaction.user();
      const terminal = yield* terminalRunFromSubscription(() =>
        observe(interactionUser.id, reference),
      ).pipe(
        Effect.timeoutOrElse({
          duration: workflowObservationTimeout,
          orElse: () =>
            Effect.fail(
              new SheetCommandError({
                message: "The Sheet Configuration permission check timed out.",
              }),
            ),
        }),
      );
      const capabilities = yield* Match.value(terminal.result).pipe(
        Match.when({ _tag: "Success" }, ({ value }) =>
          decodeValue(
            WorkspaceCapabilities,
            value,
            "The Sheet Configuration permission check returned invalid data.",
          ),
        ),
        Match.orElse(() =>
          Effect.fail(
            new SheetCommandError({
              message: "Could not verify Sheet Configuration access. Try again.",
            }),
          ),
        ),
      );
      return capabilities;
    }),
  )();

export const requireSheetConfigurationManageAccess = (
  workflowClient: SheetConfigurationAuthorizationClient,
  observe: AuthorizationLoadWorkspaceCapabilitiesObserver,
  workspaceId: string,
) =>
  Effect.gen(function* () {
    const capabilities = yield* loadInteractionWorkspaceCapabilities(
      workflowClient,
      observe,
      workspaceId,
    );
    if (capabilities.workspaceId !== workspaceId || !capabilities.capabilities.includes("manage")) {
      return yield* Effect.fail(
        new SheetCommandError({
          message: "You aren't allowed to manage Sheet Configuration in that server.",
        }),
      );
    }
  });

const editorUrl = (workspaceId: string, section = "overview", field?: string, entryId?: string) =>
  Effect.gen(function* () {
    const url = new URL(
      `/dashboard/guilds/${workspaceId}/settings/sheet`,
      yield* config.sheetWebBaseUrl,
    );
    url.searchParams.set("sheetSection", section);
    if (field !== undefined) url.searchParams.set("sheetField", field);
    // Prefix numeric IDs so the router keeps them as strings.
    if (entryId !== undefined) url.searchParams.set("sheetEntry", `entry:${entryId}`);
    if (section === "users" && field !== undefined) url.searchParams.set("sheetHandoff", "grid");
    return url.href;
  });

const legacyHandoff = (workspaceId: string, state: SheetConfigurationState) =>
  Effect.gen(function* () {
    const action =
      state.baselineDigest === null ? "Import legacy settings" : "Review the legacy import";
    return yield* Effect.fail(
      new SheetCommandError({
        message: `Legacy settings are read-only here. [${action} in SheetWeb](${yield* editorUrl(workspaceId)}). JSON transfer cannot migrate the Settings tab. Nothing was saved.`,
      }),
    );
  });

const loadCommandState = (
  client: SheetConfigurationZeroClient,
  workflowClient: SheetConfigurationAuthorizationClient,
  serverId: Option.Option<string>,
  mode: "command" | "publication" | "activation" = "command",
) =>
  Effect.gen(function* () {
    const workspaceId = yield* resolveWorkspace(serverId);
    yield* requireSheetConfigurationManageAccess(
      workflowClient,
      client.observeAuthorizationLoadWorkspaceCapabilities,
      workspaceId,
    );
    const state = yield* mode === "activation"
      ? readForActivation(
          client,
          workflowClient,
          workspaceId,
          loadConfigurationState(client, workspaceId, "publication"),
        )
      : loadConfigurationState(client, workspaceId, mode);
    return { workspaceId, state };
  });

const loadOwnedCommandState = (
  client: SheetConfigurationZeroClient,
  workflowClient: SheetConfigurationAuthorizationClient,
  serverId: Option.Option<string>,
  mode: "command" | "publication" = "command",
) =>
  Effect.gen(function* () {
    const { workspaceId, state } = yield* loadCommandState(client, workflowClient, serverId, mode);
    if (state.source.kind === "legacy") {
      return yield* legacyHandoff(workspaceId, state);
    }
    return { workspaceId, state: { ...state, source: state.source } };
  });

const runOwnedServerCommand = <A, E, R>(
  server: Option.Option<string>,
  client: SheetConfigurationZeroClient,
  workflow: SheetConfigurationAuthorizationClient,
  action: (
    context: { workspaceId: typeof WorkspaceId.Type; state: OwnedSheetConfigurationState },
    response: TransferResponse,
  ) => Effect.Effect<A, E, R>,
  mode: "command" | "publication" = "command",
) =>
  runDeferredCommand(server, (target, response) =>
    loadOwnedCommandState(client, workflow, target, mode).pipe(
      Effect.flatMap((context) => action(context, response)),
    ),
  );

const requireConfigurationDraft = (
  configuration: typeof WebSheetConfiguration.Type | null,
): Effect.Effect<typeof WebSheetConfiguration.Type, SheetCommandError, never> => {
  if (Predicate.isNull(configuration)) {
    return Effect.fail(
      new SheetCommandError({
        message: "There is no Sheet Configuration draft to edit.",
      }),
    );
  }
  return Effect.succeed(configuration);
};

const enqueueAndReport = <
  const Identity extends typeof RequestRecord.Type.reference.contractIdentity,
  E,
>(
  response: Pick<CommandInteractionResponseContext, "editReply">,
  ...args: Parameters<typeof enqueueWithReceipt<Identity, E>>
) =>
  enqueueWithReceipt<Identity, E>(...args).pipe(
    Effect.flatMap((payload) => response.editReply({ payload })),
  );

const enqueueDraftEdit = (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  client: Pick<SheetWorkflowHttpClientShape, "enqueueSheetConfigurationEditDraft">,
  input: typeof SheetConfigurationEditDraftInput.Type,
  operation: string,
  details?: string,
) =>
  enqueueAndReport(
    response,
    input.workspaceId,
    operation,
    "sheetConfiguration.editDraft",
    (options) => client.enqueueSheetConfigurationEditDraft(input, options),
    details,
  );

const SheetServerResolver = Context.Service<(choice: string) => Target>(
  "sheet-bot/SheetServerResolver",
);

// Prompted IDs use the same workspace.manage check as the invocation default.
// Autocomplete values also bind the current name and membership of the selection.
const resolveWorkspace = Effect.fn("sheet.resolveWorkspace")(function* (
  server: Option.Option<string>,
) {
  if (Option.isNone(server) || isDiscordSnowflakeId(server.value))
    return yield* resolveGuildId(server).pipe(Effect.flatMap(decodeWorkflowWorkspaceId));
  const resolver = yield* Effect.serviceOption(SheetServerResolver);
  const selection = Option.isSome(resolver)
    ? yield* resolver.value(server.value).pipe(Effect.catch(() => Effect.succeed(undefined)))
    : undefined;
  if (!selection)
    return yield* Effect.fail(
      new SheetCommandError({
        message: "I couldn’t access that selection. Check your selection or permissions.",
      }),
    );
  return yield* decodeWorkflowWorkspaceId(selection.id);
});

const serverOption = (option: StringOptionBuilder) =>
  option
    .setName("server")
    .setDescription("Search servers by name or use the server ID from a private prompt")
    .setAutocomplete(true);

const decodeCommandValue = <A>(schema: Schema.Decoder<A, never>, value: unknown, label: string) =>
  decodeValue(schema, value, `${label} is invalid.`);

const rangeEditPath = Schema.Literals([
  "users.userIds",
  "users.userSheetNames",
  "users.userNotes",
  "users.monitors.ids",
  "users.monitors.names",
  "users.oshis",
  "teams.teamName",
  "teams.userNames",
  "teams.isv",
  "teams.isv.lead",
  "teams.isv.backline",
  "teams.isv.talent",
  "teams.tags",
  "teams.oshiRange",
  "schedules.hourRange",
  "schedules.breakRange",
  "schedules.monitorRange",
  "schedules.fillRange",
  "schedules.overfillRange",
  "schedules.standbyRange",
  "schedules.screenshotRange",
  "schedules.noteRange",
  "schedules.visibleCell",
]);

const missingCommandOption = (label: string) =>
  Effect.fail(new SheetCommandError({ message: `${label} is required.` }));

const commandStringOption = (value: Option.Option<unknown>, label: string) =>
  Option.match(value, {
    onNone: () => missingCommandOption(label),
    onSome: (candidate) => requireString(candidate, label),
  });

const statusId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/gu, "�").slice(0, 160);

const changedSections = (
  live: SheetConfigurationState["configuration"],
  draft: SheetConfigurationState["configuration"],
) => {
  const fields = [
    "spreadsheetId",
    "event",
    "users",
    "teams",
    "schedules",
    "runners",
    "schemaVersion",
  ] as const;
  return fields.filter((key) => !Equal.equals(live?.[key], draft?.[key]));
};

type StatusContext = {
  readonly workspaceId: string;
  readonly state: SheetConfigurationState;
  readonly live: SheetConfigurationState["configuration"];
  readonly editor: string;
};

const statusWithoutDiff = ({ state, live, editor }: StatusContext) => {
  if (state.source.kind !== "legacy") {
    const action = live === null ? "Connect spreadsheet" : "Inspect live settings";
    return ["No pending changes.", `[${action}](${editor})`];
  }
  // A legacy import can save its baseline before it yields a usable configuration.
  if (state.baselineDigest !== null) {
    return [
      `Pending · Draft v${state.draftVersion} · Legacy import needs review.`,
      `[Review or discard the incomplete import in SheetWeb](${editor})`,
    ];
  }
  if (state.diagnostics.some(({ code }) => code === "LegacySourceChanged")) {
    return [
      "No pending changes.",
      `[Restore or rebind the Settings tab before importing](${editor})`,
    ];
  }
  return ["No pending changes.", `[Import legacy settings in SheetWeb](${editor})`];
};

const replacementBlocker = (
  workspaceId: string,
  diagnostics: SheetConfigurationState["diagnostics"],
) => {
  const conflict = diagnostics.find(
    (d) =>
      d.code === "Conflict" &&
      (d.path === "spreadsheetId" || d.path === "historyCopy") &&
      d.severity === "error",
  );
  if (!conflict) return undefined;
  const progress = /^Replacement review: (\d+ of \d+) approved\./u.exec(conflict.message)?.[1];
  return (
    (progress
      ? "Replacement review: " + progress + " approved. "
      : "Replacement review required. ") +
    `Resume with /sheet connect server:${workspaceId} using the pending file ID.`
  );
};

const draftErrorHint = (workspaceId: string, state: SheetConfigurationState) => {
  if (
    state.source.kind === "owned" &&
    state.diagnostics.some(isGridDimensionMismatch) &&
    !publicationBlocker(workspaceId, state.diagnostics)
  )
    return `After repairing the grid, run /sheet check server:${workspaceId} before /sheet review action:save server:${workspaceId}.`;
  return (
    replacementBlocker(workspaceId, state.diagnostics) ?? "Resolve draft errors before activation."
  );
};

const draftWarnings = (legacy: boolean, draft: typeof WebSheetConfiguration.Type) =>
  legacy ? [] : [sharedCells(draft.teams).text].filter(Boolean);
const pendingStatus = (context: StatusContext) => {
  const { state, live, editor, workspaceId } = context;
  const draft = state.configuration;
  const legacy = state.source.kind === "legacy";
  const changed = changedSections(live, draft);
  if (draft === null || changed.length === 0) {
    return statusWithoutDiff(context);
  }
  const summary =
    live === null ? formatSheetConfigurationSummary(draft) : `Changed: ${changed.join(", ")}`;
  const lines = [
    `Pending · Draft v${state.draftVersion} · Spreadsheet: ${statusId(draft.spreadsheetId)}`,
    summary,
    ...draftWarnings(legacy, draft),
    `Resume in SheetWeb · [Review all changes](${editor})`,
  ];
  if (hasConfigurationErrors(state.diagnostics)) {
    lines.push(draftErrorHint(workspaceId, state));
    if (
      live === null &&
      !legacy &&
      state.diagnostics.some(
        ({ code, path }) => code === "InvalidRange" && path.startsWith("users."),
      )
    ) {
      lines.push("Finish configuring the user ranges in SheetWeb.");
    }
  } else if (!legacy) {
    lines.push(
      `Save revision with /sheet review action:save server:${workspaceId}. Review and activate with /sheet review revision_id:<ID> server:${workspaceId}.`,
    );
  }
  return lines;
};

type StatusClient = SheetConfigurationZeroClient &
  Pick<typeof SheetZeroClient.Service, "getSheetConfigurationRevisions">;

const loadLiveStatus = Effect.fn("sheet.loadLiveStatus")(function* (
  client: StatusClient,
  workspaceId: string,
  state: SheetConfigurationState,
) {
  const { source } = state;
  if (source.kind === "legacy") {
    const bound = Match.value(source.binding).pipe(
      Match.when({ status: "bound" }, ({ spreadsheetId }) => spreadsheetId),
      Match.when({ status: "unresolved" }, () => state.legacySpreadsheetId),
      Match.exhaustive,
    );
    const spreadsheet =
      bound ?? Option.getOrUndefined(yield* client.getWorkspaceConfig(workspaceId))?.sheetId;
    return { label: "legacy (Settings tab)", spreadsheet, revision: null, live: null };
  }
  const revision = source.revisionId;
  const live = yield* loadActiveConfiguration(client, workspaceId, revision);
  if (revision !== null && live === null) {
    return yield* Effect.fail(
      new SheetCommandError({ message: missingLiveConfigurationMessage(revision, workspaceId) }),
    );
  }
  return {
    label: live === null ? "unconfigured" : "active (owned)",
    spreadsheet: live?.spreadsheetId,
    revision,
    live,
  };
});

export const runSheetStatus = (
  server: Option.Option<string>,
  client: StatusClient,
  workflow: SheetConfigurationAuthorizationClient,
) =>
  runDeferredCommand(server, (target, response) =>
    Effect.gen(function* () {
      const { workspaceId, state } = yield* loadCommandState(client, workflow, target);
      const { label, spreadsheet, revision, live } = yield* loadLiveStatus(
        client,
        workspaceId,
        state,
      );
      const editor = yield* editorUrl(workspaceId);
      const content = [
        `Sheet Configuration · Server ${workspaceId}`,
        `Live source: ${label}`,
        `Live spreadsheet: ${spreadsheet ? statusId(spreadsheet) : "none"}`,
        `Live revision: ${revision ? statusId(revision) : "none"}`,
        ...pendingStatus({ state, live, editor, workspaceId }),
        ...(state.source.kind === "legacy"
          ? ["JSON transfer cannot migrate the Settings tab."]
          : []),
      ].join("\n");
      yield* response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
    }),
  );

const makeStatusSubCommand = Effect.gen(function* () {
  const client = yield* SheetZeroClient;
  const workflow = yield* SheetWorkflowHttpClient;
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("status")
        .setDescription("Inspect live and pending Sheet Configuration privately")
        .addStringOption(serverOption),
    (command) => runSheetStatus(command.optionValueOptional("server"), client, workflow),
  );
});

type TransferResponse = Pick<CommandInteractionResponseContext, "editReply" | "editReplyWithFiles">;
const exportSources = Schema.Literals(["live", "draft", "previous"]);
const exportLabels = { live: "Live", draft: "Draft", previous: "Previous revision" };

const sendExport = Effect.fn("sheet.sendExport")(function* (
  response: TransferResponse,
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  source: typeof exportSources.Type,
  configuration: SheetConfigurationState["configuration"],
  revision?: string | null,
) {
  const label = exportLabels[source];
  if (!configuration) {
    const offer =
      source === "live" && state.configuration
        ? ` To export the draft, run /sheet export source:draft server:${workspaceId}`
        : "";
    return yield* publicationError(label + " unavailable. No file was exported." + offer);
  }
  const incomplete =
    source === "draft" &&
    (hasConfigurationErrors(state.diagnostics) ||
      hasConfigurationErrors(validateDecodedWebSheetConfiguration(configuration)));
  const checkpoint = source === "draft" ? "v" + state.draftVersion : (revision ?? "");
  const file = new File(
    [serializeSheetConfigurationFile(configuration)],
    "sheet-" +
      workspaceId +
      "-" +
      source +
      "-" +
      checkpoint.replaceAll(/[^a-zA-Z0-9_-]/gu, "_") +
      ".json",
    { type: "application/json" },
  );
  return yield* response.editReplyWithFiles([file], {
    payload: {
      content: [
        label + " " + literalDraftText(checkpoint) + " · Workspace " + workspaceId,
        formatSheetConfigurationSummary(configuration),
        incomplete ? "Warning: incomplete draft. Resolve its findings before publication." : "",
        "No changes made. Export does not approve an import.",
      ]
        .filter(Boolean)
        .join("\n"),
    },
  });
});

const makeExportSubCommand = Effect.gen(function* () {
  const client = yield* SheetZeroClient;
  const workflow = yield* SheetWorkflowHttpClient;
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("export")
        .setDescription("Privately download configuration JSON (defaults to Live)")
        .addStringOption((o) =>
          o
            .setName("source")
            .setDescription("Configuration to export")
            .addChoices(
              { name: "Live", value: "live" },
              { name: "Draft", value: "draft" },
              { name: "Previous revision", value: "previous" },
            ),
        )
        .addStringOption((o) =>
          o.setName("revision_id").setDescription("Required for Previous revision"),
        )
        .addStringOption(serverOption),
    (command) =>
      runOwnedServerCommand(
        command.optionValueOptional("server"),
        client,
        workflow,
        Effect.fn("sheet.export")(function* ({ workspaceId, state }, response) {
          const source = yield* decodeCommandValue(
            exportSources,
            command.optionValueOrElse("source", () => "live"),
            "source",
          );
          const selected = Option.getOrUndefined(command.optionValueOptional("revision_id"));
          if ((source === "previous") !== !!selected || selected === state.source.revisionId)
            return yield* publicationError("Choose Previous revision with a non-live revision_id.");
          const revision = selected ?? state.source.revisionId;
          const configuration =
            source === "draft"
              ? state.configuration
              : yield* loadActiveConfiguration(client, workspaceId, revision);
          yield* requireSheetConfigurationManageAccess(
            workflow,
            client.observeAuthorizationLoadWorkspaceCapabilities,
            workspaceId,
          );
          return yield* sendExport(response, workspaceId, state, source, configuration, revision);
        }),
      ),
  );
});

// Both the delivery reservation and its eventual approval use the same
// deadline, including when a permission or metadata check delays consumption.
const unexpiredSlot =
  <A extends object>(cache: Cache.Cache<string, A>, deadline: (slot: A) => number | undefined) =>
  (key: string) =>
    Effect.gen(function* () {
      const slot = Option.getOrUndefined(yield* Cache.getOption(cache, key));
      if (!slot) return;
      const expires = deadline(slot);
      if (expires === undefined || (yield* Clock.currentTimeMillis) < expires) return slot;
    });

// A private review owns its slot while Discord is delivering it. Publication
// fills that same slot without extending the original approval deadline.
type ReviewOwner = string | symbol;
type ReviewSlot<A> = { owner: ReviewOwner; expires: number; value?: A };
const makeReviewedCheckpoints = <A extends object>() =>
  Effect.gen(function* () {
    const cache = yield* Cache.make<string, ReviewSlot<A>>({
      capacity: 2048,
      timeToLive: "5 minutes",
      lookup: () => Effect.die("Unknown approval"),
    });
    const locked = (yield* Semaphore.make(1)).withPermits(1);
    const current = unexpiredSlot(cache, (slot) => slot.expires);
    const reserve = (key: string, owner: ReviewOwner) =>
      Effect.gen(function* () {
        yield* Cache.set(cache, key, {
          owner,
          expires: (yield* Clock.currentTimeMillis) + 300_000,
        });
      });
    const pending = (key: string, owner: ReviewOwner) =>
      current(key).pipe(
        Effect.map((slot) => (slot?.owner === owner && !slot.value ? slot : undefined)),
      );
    const read = (
      key: string,
      matches: (value: A) => boolean,
      action: "keep" | "consume" | { replaceWith: ReviewOwner },
    ) =>
      locked(
        Effect.gen(function* () {
          const slot = yield* current(key);
          if (!slot?.value || !matches(slot.value)) return;
          if (action === "consume") yield* Cache.invalidate(cache, key);
          else if (action !== "keep") yield* reserve(key, action.replaceWith);
          return { value: slot.value, expires: slot.expires };
        }),
      );
    return {
      read,
      cancel: (key: string, owner?: ReviewOwner) =>
        locked(
          Effect.gen(function* () {
            if (owner !== undefined && (yield* current(key))?.owner !== owner) return false;
            yield* Cache.invalidate(cache, key);
            return true;
          }),
        ),
      reserve: (key: string, owner: ReviewOwner) => locked(reserve(key, owner)),
      isReserved: (key: string, owner: ReviewOwner) =>
        locked(pending(key, owner).pipe(Effect.map(Predicate.isNotUndefined))),
      publish: (key: string, owner: ReviewOwner, value: A) =>
        locked(
          Effect.gen(function* () {
            const slot = yield* pending(key, owner);
            if (!slot) return false;
            slot.value = value;
            return true;
          }),
        ),
      consume: (key: string, matches: (value: A) => boolean, expired: string) =>
        read(key, matches, "consume").pipe(
          Effect.flatMap((result) => (result ? Effect.void : publicationError(expired))),
        ),
    };
  });

type ImportReview = {
  id: string;
  attachment: ConfigurationAttachment;
  digest: string;
  checkpoint: string;
  expires: number;
};
export const makeImportReviews = makeReviewedCheckpoints<Omit<ImportReview, "expires">>();

const importActions = Schema.Literals(["preview", "save", "replace", "cancel", "export"]);
const reupload = (workspaceId: string) =>
  `Preview unavailable or expired. Re-upload the JSON file with /sheet import server:${workspaceId}. Nothing was saved.`;
const previewReport = (
  live: SheetConfigurationState["configuration"],
  draft: SheetConfigurationState["configuration"],
  configuration: typeof WebSheetConfiguration.Type,
  diagnostics: SheetConfigurationState["diagnostics"],
) =>
  [
    "Contents: " + formatSheetConfigurationSummary(configuration),
    diagnostics.length
      ? "Findings (incomplete drafts can be saved):\n" + configurationDiagnosticMessage(diagnostics)
      : "No configuration findings.",
    "Live → upload:\n" + (draftChanges(live, configuration) || "No differences."),
    draft
      ? "Pending work displaced (Live → draft):\n" + draftChanges(live, draft)
      : "No pending changes.",
  ].join("\n");

const inspectImport = Effect.fn("sheet.inspectImport")(function* (
  workspaceId: string,
  httpClient: HttpClient.HttpClient,
  supplied: unknown,
  action: typeof importActions.Type,
  review: ImportReview | undefined,
) {
  if (action === "export") return;
  const file = supplied === undefined ? review?.attachment : supplied;
  if (!file) return yield* publicationError(reupload(workspaceId));
  const attachment = yield* decodeCommandValue(ConfigurationAttachment, file, "file");
  const inspection = yield* readConfigurationAttachment(httpClient, attachment).pipe(
    Effect.mapError((error) =>
      configurationDownloadError(error.message + " Re-upload the JSON file."),
    ),
  );
  return { ...inspection, attachment };
});

type ImportRequest = { file: unknown; action: string; approval: string | undefined };
type ImportReviews = Effect.Success<typeof makeImportReviews>;
const openImportReview = Effect.fn("sheet.openImportReview")(function* (
  workspaceId: string,
  reviews: ImportReviews,
  key: string,
  action: typeof importActions.Type,
  approval: string | undefined,
) {
  const id = (yield* Ix.Interaction).id;
  if (action === "preview") {
    yield* reviews.reserve(key, id);
    return undefined;
  }
  if (action === "cancel") {
    if (!approval || !(yield* reviews.cancel(key, approval)))
      return yield* publicationError(reupload(workspaceId));
    return undefined;
  }
  const review = yield* reviews.read(
    key,
    (value) => value.id === approval,
    action === "export" ? "keep" : { replaceWith: id },
  );
  if (!review) return yield* publicationError(reupload(workspaceId));
  return { ...review.value, expires: review.expires };
});

const readImportCheckpoint = Effect.fn("sheet.readImportCheckpoint")(function* (
  client: StatusClient,
  workflowClient: SheetConfigurationAuthorizationClient,
  workspaceId: typeof WorkspaceId.Type,
  initial: OwnedSheetConfigurationState,
  review: ImportReview | undefined,
  downloaded: boolean,
) {
  // An attachment download may outlast a concurrent edit or access change.
  const state = downloaded
    ? (yield* loadOwnedCommandState(client, workflowClient, Option.some(workspaceId))).state
    : initial;
  const { live } = yield* loadLiveStatus(client, workspaceId, state);
  yield* requireSheetConfigurationManageAccess(
    workflowClient,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
  const draft = previewSource(live, state.configuration).draft;
  const checkpoint = createHash("sha256")
    .update(JSON.stringify([state, live]))
    .digest("hex");

  if (review && review.expires <= (yield* Clock.currentTimeMillis))
    return yield* publicationError(reupload(workspaceId));
  if (!downloaded && (!draft || review?.checkpoint !== checkpoint))
    return yield* publicationError(reupload(workspaceId));
  return { state, live, draft, checkpoint };
});

const approvedImport = (
  review: ImportReview | undefined,
  digest: string,
  filename: string,
  checkpoint: string,
  action: typeof importActions.Type,
  pending: boolean,
) =>
  review !== undefined &&
  review.digest === digest &&
  review.attachment.filename === filename &&
  review.checkpoint === checkpoint &&
  action === (pending ? "replace" : "save");

// Keep control characters, direction overrides and Discord mentions literal.
// Quote before escaping so filenames containing a literal escape stay distinct.
const importFilename = (filename: string) =>
  literalDraftText(
    JSON.stringify(filename).replace(
      /[@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
      (character) => "\\u{" + character.codePointAt(0)?.toString(16) + "}",
    ),
  );

const sendImportPreview = (
  response: Pick<CommandInteractionResponseContext, "editReply" | "editReplyWithFiles">,
  filename: string,
  instructions: string,
  report: string,
) => {
  const file = "Uploaded file: " + importFilename(filename);
  const findings = file + "\n" + report;
  const content = instructions + "\n" + findings;
  const allowed_mentions = { parse: [] };
  if (content.length <= 2000) return response.editReply({ payload: { content, allowed_mentions } });
  const notice = "Review the attached filename, findings and changes.";
  const summary = [instructions, file, notice].join("\n");
  return response.editReplyWithFiles(
    [new File([findings], "import-preview.txt", { type: "text/plain" })],
    {
      payload: {
        content: summary.length <= 2000 ? summary : instructions + "\n" + notice,
        allowed_mentions,
      },
    },
  );
};

export const runSheetImport = (
  server: Option.Option<string>,
  client: StatusClient,
  workflowClient: SheetConfigurationAuthorizationClient &
    Pick<SheetWorkflowHttpClientShape, "enqueueSheetConfigurationSaveDraft">,
  httpClient: HttpClient.HttpClient,
  reviews: ImportReviews,
  request: ImportRequest,
) =>
  runOwnedServerCommand(
    server,
    client,
    workflowClient,
    Effect.fn("sheet.import")(function* ({ workspaceId, state: initial }, response) {
      const reply = (content: string) => response.editReply({ payload: { content } });
      const key = (yield* promptKey) + workspaceId;
      const action = yield* decodeCommandValue(importActions, request.action, "action");
      const review = yield* openImportReview(workspaceId, reviews, key, action, request.approval);
      if (action === "cancel") return yield* reply("Import cancelled. Nothing was saved.");
      const inspection = yield* inspectImport(
        workspaceId,
        httpClient,
        request.file,
        action,
        review,
      );
      const { state, live, draft, checkpoint } = yield* readImportCheckpoint(
        client,
        workflowClient,
        workspaceId,
        initial,
        review,
        !!inspection,
      );
      if (!inspection) {
        return yield* sendExport(response, workspaceId, state, "draft", draft);
      }
      const { configuration, diagnostics, digest, attachment } = inspection;
      if (!configuration)
        return yield* reply(
          "Import rejected. Use valid UTF-8 Sheet Configuration JSON (version 1). Nothing was saved.",
        );
      const id = (yield* Ix.Interaction).id;
      if (!(yield* reviews.isReserved(key, id))) return yield* reply(reupload(workspaceId));
      if (approvedImport(review, digest, attachment.filename, checkpoint, action, !!draft)) {
        return yield* saveConfigurationImport({
          response,
          workflowClient,
          workspaceId,
          state,
          configuration,
          diagnostics,
        });
      }
      const report = previewReport(live, draft, configuration, diagnostics);
      const instructions = [
        review ? "File, action or workspace state changed. Review again." : "",
        "Import preview · Workspace " + workspaceId + " · Draft v" + state.draftVersion,
        "Within five minutes use /sheet import server:" + workspaceId + " approval:" + id,
        draft
          ? "Export existing draft (action:export) or Replace draft (action:replace)."
          : "Save to draft (action:save).",
        "Cancel (action:cancel). Only the whole draft will be replaced. Live stays unchanged.",
      ]
        .filter(Boolean)
        .join("\n");
      yield* sendImportPreview(response, attachment.filename, instructions, report);
      if (!(yield* reviews.publish(key, id, { id, attachment, digest, checkpoint })))
        return yield* reply(reupload(workspaceId));
    }),
  );

const makeImportSubCommand = Effect.gen(function* () {
  const zeroClient = yield* SheetZeroClient;
  const workflowClient = yield* SheetWorkflowHttpClient;
  const httpClient = yield* HttpClient.HttpClient;
  const reviews = yield* makeImportReviews;
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("import")
        .setDescription("Privately preview or save configuration JSON")
        .addAttachmentOption((o) => o.setName("file").setDescription("JSON file to preview"))
        .addStringOption((o) =>
          o
            .setName("action")
            .setDescription("Choose an action from your preview")
            .addChoices(
              { name: "Preview", value: "preview" },
              { name: "Save to draft", value: "save" },
              { name: "Cancel", value: "cancel" },
              { name: "Export existing draft", value: "export" },
              { name: "Replace draft", value: "replace" },
            ),
        )
        .addStringOption((o) =>
          o.setName("approval").setDescription("Number from your private preview"),
        )
        .addStringOption(serverOption),
    (command) => {
      const file: unknown = Option.getOrUndefined(command.optionValueOptional("file"));
      const resolved = "resolved" in command.data ? command.data.resolved : undefined;
      const attachments = resolved && "attachments" in resolved ? resolved.attachments : undefined;
      return runSheetImport(
        command.optionValueOptional("server"),
        zeroClient,
        workflowClient,
        httpClient,
        reviews,
        {
          file: Predicate.isString(file) ? (attachments?.[file] ?? null) : file,
          action: command.optionValueOrElse("action", () => "preview"),
          approval: Option.getOrUndefined(command.optionValueOptional("approval")),
        },
      );
    },
  );
});

const connectActions = Schema.Literals([
  "preview",
  "cancel",
  "resume",
  "stage",
  "replace",
  "approve",
]);
type ConnectTurn = { ticket: string; nonce?: string };
const makeConnectTurns = Effect.gen(function* () {
  const active = yield* Cache.make<string, { turn: ConnectTurn; delivered: boolean }>({
    capacity: 2048,
    timeToLive: "5 minutes",
    lookup: () => Effect.die("Unknown connection prompt"),
  });
  // Keep only the deadline after expiry so a recent, known number can get a
  // precise reply without retaining the consent ticket beyond the prompt TTL.
  const deadlines = yield* Cache.make<string, number>({
    capacity: 4096,
    timeToLive: "10 minutes",
    lookup: () => Effect.die("Unknown connection deadline"),
  });
  const locked = (yield* Semaphore.make(1)).withPermits(1);
  const get = (key: string) =>
    Cache.getOption(active, key).pipe(
      Effect.map((slot) =>
        Option.isSome(slot) && slot.value.delivered ? slot.value.turn : undefined,
      ),
    );
  return {
    get,
    expired: (key: string) =>
      Effect.gen(function* () {
        const deadline = yield* Cache.getOption(deadlines, key);
        return Option.isSome(deadline) && deadline.value <= (yield* Clock.currentTimeMillis);
      }),
    reserve: (key: string, turn: ConnectTurn, parent: string | undefined) =>
      locked(
        Effect.gen(function* () {
          // A delayed resume must not recreate an alias after cancellation.
          if (parent && (yield* get(parent))?.ticket !== turn.ticket)
            return yield* publicationError("Connection review changed or expired.");
          const slot = { turn, delivered: false };
          yield* Cache.set(active, key, slot);
          yield* Cache.set(deadlines, key, (yield* Clock.currentTimeMillis) + 300_000);
          return locked(
            Effect.gen(function* () {
              if (Option.getOrUndefined(yield* Cache.getOption(active, key)) !== slot)
                return yield* publicationError("Connection review changed or expired.");
              slot.delivered = true;
            }),
          );
        }),
      ),
    close: (ticket: string) =>
      locked(
        Effect.gen(function* () {
          for (const [key, { turn }] of yield* Cache.entries(active)) {
            if (turn.ticket !== ticket) continue;
            yield* Cache.invalidate(active, key);
            yield* Cache.invalidate(deadlines, key);
          }
        }),
      ),
  };
});
type ConnectSession = {
  turns: Effect.Success<typeof makeConnectTurns>;
  approval: string | undefined;
};
const connectInstructions = (
  workspaceId: string,
  number: string,
  action: typeof connectActions.Type,
) =>
  `/sheet connect server:${workspaceId} spreadsheet:<same ID> action:${action} approval:${number}`;
const connectReview = (
  workspaceId: string,
  file: string,
  preview: typeof SheetConnectPreview.Type,
  number: string,
) => {
  const { review } = preview;
  const lines = [
    `Server ${workspaceId} · ${literalDraftText(preview.title).slice(0, 150)} · ID ending ${file.slice(-6)}`,
    `Verified ${preview.verifiedAt} · Tabs: ${literalDraftText(preview.tabNames.join(", ")).slice(0, 240)}`,
  ];
  if (!review)
    lines.push(
      "Stage incomplete setup. Live stays unchanged.",
      connectInstructions(workspaceId, number, "stage"),
    );
  else {
    lines.push(
      `Live ID ending ${review.liveId?.slice(-6) ?? "none"} · Pending ID ending ${review.pendingId?.slice(-6) ?? "none"}`,
      `${review.approved} of ${review.total} approved.`,
    );
    if (review.path)
      lines.push(
        literalDraftText(review.path),
        "Live: " + literalDraftText(review.liveRange),
        "Proposed: " + literalDraftText(review.proposed),
      );
    if (!review.staged)
      lines.push(
        "Stage replacement without approving any ranges. Keep other pending settings.",
        connectInstructions(workspaceId, number, "replace"),
      );
    else if (review.repair)
      lines.push(`Repair this mapping with /sheet edit server:${workspaceId}, then reconnect.`);
    else if (review.path)
      lines.push("Approve only this mapping.", connectInstructions(workspaceId, number, "approve"));
    else lines.push(`Run /sheet check server:${workspaceId}.`);
  }
  const content = lines.join("\n");
  return content.length <= 2000 ? content : undefined;
};
type MetadataReader = SheetWorkflowHttpClientShape["sheetsVerifyMetadata"];
const loadMetadata = SheetWorkflowHttpRequestContext.asInteractionUser(
  (
    reader: MetadataReader,
    workspaceId: typeof WorkspaceId.Type,
    spreadsheetId: typeof SpreadsheetId.Type,
    version: number | undefined,
    continuation?: typeof SheetConnectContinuation.Type,
  ) =>
    Effect.gen(function* () {
      const reference = yield* reader.enqueue({
        workspaceId,
        spreadsheetId,
        ...(version === undefined ? {} : { version }),
        ...(continuation ? { continuation } : {}),
      });
      const run = yield* terminalRunFromSubscription(() =>
        Stream.suspend(() => reader.get(reference)).pipe(
          Stream.repeat(Schedule.spaced("500 millis")),
        ),
      );
      if (run.reference.invocationId !== reference.invocationId || run.result._tag !== "Success")
        return yield* Effect.fail("Verification unavailable");
      return run.result.value;
    }),
);
const connectId = Effect.fn("sheet.connectId")(function* (input: string) {
  const raw = input.trim();
  const key =
    /^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([\w-]+)(?:[/?#].*)?$/u.exec(
      raw,
    )?.[1] ?? raw;
  if (!/^[\w-]{1,160}$/u.test(key))
    return yield* Effect.fail(
      new SheetCommandError({ message: "Enter a Google Sheets link or spreadsheet ID." }),
    );
  return yield* decodeCommandValue(SpreadsheetId, key, "spreadsheet ID");
});
const existingSetup = Effect.fn("sheet.existingSetup")(function* (
  client: StatusClient,
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  id: string,
) {
  const revision = state.activeRevisionId ?? state.source.revisionId;
  const live = yield* loadActiveConfiguration(client, workspaceId, revision);
  if (live?.spreadsheetId === id)
    return `This spreadsheet is already connected. Nothing changed. Resume with /sheet status server:${workspaceId}.`;
  if (revision !== null && !live)
    return `Live configuration unavailable. Retry /sheet status server:${workspaceId}.`;
  return null;
});
const verifySpreadsheet = Effect.fn("sheet.verifySpreadsheet")(function* (
  id: typeof SpreadsheetId.Type,
  workspaceId: typeof WorkspaceId.Type,
  read: MetadataReader,
  version: number,
  continuation?: typeof SheetConnectContinuation.Type,
) {
  const failure = "Could not start private verification. Check the link and retry.";
  const result = yield* loadMetadata(read, workspaceId, id, version, continuation).pipe(
    Effect.timeout("20 seconds"),
    Effect.option,
  );
  if (
    Option.isNone(result) ||
    result.value.workspaceId !== workspaceId ||
    result.value.spreadsheetId !== id
  )
    return yield* Effect.fail(new SheetCommandError({ message: failure }));
  return result.value;
});

const connectionTurn = Effect.fn("sheet.connectionTurn")(function* (
  session: ConnectSession | undefined,
  prefix: string,
  action: Exclude<typeof connectActions.Type, "cancel">,
) {
  if (action === "preview") return;
  const turn = session?.approval ? yield* session.turns.get(prefix + session.approval) : undefined;
  if (!turn || (action !== "resume" && !turn.nonce))
    return yield* publicationError(
      "This connection review changed or expired. Start a fresh /sheet connect.",
    );
  return { ...turn, action };
});
const connectionReply = Effect.fn("sheet.connectionReply")(function* ({
  workspaceId,
  id,
  number,
  ticket,
  selected,
  preview,
}: {
  workspaceId: string;
  id: string;
  number: string;
  ticket: string;
  selected: typeof connectActions.Type;
  preview: typeof SheetConnectPreview.Type | undefined;
}) {
  if (preview) return connectReview(workspaceId, id, preview, number);
  const url = new URL("/dashboard/?connect=google", yield* config.sheetWebBaseUrl);
  url.hash = ticket;
  const resume = connectInstructions(workspaceId, number, "resume");
  if (selected !== "preview") {
    url.searchParams.set("request", number);
    const next = Match.value(selected).pipe(
      Match.when("stage", () => `Run /sheet status server:${workspaceId} to start editing.`),
      Match.when(
        "approve",
        () =>
          `If all mappings are approved, run /sheet check server:${workspaceId}. Otherwise use ${resume}.`,
      ),
      Match.orElse(() => `Use ${resume}.`),
    );
    return `[Authorize Google read access](${url.href}) to finish ${selected}. Live remains unchanged. ${next}`;
  }
  return (
    "[Continue privately in SheetWeb](" +
    url.href +
    `). To replace a file, compare IDs and review each range individually. Staging leaves live unchanged. Sign in with this Discord account and grant one-time Google read access within five minutes. Nothing is staged until you confirm. Return here and use ${resume}.`
  );
});
const cancelReplies: Record<typeof SheetConnectCancellation.Type, string> = {
  cancelled:
    "Cancelled this connection. Its Google link and approval numbers are no longer usable.",
  stopped: "Stopped the remaining review. Previously staged work was not rolled back.",
  committed: "This connection already completed. Cancellation did not undo it.",
  expired: "This connection expired. Cancellation was not confirmed.",
  unknown: "Unknown connection number. Check the server, spreadsheet and private reply.",
};
const requestConnectionCancellation = Effect.fn("sheet.requestConnectionCancellation")(function* (
  reader: MetadataReader,
  workspaceId: typeof WorkspaceId.Type,
  id: typeof SpreadsheetId.Type,
  ticket: string,
) {
  const result = yield* loadMetadata(reader, workspaceId, id, undefined, {
    ticket,
    action: "cancel",
  }).pipe(Effect.timeout("20 seconds"), Effect.option, Effect.map(Option.getOrUndefined));
  return result?.workspaceId === workspaceId &&
    result.spreadsheetId === id &&
    result.ticket === ticket
    ? result.cancellation
    : undefined;
});
const cancelConnectPrompt = Effect.fn("sheet.cancelConnectPrompt")(function* (
  session: ConnectSession | undefined,
  server: Option.Option<string>,
  input: string,
  client: StatusClient,
  workflow: SheetConfigurationAuthorizationClient &
    Pick<SheetWorkflowHttpClientShape, "sheetsVerifyMetadata">,
) {
  if (!session?.approval)
    return "Enter the approval number from your private connection reply to cancel.";
  const workspaceId = yield* resolveWorkspace(server);
  const id = yield* connectId(input);
  const key = (yield* promptKey) + ":" + workspaceId + ":" + id + ":" + session.approval;
  const turn = yield* session.turns.get(key);
  if (!turn)
    return (yield* session.turns.expired(key)) ? cancelReplies.expired : cancelReplies.unknown;
  const access = requireSheetConfigurationManageAccess(
    workflow,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
  yield* access;
  const outcome = yield* requestConnectionCancellation(
    workflow.sheetsVerifyMetadata,
    workspaceId,
    id,
    turn.ticket,
  );
  if (outcome) yield* session.turns.close(turn.ticket);
  yield* access;
  const status = `Check /sheet status server:${workspaceId}.`;
  if (!outcome)
    return `Could not confirm cancellation. The Google link may still work. Do not authorize it. ${status}`;
  return cancelReplies[outcome] + " " + status;
});

const connectHandle = (
  ticket: string,
  preview: typeof SheetConnectPreview.Type | undefined,
): ConnectTurn => (preview ? { ticket, nonce: preview.nonce } : { ticket });

export const runSheetConnect = (
  server: Option.Option<string>,
  input: string,
  action: string,
  client: StatusClient,
  workflow: SheetConfigurationAuthorizationClient &
    Pick<SheetWorkflowHttpClientShape, "sheetsVerifyMetadata">,
  session?: ConnectSession,
) =>
  runDeferredCommand(server, (target, response) =>
    Effect.gen(function* () {
      const reply = (content: string) =>
        response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
      const selected = yield* decodeCommandValue(connectActions, action, "action");
      if (selected === "cancel") {
        return yield* reply(yield* cancelConnectPrompt(session, target, input, client, workflow));
      }
      const { workspaceId, state } = yield* loadOwnedCommandState(client, workflow, target);
      const id = yield* connectId(input);
      const existing = yield* existingSetup(client, workspaceId, state, id);
      const prefix = (yield* promptKey) + ":" + workspaceId + ":" + id + ":";
      const number = (yield* Ix.Interaction).id;
      const continuation = yield* connectionTurn(session, prefix, selected);
      const result = existing
        ? undefined
        : yield* verifySpreadsheet(
            id,
            workspaceId,
            workflow.sheetsVerifyMetadata,
            state.draftVersion,
            continuation,
          );

      // Looking up revisions or preparing the handoff can outlast the manager's access.
      yield* requireSheetConfigurationManageAccess(
        workflow,
        client.observeAuthorizationLoadWorkspaceCapabilities,
        workspaceId,
      );

      if (existing) return yield* reply(existing);
      if (!result?.ticket)
        return yield* reply(
          `This spreadsheet is already verified and pending. Nothing changed. Resume with /sheet status server:${workspaceId}.`,
        );
      const content = yield* connectionReply({
        workspaceId,
        id,
        number,
        ticket: result.ticket,
        selected,
        preview: result.preview,
      });
      if (!content)
        return yield* reply(
          "Review too long for Discord. Use the private SheetWeb link to review the mappings.",
        );
      if (!session) return yield* reply(content);
      const publish = yield* session.turns.reserve(
        prefix + number,
        connectHandle(result.ticket, result.preview),
        selected === "preview" ? undefined : prefix + session.approval,
      );
      yield* reply(content);
      yield* publish;
    }),
  );

type CheckWorkflow = SheetConfigurationAuthorizationClient &
  Pick<SheetWorkflowHttpClientShape, "enqueueSheetsDescribe" | "observeSheetsDescribe">;

const metadataProblem = (result: unknown) =>
  Match.value(result).pipe(
    Match.when(
      { _tag: "Failure", failure: { _tag: "Declared", error: { _tag: "AuthorizationRevoked" } } },
      () => "revoked" as const,
    ),
    Match.when(
      {
        _tag: "Failure",
        failure: {
          _tag: "Declared",
          error: { _tag: "ExternalOperationRejected", code: "AccessDenied" },
        },
      },
      () => "sharing" as const,
    ),
    Match.when(
      {
        _tag: "Failure",
        failure: {
          _tag: "Declared",
          error: {
            _tag: "ExternalOperationRejected",
            code: Match.is("ProviderRejected", "RateLimited", "InvalidProviderResponse"),
          },
        },
      },
      () => "unavailable" as const,
    ),
    Match.orElse(() => undefined),
  );

const describeForCheck = SheetWorkflowHttpRequestContext.asInteractionUser(
  (
    reader: CheckWorkflow,
    workspaceId: typeof WorkspaceId.Type,
    file: string,
    historyRevisionId?: string,
  ) =>
    Effect.gen(function* () {
      const spreadsheetId = yield* decodeCommandValue(SpreadsheetId, file, "spreadsheet ID");
      const reference = yield* reader.enqueueSheetsDescribe({
        workspaceId,
        ...(historyRevisionId ? { historyRevisionId } : {}),
        spreadsheetId,
        readPolicy: "fresh",
      });
      const run = yield* terminalRunFromSubscription(() =>
        Stream.suspend(() => reader.observeSheetsDescribe(reference)).pipe(
          Stream.repeat(Schedule.spaced("500 millis")),
        ),
      );
      if (run.reference.invocationId !== reference.invocationId) return undefined;
      const problem = metadataProblem(run.result);
      if (problem) return problem === "unavailable" ? undefined : problem;
      if (run.result._tag !== "Success") return undefined;
      const result = run.result.value;
      return result.workspaceId === workspaceId &&
        result.spreadsheetId === file &&
        !result.recoveredPreview
        ? result
        : undefined;
    }),
);

const freshPublicationMetadata = (
  workflow: CheckWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  file: string,
  options: { timeout?: Duration.Duration; historyRevisionId?: string } = {},
) =>
  describeForCheck(workflow, workspaceId, file, options.historyRevisionId).pipe(
    Effect.timeout(options.timeout ?? Duration.seconds(20)),
    Effect.catch((error) =>
      Effect.succeed(
        Predicate.isTagged("WorkflowInvocationUnauthorized")(error) ||
          Predicate.isTagged("WorkflowObservationUnauthorized")(error)
          ? ("revoked" as const)
          : undefined,
      ),
    ),
  );

const checkFindings = (diagnostics: ReadonlyArray<typeof SheetConfigurationDiagnostic.Type>) =>
  diagnostics
    .slice(0, 4)
    .map(
      (finding) =>
        finding.path +
        " (" +
        finding.code +
        ")" +
        (Predicate.hasProperty(finding, "dimensions") ? " " + finding.message : ""),
    )
    .join(", ") + (diagnostics.length > 4 ? " and " + (diagnostics.length - 4) + " more" : "");

const localCheckDiagnostics = (
  configuration: typeof WebSheetConfiguration.Type,
  source: OwnedSheetConfigurationState["source"],
  draft: boolean,
) => {
  const validate = draft
    ? validateDecodedWebSheetConfiguration
    : validateStoredSheetConfigurationRevision;
  const local = [...validate(configuration)];
  if (
    !scheduleTimeReferenceMetadataForEventFromSource(
      configuration.event,
      scheduleTimeReferenceMetadataForSource(source),
    )
  ) {
    local.push({
      path: "event.scheduleTimeReference",
      code: "ScheduleTimeReferenceUnresolved",
      severity: "error",
      message: "Establish a schedule time reference.",
    });
  }
  return local;
};

const checkInputsChanged = (
  state: SheetConfigurationState,
  current: SheetConfigurationState,
  liveOnly: boolean,
) =>
  !Equal.equals(state.source, current.source) ||
  state.activeRevisionId !== current.activeRevisionId ||
  (!liveOnly &&
    (state.draftVersion !== current.draftVersion ||
      !Equal.equals(state.configuration, current.configuration) ||
      !Equal.equals(state.diagnostics, current.diagnostics)));

// Both commands can request fresh verification. Only the workflow can attest to it.
const publicationBlocker = (
  workspaceId: string,
  diagnostics: SheetConfigurationState["diagnostics"],
) => {
  const review = replacementBlocker(workspaceId, diagnostics);
  if (review) return review;
  if (sheetPublicationDiagnostics(diagnostics, true, true) !== undefined) return undefined;
  if (
    diagnostics.some(
      ({ severity, code }) =>
        severity === "error" && (code === "SheetMissing" || code === "SheetOutOfBounds"),
    )
  )
    return "Re-save the draft with Retry verification in SheetWeb after restoring the original tab or expanding the grid.";
  return "Resolve configuration errors in SheetWeb. Re-save the draft after correcting them.";
};

const checkReadiness = (
  workspaceId: string,
  freshChecksPassed: boolean,
  draft: boolean,
  diagnostics: SheetConfigurationState["diagnostics"],
) => {
  if (!freshChecksPassed) return "Readiness: blocked";
  const blocker = draft ? publicationBlocker(workspaceId, diagnostics) : undefined;
  if (blocker)
    return (
      "Readiness: blocked\nStored diagnostics still block publication. " +
      blocker +
      ` Then run /sheet check server:${workspaceId} again.`
    );
  return "Readiness: ready at check time";
};

const focusedResult = (workspaceId: string, passed: boolean, liveOnly: boolean) =>
  [
    "Focused result: " + (passed ? "passed" : "blocked"),
    "Workspace readiness: not assessed. Run " +
      checkCommand(workspaceId, liveOnly) +
      " without a focus.",
  ].join("\n");

type CheckProvider = "verified" | "sharing" | "unavailable";
const checkMetadata = (
  metadata: Exclude<Effect.Success<ReturnType<typeof freshPublicationMetadata>>, "revoked">,
): { provider: CheckProvider; tabs: Tabs | undefined } => {
  if (metadata === "sharing") return { provider: "sharing", tabs: undefined };
  return { provider: metadata ? "verified" : "unavailable", tabs: metadata?.tabs };
};
const checkProviderSummary = (
  provider: CheckProvider,
  bindings: SheetConfigurationState["diagnostics"],
  retry: string,
) => {
  if (provider !== "verified") {
    const guidance =
      provider === "sharing"
        ? "access denied · check Google Sheets sharing and retry"
        : "verification temporarily unavailable · retry";
    return `unverified · ${guidance} ${retry}\nOpen-ended row counts are unverified.`;
  }
  return (
    "verified fresh read access · " +
    (bindings.length ? checkFindings(bindings) : "tab IDs and grid bounds passed")
  );
};
// Keep the free-text room last so spaces in a name are part of the value.
// Only render selections after resolveCheckScope has validated the focus.
const checkCommand = (workspaceId: string, live: boolean, selection: CheckSelection = {}) =>
  [
    "/sheet check",
    live ? "action:live" : "",
    "server:" + workspaceId,
    selection.focus ? "focus:" + selection.focus : "",
    selection.day === undefined ? "" : "day:" + selection.day,
    checkRoomArgument(workspaceId, selection),
  ]
    .filter(Boolean)
    .join(" ");
// Provider failures already include the retry command. Keep the command on
// its own line so punctuation never becomes part of a trailing room value.
const checkRetry = (provider: CheckProvider, passed: boolean, command: string) =>
  provider === "verified" && !passed ? "Run again: " + command : "";

// The first line is always generated by focusedResult or checkReadiness.
const checkVerdict = (result: string) => result.split("\n", 1)[0] ?? "Check report unavailable.";

const compactCheckDetails = (
  localCount: number,
  bindingCount: number,
  provider: CheckProvider,
  providerLine: string,
) => [
  "Configuration: " + (localCount ? localCount + " findings" : "passed"),
  provider === "verified"
    ? "Provider: verified fresh read access · " + bindingCount + " binding findings"
    : providerLine,
];

const formatCheckReport = ({
  scope,
  selection,
  workspaceId,
  file,
  state,
  local,
  bindings,
  provider,
  freshChecksPassed,
  time,
  stale,
  draft,
}: {
  readonly workspaceId: string;
  readonly file: string;
  readonly state: OwnedSheetConfigurationState;
  readonly selection: CheckSelection;
  readonly scope: CheckScope | undefined;
  readonly local: SheetConfigurationState["diagnostics"];
  readonly bindings: SheetConfigurationState["diagnostics"];
  readonly provider: CheckProvider;
  readonly freshChecksPassed: boolean;
  readonly time: number;
  readonly stale: boolean;
  readonly draft: boolean;
}) => {
  const retry = checkCommand(workspaceId, !draft, selection);
  const label = draft
    ? "Draft v" + state.draftVersion
    : "Live revision " + statusId(state.source.revisionId ?? "");
  const heading = [
    "Workspace " + workspaceId + " · File " + statusId(file) + " · " + label,
    (scope ? "Focused check · " + scope.label : "Full configuration check") +
      " · " +
      new Date(time).toISOString() +
      " UTC",
  ];
  const result = scope
    ? focusedResult(workspaceId, freshChecksPassed, !draft)
    : checkReadiness(workspaceId, freshChecksPassed, draft, state.diagnostics);
  const staleNotice = stale ? "Inputs changed. Results are stale." : "";
  const providerLine = "Provider: " + checkProviderSummary(provider, bindings, retry);
  const retryLine = checkRetry(provider, freshChecksPassed, retry);
  const live = draft ? "Check live with " + checkCommand(workspaceId, true, selection) : "";
  const full = [
    ...heading,
    "Configuration: " + (local.length ? checkFindings(local) : "passed"),
    providerLine,
    result,
    staleNotice,
    retryLine,
    "Does not verify assignment contents, write access or future availability.",
  ];
  // Keep commands whole even when individual diagnostics exhaust the budget.
  const compact = [
    ...heading,
    ...compactCheckDetails(local.length, bindings.length, provider, providerLine),
    scope ? result : checkVerdict(result),
    staleNotice,
    checkRetry(provider, false, retry),
  ];
  return { full, compact, live, result, retry, staleNotice };
};

const fitCheckReport = (
  report: ReturnType<typeof formatCheckReport>,
  notice: string,
  warning: string,
  workspaceId: string,
) => {
  const fallback = warning
    ? "Review shared team mappings in /sheet status server:" + workspaceId + "."
    : "";
  const join = (lines: readonly string[]) => lines.filter(Boolean).join("\n");
  const { full, compact, live, result, retry, staleNotice } = report;
  const content = join([...full, notice, live, warning]);
  if (content.length <= 2000) return content;
  const abbreviated = join([...full, notice, live, fallback]);
  if (abbreviated.length <= 2000) return abbreviated;
  const summary = join([...compact, notice, live, fallback]);
  if (summary.length <= 2000) return summary;
  // Drop optional sections as a unit. Never cut through a selector.
  const verdict = checkVerdict(result);
  const essential = join([verdict, staleNotice, "Run again: " + retry, live]);
  return essential.length <= 2000 ? essential : verdict;
};

const checkWarnings = (
  stale: boolean,
  configuration: typeof WebSheetConfiguration.Type,
  scope: CheckScope | undefined,
) => (stale || (scope && !scope.teams) ? "" : sharedCells(configuration.teams).text);
const scopedFindings = (
  scope: CheckScope | undefined,
  findings: SheetConfigurationState["diagnostics"],
) => (scope ? findings.filter((d) => scope.includes(d.path)) : findings);
const collectCheckFindings = (
  configuration: typeof WebSheetConfiguration.Type,
  diagnostics: SheetConfigurationState["diagnostics"],
  tabs: Tabs | undefined,
  scope: CheckScope | undefined,
  stale: boolean,
) => {
  const local = scopedFindings(scope, [
    ...explainVisibility(configuration, diagnostics, tabs),
    ...configurationDimensionDiagnostics(configuration, tabs ?? []).map((d) => ({
      ...d,
      dimensions: true,
    })),
  ]);
  const bindings = scopedFindings(
    scope,
    tabs ? configurationBindingDiagnostics(configuration, tabs) : [],
  );
  const freshChecksPassed =
    !stale && tabs !== undefined && !hasConfigurationErrors([...local, ...bindings]);
  return { local, bindings, freshChecksPassed };
};
export const runSheetCheck = (
  server: Option.Option<string>,
  liveOnly: boolean,
  client: StatusClient,
  workflow: CheckWorkflow,
  selection: CheckSelection = {},
) =>
  runDeferredCommand(server, (target, response) =>
    Effect.gen(function* () {
      const { workspaceId, state } = yield* loadOwnedCommandState(
        client,
        workflow,
        target,
        "publication",
      );
      const draft = !liveOnly && state.configuration !== null;
      const revision = state.source.revisionId;
      const configuration = draft
        ? state.configuration
        : yield* loadActiveConfiguration(client, workspaceId, revision);
      const access = requireSheetConfigurationManageAccess(
        workflow,
        client.observeAuthorizationLoadWorkspaceCapabilities,
        workspaceId,
      );
      yield* access;
      const reply = (content: string) =>
        response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
      if (!configuration)
        return yield* reply(missingLiveConfigurationMessage(revision, workspaceId));
      const scope = resolveCheckScope(workspaceId, configuration, selection);
      if (Predicate.isString(scope)) return yield* reply(scope);
      const diagnostics = localCheckDiagnostics(configuration, state.source, draft);
      const file = configuration.spreadsheetId;
      const metadata = yield* freshPublicationMetadata(workflow, workspaceId, file);
      if (metadata === "revoked")
        return yield* reply("Access lost. You aren't allowed to check this configuration.");
      yield* access;
      const current = yield* loadConfigurationState(client, workspaceId, "publication");
      yield* access;
      const stale = checkInputsChanged(state, current, liveOnly);
      const time = yield* Clock.currentTimeMillis;
      const { provider, tabs } = checkMetadata(metadata);
      const report = formatCheckReport({
        scope,
        selection,
        workspaceId,
        file,
        state,
        provider,
        ...collectCheckFindings(configuration, diagnostics, tabs, scope, stale),
        time,
        stale,
        draft,
      });
      const warning = checkWarnings(stale, configuration, scope);
      const notice = yield* checkedTabNotice(
        workspaceId,
        configuration,
        scope,
        stale ? undefined : metadata,
      );
      yield* access;
      return yield* reply(fitCheckReport(report, notice, warning, workspaceId));
    }),
  );

const makeCheckSubCommand = Effect.gen(function* () {
  const client = yield* SheetZeroClient;
  const workflow = yield* SheetWorkflowHttpClient;
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("check")
        .setDescription("Check the shared draft or, when absent, the live configuration")
        .addStringOption((option) =>
          option
            .setName("action")
            .setDescription("Choose the source to check")
            .addChoices({ name: "Check live", value: "live" }),
        )
        .addStringOption((o) =>
          o
            .setName("focus")
            .setDescription("Group or field with dependencies. Omit for workspace readiness.")
            .addChoices(...checkFocus.literals.map((value) => ({ name: value, value }))),
        )
        .addStringOption((o) =>
          o.setName("room").setDescription("Exact room for a schedule focus").setMaxLength(100),
        )
        .addStringOption((o) =>
          o
            .setName("room_key")
            .setDescription(
              "Copy the room key from a private check instead of entering a room name",
            )
            .setMinLength(64)
            .setMaxLength(64),
        )
        .addIntegerOption((o) =>
          o.setName("day").setDescription("Day for a schedule focus").setMinValue(1),
        )
        .addStringOption(serverOption),
    (command) =>
      runSheetCheck(
        command.optionValueOptional("server"),
        Option.contains(command.optionValueOptional("action"), "live"),
        client,
        workflow,
        {
          focus: Option.getOrUndefined(command.optionValueOptional("focus")),
          room: Option.getOrUndefined(command.optionValueOptional("room")),
          roomKey: Option.getOrUndefined(command.optionValueOptional("room_key")),
          day: Option.getOrUndefined(command.optionValueOptional("day")),
        },
      ),
  );
});

const makeConnectSubCommand = Effect.gen(function* () {
  const turns = yield* makeConnectTurns;
  const client = yield* SheetZeroClient;
  const workflow = yield* SheetWorkflowHttpClient;
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("connect")
        .setDescription("Verify a spreadsheet privately, start setup or review a replacement")
        .addStringOption((option) =>
          option
            .setName("spreadsheet")
            .setDescription("Google Sheets link or ID")
            .setRequired(true),
        )
        .addStringOption((option) =>
          option
            .setName("action")
            .setDescription(
              "Resume after Google authorization, stage a draft or approve one mapping",
            )
            .addChoices(...connectActions.literals.map((value) => ({ name: value, value }))),
        )
        .addStringOption((o) =>
          o.setName("approval").setDescription("Private connection preview number"),
        )
        .addStringOption(serverOption),
    (command) =>
      runSheetConnect(
        command.optionValueOptional("server"),
        String(command.optionValue("spreadsheet")),
        String(Option.getOrElse(command.optionValueOptional("action"), () => "preview")),
        client,
        workflow,
        { turns, approval: Option.getOrUndefined(command.optionValueOptional("approval")) },
      ),
  );
});

const gridHandoff = Effect.fn("sheet.gridHandoff")(function* (
  workspaceId: string,
  draft: typeof WebSheetConfiguration.Type,
  path: typeof rangeEditPath.Type,
  entry: Option.Option<string>,
) {
  const [section] = path.split(".");
  let selected: string = path;
  let entryId: string | undefined;
  if (section === "teams" || section === "schedules") {
    const id = yield* commandStringOption(entry, "entry_id");
    const index = draft[section].findIndex((candidate) => candidate.entryId === id);
    if (index < 0)
      return yield* Effect.fail(new SheetCommandError({ message: "Choose an existing entry ID." }));
    entryId = id;
    selected = path.replace(section, `${section}[${index}]`);
  }
  // SheetWeb falls back to the first field when the requested range is absent.
  // Combined rosters use .isv in the editor and .isv.range in persisted paths.
  const persisted = path === "teams.isv" ? `${selected}.range` : selected;
  if (!sheetConfigurationRanges(draft).some(([key]) => key === persisted)) {
    return "This field has no selectable grid range. Nothing was saved. To enter a known A1 range, use /sheet edit with range.";
  }
  const url = yield* editorUrl(workspaceId, section, selected, entryId);
  return `[Select cells in SheetWeb](${url}). Nothing was saved. To enter a known A1 range here, use /sheet edit with range.`;
});

export const runSheetRange = (
  server: Option.Option<string>,
  client: StatusClient,
  workflow: SheetConfigurationAuthorizationClient &
    Pick<SheetWorkflowHttpClientShape, "enqueueSheetConfigurationEditDraft">,
  field: string,
  entry: Option.Option<string>,
  range: Option.Option<string>,
) =>
  runOwnedServerCommand(
    server,
    client,
    workflow,
    Effect.fn("sheet.editRange")(function* ({ workspaceId, state }, response) {
      const path = yield* decodeCommandValue(rangeEditPath, field, "field");
      if (Option.isNone(range)) {
        const configuration =
          state.configuration ??
          (yield* loadActiveConfiguration(client, workspaceId, state.source.revisionId));
        const content = yield* gridHandoff(
          workspaceId,
          yield* requireConfigurationDraft(configuration),
          path,
          entry,
        );
        return yield* response.editReply({ payload: { content } });
      }
      yield* requireConfigurationDraft(state.configuration);
      const a1 = yield* commandStringOption(range, "range");
      const entryId = Option.isSome(entry) ? yield* requireString(entry.value, "entry_id") : null;
      const input = yield* decodeCommandValue(
        SheetConfigurationEditDraftInput,
        {
          workspaceId,
          expectedDraftVersion: state.draftVersion,
          edit: { kind: "setRange", path, entryId, a1 },
        },
        "edit",
      );
      return yield* enqueueDraftEdit(response, workflow, input, "Sheet Configuration range edit");
    }),
  );

const publicationError = (message: string) => Effect.fail(new SheetCommandError({ message }));

const changedSnapshot = Effect.fn("sheet.changedSnapshot")(function* (
  client: StatusClient,
  workspaceId: string,
  state: OwnedSheetConfigurationState,
) {
  const draft = state.configuration;
  const unchanged = "No pending changes. Nothing was saved.";
  if (!draft) return yield* publicationError(unchanged);
  const revision = state.source.revisionId;
  const live = yield* loadActiveConfiguration(client, workspaceId, revision);
  if (revision !== null && !live)
    return yield* publicationError(missingLiveConfigurationMessage(revision, workspaceId));
  const reference = scheduleTimeReferenceForDraft(draft.event, state.source);
  const snapshot = {
    ...draft,
    schemaVersion: 2 as const,
    event: { ...draft.event, scheduleTimeReference: reference },
  };
  if (
    Equal.equals(migrateWebSheetConfiguration(live), migrateWebSheetConfiguration(draft)) ||
    Equal.equals(live, snapshot)
  )
    return;
  const blocker = publicationBlocker(workspaceId, state.diagnostics);
  if (blocker) return yield* publicationError(blocker);
  if (!reference || hasConfigurationErrors(validateDecodedWebSheetConfiguration(draft)))
    return yield* publicationError(
      `Resolve configuration errors with /sheet check server:${workspaceId}.`,
    );
  return { draft, snapshot, live };
});

const pendingSnapshot = Effect.fn("sheet.pendingSnapshot")(function* (
  client: StatusClient,
  workspaceId: string,
  state: OwnedSheetConfigurationState,
) {
  const changed = yield* changedSnapshot(client, workspaceId, state);
  if (!changed) return yield* publicationError("No pending changes. Nothing was saved.");
  return changed;
});

const configurationChanged = (workspaceId: string) =>
  `Configuration changed. Retry /sheet status server:${workspaceId}.`;

const publicationProblem = (configuration: typeof WebSheetConfiguration.Type, tabs: Tabs) => {
  const issues = configurationPublicationDiagnostics(configuration, tabs);
  if (!hasConfigurationErrors(issues)) return;
  return (
    issues.find((issue) => issue.code === "InvalidRange" || isGridDimensionMismatch(issue))
      ?.message ?? "Spreadsheet bindings changed."
  );
};

const sharingAdvice = "Google Sheets denied access. Check Google Sheets sharing.";
const sharingGuidance = sharingAdvice + " Retry after restoring access.";
const unavailableGuidance = "Spreadsheet unverified. Verification is temporarily unavailable.";
const verifiedPublicationTabs = Effect.fn("sheet.verifiedPublicationTabs")(function* (
  client: StatusClient,
  workflow: CheckWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  metadata: Effect.Success<ReturnType<typeof freshPublicationMetadata>>,
) {
  if (metadata === "revoked") return yield* publicationError("Access lost.");
  yield* requireSheetConfigurationManageAccess(
    workflow,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
  if (metadata === "sharing") return sharingGuidance;
  if (!metadata) return `${unavailableGuidance} Retry /sheet check server:${workspaceId}.`;
  return metadata.tabs;
});
const checkPublication = Effect.fn("sheet.checkPublication")(function* (
  client: StatusClient,
  workflow: CheckWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  state: SheetConfigurationState,
  configuration: typeof WebSheetConfiguration.Type,
  phase: "staged" | "saved" | "activation" | "standard" = "standard",
) {
  const metadata = yield* freshPublicationMetadata(
    workflow,
    workspaceId,
    configuration.spreadsheetId,
    phase === "standard" ? {} : { timeout: postWriteReadTimeout },
  );
  const tabs = yield* verifiedPublicationTabs(client, workflow, workspaceId, metadata);
  if (Predicate.isString(tabs)) return tabs;
  const problem = publicationProblem(configuration, tabs);
  if (problem) return `${problem} Run /sheet check server:${workspaceId}.`;
  const read = loadConfigurationState(client, workspaceId, "publication");
  const current = yield* Match.value(phase).pipe(
    Match.when("staged", () => readAfterStaging(client, workflow, workspaceId, read)),
    Match.when("saved", () =>
      readWithAccessCheck(client, workflow, workspaceId, read).pipe(
        Effect.map(Result.getOrUndefined),
      ),
    ),
    Match.when("activation", () => readForActivation(client, workflow, workspaceId, read)),
    Match.when("standard", () => read),
    Match.exhaustive,
  );
  if (!current)
    return `Could not verify the current configuration. Check /sheet status server:${workspaceId} before reviewing again.`;
  if (!Equal.equals(state, current))
    return phase === "staged" || phase === "saved"
      ? "Configuration changed."
      : configurationChanged(workspaceId);
  return tabs;
});

const verifyPublication = (...args: Parameters<typeof checkPublication>) =>
  checkPublication(...args).pipe(
    Effect.flatMap((result) =>
      Predicate.isString(result) ? publicationError(result) : Effect.succeed(result),
    ),
  );

const makeSaveRevision = Effect.gen(function* () {
  const zeroClient = yield* SheetZeroClient;
  const workflowClient = yield* SheetWorkflowHttpClient;

  return (server: Option.Option<string>) =>
    runOwnedServerCommand(
      server,
      zeroClient,
      workflowClient,
      Effect.fn("sheet.save")(function* ({ workspaceId, state }, response) {
        const { draft: configuration } = yield* pendingSnapshot(zeroClient, workspaceId, state);
        const overlaps = sharedCells(configuration.teams);
        if (!overlaps.complete) {
          const review = yield* editorUrl(workspaceId, "teams").pipe(
            Effect.map((url) => `[Review all team mappings in SheetWeb](${url})`),
            Effect.catch(() => Effect.succeed("Review all team mappings in SheetWeb")),
          );
          return yield* response.editReply({
            payload: {
              content: `Too many shared cells to review here. Nothing was saved. ${review} and save there, or reduce the overlaps and retry /sheet review action:save server:${workspaceId}.`,
              allowed_mentions: { parse: [] },
            },
          });
        }
        yield* verifyPublication(zeroClient, workflowClient, workspaceId, state, configuration);
        const revisionId = yield* Random.nextUUIDv4;
        return yield* enqueueAndReport(
          response,
          workspaceId,
          "Sheet Configuration revision save",
          "sheetConfiguration.saveRevision",
          (options) =>
            workflowClient.enqueueSheetConfigurationSaveRevision(
              {
                workspaceId,
                expectedDraftVersion: state.draftVersion,
                revisionId,
                configuration,
              },
              options,
            ),
          [
            overlaps.text,
            `Live unchanged. After saving, use /sheet review revision_id:${revisionId} server:${workspaceId}.`,
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }),
      "publication",
    );
});

type ReviewedSnapshot = Effect.Success<ReturnType<typeof pendingSnapshot>>["snapshot"];

const matchesSnapshot = (
  candidate: SheetConfigurationState["configuration"],
  snapshot: ReviewedSnapshot,
): candidate is typeof WebSheetConfiguration.Type =>
  Predicate.isNotNull(candidate) &&
  Equal.equals(snapshot, candidate) &&
  !hasConfigurationErrors(validateStoredSheetConfigurationRevision(candidate));

const matchingRevision = Effect.fn("sheet.matchingRevision")(function* (
  client: StatusClient,
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  revisionId: string,
) {
  const { snapshot, live } = yield* pendingSnapshot(client, workspaceId, state);
  const candidate = yield* loadActiveConfiguration(client, workspaceId, revisionId);
  if (!matchesSnapshot(candidate, snapshot))
    return yield* publicationError(
      `Revision missing or stale. Save the current draft with /sheet review action:save server:${workspaceId}.`,
    );
  return { candidate, live };
});

const renameNotice = "Tab renamed. Same tab ID.";
const renameDetails = (renamed: boolean) => (renamed ? renameNotice : undefined);
// Only display titles may change. A reused title could redirect a reviewed
// A1 reference, so reject it even if the original tab still exists.
const indexedTabs = (tabs: Tabs) => {
  const ids = new Map(tabs.map((tab) => [tab.sheetId, tab]));
  const titles = new Set(tabs.map((tab) => tab.title));
  if (ids.size !== tabs.length || titles.size !== tabs.length) return;
  return { ids, titles };
};
const tabChange = (reviewed: Tabs, current: Tabs) => {
  const index = indexedTabs(current);
  if (!index || reviewed.length !== current.length) return "changed";
  const { ids, titles } = index;
  let renamed = false;
  for (const before of reviewed) {
    const after = ids.get(before.sheetId);
    if (!after || !Equal.equals(before, { ...after, title: before.title })) return "changed";
    if (before.title === after.title) continue;
    if (titles.has(before.title)) return "changed";
    renamed = true;
  }
  return renamed ? "renamed" : "same";
};
type Approval = { id: string; revisionId: string; version: number; live: string | null };
const makeApprovals = Effect.gen(function* () {
  const slots = yield* makeReviewedCheckpoints<{ approval: Approval; tabs?: Tabs | undefined }>();
  return {
    beginCorrection: slots.reserve,
    reserve: slots.reserve,
    isReserved: slots.isReserved,
    publish: (key: string, approval: Approval, tabs?: Tabs) =>
      slots.publish(key, approval.id, { approval, tabs }),
    invalidateRetry: (key: string, id: string, revisionId: string) =>
      slots
        .read(
          key,
          ({ approval, tabs }) =>
            !!tabs && approval.id === id && approval.revisionId === revisionId,
          "consume",
        )
        .pipe(Effect.asVoid),
    check: (key: string, workspaceId: string, value: Approval, tabs?: Tabs) =>
      Effect.gen(function* () {
        const current = yield* slots.read(
          key,
          (item) => Equal.equals(item.approval, value),
          tabs === undefined ? "keep" : "consume",
        );
        if (!current)
          return yield* publicationError(
            `Review changed or expired. Run /sheet review server:${workspaceId} revision_id:${historyRevisionArgument(value.revisionId)} again.`,
          );
        const previous = current.value.tabs;
        if (tabs === undefined) return previous !== undefined;
        const change = previous ? tabChange(previous, tabs) : "same";
        if (change === "changed")
          return yield* publicationError(
            `Spreadsheet changed. Run /sheet review server:${workspaceId} revision_id:${historyRevisionArgument(value.revisionId)} again.`,
          );
        return change === "renamed";
      }),
  };
});
type Approvals = Effect.Success<typeof makeApprovals>;

const activationInstructions = (
  summary: string,
  revisionId: string,
  approval: string,
  workspaceId: string,
) => {
  const options = `approval:${approval} server:${workspaceId}`;
  // Keep the ID a single literal option without letting it escape the Discord code block.
  if (/^[^\s`\p{Cc}\p{Cf}\p{Cs}]+$/u.test(revisionId)) {
    const command = `/sheet review action:activate revision_id:${revisionId} ${options}`;
    const content = [summary, "```", command, "```"].join("\n");
    if (content.length <= 2000) return content;
  }
  return `${summary}\nThe command cannot be displayed safely here. Open /sheet review action:activate and enter the exact revision_id from your review, then ${options}.`;
};

const invalidReview = () =>
  runDeferredCommand(undefined, (_, response) =>
    response.editReply({
      payload: {
        content:
          "Choose a /sheet review action or supply revision_id to review a saved revision. Nothing changed.",
      },
    }),
  );

// Preview numbers already bind the server. Never accept an override on apply.
const noDiscard = { confirm: Schema.Undefined, cancel: Schema.Literal(false) };
const noRevision = { revisionId: Schema.Undefined, approval: Schema.Undefined };
const reviewRequest = Schema.Union([
  Schema.Struct({ action: Schema.Literal("save"), ...noRevision, ...noDiscard }),
  Schema.Struct({
    action: Schema.Literal("discard"),
    ...noRevision,
    confirm: Schema.UndefinedOr(Schema.NonEmptyString),
    cancel: Schema.Boolean,
  }),
  Schema.Struct({
    action: Schema.Literal("review"),
    revisionId: Schema.NonEmptyString,
    approval: Schema.Undefined,
    ...noDiscard,
  }),
  Schema.Struct({
    action: Schema.Literal("activate"),
    revisionId: Schema.NonEmptyString,
    approval: Schema.UndefinedOr(Schema.NonEmptyString),
    ...noDiscard,
  }),
  Schema.Struct({
    action: Schema.Literal("apply_all"),
    revisionId: Schema.Undefined,
    approval: Schema.NonEmptyString,
    ...noDiscard,
  }),
  Schema.Struct({
    action: Schema.Literal("apply_now"),
    revisionId: Schema.Undefined,
    approval: Schema.NonEmptyString,
    ...noDiscard,
  }),
]);

const makeReviewSubCommand = (approvals: Approvals, edit: ReturnType<typeof continueEdit>) =>
  Effect.gen(function* () {
    const client = yield* SheetZeroClient;
    const workflow = yield* SheetWorkflowHttpClient;
    const save = yield* makeSaveRevision;
    const discard = yield* makeDiscard;
    return yield* CommandHelper.makeSubCommand(
      (builder) =>
        builder
          .setName("review")
          .setDescription("Review a saved revision or act on a private preview")
          .addStringOption((o) =>
            o
              .setName("action")
              .setDescription("Omit to review a saved revision")
              .addChoices(
                { name: "Save revision", value: "save" },
                { name: "Activate revision", value: "activate" },
                { name: "Discard draft", value: "discard" },
                { name: "Apply now", value: "apply_now" },
                { name: "Apply all changes", value: "apply_all" },
              ),
          )
          .addStringOption((o) =>
            o.setName("revision_id").setDescription("Saved revision to review or activate"),
          )
          .addStringOption((o) =>
            o
              .setName("approval")
              .setDescription("Private approval number for activation or application"),
          )
          .addStringOption((o) =>
            o.setName("confirm").setDescription("Discard confirmation number"),
          )
          .addBooleanOption((o) => o.setName("cancel").setDescription("Cancel discard review"))
          .addStringOption(serverOption),
      (command) => {
        const action = command.optionValueOrElse("action", () => "review");
        const server = command.optionValueOptional("server");
        const revisionId = Option.getOrUndefined(command.optionValueOptional("revision_id"));
        const approval = Option.getOrUndefined(command.optionValueOptional("approval"));
        const confirm = Option.getOrUndefined(command.optionValueOptional("confirm"));
        const cancel = command.optionValueOrElse("cancel", () => false);
        const request = Schema.decodeUnknownOption(reviewRequest)({
          action,
          revisionId,
          approval,
          confirm,
          cancel,
        });
        if (Option.isNone(request)) return invalidReview();
        const apply = (id: string, all: boolean) =>
          Option.isSome(server)
            ? invalidReview()
            : edit(undefined, {}, false, id, all, all ? undefined : approvals);
        return Match.value(request.value).pipe(
          Match.discriminatorsExhaustive("action")({
            save: () => save(server),
            discard: (r) =>
              r.confirm && r.cancel ? invalidReview() : discard(server, r.cancel, r.confirm),
            apply_all: (r) => apply(r.approval, true),
            apply_now: (r) => apply(r.approval, false),
            activate: (r) =>
              runSheetActivation(server, client, workflow, r.revisionId, {
                approvals,
                id: r.approval ?? "",
              }),
            review: ({ revisionId }) =>
              runOwnedServerCommand(
                server,
                client,
                workflow,
                Effect.fn("sheet.review")(function* ({ workspaceId, state }, response) {
                  const id = (yield* Ix.Interaction).id;
                  const key = (yield* promptKey) + workspaceId;
                  yield* approvals.reserve(key, id);
                  const { candidate, live } = yield* matchingRevision(
                    client,
                    workspaceId,
                    state,
                    revisionId,
                  );
                  yield* requireSheetConfigurationManageAccess(
                    workflow,
                    client.observeAuthorizationLoadWorkspaceCapabilities,
                    workspaceId,
                  );
                  yield* response.editReply({
                    payload: {
                      allowed_mentions: { parse: [] },
                      content: activationInstructions(
                        [
                          `Server ${workspaceId} · Draft v${state.draftVersion}`,
                          `Live: ${live ? statusId(live.spreadsheetId) : "none"} → ${statusId(candidate.spreadsheetId)}`,
                          "Changed: " + changedSections(live, candidate).join(", "),
                          formatSheetConfigurationSummary(candidate),
                          "Live unchanged. To recheck and activate here within five minutes:",
                        ].join("\n"),
                        revisionId,
                        id,
                        workspaceId,
                      ),
                    },
                  });
                  if (
                    !(yield* approvals.publish(key, {
                      id,
                      revisionId,
                      version: state.draftVersion,
                      live: state.source.revisionId,
                    }))
                  )
                    return yield* publicationError(
                      "Activation review replaced or expired. Review the revision again.",
                    );
                }),
                "publication",
              ),
          }),
        );
      },
    );
  });

const requireLegacyCandidate = Effect.fn("sheet.requireLegacyCandidate")(function* (
  zeroClient: StatusClient,
  workspaceId: typeof WorkspaceId.Type,
  state: SheetConfigurationState,
  revisionId: string,
) {
  if (
    !state.baselineDigest ||
    !state.configuration ||
    hasConfigurationErrors(state.diagnostics.filter((d) => !isGridDimensionMismatch(d)))
  ) {
    return yield* legacyHandoff(workspaceId, state);
  }
  const candidate = yield* loadActiveConfiguration(zeroClient, workspaceId, revisionId);
  const draft = state.configuration;
  const scheduleTimeReference = scheduleTimeReferenceMetadataForEventFromSource(
    draft.event,
    scheduleTimeReferenceMetadataForSource(state.source),
  );
  if (
    !candidate ||
    !scheduleTimeReference ||
    !Equal.equals(candidate, {
      ...draft,
      schemaVersion: 2,
      event: { ...draft.event, scheduleTimeReference },
    })
  )
    return yield* legacyHandoff(workspaceId, state);
  return candidate;
});

type ActivationConfirmation = { approvals: Approvals; id: string };

const invalidateFailedRetry = (
  target: Option.Option<string>,
  revision: string,
  confirmation?: ActivationConfirmation,
) =>
  Effect.gen(function* () {
    if (!confirmation?.id) return;
    const workspaceId = yield* resolveWorkspace(target);
    yield* confirmation.approvals.invalidateRetry(
      (yield* promptKey) + workspaceId,
      confirmation.id,
      revision,
    );
  }).pipe(Effect.ignore);

const runSheetActivation = (
  server: Option.Option<string>,
  zeroClient: StatusClient,
  workflowClient: CheckWorkflow &
    Pick<SheetWorkflowHttpClientShape, "enqueueSheetConfigurationActivate">,
  revision: string,
  confirmation?: ActivationConfirmation,
) =>
  runDeferredCommand(server, (target, response) =>
    Effect.gen(function* () {
      const { workspaceId, state } = yield* loadCommandState(
        zeroClient,
        workflowClient,
        target,
        "activation",
      );
      const revisionId = yield* requireString(revision, "revision_id");
      const review = replacementBlocker(workspaceId, state.diagnostics);
      if (state.source.kind === "owned" && review)
        return yield* Effect.fail(new SheetCommandError({ message: review }));
      let renamed = false;
      if (state.source.kind === "legacy") {
        if (confirmation?.id)
          return yield* publicationError(
            `Source changed. Retry /sheet status server:${workspaceId}.`,
          );
        const candidate = yield* requireLegacyCandidate(zeroClient, workspaceId, state, revisionId);
        yield* verifyPublication(
          zeroClient,
          workflowClient,
          workspaceId,
          state,
          candidate,
          "activation",
        );
      } else {
        if (!confirmation?.id)
          return yield* publicationError(
            `Run /sheet review server:${workspaceId} revision_id:${historyRevisionArgument(revisionId)} before activation.`,
          );
        const key = (yield* promptKey) + workspaceId;
        const approval = {
          id: confirmation.id,
          revisionId,
          version: state.draftVersion,
          live: state.source.revisionId,
        };
        const retry = yield* confirmation.approvals.check(key, workspaceId, approval);
        const owned = { ...state, source: state.source };
        const { candidate } = yield* readForActivation(
          zeroClient,
          workflowClient,
          workspaceId,
          matchingRevision(zeroClient, workspaceId, owned, revisionId),
        );
        const tabs = yield* verifyPublication(
          zeroClient,
          workflowClient,
          workspaceId,
          owned,
          candidate,
          retry ? "activation" : "standard",
        );
        renamed = yield* confirmation.approvals.check(key, workspaceId, approval, tabs);
      }
      return yield* enqueueAndReport(
        response,
        workspaceId,
        "Sheet Configuration activation",
        "sheetConfiguration.activate",
        (options) =>
          workflowClient.enqueueSheetConfigurationActivate(
            {
              workspaceId,
              expectedDraftVersion: state.draftVersion,
              revisionId,
              expectedBaselineDigest: state.baselineDigest,
            },
            options,
          ),
        renameDetails(renamed),
      );
    }).pipe(Effect.onError(() => invalidateFailedRetry(target, revision, confirmation))),
  );

// Never present a sanitized or truncated ID as a usable command argument.
const historyRevisionArgument = (revisionId: string) =>
  /^[a-zA-Z0-9._-]{1,320}$/u.test(revisionId)
    ? revisionId
    : "<enter the exact revision_id from history>";

// Keep one listing row per revision. A distinct option keeps literal backslashes
// and JSON-looking IDs unambiguous without guessing how to decode revision_id.
const needsHistoryJson = (id: string) =>
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id) ||
  id.trim() !== id ||
  /^revision_(?:json|id):/u.test(id) ||
  id.endsWith("\\") ||
  (id.includes("\\") && id.includes("`"));
const historyJson = (id: string) =>
  JSON.stringify(id).replace(/[`@\p{Cc}\p{Cf}\p{Z}]/gu, (character) =>
    character
      .split("")
      .map((unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0"))
      .join(""),
  );
const historySelector = (id: string) => {
  if (!needsHistoryJson(id)) return "revision_id:" + historyRevisionArgument(id);
  const encoded = historyJson(id);
  return (
    "revision_json:" + (encoded.length <= 320 ? encoded : "<copy the quoted value from history>")
  );
};
const historyListing = (ids: readonly string[]) => {
  const rows = ids.map((id) => {
    if (needsHistoryJson(id)) {
      const plain = "revision_json:" + historyJson(id);
      return { plain, inline: inlineCode(plain) };
    }
    const inline = id.includes("\\") ? inlineCode(id) : literalDraftText(id);
    return { plain: id, inline };
  });
  return {
    inline: rows.map((row) => row.inline).join("\n") || "No retained revisions.",
    plain: rows.map((row) => row.plain).join("\n"),
  };
};

const historySelection = Effect.fn("sheet.historySelection")(function* (
  raw: string | undefined,
  encoded: string | undefined,
) {
  if (encoded === undefined) return raw;
  if (raw !== undefined)
    return yield* publicationError("Choose only one of revision_id and revision_json.");
  return yield* decodeCommandValue(
    Schema.fromJsonString(Schema.NonEmptyString),
    encoded,
    "revision_json",
  );
});

type DiscardApproval = {
  id: string;
  version: number;
  live: string | null;
  baseline: string | null;
};
// Reauthorize before exposing either the state or a state-specific read error.
const loadReviewedState = Effect.fn("sheet.loadReviewedState")(function* (
  client: StatusClient,
  workspaceId: typeof WorkspaceId.Type,
  checkAccess: ReturnType<typeof requireSheetConfigurationManageAccess>,
) {
  yield* checkAccess;
  const result = yield* Effect.result(loadConfigurationState(client, workspaceId));
  yield* checkAccess;
  const state = yield* Effect.fromResult(result);
  if (state.source.kind === "legacy") return yield* legacyHandoff(workspaceId, state);
  return { ...state, source: state.source };
});

const discardChanges = Effect.fn("sheet.discardChanges")(function* (
  client: StatusClient,
  workspaceId: string,
  state: OwnedSheetConfigurationState,
) {
  if (state.configuration === null) {
    const count = state.diagnostics.length;
    if (state.baselineDigest === null && count === 0) return undefined;
    const baseline = state.baselineDigest === null ? "" : "the saved baseline and ";
    return `No configuration fields are pending. Discard will remove ${baseline}${count} diagnostic${count === 1 ? "" : "s"}.`;
  }
  const { live } = yield* loadLiveStatus(client, workspaceId, state);
  return draftChanges(live, state.configuration) || "No pending field changes.";
});

const historyActions = Schema.Literals(["compare", "copy", "replace", "restore"]);
const staleHistory = (workspaceId: string) =>
  `Review changed or expired. Run /sheet history server:${workspaceId} again.`;

const historyReport = (
  state: OwnedSheetConfigurationState,
  live: SheetConfigurationState["configuration"],
  draft: SheetConfigurationState["configuration"],
  revision: typeof WebSheetConfiguration.Type,
) => {
  const lines = [
    "Live → revision:",
    draftChanges(live, revision) || "No differences.",
    "Live → pending draft:",
    draft ? draftChanges(live, draft) : "No pending field changes.",
  ];
  if (state.baselineDigest !== null) lines.push("Saved baseline pending.");
  const count = state.diagnostics.length;
  if (count) lines.push(`${count} diagnostic${count === 1 ? "" : "s"} pending.`);
  return lines.join("\n");
};

const historyBindings = (
  workspaceId: string,
  revision: typeof WebSheetConfiguration.Type,
  row: { spreadsheetId: string; revisionId: string },
  metadata: Exclude<Effect.Success<ReturnType<typeof freshPublicationMetadata>>, "revoked">,
) => {
  const command = inlineCode(
    `/sheet review revision_id:${historyRevisionArgument(row.revisionId)} server:${workspaceId}`,
  );
  const guidance = `Copy to draft for repair. If this saved revision matches the current draft, use ${command}`;
  if (metadata === "sharing") return sharingGuidance + " " + guidance;
  if (!metadata || row.spreadsheetId !== revision.spreadsheetId)
    return (
      "Could not verify the spreadsheet or confirm this revision was previously live. " + guidance
    );
  if (metadata.previouslyLiveRevisionId !== row.revisionId)
    return "Only previously live revisions can be restored. " + guidance;
  if (hasConfigurationErrors(configurationPublicationDiagnostics(revision, metadata.tabs)))
    return "A tab or range is unavailable. Copy to draft for repair.";
  return undefined;
};

const historyRestoreBlocker = (
  workspaceId: string,
  live: SheetConfigurationState["configuration"],
  draft: SheetConfigurationState["configuration"],
  revision: typeof WebSheetConfiguration.Type,
  state: OwnedSheetConfigurationState,
  bindings: string | undefined,
) => {
  if (!live || state.activeRevisionId !== state.source.revisionId)
    return "No verified live revision.";
  if (
    (draft && !Equal.equals(draft, revision)) ||
    state.baselineDigest !== null ||
    state.diagnostics.length
  )
    return `Resolve pending work first. Review /sheet review action:discard server:${workspaceId} separately if needed, then refresh /sheet history server:${workspaceId}.`;
  if (
    hasConfigurationErrors(validateStoredSheetConfigurationRevision(revision)) ||
    !scheduleTimeReferenceMetadataForEventFromSource(revision.event)
  )
    return "Check the revision and its schedule timing. Copy to draft for repair.";
  return bindings;
};

const historyInstructions = (
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  revisionId: string,
  id: string,
  copyAction: "replace" | "copy",
  blocker: string | undefined,
) =>
  [
    "Workspace " +
      workspaceId +
      " · Live " +
      inlineCode(statusId(state.source.revisionId ?? "none")) +
      " · Draft v" +
      state.draftVersion,
    "Within five minutes use " +
      inlineCode(
        `/sheet history server:${workspaceId} ${historySelector(revisionId)} approval:${id}`,
      ),
    copyAction === "replace"
      ? "Copy to draft replaces the entire shared draft (action:replace)."
      : "Copy to draft (action:copy).",
    ...(copyAction === "replace" && state.configuration
      ? [
          `Back up with /sheet export source:draft server:${workspaceId}. Export leaves pending work in place.`,
        ]
      : []),
    `Copy preserves live and history. For a different file, use /sheet connect server:${workspaceId} spreadsheet:<ID> before editing or publishing.`,
    blocker
      ? "Restore disabled. " + blocker
      : "Restore live (action:restore) rolls back live settings and resets the shared draft. Only previously live revisions qualify.",
  ].join("\n");

const makeHistorySubCommand = Effect.gen(function* () {
  const client = yield* SheetZeroClient;
  const workflow = yield* SheetWorkflowHttpClient;
  type Revision = Effect.Success<ReturnType<typeof client.getSheetConfigurationRevisions>>[number];
  const selectHistory = Effect.fn("sheet.selectHistory")(function* (
    workspaceId: typeof WorkspaceId.Type,
    state: OwnedSheetConfigurationState,
    revisionId: string | undefined,
    action: typeof historyActions.Type,
  ) {
    const revisions = yield* Effect.fromResult(
      yield* readWithAccessCheck(
        client,
        workflow,
        workspaceId,
        client.getSheetConfigurationRevisions(workspaceId),
      ),
    );
    const rows = revisions.filter((r) => r.workspaceId === workspaceId && r.deletedAt === null);
    const retained = rows.filter((r) => r.revisionId !== state.source.revisionId);
    if (!revisionId && action === "compare") {
      return { listing: historyListing(retained.map((row) => row.revisionId)) };
    }
    const row = retained.find((r) => r.revisionId === revisionId);
    if (!row)
      return yield* publicationError(
        `Choose a retained revision from /sheet history server:${workspaceId}.`,
      );
    const active = rows.find((r) => r.revisionId === state.source.revisionId);
    return { row, active };
  });
  const compareHistory = Effect.fn("sheet.compareHistory")(function* (
    workspaceId: typeof WorkspaceId.Type,
    state: OwnedSheetConfigurationState,
    row: Revision,
    active: Revision | undefined,
    access: ReturnType<typeof requireSheetConfigurationManageAccess>,
  ) {
    const revision = yield* decodeStored(
      WebSheetConfiguration,
      row.configuration,
      "retained revision",
    );

    if (!active && state.source.revisionId !== null)
      return yield* publicationError(
        missingLiveConfigurationMessage(state.source.revisionId, workspaceId),
      );
    const live = active
      ? yield* decodeStored(WebSheetConfiguration, active.configuration, "active configuration")
      : null;
    const metadata = yield* freshPublicationMetadata(
      workflow,
      workspaceId,
      revision.spreadsheetId,
      // Stored comparisons can survive a Sheets denial. Reauthorize the manager
      // below before disclosing values or copying, and require metadata for restore.
      { historyRevisionId: row.revisionId },
    );
    if (metadata === "revoked") return yield* publicationError("Access lost.");
    const current = yield* loadReviewedState(client, workspaceId, access);
    if (!Equal.equals(current, state)) return yield* publicationError(staleHistory(workspaceId));
    const bindings = historyBindings(workspaceId, revision, row, metadata);
    const draft = previewSource(live, state.configuration).draft;
    const copyAction =
      draft || state.baselineDigest !== null || state.diagnostics.length > 0
        ? ("replace" as const)
        : ("copy" as const);
    const checkpoint = createHash("sha256")
      .update(JSON.stringify([state, live, row.revisionId, revision]))
      .digest("hex");
    const blocker = historyRestoreBlocker(workspaceId, live, draft, revision, state, bindings);
    return { live, revision, draft, copyAction, checkpoint, blocker };
  });
  const approvals = yield* makeReviewedCheckpoints<{
    id: string;
    checkpoint: string;
    restore: boolean;
  }>();
  return yield* CommandHelper.makeSubCommand(
    (builder) =>
      builder
        .setName("history")
        .setDescription("Privately compare, copy or restore a retained revision")
        .addStringOption((o) =>
          o
            .setName("revision_id")
            .setDescription("Exact revision ID. Omit both ID options to list revisions"),
        )
        .addStringOption((o) =>
          o
            .setName("revision_json")
            .setDescription("Quoted value from a revision_json row, including the quotes"),
        )
        .addStringOption((o) =>
          o
            .setName("action")
            .setDescription("Choose an action from your comparison")
            .addChoices(
              { name: "Compare", value: "compare" },
              { name: "Copy to draft", value: "copy" },
              { name: "Replace draft", value: "replace" },
              { name: "Restore live", value: "restore" },
            ),
        )
        .addStringOption((o) =>
          o.setName("approval").setDescription("Number from your private comparison"),
        )
        .addStringOption(serverOption),
    (command) =>
      runDeferredCommand(
        command.optionValueOptional("server"),
        Effect.fn("sheet.history")(function* (target, response) {
          const workspaceId = yield* resolveWorkspace(target);
          const key = (yield* promptKey) + workspaceId;
          const action = yield* decodeCommandValue(
            historyActions,
            command.optionValueOrElse("action", () => "compare"),
            "action",
          );
          const owner = Symbol();
          if (action === "compare") yield* approvals.reserve(key, owner);
          const access = requireSheetConfigurationManageAccess(
            workflow,
            client.observeAuthorizationLoadWorkspaceCapabilities,
            workspaceId,
          );
          const state = yield* loadReviewedState(client, workspaceId, access);
          const revisionId = yield* historySelection(
            Option.getOrUndefined(command.optionValueOptional("revision_id")),
            Option.getOrUndefined(command.optionValueOptional("revision_json")),
          );
          const send = (content: string, report: string, attachment = report) => {
            const payload = { content, allowed_mentions: { parse: [] } };
            const full = content + "\n" + report;
            return full.length <= 2000
              ? response.editReply({ payload: { ...payload, content: full } })
              : response.editReplyWithFiles(
                  [new File([attachment], "history.txt", { type: "text/plain" })],
                  { payload: { ...payload, content: content + "\nReview the attached report." } },
                );
          };
          const selection = yield* selectHistory(workspaceId, state, revisionId, action);
          if (selection.listing !== undefined)
            return yield* send(
              `Workspace ${workspaceId} · Compare with ` +
                inlineCode(`/sheet history revision_id:<ID> server:${workspaceId}`),
              selection.listing.inline,
              selection.listing.plain,
            );
          const { row, active } = selection;
          const { live, revision, draft, copyAction, checkpoint, blocker } = yield* compareHistory(
            workspaceId,
            state,
            row,
            active,
            access,
          );
          const approval = command.optionValueOrElse("approval", () => "");
          const matchesReview = (review: { id: string; checkpoint: string }) =>
            review.id === approval && review.checkpoint === checkpoint;
          if (action === "copy" || action === "replace") {
            if (action !== copyAction) return yield* publicationError(staleHistory(workspaceId));
            yield* approvals.consume(key, matchesReview, staleHistory(workspaceId));
            return yield* saveConfigurationImport({
              response,
              workflowClient: workflow,
              workspaceId,
              state,
              configuration: revision,
              diagnostics: validateDecodedWebSheetConfiguration(revision),
              historyCopy: {
                revisionId: row.revisionId,
                action,
                draftDigest: createHash("sha256")
                  .update(JSON.stringify([state.configuration, state.diagnostics]))
                  .digest("hex"),
              },
            });
          }

          if (action === "restore") {
            if (blocker)
              return yield* response.editReply({
                payload: {
                  content: "Restore disabled. " + blocker,
                  allowed_mentions: { parse: [] },
                },
              });
            yield* approvals.consume(
              key,
              (review) => review.restore && matchesReview(review),
              staleHistory(workspaceId),
            );
            return yield* enqueueAndReport(
              response,
              workspaceId,
              "Sheet Configuration rollback",
              "sheetConfiguration.rollback",
              (options) =>
                workflow.enqueueSheetConfigurationRollback(
                  {
                    workspaceId,
                    expectedDraftVersion: state.draftVersion,
                    revisionId: row.revisionId,
                  },
                  options,
                ),
              `Check /sheet status server:${workspaceId} after completion. Refresh /sheet history server:${workspaceId} before further changes.`,
            );
          }
          const id = (yield* Ix.Interaction).id;
          // Keep the reservation non-actionable until Discord accepts the entire review.
          const delivered = yield* send(
            historyInstructions(workspaceId, state, row.revisionId, id, copyAction, blocker),
            historyReport(state, live, draft, revision),
          );
          if (!(yield* approvals.publish(key, owner, { id, checkpoint, restore: !blocker })))
            return yield* publicationError(staleHistory(workspaceId));
          return delivered;
        }),
      ),
  );
});

const makeDiscard = Effect.gen(function* () {
  const zeroClient = yield* SheetZeroClient;
  const workflowClient = yield* SheetWorkflowHttpClient;

  const approvals = yield* makeReviewedCheckpoints<DiscardApproval>();
  return (server: Option.Option<string>, cancel: boolean, confirmation: string | undefined) =>
    runDeferredCommand(
      server,
      Effect.fn("sheet.discard")(function* (target, response) {
        const workspaceId = yield* resolveWorkspace(target);
        const key = (yield* promptKey) + workspaceId;
        // Claim the slot before authorization and replica reads. A pending owner
        // can be replaced or cancelled, but can never serve as an approval.
        const owner = Symbol();
        if (cancel) yield* approvals.cancel(key);
        else if (confirmation === undefined) yield* approvals.reserve(key, owner);
        const recheckAccess = requireSheetConfigurationManageAccess(
          workflowClient,
          zeroClient.observeAuthorizationLoadWorkspaceCapabilities,
          workspaceId,
        );
        const state = yield* loadReviewedState(zeroClient, workspaceId, recheckAccess);
        const reply = (content: string) =>
          response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
        if (cancel) {
          return yield* reply("Cancelled. The shared draft was left unchanged.");
        }
        const checkpoint = {
          version: state.draftVersion,
          live: state.source.revisionId,
          baseline: state.baselineDigest,
        };
        if (confirmation === undefined) {
          const result = yield* Effect.result(discardChanges(zeroClient, workspaceId, state));
          yield* recheckAccess;
          const changes = yield* Effect.fromResult(result);
          if (changes === undefined)
            return yield* reply("There is no Sheet Configuration draft to discard.");
          const id = (yield* Ix.Interaction).id;
          const content = [
            `Server ${workspaceId} · Shared draft v${state.draftVersion} · Live → draft`,
            changes,
            "Discard draft removes all pending changes for everyone and invalidates draft candidates. Live settings and saved revisions stay unchanged.",
            `Cancel and keep the draft: /sheet review action:discard cancel:true server:${workspaceId}`,
            `Discard draft here within five minutes: /sheet review action:discard confirm:${id} server:${workspaceId}`,
          ].join("\n");
          if (content.length > 2000)
            return yield* reply(
              "The full diff is too long for Discord. Review and discard in SheetWeb. Nothing was discarded.",
            );
          const stale = "Review cancelled, replaced or expired. Nothing was discarded.";
          if (!(yield* approvals.isReserved(key, owner))) return yield* reply(stale);
          // Keep the reservation non-actionable while Discord delivers the review.
          // Cancellation or a newer review can still take ownership during this wait.
          const delivered = yield* reply(content);
          if (!(yield* approvals.publish(key, owner, { id, ...checkpoint })))
            return yield* reply(stale);
          return delivered;
        }
        const id = yield* requireString(confirmation, "confirm");
        yield* recheckAccess;
        yield* approvals.consume(
          key,
          (current) => Equal.equals(current, { id, ...checkpoint }),
          `Review changed or expired. Run /sheet review action:discard server:${workspaceId} again.`,
        );
        return yield* enqueueAndReport(
          response,
          workspaceId,
          "Sheet Configuration draft discard",
          "sheetConfiguration.discardDraft",
          (options) =>
            workflowClient.enqueueSheetConfigurationDiscardDraft(
              {
                workspaceId,
                expectedDraftVersion: state.draftVersion,
                expectedBaselineDigest: state.baselineDigest,
              },
              options,
            ),
        );
      }),
    );
});

type EditServer = { id: string; name: string };
type Target = Effect.Effect<EditServer | undefined, unknown, Ix.Interaction>;

const previewHeading = (server: EditServer, pending: boolean, stale: boolean) => {
  const name = server.name === server.id ? "Current server" : server.name;
  const notice = stale ? "Preview changed or expired. Nothing was saved.\n" : "";
  return `${notice}${literalDraftText(name)} · ${pending ? "Shared draft" : "Live"} · Preview only. Nothing was saved.`;
};

type EditPreview = ReturnType<typeof entryPreview | typeof rangePreview | typeof eventPreview>;

type Correction = {
  state: OwnedSheetConfigurationState;
  live: typeof WebSheetConfiguration.Type;
  configuration: typeof WebSheetConfiguration.Type;
  tabs: Tabs;
  preview: string;
};

const isolatedSource = (
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  live: Correction["live"],
) =>
  !publicationBlocker(workspaceId, state.diagnostics) &&
  state.source.revisionId === state.activeRevisionId &&
  Equal.equals(live, normalizeConfiguration(live));

// Mandatory preview reads already succeeded before this optional publication check.
const optionalCorrectionTabs = (
  read: Effect.Effect<Tabs, unknown, Ix.Interaction>,
  configuration: Correction["configuration"],
) =>
  read.pipe(
    Effect.timeout(postWriteReadTimeout),
    Effect.map((tabs) =>
      hasConfigurationErrors(configurationPublicationDiagnostics(configuration, tabs))
        ? undefined
        : tabs,
    ),
    Effect.catch((error) =>
      Predicate.isTagged("WorkflowTransportUnavailable")(error) ||
      Cause.isTimeoutError(error) ||
      (isSheetCommandError(error) && error.metadataUnavailable)
        ? Effect.succeed("unavailable" as const)
        : Effect.fail(error),
    ),
  );

const validCorrection = (
  configuration: Correction["configuration"],
  live: Correction["live"],
  source: OwnedSheetConfigurationState["source"],
) =>
  !Equal.equals(configuration, live) &&
  Schema.is(WebSheetConfiguration)(configuration) &&
  scheduleTimeReferenceForDraft(configuration.event, source) !== undefined &&
  sharedCells(configuration.teams).complete &&
  !hasConfigurationErrors(validateDecodedWebSheetConfiguration(configuration));

const checkedCorrection = Effect.fn("sheet.checkedCorrection")(function* (
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  live: Correction["live"],
  result: EditPreview,
  read: () => Effect.Effect<Tabs, unknown, Ix.Interaction>,
) {
  if (!isolatedSource(workspaceId, state, live)) return;
  const configuration = combinedDraft(live, result);
  if (!configuration || !validCorrection(configuration, live, state.source)) return;
  const tabs = yield* optionalCorrectionTabs(read(), configuration);
  if (Predicate.isString(tabs)) return tabs;
  if (!tabs) return;
  return { state, live, configuration, tabs, preview: result.preview };
});

type ReviewedEdit = {
  tabRenamed?: boolean;
  correction?: Correction | undefined;
  entryPreview?: string | undefined;
  entrySheetId?: number | undefined;
  id: string;
  version: number;
  state: OwnedSheetConfigurationState;
  combined?: typeof WebSheetConfiguration.Type | undefined;
  expiresAt: number;
  preview: string;
  applyAll?: boolean;
  applyNow?: Approvals | undefined;
};
// confirmedReview copies the review for this invocation. Reconstruct the
// original preview with its reviewed titles only after checking the fresh grid.
// Publication still uses the independently reloaded metadata and exact snapshot.
const reviewedTabs = (save: ReviewedEdit | undefined, tabs: Tabs) => {
  if (!save?.applyNow || !save.correction) return tabs;
  const change = tabChange(save.correction.tabs, tabs);
  if (change === "changed") return undefined;
  if (change === "renamed") save.tabRenamed = true;
  return save.correction.tabs;
};

type RememberEdit = (
  server: EditServer,
  next: EditInput,
  review?: ReviewedEdit,
  expiresAt?: number,
) => Effect.Effect<boolean>;

type EditSession = {
  remember: RememberEdit;
  consume: (mode?: "retain-input") => Effect.Effect<boolean>;
};

const stalePreview = "This preview changed or expired. Start a new /sheet edit. Nothing was saved.";
const retainProposal = (consume: EditSession["consume"]) =>
  consume("retain-input").pipe(
    Effect.map((retained) =>
      retained
        ? "Review changed or expired. Nothing was saved. Use /sheet edit resume:true to review your proposal again."
        : stalePreview,
    ),
  );

const sameEditTarget = (next: EditInput, previous?: EditInput) =>
  next.target?.key === previous?.target?.key && next.userKey === previous?.userKey;
const saveEditPreview = (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  workflow: Pick<
    SheetWorkflowHttpClientShape,
    "enqueueSheetConfigurationEditDraft" | "enqueueSheetConfigurationSaveDraft"
  >,
  workspaceId: typeof WorkspaceId.Type,
  state: OwnedSheetConfigurationState,
  save: ReviewedEdit,
  result: EditPreview,
  previous: EditInput | undefined,
  consume: () => Effect.Effect<boolean>,
) =>
  Match.value(result).pipe(
    Match.when({ configuration: Predicate.isNotUndefined }, (result) =>
      Effect.gen(function* () {
        if (
          save.entrySheetId !== result.sheetId ||
          save.entryPreview !== result.preview ||
          !(yield* consume())
        )
          return yield* response.editReply({ payload: { content: stalePreview } });
        return yield* enqueueAndReport(
          response,
          workspaceId,
          "Save to draft",
          "sheetConfiguration.saveDraft",
          (options) =>
            workflow.enqueueSheetConfigurationSaveDraft(
              {
                workspaceId,
                expectedDraftVersion: save.version,
                source: state.source,
                legacyBinding: null,
                baseRevisionId: state.baseRevisionId ?? state.activeRevisionId,
                baselineDigest: state.baselineDigest,
                configuration: result.configuration,
                diagnostics: [],
              },
              options,
            ),
          [result.warning, `Live is unchanged. Check /sheet status server:${workspaceId}.`]
            .filter(Boolean)
            .join("\n"),
        );
      }),
    ),
    Match.when({ edit: Predicate.isNotUndefined }, (result) =>
      Effect.gen(function* () {
        if (!sameEditTarget(result.next, previous))
          return yield* response.editReply({ payload: { content: stalePreview } });
        const patch = yield* decodeCommandValue(
          SheetConfigurationEditDraftInput,
          {
            workspaceId,
            expectedDraftVersion: save.version,
            edit: result.edit,
          },
          "edit",
        );
        if (!(yield* consume()))
          return yield* response.editReply({ payload: { content: stalePreview } });
        return yield* enqueueDraftEdit(
          response,
          workflow,
          patch,
          "Save to draft",
          `Live is unchanged. Check /sheet status server:${workspaceId} for pending changes and diagnostics.`,
        );
      }),
    ),
    Match.orElse(() => response.editReply({ payload: { content: stalePreview } })),
  );

const previewRepairLink = (workspaceId: string, result: EditPreview) => {
  if (!("grid" in result)) return Effect.succeed("");
  const { grid, missingTab } = result;
  if (!grid && !missingTab) return Effect.succeed("");
  const label = missingTab ? "Open schedule settings in SheetWeb" : "Select cells in SheetWeb";
  return editorUrl(workspaceId, "schedules", grid?.field, grid?.entryId).pipe(
    Effect.map((url) => "\n[" + label + "](" + url + ")"),
    Effect.catch(() => Effect.succeed("")),
  );
};

const sheetWebHandoff = "Review all changes in SheetWeb before publishing.";
const resumeInstructions =
  "Use /sheet edit resume:true within five minutes here to continue your latest preview, or cancel:true to clear it.";

const previewBudget = (heading: string, actions = resumeInstructions) =>
  2000 - heading.length - actions.length - 2;

const formatPrivatePreview = (
  heading: string,
  result: EditPreview,
  link: string,
  review?: ReviewedEdit,
) => {
  const save = review ? `Save to draft with /sheet edit save_to_draft:${review.id}.\n` : "";
  const actions =
    (review?.correction
      ? `Checks passed for configuration and sheet bindings. Apply now with /sheet review action:apply_now approval:${review.id} within five minutes.\n`
      : "") +
    save +
    resumeInstructions;
  const budget = previewBudget(heading, actions);
  // Drop whole optional details before sacrificing a link. Never slice a URL, A1 value or command.
  const variants =
    !review?.correction && "compact" in result
      ? [result.preview, ...result.compact]
      : [result.preview];
  for (const destination of [link, ""]) {
    const body = variants.find((candidate) => candidate.length + destination.length <= budget);
    if (body)
      return {
        content: `${heading}\n${body}${destination}\n${actions}`,
        full: body === result.preview,
      };
  }
  return undefined;
};

const sharedReview = (
  { content, full }: { content: string; full: boolean },
  review: ReviewedEdit,
  live: SheetConfigurationState["configuration"],
  draft: typeof WebSheetConfiguration.Type,
  result: EditPreview,
) => {
  const combined = combinedDraft(draft, result);
  const warnings = combined && sharedCells(combined.teams);
  const all = [
    content,
    "Review all changes · Draft v" + review.version,
    draftChanges(live, draft),
    warnings?.text,
    "Your proposal will replace the pending value. Save to draft stages only your correction.",
    "Apply all changes with /sheet review action:apply_all approval:" +
      review.id +
      " here within five minutes.",
  ]
    .filter(Boolean)
    .join("\n");
  if (warnings?.complete && full && all.length <= 2000) {
    review.combined = combined;
    return all;
  }
  const fallback = content + "\n" + sheetWebHandoff;
  if (fallback.length <= 2000) return fallback;
  // Replace only the fixed footer, keeping the proposal, links and staging command intact.
  return (
    content.slice(0, -resumeInstructions.length) +
    "/sheet edit resume:true or cancel:true within 5 minutes.\n" +
    sheetWebHandoff
  );
};

const fitPreview = (heading: string, result: EditPreview, link: string, review?: ReviewedEdit) => {
  let content = formatPrivatePreview(heading, result, link, review);
  if (!content && review?.correction) {
    review.correction = undefined;
    content = formatPrivatePreview(heading, result, link, review);
  }
  return content;
};

// Keep filters and an already resolved stable target for a fresh review.
// Never let a number select a row from an undelivered or oversized list.
const resumeWithoutChoices = (input: EditInput): EditInput =>
  input.group === "teams" && input.field === "label"
    ? { group: "teams", field: "label", page: input.page }
    : { ...input, choice: undefined, choices: undefined };

const deliverPreview = Effect.fn("sheet.deliverPreview")(function* (
  server: EditServer,
  next: EditInput,
  remember: RememberEdit,
  deliver: (content: string) => Effect.Effect<unknown, unknown>,
  message: string,
  fits: boolean,
  expiresAt: number,
  review?: ReviewedEdit,
) {
  const replaced = "This prompt was cancelled, replaced or expired. Nothing was saved.";
  // The caller may cancel or replace the prompt while Discord is delivering.
  // Only its current owner may publish a visible page or approval.
  if (!(yield* remember(server, resumeWithoutChoices(next), undefined, expiresAt)))
    return yield* deliver(replaced);
  yield* deliver(message);
  if (!fits) return;
  if (
    (yield* Clock.currentTimeMillis) >= expiresAt ||
    !(yield* remember(server, next, review, expiresAt))
  )
    return yield* deliver(replaced);
});

const rememberPreview = (
  server: EditServer,
  state: OwnedSheetConfigurationState,
  live: SheetConfigurationState["configuration"],
  draft: SheetConfigurationState["configuration"],
  result: EditPreview,
  remember: RememberEdit,
  deliver: (content: string) => Effect.Effect<unknown, unknown>,
  stale: boolean,
  correction?: Correction,
) =>
  Effect.gen(function* () {
    const { next } = result;
    const link = yield* previewRepairLink(server.id, result);
    const identity: ReviewedEdit = {
      correction,
      id: (yield* Ix.Interaction).id,
      version: state.draftVersion,
      state,
      expiresAt: (yield* Clock.currentTimeMillis) + 300_000,
      preview: result.preview,
    };
    const review = Match.value(result).pipe(
      Match.when({ configuration: Predicate.isNotUndefined }, ({ preview, sheetId }) => ({
        ...identity,
        entryPreview: preview,
        entrySheetId: sheetId,
      })),
      Match.when({ edit: Predicate.isNotUndefined }, () => identity),
      Match.orElse(() => undefined),
    );
    const heading = previewHeading(server, draft !== null, stale);
    const formatted = fitPreview(heading, result, link, review);
    const content =
      review && draft && formatted
        ? sharedReview(formatted, review, live, draft, result)
        : formatted?.content;
    const message =
      content ??
      "Preview too long. Nothing was saved. Use /sheet edit resume:true to narrow your selection or cancel:true to clear it." +
        (draft ? "\n" + sheetWebHandoff : "");
    return yield* deliverPreview(
      server,
      next,
      remember,
      deliver,
      message,
      content !== undefined,
      identity.expiresAt,
      review,
    );
  });

const isStalePreview = (save: ReviewedEdit | undefined, state: OwnedSheetConfigurationState) =>
  save !== undefined && !Equal.equals(save.state, state);

const previewSource = (
  live: SheetConfigurationState["configuration"],
  configuration: SheetConfigurationState["configuration"],
) => {
  const draft = changedSections(live, configuration).length ? configuration : null;
  return { draft, source: draft ?? live };
};

const hasEventOptions = (input: EditInput) =>
  [input.localStart, input.timeZone, input.currentZone].some(Predicate.isNotUndefined);

const isNamedGroup = Schema.is(Schema.Literals(["teams", "runners"]));
const addingSchedule = (input: EditInput, previous?: EditInput) => {
  const group = input.group ?? previous?.group;
  return (
    (input.field ?? previous?.field) === "add" && (group === undefined || group === "schedules")
  );
};
const previewScheduleCreation = Effect.fn("sheet.previewScheduleCreation")(function* (
  source: typeof WebSheetConfiguration.Type,
  tabs: Tabs,
  input: EditInput,
  previous?: EditInput,
) {
  const key =
    previous?.field === "add" && previous.entryKey ? previous.entryKey : yield* Random.nextUUIDv4;
  return addSchedulePreview(source, tabs, key, input, previous);
});
const isEventEdit = (input: EditInput, previous?: EditInput) =>
  (input.group ?? previous?.group) === "event" || hasEventOptions(input);

const conflictingEdit = (input: EditInput, previous?: EditInput) => {
  if (input.group === "schedules" || input.group === "users") return hasEventOptions(input);
  return (
    isEventEdit(input, previous) &&
    [
      input.choice,
      input.page,
      input.room,
      input.day,
      input.field,
      input.range,
      input.tab,
      input.hours,
    ].some(Predicate.isNotUndefined)
  );
};

const hourOne = (
  configuration: typeof WebSheetConfiguration.Type,
  source: OwnedSheetConfigurationState["source"],
  draft: boolean,
) => {
  const reference = draft
    ? scheduleTimeReferenceForDraft(configuration.event, source)
    : scheduleTimeReferenceMetadataForEventFromSource(
        configuration.event,
        scheduleTimeReferenceMetadataForSource(source),
      );
  return reference
    ? DateTime.toEpochMillis(
        normalizeScheduleTimeReference(scheduleTimeReferenceFromMetadata(reference)).instant,
      )
    : configuration.event.startTimeEpochMs;
};

const hasEntryOptions = (input: EditInput) =>
  [
    input.name,
    input.rename,
    input.copy_from,
    input.users,
    input.isv,
    input.team_name,
    input.tags,
    input.tags_json,
    input.oshi,
  ].some(Predicate.isNotUndefined);
const editConflict = (input: EditInput, previous?: EditInput) => {
  if (hasEntryOptions(input)) return { next: previous ?? {}, preview: "Choose Teams or Runners." };
  if (conflictingEdit(input, previous))
    return {
      next: previous ?? {},
      preview: "You cannot combine Event options with Schedules or Users. Choose one group.",
    };
};
const retainedForRemoval = (input: EditInput, previous?: EditInput) => {
  if (input.field !== "remove" || !previous) return;
  if (previous.entryKey) return previous;
  if (input.group && previous.group !== input.group) return previous.retainedEdit;
};
const mergeEntryOptions = (group: string, input: EditInput, previous?: EditInput) => {
  if (input.tags !== undefined && input.tags_json !== undefined) return;
  const retainedEdit = retainedForRemoval(input, previous);
  if (retainedEdit) return { ...input, group, retainedEdit };
  const next: EditInput = {
    ...(previous?.group === group ? previous : {}),
    ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
    group,
  };
  if (input.tags !== undefined) delete next.tags_json;
  if (input.tags_json !== undefined) delete next.tags;
  return next;
};
// Keep the removal as the outer operation in either input order. An empty
// resume (including confirmation) must replay the already reviewed pair.
// A name answers an unfinished edit first. Otherwise it corrects the removal.
const needsEditName = (edit?: EditInput) => edit !== undefined && !edit.name?.trim();

const resumesRemoval = (input: EditInput, previous?: EditInput) =>
  previous?.field === "remove" &&
  previous.name !== undefined &&
  input.field !== "remove" &&
  (hasEntryOptions(needsEditName(previous.retainedEdit) ? input : { ...input, name: undefined }) ||
    (input.group !== undefined && input.group !== previous.group) ||
    [input.tab, input.hours, input.field, input.range].some(Predicate.isNotUndefined));

const namedPreviewInput = (
  group: string,
  input: EditInput,
  previous: EditInput | undefined,
  key: string,
) => {
  if (!previous || !resumesRemoval(input, previous))
    return mergeEntryOptions(group, input, previous);
  const editGroup = input.group ?? previous.retainedEdit?.group ?? group;
  const edit = mergeEntryOptions(editGroup, input, previous.retainedEdit);
  if (!edit) return;
  return { ...previous, retainedEdit: { ...edit, entryKey: edit.entryKey ?? key } };
};
const needsEntryTabs = (next: EditInput) =>
  next.group === "teams" || next.retainedEdit?.group === "teams";
const editingTeamLabel = (group: string, input: EditInput, previous?: EditInput) =>
  group === "teams" && (input.field ?? previous?.field) === "label";

const conflictingNamedOptions = (input: EditInput) =>
  hasEventOptions(input) ||
  [input.room, input.choice, input.page, input.day].some(Predicate.isNotUndefined);
const previewNamedGroup = (
  group: string,
  input: EditInput,
  previous: EditInput | undefined,
  source: typeof WebSheetConfiguration.Type,
  describe: () => Effect.Effect<Tabs, unknown, Ix.Interaction>,
  budget: number,
) =>
  Effect.gen(function* () {
    if (editingTeamLabel(group, input, previous))
      return teamLabelPreview(input, previous, source, yield* describe(), budget);
    if (conflictingNamedOptions(input))
      return { next: previous ?? {}, preview: "Choose one configuration group." };
    const key = previous?.entryKey ?? (yield* Random.nextUUIDv4);
    const next = namedPreviewInput(group, input, previous, key);
    if (!next) return { next: previous ?? {}, preview: "Choose either tags or tags_json." };
    return entryPreview(next, source, needsEntryTabs(next) ? yield* describe() : [], key, previous);
  });
type PublicationWorkflow = CheckWorkflow &
  Pick<
    SheetWorkflowHttpClientShape,
    | "enqueueSheetConfigurationSaveDraft"
    | "enqueueSheetConfigurationSaveRevision"
    | "enqueueSheetConfigurationActivate"
    | "observeRequest"
  >;

// An external rejection may follow a committed operation. Keep the original
// receipt and its status check rather than suggesting a second write.
const publicationReceipt = <A extends { content: string }>(receipt: A, outcome: unknown) => {
  const guidance = Match.value(metadataProblem(outcome)).pipe(
    Match.when("sharing", () => sharingAdvice),
    Match.when("unavailable", () => unavailableGuidance),
    Match.orElse(() => ""),
  );
  return guidance
    ? {
        ...receipt,
        content: receipt.content + "\n" + guidance + " Check request status before retrying.",
      }
    : receipt;
};

const observePublication = SheetWorkflowHttpRequestContext.asInteractionUser(
  (workflow: PublicationWorkflow, reference: typeof RequestRecord.Type.reference) =>
    workflow.observeRequest(reference).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        while: (outcome) => Option.isNone(outcome) || outcome.value._tag === "Pending",
      }),
      Effect.timeout("15 seconds"),
      Effect.catch((error) =>
        Predicate.isTagged("WorkflowObservationUnauthorized")(error)
          ? publicationError("Access lost.")
          : Effect.succeed(Option.none()),
      ),
      Effect.map(Option.getOrUndefined),
    ),
);

const reviewedConfiguration = Effect.fn("sheet.reviewedConfiguration")(function* (
  workspaceId: string,
  state: OwnedSheetConfigurationState,
  save: ReviewedEdit,
  result: EditPreview,
) {
  const configuration = save.combined;
  if (
    !configuration ||
    !state.configuration ||
    !Equal.equals(combinedDraft(state.configuration, result), configuration) ||
    result.preview !== save.preview
  )
    return yield* publicationError(stalePreview);
  const blocker = publicationBlocker(workspaceId, state.diagnostics);
  if (blocker) return yield* publicationError(blocker);
  if (
    !scheduleTimeReferenceForDraft(configuration.event, state.source) ||
    hasConfigurationErrors(validateDecodedWebSheetConfiguration(configuration)) ||
    !sharedCells(configuration.teams).complete
  )
    return yield* publicationError(
      `Resolve configuration errors with /sheet check server:${workspaceId}. Nothing was saved.`,
    );
  return configuration;
});

const completedVersion = (
  outcome: Effect.Success<ReturnType<typeof observePublication>>,
  workspace: string,
  version: number,
) => {
  if (outcome?._tag !== "Success" || !("draftVersion" in outcome.value)) return;
  const value = outcome.value;
  if (value.workspaceId === workspace && value.draftVersion === version) return value;
};

const viewChanges = (workspaceId: string) =>
  `View changes with /sheet status server:${workspaceId}.`;

const stagedReceipt = (workspaceId: string, guidance: string) =>
  `Draft staged. ${guidance} Activation never started. This request left the live configuration unchanged. ${viewChanges(workspaceId)}`;

// A failed read must not bypass reauthorization. The caller decides which
// receipt is accurate for the last confirmed write.
const readWithAccessCheck = <A, E>(
  client: SheetConfigurationZeroClient,
  workflow: SheetConfigurationAuthorizationClient,
  workspaceId: typeof WorkspaceId.Type,
  read: Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    // Bound the whole read (including replica retries), not the access check.
    const result = yield* read.pipe(Effect.timeout(postWriteReadTimeout), Effect.result);
    yield* requireSheetConfigurationManageAccess(
      workflow,
      client.observeAuthorizationLoadWorkspaceCapabilities,
      workspaceId,
    );
    if (
      Result.isFailure(result) &&
      (Predicate.isTagged("WorkflowInvocationUnauthorized")(result.failure) ||
        Predicate.isTagged("WorkflowObservationUnauthorized")(result.failure))
    )
      return yield* publicationError("Access lost.");
    return result;
  });

const readForActivation = <A, E>(
  client: SheetConfigurationZeroClient,
  workflow: SheetConfigurationAuthorizationClient,
  workspaceId: typeof WorkspaceId.Type,
  read: Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const result = yield* readWithAccessCheck(client, workflow, workspaceId, read);
    if (Result.isFailure(result) && Cause.isTimeoutError(result.failure))
      return yield* publicationError(
        `Verification timed out. Activation was not submitted. Run /sheet review server:${workspaceId} with the saved revision_id again.`,
      );
    return yield* Effect.fromResult(result);
  });

const readAfterStaging = <A, E>(
  client: StatusClient,
  workflow: CheckWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  read: Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const result = yield* readWithAccessCheck(client, workflow, workspaceId, read);
    if (Result.isSuccess(result)) return result.success;
    const error = result.failure;
    if (Cause.isTimeoutError(error))
      return yield* publicationError(
        stagedReceipt(
          workspaceId,
          `Timed out verifying the saved draft. Retry /sheet check server:${workspaceId}.`,
        ),
      );
    const guidance = isSheetCommandError(error)
      ? error.message
      : `Could not verify the saved configuration. Retry /sheet check server:${workspaceId}.`;
    return yield* publicationError(stagedReceipt(workspaceId, guidance));
  });

// Workflow success can precede replication. Only the read may repeat.
const awaitStagedDraft = Effect.fn("sheet.awaitStagedDraft")(function* (
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  state: OwnedSheetConfigurationState,
  configuration: typeof WebSheetConfiguration.Type,
  version: number,
) {
  yield* requireSheetConfigurationManageAccess(
    workflow,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
  const row = yield* readAfterStaging(
    client,
    workflow,
    workspaceId,
    loadConfigurationState(client, workspaceId, "publication").pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        while: (row) => row.source.kind === "owned" && row.draftVersion < version,
      }),
    ),
  );
  if (row.source.kind === "legacy")
    return yield* publicationError(
      stagedReceipt(workspaceId, "Source changed. Review the legacy settings in SheetWeb."),
    );
  const current = { ...row, source: row.source };
  if (
    !Equal.equals(current, {
      ...state,
      draftVersion: version,
      configuration: migrateWebSheetConfiguration(configuration),
      diagnostics: current.diagnostics,
    })
  )
    return yield* publicationError(
      stagedReceipt(
        workspaceId,
        "Draft changed. Review the latest draft before saving a revision.",
      ),
    );
  return current;
});

const confirmPublication = Effect.fn("sheet.confirmPublication")(function* (
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  state: OwnedSheetConfigurationState,
  save: ReviewedEdit,
  result: EditPreview,
  consume: EditSession["consume"],
) {
  const isolated = save.applyNow && save.correction;
  const configuration =
    isolated?.configuration ?? (yield* reviewedConfiguration(workspaceId, state, save, result));
  const tabs = yield* checkPublication(client, workflow, workspaceId, state, configuration);
  if (Predicate.isString(tabs)) {
    const retained = isolated ? " " + (yield* retainProposal(consume)) : "";
    return yield* publicationError(tabs + retained);
  }
  if (isolated && !reviewedTabs(save, tabs))
    return yield* publicationError(yield* retainProposal(consume));
  if (!(yield* consume())) return yield* publicationError(stalePreview);

  return configuration;
});

const publishCombinedDraft = Effect.fn("sheet.publishCombinedDraft")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  state: OwnedSheetConfigurationState,
  save: ReviewedEdit,
  result: EditPreview,
  consume: EditSession["consume"],
) {
  const configuration = yield* confirmPublication(
    client,
    workflow,
    workspaceId,
    state,
    save,
    result,
    consume,
  );
  if (save.applyNow)
    yield* save.applyNow.beginCorrection(
      (yield* promptKey) + workspaceId,
      (yield* Ix.Interaction).id,
    );
  let stageRef: typeof RequestRecord.Type.reference | undefined;
  const stageReceipt = yield* enqueueWithReceipt(
    workspaceId,
    "Save to draft",
    "sheetConfiguration.saveDraft",
    (options) =>
      workflow
        .enqueueSheetConfigurationSaveDraft(
          {
            workspaceId,
            expectedDraftVersion: state.draftVersion,
            source: state.source,
            legacyBinding: null,
            baseRevisionId: state.baseRevisionId,
            baselineDigest: state.baselineDigest,
            configuration,
            diagnostics: [],
          },
          options,
        )
        .pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              stageRef = ref;
            }),
          ),
        ),
    `Activation has not started. Check /sheet status server:${workspaceId}.`,
  );
  const stage = stageRef && (yield* observePublication(workflow, stageRef));
  const version = state.draftVersion + 1;
  yield* reauthorizePublication(client, workflow, workspaceId, stage);
  if (!completedVersion(stage, workspaceId, version))
    return yield* response.editReply({ payload: publicationReceipt(stageReceipt, stage) });
  const current = yield* awaitStagedDraft(
    client,
    workflow,
    workspaceId,
    state,
    configuration,
    version,
  );
  return yield* saveReviewedDraft(
    response,
    client,
    workflow,
    workspaceId,
    current,
    save,
    configuration,
  );
});

const stagedVerificationFailure = (tabs: Tabs | string, save: ReviewedEdit, now: number) => {
  if (Predicate.isString(tabs)) return tabs;
  if (!reviewedTabs(save, tabs)) return "Spreadsheet changed.";
  if (now >= save.expiresAt) return "Review expired.";
  return undefined;
};

const saveReviewedDraft = Effect.fn("sheet.saveReviewedDraft")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  current: OwnedSheetConfigurationState,
  save: ReviewedEdit,
  configuration: typeof WebSheetConfiguration.Type,
) {
  const version = current.draftVersion;
  const reviewed = yield* readAfterStaging(
    client,
    workflow,
    workspaceId,
    changedSnapshot(client, workspaceId, current),
  );
  if (!reviewed)
    return yield* response.editReply({
      payload: {
        content: "Correction staged. Live already matches. No revision or activation needed.",
      },
    });
  const stagedTabs = yield* checkPublication(
    client,
    workflow,
    workspaceId,
    current,
    configuration,
    "staged",
  );
  const stopped = stagedVerificationFailure(stagedTabs, save, yield* Clock.currentTimeMillis);
  if (stopped) return yield* publicationError(stagedReceipt(workspaceId, stopped));
  const revisionId = yield* Random.nextUUIDv4;
  let revisionRef: typeof RequestRecord.Type.reference | undefined;
  const receipt = yield* enqueueWithReceipt(
    workspaceId,
    "Revision save",
    "sheetConfiguration.saveRevision",
    (options) =>
      workflow
        .enqueueSheetConfigurationSaveRevision(
          {
            workspaceId,
            expectedDraftVersion: version,
            revisionId,
            configuration,
          },
          options,
        )
        .pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              revisionRef = ref;
            }),
          ),
        ),
    stagedReceipt(workspaceId, "Check the revision save request before continuing."),
  ).pipe(
    Effect.catchIf(Predicate.isTagged("WorkflowInputRejected"), () =>
      reauthorizePublication(client, workflow, workspaceId, undefined).pipe(
        Effect.andThen(
          publicationError(
            stagedReceipt(
              workspaceId,
              `Revision save rejected. Run /sheet check server:${workspaceId}.`,
            ),
          ),
        ),
      ),
    ),
  );
  const saved = revisionRef && (yield* observePublication(workflow, revisionRef));
  yield* reauthorizePublication(client, workflow, workspaceId, saved);
  if (completedVersion(saved, workspaceId, version)?.revision?.revisionId !== revisionId)
    return yield* response.editReply({ payload: publicationReceipt(receipt, saved) });
  return yield* activateCombinedRevision(
    response,
    client,
    workflow,
    workspaceId,
    current,
    revisionId,
    reviewed.snapshot,
    save,
  );
});

// Only the just-saved ID can be temporarily absent. Never retry a different
// snapshot, a decode failure, or either of the preceding writes.
const awaitSavedRevision = Effect.fn("sheet.awaitSavedRevision")(function* (
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  revisionId: string,
  snapshot: ReviewedSnapshot,
  stop: typeof publicationError,
) {
  yield* requireSheetConfigurationManageAccess(
    workflow,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
  const observed = yield* readWithAccessCheck(
    client,
    workflow,
    workspaceId,
    loadActiveConfiguration(client, workspaceId, revisionId).pipe(
      Effect.repeat({ schedule: Schedule.spaced("500 millis"), while: Predicate.isNull }),
    ),
  );
  if (Result.isFailure(observed))
    return yield* stop(
      Cause.isTimeoutError(observed.failure)
        ? "Timed out waiting for the saved revision to appear."
        : `Could not read the saved revision. Check /sheet status server:${workspaceId} before reviewing again.`,
    );
  const candidate = observed.success;
  if (!matchesSnapshot(candidate, snapshot))
    return yield* stop("Saved revision does not match the review. Review the saved configuration.");
  return candidate;
});

const publicationFailure = (result: Effect.Success<ReturnType<typeof observePublication>>) =>
  Match.value(result).pipe(
    Match.when(
      { _tag: "Failure", failure: { _tag: "Declared", error: { _tag: "AuthorizationRevoked" } } },
      () => "revoked" as const,
    ),
    Match.when(
      {
        _tag: "Failure",
        failure: {
          _tag: "Declared",
          error: {
            _tag: Match.is(
              "InvalidRequest",
              "ResourceNotFound",
              "ConfigurationMissing",
              "BusinessRuleRejected",
            ),
          },
        },
      },
      () => "definitive" as const,
    ),
    Match.orElse(() => undefined),
  );

const submitCorrectionActivation = Effect.fn("sheet.submitCorrectionActivation")(function* (
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  current: OwnedSheetConfigurationState,
  revisionId: string,
  partial: string,
) {
  let reference: typeof RequestRecord.Type.reference | undefined;
  const receipt = yield* enqueueWithReceipt(
    workspaceId,
    "Correction activation",
    "sheetConfiguration.activate",
    (options) =>
      workflow
        .enqueueSheetConfigurationActivate(
          {
            workspaceId,
            revisionId,
            expectedDraftVersion: current.draftVersion,
            expectedBaselineDigest: current.baselineDigest,
          },
          options,
        )
        .pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              reference = ref;
            }),
          ),
        ),
    partial + " Check the original request before retrying.",
  ).pipe(
    // Rejected replays are transport uncertainty. Only a first-attempt rejection
    // reaches this branch, with no queued request to observe.
    Effect.catchIf(Predicate.isTagged("WorkflowInputRejected"), () => Effect.succeed(undefined)),
  );
  const result = reference && (yield* observePublication(workflow, reference));
  if (!receipt) return { result, failure: "Activation rejected." };
  if (publicationFailure(result) === "definitive") return { result, failure: "Activation failed." };
  // Transport, external and system failures may follow a committed write.
  return { receipt, result };
});

const activateCorrection = Effect.fn("sheet.activateCorrection")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  current: OwnedSheetConfigurationState,
  revisionId: string,
  candidate: typeof WebSheetConfiguration.Type,
  saved: string,
  correction: Correction,
  approvals: Approvals,
  expiresAt: number,
  renamed: boolean,
) {
  const reply = (content: string) =>
    response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
  const notice = renamed ? " " + renameNotice : "";
  const partial = `${saved} ${viewChanges(workspaceId)}` + notice;
  const eligible = Effect.gen(function* () {
    const tabs = yield* checkPublication(
      client,
      workflow,
      workspaceId,
      current,
      candidate,
      "saved",
    );
    if (Predicate.isString(tabs)) return tabs;
    if (tabChange(correction.tabs, tabs) === "changed") return "Spreadsheet changed.";
    if ((yield* Clock.currentTimeMillis) >= expiresAt) return "Review expired.";
    return undefined;
  });
  const { receipt, result, failure } = yield* submitCorrectionActivation(
    workflow,
    workspaceId,
    current,
    revisionId,
    partial,
  );
  yield* reauthorizePublication(client, workflow, workspaceId, result);
  if (
    completedVersion(result, workspaceId, current.draftVersion + 1)?.activeRevisionId === revisionId
  ) {
    const heading =
      `Now live on server ${workspaceId}: revision ${revisionId}. Applied your reviewed correction.` +
      notice;
    const report = heading + "\nReviewed change:\n" + correction.preview;
    return yield* reply(report.length <= 2000 ? report : heading);
  }
  if (receipt)
    return yield* response.editReply({
      payload: { ...publicationReceipt(receipt, result), allowed_mentions: { parse: [] } },
    });
  const match = yield* readWithAccessCheck(
    client,
    workflow,
    workspaceId,
    matchingRevision(client, workspaceId, current, revisionId),
  );
  if (Result.isFailure(match)) return yield* reply(partial + " " + failure);
  const stopped = yield* eligible;
  if (stopped) return yield* reply(partial + " " + failure + " " + stopped);
  return yield* deliverActivationRetry(
    reply,
    approvals,
    workspaceId,
    current,
    revisionId,
    correction.tabs,
    partial + " " + failure,
  );
});

const deliverActivationRetry = Effect.fn("sheet.deliverActivationRetry")(function* (
  reply: (content: string) => Effect.Effect<unknown, unknown>,
  approvals: Approvals,
  workspaceId: string,
  current: OwnedSheetConfigurationState,
  revisionId: string,
  tabs: Tabs,
  summary: string,
) {
  const approval = (yield* Ix.Interaction).id;
  const key = (yield* promptKey) + workspaceId;
  if (!(yield* approvals.isReserved(key, approval))) return yield* reply(summary);
  const delivered = yield* reply(
    activationInstructions(
      summary + " Retry activation within five minutes:",
      revisionId,
      approval,
      workspaceId,
    ),
  ).pipe(Effect.isSuccess);
  if (
    !delivered ||
    !(yield* approvals.publish(
      key,
      { id: approval, revisionId, version: current.draftVersion, live: current.source.revisionId },
      tabs,
    ))
  )
    return yield* reply(summary);
});

const reauthorizePublication = Effect.fn("sheet.reauthorizePublication")(function* (
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  outcome: Effect.Success<ReturnType<typeof observePublication>>,
) {
  if (publicationFailure(outcome) === "revoked") return yield* publicationError("Access lost.");
  yield* requireSheetConfigurationManageAccess(
    workflow,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
});

const activateCombinedRevision = Effect.fn("sheet.activateCombinedRevision")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  client: StatusClient,
  workflow: PublicationWorkflow,
  workspaceId: typeof WorkspaceId.Type,
  current: OwnedSheetConfigurationState,
  revisionId: string,
  snapshot: ReviewedSnapshot,
  save: ReviewedEdit,
) {
  const version = current.draftVersion;
  const saved = `Saved revision ${revisionId}. Previous live revision: ${statusId(current.source.revisionId ?? "none")}.`;
  const stop = (guidance: string) =>
    publicationError(stagedReceipt(workspaceId, saved + " " + guidance));
  const candidate = yield* awaitSavedRevision(
    client,
    workflow,
    workspaceId,
    revisionId,
    snapshot,
    stop,
  );
  const tabs = yield* checkPublication(client, workflow, workspaceId, current, candidate, "saved");
  const stopped = stagedVerificationFailure(tabs, save, yield* Clock.currentTimeMillis);
  if (stopped) return yield* stop(stopped);
  if (save.applyNow && save.correction)
    return yield* activateCorrection(
      response,
      client,
      workflow,
      workspaceId,
      current,
      revisionId,
      candidate,
      saved,
      save.correction,
      save.applyNow,
      save.expiresAt,
      save.tabRenamed === true,
    );
  return yield* enqueueAndReport(
    response,
    workspaceId,
    "All changes activation",
    "sheetConfiguration.activate",
    (options) =>
      workflow.enqueueSheetConfigurationActivate(
        {
          workspaceId,
          expectedDraftVersion: version,
          revisionId,
          expectedBaselineDigest: current.baselineDigest,
        },
        options,
      ),
  );
});

// Keep the matched approval only in this invocation. An early read failure must
// leave no reusable authority, and the final consume still checks ownership.
const claimCorrection = (save: ReviewedEdit | undefined, consume: EditSession["consume"]) =>
  save?.applyNow && save.correction
    ? consume("retain-input").pipe(
        Effect.flatMap((claimed) => (claimed ? Effect.void : publicationError(stalePreview))),
      )
    : Effect.void;

type CorrectionCheck = Correction | "unavailable" | undefined;
const availableCorrection = (value: CorrectionCheck) =>
  value === "unavailable" ? undefined : value;
const recheckEdit = Effect.fn("sheet.recheckEdit")(function* (
  client: StatusClient,
  workflow: SheetConfigurationAuthorizationClient,
  workspaceId: typeof WorkspaceId.Type,
  state: OwnedSheetConfigurationState,
  save: ReviewedEdit | undefined,
  correction: CorrectionCheck,
  retain: EditSession["consume"],
) {
  // Metadata reads can outlive a permission change.
  yield* requireSheetConfigurationManageAccess(
    workflow,
    client.observeAuthorizationLoadWorkspaceCapabilities,
    workspaceId,
  );
  if (!save && !correction) return;
  const current = yield* readWithAccessCheck(
    client,
    workflow,
    workspaceId,
    loadConfigurationState(client, workspaceId),
  );
  // Only a new preview may fall back to draft-only review when verification fails.
  if (!save && Result.isFailure(current)) return;
  if (Result.isSuccess(current) && Equal.equals(state, current.success)) return correction;
  return yield* publicationError(yield* retainProposal(retain));
});

const shouldCheckCorrection = (
  publication: PublicationWorkflow | undefined,
  draft: SheetConfigurationState["configuration"],
  save: ReviewedEdit | undefined,
  stale: boolean,
) => publication && !draft && (!save || stale || save.applyNow);

const confirmEdit = Effect.fn("sheet.confirmEdit")(function* (
  response: Pick<CommandInteractionResponseContext, "editReply">,
  client: StatusClient,
  workflow: Parameters<typeof saveEditPreview>[1],
  workspaceId: typeof WorkspaceId.Type,
  state: OwnedSheetConfigurationState,
  save: ReviewedEdit,
  result: EditPreview,
  previous: EditInput | undefined,
  consume: EditSession["consume"],
  correction: CorrectionCheck,
  publication?: PublicationWorkflow,
) {
  const reply = (content: string) =>
    response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
  if (save.applyNow && !save.correction) return yield* reply(stalePreview);
  if (save.applyNow && !Equal.equals(save.correction, correction))
    return yield* reply(
      optionalCheckFeedback(yield* retainProposal(consume), correction === "unavailable"),
    );
  if (!save.applyAll && !save.applyNow)
    return yield* saveEditPreview(
      response,
      workflow,
      workspaceId,
      state,
      save,
      result,
      previous,
      consume,
    );
  if (!publication) return yield* reply(stalePreview);
  return yield* publishCombinedDraft(
    response,
    client,
    publication,
    workspaceId,
    state,
    save,
    result,
    consume,
  );
});

const optionalCheckFeedback = (content: string, unavailable: boolean) => {
  if (!unavailable) return content;
  const guidance = unavailableGuidance + " Retry /sheet edit to verify before publishing.";
  const message = guidance + "\n" + content;
  return message.length <= 2000 ? message : content;
};

export const runSheetEdit = (
  target: Target,
  client: StatusClient,
  workflow: SheetConfigurationAuthorizationClient &
    Pick<
      SheetWorkflowHttpClientShape,
      "enqueueSheetConfigurationEditDraft" | "enqueueSheetConfigurationSaveDraft"
    >,
  describe: (
    workspace: string,
    spreadsheet: string,
  ) => Effect.Effect<Tabs, unknown, Ix.Interaction>,
  input: EditInput,
  { remember, consume }: EditSession = {
    remember: () => Effect.succeed(true),
    consume: () => Effect.succeed(false),
  },
  previous?: EditInput,
  save?: ReviewedEdit,
  publication?: PublicationWorkflow,
) =>
  runDeferredCommand(input, (_, response) =>
    Effect.gen(function* () {
      const reply = (content: string) =>
        response.editReply({ payload: { content, allowed_mentions: { parse: [] } } });
      if (input.cancel) return yield* reply("Cancelled. Nothing was saved.");
      yield* claimCorrection(save, consume);
      const server = yield* target;
      if (!server) return yield* reply("Choose an accessible server in /sheet edit.");
      const { workspaceId, state } = yield* loadOwnedCommandState(
        client,
        workflow,
        Option.some(server.id),
      );
      const stale = isStalePreview(save, state);
      const { live } = yield* loadLiveStatus(client, workspaceId, state);
      const { draft, source } = previewSource(live, state.configuration);
      if (!source)
        return yield* reply(
          `Start a new setup in [SheetWeb](${yield* editorUrl(workspaceId)}). Nothing was created.`,
        );
      const read = yield* Effect.cached(
        Effect.suspend(() => describe(workspaceId, source.spreadsheetId)).pipe(
          Effect.map((tabs) => (stale ? tabs : (reviewedTabs(save, tabs) ?? tabs))),
        ),
      );
      const result = yield* Effect.gen(function* () {
        const group = input.group ?? previous?.group;
        if (isNamedGroup(group))
          return yield* previewNamedGroup(
            group,
            input,
            previous,
            source,
            () => read,
            previewBudget(previewHeading(server, draft !== null, stale)),
          );
        const conflict = editConflict(input, previous);
        if (conflict) return conflict;
        if (isEventEdit(input, previous))
          return eventPreview(input, previous, hourOne(source, state.source, draft !== null));
        const tabs = yield* read;
        if (addingSchedule(input, previous))
          return yield* previewScheduleCreation(source, tabs, input, previous);
        const liveTabs =
          live && live.spreadsheetId !== source.spreadsheetId
            ? yield* describe(workspaceId, live.spreadsheetId)
            : tabs;
        return rangePreview(workspaceId, input, draft, live, tabs, liveTabs, previous);
      });
      const candidate =
        shouldCheckCorrection(publication, draft, save, stale) && live
          ? yield* checkedCorrection(workspaceId, state, live, result, () => read)
          : undefined;
      const correction = yield* recheckEdit(
        client,
        workflow,
        workspaceId,
        state,
        save,
        candidate,
        save ? consume : () => remember(server, resumeWithoutChoices(result.next)),
      );
      if (!save || stale)
        return yield* rememberPreview(
          server,
          state,
          live,
          draft,
          result,
          remember,
          (content) => reply(optionalCheckFeedback(content, candidate === "unavailable")),
          stale,
          availableCorrection(correction),
        );
      return yield* confirmEdit(
        response,
        client,
        workflow,
        workspaceId,
        state,
        save,
        result,
        previous,
        consume,
        correction,
        publication,
      );
    }),
  );

type EditPrompt = {
  choice: string | undefined;
  serverId: string;
  input: EditInput;
  expiresAt?: number | undefined;
  review?: ReviewedEdit | undefined;
};
const canResumePrompt = (
  previous: EditPrompt | undefined,
  choice: string | undefined,
  saveId: string | undefined,
) =>
  previous !== undefined &&
  choice === undefined &&
  (saveId === undefined || previous.review?.id === saveId);

const makePrompts = Effect.gen(function* () {
  const prompts = yield* Cache.make<string, { prompt: EditPrompt | undefined; owner: symbol }>({
    capacity: 2048,
    timeToLive: "5 minutes",
    lookup: () => Effect.die("Unknown prompt"),
  });
  // Serialize only ownership changes. Metadata reads must never block cancellation.
  const locked = (yield* Semaphore.make(1)).withPermits(1);
  // Check the original deadline under the ownership lock on both lookup
  // and consumption. Metadata verification can outlive an approval.
  const current = unexpiredSlot(prompts, (slot) => slot.prompt?.expiresAt);
  return (
    key: string,
    resume: boolean,
    cancel: boolean,
    choice: string | undefined,
    saveId?: string,
  ) =>
    locked(
      Effect.gen(function* () {
        const existing = resume ? yield* current(key) : undefined;
        const previous = existing?.prompt;
        if (!cancel && resume && !canResumePrompt(previous, choice, saveId)) return;
        const owner = Symbol();
        // Claim the existing slot under the lock without extending its lifetime.
        // Only a successful preview may renew the five-minute window.
        if (cancel) yield* Cache.invalidate(prompts, key);
        else if (existing) existing.owner = owner;
        else yield* Cache.set(prompts, key, { prompt: undefined, owner });
        // Consume a confirmed preview under the same lock as cancellation and replacement.
        const update = (prompt: EditPrompt | "retain-input" | undefined) =>
          locked(
            Effect.gen(function* () {
              const slot = yield* current(key);
              if (slot?.owner !== owner) return false;
              if (prompt === "retain-input") {
                // Remove both approvals without extending the private prompt's lifetime.
                if (!slot.prompt) return false;
                slot.prompt = { ...slot.prompt, review: undefined };
              } else if (prompt === undefined) yield* Cache.invalidate(prompts, key);
              // Publishing a delivered preview must not restart the reserved TTL.
              else if (
                prompt.expiresAt !== undefined &&
                slot.prompt?.expiresAt === prompt.expiresAt
              )
                slot.prompt = prompt;
              else yield* Cache.set(prompts, key, { prompt, owner });
              return true;
            }),
          );
        return {
          previous,
          remember: (prompt: EditPrompt) => update(prompt),
          consume: (mode?: "retain-input") => update(mode),
        };
      }),
    );
});

const promptKey = Effect.gen(function* () {
  const ix = yield* Ix.Interaction;
  return JSON.stringify([
    (yield* Interaction.user()).id,
    ix.channel_id,
    ix.guild_id ?? ix.guild?.id,
  ]);
});
const requestEditPrompt = (
  prompts: Effect.Success<typeof makePrompts>,
  key: string,
  choice: string | undefined,
  input: EditInput,
  resume: boolean,
  saveId: string | undefined,
) => {
  if (saveId !== undefined && (resume || Object.values(input).some((v) => v !== undefined)))
    return Effect.succeed(undefined);
  return prompts(key, resume || saveId !== undefined, input.cancel === true, choice, saveId);
};

const promptInstructions = (saving: boolean, applyAll: boolean) => {
  const confirmation = applyAll
    ? "Review changed or expired. Use the latest private approval here within five minutes or start a new /sheet edit."
    : "Preview unavailable or expired. Use only the save_to_draft number from your latest private preview here within five minutes, or start a new /sheet edit.";
  return saving
    ? confirmation
    : "To resume, omit server and use your latest private prompt here within five minutes. Otherwise start a new /sheet edit.";
};

const confirmedReview = (
  previous: EditPrompt | undefined,
  saving: boolean,
  applyAll: boolean,
  applyNow?: Approvals,
) => (saving && previous?.review ? { ...previous.review, applyAll, applyNow } : undefined);

const continueEdit =
  (
    prompts: Effect.Success<typeof makePrompts>,
    resolve: (value: string | undefined) => Target,
    run: (
      target: Target,
      input: EditInput,
      session: EditSession,
      previous?: EditInput,
      save?: ReviewedEdit,
    ) => ReturnType<typeof runSheetEdit>,
  ) =>
  (
    choice: string | undefined,
    input: EditInput,
    resume: boolean,
    saveId?: string,
    applyAll = false,
    applyNow?: Approvals,
  ) =>
    Effect.gen(function* () {
      const key = yield* promptKey;
      const saving = saveId !== undefined && !input.cancel;
      const request = yield* requestEditPrompt(
        prompts,
        key,
        choice,
        input,
        resume,
        saving ? saveId : undefined,
      );
      if (!request) {
        const content = promptInstructions(saving, applyAll || !!applyNow);
        return yield* runDeferredCommand(input, (_, r) => r.editReply({ payload: { content } }));
      }
      const { previous, remember, consume } = request;
      const selected = previous?.choice ?? choice;
      const target = resolve(selected).pipe(
        Effect.map((server) => (previous && previous.serverId !== server?.id ? undefined : server)),
      );
      return yield* run(
        target,
        input,
        {
          remember: (server, next, review, expiresAt) =>
            remember({ choice: selected, serverId: server.id, input: next, review, expiresAt }),
          consume,
        },
        previous?.input,
        confirmedReview(previous, saving, applyAll, applyNow),
      );
    });

const makeEditSubCommand = (resolve: (value: string | undefined) => Target) =>
  Effect.gen(function* () {
    const client = yield* SheetZeroClient;
    const workflow = yield* SheetWorkflowHttpClient;
    const describe = Effect.fn("sheet.describeEdit")(function* (
      workspace: string,
      spreadsheet: string,
    ) {
      const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(workspace);
      const metadata = yield* freshPublicationMetadata(workflow, workspaceId, spreadsheet, {
        timeout: workflowObservationTimeout,
      });
      if (metadata === "revoked") return yield* publicationError("Access lost.");
      if (metadata && metadata !== "sharing") return metadata.tabs;
      yield* requireSheetConfigurationManageAccess(
        workflow,
        client.observeAuthorizationLoadWorkspaceCapabilities,
        workspaceId,
      );
      if (metadata === "sharing") return yield* publicationError(sharingGuidance);
      return yield* Effect.fail(
        new SheetCommandError({
          message: unavailableGuidance + " Retry /sheet edit.",
          metadataUnavailable: true,
        }),
      );
    });
    const edit = continueEdit(
      yield* makePrompts,
      resolve,
      (target, input, session, previous, save) =>
        runSheetEdit(target, client, workflow, describe, input, session, previous, save, workflow),
    );
    const command = yield* CommandHelper.makeSubCommand(
      (b) =>
        b
          .setName("edit")
          .setDescription(
            "Privately preview Event, Users, team, runner or schedule changes or save them to the shared draft.",
          )
          .addStringOption(serverOption)
          .addStringOption((o) =>
            o
              .setName("group")
              .setDescription("Configuration group to inspect")
              .addChoices(
                { name: "Schedules", value: "schedules" },
                { name: "Event", value: "event" },
                { name: "Users", value: "users" },
                { name: "Teams", value: "teams" },
                { name: "Runners", value: "runners" },
              ),
          )
          .addStringOption((o) =>
            o
              .setName("name")
              .setDescription("Team or runner name to edit or add, or destination for a copy"),
          )
          .addStringOption((o) =>
            o.setName("copy_from").setDescription("Existing team or runner name to copy"),
          )
          .addStringOption((o) =>
            o.setName("rename").setDescription("New name for an existing entry"),
          )
          .addStringOption((o) =>
            o.setName("users").setDescription("Team user names range, e.g. B8:B"),
          )
          .addStringOption((o) => o.setName("team_name").setDescription("Team name range or auto"))
          .addStringOption((o) =>
            o
              .setName("isv")
              .setDescription(
                "Combined range or three comma-separated ranges for lead, backline and talent",
              ),
          )
          .addStringOption((o) =>
            o.setName("tags").setDescription("Comma-separated tags, range:C8:C or none"),
          )
          .addStringOption((o) =>
            o
              .setName("tags_json")
              .setDescription('Literal tags instead of tags, e.g. ["none","range:A1","red, gold"]'),
          )
          .addStringOption((o) => o.setName("oshi").setDescription("Oshi range or unset"))
          .addBooleanOption((o) =>
            o
              .setName("resume")
              .setDescription("Continue your latest private edit prompt in this channel"),
          )
          .addIntegerOption((o) =>
            o
              .setName("page")
              .setMinValue(1)
              .setDescription("Page of matching schedules or team labels"),
          )
          .addIntegerOption((o) =>
            o
              .setName("choice")
              .setMinValue(1)
              .setDescription(
                "Schedule or team label number from your latest private list. Use with resume:true",
              ),
          )
          .addStringOption((o) =>
            o.setName("local_start").setDescription("Event start in local time (YYYY-MM-DD HH:mm)"),
          )
          .addStringOption((o) =>
            o.setName("time_zone").setDescription("Event start time zone, e.g. Asia/Bangkok"),
          )
          .addStringOption((o) =>
            o
              .setName("current_zone")
              .setDescription("Display the current start in this zone (defaults to time_zone)"),
          )
          .addStringOption((o) => o.setName("room").setDescription("Schedule room name"))
          .addIntegerOption((o) => o.setName("day").setDescription("Event day").setMinValue(1))
          .addStringOption((o) => o.setName("tab").setDescription("Schedule or team tab name"))
          .addStringOption((o) =>
            o
              .setName("hours")
              .setDescription("Schedule selection range or runner intervals such as 8-10,12-14"),
          )
          .addStringOption((o) =>
            o
              .setName("field")
              .setDescription(
                "Users or schedule field, add/move/remove schedules, team label or named entry actions",
              )
              .addChoices(
                ...[
                  ...fields.literals,
                  ...scheduleSettings.literals,
                  ...userFields.literals,
                  ...namedActions.literals,
                  "add",
                  "move",
                  "label",
                ].map((value) => ({
                  name: value,
                  value,
                })),
              ),
          )
          .addStringOption((o) =>
            o
              .setName("range")
              .setDescription(
                "A1 range, encoding (none, regex, bold, underline), new field value or name for before/after",
              ),
          )
          .addStringOption((o) =>
            o
              .setName("save_to_draft")
              .setDescription("Enter the number from your private preview without other options"),
          )
          .addBooleanOption((o) => o.setName("cancel").setDescription("Cancel without saving")),
      (c) =>
        edit(
          Option.getOrUndefined(c.optionValueOptional("server")),
          {
            name: Option.getOrUndefined(c.optionValueOptional("name")),
            copy_from: Option.getOrUndefined(c.optionValueOptional("copy_from")),
            rename: Option.getOrUndefined(c.optionValueOptional("rename")),
            users: Option.getOrUndefined(c.optionValueOptional("users")),
            team_name: Option.getOrUndefined(c.optionValueOptional("team_name")),
            isv: Option.getOrUndefined(c.optionValueOptional("isv")),
            tags: Option.getOrUndefined(c.optionValueOptional("tags")),
            tags_json: Option.getOrUndefined(c.optionValueOptional("tags_json")),
            oshi: Option.getOrUndefined(c.optionValueOptional("oshi")),
            localStart: Option.getOrUndefined(c.optionValueOptional("local_start")),
            timeZone: Option.getOrUndefined(c.optionValueOptional("time_zone")),
            currentZone: Option.getOrUndefined(c.optionValueOptional("current_zone")),
            group: Option.getOrUndefined(c.optionValueOptional("group")),
            choice: Option.getOrUndefined(c.optionValueOptional("choice")),
            page: Option.getOrUndefined(c.optionValueOptional("page")),
            room: Option.getOrUndefined(c.optionValueOptional("room")),
            day: Option.getOrUndefined(c.optionValueOptional("day")),
            tab: Option.getOrUndefined(c.optionValueOptional("tab")),
            hours: Option.getOrUndefined(c.optionValueOptional("hours")),
            field: Option.getOrUndefined(c.optionValueOptional("field")),
            range: Option.getOrUndefined(c.optionValueOptional("range")),
            cancel: Option.getOrUndefined(c.optionValueOptional("cancel")),
          },
          Option.getOrElse(c.optionValueOptional("resume"), () => false),
          Option.getOrUndefined(c.optionValueOptional("save_to_draft")),
        ),
    );
    return { command, edit };
  });

export const makeSheetCommand = (resolve: (value: string | undefined) => Target) =>
  Effect.gen(function* () {
    const checkSubCommand = yield* makeCheckSubCommand;
    const connectSubCommand = yield* makeConnectSubCommand;
    const approvals = yield* makeApprovals;
    const { command: edit, edit: continuePreview } = yield* makeEditSubCommand(resolve);
    const storage = yield* Unstorage;
    const statusSubCommand = yield* makeStatusSubCommand;
    const exportSubCommand = yield* makeExportSubCommand;
    const importSubCommand = yield* makeImportSubCommand;

    const reviewSubCommand = yield* makeReviewSubCommand(approvals, continuePreview);
    const historySubCommand = yield* makeHistorySubCommand;

    return yield* CommandHelper.makeCommand(
      (builder) =>
        builder
          .setName("sheet")
          .setDescription("Manage the web-native Sheet Configuration")
          .setIntegrationTypes(
            ApplicationIntegrationType.GuildInstall,
            ApplicationIntegrationType.UserInstall,
          )
          .setContexts(
            InteractionContextType.BotDM,
            InteractionContextType.Guild,
            InteractionContextType.PrivateChannel,
          )
          .addSubcommand(() => checkSubCommand.data)
          .addSubcommand(() => connectSubCommand.data)
          .addSubcommand(() => statusSubCommand.data)
          .addSubcommand(() => exportSubCommand.data)
          .addSubcommand(() => importSubCommand.data)
          .addSubcommand(() => reviewSubCommand.data)
          .addSubcommand(() => historySubCommand.data)
          .addSubcommand(() => edit.data),
      (command) =>
        command
          .subCommands({
            check: checkSubCommand.handler,
            connect: connectSubCommand.handler,
            edit: edit.handler,
            status: statusSubCommand.handler,
            export: exportSubCommand.handler,
            import: importSubCommand.handler,
            review: reviewSubCommand.handler,
            history: historySubCommand.handler,
          })
          .pipe(
            Effect.provideService(Unstorage, storage),
            Effect.provideService(SheetServerResolver, resolve),
          ),
    );
  });
