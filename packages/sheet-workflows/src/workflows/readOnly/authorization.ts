import { orderReviewLine, reviewedOrderServer } from "sheet-bot-api/actions";
import { ConfigProvider, Context, Effect, Layer, Match, Option, Predicate, Schema } from "effect";
import { WorkflowInvocationUnauthorized } from "effect-zero-workflow/contract/transport";
import type { AnyWorkflowContract } from "effect-zero-workflow/contract";
import type { EffectivePrincipal } from "sheet-auth/identity";
import {
  BotDependencyUnavailable,
  BotTextPart,
  type MessageRef,
  type SheetBotHttpClient,
} from "sheet-bot-api";
import {
  AuthorizationLoadWorkspaceCapabilities,
  AnnouncementsDeliverUpdate,
  CalculationsRecalculateSheet,
  CheckinsOpen,
  CheckinsRespond,
  MembersKick,
  RoomOrdersNavigate,
  RoomOrdersPinTentative,
  RoomOrdersSend,
  ServicesDeliverStatus,
  SlotsOpen,
  SlotsDeliverList,
  SlotsRefreshButton,
  TeamSubmissionsDecide,
  TeamSubmissionsProcess,
  WorkspacesDeliverWelcome,
  WorkspacesFeatureFlagsSetAndDeliver,
  type SheetWorkflowAuthorizationPolicyMetadata,
  WorkspaceId,
} from "sheet-workflow-contracts";
import {
  TrustedSheetPersistence,
  type TrustedSheetPersistenceShape,
} from "sheet-zero-server/persistence";
import { config } from "@/config";
import { SheetBotCacheClient } from "@/services/sheetBotCacheClient";
import { canonicalCalculationSheetRef } from "../shared/calculationRange";
import { optionValue } from "../shared/option";

type MessageTeamSubmissionRow = Option.Option.Value<
  Effect.Success<
    ReturnType<TrustedSheetPersistenceShape["teamSubmissionState"]["getMessageTeamSubmission"]>
  >
>;

const isDecidableSubmissionFor = (
  submission: MessageTeamSubmissionRow,
  client: MessageRef["conversation"]["workspace"]["client"],
  accountId: string,
  confirmationMessageId: string,
): boolean => {
  const persistedConfirmationMessageId = optionValue(submission.confirmationMessageId);
  return (
    submission.clientPlatform === client.platform &&
    submission.clientId === client.clientId &&
    Predicate.isNull(submission.deletedAt) &&
    submission.discordAuthorId === accountId &&
    persistedConfirmationMessageId === confirmationMessageId
  );
};

interface WorkspaceCapabilitySnapshot {
  readonly member: boolean;
  readonly monitor: boolean;
  readonly manage: boolean;
  readonly participant: boolean;
  readonly appOwner: boolean;
}

export const AuthorizedSlotOpenContext = Schema.Struct({
  clientPlatform: Schema.Literal("discord"),
  clientId: Schema.String,
  messageId: Schema.String,
  workspaceId: WorkspaceId,
  conversationId: Schema.String,
  day: Schema.Number,
});
export type AuthorizedSlotOpenContext = typeof AuthorizedSlotOpenContext.Type;

export const AuthorizedCheckinRespondContext = Schema.Struct({
  clientPlatform: Schema.Literal("discord"),
  clientId: Schema.String,
  messageId: Schema.String,
  workspaceId: WorkspaceId,
  conversationId: Schema.String,
  memberId: Schema.String,
  runningConversationId: Schema.String,
  roleId: Schema.NullOr(Schema.String),
  initialMessage: Schema.Array(BotTextPart),
});
export type AuthorizedCheckinRespondContext = typeof AuthorizedCheckinRespondContext.Type;

export const AuthorizedRoomOrderCreateContext = Schema.Struct({
  clientPlatform: Schema.Literal("discord"),
  clientId: Schema.String,
  workspaceId: WorkspaceId,
  creatorAccountId: Schema.String,
});
export type AuthorizedRoomOrderCreateContext = typeof AuthorizedRoomOrderCreateContext.Type;

export const AuthorizedRoomOrderNavigateContext = Schema.Struct({
  clientPlatform: Schema.Literal("discord"),
  clientId: Schema.String,
  messageId: Schema.String,
  workspaceId: WorkspaceId,
  conversationId: Schema.String,
  previousFills: Schema.Array(Schema.String),
  fills: Schema.Array(Schema.String),
  hour: Schema.Number,
  rank: Schema.Int,
  tentative: Schema.Boolean,
  monitor: Schema.NullOr(Schema.String),
});
export type AuthorizedRoomOrderNavigateContext = typeof AuthorizedRoomOrderNavigateContext.Type;

export const AuthorizedRoomOrderSendContext = Schema.Struct({
  ...AuthorizedRoomOrderNavigateContext.fields,
  sendClaimId: Schema.NullOr(Schema.String),
  sentMessageId: Schema.NullOr(Schema.String),
  sentConversationId: Schema.NullOr(Schema.String),
  tentativeUpdateClaimId: Schema.NullOr(Schema.String),
  tentativePinClaimId: Schema.NullOr(Schema.String),
  tentativePinnedAt: Schema.NullOr(Schema.Number),
});
export type AuthorizedRoomOrderSendContext = typeof AuthorizedRoomOrderSendContext.Type;

export const AuthorizedRoomOrderPinTentativeContext = AuthorizedRoomOrderSendContext;
export type AuthorizedRoomOrderPinTentativeContext =
  typeof AuthorizedRoomOrderPinTentativeContext.Type;

type CanonicalCheckinKey = Pick<
  AuthorizedCheckinRespondContext,
  "clientPlatform" | "clientId" | "messageId" | "memberId"
>;

export const isCanonicalCheckinParticipant = (
  key: CanonicalCheckinKey,
  participant: {
    readonly clientPlatform: string;
    readonly clientId: string;
    readonly messageId: string;
    readonly memberId: string;
    readonly deletedAt: number | null;
  },
): boolean =>
  participant.clientPlatform === key.clientPlatform &&
  participant.clientId === key.clientId &&
  participant.messageId === key.messageId &&
  participant.memberId === key.memberId &&
  Predicate.isNull(participant.deletedAt);

