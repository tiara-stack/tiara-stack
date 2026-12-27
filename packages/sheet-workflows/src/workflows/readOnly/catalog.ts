import {
  AuthorizationLoadWorkspaceCapabilities,
  DiscordLoadProfile,
  DiscordLoadWorkspaceChannels,
  DiscordLoadWorkspaceRoles,
  NotificationsLoadSupportedClients,
  SchedulesLoadRooms,
  SchedulesLoadWorkspace,
  SheetsVerifyMetadata,
  SheetsDescribe,
  SheetsReadSnapshot,
} from "sheet-workflow-contracts";

export const ReadOnlySheetWorkflowContracts = Object.freeze([
  DiscordLoadProfile,
  DiscordLoadWorkspaceChannels,
  DiscordLoadWorkspaceRoles,
  AuthorizationLoadWorkspaceCapabilities,
  SheetsVerifyMetadata,
  SheetsDescribe,
  SheetsReadSnapshot,
  SchedulesLoadRooms,
  SchedulesLoadWorkspace,
  NotificationsLoadSupportedClients,
] as const);

export const readOnlySheetWorkflowDefinitionVersion = "1";
