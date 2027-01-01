import { OwnedPreviewRuntimeBindingsSchema } from "sheet-workflow-contracts";
import { Config, ConfigProvider, Effect, Schema } from "effect";

const positiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const boundedScreenshotBrowserConcurrency = positiveInt.check(Schema.isLessThanOrEqualTo(16));
const nonEmptyString = Schema.NonEmptyString;
const nonEmptySecret = Schema.Redacted(nonEmptyString);

const WorkflowRole = Schema.Literals(["combined", "api", "producer", "runner", "browser-runner"]);
const AutonomousTriggerName = Schema.Literals(["autoCheckin", "autoRoleCleanup"]);

export const config = {
  statePlanePolicy: Config.schema(
    Schema.Literals(["deployment-default", "shared-admission", "owned-admission"]),
    "WORKFLOWS_STATE_PLANE_POLICY",
  ).pipe(Config.withDefault("deployment-default")),
  port: Config.port("PORT").pipe(Config.withDefault(3000)),
  host: Config.option(Config.string("HOST")),
  workflowsSourceRevision: Config.schema(
    Schema.String.check(Schema.isPattern(/^(?:|sha256:[a-f0-9]{64})$/)),
    "WORKFLOWS_SOURCE_REVISION",
  ).pipe(Config.withDefault("")),
  workflowsPreviewSessionId: Config.schema(
    Schema.String.check(
      Schema.isPattern(
        /^(?:|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i,
      ),
    ),
    "WORKFLOWS_PREVIEW_SESSION_ID",
  ).pipe(Config.withDefault("")),
  workflowsPreviewApiEndpoint: Config.schema(
    Schema.String.check(Schema.isPattern(/^(?:|https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?)$/)),
    "WORKFLOWS_PREVIEW_API_ENDPOINT",
  ).pipe(Config.withDefault("")),
  workflowsPreviewGeneration: Config.schema(
    Schema.Int.check(Schema.isGreaterThan(0)),
    "WORKFLOWS_PREVIEW_GENERATION",
  ).pipe(Config.withDefault(1)),
  workflowsPreviewGroupTarget: Config.schema(
    Schema.String.check(Schema.isPattern(/^(?:|workflow-execution:[A-Za-z0-9._:-]{1,500})$/)),
    "WORKFLOWS_PREVIEW_GROUP_TARGET",
  ).pipe(Config.withDefault("")),
  workflowsPreviewApiArtifactDigest: Config.schema(
    Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    "WORKFLOWS_PREVIEW_API_ARTIFACT_DIGEST",
  ).pipe(Config.withDefault("sha256:" + "0".repeat(64))),
  workflowsPreviewManifestDigest: Config.schema(
    Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    "WORKFLOWS_PREVIEW_MANIFEST_DIGEST",
  ).pipe(Config.withDefault("sha256:" + "0".repeat(64))),
  workflowsPreviewCatalogDigest: Config.schema(
    Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    "WORKFLOWS_PREVIEW_CATALOG_DIGEST",
  ).pipe(Config.withDefault("sha256:" + "0".repeat(64))),
  workflowsPreviewSchemaArtifactDigest: Config.schema(
    Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
    "WORKFLOWS_PREVIEW_SCHEMA_ARTIFACT_DIGEST",
  ).pipe(Config.withDefault("sha256:" + "0".repeat(64))),
  podNamespace: Config.string("POD_NAMESPACE"),
  sheetWorkflowsRole: Config.string("SHEET_WORKFLOWS_ROLE").pipe(
    Config.withDefault("combined"),
    Config.mapOrFail((value) =>
      Schema.decodeUnknownEffect(WorkflowRole)(value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  ),
  workflowsAutonomousTriggerNames: Config.string("WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES").pipe(
    Config.withDefault("autoCheckin,autoRoleCleanup"),
    Config.mapOrFail((value) => {
      const names = value === "" ? [] : value.split(",").map((name) => name.trim());
      return Schema.decodeUnknownEffect(Schema.Array(AutonomousTriggerName))(names).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      );
    }),
  ),
  workflowsSmokeWorkflowEnabled: Config.boolean("WORKFLOWS_SMOKE_WORKFLOW_ENABLED").pipe(
    Config.withDefault(false),
  ),
  // Reserved for the controller that will later fence trigger ownership. This
  // runtime only records/reads the identity; it never allocates a target.
  workflowsTriggerTargetOwner: Config.string("WORKFLOWS_TRIGGER_TARGET_OWNER").pipe(
    Config.withDefault(""),
  ),
  sheetAuthIssuer: Config.schema(Schema.String, "SHEET_AUTH_ISSUER"),
  sheetAuthOAuthClientId: Config.schema(nonEmptyString, "SHEET_AUTH_OAUTH_CLIENT_ID"),
  sheetAuthOAuthClientSecret: Config.schema(nonEmptySecret, "SHEET_AUTH_OAUTH_CLIENT_SECRET"),
  sheetBotBaseUrl: Config.string("SHEET_BOT_BASE_URL").pipe(
    Config.withDefault("http://sheet-bot:3000"),
  ),
  sheetBotClientId: Config.string("SHEET_BOT_CLIENT_ID").pipe(Config.withDefault("discord-main")),
  sheetBotGatewayServiceId: Config.schema(nonEmptyString, "SHEET_BOT_GATEWAY_SERVICE_ID").pipe(
    Config.withDefault("sheet-bot.gateway"),
  ),
  sheetBotGatewayOAuthClientId: Config.schema(nonEmptyString, "SHEET_BOT_GATEWAY_OAUTH_CLIENT_ID"),
  sheetAutoRoleCleanupServiceId: Config.schema(
    nonEmptyString,
    "SHEET_AUTO_ROLE_CLEANUP_SERVICE_ID",
  ).pipe(Config.withDefault("auto-role-cleanup")),
  sheetAutoCheckinServiceId: Config.schema(nonEmptyString, "SHEET_AUTO_CHECKIN_SERVICE_ID"),
  sheetAutoCheckinOAuthClientId: Config.schema(
    nonEmptyString,
    "SHEET_AUTO_CHECKIN_OAUTH_CLIENT_ID",
  ),
  sheetAuthOAuthAudience: Config.string("SHEET_AUTH_OAUTH_AUDIENCE").pipe(
    Config.withDefault("sheet-workflows"),
  ),
  sheetAuthWorkflowHttpAudience: Config.string("SHEET_AUTH_WORKFLOW_HTTP_AUDIENCE").pipe(
    Config.withDefault("sheet-workflows-http"),
  ),
  // Browser workflow requests use a separate resource audience. Keep this
  // opt-in so an HTTP deployment does not silently trust an additional token
  // audience for every workflow route.
  sheetAuthWorkflowHttpBrowserAudience: Config.option(
    Config.string("SHEET_AUTH_WORKFLOW_HTTP_BROWSER_AUDIENCE"),
  ),
  sheetWebBaseUrl: Config.schema(Schema.URL, "SHEET_WEB_BASE_URL").pipe(
    Config.withDefault(new URL("http://localhost:3001")),
  ),
  sheetAuthTrustedDelegationClientIds: Config.string(
    "SHEET_AUTH_TRUSTED_DELEGATION_CLIENT_IDS",
  ).pipe(
    Config.map((value) => {
      const clientIds: string[] = [];
      for (const entry of value.split(",")) {
        const clientId = entry.trim();
        if (clientId.length > 0) {
          clientIds.push(clientId);
        }
      }
      return clientIds;
    }),
    Config.mapOrFail((clientIds) =>
      Schema.decodeUnknownEffect(Schema.NonEmptyArray(nonEmptyString))(clientIds).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  ),
  postgresUrl: Config.schema(Schema.Redacted(Schema.String), "POSTGRES_URL"),
  trustedSheetPersistenceMaxConnections: Config.schema(
    positiveInt,
    "TRUSTED_SHEET_PERSISTENCE_MAX_CONNECTIONS",
  ).pipe(Config.withDefault(10)),
  trustedSheetPersistenceStatementTimeoutMillis: Config.schema(
    positiveInt,
    "TRUSTED_SHEET_PERSISTENCE_STATEMENT_TIMEOUT_MILLIS",
  ).pipe(Config.withDefault(30_000)),
  workflowsRunnerHost: Config.string("WORKFLOWS_RUNNER_HOST"),
  workflowsRunnerPort: Config.port("WORKFLOWS_RUNNER_PORT").pipe(Config.withDefault(34431)),
  workflowsRunnerListenHost: Config.string("WORKFLOWS_RUNNER_LISTEN_HOST").pipe(
    Config.withDefault("0.0.0.0"),
  ),
  workflowsRunnerListenPort: Config.port("WORKFLOWS_RUNNER_LISTEN_PORT").pipe(
    Config.withDefault(34431),
  ),
  workflowsRunnerHealthLabelSelector: Config.string("WORKFLOWS_RUNNER_HEALTH_LABEL_SELECTOR").pipe(
    Config.withDefault("app=sheet-workflows"),
    Config.mapOrFail((value) =>
      Schema.decodeUnknownEffect(nonEmptyString)(value).pipe(
        Effect.mapError((error) => new Config.ConfigError(error)),
      ),
    ),
  ),
  // Tune this for large auto-check-in fleets to bound concurrent workflow enqueues.
  autoCheckinConcurrency: Config.schema(positiveInt, "AUTO_CHECKIN_CONCURRENCY").pipe(
    Config.withDefault(50),
  ),
  // Bound automatic kick conversations independently from check-in workflow enqueues.
  autoKickConcurrency: Config.schema(positiveInt, "AUTO_KICK_CONCURRENCY").pipe(
    Config.withDefault(4),
  ),
  screenshotBrowserConcurrency: Config.schema(
    boundedScreenshotBrowserConcurrency,
    "SCREENSHOT_BROWSER_CONCURRENCY",
  ).pipe(Config.withDefault(2)),
};

// A Git ID identifies an owned attempt. It is never a release digest.
const gitRevision = /^(?!0{40}$)[a-f0-9]{40}$/;
const ownedSource = Config.string("WORKFLOWS_SOURCE_REVISION").pipe(Config.withDefault(""));
const invalidRevision = () =>
  Effect.fail(
    new Config.ConfigError(
      new ConfigProvider.SourceError({
        message: "Owned source identity is missing or inconsistent",
      }),
    ),
  );
const validController = (raw: string) => {
  if (!/^https:\/\/[^/@]+(?:\/|$)/u.test(raw) || /[?#\\\s]/u.test(raw)) return false;
  const endpoint = URL.parse(raw);
  return endpoint !== null && !endpoint.username && !endpoint.password;
};
const validateBinding = Effect.fnUntraced(function* (
  raw: string,
  revision: string,
  session: string,
  attempt: string,
) {
  const value = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))(raw);
  if (JSON.stringify(value) !== raw) return yield* invalidRevision();
  const binding = yield* Schema.decodeUnknownEffect(OwnedPreviewRuntimeBindingsSchema)(value, {
    onExcessProperty: "error",
  });

  const generation = yield* Config.string("WORKFLOWS_PREVIEW_GENERATION");
  const controller = yield* Config.string("WORKFLOWS_TRIGGER_CONTROLLER_URL").pipe(
    Config.withDefault(""),
  );
  if (
    ![
      session === binding.sessionId,
      session === binding.owner,
      binding.sourceRevision === revision,
      attempt.trim() === attempt,
      attempt === binding.attemptId,
      generation === String(binding.generation),
      binding.workflowClusterStorePrefix !== undefined,
      controller === binding.controllerUrl,
      controller === ""
        ? !binding.smokeEnabled && !binding.triggers.length
        : validController(controller),
    ].every(Boolean)
  )
    return yield* invalidRevision();
  return {
    boundGeneration: binding.generation,
    boundAttempt: attempt,
    clusterPrefix: binding.workflowClusterStorePrefix,
  };
});
const ownedRevisionRole = (role: typeof WorkflowRole.Type, policy: string) =>
  policy === "owned-admission" && (role === "api" || role === "runner");
export const runtimeSourceRevision = (
  role: typeof WorkflowRole.Type,
  policy: string,
  session: string,
) =>
  Effect.gen(function* () {
    if (!ownedRevisionRole(role, policy))
      return { sourceRevision: yield* config.workflowsSourceRevision };
    const sourceRevision = yield* ownedSource;
    // #961 ignores inherited trigger declarations on an unconfigured restart.
    // An explicit attempt still requires its own source and matching binding.
    const attempt = yield* Config.string("WORKFLOWS_PREVIEW_ATTEMPT_ID").pipe(
      Config.withDefault(""),
    );
    if (!sourceRevision && !attempt) return { sourceRevision };
    const raw = yield* Config.string("WORKFLOWS_OWNED_PREVIEW_BINDINGS").pipe(
      Config.withDefault(""),
    );
    if (!gitRevision.test(sourceRevision)) {
      if (!/^(?:|sha256:(?!0{64}$)[a-f0-9]{64})$/.test(sourceRevision))
        return yield* invalidRevision();
      if (!raw && !attempt) return { sourceRevision };
    }
    const bound = yield* validateBinding(raw, sourceRevision, session, attempt).pipe(
      Effect.mapError(
        () =>
          new Config.ConfigError(
            new ConfigProvider.SourceError({ message: "Invalid owned source binding" }),
          ),
      ),
    );
    return { sourceRevision, ...bound };
  });
