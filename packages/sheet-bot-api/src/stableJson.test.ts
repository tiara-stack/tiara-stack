import { expect, it } from "vitest";
import { stableJson } from "./stableJson";

it("rejects unsupported root values while keeping null valid JSON", () => {
  expect(stableJson(null)).toBe("null");
  expect(() => stableJson(undefined)).toThrow(TypeError);
  expect(() => stableJson(() => undefined)).toThrow(TypeError);
  expect(() => stableJson(Symbol("not-json"))).toThrow(TypeError);
});

it("converts root and nested Dates with JSON semantics before sorting object keys", () => {
  const earlier = new Date("2026-12-01T12:34:56.789Z");
  const later = new Date("2026-12-02T12:34:56.789Z");

  expect(stableJson(earlier)).toBe('"2026-12-01T12:34:56.789Z"');
  expect(stableJson(earlier)).not.toBe(stableJson(later));
  expect(stableJson({ z: later, a: [earlier, { capturedAt: later }] })).toBe(
    '{"a":["2026-12-01T12:34:56.789Z",{"capturedAt":"2026-12-02T12:34:56.789Z"}],"z":"2026-12-02T12:34:56.789Z"}',
  );
});

it("preserves canonical bytes for an existing plain JSON delivery receipt", () => {
  const receipt = {
    target: {
      _tag: "Message",
      message: {
        messageId: "message-1",
        conversation: {
          conversationId: "checkin-room-1",
          workspace: {
            workspaceId: "workspace-1",
            client: { platform: "discord", clientId: "discord-main" },
          },
        },
      },
    },
    operation: "sendMessage",
    deliveryKey: "checkins.open:v1:deliver-checkin:workflow-execution",
  };

  expect(stableJson(receipt)).toBe(
    '{"deliveryKey":"checkins.open:v1:deliver-checkin:workflow-execution","operation":"sendMessage","target":{"_tag":"Message","message":{"conversation":{"conversationId":"checkin-room-1","workspace":{"client":{"clientId":"discord-main","platform":"discord"},"workspaceId":"workspace-1"}},"messageId":"message-1"}}}',
  );
});
