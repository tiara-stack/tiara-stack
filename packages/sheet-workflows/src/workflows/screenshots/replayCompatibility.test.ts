import { MalformedMessage } from "effect/unstable/cluster/ClusterError";
import { make as shard } from "effect/unstable/cluster/ShardId";
import { join } from "node:path";
import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Cause, Effect, Schedule, FileSystem, Layer, Schema } from "effect";
import {
  ClusterWorkflowEngine,
  RunnerHealth,
  Runners,
  Sharding,
  ShardingConfig,
} from "effect/unstable/cluster";
import { WorkflowEngine } from "effect/unstable/workflow";
import { ActionContext, clusterWorkflowStorageLayer, makeAction } from "effect-zero-workflow";
import { InteractiveDeclaredFailure, ScreenshotsCaptureAndDeliver } from "sheet-workflow-contracts";
import { EffectivePrincipal } from "sheet-auth/identity";
import { ScreenshotSourceOperations } from "./service";
import { ResolveScreenshotSourceAction, CaptureAndDeliverScreenshotAction } from "./definition";
import { makeScreenshotActionKey } from "./keys";
import { normalizeScreenshotReplayTarget, ScreenshotExecution } from "./schema";
import { makeGoogleEmbeddedTableUrl } from "./sourceProvider";

const actionContext = {
  query: () => Effect.die("unused"),
  mutate: () => Effect.die("unused"),
};

const screenshotExecution = Schema.decodeUnknownSync(ScreenshotExecution)({
  invocationId: "27326d65-56cf-419e-8f8c-5e0802e8ec0c",
  input: Schema.decodeUnknownSync(ScreenshotsCaptureAndDeliver.input)({
    workspaceId: "workspace-1",
    responseReference: "response-1",
    conversationName: "alpha",
    day: 2,
  }),
  principal: Schema.decodeUnknownSync(EffectivePrincipal)({
    kind: "user",
    userId: "user-1",
    discordAccount: { accountId: "discord-user-1" },
  }),
});

const shardingConfigLayer = ShardingConfig.layer({
  shardsPerGroup: 1,
  availableShardGroups: ["dispatch", "browser"],
  assignedShardGroups: ["dispatch", "browser"],
  entityMessagePollInterval: "10 millis",
  entityReplyPollInterval: "1 millis",
  refreshAssignmentsInterval: "10 millis",
  simulateRemoteSerialization: true,
});

const sqliteClusterLayer = (filename: string) => {
  const storageLayer = clusterWorkflowStorageLayer({
    prefix: "screenshot_replay",
  }).pipe(
    Layer.provide(
      Layer.mergeAll(SqliteClient.layer({ filename }), NodeServices.layer, shardingConfigLayer),
    ),
  );

  return Sharding.layer.pipe(
    Layer.provideMerge(Runners.layerNoop),
    Layer.provideMerge(storageLayer),
    Layer.provide(RunnerHealth.layerNoop),
    Layer.provide(shardingConfigLayer),
  );
};

// Freeze the pre-change wire contract and key independently of the current action.
const historical = (url: string, onResolve: () => void) =>
  makeAction({
    name: "screenshots.captureAndDeliver.resolve-screenshot-source",
    version: "2",
    shardGroup: "dispatch",
    input: ScreenshotExecution,
    success: Schema.Struct({
      url: Schema.String.check(
        Schema.isMaxLength(2048),
        Schema.makeFilter((value) => URL.parse(value)?.origin === "https://docs.google.com"),
      ),
    }),
    error: InteractiveDeclaredFailure,
    idempotencyKey: ({ invocationId }) =>
      "screenshots.captureAndDeliver:1:resolve-screenshot-source:2:" + invocationId,
    execute: () =>
      Effect.sync(() => {
        onResolve();
        return { url };
      }),
  });

