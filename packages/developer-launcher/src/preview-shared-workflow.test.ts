import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Cause, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Path } from "effect";
import { it } from "@effect/vitest";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { expect } from "vitest";
import { makeDevelopmentTargetRegistry } from "./preview-targets";
import { makePreviewSessionController } from "./preview-sessions";
import {
  makePreviewSharedWorkflowAdmission,
  previewSharedWorkflowTarget,
  runPreviewSharedWorkflowHttpRequest,
  type PreviewSharedWorkflowGroup,
} from "./preview-shared-workflow";
import { makePreviewWorkflowApiWorkflowRequestRunner } from "./preview-workflow-api-host";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const testGroup = (sessionId: string, generation: number): PreviewSharedWorkflowGroup => ({
  sessionId,
  generation,
  groupId: "workflow-execution",
  endpoint: "https://workflow-api.dev.tiara-stack.moe",
  databaseEndpointIdentity: digest("e"),
  stateIdentity: "tiara-stack-dev-workflows",
  deployedManifestDigest: digest("a"),
  schemaArtifactDigest: digest("d"),
  apiArtifactDigest: digest("b"),
  workflowContractCatalogDigest: digest("c"),
});
const invocationId = "123e4567-e89b-42d3-a456-426614174000";
const oauthClientId = "preview-workflows-client";
const sessionApiEndpoint = "https://session-api.dev.tiara-stack.moe";
const workflowIdentity = "notifications.loadSupportedClients";
const wireVersion = "1";

it("binds the workflow group target to its exact API and database endpoint identities", () => {
  const group = testGroup("123e4567-e89b-42d3-a456-426614174001", 1);
  const target = previewSharedWorkflowTarget(group, workflowIdentity, wireVersion);

  expect(
    previewSharedWorkflowTarget(
      { ...group, endpoint: "https://other-workflow-api.dev.tiara-stack.moe" },
      workflowIdentity,
      wireVersion,
    ),
  ).not.toBe(target);
  expect(
    previewSharedWorkflowTarget(
      { ...group, databaseEndpointIdentity: digest("f") },
      workflowIdentity,
      wireVersion,
    ),
  ).not.toBe(target);
});

const configure = <A, E>(
  run: (now: { value: number }) => Effect.Effect<A, E, SqlClient.SqlClient>,
) => {
  const now = { value: 1_000_000 };
  return run(now).pipe(
    Effect.provide(
      Layer.mergeAll(SqliteClient.layer({ filename: ":memory:" }), NodeServices.layer),
    ),
  );
};

const admitProducer = (now: { value: number }) =>
  Effect.gen(function* () {
    const controller = yield* makePreviewSessionController(() => now.value);
    const targetGroup = testGroup("123e4567-e89b-42d3-a456-426614174001", 1);
    const target = previewSharedWorkflowTarget(targetGroup, workflowIdentity, wireVersion);
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      manifests: {
        "sheet-workflows-api": digest("b"),
        "shared-execution-mode": "producer-only",
        "schema-artifact": digest("d"),
        "workflow-catalog": digest("c"),
      },
      requestedRevision: "revision-a",
      groups: ["workflow-execution"],
      endpoints: [targetGroup.endpoint],
      targets: [target],
    });
    const group = testGroup(created.session.id, created.session.generation);
    const reservation = yield* controller.authorizeCredentialIssue(
      group.sessionId,
      group.generation,
      "sheet-workflows-api",
    );
    yield* controller.registerCredentialIdentity({
      id: group.sessionId,
      generation: group.generation,
      role: "sheet-workflows-api",
      reservationId: reservation.reservationId,
      credentialName: "workload-identity",
      serviceAccount: "tiara-stack-dev/preview-api",
      oauthClientId,
      credentialFile: "/private/session/api/token",
    });
    yield* controller.authorizeWorkEndpoint(
      group.sessionId,
      group.generation,
      created.supervisorIdentity,
      sessionApiEndpoint,
    );
    yield* controller.activate(
      group.sessionId,
      group.generation,
      created.supervisorIdentity,
      "revision-a",
    );
    return { controller, group, target, ownerIdentity: created.ownerIdentity };
  });