const decodeCheckinInitialMessage = Schema.decodeUnknownOption(Schema.Array(BotTextPart));
const decodeWorkspaceId = Schema.decodeUnknownOption(WorkspaceId);

type MessageCheckinRow = Option.Option.Value<
  Effect.Success<ReturnType<TrustedSheetPersistenceShape["checkinState"]["getMessageCheckinData"]>>
>;
type MessageCheckinMemberRow = Effect.Success<
  ReturnType<TrustedSheetPersistenceShape["checkinState"]["getMessageCheckinMembers"]>
>[number];

const authorizedCheckinContext = (
  key: Pick<AuthorizedCheckinRespondContext, "clientPlatform" | "clientId" | "messageId">,
  memberId: string,
  messageCheckin: MessageCheckinRow,
  members: ReadonlyArray<MessageCheckinMemberRow>,
): Option.Option<AuthorizedCheckinRespondContext> => {
  const participant = members.find((member) => member.memberId === memberId);
  return Option.all({
    workspaceId: decodeWorkspaceId(messageCheckin.workspaceId),
    conversationId: Option.fromNullishOr(messageCheckin.conversationId),
    initialMessage: decodeCheckinInitialMessage(messageCheckin.initialMessage),
    participant: Option.fromNullishOr(participant),
  }).pipe(
    Option.filter(({ participant: canonicalParticipant }) =>
      [
        messageCheckin.clientPlatform === key.clientPlatform,
        messageCheckin.clientId === key.clientId,
        messageCheckin.messageId === key.messageId,
        messageCheckin.runningConversationId.length > 0,
        isCanonicalCheckinParticipant({ ...key, memberId }, canonicalParticipant),
      ].every(Predicate.isTruthy),
    ),
    Option.map(({ conversationId, initialMessage, workspaceId }) => ({
      ...key,
      workspaceId,
      conversationId,
      memberId,
      runningConversationId: messageCheckin.runningConversationId,
      roleId: messageCheckin.roleId,
      initialMessage,
    })),
  );
};

type MethodError<Method> = Method extends (
  ...args: infer _Args
) => Effect.Effect<infer _Success, infer Error, infer _Requirements>
  ? Error
  : never;

type WorkspaceCapabilityLookupError =
  | MethodError<SheetBotHttpClient["cache"]["getApplication"]>
  | MethodError<TrustedSheetPersistenceShape["workspaces"]["getWorkspaceMonitorRoles"]>;

type CheckinAuthorizationLookupError =
  | WorkspaceCapabilityLookupError
  | MethodError<TrustedSheetPersistenceShape["checkinState"]["getMessageCheckinData"]>;

type RoomOrderAuthorizationLookupError =
  | WorkspaceCapabilityLookupError
  | MethodError<TrustedSheetPersistenceShape["roomOrderState"]["getMessageRoomOrder"]>;

type TeamSubmissionAuthorizationLookupError =
  | WorkspaceCapabilityLookupError
  | MethodError<TrustedSheetPersistenceShape["teamSubmissionState"]["getMessageTeamSubmission"]>;

interface ReadOnlyWorkflowAuthorizationShape {
  readonly workspaceCapabilities: (
    principal: EffectivePrincipal,
    workspaceId: string,
  ) => Effect.Effect<WorkspaceCapabilitySnapshot, WorkspaceCapabilityLookupError>;
  readonly authorize: <Contract extends AnyWorkflowContract>(
    contract: Contract,
    principal: EffectivePrincipal,
    input: unknown,
  ) => Effect.Effect<
    void,
    | WorkflowInvocationUnauthorized
    | CheckinAuthorizationLookupError
    | TeamSubmissionAuthorizationLookupError
  >;
  readonly authorizeSlotOpen: (
    principal: EffectivePrincipal,
    input: unknown,
  ) => Effect.Effect<
    AuthorizedSlotOpenContext,
    WorkflowInvocationUnauthorized | WorkspaceCapabilityLookupError
  >;
  readonly authorizeCheckinRespond: (
    principal: EffectivePrincipal,
    input: unknown,
  ) => Effect.Effect<
    AuthorizedCheckinRespondContext,
    WorkflowInvocationUnauthorized | CheckinAuthorizationLookupError
  >;
  readonly authorizeRoomOrdersNavigate: (
    principal: EffectivePrincipal,
    input: unknown,
  ) => Effect.Effect<
    AuthorizedRoomOrderNavigateContext,
    WorkflowInvocationUnauthorized | RoomOrderAuthorizationLookupError
  >;
  readonly authorizeRoomOrdersSend: (
    principal: EffectivePrincipal,
    input: unknown,
  ) => Effect.Effect<
    AuthorizedRoomOrderSendContext,
    WorkflowInvocationUnauthorized | RoomOrderAuthorizationLookupError
  >;
  readonly authorizeRoomOrdersPinTentative: (
    principal: EffectivePrincipal,
    input: unknown,
  ) => Effect.Effect<
    AuthorizedRoomOrderPinTentativeContext,
    WorkflowInvocationUnauthorized | RoomOrderAuthorizationLookupError
  >;
}

export class ReadOnlyWorkflowAuthorization extends Context.Service<
  ReadOnlyWorkflowAuthorization,
  ReadOnlyWorkflowAuthorizationShape
>()("sheet-workflows/ReadOnlyWorkflowAuthorization") {
  static readonly testLayer = (service: ReadOnlyWorkflowAuthorization["Service"]) =>
    Layer.succeed(ReadOnlyWorkflowAuthorization, service);
}

const unauthorized = () =>
  new WorkflowInvocationUnauthorized({ message: "Workflow invocation is unauthorized" });

const stringFieldFromInput = (input: unknown, field: string): string | undefined =>
  Predicate.hasProperty(field)(input) && Predicate.isString(input[field])
    ? input[field]
    : undefined;

