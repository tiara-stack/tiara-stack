import { Predicate, Schema } from "effect";
import {
  conversationRefFrom,
  workspaceRefFrom,
  type BotOutboundMessage,
  type BotText,
  type BotTextPart,
  type ConversationRef,
  type ClientRef,
} from "sheet-bot-api";

export const RoomAssignment = Schema.Struct({
  moveInvocationId: Schema.optional(Schema.NullOr(Schema.String)),
  conversationId: Schema.String,
  name: Schema.NullOr(Schema.String),
  running: Schema.NullOr(Schema.Boolean),
  roleId: Schema.NullOr(Schema.String),
  checkinConversationId: Schema.NullOr(Schema.String),
});
export type RoomAssignment = typeof RoomAssignment.Type;

export const sameRoomSettings = (actual: RoomAssignment, expected: RoomAssignment) =>
  actual.name === expected.name &&
  actual.running === expected.running &&
  actual.roleId === expected.roleId &&
  actual.checkinConversationId === expected.checkinConversationId;

// Settings can repeat after a room moves away and back. Include the selected generation.
export const matchesRoomSnapshot = (actual: RoomAssignment, expected: RoomAssignment) =>
  actual.conversationId === expected.conversationId &&
  (actual.moveInvocationId ?? null) === (expected.moveInvocationId ?? null) &&
  sameRoomSettings(actual, expected);

export const clearsRoomSettings = (patch: {
  readonly running?: boolean | null | undefined;
  readonly roleId?: string | null | undefined;
  readonly checkinConversationId?: string | null | undefined;
}) =>
  patch.running !== true &&
  !Predicate.isString(patch.roleId) &&
  !Predicate.isString(patch.checkinConversationId) &&
  (patch.running === false || patch.roleId === null || patch.checkinConversationId === null);

// Discord allows 1,024 UTF-16 units in an embed field, including the two code delimiters.
export const maximumRoomNameLength = 1024 - 2;
const escapeRoomName = (name: string) => name.replaceAll("`", "\\`");
export const fitsRoomName = (name: string) =>
  name.length <= maximumRoomNameLength && escapeRoomName(name).length <= maximumRoomNameLength;

const displayRoomName = (name: string | null): BotText => {
  if (!name?.trim()) return "Unnamed room";
  if (fitsRoomName(name)) return [{ type: "inlineCode", text: escapeRoomName(name) }];
  // Legacy schedule keys stay intact. Truncate only the rendering, at a code point boundary.
  let prefix = "";
  for (const character of name) {
    const escaped = escapeRoomName(character);
    if (prefix.length + escaped.length >= maximumRoomNameLength) break;
    prefix += escaped;
  }
  return [{ type: "inlineCode", text: prefix + "…" }];
};

export const roomConfigurationReply = (
  client: ClientRef,
  room: RoomAssignment & { readonly workspaceId: string },
  updated: boolean,
): BotOutboundMessage => {
  const channel = (id: string): BotText => [
    {
      type: "conversationMention",
      conversation: conversationRefFrom(client, room.workspaceId, id),
    },
  ];
  const workspace = workspaceRefFrom(client, room.workspaceId);
  return {
    allowedMentions: "none",
    embeds: [
      {
        title: updated ? "Room updated" : "Room status",
        description: channel(room.conversationId),
        fields: [
          { name: "Room", value: displayRoomName(room.name) },
          { name: "Running", value: room.running ? "Yes" : "No" },
          {
            name: "Lockdown role",
            value: room.roleId ? [{ type: "roleMention", workspace, roleId: room.roleId }] : "None",
          },
          {
            name: "Check-in channel",
            value: channel(room.checkinConversationId ?? room.conversationId),
          },
        ],
      },
    ],
  };
};

export const lockdownReply = (
  client: ClientRef,
  input: {
    readonly workspaceId: string;
    readonly conversationId: string;
    readonly enabled: boolean;
  },
): BotOutboundMessage => ({
  embeds: [
    {
      title: "Success!",
      description: [
        {
          type: "text",
          text: input.enabled
            ? "Lockdown permissions set up for "
            : "Lockdown permissions removed for ",
        },
        {
          type: "conversationMention",
          conversation: conversationRefFrom(client, input.workspaceId, input.conversationId),
        },
      ],
    },
  ],
});

export const manualCheckinReceipt = (
  hour: number,
  destination: ConversationRef | null,
): BotTextPart[] =>
  destination === null
    ? [{ type: "text", text: "No new participants. No check-in sent." }]
    : [
        { type: "text", text: `Sent hour ${hour} to ` },
        { type: "conversationMention", conversation: destination },
      ];