it.effect(
  "uses one immutable execution group and original invocation for enqueue and observation",
  () =>
    configure(() =>
      Effect.gen(function* () {
        const { controller, group, target } = yield* admitProducer({ value: 1_000_000 });
        const boundary = makePreviewSharedWorkflowAdmission();
        const operations: Array<{ endpoint: string; invocationId: string; phase: string }> = [];
        const enqueue = yield* boundary.run({
          controller,
          group,
          request: {
            operation: "enqueue",
            workflowIdentity,
            wireVersion,
            oauthClientId,
            invocationId,
            continuationId: null,
            endpoint: sessionApiEndpoint,
            target,
          },
          timeoutMs: 100,
          operation: Effect.sync(() => {
            operations.push({ endpoint: group.endpoint, invocationId, phase: "accepted" });
            return "accepted" as const;
          }),
        });
        const observation = yield* boundary.run({
          controller,
          group: enqueue.group,
          request: {
            operation: "observe",
            workflowIdentity,
            wireVersion,
            oauthClientId,
            invocationId,
            continuationId: null,
            endpoint: sessionApiEndpoint,
            target,
          },
          timeoutMs: 100,
          operation: Effect.sync(() => {
            operations.push({ endpoint: enqueue.group.endpoint, invocationId, phase: "terminal" });
            return "succeeded" as const;
          }),
        });

        expect(enqueue.value).toBe("accepted");
        expect(observation.value).toBe("succeeded");
        expect(operations).toEqual([
          { endpoint: group.endpoint, invocationId, phase: "accepted" },
          { endpoint: group.endpoint, invocationId, phase: "terminal" },
        ]);
        expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      }),
    ),
);

it.effect(
  "binds catalogued HTTP enqueue and get routes to the same invocation and execution target",
  () =>
    configure(() =>
      Effect.gen(function* () {
        const { controller, group } = yield* admitProducer({ value: 1_000_000 });
        const calls: Array<{ method: string; path: string; endpoint: string }> = [];
        const enqueuePath = "/workflows/notifications.loadSupportedClients/v/1/enqueue";
        const getPath = `/workflows/notifications.loadSupportedClients/v/1/runs/${invocationId}/events`;
        const enqueue = yield* runPreviewSharedWorkflowHttpRequest({
          controller,
          group,
          oauthClientId,
          endpoint: sessionApiEndpoint,
          method: "POST",
          path: enqueuePath,
          body: new TextEncoder().encode(
            JSON.stringify({ invocationId, input: { platform: "discord" } }),
          ),
          timeoutMs: 100,
          forward: Effect.sync(() => {
            calls.push({ method: "POST", path: enqueuePath, endpoint: sessionApiEndpoint });
            return { status: 202, body: "accepted" };
          }),
        });
        const observation = yield* runPreviewSharedWorkflowHttpRequest({
          controller,
          group: enqueue.group,
          oauthClientId,
          endpoint: sessionApiEndpoint,
          method: "GET",
          path: getPath,
          timeoutMs: 100,
          forward: Effect.sync(() => {
            calls.push({ method: "GET", path: getPath, endpoint: sessionApiEndpoint });
            return { status: 200, body: "terminal" };
          }),
        });

        expect(enqueue.value).toEqual({ status: 202, body: "accepted" });
        expect(observation.value).toEqual({ status: 200, body: "terminal" });
        expect(calls).toEqual([
          { method: "POST", path: enqueuePath, endpoint: sessionApiEndpoint },
          { method: "GET", path: getPath, endpoint: sessionApiEndpoint },
        ]);
        expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      }),
    ),
);

it.effect("rejects URL-normalized route paths before workflow admission or forwarding", () =>
  configure(() =>
    Effect.gen(function* () {
      const { controller, group } = yield* admitProducer({ value: 1_000_000 });
      const normalizedPath = "/workflows/notifications.loadSupportedClients/v/1/./enqueue";
      let forwarded = false;
      const result = yield* Effect.exit(
        runPreviewSharedWorkflowHttpRequest({
          controller,
          group,
          oauthClientId,
          endpoint: sessionApiEndpoint,
          method: "POST",
          path: normalizedPath,
          body: new TextEncoder().encode(
            JSON.stringify({ invocationId, input: { platform: "discord" } }),
          ),
          timeoutMs: 100,
          forward: Effect.sync(() => {
            forwarded = true;
            return { status: 202 };
          }),
        }),
      );

      expect(Exit.isFailure(result)).toBe(true);
      expect(forwarded).toBe(false);
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
    }),
  ),
);