const matchesReviewedDestination = (
  input: unknown,
  workspaceId: string,
  conversationId: string,
) => {
  const content = stringFieldFromInput(input, "messageContent") ?? "";
  return (
    reviewedOrderServer(content) === undefined ||
    content.endsWith(orderReviewLine(workspaceId, conversationId))
  );
};

const installationSpreadsheetIdFromClientId = (
  clientId: string,
  serviceRule: string,
): string | undefined => {
  const prefix = `${serviceRule}:`;
  if (!clientId.startsWith(prefix)) return undefined;
  const spreadsheetId = clientId.slice(prefix.length);
  return spreadsheetId.length > 0 ? spreadsheetId : undefined;
};

export const authorizeAppsScriptInstallation = (
  principal: EffectivePrincipal,
  input: unknown,
  policy: SheetWorkflowAuthorizationPolicyMetadata,
): Effect.Effect<void, WorkflowInvocationUnauthorized> => {
  const serviceRule = policy.serviceRule;
  // Direct callers may bypass dispatcher-level policy validation, so keep these guards here too.
  if (
    !policy.requiredCapabilities.includes("service.allowed") ||
    !policy.principalKinds.includes("service") ||
    serviceRule !== "apps-script.installation"
  ) {
    return Effect.fail(unauthorized());
  }
  return Schema.decodeUnknownEffect(CalculationsRecalculateSheet.input)(input, {
    onExcessProperty: "error",
  }).pipe(
    Effect.tapError(() =>
      Effect.logWarning("Calculation workflow input failed authorization decoding").pipe(
        Effect.annotateLogs({
          contractIdentity: CalculationsRecalculateSheet.identity,
          errorCategory: "InputDecodeFailure",
        }),
      ),
    ),
    Effect.mapError(() => unauthorized()),
    Effect.flatMap(({ sheetRef, spreadsheetId }) => {
      if (Predicate.isUndefined(canonicalCalculationSheetRef(sheetRef))) {
        return Effect.fail(unauthorized());
      }
      const expectedInstallationIdentity = `${serviceRule}:${spreadsheetId}`;
      return Match.type<EffectivePrincipal>().pipe(
        Match.discriminatorsExhaustive("kind")({
          user: () => Effect.fail(unauthorized()),
          service: ({ oauthClientId, serviceId }) => {
            // The identity resolver derives oauthClientId from the verified token client_id.
            // Bind that installation claim to the request spreadsheet before checking the
            // copied service identity fields.
            const tokenSpreadsheetId = installationSpreadsheetIdFromClientId(
              oauthClientId,
              serviceRule,
            );
            return tokenSpreadsheetId === spreadsheetId &&
              serviceId === expectedInstallationIdentity &&
              oauthClientId === expectedInstallationIdentity
              ? Effect.void
              : Effect.fail(unauthorized());
          },
        }),
      )(principal);
    }),
  );
};

const hasManageWorkspace = (permissions: string): boolean =>
  Option.liftThrowable((value: string) => BigInt(value))(permissions).pipe(
    Option.exists((value) => value >= 0n && (value & 32n) === 32n),
  );

const noWorkspaceCapabilities = (): WorkspaceCapabilitySnapshot => ({
  member: false,
  monitor: false,
  manage: false,
  participant: false,
  appOwner: false,
});

const hasRequiredCapabilities = (
  requiredCapabilities: SheetWorkflowAuthorizationPolicyMetadata["requiredCapabilities"],
  capabilities: WorkspaceCapabilitySnapshot,
): boolean =>
  requiredCapabilities.every((required) =>
    Match.value(required).pipe(
      Match.when("workspace.member", () => capabilities.member),
      Match.when("workspace.monitor", () => capabilities.monitor),
      Match.when("workspace.manage", () => capabilities.manage),
      Match.when("workspace.participant", () => capabilities.participant),
      Match.when("application.owner", () => capabilities.appOwner),
      Match.when("self", () => false),
      Match.when("service.allowed", () => false),
      Match.exhaustive,
    ),
  );

const hasAnyRequiredCapability = (
  requiredAnyCapabilities: SheetWorkflowAuthorizationPolicyMetadata["requiredAnyCapabilities"],
  capabilities: WorkspaceCapabilitySnapshot,
): boolean =>
  Predicate.isUndefined(requiredAnyCapabilities) ||
  requiredAnyCapabilities.some((required) =>
    Match.value(required).pipe(
      Match.when("workspace.member", () => capabilities.member),
      Match.when("workspace.monitor", () => capabilities.monitor),
      Match.when("workspace.manage", () => capabilities.manage),
      Match.when("workspace.participant", () => capabilities.participant),
      Match.when("application.owner", () => capabilities.appOwner),
      Match.when("self", () => false),
      Match.when("service.allowed", () => false),
      Match.exhaustive,
    ),
  );

const hasRequiredCapabilityPolicy = (
  policy: SheetWorkflowAuthorizationPolicyMetadata,
  capabilities: WorkspaceCapabilitySnapshot,
): boolean =>
  hasRequiredCapabilities(policy.requiredCapabilities, capabilities) &&
  hasAnyRequiredCapability(policy.requiredAnyCapabilities, capabilities);

type AuthorizationPolicyExpectation = {
  readonly principalKinds: ReadonlyArray<
    SheetWorkflowAuthorizationPolicyMetadata["principalKinds"][number]
  >;
  readonly requiredCapabilities: ReadonlyArray<
    SheetWorkflowAuthorizationPolicyMetadata["requiredCapabilities"][number]
  >;
  readonly resource: SheetWorkflowAuthorizationPolicyMetadata["resource"];
  // Require the expected field so an omitted policy field fails closed.
  readonly resourceField: string;
  readonly serviceRule?: string;
  readonly userRule?: SheetWorkflowAuthorizationPolicyMetadata["userRule"];
};

const hasSamePolicyValues = <Value>(
  actual: ReadonlyArray<Value>,
  expected: ReadonlyArray<Value>,
): boolean => {
  const actualSet = new Set(actual);
  if (actualSet.size !== actual.length) return false;
  const expectedSet = new Set(expected);
  if (expectedSet.size !== expected.length) return false;
  if (actualSet.size !== expectedSet.size) return false;
  return [...expectedSet].every((value) => actualSet.has(value));
};

