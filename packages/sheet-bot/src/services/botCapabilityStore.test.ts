import { createHash } from "node:crypto";
import { describe, expect, it } from "@effect/vitest";
import {
  Cause,
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Metric,
  Predicate,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { Unstorage } from "dfx-discord-utils/discord/cache";
import {
  BotDependencyUnavailable,
  BotRequestRejected,
  DeliveryKey,
  CheckinsOpenDeliveryActionIdentity,
  checkinsOpenDeliveryKeyPrefix,
  makeCheckinsOpenDeliveryKey,
  stableJson,
  SemanticFileIdentity,
  type DeliveryReceipt,
} from "sheet-bot-api";
import { makeBotCapabilityStore, unresolvedInspectionLimit } from "./botCapabilityStore";
import {
  sheetBotDeliveryAmbiguousOutcomes,
  sheetBotDeliveryObservabilitySaturated,
  sheetBotDeliveryOldestUnresolvedAgeSeconds,
  sheetBotDeliveryUnresolvedReservations,
} from "./botDeliveryMetrics";
import { deliveryStoreInput } from "./botDeliveryBinding";

const configLayer = ConfigProvider.layer(
  ConfigProvider.fromUnknown({
    SHEET_BOT_CAPABILITY_ENCRYPTION_SECRET: "test-sheet-bot-capability-encryption-secret",
  }),
);

const client = { platform: "discord", clientId: "discord-main" } as const;
const conversation = {
  workspace: { client, workspaceId: "workspace-1" },
  conversationId: "conversation-1",
} as const;

const deliveryKey = (value: string) => Schema.decodeUnknownSync(DeliveryKey)(value);
const participantNamespace = "checkins.open:1:deliver-participant-dm:1";
const deliveryStoragePrefix = "capabilities:deliveries:";
const unresolvedDeliveryStoragePrefix = "capabilities:unresolved-deliveries:";

const receipt = (key: DeliveryKey): DeliveryReceipt => ({
  deliveryKey: key,
  operation: "sendMessage",
  target: {
    _tag: "Message",
    message: { conversation, messageId: "message-1" },
  },
});

const makeStore = makeBotCapabilityStore.pipe(Effect.provide(configLayer));

describe("BotCapabilityStore", () => {
  it.effect("encrypts Response References at rest and expires them", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore;
      const now = yield* Clock.currentTimeMillis;
      const reference = yield* store.issueResponseReference({
        applicationId: "application-1",
        client,
        interactionToken: "provider-token-must-stay-secret",
        permittedOperations: ["respond"],
        workspaceId: "workspace-1",
        expiresAt: now + 5_000,
      });

      const keys = yield* Effect.promise(() => storage.getKeys("capabilities:responses:"));
      expect(keys).toHaveLength(1);
      const stored = yield* Effect.promise(() => storage.getItem(keys[0]!));
      expect(JSON.stringify(stored)).not.toContain("provider-token-must-stay-secret");

      expect(yield* store.resolveResponseReference(reference)).toEqual({
        applicationId: "application-1",
        client,
        interactionToken: "provider-token-must-stay-secret",
        permittedOperations: ["respond"],
        workspaceId: "workspace-1",
        expiresAt: now + 5_000,
      });

      yield* TestClock.adjust(Duration.seconds(5));
      const expired = yield* Effect.exit(store.resolveResponseReference(reference));
      expect(Exit.isFailure(expired)).toBe(true);
      if (Exit.isSuccess(expired)) return;
      expect(Cause.squash(expired.cause)).toMatchObject({ _tag: "BotResponseExpired" });
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("replays a completed receipt without repeating delivery", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-replay");
      let deliveries = 0;
      const deliver = Effect.sync(() => {
        deliveries += 1;
        return receipt(key);
      });
      const input = {
        deliveryKey: key,
        operation: "sendMessage" as const,
        encodedInput: { conversation, content: "hello" },
        effect: deliver,
        isDefinitiveFailure: () => false,
      };

      const first = yield* store.executeDelivery(input);
      const replay = yield* store.executeDelivery(input);

      expect(replay).toEqual(first);
      expect(deliveries).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("rejects Delivery Key collisions without invoking the provider", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-collision");
      let deliveries = 0;
      const deliver = Effect.sync(() => {
        deliveries += 1;
        return receipt(key);
      });

      yield* store.executeDelivery({
        deliveryKey: key,
        operation: "sendMessage",
        encodedInput: { content: "first" },
        effect: deliver,
        isDefinitiveFailure: () => false,
      });
      const collision = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "different" },
          effect: deliver,
          isDefinitiveFailure: () => false,
        }),
      );

      expect(Exit.isFailure(collision)).toBe(true);
      if (Exit.isSuccess(collision)) return;
      expect(Cause.squash(collision.cause)).toBeInstanceOf(BotRequestRejected);
      expect(deliveries).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("shares an atomic reservation across store instances", () =>
    Effect.gen(function* () {
      const firstStore = yield* makeStore;
      const secondStore = yield* makeStore;
      const key = deliveryKey("delivery-concurrent");
      const started = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let deliveries = 0;
      const input = {
        deliveryKey: key,
        operation: "sendMessage" as const,
        encodedInput: { content: "concurrent" },
        effect: Effect.gen(function* () {
          deliveries += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(finish);
          return receipt(key);
        }),
        isDefinitiveFailure: () => false,
      };

      const first = yield* Effect.forkChild(firstStore.executeDelivery(input));
      yield* Deferred.await(started);
      const concurrent = yield* Effect.exit(secondStore.executeDelivery(input));
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(first);

      expect(Exit.isFailure(concurrent)).toBe(true);
      if (Exit.isSuccess(concurrent)) return;
      expect(Cause.squash(concurrent.cause)).toBeInstanceOf(BotDependencyUnavailable);
      expect(deliveries).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("releases a reservation after a definitive failure", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-definitive-failure");
      let deliveries = 0;
      const failed = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "retryable" },
          effect: Effect.sync(() => {
            deliveries += 1;
          }).pipe(
            Effect.andThen(
              Effect.fail(new BotRequestRejected({ message: "definitive provider rejection" })),
            ),
          ),
          isDefinitiveFailure: () => true,
        }),
      );
      expect(Exit.isFailure(failed)).toBe(true);

      const retried = yield* store.executeDelivery({
        deliveryKey: key,
        operation: "sendMessage",
        encodedInput: { content: "retryable" },
        effect: Effect.sync(() => {
          deliveries += 1;
          return receipt(key);
        }),
        isDefinitiveFailure: () => false,
      });

      expect(retried).toEqual(receipt(key));
      expect(deliveries).toBe(2);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("does not blindly retry an ambiguous delivery", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-ambiguous");
      let deliveries = 0;

      const initialFailure = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "hello" },
          effect: Effect.sync(() => {
            deliveries += 1;
          }).pipe(Effect.andThen(Effect.fail("ambiguous provider failure"))),
          isDefinitiveFailure: () => false,
        }),
      );
      expect(Exit.isFailure(initialFailure)).toBe(true);
      const replay = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "hello" },
          effect: Effect.sync(() => {
            deliveries += 1;
            return receipt(key);
          }),
          isDefinitiveFailure: () => false,
        }),
      );

      expect(Exit.isFailure(replay)).toBe(true);
      if (Exit.isSuccess(replay)) return;
      expect(Cause.squash(replay.cause)).toBeInstanceOf(BotDependencyUnavailable);
      expect(deliveries).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("records a confirmed reconciliation and replays its receipt", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore;
      const key = deliveryKey("delivery-confirmed-reconciliation");
      const storageKey = `${deliveryStoragePrefix}${key}`;
      let deliveries = 0;
      const encodedInput = { content: "confirmed" };

      const initialFailure = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput,
          effect: Effect.sync(() => {
            deliveries += 1;
          }).pipe(Effect.andThen(Effect.fail("provider response was lost"))),
          isDefinitiveFailure: () => false,
        }),
      );
      expect(Exit.isFailure(initialFailure)).toBe(true);
      const ambiguousRecord = yield* Effect.promise(() =>
        storage.getItem<Record<string, unknown>>(storageKey),
      );
      expect(ambiguousRecord).not.toBeNull();
      if (Predicate.isNull(ambiguousRecord)) return;
      yield* Effect.promise(() =>
        storage.setItem(storageKey, { ...ambiguousRecord, futureRecordField: "preserved" }),
      );

      const confirmedReceipt = receipt(key);
      const reconciled = yield* store.reconcileDelivery({
        deliveryKey: key,
        actor: "on-call@example.com",
        evidence: "Discord message message-1 was inspected",
        resolution: { _tag: "Confirmed", receipt: confirmedReceipt },
      });
      expect(reconciled).toMatchObject({
        outcome: "confirmed",
        operation: "sendMessage",
        receipt: confirmedReceipt,
      });
      const stored = yield* Effect.promise(() =>
        storage.getItem<Record<string, unknown>>(storageKey),
      );
      expect(stored).toMatchObject({ futureRecordField: "preserved", state: "completed" });
      expect(stored).not.toHaveProperty("reservationId");
      expect(stored).not.toHaveProperty("reservedAt");
      expect(stored).not.toHaveProperty("ambiguityRecordedAt");
      const unresolvedMarkerKey = `${unresolvedDeliveryStoragePrefix}${key}`;
      yield* Effect.promise(() =>
        storage.setItem(unresolvedMarkerKey, { deliveryKey: key, operation: "sendMessage" }),
      );
      yield* store.reconcileDelivery({
        deliveryKey: key,
        actor: "on-call@example.com",
        evidence: "Discord message message-1 was inspected",
        resolution: { _tag: "Confirmed", receipt: confirmedReceipt },
      });
      expect(yield* Effect.promise(() => storage.getItem(unresolvedMarkerKey))).toBeNull();

      const replay = yield* store.executeDelivery({
        deliveryKey: key,
        operation: "sendMessage",
        encodedInput,
        effect: Effect.sync(() => {
          deliveries += 1;
          return confirmedReceipt;
        }),
        isDefinitiveFailure: () => false,
      });
      expect(replay).toEqual(confirmedReceipt);
      expect(deliveries).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("marks an ambiguous reservation safe to retry before one bounded retry", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-safe-retry-reconciliation");
      const encodedInput = { content: "safe retry" };
      let deliveries = 0;

      yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput,
          effect: Effect.sync(() => {
            deliveries += 1;
          }).pipe(Effect.andThen(Effect.fail("provider response was lost"))),
          isDefinitiveFailure: () => false,
        }),
      );

      const retryable = yield* store.reconcileDelivery({
        deliveryKey: key,
        actor: "on-call@example.com",
        evidence: "Discord audit log confirms no message was created",
        resolution: { _tag: "SafeRetry" },
      });
      expect(retryable).toMatchObject({ outcome: "safeRetry", operation: "sendMessage" });

      const retried = yield* store.executeDelivery({
        deliveryKey: key,
        operation: "sendMessage",
        encodedInput,
        effect: Effect.sync(() => {
          deliveries += 1;
          return receipt(key);
        }),
        isDefinitiveFailure: () => false,
      });
      expect(retried).toEqual(receipt(key));
      expect(deliveries).toBe(2);
      expect(yield* store.inspectDelivery(key)).toMatchObject({
        outcome: "confirmed",
        reconciliation: {
          actor: "on-call@example.com",
          evidence: "Discord audit log confirms no message was created",
        },
      });
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("accepts changed regenerated bytes after semantic-file safe retry", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-semantic-file-safe-retry");
      const binding = {
        semanticIdentity: Schema.decodeUnknownSync(SemanticFileIdentity)("semantic-screenshot-1"),
        logicalRequest: '["workspace-1","alpha",2]',
      };
      const encodedInput = (content: Uint8Array) =>
        deliveryStoreInput({
          message: {
            files: [
              {
                name: "screenshot.png",
                contentType: "image/png",
                content,
                deliveryBinding: binding,
              },
            ],
          },
        });
      let deliveries = 0;

      yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: encodedInput(new Uint8Array([1, 2, 3])),
          effect: Effect.sync(() => {
            deliveries += 1;
          }).pipe(Effect.andThen(Effect.fail("provider response was lost"))),
          isDefinitiveFailure: () => false,
        }),
      );
      yield* store.reconcileDelivery({
        deliveryKey: key,
        actor: "on-call@example.com",
        evidence: "Provider confirms no response update",
        resolution: { _tag: "SafeRetry" },
      });

      const retried = yield* store.executeDelivery({
        deliveryKey: key,
        operation: "sendMessage",
        encodedInput: encodedInput(new Uint8Array([9, 8, 7, 6])),
        effect: Effect.sync(() => {
          deliveries += 1;
          return receipt(key);
        }),
        isDefinitiveFailure: () => false,
      });

      expect(retried).toEqual(receipt(key));
      expect(deliveries).toBe(2);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("rejects a confirmed receipt bound to another Delivery Key", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-confirmed-receipt-mismatch");

      yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "mismatched receipt" },
          effect: Effect.fail("provider response was lost"),
          isDefinitiveFailure: () => false,
        }),
      );
      const exit = yield* Effect.exit(
        store.reconcileDelivery({
          deliveryKey: key,
          actor: "on-call@example.com",
          evidence: "Discord message was inspected",
          resolution: {
            _tag: "Confirmed",
            receipt: receipt(deliveryKey("another-delivery-key")),
          },
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isSuccess(exit)) return;
      expect(Cause.squash(exit.cause)).toBeInstanceOf(BotRequestRejected);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("keeps an interrupted attempt unresolved until the pending safety window elapses", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-interrupted-reconciliation");
      const started = yield* Deferred.make<void>();
      const attempt = yield* Effect.forkChild(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "interrupted" },
          effect: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          isDefinitiveFailure: () => false,
        }),
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(attempt);

      expect(yield* store.inspectDelivery(key)).toMatchObject({
        outcome: "unresolved",
        reservationState: "pending",
      });
      const tooRecent = yield* Effect.exit(
        store.reconcileDelivery({
          deliveryKey: key,
          actor: "on-call@example.com",
          evidence: "The interrupted pod is no longer running",
          resolution: { _tag: "SafeRetry" },
        }),
      );
      expect(Exit.isFailure(tooRecent)).toBe(true);
      if (Exit.isSuccess(tooRecent)) return;
      expect(Cause.squash(tooRecent.cause)).toBeInstanceOf(BotRequestRejected);

      // The 15-minute minimum is inclusive: exactly the boundary is safe to reconcile.
      yield* TestClock.adjust(Duration.minutes(15));
      expect(
        yield* store.reconcileDelivery({
          deliveryKey: key,
          actor: "on-call@example.com",
          evidence: "The interrupted pod is gone and Discord has no matching effect",
          resolution: { _tag: "SafeRetry" },
        }),
      ).toMatchObject({ outcome: "safeRetry" });
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("allows an evidence-backed safe retry for a legacy pending reservation", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore;
      const key = deliveryKey("delivery-legacy-pending-reconciliation");
      yield* Effect.promise(() =>
        storage.setItem(`${deliveryStoragePrefix}${key}`, {
          state: "pending",
          operation: "sendMessage",
          inputHash: "legacy-input-hash",
        }),
      );

      expect(
        yield* store.reconcileDelivery({
          deliveryKey: key,
          actor: "on-call@example.com",
          evidence: "All pre-upgrade sheet-bot pods are terminated and Discord has no effect",
          resolution: { _tag: "SafeRetry" },
        }),
      ).toMatchObject({ outcome: "safeRetry", operation: "sendMessage" });
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("leaves an unresolved reservation in place without repeating delivery", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-unresolved-reconciliation");
      const encodedInput = { content: "unresolved" };
      let deliveries = 0;

      yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput,
          effect: Effect.sync(() => {
            deliveries += 1;
          }).pipe(Effect.andThen(Effect.fail("provider response was lost"))),
          isDefinitiveFailure: () => false,
        }),
      );

      const unresolved = yield* store.reconcileDelivery({
        deliveryKey: key,
        actor: "on-call@example.com",
        evidence: "Provider evidence remains inconclusive",
        resolution: { _tag: "Unresolved" },
      });
      expect(unresolved).toMatchObject({
        outcome: "unresolved",
        reservationState: "ambiguous",
        reconciliation: {
          actor: "on-call@example.com",
          evidence: "Provider evidence remains inconclusive",
        },
      });

      expect(yield* store.inspectDelivery(key)).toMatchObject({
        outcome: "unresolved",
        reconciliation: {
          actor: "on-call@example.com",
          evidence: "Provider evidence remains inconclusive",
        },
      });

      const replay = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput,
          effect: Effect.sync(() => {
            deliveries += 1;
            return receipt(key);
          }),
          isDefinitiveFailure: () => false,
        }),
      );
      expect(Exit.isFailure(replay)).toBe(true);
      expect(deliveries).toBe(1);
      expect(yield* store.inspectDelivery(key)).toMatchObject({
        outcome: "unresolved",
        reservationState: "ambiguous",
      });
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("backfills the unresolved index for legacy delivery records", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore;
      const pendingKey = deliveryKey("delivery-backfill-pending");
      const ambiguousKey = deliveryKey("delivery-backfill-ambiguous");
      const invalidKey = deliveryKey("delivery-backfill-invalid");
      yield* Effect.promise(() =>
        storage.setItem(`${deliveryStoragePrefix}${pendingKey}`, {
          state: "pending",
          operation: "sendMessage",
          inputHash: "pending-input-hash",
        }),
      );
      yield* Effect.promise(() =>
        storage.setItem(`${deliveryStoragePrefix}${ambiguousKey}`, {
          state: "ambiguous",
          operation: "sendMessage",
          inputHash: "ambiguous-input-hash",
          ambiguityRecordedAt: 0,
        }),
      );
      yield* Effect.promise(() =>
        storage.setItem(`${deliveryStoragePrefix}${invalidKey}`, { state: "invalid" }),
      );

      yield* store.backfillDeliveryReservationIndex;
      expect(
        yield* Effect.promise(() => storage.getKeys(unresolvedDeliveryStoragePrefix)),
      ).toHaveLength(2);

      yield* Effect.promise(() =>
        storage.setItem(`${unresolvedDeliveryStoragePrefix}${invalidKey}`, {
          deliveryKey: invalidKey,
          operation: "sendMessage",
        }),
      );
      yield* store.refreshDeliveryReservationMetrics;
      expect((yield* Metric.value(sheetBotDeliveryUnresolvedReservations)).value).toBe(2);
      expect((yield* Metric.value(sheetBotDeliveryOldestUnresolvedAgeSeconds)).value).toBe(
        2_592_000,
      );
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("publishes bounded unresolved reservation metrics", () =>
    Effect.gen(function* () {
      const store = yield* makeStore;
      const key = deliveryKey("delivery-observability");

      yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "metrics" },
          effect: Effect.fail("provider response was lost"),
          isDefinitiveFailure: () => false,
        }),
      );
      yield* TestClock.adjust(Duration.seconds(10));
      yield* store.refreshDeliveryReservationMetrics;

      expect((yield* Metric.value(sheetBotDeliveryUnresolvedReservations)).value).toBe(1);
      expect((yield* Metric.value(sheetBotDeliveryOldestUnresolvedAgeSeconds)).value).toBe(10);
      expect((yield* Metric.value(sheetBotDeliveryObservabilitySaturated)).value).toBe(0);

      yield* store.reconcileDelivery({
        deliveryKey: key,
        actor: "on-call@example.com",
        evidence: "Provider evidence confirms no write",
        resolution: { _tag: "SafeRetry" },
      });
      yield* store.refreshDeliveryReservationMetrics;
      expect((yield* Metric.value(sheetBotDeliveryUnresolvedReservations)).value).toBe(0);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("reports saturation when unresolved reservations exceed the inspection limit", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore;

      yield* Effect.forEach(
        Array.from({ length: unresolvedInspectionLimit + 1 }, (_, index) => index),
        (index) => {
          const key = deliveryKey(`delivery-saturation-${index}`);
          return Effect.all([
            Effect.promise(() =>
              storage.setItem(`${deliveryStoragePrefix}${key}`, {
                state: "pending",
                operation: "sendMessage",
                inputHash: `input-${index}`,
                reservedAt: 0,
              }),
            ),
            Effect.promise(() =>
              storage.setItem(`${unresolvedDeliveryStoragePrefix}${key}`, {
                deliveryKey: key,
                operation: "sendMessage",
              }),
            ),
          ]);
        },
        { concurrency: 32, discard: true },
      );

      yield* store.refreshDeliveryReservationMetrics;
      yield* store.refreshDeliveryReservationMetrics;
      expect((yield* Metric.value(sheetBotDeliveryUnresolvedReservations)).value).toBe(
        unresolvedInspectionLimit + 1,
      );
      expect((yield* Metric.value(sheetBotDeliveryObservabilitySaturated)).value).toBe(1);

      yield* store.refreshDeliveryReservationMetrics;
      expect((yield* Metric.value(sheetBotDeliveryUnresolvedReservations)).value).toBe(
        unresolvedInspectionLimit + 1,
      );
      expect((yield* Metric.value(sheetBotDeliveryObservabilitySaturated)).value).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("does not infer saturation from a nonzero storage cursor", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const keys = [deliveryKey("delivery-cursor-first"), deliveryKey("delivery-cursor-second")];
      yield* Effect.forEach(
        keys,
        (key) =>
          Effect.all([
            Effect.promise(() =>
              storage.setItem(`${deliveryStoragePrefix}${key}`, {
                state: "pending",
                operation: "sendMessage",
                inputHash: `input-${key}`,
                reservedAt: 0,
              }),
            ),
            Effect.promise(() =>
              storage.setItem(`${unresolvedDeliveryStoragePrefix}${key}`, {
                deliveryKey: key,
                operation: "sendMessage",
              }),
            ),
          ]),
        { discard: true },
      );
      const pages = [
        {
          cursor: "next",
          keys: [
            `${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ unresolvedDeliveryStoragePrefix /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ keys[0] /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
          ],
        },

        {
          cursor: "0",
          keys: [
            `${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ unresolvedDeliveryStoragePrefix /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ keys[1] /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
          ],
        },
      ] as const;
      let pageIndex = 0;
      const store = yield* makeStore.pipe(
        Effect.provide(
          Unstorage.layer({
            ...storage,
            scanKeys: () => Promise.resolve(pages[pageIndex++] ?? { cursor: "0", keys: [] }),
          }),
        ),
      );

      yield* store.refreshDeliveryReservationMetrics;
      yield* store.refreshDeliveryReservationMetrics;

      expect((yield* Metric.value(sheetBotDeliveryUnresolvedReservations)).value).toBe(2);
      expect((yield* Metric.value(sheetBotDeliveryObservabilitySaturated)).value).toBe(0);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("records ambiguity when a failed transition leaves the reservation pending", () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore.pipe(
        Effect.provide(
          Unstorage.layer({
            ...storage,
            compareAndSetItem: () => Promise.resolve(false),
          }),
        ),
      );
      const key = deliveryKey("delivery-ambiguous-transition-race");
      const ambiguousOutcomes = Metric.withAttributes(sheetBotDeliveryAmbiguousOutcomes, {
        operation: "sendMessage",
      });
      const before = yield* Metric.value(ambiguousOutcomes);

      const exit = yield* Effect.exit(
        store.executeDelivery({
          deliveryKey: key,
          operation: "sendMessage",
          encodedInput: { content: "ambiguous race" },
          effect: Effect.fail("provider response was lost"),
          isDefinitiveFailure: () => false,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(yield* store.inspectDelivery(key)).toMatchObject({
        outcome: "unresolved",
        reservationState: "pending",
      });
      expect((yield* Metric.value(ambiguousOutcomes)).count - before.count).toBe(1);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("bounds Checkins.open delivery key enumeration through paginated scans", () =>
    Effect.gen(function* () {
      const backingStorage = yield* Unstorage;
      const executionId = "00000000-0000-4000-8000-000000000001";
      const query = { workflowExecutionIds: [executionId], requiredReceipts: [] };
      let checkinsGetKeysCalls = 0;
      const pageCalls: Array<{
        readonly prefix: string;
        readonly cursor: string;
        readonly limit: number;
      }> = [];
      const storage = Unstorage.layer({
        ...backingStorage,
        getKeys: async (prefix) => {
          if ((prefix ?? "").includes("checkins.open")) {
            checkinsGetKeysCalls += 1;
            throw new Error("Checkins.open must use the bounded scan API");
          }
          return backingStorage.getKeys(prefix);
        },
        scanKeys: async (prefix, cursor, limit) => {
          if (!prefix.includes("checkins.open"))
            return backingStorage.scanKeys(prefix, cursor, limit);
          pageCalls.push({ prefix, cursor, limit });
          if (cursor === "0") return { cursor: "next", keys: [] };
          if (cursor === "next") return { cursor: "0", keys: [] };
          throw new Error(`Unexpected Checkins.open cursor: ${cursor}`);
        },
      });
      const store = yield* makeStore.pipe(Effect.provide(storage));
      const result = yield* store.inspectCheckinsOpenCohort(query);
      expect(result.enumerationComplete).toBe(true);
      expect(checkinsGetKeysCalls).toBe(0);
      expect(pageCalls.length).toBeGreaterThan(0);
      expect(pageCalls.every(({ limit }) => limit > 0 && limit <= unresolvedInspectionLimit)).toBe(
        true,
      );
      const prefixes = [...new Set(pageCalls.map(({ prefix }) => prefix))];
      expect(prefixes.length).toBeGreaterThan(0);
      for (const prefix of prefixes) {
        expect(
          pageCalls.filter((page) => page.prefix === prefix).map(({ cursor }) => cursor),
        ).toEqual(["0", "next"]);
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect(
    "consumes SCAN over-returns within the global budget and continues to later prefixes",
    () =>
      Effect.gen(function* () {
        const backingStorage = yield* Unstorage;
        const executionId = "00000000-0000-4000-8000-000000000003";
        const query = { workflowExecutionIds: [executionId], requiredReceipts: [] };
        const keyPrefix = checkinsOpenDeliveryKeyPrefix(executionId, "deliver-participant-dm");
        const firstPage = Array.from(
          { length: unresolvedInspectionLimit + 1 },
          (_, index) => `${"A".repeat(39)}${String(index).padStart(4, "0")}`,
        );
        const laterPageKey = "Z".repeat(43);
        const pageCalls: Array<{
          readonly prefix: string;
          readonly cursor: string;
          readonly limit: number;
          readonly returnedCount: number;
        }> = [];
        const prefixes = new Map<string, number>();
        const storage = Unstorage.layer({
          ...backingStorage,
          getKeys: async (prefix) => {
            if ((prefix ?? "").includes("checkins.open"))
              throw new Error("Checkins.open must use the bounded scan API");
            return backingStorage.getKeys(prefix);
          },
          scanKeys: async (prefix, cursor, limit) => {
            if (!prefix.includes("checkins.open"))
              return backingStorage.scanKeys(prefix, cursor, limit);
            const requestPage = prefixes.get(prefix) ?? 0;
            prefixes.set(prefix, requestPage + 1);
            let result: { readonly cursor: string; readonly keys: ReadonlyArray<string> };
            if (prefix.startsWith(deliveryStoragePrefix)) {
              result =
                requestPage === 0
                  ? {
                      cursor: "next",
                      keys: firstPage.map((suffix) => `${prefix}:${suffix}`),
                    }
                  : { cursor: "0", keys: [] };
            } else {
              result = { cursor: "0", keys: [`${prefix}:${laterPageKey}`] };
            }
            pageCalls.push({ prefix, cursor, limit, returnedCount: result.keys.length });
            return result;
          },
        });
        const store = yield* makeStore.pipe(Effect.provide(storage));
        const result = yield* store.inspectCheckinsOpenCohort(query);

        expect(result.enumerationComplete).toBe(true);
        expect(pageCalls).toHaveLength(3);
        expect(pageCalls[0]).toMatchObject({
          prefix: deliveryStoragePrefix + keyPrefix,
          cursor: "0",
          limit: unresolvedInspectionLimit,
          returnedCount: unresolvedInspectionLimit + 1,
        });
        expect(pageCalls[1]).toMatchObject({ cursor: "next", returnedCount: 0 });
        expect(pageCalls[2]).toMatchObject({
          prefix: unresolvedDeliveryStoragePrefix + keyPrefix,
          cursor: "0",
          returnedCount: 1,
        });
        const participantKeys = result.items
          .filter((item) => item.actionIdentity === "deliver-participant-dm")
          .map((item) => item.deliveryKey);
        expect(participantKeys.sort()).toEqual(
          [
            keyPrefix,
            ...firstPage.map((value) => keyPrefix + ":" + value),
            keyPrefix + ":" + laterPageKey,
          ].sort(),
        );
      }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("marks Checkins.open key overflow and uncertain scans incomplete", () =>
    Effect.gen(function* () {
      const backingStorage = yield* Unstorage;
      const executionId = "00000000-0000-4000-8000-000000000002";
      const query = { workflowExecutionIds: [executionId], requiredReceipts: [] };
      const overflowStore = yield* makeStore.pipe(
        Effect.provide(
          Unstorage.layer({
            ...backingStorage,
            getKeys: async (prefix) => {
              if ((prefix ?? "").includes("checkins.open"))
                throw new Error("Checkins.open must use the bounded scan API");
              return backingStorage.getKeys(prefix);
            },
            scanKeys: async (prefix, cursor, limit) => {
              if (!prefix.includes("checkins.open"))
                return backingStorage.scanKeys(prefix, cursor, limit);
              const keyPrefix = checkinsOpenDeliveryKeyPrefix(
                executionId,
                "deliver-participant-dm",
              );
              const storagePrefix = prefix.startsWith(deliveryStoragePrefix)
                ? deliveryStoragePrefix
                : unresolvedDeliveryStoragePrefix;
              return {
                cursor: "next",
                keys: Array.from(
                  { length: 5_001 },
                  (_, index) =>
                    `${storagePrefix}${keyPrefix}:${"B".repeat(39)}${String(index).padStart(4, "0")}`,
                ),
              };
            },
          }),
        ),
      );
      const overflow = yield* overflowStore.inspectCheckinsOpenCohort(query);
      expect(overflow.enumerationComplete).toBe(false);

      const unavailableStore = yield* makeStore.pipe(
        Effect.provide(
          Unstorage.layer({
            ...backingStorage,
            getKeys: async (prefix) => {
              if ((prefix ?? "").includes("checkins.open"))
                throw new Error("Checkins.open must use the bounded scan API");
              return backingStorage.getKeys(prefix);
            },
            scanKeys: async (prefix, cursor, limit) => {
              if (prefix.includes("checkins.open"))
                throw new Error("Checkins.open scan authority unavailable");
              return backingStorage.scanKeys(prefix, cursor, limit);
            },
          }),
        ),
      );
      const unavailable = yield* unavailableStore.inspectCheckinsOpenCohort(query);
      expect(unavailable.enumerationComplete).toBe(false);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
});

const executionId = "00000000-0000-4000-8000-000000000004";
const checkedKey = makeCheckinsOpenDeliveryKey(executionId, "deliver-checkin");
const required = {
  workflowExecutionId: executionId,
  actionIdentity: "deliver-checkin",
  deliveryKey: checkedKey,
  operation: "sendMessage",
  receiptSha256:
    "sha256:" +
    createHash("sha256")
      .update(stableJson(receipt(checkedKey)))
      .digest("hex"),
} as const;
const cohort = { workflowExecutionIds: [executionId], requiredReceipts: [required] };
const suffix = (value: string) =>
  createHash("sha256")
    .update(JSON.stringify(["suffix", value]))
    .digest("base64url");

describe("Checkins.open read-only inspection", () => {
  it.effect(
    "rejects crossed keys, actions, operation variants and duplicates before scanning",
    () =>
      Effect.gen(function* () {
        const backing = yield* Unstorage;
        let scans = 0;
        const store = yield* makeStore.pipe(
          Effect.provide(
            Unstorage.layer({
              ...backing,
              scanKeys: async () => {
                scans++;
                return { cursor: "0", keys: [] };
              },
            }),
          ),
        );
        const tentative = makeCheckinsOpenDeliveryKey(executionId, "deliver-tentative-room-order");
        const finalize = deliveryKey(tentative + ":" + suffix("finalize"));
        const participant = makeCheckinsOpenDeliveryKey(executionId, "deliver-participant-dm");
        const cleanup = makeCheckinsOpenDeliveryKey(executionId, "cleanup-checkin");
        for (const changed of [
          {
            deliveryKey: deliveryKey(
              "services.deliverStatus:1:" + executionId + ":deliver-service-status",
            ),
          },
          { workflowExecutionId: "00000000-0000-4000-8000-000000000005" },
          { actionIdentity: "deliver-primary" },
          { operation: "editMessage" },
          { deliveryKey: deliveryKey(checkedKey + ":extra") },
          {
            actionIdentity: "deliver-participant-dm",
            operation: "sendDirectMessage",
            deliveryKey: deliveryKey(participant + ":short"),
          },
          {
            actionIdentity: "cleanup-checkin",
            operation: "deleteMessage",
            deliveryKey: deliveryKey(cleanup + ":" + suffix("wrong")),
          },
          { actionIdentity: "deliver-tentative-room-order", deliveryKey: finalize },
          {
            actionIdentity: "deliver-tentative-room-order",
            deliveryKey: tentative,
            operation: "editMessage",
          },
        ] as const) {
          expect(
            yield* Effect.flip(
              store.inspectCheckinsOpenCohort({
                ...cohort,
                requiredReceipts: [{ ...required, ...changed }],
              }),
            ),
          ).toBeInstanceOf(BotRequestRejected);
        }
        expect(
          yield* Effect.flip(
            store.inspectCheckinsOpenCohort({
              ...cohort,
              workflowExecutionIds: [executionId, executionId],
            }),
          ),
        ).toBeInstanceOf(BotRequestRejected);
        expect(
          yield* Effect.flip(
            store.inspectCheckinsOpenCohort({ ...cohort, requiredReceipts: [required, required] }),
          ),
        ).toBeInstanceOf(BotRequestRejected);
        expect(scans).toBe(0);
        const result = yield* store.inspectCheckinsOpenCohort({
          ...cohort,
          requiredReceipts: [
            {
              ...required,
              actionIdentity: "deliver-tentative-room-order",
              deliveryKey: finalize,
              operation: "editMessage",
            },
            {
              ...required,
              actionIdentity: "cleanup-checkin",
              deliveryKey: deliveryKey(cleanup + ":" + suffix("monitor")),
              operation: "deleteMessage",
            },
            {
              ...required,
              actionIdentity: "deliver-participant-dm",
              deliveryKey: deliveryKey(participant + ":" + suffix("participant")),
              operation: "sendDirectMessage",
            },
          ],
        });
        expect(result.enumerationComplete).toBe(true);
        expect(result.items.every((item) => item.outcome === "notFound")).toBe(true);
      }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect("keeps malformed, repeated and exhausted scan cursors incomplete", () =>
    Effect.gen(function* () {
      const backing = yield* Unstorage;
      for (const [mode, expectedScans] of [
        ["empty", 1],
        ["repeat", 2],
        ["foreign", 1],
        ["exhausted", 5000],
      ] as const) {
        let scans = 0;
        const store = yield* makeStore.pipe(
          Effect.provide(
            Unstorage.layer({
              ...backing,
              scanKeys: async () => {
                scans++;
                if (mode === "foreign") return { cursor: "0", keys: ["other:storage"] };
                if (mode === "exhausted") return { cursor: String(scans), keys: [] };
                return { cursor: mode === "empty" ? "" : "again", keys: [] };
              },
            }),
          ),
        );
        expect((yield* store.inspectCheckinsOpenCohort(cohort)).enumerationComplete).toBe(false);
        expect(scans).toBe(expectedScans);
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );

  it.effect(
    "compares the stored operation, receipt and binding independently without rewriting records",
    () =>
      Effect.gen(function* () {
        const storage = yield* Unstorage;
        let writes = 0;
        const refuseWrite = async (): Promise<never> => {
          writes++;
          throw new Error("Unexpected inspection write");
        };
        const store = yield* makeStore.pipe(
          Effect.provide(
            Unstorage.layer({
              ...storage,
              setItem: refuseWrite,
              removeItem: refuseWrite,
              setItemIfAbsent: refuseWrite,
              compareAndSetItem: refuseWrite,
              compareAndRemoveItem: refuseWrite,
            }),
          ),
        );
        const key = deliveryStoragePrefix + checkedKey;
        const record = {
          state: "completed",
          operation: "sendMessage",
          inputHash: "synthetic",
          receipt: receipt(checkedKey),
        };
        const bindingHash = "a".repeat(43);
        const query = {
          ...cohort,
          requiredReceipts: [{ ...required, workflowReceiptBindingSha256: bindingHash }],
        };
        const inspect = Effect.map(store.inspectCheckinsOpenCohort(query), (r) =>
          r.items.find((i) => i.deliveryKey === checkedKey),
        );
        yield* Effect.promise(() => storage.setItem(key, record));
        expect(yield* inspect).toMatchObject({
          outcome: "confirmed",
          receiptMatchesKey: true,
          workflowReceiptMatches: true,
          workflowReceiptBindingRecorded: false,
          workflowReceiptBindingMatches: false,
        });
        const bound = {
          ...record,
          workflowReceiptAuthorization: {
            bindingHash,
            authenticatedCaller: {
              kind: "service",
              serviceId: "local",
              oauthClientId: "test-client",
            },
          },
        };
        yield* Effect.promise(() => storage.setItem(key, bound));
        const first = yield* inspect;
        expect(first).toMatchObject({
          outcome: "confirmed",
          workflowReceiptMatches: true,
          workflowReceiptBindingRecorded: true,
          workflowReceiptBindingMatches: true,
        });
        expect(yield* inspect).toEqual(first);
        expect(yield* Effect.promise(() => storage.getItem(key))).toEqual(bound);
        const bindingMismatch = yield* store.inspectCheckinsOpenCohort({
          ...cohort,
          requiredReceipts: [{ ...required, workflowReceiptBindingSha256: "b".repeat(43) }],
        });
        expect(bindingMismatch.items.find((item) => item.deliveryKey === checkedKey)).toMatchObject(
          {
            workflowReceiptMatches: true,
            workflowReceiptBindingRecorded: true,
            workflowReceiptBindingMatches: false,
          },
        );
        const different = yield* store.inspectCheckinsOpenCohort({
          ...cohort,
          requiredReceipts: [
            {
              ...required,
              receiptSha256: "sha256:" + "b".repeat(64),
              workflowReceiptBindingSha256: "b".repeat(43),
            },
          ],
        });
        expect(different.items.find((i) => i.deliveryKey === checkedKey)).toMatchObject({
          receiptMatchesKey: true,
          workflowReceiptMatches: false,
          workflowReceiptBindingMatches: false,
        });
        yield* Effect.promise(() =>
          storage.setItem(key, { ...bound, receipt: receipt(deliveryKey("other")) }),
        );
        expect(yield* inspect).toMatchObject({
          outcome: "receiptMismatch",
          receiptMatchesKey: false,
          workflowReceiptMatches: false,
          workflowReceiptBindingMatches: true,
        });
        yield* Effect.promise(() => storage.setItem(key, { ...bound, operation: "editMessage" }));
        expect(yield* inspect).toMatchObject({ outcome: "receiptMismatch" });
        yield* Effect.promise(() =>
          storage.setItem(unresolvedDeliveryStoragePrefix + checkedKey, {
            deliveryKey: checkedKey,
            operation: "sendMessage",
          }),
        );
        expect(yield* inspect).toMatchObject({ outcome: "unresolved" });
        yield* Effect.promise(() =>
          storage.removeItem(unresolvedDeliveryStoragePrefix + checkedKey),
        );
        yield* Effect.promise(() =>
          storage.setItem(key, {
            state: "ambiguous",
            operation: "sendMessage",
            inputHash: "synthetic",
            ambiguityRecordedAt: 1,
          }),
        );
        expect(yield* inspect).toMatchObject({
          outcome: "unresolved",
          workflowReceiptMatches: false,
        });
        yield* Effect.promise(() =>
          storage.setItem(key, {
            ...bound,
            workflowReceiptAuthorization: { bindingHash: "malformed" },
          }),
        );
        expect(yield* Effect.flip(inspect)).toBeInstanceOf(BotDependencyUnavailable);
        expect(writes).toBe(0);
      }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
});

it.effect("distinguishes two permitted primary operations on the same key", () =>
  Effect.gen(function* () {
    const storage = yield* Unstorage;
    const store = yield* makeStore;
    const key = makeCheckinsOpenDeliveryKey(executionId, "deliver-primary");
    const saved = receipt(key);
    yield* Effect.promise(() =>
      storage.setItem(deliveryStoragePrefix + key, {
        state: "completed",
        operation: "sendMessage",
        inputHash: "synthetic",
        receipt: saved,
      }),
    );
    const result = yield* store.inspectCheckinsOpenCohort({
      ...cohort,
      requiredReceipts: [
        {
          ...required,
          actionIdentity: "deliver-primary",
          deliveryKey: key,
          operation: "respond",
          receiptSha256: "sha256:" + createHash("sha256").update(stableJson(saved)).digest("hex"),
        },
      ],
    });
    expect(result.items.find((item) => item.deliveryKey === key)).toMatchObject({
      outcome: "receiptMismatch",
      receiptMatchesKey: true,
      workflowReceiptMatches: true,
    });
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

const participantBase = makeCheckinsOpenDeliveryKey(executionId, "deliver-participant-dm");
const participantQuery = { workflowExecutionIds: [executionId], requiredReceipts: [] };
for (const mode of ["pending", "marker"] as const) {
  it.effect(
    `discovers a bare participant DM with only a ${mode} record and no required receipt`,
    () =>
      Effect.gen(function* () {
        const storage = yield* Unstorage;
        const store = yield* makeStore;
        const key =
          (mode === "pending" ? deliveryStoragePrefix : unresolvedDeliveryStoragePrefix) +
          participantBase;
        const record =
          mode === "pending"
            ? { state: "pending", operation: "sendDirectMessage", inputHash: "synthetic" }
            : { deliveryKey: participantBase, operation: "sendDirectMessage" };
        yield* Effect.promise(() => storage.setItem(key, record));
        const result = yield* store.inspectCheckinsOpenCohort(participantQuery);
        expect(result.enumerationComplete).toBe(true);
        expect(result.items.filter((item) => item.deliveryKey === participantBase)).toMatchObject([
          { outcome: "unresolved", actionIdentity: "deliver-participant-dm" },
        ]);
        expect(yield* store.inspectCheckinsOpenCohort(participantQuery)).toEqual(result);
        expect(yield* Effect.promise(() => storage.getItem(key))).toEqual(record);
      }).pipe(Effect.provide(Unstorage.memoryLayer)),
  );
}

it.effect(
  "covers every base and fixed variant alongside participant descendants and preserves required digests",
  () =>
    Effect.gen(function* () {
      const storage = yield* Unstorage;
      const store = yield* makeStore;
      const descendant = deliveryKey(participantBase + ":" + suffix("participant"));
      const saved: DeliveryReceipt = {
        deliveryKey: participantBase,
        operation: "sendDirectMessage",
        target: {
          _tag: "DirectMessage",
          recipient: { client, userId: "participant" },
          message: { conversation, messageId: "direct" },
        },
      };
      const bindingHash = "a".repeat(43);
      const record = {
        state: "completed",
        operation: saved.operation,
        inputHash: "synthetic",
        receipt: saved,
        workflowReceiptAuthorization: {
          bindingHash,
          authenticatedCaller: { kind: "service", serviceId: "local", oauthClientId: "client" },
        },
      };
      yield* Effect.promise(() => storage.setItem(deliveryStoragePrefix + participantBase, record));
      yield* Effect.promise(() =>
        storage.setItem(unresolvedDeliveryStoragePrefix + descendant, {
          deliveryKey: descendant,
          operation: saved.operation,
        }),
      );
      const groupedIds = [executionId, cohortIds[0]!];
      const grouped = yield* store.inspectCheckinsOpenCohort({
        ...participantQuery,
        workflowExecutionIds: groupedIds,
      });
      expect(grouped.enumerationComplete).toBe(true);
      expect(grouped.inspectedExecutionCount).toBe(2);
      const result = yield* store.inspectCheckinsOpenCohort(participantQuery);
      expect(result.inspectedExecutionCount).toBe(1);
      expect(grouped.items.filter((item) => item.workflowExecutionId === executionId)).toEqual(
        result.items,
      );
      const bases = CheckinsOpenDeliveryActionIdentity.literals.map((action) =>
        makeCheckinsOpenDeliveryKey(executionId, action),
      );
      const expected = [
        ...bases,
        descendant,
        makeCheckinsOpenDeliveryKey(executionId, "cleanup-checkin") + ":" + suffix("monitor"),
        makeCheckinsOpenDeliveryKey(executionId, "deliver-tentative-room-order") +
          ":" +
          suffix("finalize"),
      ];
      expect(result.enumerationComplete).toBe(true);
      expect(result.items.map((item) => item.deliveryKey).sort()).toEqual(expected.sort());
      expect(result.items.find((item) => item.deliveryKey === descendant)?.outcome).toBe(
        "unresolved",
      );
      const query = {
        ...participantQuery,
        requiredReceipts: [
          {
            workflowExecutionId: executionId,
            actionIdentity: "deliver-participant-dm",
            deliveryKey: participantBase,
            operation: saved.operation,
            receiptSha256: "sha256:" + createHash("sha256").update(stableJson(saved)).digest("hex"),
            workflowReceiptBindingSha256: bindingHash,
          },
        ],
      } as const;
      const inspect = Effect.map(store.inspectCheckinsOpenCohort(query), (r) =>
        r.items.filter((item) => item.deliveryKey === participantBase),
      );
      expect(yield* inspect).toMatchObject([
        { outcome: "confirmed", workflowReceiptMatches: true, workflowReceiptBindingMatches: true },
      ]);
      yield* Effect.promise(() =>
        storage.setItem(unresolvedDeliveryStoragePrefix + participantBase, {
          deliveryKey: participantBase,
          operation: saved.operation,
        }),
      );
      const withMarker = yield* store.inspectCheckinsOpenCohort({
        ...query,
        workflowExecutionIds: groupedIds,
      });
      expect(withMarker.items.filter((item) => item.deliveryKey === participantBase)).toEqual(
        yield* inspect,
      );
      expect(yield* inspect).toMatchObject([
        {
          outcome: "unresolved",
          workflowReceiptMatches: true,
          workflowReceiptBindingMatches: true,
        },
      ]);
      expect(
        yield* Effect.promise(() => storage.getItem(deliveryStoragePrefix + participantBase)),
      ).toEqual(record);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "counts the participant base at the exact candidate limit and marks one extra suffix incomplete",
  () =>
    Effect.gen(function* () {
      const backing = yield* Unstorage;
      const fixedCount = CheckinsOpenDeliveryActionIdentity.literals.length + 2;
      const suffixCount = 5000 - fixedCount;
      for (const extra of [0, 1]) {
        const store = yield* makeStore.pipe(
          Effect.provide(
            Unstorage.layer({
              ...backing,
              scanKeys: async (prefix) => ({
                cursor: "0",
                keys: prefix.startsWith(deliveryStoragePrefix)
                  ? Array.from(
                      { length: suffixCount + extra },
                      (_, i) => prefix + ":" + String(i).padStart(43, "0"),
                    )
                  : [],
              }),
            }),
          ),
        );
        const result = yield* store.inspectCheckinsOpenCohort(participantQuery);
        expect(result.enumerationComplete).toBe(extra === 0);
        expect(result.items).toHaveLength(5000);
        const keys = new Set(result.items.map((item) => item.deliveryKey));
        expect(keys.size).toBe(5000);
        expect(keys.has(participantBase)).toBe(true);
        expect(
          keys.has(deliveryKey(participantBase + ":" + String(suffixCount - 1).padStart(43, "0"))),
        ).toBe(true);
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

const cohortIds = Array.from(
  { length: 250 },
  (_, i) => "00000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"),
);

it.effect("walks each sparse participant namespace once for 250 executions", () =>
  Effect.gen(function* () {
    const backing = yield* Unstorage;
    const last = cohortIds[249]!;
    const base = makeCheckinsOpenDeliveryKey(last, "deliver-participant-dm");
    const late = deliveryKey(base + ":" + suffix("last"));
    const marked = deliveryKey(base + ":" + suffix("marked"));
    const unrelated = makeCheckinsOpenDeliveryKey(
      "00000000-0000-4000-8000-000000999999",
      "deliver-participant-dm",
    );
    yield* Effect.promise(() =>
      backing.setItem(deliveryStoragePrefix + late, {
        state: "pending",
        operation: "sendDirectMessage",
        inputHash: "local",
      }),
    );
    yield* Effect.promise(() =>
      backing.setItem(unresolvedDeliveryStoragePrefix + marked, {
        deliveryKey: marked,
        operation: "sendDirectMessage",
      }),
    );
    const calls = new Map<string, number>();
    let starts = 0;
    let returnedKeys = 0;
    const store = yield* makeStore.pipe(
      Effect.provide(
        Unstorage.layer({
          ...backing,
          scanKeys: async (prefix, cursor) => {
            calls.set(prefix, (calls.get(prefix) ?? 0) + 1);
            if (cursor === "0") starts++;
            const page = Number(cursor);
            if (page < 10) return { cursor: String(page + 1), keys: [] };
            const namespace = prefix.startsWith(deliveryStoragePrefix)
              ? deliveryStoragePrefix
              : unresolvedDeliveryStoragePrefix;
            const match = namespace === deliveryStoragePrefix ? late : marked;
            const keys = [base, match, match, unrelated + ":" + suffix("outside")].map(
              (k) => namespace + k,
            );
            const matches = keys.filter((k) => k.startsWith(prefix + ":"));
            returnedKeys += matches.length;
            return { cursor: "0", keys: matches };
          },
        }),
      ),
    );
    const result = yield* store.inspectCheckinsOpenCohort({
      workflowExecutionIds: cohortIds,
      requiredReceipts: [],
    });
    expect(result.enumerationComplete).toBe(true);
    expect(starts).toBe(2);
    expect(returnedKeys).toBe(8);
    expect(result.requestedExecutionCount).toBe(250);
    expect(result.inspectedExecutionCount).toBe(250);
    expect([...calls]).toEqual([
      [deliveryStoragePrefix + participantNamespace, 11],
      [unresolvedDeliveryStoragePrefix + participantNamespace, 11],
    ]);
    expect(
      result.items
        .filter((i) => i.outcome === "unresolved")
        .map((i) => i.deliveryKey)
        .sort(),
    ).toEqual([late, marked].sort());
    expect(result.items).toHaveLength(250 * 11 + 2);
    expect(new Set(result.items.map((i) => i.workflowExecutionId))).toEqual(new Set(cohortIds));
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("counts only represented executions when required keys fill the candidate budget", () =>
  Effect.gen(function* () {
    const store = yield* makeStore;
    const requiredReceipts = Array.from({ length: 5000 }, (_, i) => ({
      ...required,
      actionIdentity: "deliver-participant-dm" as const,
      operation: "sendDirectMessage" as const,
      deliveryKey: deliveryKey(participantBase + ":" + String(i).padStart(43, "0")),
    }));
    const result = yield* store.inspectCheckinsOpenCohort({
      workflowExecutionIds: [executionId, cohortIds[0]!],
      requiredReceipts,
    });
    expect(result.enumerationComplete).toBe(false);
    expect(result.items).toHaveLength(5000);
    expect(new Set(result.items.map((i) => i.workflowExecutionId))).toEqual(new Set([executionId]));
    expect(result.requestedExecutionCount).toBe(2);
    expect(result.inspectedExecutionCount).toBe(1);
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "charges unrelated keys to the global scan budget without counting their executions",
  () =>
    Effect.gen(function* () {
      const backing = yield* Unstorage;
      const other = cohortIds[0]!;
      for (const extra of [0, 1]) {
        const store = yield* makeStore.pipe(
          Effect.provide(
            Unstorage.layer({
              ...backing,
              scanKeys: async (prefix) => ({
                cursor: "0",
                keys: prefix.startsWith(deliveryStoragePrefix)
                  ? Array.from(
                      { length: 4999 },
                      (_, i) => prefix + ":" + other + ":" + String(i).padStart(43, "0"),
                    )
                  : Array.from({ length: 1 + extra }, () => prefix + ":" + executionId),
              }),
            }),
          ),
        );
        const result = yield* store.inspectCheckinsOpenCohort({
          ...participantQuery,
          workflowExecutionIds: [executionId, cohortIds[1]!],
        });
        expect(result.enumerationComplete).toBe(extra === 0);
        expect(result.inspectedExecutionCount).toBe(2);
        expect(new Set(result.items.map((item) => item.workflowExecutionId))).toEqual(
          new Set([executionId, cohortIds[1]!]),
        );
      }
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect(
  "repeats singleton inspection after 5000 unrelated participant deliveries without losing late evidence",
  () =>
    Effect.gen(function* () {
      const backing = yield* Unstorage;
      const other = makeCheckinsOpenDeliveryKey(cohortIds[0]!, "deliver-participant-dm");
      const late = deliveryKey(participantBase + ":" + suffix("late"));
      const marked = deliveryKey(participantBase + ":" + suffix("marker"));
      const unrelated = Array.from(
        { length: 5000 },
        (_, i) => deliveryStoragePrefix + other + ":" + String(i).padStart(43, "0"),
      );
      const keys = [
        ...unrelated,
        deliveryStoragePrefix + late,
        unresolvedDeliveryStoragePrefix + marked,
      ];
      yield* Effect.promise(() =>
        backing.setItem(deliveryStoragePrefix + late, {
          state: "pending",
          operation: "sendDirectMessage",
          inputHash: "local",
        }),
      );
      yield* Effect.promise(() =>
        backing.setItem(unresolvedDeliveryStoragePrefix + marked, {
          deliveryKey: marked,
          operation: "sendDirectMessage",
        }),
      );
      const pages: string[] = [];
      const store = yield* makeStore.pipe(
        Effect.provide(
          Unstorage.layer({
            ...backing,
            scanKeys: async (prefix, cursor, limit) => {
              pages.push(prefix);
              const matching = keys.filter((key) => key.startsWith(prefix + ":"));
              const offset = Number(cursor);
              const next = offset + limit;
              return {
                cursor: next < matching.length ? String(next) : "0",
                keys: matching.slice(offset, next),
              };
            },
          }),
        ),
      );
      const first = yield* store.inspectCheckinsOpenCohort(participantQuery);
      const repeat = yield* store.inspectCheckinsOpenCohort(participantQuery);
      expect(repeat).toEqual(first);
      expect(first.enumerationComplete).toBe(true);
      expect(first.inspectedExecutionCount).toBe(1);
      expect(
        first.items
          .filter((item) => item.outcome === "unresolved")
          .map((item) => item.deliveryKey)
          .sort(),
      ).toEqual([late, marked].sort());
      const expected = [
        deliveryStoragePrefix + participantBase,
        unresolvedDeliveryStoragePrefix + participantBase,
      ];
      expect(pages).toEqual([...expected, ...expected]);
    }).pipe(Effect.provide(Unstorage.memoryLayer)),
);

it.effect("rejects imprecise singleton scan segments and malformed requested suffixes", () =>
  Effect.gen(function* () {
    const backing = yield* Unstorage;
    for (const tail of ["extra:" + suffix("neighbor"), ":short", ":" + suffix("one") + ":extra"]) {
      const store = yield* makeStore.pipe(
        Effect.provide(
          Unstorage.layer({
            ...backing,
            scanKeys: async (prefix) => ({ cursor: "0", keys: [prefix + tail] }),
          }),
        ),
      );
      const result = yield* store.inspectCheckinsOpenCohort(participantQuery);
      expect(result.enumerationComplete).toBe(false);
      expect(
        result.items
          .filter((item) => item.actionIdentity === "deliver-participant-dm")
          .map((item) => item.deliveryKey),
      ).toEqual([participantBase]);
    }
  }).pipe(Effect.provide(Unstorage.memoryLayer)),
);