it.effect(
  "the published API request callback fences and tracks the same enqueue and observation",
  () =>
    configure(() =>
      Effect.gen(function* () {
        const { controller, group } = yield* admitProducer({ value: 1_000_000 });
        const endpoint = { value: undefined as string | undefined };
        const admit = makePreviewWorkflowApiWorkflowRequestRunner({
          controller,
          group,
          oauthClientId,
          endpoint: () => endpoint.value,
        });
        const enqueuePath = "/workflows/notifications.loadSupportedClients/v/1/enqueue";
        const getPath = `/workflows/notifications.loadSupportedClients/v/1/runs/${invocationId}/events`;
        const body = new TextEncoder().encode(
          JSON.stringify({ invocationId, input: { platform: "discord" } }),
        );
        const accepted = new Set<string>();
        let dispatchedBeforePublication = false;

        const beforePublication = yield* Effect.exit(
          admit({
            method: "POST",
            path: enqueuePath,
            body,
            forward: Effect.sync(() => {
              dispatchedBeforePublication = true;
            }),
          }),
        );
        expect(Exit.isFailure(beforePublication)).toBe(true);
        expect(dispatchedBeforePublication).toBe(false);

        endpoint.value = sessionApiEndpoint;
        const enqueue = yield* admit({
          method: "POST",
          path: enqueuePath,
          body,
          forward: Effect.sync(() => {
            accepted.add(invocationId);
            return { status: 202, invocationId };
          }),
        });
        const observation = yield* admit({
          method: "GET",
          path: getPath,
          forward: Effect.sync(() => ({
            status: accepted.has(invocationId) ? 200 : 404,
            invocationId,
          })),
        });

        expect(enqueue.value).toEqual({ status: 202, invocationId });
        expect(observation.value).toEqual({ status: 200, invocationId });
        expect(enqueue.group).toEqual(group);
        expect(observation.group).toEqual(group);
        expect(enqueue.continuationId).toBe(observation.continuationId);
        const repeated = yield* admit({
          method: "GET",
          path: getPath,
          forward: Effect.succeed(200),
        });
        expect(repeated.continuationId).toBe(enqueue.continuationId);
        expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      }),
    ),
);

it.live("returns an ambiguous timeout with the same invocation instead of retrying", () =>
  configure(() =>
    Effect.gen(function* () {
      const { controller, group, target } = yield* admitProducer({ value: 1_000_000 });
      const deferred = yield* Deferred.make<void>();
      const result = yield* Effect.exit(
        makePreviewSharedWorkflowAdmission().run({
          controller,
          group,
          request: {
            operation: "enqueue",
            workflowIdentity,
            wireVersion,
            oauthClientId,
            invocationId,
            continuationId: null,
            endpoint: sessionApiEndpoint,
            target,
          },
          timeoutMs: 20,
          operation: Deferred.await(deferred),
        }),
      );

      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        const failure = result.cause.reasons.find(Cause.isFailReason);
        expect(failure?.error).toMatchObject({
          reason: "transport-timeout",
          invocationId,
          outcome: "unknown",
        });
      }
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
    }),
  ),
);