const hasSamePolicyFields = (
  policy: SheetWorkflowAuthorizationPolicyMetadata,
  expected: AuthorizationPolicyExpectation,
): boolean =>
  [
    policy.resource === expected.resource,
    policy.resourceField === expected.resourceField,
    policy.serviceRule === expected.serviceRule,
    policy.userRule === expected.userRule,
  ].every(Predicate.isTruthy);

const policyMatches = (
  policy: SheetWorkflowAuthorizationPolicyMetadata,
  expected: AuthorizationPolicyExpectation,
): boolean => {
  return [
    hasSamePolicyValues(policy.principalKinds, expected.principalKinds),
    hasSamePolicyValues(policy.requiredCapabilities, expected.requiredCapabilities),
    hasSamePolicyFields(policy, expected),
  ].every(Predicate.isTruthy);
};

const authorizeTargetUser = (
  principal: EffectivePrincipal,
  input: unknown,
  policy: SheetWorkflowAuthorizationPolicyMetadata,
  workspaceId: string,
  workspaceCapabilities: ReadOnlyWorkflowAuthorizationShape["workspaceCapabilities"],
) => {
  const targetUserId = stringFieldFromInput(input, policy.targetUserField ?? "targetUserId");
  if (Predicate.isUndefined(targetUserId)) return Effect.fail(unauthorized());
  return Match.type<EffectivePrincipal>().pipe(
    Match.discriminatorsExhaustive("kind")({
      service: () => Effect.fail(unauthorized()),
      user: (userPrincipal) =>
        userPrincipal.discordAccount?.accountId === targetUserId
          ? Effect.void
          : workspaceCapabilities(userPrincipal, workspaceId).pipe(
              Effect.filterOrFail(({ appOwner, monitor }) => appOwner || monitor, unauthorized),
              Effect.asVoid,
            ),
    }),
  )(principal);
};

const isForbiddenEmptyWorkspacePolicy = (
  contractIdentity: string,
  policy: SheetWorkflowAuthorizationPolicyMetadata,
): boolean =>
  policy.resource === "workspace" &&
  policy.requiredCapabilities.length === 0 &&
  (Predicate.isUndefined(policy.requiredAnyCapabilities) ||
    policy.requiredAnyCapabilities.length === 0) &&
  Predicate.isUndefined(policy.userRule) &&
  contractIdentity !== AuthorizationLoadWorkspaceCapabilities.identity;

