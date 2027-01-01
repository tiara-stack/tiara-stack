import { consentStore } from "../../services/sheetConsent";
import { Context, Data, Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import type { EffectivePrincipal } from "sheet-auth/identity";
import type { BotCollectionCursor } from "sheet-bot-api";
import { WebSheetConfiguration } from "sheet-domain";
import {
  ConfigurationMissing,
  SheetSnapshotDeclaredFailure,
  type DataAcquisitionDeclaredFailure,
  type DiscordLoadProfileSuccess,
  type DiscordLoadWorkspaceChannelsSuccess,
  type DiscordLoadWorkspaceRolesSuccess,
  type NotificationsLoadSupportedClientsSuccess,
  type SchedulesLoadWorkspaceSuccess,
  type SheetsVerifyMetadataInput,
  type SheetsVerifyMetadataSuccess,
  type SheetsDescribeSuccess,
  type SheetsReadSnapshotInput,
  type SheetsReadSnapshotSuccess,
  type SheetsDescribeInput,
  SpreadsheetId,
  type WorkspaceCapabilities,
  type WorkspaceId,
} from "sheet-workflow-contracts";
import { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import { config } from "@/config";
import { loadScheduleRooms } from "./scheduleRooms";
import { SheetDataProvider } from "@/services/sheetDataProvider";
import { SheetBotCacheClient } from "@/services/sheetBotCacheClient";
import { ReadOnlyWorkflowAuthorization } from "./authorization";
import {
  SheetSnapshotProvider,
  SheetSnapshotProviderCode,
  SheetSnapshotProviderError,
} from "./sheetSnapshotProvider";

class ReadOnlyWorkflowDataSourceError extends Data.TaggedError("ReadOnlyWorkflowDataSourceError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

const isReadOnlyWorkflowDataSourceError = (
  error: unknown,
): error is ReadOnlyWorkflowDataSourceError =>
  Predicate.isTagged("ReadOnlyWorkflowDataSourceError")(error) &&
  Predicate.hasProperty(error, "operation") &&
  Predicate.isString(error.operation) &&
  Predicate.hasProperty(error, "cause");

type ReadResult<A> = Effect.Effect<
  A,
  DataAcquisitionDeclaredFailure | ReadOnlyWorkflowDataSourceError
>;

type SnapshotReadResult<A> = Effect.Effect<
  A,
  SheetSnapshotDeclaredFailure | ReadOnlyWorkflowDataSourceError
>;

interface ReadOnlyWorkflowDataSourceShape {
  readonly loadProfile: (principal: EffectivePrincipal) => ReadResult<DiscordLoadProfileSuccess>;
  readonly loadWorkspaceChannels: (
    workspaceId: WorkspaceId,
  ) => ReadResult<DiscordLoadWorkspaceChannelsSuccess>;
  readonly loadWorkspaceRoles: (
    workspaceId: WorkspaceId,
  ) => ReadResult<DiscordLoadWorkspaceRolesSuccess>;
  readonly loadWorkspaceCapabilities: (
    principal: EffectivePrincipal,
    workspaceId: WorkspaceId,
  ) => ReadResult<WorkspaceCapabilities>;
  readonly loadRooms: (
    input: Parameters<typeof loadScheduleRooms>[1],
  ) => ReadResult<Effect.Success<ReturnType<typeof loadScheduleRooms>>>;
  readonly loadWorkspaceSchedules: (
    workspaceId: WorkspaceId,
  ) => ReadResult<SchedulesLoadWorkspaceSuccess>;
  readonly loadSupportedClients: (
    platform: string,
  ) => ReadResult<NotificationsLoadSupportedClientsSuccess>;
  readonly verifyMetadata: (
    input: SheetsVerifyMetadataInput,
    principal: EffectivePrincipal,
    invocation: string,
  ) => SnapshotReadResult<SheetsVerifyMetadataSuccess>;
  readonly describeSheets: (
    input: SheetsDescribeInput,
    principal: EffectivePrincipal,
  ) => SnapshotReadResult<SheetsDescribeSuccess>;
  readonly readSheetSnapshot: (
    input: SheetsReadSnapshotInput,
    principal: EffectivePrincipal,
  ) => SnapshotReadResult<SheetsReadSnapshotSuccess>;
}

export class ReadOnlyWorkflowDataSource extends Context.Service<
  ReadOnlyWorkflowDataSource,
  ReadOnlyWorkflowDataSourceShape
>()("sheet-workflows/ReadOnlyWorkflowDataSource") {}

const maximumWorkspaceConversationPages = 100;

const authorizationRevoked = (policy: string): DataAcquisitionDeclaredFailure => ({
  _tag: "AuthorizationRevoked",
  policy,
});

const mapBotDeclaredFailure = (operation: string) => (error: unknown) =>
  Match.value(error).pipe(
    Match.when(Predicate.isTagged("BotResourceNotFound"), () => ({
      _tag: "ResourceNotFound" as const,
      resource: operation,
    })),
    Match.when(Predicate.isTagged("BotRequestRejected"), () => ({
      _tag: "ExternalOperationRejected" as const,
      operation,
      code: "Rejected",
      message: `${operation} was rejected`,
    })),
    Match.when(
      Predicate.or(
        Predicate.isTagged("BotUnauthenticated"),
        Predicate.isTagged("BotAdmissionDenied"),
      ),
      () => authorizationRevoked(`sheet.workflow.${operation}.invoke`),
    ),
    Match.orElse(() => new ReadOnlyWorkflowDataSourceError({ operation, cause: error })),
  );

const isSheetSnapshotProviderError = (error: unknown): error is SheetSnapshotProviderError =>
  Predicate.isTagged("SheetSnapshotProviderError")(error) &&
  Predicate.hasProperty(error, "code") &&
  Schema.is(SheetSnapshotProviderCode)(error.code);

const mapSnapshotFailure = (
  error: unknown,
): SheetSnapshotDeclaredFailure | ReadOnlyWorkflowDataSourceError => {
  if (Schema.is(SheetSnapshotDeclaredFailure)(error)) return error;
  if (isReadOnlyWorkflowDataSourceError(error)) return error;
  if (!isSheetSnapshotProviderError(error)) {
    return new ReadOnlyWorkflowDataSourceError({ operation: "sheets.snapshot", cause: error });
  }
  const providerError = error;
  return Match.value(providerError.code).pipe(
    Match.when("SheetMissing", () => ({
      _tag: "ResourceNotFound" as const,
      resource: "sheet",
    })),
    Match.when("UnsupportedSheetType", () => ({
      _tag: "InvalidRequest" as const,
      code: "UnsupportedSheetType",
      message: "Only Google Sheets GRID tabs can be previewed.",
    })),
    Match.when("WindowOutOfBounds", () => ({
      _tag: "InvalidRequest" as const,
      code: "WindowOutOfBounds",
      message: "The requested snapshot window is outside the selected tab.",
    })),
    Match.when("SnapshotTooLarge", () => ({
      _tag: "InvalidRequest" as const,
      code: "SnapshotTooLarge",
      message: "The selected snapshot is too large. Choose a smaller window.",
    })),
    Match.orElse((code: SheetSnapshotProviderCode) => ({
      _tag: "ExternalOperationRejected" as const,
      operation: "sheets.snapshot",
      code,
      message: "Google Sheets rejected the snapshot request.",
    })),
  );
};

export const readOnlyWorkflowDataSourceLayer = Layer.effect(
  ReadOnlyWorkflowDataSource,
  Effect.gen(function* () {
    const bot = yield* SheetBotCacheClient;
    const dataProvider = yield* SheetDataProvider;
    const [snapshotProvider, consent] = yield* Effect.all([SheetSnapshotProvider, consentStore]);
    const authorization = yield* ReadOnlyWorkflowAuthorization;
    const persistence = yield* TrustedSheetPersistence;
    const clientId = yield* config.sheetBotClientId;
    const client = { platform: "discord", clientId } as const;

    const loadProfile: ReadOnlyWorkflowDataSourceShape["loadProfile"] = (principal) => {
      if (principal.kind !== "user" || Predicate.isUndefined(principal.discordAccount)) {
        return Effect.fail(authorizationRevoked("sheet.workflow.discord.loadProfile.invoke"));
      }
      return bot
        .get()
        .cache.getUserProfile({
          params: { ...client, userId: principal.discordAccount.accountId },
        })
        .pipe(
          Effect.map(({ user, workspaces }) => ({ user, guilds: workspaces })),
          Effect.mapError(mapBotDeclaredFailure("discord.loadProfile")),
        );
    };

    const loadWorkspaceChannels: ReadOnlyWorkflowDataSourceShape["loadWorkspaceChannels"] = (
      workspaceId,
    ) =>
      Effect.gen(function* () {
        const items =
          [] /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as Array<
            DiscordLoadWorkspaceChannelsSuccess[number]
          > /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
        let cursor: BotCollectionCursor | undefined;
        let pageCount = 0;
        while (pageCount < maximumWorkspaceConversationPages) {
          const currentCursor = cursor;
          const page = yield* bot.get().cache.listConversations({
            params: { ...client, workspaceId },
            query: { limit: 100, ...(Predicate.isUndefined(cursor) ? {} : { cursor }) },
          });
          pageCount += 1;
          for (const conversation of page.items) {
            if (Predicate.isUndefined(conversation.name)) continue;
            items.push({
              id: conversation.id,
              name: conversation.name,
              type: conversation.type,
              parentId: null,
              position: conversation.position ?? 0,
            });
          }
          if (Predicate.isUndefined(page.nextCursor) || page.nextCursor === currentCursor) {
            break;
          }
          cursor = page.nextCursor;
        }
        return items;
      }).pipe(Effect.mapError(mapBotDeclaredFailure("discord.loadWorkspaceChannels")));

    const loadWorkspaceRoles: ReadOnlyWorkflowDataSourceShape["loadWorkspaceRoles"] = (
      workspaceId,
    ) =>
      bot
        .get()
        .cache.listRoles({ params: { ...client, workspaceId } })
        .pipe(
          Effect.map((roles) =>
            roles.map(({ id, name, position, color, managed }) => ({
              id,
              name,
              position,
              color,
              managed,
            })),
          ),
          Effect.mapError(mapBotDeclaredFailure("discord.loadWorkspaceRoles")),
        );

    const loadWorkspaceCapabilities: ReadOnlyWorkflowDataSourceShape["loadWorkspaceCapabilities"] =
      (principal, workspaceId) =>
        authorization.workspaceCapabilities(principal, workspaceId).pipe(
          Effect.map((snapshot) => ({
            workspaceId,
            capabilities: [
              ...(snapshot.member ? (["member"] as const) : []),
              ...(snapshot.monitor ? (["monitor"] as const) : []),
              ...(snapshot.manage ? (["manage"] as const) : []),
              ...(snapshot.participant ? (["participant"] as const) : []),
              ...(snapshot.appOwner ? (["app_owner"] as const) : []),
            ],
          })),
          Effect.mapError(mapBotDeclaredFailure("authorization.loadWorkspaceCapabilities")),
        );

    const loadWorkspaceSchedules: ReadOnlyWorkflowDataSourceShape["loadWorkspaceSchedules"] = (
      workspaceId,
    ) =>
      dataProvider.loadWorkspaceSchedules(workspaceId).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("schedules.loadWorkspace rejected").pipe(
            Effect.annotateLogs({ error, workspaceId }),
          ),
        ),
        Effect.mapError(() => ({
          _tag: "ExternalOperationRejected" as const,
          operation: "schedules.loadWorkspace",
          code: "ProviderRejected",
          message: "Schedule provider rejected the read",
        })),
      );

    const loadSupportedClients: ReadOnlyWorkflowDataSourceShape["loadSupportedClients"] = (
      platform,
    ) =>
      platform === "discord"
        ? bot
            .get()
            .cache.getApplication({ params: client })
            .pipe(
              Effect.as([{ platform, clientId }]),
              Effect.mapError(mapBotDeclaredFailure("notifications.loadSupportedClients")),
            )
        : Effect.succeed([]);

    const resolveSpreadsheetId = (workspaceId: WorkspaceId) => {
      return dataProvider.resolveSpreadsheetId(workspaceId).pipe(
        Effect.mapError(
          (cause) => new ReadOnlyWorkflowDataSourceError({ operation: "sheets.snapshot", cause }),
        ),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail<SheetSnapshotDeclaredFailure>({
                _tag: "ConfigurationMissing",
                configuration: "spreadsheet",
              }),
            onSome: Effect.succeed,
          }),
        ),
      );
    };

    const resolveSnapshotSpreadsheetId = (
      workspaceId: WorkspaceId,
      candidateSpreadsheetId: typeof SpreadsheetId.Type | undefined,
      principal: EffectivePrincipal,
    ) => {
      const configurationPersistence = persistence.sheetConfiguration;
      const candidateNotBound = Effect.fail<SheetSnapshotDeclaredFailure>({
        _tag: "ConfigurationMissing",
        configuration: "spreadsheet",
      });
      // A candidate is valid only when it is the same authoritative spreadsheet bound to the workspace.
      const matchCandidate = (
        spreadsheetId: typeof SpreadsheetId.Type,
      ): SnapshotReadResult<typeof SpreadsheetId.Type> =>
        Predicate.isUndefined(candidateSpreadsheetId) // oxlint-disable-line no-nested-ternary -- inherited master site
          ? Effect.succeed(spreadsheetId)
          : spreadsheetId === candidateSpreadsheetId
            ? Effect.succeed(spreadsheetId)
            : candidateNotBound;
      const resolveAuthoritativeCandidate = () =>
        resolveSpreadsheetId(workspaceId).pipe(
          Effect.flatMap(matchCandidate),
          Effect.map((spreadsheetId) => ({ spreadsheetId, recoveredPreview: undefined })),
        );
      if (Predicate.isUndefined(configurationPersistence)) return resolveAuthoritativeCandidate();
      return configurationPersistence.getSheetConfiguration({ workspaceId }).pipe(
        Effect.mapError(
          (cause) =>
            new ReadOnlyWorkflowDataSourceError({
              operation: "sheets.snapshot",
              cause,
            }),
        ),
        Effect.flatMap(
          Option.match({
            onNone: resolveAuthoritativeCandidate,
            onSome: (row) => {
              if (Predicate.isUndefined(candidateSpreadsheetId)) {
                return resolveAuthoritativeCandidate();
              }
              if (Predicate.isNullish(row.draft)) {
                return resolveAuthoritativeCandidate();
              }
              return Schema.decodeUnknownEffect(WebSheetConfiguration)(row.draft).pipe(
                Effect.flatMap(({ spreadsheetId }) =>
                  Schema.decodeUnknownEffect(SpreadsheetId)(spreadsheetId),
                ),
                // A malformed draft must not take down the read-only preview. The active
                // authoritative binding remains the safe fallback until the draft is repaired.
                Effect.flatMap((spreadsheetId) =>
                  consent
                    .preview(
                      { workspaceId, spreadsheetId, version: row.draftVersion },
                      row.activeRevisionId,
                      principal,
                    )
                    .pipe(
                      Effect.flatMap((ok) =>
                        ok
                          ? matchCandidate(spreadsheetId).pipe(
                              Effect.map((id) => ({
                                spreadsheetId: id,
                                recoveredPreview: ok === true ? undefined : ok,
                              })),
                            )
                          : candidateNotBound,
                      ),
                    ),
                ),
                Effect.catch(() => resolveAuthoritativeCandidate()),
              );
            },
          }),
        ),
      );
    };

    const describeSheets: ReadOnlyWorkflowDataSourceShape["describeSheets"] = (input, principal) =>
      Effect.gen(function* () {
        const { workspaceId, spreadsheetId, historyRevisionId } = input;
        if (historyRevisionId !== undefined) {
          if (
            principal.kind !== "user" ||
            !spreadsheetId ||
            input.readPolicy !== "fresh" ||
            !(yield* consent.historicalBinding({ workspaceId, spreadsheetId }, historyRevisionId))
          )
            return yield* Effect.fail<SheetSnapshotDeclaredFailure>({
              _tag: "ConfigurationMissing",
              configuration: "spreadsheet",
            });
          const result = yield* snapshotProvider.describe(spreadsheetId, "fresh");
          if (result.spreadsheetId !== spreadsheetId)
            return yield* Effect.fail<SheetSnapshotDeclaredFailure>({
              _tag: "ConfigurationMissing",
              configuration: "spreadsheet",
            });
          return { ...result, workspaceId, previouslyLiveRevisionId: historyRevisionId };
        }
        const binding = yield* resolveSnapshotSpreadsheetId(workspaceId, spreadsheetId, principal);
        const result = yield* snapshotProvider.describe(
          binding.spreadsheetId,
          binding.recoveredPreview ? "fresh" : input.readPolicy,
        );
        return {
          ...result,
          workspaceId,
          recoveredPreview: binding.recoveredPreview,
          previouslyLiveRevisionId: undefined,
        };
      }).pipe(Effect.mapError(mapSnapshotFailure));

    const readSheetSnapshot: ReadOnlyWorkflowDataSourceShape["readSheetSnapshot"] = (
      input,
      principal,
    ) =>
      resolveSnapshotSpreadsheetId(input.workspaceId, input.spreadsheetId, principal).pipe(
        Effect.flatMap(({ spreadsheetId, recoveredPreview }) =>
          snapshotProvider
            .readSnapshot(
              spreadsheetId,
              input.sheetId,
              input.window,
              recoveredPreview ? "fresh" : input.readPolicy,
            )
            .pipe(
              Effect.map((result) => (recoveredPreview ? { ...result, recoveredPreview } : result)),
            ),
        ),
        Effect.map((result) => ({ ...result, workspaceId: input.workspaceId })),
        Effect.mapError(mapSnapshotFailure),
      );

    return {
      loadProfile,
      loadSupportedClients,
      loadWorkspaceCapabilities,
      loadWorkspaceChannels,
      loadWorkspaceRoles,
      loadRooms: (input) =>
        loadScheduleRooms(persistence, input, dataProvider).pipe(
          Effect.mapError((error) =>
            Schema.is(ConfigurationMissing)(error)
              ? error
              : {
                  _tag: "ExternalOperationRejected" as const,
                  operation: "schedules.loadRooms",
                  code: "ProviderRejected",
                  message: "Could not load scheduled rooms",
                },
          ),
        ),
      loadWorkspaceSchedules,
      verifyMetadata: (input, principal, invocation) =>
        consent.prepare(input, principal, invocation, () =>
          snapshotProvider.verifyMetadata(input.spreadsheetId),
        ),
      describeSheets,
      readSheetSnapshot,
    };
  }),
);