it.effect("fences a late API request without cancelling accepted shared work", () =>
  configure(() =>
    Effect.gen(function* () {
      const { controller, group, target, ownerIdentity } = yield* admitProducer({
        value: 1_000_000,
      });
      const accepted = yield* Deferred.make<void>();
      const finishResponse = yield* Deferred.make<void>();
      const request = makePreviewSharedWorkflowAdmission().run({
        controller,
        group,
        request: {
          operation: "enqueue",
          workflowIdentity,
          wireVersion,
          oauthClientId,
          invocationId,
          continuationId: null,
          endpoint: sessionApiEndpoint,
          target,
        },
        timeoutMs: 5_000,
        operation: Deferred.succeed(accepted, undefined).pipe(
          Effect.andThen(Deferred.await(finishResponse)),
        ),
      });
      const fiber = yield* Effect.forkChild(request);
      yield* Deferred.await(accepted);
      yield* controller.stop(group.sessionId, ownerIdentity);
      const result = yield* Effect.exit(Fiber.join(fiber));

      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        const failure = result.cause.reasons.find(Cause.isFailReason);
        expect(failure?.error).toMatchObject({
          reason: "session-fenced",
          invocationId,
          outcome: "unknown",
        });
      }
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      yield* Deferred.succeed(finishResponse, undefined);
    }),
  ),
);

it.effect("rejects expired sessions before dispatching a browser request", () =>
  configure(({ value }) =>
    Effect.gen(function* () {
      const now = { value };
      const { controller, group, target } = yield* admitProducer(now);
      now.value += 121_000;
      let dispatched = false;
      const result = yield* Effect.exit(
        makePreviewSharedWorkflowAdmission().run({
          controller,
          group,
          request: {
            operation: "enqueue",
            workflowIdentity,
            wireVersion,
            oauthClientId,
            invocationId,
            continuationId: null,
            endpoint: sessionApiEndpoint,
            target,
          },
          timeoutMs: 100,
          operation: Effect.sync(() => {
            dispatched = true;
          }),
        }),
      );

      expect(Exit.isFailure(result)).toBe(true);
      if (Exit.isFailure(result)) {
        const failure = result.cause.reasons.find(Cause.isFailReason);
        expect(failure?.error).toMatchObject({
          reason: "admission-denied",
          invocationId,
          outcome: "not-sent",
        });
      }
      expect(dispatched).toBe(false);
    }),
  ),
);
it.effect("keeps the root continuation token reusable across repeated explicit observations", () =>
  configure(() =>
    Effect.gen(function* () {
      const { controller, group, target } = yield* admitProducer({ value: 1_000_000 });
      const boundary = makePreviewSharedWorkflowAdmission();
      const operations: Array<{ endpoint: string; invocationId: string; phase: string }> = [];
      const enqueue = yield* boundary.run({
        controller,
        group,
        request: {
          operation: "enqueue",
          workflowIdentity,
          wireVersion,
          oauthClientId,
          invocationId,
          continuationId: null,
          endpoint: sessionApiEndpoint,
          target,
        },
        timeoutMs: 100,
        operation: Effect.sync(() => {
          operations.push({ endpoint: group.endpoint, invocationId, phase: "accepted" });
          return "accepted" as const;
        }),
      });
      const firstObservation = yield* boundary.run({
        controller,
        group: enqueue.group,
        request: {
          operation: "observe",
          workflowIdentity,
          wireVersion,
          oauthClientId,
          invocationId,
          continuationId: enqueue.continuationId,
          endpoint: sessionApiEndpoint,
          target,
        },
        timeoutMs: 100,
        operation: Effect.sync(() => {
          operations.push({
            endpoint: enqueue.group.endpoint,
            invocationId,
            phase: "first-observe",
          });
          return "succeeded" as const;
        }),
      });
      const secondObservation = yield* boundary.run({
        controller,
        group: firstObservation.group,
        request: {
          operation: "observe",
          workflowIdentity,
          wireVersion,
          oauthClientId,
          invocationId,
          continuationId: firstObservation.continuationId,
          endpoint: sessionApiEndpoint,
          target,
        },
        timeoutMs: 100,
        operation: Effect.sync(() => {
          operations.push({
            endpoint: firstObservation.group.endpoint,
            invocationId,
            phase: "second-observe",
          });
          return "succeeded" as const;
        }),
      });

      expect(enqueue.value).toBe("accepted");
      expect(firstObservation.value).toBe("succeeded");
      expect(secondObservation.value).toBe("succeeded");
      expect(firstObservation.continuationId).toBe(enqueue.continuationId);
      expect(secondObservation.continuationId).toBe(enqueue.continuationId);
      expect(operations).toEqual([
        { endpoint: group.endpoint, invocationId, phase: "accepted" },
        { endpoint: group.endpoint, invocationId, phase: "first-observe" },
        { endpoint: group.endpoint, invocationId, phase: "second-observe" },
      ]);
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
    }),
  ),
);