const run = (
  filename: string,
  action: ReturnType<typeof historical> | typeof ResolveScreenshotSourceAction,
  resolve: ScreenshotSourceOperations["Service"]["resolve"],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      const context = yield* Layer.buildWithMemoMap(
        sqliteClusterLayer(filename),
        Layer.makeMemoMapUnsafe(),
        scope,
      );
      const engine = yield* ClusterWorkflowEngine.make.pipe(Effect.provideContext(context));
      const registration = action
        .toLayer()
        .pipe(
          Layer.provide(
            Layer.mergeAll(
              ActionContext.testLayer(actionContext),
              Layer.succeed(WorkflowEngine.WorkflowEngine, engine),
              ScreenshotSourceOperations.testLayer({ resolve }),
            ),
          ),
        );
      yield* Layer.buildWithMemoMap(registration, Layer.makeMemoMapUnsafe(), scope);
      const sharding = yield* Sharding.Sharding.pipe(Effect.provideContext(context));
      yield* Effect.sync(() => sharding.hasShardId(shard("dispatch", 1))).pipe(
        Effect.repeat({ until: (ready) => ready, schedule: Schedule.spaced("5 millis") }),
        Effect.timeout("3 seconds"),
      );
      return yield* action
        .await(screenshotExecution)
        .pipe(
          Effect.provideService(WorkflowEngine.WorkflowEngine, engine),
          Effect.timeout("5 seconds"),
        );
    }),
  );

for (const mode of ["legacy", "bound", "invalid"]) {
  it.live(
    "reopens the stored screenshot source without resolving again: " + mode,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* Effect.scoped(
          Effect.gen(function* () {
            const root = yield* fs.makeTempDirectoryScoped();
            const file = join(root, "workflow.sqlite");
            const url =
              mode === "invalid"
                ? "https://docs.google.com/render"
                : "https://docs.google.com/spreadsheets/d/sheet-original/htmlembed?single=true&gid=42&range=B2%3AD4&widget=false&chrome=false&headers=false";
            const target = {
              spreadsheetId: "sheet-original",
              url: makeGoogleEmbeddedTableUrl("sheet-original", 42, "B2:D4"),
            };
            let initial = 0,
              repeated = 0;
            const legacy = historical(url, () => {
              initial++;
            });
            expect(yield* legacy.workflow.executionId(screenshotExecution)).toBe(
              yield* ResolveScreenshotSourceAction.workflow.executionId(screenshotExecution),
            );
            expect(
              makeScreenshotActionKey(
                screenshotExecution.invocationId,
                "capture-and-deliver-screenshot",
              ),
            ).toBe(
              "screenshots.captureAndDeliver:1:capture-and-deliver-screenshot:2:" +
                screenshotExecution.invocationId,
            );
            const first = yield* run(
              file,
              mode === "bound" ? ResolveScreenshotSourceAction : legacy,
              () =>
                Effect.sync(() => {
                  initial++;
                  return target;
                }),
            );
            expect(first).toEqual(mode === "bound" ? target : { url });
            expect(initial).toBe(1);
            expect(yield* fs.exists(file)).toBe(true);
            const replay = yield* Effect.exit(
              run(file, ResolveScreenshotSourceAction, () =>
                Effect.sync(() => {
                  repeated++;
                  return {
                    ...target,
                    spreadsheetId: "other",
                    url: makeGoogleEmbeddedTableUrl("other", 42, "B2:D4"),
                  };
                }),
              ),
            );
            expect(repeated).toBe(0);
            expect(initial).toBe(1);
            if (mode === "invalid") {
              expect(replay._tag).toBe("Failure");
              if (replay._tag === "Failure")
                expect(
                  replay.cause.reasons.some(
                    (reason) => Cause.isDieReason(reason) && MalformedMessage.is(reason.defect),
                  ),
                ).toBe(true);
            } else {
              if (replay._tag === "Failure") return yield* Effect.failCause(replay.cause);
              expect(replay.value).toEqual(first);
              expect(yield* normalizeScreenshotReplayTarget(replay.value)).toEqual(target);
              const capture = CaptureAndDeliverScreenshotAction.workflow.payloadSchema;
              expect(Schema.is(capture)({ ...screenshotExecution, target: replay.value })).toBe(
                true,
              );
              expect(
                Schema.is(capture)({
                  ...screenshotExecution,
                  target: { ...target, spreadsheetId: "other" },
                }),
              ).toBe(false);
            }
            return root;
          }),
        );
        expect(yield* fs.exists(directory)).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
    30000,
  );
}