export const readOnlyWorkflowAuthorizationLayer = Layer.effect(
  ReadOnlyWorkflowAuthorization,
  Effect.gen(function* () {
    const configProvider = yield* ConfigProvider.ConfigProvider;
    const bot = yield* SheetBotCacheClient;
    const persistence = yield* TrustedSheetPersistence;
    const {
      clientId,
      gatewayServiceId,
      gatewayOAuthClientId,
      autoRoleCleanupServiceId,
      autoRoleCleanupOAuthClientId,
    } = yield* Effect.all({
      clientId: config.sheetBotClientId,
      gatewayServiceId: config.sheetBotGatewayServiceId,
      gatewayOAuthClientId: config.sheetBotGatewayOAuthClientId,
      autoRoleCleanupServiceId: config.sheetAutoRoleCleanupServiceId,
      autoRoleCleanupOAuthClientId: config.sheetAuthOAuthClientId,
    });
    const autoCheckinIdentity = Effect.all({
      serviceId: config.sheetAutoCheckinServiceId,
      oauthClientId: config.sheetAutoCheckinOAuthClientId,
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, configProvider));
    const client = { platform: "discord", clientId } as const;
    const isConfiguredMessageRef = (message: MessageRef): boolean =>
      message.conversation.workspace.client.platform === client.platform &&
      message.conversation.workspace.client.clientId === client.clientId &&
      message.conversation.workspace.workspaceId.length > 0 &&
      message.conversation.conversationId.length > 0 &&
      message.messageId.length > 0;
    const isConfiguredGatewayService = (servicePrincipal: {
      readonly serviceId: string;
      readonly oauthClientId: string;
    }): boolean =>
      servicePrincipal.serviceId === gatewayServiceId &&
      servicePrincipal.oauthClientId === gatewayOAuthClientId;

    const workspaceCapabilities: ReadOnlyWorkflowAuthorizationShape["workspaceCapabilities"] = (
      principal,
      workspaceId,
    ) =>
      Match.type<EffectivePrincipal>().pipe(
        Match.discriminatorsExhaustive("kind")({
          service: () => Effect.succeed(noWorkspaceCapabilities()),
          user: ({ discordAccount }) => {
            if (Predicate.isUndefined(discordAccount)) {
              return Effect.succeed(noWorkspaceCapabilities());
            }
            const params = { ...client, workspaceId };
            return Effect.all(
              {
                application: bot.get().cache.getApplication({ params: client }),
                member: bot
                  .get()
                  .cache.getMember({ params: { ...params, userId: discordAccount.accountId } })
                  .pipe(
                    Effect.map(Option.some),
                    Effect.catchTag("BotResourceNotFound", () => Effect.succeedNone),
                  ),
              },
              { concurrency: "unbounded" },
            ).pipe(
              Effect.flatMap(({ application, member }) => {
                const appOwner = application.ownerId === discordAccount.accountId;
                return Option.match(member, {
                  onNone: () => Effect.succeed({ ...noWorkspaceCapabilities(), appOwner }),
                  onSome: (workspaceMember) =>
                    Effect.all(
                      {
                        roles: bot.get().cache.listRoles({ params }),
                        workspace: bot.get().cache.getWorkspace({ params }),
                        monitorRoles: persistence.workspaces.getWorkspaceMonitorRoles({
                          workspaceId,
                        }),
                      },
                      { concurrency: "unbounded" },
                    ).pipe(
                      Effect.map(({ monitorRoles, roles, workspace }) => {
                        const memberRoleIds = new Set(workspaceMember.roleIds);
                        const monitorRoleIds = new Set(monitorRoles.map(({ roleId }) => roleId));
                        return {
                          member: true,
                          monitor: workspaceMember.roleIds.some((roleId) =>
                            monitorRoleIds.has(roleId),
                          ),
                          manage:
                            workspace.ownerId === discordAccount.accountId ||
                            roles.some(
                              (role) =>
                                memberRoleIds.has(role.id) && hasManageWorkspace(role.permissions),
                            ),
                          participant: false,
                          appOwner,
                        };
                      }),
                    ),
                });
              }),
            );
          },
        }),
      )(principal);

    const authorizeSlotOpen: ReadOnlyWorkflowAuthorizationShape["authorizeSlotOpen"] = (
      principal,
      input,
    ) => {
      const policy = SlotsOpen.authorizationPolicy;
      const messageId = stringFieldFromInput(input, policy.resourceField ?? "messageId");
      if (
        !policy.principalKinds.includes(principal.kind) ||
        principal.kind !== "user" ||
        Predicate.isUndefined(principal.discordAccount) ||
        Predicate.isUndefined(messageId)
      ) {
        return Effect.fail(unauthorized());
      }
      return persistence.slotState
        .getMessageSlotData({
          clientPlatform: client.platform,
          clientId: client.clientId,
          messageId,
        })
        .pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.fail(unauthorized()),
              onSome: (messageSlot) => {
                if (
                  messageSlot.clientPlatform !== client.platform ||
                  messageSlot.clientId !== client.clientId ||
                  messageSlot.messageId !== messageId
                ) {
                  return Effect.fail(unauthorized());
                }
                const workspaceId = Option.getOrUndefined(
                  Schema.decodeUnknownOption(WorkspaceId)(messageSlot.workspaceId),
                );
                if (Predicate.isUndefined(workspaceId)) return Effect.fail(unauthorized());
                return workspaceCapabilities(principal, workspaceId).pipe(
                  Effect.filterOrFail(({ member }) => member, unauthorized),
                  Effect.as({
                    clientPlatform: client.platform,
                    clientId: client.clientId,
                    messageId,
                    workspaceId,
                    conversationId: messageSlot.conversationId,
                    day: messageSlot.day,
                  }),
                );
              },
            }),
          ),
        );
    };

    const authorizeCheckinRespond: ReadOnlyWorkflowAuthorizationShape["authorizeCheckinRespond"] = (
      principal,
      input,
    ) => {
      const policy = CheckinsRespond.authorizationPolicy;
      const messageId = stringFieldFromInput(input, policy.resourceField ?? "messageId");
      if (
        !policy.principalKinds.includes(principal.kind) ||
        principal.kind !== "user" ||
        Predicate.isUndefined(principal.discordAccount) ||
        Predicate.isUndefined(messageId)
      ) {
        return Effect.fail(unauthorized());
      }
      const memberId = principal.discordAccount.accountId;
      const key = {
        clientPlatform: client.platform,
        clientId: client.clientId,
        messageId,
      } as const;
      return Effect.all(
        {
          checkin: persistence.checkinState.getMessageCheckinData(key),
          members: persistence.checkinState.getMessageCheckinMembers(key),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.flatMap(({ checkin, members }) =>
          Option.match(checkin, {
            onNone: () => Effect.fail(unauthorized()),
            onSome: (messageCheckin) =>
              authorizedCheckinContext(key, memberId, messageCheckin, members).pipe(
                Option.match({
                  onNone: () => Effect.fail(unauthorized()),
                  onSome: (authorized) =>
                    workspaceCapabilities(principal, authorized.workspaceId).pipe(
                      Effect.filterOrFail(({ member }) => member, unauthorized),
                      Effect.as(authorized),
                    ),
                }),
              ),
          }),
        ),
      );
    };

    const nonEmptyInputString = (value: string | undefined): value is string =>
      Predicate.isString(value) && value.trim().length > 0;

    const authorizeCheckinsOpen = (principal: EffectivePrincipal, input: unknown) => {
      const policy = CheckinsOpen.authorizationPolicy;
      if (!policy.principalKinds.includes(principal.kind)) return Effect.fail(unauthorized());
      return Schema.decodeUnknownEffect(CheckinsOpen.input)(input, {
        onExcessProperty: "error",
      }).pipe(
        Effect.tapError(() =>
          Effect.logWarning("Check-in open workflow input failed authorization decoding").pipe(
            Effect.annotateLogs({
              contractIdentity: CheckinsOpen.identity,
              errorCategory: "InputDecodeFailure",
            }),
          ),
        ),
        Effect.mapError(() => unauthorized()),
        Effect.flatMap((decoded) =>
          Match.type<EffectivePrincipal>().pipe(
            Match.discriminatorsExhaustive("kind")({
              user: (userPrincipal) => {
                const hasConversationId = Predicate.isNotUndefined(decoded.conversationId);
                const hasConversationName = nonEmptyInputString(decoded.conversationName);
                const hasResponseReference = Predicate.isNotUndefined(decoded.responseReference);
                const hasDiscordAccount = Predicate.isNotUndefined(userPrincipal.discordAccount);
                return hasResponseReference &&
                  hasConversationId !== hasConversationName &&
                  hasDiscordAccount
                  ? workspaceCapabilities(principal, decoded.workspaceId).pipe(
                      Effect.filterOrFail(
                        (capabilities) =>
                          hasRequiredCapabilities(policy.requiredCapabilities, capabilities),
                        unauthorized,
                      ),
                      Effect.asVoid,
                    )
                  : Effect.fail(unauthorized());
              },
              service: (servicePrincipal) => {
                const hasConversationName = nonEmptyInputString(decoded.conversationName);
                const hasResponseReference = Predicate.isNotUndefined(decoded.responseReference);
                const isServiceInput =
                  hasConversationName &&
                  Predicate.isUndefined(decoded.conversationId) &&
                  !hasResponseReference &&
                  Predicate.isUndefined(decoded.template);
                return isServiceInput && policy.serviceRule === "auto-checkin"
                  ? autoCheckinIdentity.pipe(
                      Effect.tapError(() =>
                        Effect.logWarning("Check-in auto-checkin identity lookup failed").pipe(
                          Effect.annotateLogs({
                            contractIdentity: CheckinsOpen.identity,
                            errorCategory: "ConfigurationLookupFailure",
                          }),
                        ),
                      ),
                      Effect.filterOrFail(
                        ({ oauthClientId, serviceId }) =>
                          servicePrincipal.serviceId === serviceId &&
                          servicePrincipal.oauthClientId === oauthClientId,
                        unauthorized,
                      ),
                      Effect.asVoid,
                      Effect.catch(() => Effect.fail(unauthorized())),
                    )
                  : Effect.fail(unauthorized());
              },
            }),
          )(principal),
        ),
      );
    };

    const authorizeRoomOrder = (
      principal: EffectivePrincipal,
      input: unknown,
      policy: SheetWorkflowAuthorizationPolicyMetadata,
    ) => {
      const messageId = stringFieldFromInput(input, policy.resourceField ?? "messageId");
      if (
        !policy.principalKinds.includes(principal.kind) ||
        principal.kind !== "user" ||
        Predicate.isUndefined(principal.discordAccount) ||
        Predicate.isUndefined(messageId)
      ) {
        return Effect.fail(unauthorized());
      }
      const key = {
        clientPlatform: client.platform,
        clientId: client.clientId,
        messageId,
      } as const;
      return persistence.roomOrderState.getMessageRoomOrder(key).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(unauthorized()),
            onSome: (roomOrder) => {
              if (
                roomOrder.clientPlatform !== key.clientPlatform ||
                roomOrder.clientId !== key.clientId ||
                roomOrder.messageId !== key.messageId ||
                Predicate.isNotNull(roomOrder.deletedAt) ||
                Predicate.isNull(roomOrder.workspaceId) ||
                Predicate.isNull(roomOrder.conversationId)
              ) {
                return Effect.fail(unauthorized());
              }
              const workspaceId = Option.getOrUndefined(
                Schema.decodeUnknownOption(WorkspaceId)(roomOrder.workspaceId),
              );
              if (Predicate.isUndefined(workspaceId)) return Effect.fail(unauthorized());
              if (!matchesReviewedDestination(input, workspaceId, roomOrder.conversationId))
                return Effect.fail(unauthorized());
              const authorized = {
                ...key,
                workspaceId,
                conversationId: roomOrder.conversationId,
                roomOrder,
              };
              return workspaceCapabilities(principal, workspaceId).pipe(
                Effect.filterOrFail(
                  (capabilities) =>
                    hasRequiredCapabilities(policy.requiredCapabilities, capabilities),
                  unauthorized,
                ),
                Effect.as(authorized),
              );
            },
          }),
        ),
      );
    };

    const roomOrderNavigateFields = (
      roomOrder: Pick<
        AuthorizedRoomOrderNavigateContext,
        "previousFills" | "fills" | "hour" | "rank" | "tentative" | "monitor"
      >,
    ) => ({
      previousFills: roomOrder.previousFills,
      fills: roomOrder.fills,
      hour: roomOrder.hour,
      rank: roomOrder.rank,
      tentative: roomOrder.tentative,
      monitor: roomOrder.monitor,
    });

    const authorizeRoomOrdersNavigate: ReadOnlyWorkflowAuthorizationShape["authorizeRoomOrdersNavigate"] =
      (principal, input) =>
        authorizeRoomOrder(principal, input, RoomOrdersNavigate.authorizationPolicy).pipe(
          Effect.map(({ roomOrder, ...authorized }) => ({
            ...authorized,
            ...roomOrderNavigateFields(roomOrder),
          })),
        );

    const authorizeRoomOrderSendShape = (
      principal: EffectivePrincipal,
      input: unknown,
      policy: SheetWorkflowAuthorizationPolicyMetadata,
    ) =>
      authorizeRoomOrder(principal, input, policy).pipe(
        Effect.filterOrFail(
          ({ roomOrder }) =>
            Predicate.isNull(roomOrder.sentMessageId) ===
            Predicate.isNull(roomOrder.sentConversationId),
          unauthorized,
        ),
        Effect.map(({ roomOrder, ...authorized }) => ({
          ...authorized,
          ...roomOrderNavigateFields(roomOrder),
          sendClaimId: roomOrder.sendClaimId,
          sentMessageId: roomOrder.sentMessageId,
          sentConversationId: roomOrder.sentConversationId,
          tentativeUpdateClaimId: roomOrder.tentativeUpdateClaimId,
          tentativePinClaimId: roomOrder.tentativePinClaimId,
          tentativePinnedAt: roomOrder.tentativePinnedAt,
        })),
      );

    const authorizeRoomOrdersSend: ReadOnlyWorkflowAuthorizationShape["authorizeRoomOrdersSend"] = (
      principal,
      input,
    ) => authorizeRoomOrderSendShape(principal, input, RoomOrdersSend.authorizationPolicy);

    const authorizeRoomOrdersPinTentative: ReadOnlyWorkflowAuthorizationShape["authorizeRoomOrdersPinTentative"] =
      (principal, input) =>
        authorizeRoomOrderSendShape(principal, input, RoomOrdersPinTentative.authorizationPolicy);

    const authorizeApplicationOwner = (principal: EffectivePrincipal) =>
      Match.type<EffectivePrincipal>().pipe(
        Match.discriminatorsExhaustive("kind")({
          service: () => Effect.fail(unauthorized()),
          user: ({ discordAccount }) =>
            Predicate.isUndefined(discordAccount)
              ? Effect.fail(unauthorized())
              : bot
                  .get()
                  .cache.getApplication({ params: client })
                  .pipe(
                    Effect.timeout("30 seconds"),
                    Effect.catchTag("BotResourceNotFound", () => Effect.fail(unauthorized())),
                    Effect.catchTag("TimeoutError", () =>
                      Effect.fail(
                        new BotDependencyUnavailable({
                          message: "Bot application cache lookup timed out",
                        }),
                      ),
                    ),
                    Effect.filterOrFail(
                      ({ ownerId }) => ownerId === discordAccount.accountId,
                      unauthorized,
                    ),
                    Effect.asVoid,
                  ),
        }),
      )(principal);

    const authorizeConfiguredSheetBotGateway = (
      principal: EffectivePrincipal,
      input: unknown,
      policy: SheetWorkflowAuthorizationPolicyMetadata,
    ) => {
      const workspaceId = stringFieldFromInput(input, policy.resourceField ?? "workspaceId");
      if (policy.serviceRule !== "sheet-bot.gateway" || Predicate.isUndefined(workspaceId)) {
        return Effect.fail(unauthorized());
      }
      return Match.type<EffectivePrincipal>().pipe(
        Match.discriminatorsExhaustive("kind")({
          user: () => Effect.fail(unauthorized()),
          service: (servicePrincipal) =>
            isConfiguredGatewayService(servicePrincipal)
              ? Effect.void
              : Effect.fail(unauthorized()),
        }),
      )(principal);
    };

    // fallow-ignore-next-line complexity
    const authorizeTeamSubmissionsProcess = (principal: EffectivePrincipal, input: unknown) =>
      // fallow-ignore-next-line complexity
      Schema.decodeUnknownEffect(TeamSubmissionsProcess.input)(input, {
        onExcessProperty: "error",
      }).pipe(
        Effect.tapError(() =>
          Effect.logWarning("Team-submission process input failed authorization decoding").pipe(
            Effect.annotateLogs({
              contractIdentity: TeamSubmissionsProcess.identity,
              errorCategory: "InputDecodeFailure",
            }),
          ),
        ),
        Effect.mapError(() => unauthorized()),
        // fallow-ignore-next-line complexity
        Effect.flatMap((decoded) => {
          const source = decoded.sourceMessage;
          if (!isConfiguredMessageRef(source)) return Effect.fail(unauthorized());
          if (
            !policyMatches(TeamSubmissionsProcess.authorizationPolicy, {
              principalKinds: ["service"],
              requiredCapabilities: ["service.allowed"],
              resource: "submission",
              resourceField: "sourceMessage",
              serviceRule: "sheet-bot.gateway",
            })
          ) {
            return Effect.fail(unauthorized());
          }
          return Match.type<EffectivePrincipal>().pipe(
            Match.discriminatorsExhaustive("kind")({
              user: () => Effect.fail(unauthorized()),
              service: (servicePrincipal) =>
                isConfiguredGatewayService(servicePrincipal)
                  ? Effect.void
                  : Effect.fail(unauthorized()),
            }),
          )(principal);
        }),
      );

    // fallow-ignore-next-line complexity
    const authorizeTeamSubmissionsDecide = (principal: EffectivePrincipal, input: unknown) =>
      // fallow-ignore-next-line complexity
      Schema.decodeUnknownEffect(TeamSubmissionsDecide.input)(input, {
        onExcessProperty: "error",
      }).pipe(
        Effect.tapError(() =>
          Effect.logWarning("Team-submission decision input failed authorization decoding").pipe(
            Effect.annotateLogs({
              contractIdentity: TeamSubmissionsDecide.identity,
              errorCategory: "InputDecodeFailure",
            }),
          ),
        ),
        Effect.mapError(() => unauthorized()),
        // fallow-ignore-next-line complexity
        Effect.flatMap((decoded) => {
          const source = decoded.sourceMessage;
          const confirmation = decoded.confirmationMessage;
          if (
            !policyMatches(TeamSubmissionsDecide.authorizationPolicy, {
              principalKinds: ["user"],
              requiredCapabilities: ["workspace.participant"],
              resource: "submission",
              resourceField: "sourceMessage",
            }) ||
            !isConfiguredMessageRef(source) ||
            !isConfiguredMessageRef(confirmation) ||
            confirmation.conversation.workspace.workspaceId !==
              source.conversation.workspace.workspaceId ||
            confirmation.conversation.conversationId !== source.conversation.conversationId
          ) {
            return Effect.fail(unauthorized());
          }
          // The persisted submission author represents workspace.participant here; the owner
          // match below is paired with current workspace membership for this workflow.
          return Match.type<EffectivePrincipal>().pipe(
            Match.discriminatorsExhaustive("kind")({
              service: () => Effect.fail(unauthorized()),
              user: (userPrincipal) => {
                const accountId = userPrincipal.discordAccount?.accountId;
                if (Predicate.isUndefined(accountId)) return Effect.fail(unauthorized());
                return persistence.teamSubmissionState
                  .getMessageTeamSubmission({
                    workspaceId: source.conversation.workspace.workspaceId,
                    conversationId: source.conversation.conversationId,
                    messageId: source.messageId,
                  })
                  .pipe(
                    Effect.flatMap(
                      Option.match({
                        onNone: () => Effect.fail(unauthorized()),
                        onSome: (submission) => {
                          if (
                            !isDecidableSubmissionFor(
                              submission,
                              client,
                              accountId,
                              decoded.confirmationMessage.messageId,
                            )
                          ) {
                            return Effect.fail(unauthorized());
                          }
                          return workspaceCapabilities(
                            principal,
                            source.conversation.workspace.workspaceId,
                          ).pipe(
                            // Membership is checked here because participation is established by
                            // the persisted source-message ownership check above. hasRequiredCapabilities
                            // cannot express this because workspaceCapabilities intentionally returns
                            // participant: false.
                            Effect.filterOrFail(({ member }) => member, unauthorized),
                            Effect.asVoid,
                          );
                        },
                      }),
                    ),
                  );
              },
            }),
          )(principal);
        }),
      );

    const authorizeSheetBotGateway = (
      principal: EffectivePrincipal,
      input: unknown,
      policy: SheetWorkflowAuthorizationPolicyMetadata,
    ) =>
      policy.requiredCapabilities.includes("service.allowed")
        ? authorizeConfiguredSheetBotGateway(principal, input, policy)
        : Effect.fail(unauthorized());

    const authorizeWorkspaceFeatureFlag = (
      principal: EffectivePrincipal,
      input: unknown,
      policy: SheetWorkflowAuthorizationPolicyMetadata,
    ) => {
      const workspaceId = stringFieldFromInput(input, policy.resourceField ?? "workspaceId");
      if (Predicate.isUndefined(workspaceId)) return Effect.fail(unauthorized());
      return Match.type<EffectivePrincipal>().pipe(
        Match.discriminatorsExhaustive("kind")({
          service: () => authorizeConfiguredSheetBotGateway(principal, input, policy),
          user: () =>
            workspaceCapabilities(principal, workspaceId).pipe(
              Effect.filterOrFail(
                (capabilities) => hasRequiredCapabilityPolicy(policy, capabilities),
                unauthorized,
              ),
              Effect.asVoid,
            ),
        }),
      )(principal);
    };

    const authorizeMemberKick = (
      principal: EffectivePrincipal,
      input: unknown,
      policy: SheetWorkflowAuthorizationPolicyMetadata,
    ) => {
      const workspaceId = stringFieldFromInput(input, policy.resourceField ?? "workspaceId");
      if (policy.serviceRule !== "auto-role-cleanup" || Predicate.isUndefined(workspaceId)) {
        return Effect.fail(unauthorized());
      }
      return Match.type<EffectivePrincipal>().pipe(
        Match.discriminatorsExhaustive("kind")({
          service: (servicePrincipal) =>
            servicePrincipal.serviceId === autoRoleCleanupServiceId &&
            servicePrincipal.oauthClientId === autoRoleCleanupOAuthClientId
              ? Effect.void
              : Effect.fail(unauthorized()),
          user: () =>
            workspaceCapabilities(principal, workspaceId).pipe(
              Effect.filterOrFail(({ monitor }) => monitor, unauthorized),
              Effect.asVoid,
            ),
        }),
      )(principal);
    };

    // fallow-ignore-next-line complexity
    const authorize: ReadOnlyWorkflowAuthorizationShape["authorize"] = (
      contract,
      principal,
      input,
    ) => {
      const policy =
        contract.authorizationPolicy /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as SheetWorkflowAuthorizationPolicyMetadata /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const principalAllowed = policy.principalKinds.includes(principal.kind);
      if (!principalAllowed) return Effect.fail(unauthorized());
      if (contract.identity === SlotsOpen.identity) {
        return authorizeSlotOpen(principal, input).pipe(Effect.asVoid);
      }
      if (contract.identity === SlotsRefreshButton.identity) {
        return authorizeSheetBotGateway(principal, input, policy);
      }
      if (contract.identity === CheckinsRespond.identity) {
        return authorizeCheckinRespond(principal, input).pipe(Effect.asVoid);
      }
      if (contract.identity === CheckinsOpen.identity) {
        return authorizeCheckinsOpen(principal, input);
      }
      if (contract.identity === TeamSubmissionsProcess.identity) {
        return authorizeTeamSubmissionsProcess(principal, input);
      }
      if (contract.identity === TeamSubmissionsDecide.identity) {
        return authorizeTeamSubmissionsDecide(principal, input);
      }
      if (contract.identity === RoomOrdersNavigate.identity) {
        return authorizeRoomOrdersNavigate(principal, input).pipe(Effect.asVoid);
      }
      if (contract.identity === RoomOrdersSend.identity) {
        return authorizeRoomOrdersSend(principal, input).pipe(Effect.asVoid);
      }
      if (contract.identity === RoomOrdersPinTentative.identity) {
        return authorizeRoomOrdersPinTentative(principal, input).pipe(Effect.asVoid);
      }
      if (contract.identity === ServicesDeliverStatus.identity) {
        return authorizeApplicationOwner(principal);
      }
      if (contract.identity === MembersKick.identity) {
        return authorizeMemberKick(principal, input, policy);
      }
      if (contract.identity === WorkspacesDeliverWelcome.identity) {
        return authorizeSheetBotGateway(principal, input, policy);
      }
      if (contract.identity === AnnouncementsDeliverUpdate.identity) {
        return authorizeSheetBotGateway(principal, input, policy);
      }
      if (contract.identity === WorkspacesFeatureFlagsSetAndDeliver.identity) {
        return authorizeWorkspaceFeatureFlag(principal, input, policy);
      }
      if (contract.identity === CalculationsRecalculateSheet.identity) {
        return authorizeAppsScriptInstallation(principal, input, policy);
      }
      if (isForbiddenEmptyWorkspacePolicy(contract.identity, policy)) {
        return Effect.fail(unauthorized());
      }
      if (policy.resource === "self") {
        return Match.type<EffectivePrincipal>().pipe(
          Match.discriminatorsExhaustive("kind")({
            service: () => Effect.fail(unauthorized()),
            user: ({ discordAccount }) =>
              Predicate.isNotUndefined(discordAccount) ? Effect.void : Effect.fail(unauthorized()),
          }),
        )(principal);
      }
      if (policy.resource !== "workspace") return Effect.fail(unauthorized());
      const workspaceId = stringFieldFromInput(input, policy.resourceField ?? "workspaceId");
      if (Predicate.isUndefined(workspaceId)) return Effect.fail(unauthorized());
      return Match.value(policy.userRule).pipe(
        Match.when("target-user-or-workspace-monitor-or-application-owner", () =>
          authorizeTargetUser(principal, input, policy, workspaceId, workspaceCapabilities),
        ),
        Match.when(Predicate.isUndefined, () =>
          workspaceCapabilities(principal, workspaceId).pipe(
            Effect.filterOrFail(
              (capabilities) =>
                hasRequiredCapabilityPolicy(policy, capabilities) &&
                (contract.identity !== SlotsDeliverList.identity ||
                  stringFieldFromInput(input, "messageType") === "ephemeral" ||
                  capabilities.monitor),
              unauthorized,
            ),
            Effect.asVoid,
          ),
        ),
        Match.exhaustive,
      );
    };
    return {
      authorize,
      authorizeCheckinRespond,
      authorizeRoomOrdersNavigate,
      authorizeRoomOrdersPinTentative,
      authorizeRoomOrdersSend,
      authorizeSlotOpen,
      workspaceCapabilities,
    };
  }),
);