const boundRequest = (target: string) => ({
  workflowIdentity,
  wireVersion,
  oauthClientId,
  invocationId,
  endpoint: sessionApiEndpoint,
  target,
});
it.effect("refuses substituted observations and child tokens before forwarding", () =>
  configure((now) =>
    Effect.gen(function* () {
      const { controller, group, target } = yield* admitProducer(now);
      const sql = yield* SqlClient.SqlClient;
      const boundary = makePreviewSharedWorkflowAdmission();
      const request = boundRequest(target);
      const base = { controller, group, timeoutMs: 100 };
      const root = yield* boundary.run({
        ...base,
        request: { ...request, operation: "enqueue", continuationId: null },
        operation: Effect.void,
      });
      const observe = {
        ...request,
        operation: "observe" as const,
        continuationId: root.continuationId,
      };
      const child = yield* boundary.run({
        ...base,
        request: observe,
        operation: Effect.gen(function* () {
          const [row] =
            yield* sql`SELECT * FROM preview_session_work_items WHERE settled_at IS NULL`;
          expect(row).toMatchObject({
            target_mode: "read",
            target_kind: "logical",
            target_reserved: 0,
            continuation_id: root.continuationId,
          });
          return String(row?.admission_id);
        }),
      });
      expect(child.value).not.toBe(root.continuationId);
      let calls = 0;
      const operation = Effect.sync(() => {
        calls++;
      });
      for (const patch of [
        { continuationId: child.value },
        { oauthClientId: "wrong" },
        { invocationId: "123e4567-e89b-42d3-a456-426614174008" },
        { target: target + "x" },
        { endpoint: group.endpoint },
        { operation: "enqueue" as const },
      ]) {
        expect(
          yield* Effect.flip(
            boundary.run({ ...base, request: { ...observe, ...patch }, operation }),
          ),
        ).toMatchObject({ outcome: "not-sent" });
      }
      const other = yield* admitProducer(now);
      expect(
        yield* Effect.isFailure(
          boundary.run({ ...base, group: other.group, request: observe, operation }),
        ),
      ).toBe(true);
      expect(calls).toBe(0);
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      expect((yield* sql`SELECT admission_id FROM preview_session_work_items`).length).toBe(2);
    }),
  ),
);

for (const collision of ["target", "resourceId"] as const) {
  it.effect("holds registered workflow-shaped " + collision + " before forwarding or lookup", () =>
    configure((now) =>
      Effect.gen(function* () {
        const { controller, group, target } = yield* admitProducer(now);
        const registry = yield* makeDevelopmentTargetRegistry("synthetic");
        const boundary = makePreviewSharedWorkflowAdmission();
        const request = {
          ...boundRequest(target),
          operation: "enqueue" as const,
          continuationId: null,
        };
        const root = yield* boundary.run({
          controller,
          group,
          request,
          timeoutMs: 100,
          operation: Effect.void,
        });
        yield* registry.registerVerified({
          target: "sheet",
          resourceId: "physical",
          kind: "spreadsheet",
          credentialIdentity: "synthetic",
          verifiedAt: now.value,
          permissionChecks: { read: true, write: true },
          [collision]: target,
        });
        let calls = 0;
        const operation = Effect.sync(() => {
          calls++;
        });
        for (const update of [
          {},
          { operation: "observe" as const, continuationId: root.continuationId },
          { operation: "observe" as const },
        ]) {
          expect(
            yield* Effect.flip(
              boundary.run({
                controller,
                group,
                request: { ...request, ...update },
                timeoutMs: 100,
                operation,
              }),
            ),
          ).toMatchObject({ reason: "admission-denied", outcome: "not-sent" });
        }
        const forged = {
          sessionId: group.sessionId,
          generation: group.generation,
          role: "sheet-workflows-api" as const,
          groupId: group.groupId,
          ...request,
          logicalWorkflowTarget: true,
          targetMode: "read",
        };
        expect(yield* Effect.isFailure(controller.admitWorkload(forged))).toBe(true);
        expect(calls).toBe(0);
        expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      }),
    ),
  );
}
const directAdmission = (group: PreviewSharedWorkflowGroup, target: string) => ({
  sessionId: group.sessionId,
  generation: group.generation,
  role: "sheet-workflows-api" as const,
  groupId: group.groupId,
  ...boundRequest(target),
  continuationId: null,
  logicalWorkflowTarget: true,
  targetMode: "read",
});

for (const count of [1, 2]) {
  it.effect(`filters ${count} direct roots before selecting a shared observation`, () =>
    configure((now) =>
      Effect.gen(function* () {
        const { controller, group, target } = yield* admitProducer(now);
        const direct = directAdmission(group, target);
        const base = { controller, group, timeoutMs: 100 };
        const boundary = makePreviewSharedWorkflowAdmission();
        const request = {
          ...boundRequest(target),
          continuationId: null,
          operation: "observe" as const,
        };
        for (let index = 0; index < count; index++) {
          const row = yield* controller.admitWorkload(direct);
          yield* controller.settleWorkload(row);
          if (index === 0)
            expect((yield* controller.findWorkloadAdmission(direct)).admissionId).toBe(
              row.admissionId,
            );
        }
        let forwarded = 0;
        const observe = boundary.run({
          ...base,
          request,
          operation: Effect.sync(() => {
            forwarded++;
          }),
        });
        expect(yield* Effect.isFailure(observe)).toBe(true);
        expect(forwarded).toBe(0);
        const root = yield* boundary.run({
          ...base,
          request: { ...request, operation: "enqueue" },
          operation: Effect.void,
        });
        expect(yield* Effect.isFailure(controller.findWorkloadAdmission(direct))).toBe(true);
        expect((yield* observe).continuationId).toBe(root.continuationId);
        expect(forwarded).toBe(1);
        expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
      }),
    ),
  );
}

it.effect("keeps direct work distinct and refuses ambiguous automatic root selection", () =>
  configure((now) =>
    Effect.gen(function* () {
      const { controller, group, target } = yield* admitProducer(now);
      const direct = directAdmission(group, target);
      const root = yield* controller.admitWorkload(direct);
      expect(root).not.toHaveProperty("targetMode");
      expect(root).not.toHaveProperty("logicalWorkflowTarget");
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql`SELECT target_kind,target_mode FROM preview_session_work_items`).toEqual([
        { target_kind: "unknown", target_mode: "write" },
      ]);
      yield* controller.settleWorkload(root);
      const boundary = makePreviewSharedWorkflowAdmission();
      const observe = {
        ...boundRequest(target),
        operation: "observe" as const,
        continuationId: root.admissionId,
      };
      const base = { controller, group, timeoutMs: 100, operation: Effect.die("must not forward") };
      expect(yield* Effect.isFailure(boundary.run({ ...base, request: observe }))).toBe(true);
      const second = yield* controller.admitWorkload(direct);
      yield* controller.settleWorkload(second);
      expect(yield* Effect.isFailure(controller.findWorkloadAdmission(direct))).toBe(true);
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
    }),
  ),
);

it.live(
  "upgrades a legacy root on the same SQLite file and keeps child tokens unusable after reopen",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workflow-root-" });
        const filename = path.join(directory, "ledger.sqlite");
        const connect = <A, E>(operation: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          Effect.scoped(operation.pipe(Effect.provide(SqliteClient.layer({ filename }))));
        const now = { value: 1000000 };
        const boundary = makePreviewSharedWorkflowAdmission();
        const { group, target, token } = yield* connect(
          Effect.gen(function* () {
            const { controller, group, target } = yield* admitProducer(now);
            const root = yield* boundary.run({
              controller,
              group,
              request: { ...boundRequest(target), operation: "enqueue", continuationId: null },
              timeoutMs: 100,
              operation: Effect.void,
            });
            // Reproduce the parent ledger shape, keeping the original controller-issued row.
            const sql = yield* SqlClient.SqlClient;
            yield* sql`ALTER TABLE preview_session_work_items DROP COLUMN admission_route`;
            yield* sql`ALTER TABLE preview_session_work_items DROP COLUMN target_mode`;
            yield* sql`ALTER TABLE preview_session_work_items DROP COLUMN target_kind`;
            yield* sql`ALTER TABLE preview_session_work_items DROP COLUMN target_reserved`;
            return { group, target, token: root.continuationId };
          }),
        );
        const request = {
          ...boundRequest(target),
          operation: "observe" as const,
          continuationId: null,
        };
        const child = yield* connect(
          Effect.gen(function* () {
            const controller = yield* makePreviewSessionController(() => now.value);
            const sql = yield* SqlClient.SqlClient;
            const direct = yield* controller.admitWorkload(directAdmission(group, target));
            yield* controller.settleWorkload(direct);
            const result = yield* boundary.run({
              controller,
              group,
              request,
              timeoutMs: 100,
              operation: Effect.void,
            });
            expect(result.continuationId).toBe(token);
            const rows =
              yield* sql`SELECT admission_id FROM preview_session_work_items WHERE continuation_id=${token} AND target_mode='read' AND settled_at IS NOT NULL`;
            expect(rows).toHaveLength(1);
            return String(rows[0]?.admission_id);
          }),
        );
        yield* connect(
          Effect.gen(function* () {
            const controller = yield* makePreviewSessionController(() => now.value);
            const base = { controller, group, timeoutMs: 100 };
            expect(
              yield* Effect.isFailure(
                boundary.run({
                  ...base,
                  request: { ...request, continuationId: child },
                  operation: Effect.die("child forwarded"),
                }),
              ),
            ).toBe(true);
            expect(
              (yield* boundary.run({
                ...base,
                request: { ...request, continuationId: token },
                operation: Effect.void,
              })).continuationId,
            ).toBe(token);
            yield* boundary.run({
              ...base,
              request: { ...request, operation: "enqueue" },
              operation: Effect.void,
            });
            expect(
              yield* Effect.isFailure(
                boundary.run({
                  ...base,
                  request,
                  operation: Effect.die("legacy and shared ambiguity forwarded"),
                }),
              ),
            ).toBe(true);
            expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
          }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("requires one root for implicit observation and preserves explicit roots", () =>
  configure((now) =>
    Effect.gen(function* () {
      const { controller, group, target } = yield* admitProducer(now);
      const boundary = makePreviewSharedWorkflowAdmission();
      const base = { controller, group, timeoutMs: 100 };
      const request = {
        ...boundRequest(target),
        operation: "enqueue" as const,
        continuationId: null,
      };
      const enqueue = boundary.run({ ...base, request, operation: Effect.void });
      const first = yield* enqueue;
      const second = yield* enqueue;
      expect(second.continuationId).not.toBe(first.continuationId);
      const observe = { ...request, operation: "observe" as const };
      expect(
        yield* Effect.isFailure(
          boundary.run({
            ...base,
            request: observe,
            operation: Effect.die("ambiguous observation forwarded"),
          }),
        ),
      ).toBe(true);
      expect(
        (yield* boundary.run({
          ...base,
          request: { ...observe, continuationId: first.continuationId },
          operation: Effect.void,
        })).continuationId,
      ).toBe(first.continuationId);
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
    }),
  ),
);

it.effect("rejects an incompatible producer catalog even when the target is allowed", () =>
  configure((now) =>
    Effect.gen(function* () {
      const { controller, group, target } = yield* admitProducer(now);
      // The logical key includes a digest prefix. The session must check the full digest.
      const changed = {
        ...group,
        workflowContractCatalogDigest: group.workflowContractCatalogDigest.slice(0, -1) + "a",
      };
      expect(previewSharedWorkflowTarget(changed, workflowIdentity, wireVersion)).toBe(target);
      expect(
        yield* Effect.flip(
          makePreviewSharedWorkflowAdmission().run({
            controller,
            group: changed,
            request: { ...boundRequest(target), operation: "enqueue", continuationId: null },
            timeoutMs: 100,
            operation: Effect.die("catalog mismatch forwarded"),
          }),
        ),
      ).toMatchObject({ outcome: "not-sent" });
      expect((yield* controller.status(group.sessionId)).unsettled).toBe(0);
    }),
  ),
);
