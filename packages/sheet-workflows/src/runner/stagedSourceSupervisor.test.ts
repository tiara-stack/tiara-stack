import { ownedRunnerHealthRoutesWithSource, runnerHealthRoutes } from "./sourceHttp";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { createHash, randomUUID } from "node:crypto";
import { join, relative } from "node:path";
import {
  Cause,
  Clock,
  ConfigProvider,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Stream,
} from "effect";
import { TestClock as TestClockService } from "effect/testing";
import { ChildProcessSpawner } from "effect/unstable/process";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerResponse,
  HttpServerRequest,
} from "effect/unstable/http";
import { describe, expect } from "vitest";
import {
  stagedSourceDigestInput,
  stagedSourceActivationTimeouts,
  type StagedRunnerSnapshotIdentity,
  type StagedSourceFile,
  type StagedSourceSnapshot,
} from "sheet-workflow-contracts";
import {
  RunnerSourceProcessController,
  RunnerSourceRuntime,
  RunnerSourceRuntimeLive,
  RunnerSourceSnapshotAuthorizer,
  RunnerSourceSupervisorError,
  RunnerSourceSupervisor,
  RunnerSourceSupervisorLive,
  runnerSourceSnapshotRoutesLayer,
  runnerSourceIdentityKey,
  runnerSourceRevisionKey,
  type RunnerSourceSnapshotAuthorizerApi,
  type RunnerSourceSnapshotActivationAuthorityApi,
  type RunnerSourceSupervisorApi,
  type RunnerSourceRuntimeApi,
} from "./stagedSourceSupervisor";

const utf8File = (path: string, content: string): StagedSourceFile => ({
  path,
  contentEncoding: "utf8",
  content,
  mode: 0o644,
});

const snapshot = (
  revision: string,
  additionalFiles: ReadonlyArray<StagedSourceFile> = [],
): StagedSourceSnapshot => {
  const files = [
    utf8File("package.json", '{"name":"workspace"}'),
    utf8File("pnpm-lock.yaml", "lockfileVersion: '9.0'"),
    ...additionalFiles,
  ];
  return {
    revision,
    files,
    completion: {
      expectedFileCount: files.length,
      filesDigest: createHash("sha256")
        .update(stagedSourceDigestInput(revision, files))
        .digest("hex"),
    },
  };
};

const sourceIdentity: StagedRunnerSnapshotIdentity = {
  sessionId: "session-1",
  generation: 1,
  role: "ordinary-runner",
};
const sourceIdentityReordered: StagedRunnerSnapshotIdentity = {
  role: "ordinary-runner",
  generation: 1,
  sessionId: "session-1",
};
const browserIdentity: StagedRunnerSnapshotIdentity = {
  sessionId: "session-1",
  generation: 1,
  role: "browser-runner",
};
const identityKey = runnerSourceIdentityKey(sourceIdentity);
const runtimeStorageDefaults = {
  estimatePreparedSnapshotBytes: () => Effect.succeed(1_000),
  isRevisionSafelyReclaimable: () => Effect.succeed(true),
};

const revisionDirectory = (
  candidate: StagedSourceSnapshot,
  identity: StagedRunnerSnapshotIdentity = sourceIdentity,
) => runnerSourceRevisionKey(identity, candidate.revision, candidate.completion.filesDigest);
const revisionRoot = (workspaceRoot: string, candidate: StagedSourceSnapshot) =>
  join(workspaceRoot, "staged", identityKey, revisionDirectory(candidate));

const supervisorEnvironment = (
  workspaceRoot: string,
  runtime: RunnerSourceRuntimeApi,
  maxStagedStorageBytes?: number,
  replacementAuthority:
    | RunnerSourceSnapshotActivationAuthorityApi["authorizeActivation"]
    | null = () => Effect.void,
) =>
  RunnerSourceSupervisorLive({
    stagedRoot: join(workspaceRoot, "staged"),
    activeRoot: join(workspaceRoot, "active"),
    workspaceRoot,
    ...(maxStagedStorageBytes === undefined ? {} : { maxStagedStorageBytes }),
    ...(replacementAuthority === null ? {} : { authorizeActivation: replacementAuthority }),
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeFileSystem.layer,
        NodePath.layer,
        Layer.sync(RunnerSourceRuntime, () => runtime),
      ),
    ),
  );

const activateInEnvironment = (
  environment: ReturnType<typeof supervisorEnvironment>,
  candidate: StagedSourceSnapshot,
  identity: StagedRunnerSnapshotIdentity = sourceIdentity,
) =>
  Effect.gen(function* () {
    const supervisor = yield* RunnerSourceSupervisor;
    return yield* supervisor.activate({ identity, snapshot: candidate });
  }).pipe(Effect.provide(environment));

const testFileSystemLayer = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);

describe("runner staged-source supervisor", () => {
  it.live("isolates browser source state and readiness from the ordinary runner", () =>
    Effect.gen(function* () {
      expect(runnerSourceIdentityKey(browserIdentity)).not.toBe(
        runnerSourceIdentityKey(sourceIdentity),
      );
      expect(runnerSourceRevisionKey(browserIdentity, "r1", "d".repeat(64))).not.toBe(
        runnerSourceRevisionKey(sourceIdentity, "r1", "d".repeat(64)),
      );

      const workspaceRoot = join("/tmp", `browser-runner-source-${randomUUID()}`);
      let ready = false;
      const environment = supervisorEnvironment(workspaceRoot, {
        estimatePreparedSnapshotBytes: () => Effect.succeed(1),
        prepareSnapshot: () => Effect.void,
        restart: ({ identity }) =>
          Effect.sync(() => {
            expect(identity.role).toBe("browser-runner");
          }),
        verifyReadiness: ({ identity }) =>
          Effect.sync(() => identity.role === "browser-runner" && ready),
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const candidate = snapshot("browser-r1");
      const failed = yield* activateInEnvironment(environment, candidate, browserIdentity);
      expect(failed.unavailableRoles).toEqual(["browser-runner"]);
      expect(failed.activeRevision).toBe("browser-r1");

      ready = true;
      const recovered = yield* activateInEnvironment(environment, candidate, browserIdentity);
      expect(recovered).toMatchObject({
        requestedRevision: "browser-r1",
        activeRevision: "browser-r1",
        unavailableRoles: [],
        failure: null,
      });
      expect(yield* fileSystem.exists(join(workspaceRoot, "staged", identityKey))).toBe(false);
      expect(
        yield* fileSystem.exists(
          join(workspaceRoot, "staged", runnerSourceIdentityKey(browserIdentity)),
        ),
      ).toBe(true);
    }).pipe(Effect.provide(testFileSystemLayer)),
  );

  it.live(
    "rejects staged browser profile aliases before writing or activating the selected runner",
    () => {
      const workspaceRoot = join("/tmp", `browser-runner-private-state-${randomUUID()}`);
      return Effect.gen(function* () {
        let preparationCalls = 0;
        let runtimeCalls = 0;
        const environment = supervisorEnvironment(workspaceRoot, {
          ...runtimeStorageDefaults,
          prepareSnapshot: () => {
            preparationCalls += 1;
            return Effect.void;
          },
          restart: () => {
            runtimeCalls += 1;
            return Effect.void;
          },
          verifyReadiness: () => {
            runtimeCalls += 1;
            return Effect.succeed(true);
          },
        });
        const fileSystem = yield* FileSystem.FileSystem;
        const candidates = [
          snapshot("browser-private-state", [
            utf8File(".config/google-chrome/Default/Cookies", "synthetic cookie bytes"),
          ]),
          snapshot("browser-auth-state-file", [
            utf8File("tests/fixtures/authState.json", "synthetic state bytes"),
          ]),
          snapshot("browser-playwright-auth-state-alias", [
            utf8File("playwright/auth/user.json", "synthetic state bytes"),
          ]),
          snapshot("browser-nested-playwright-auth-state-alias", [
            utf8File("packages/sheet-workflows/Playwright/Auth/USER.JSON", "synthetic state bytes"),
          ]),
          snapshot("browser-storage-state-file", [
            utf8File("tests/fixtures/storageState.json", "synthetic state bytes"),
          ]),
          snapshot("browser-cookie-artifact", [
            utf8File("tests/fixtures/cookies.sqlite", "synthetic cookie bytes"),
          ]),
          snapshot("browser-state-named-directory-json", [
            utf8File(
              "packages/sheet-workflows/src/authState/session.json",
              "synthetic state bytes",
            ),
          ]),
          snapshot("browser-state-named-directory-sqlite", [
            utf8File(
              "packages/sheet-workflows/src/storage-state/session.sqlite",
              "synthetic state bytes",
            ),
          ]),
          snapshot("browser-profile-login-data", [
            utf8File("tmp/profile/Default/Login Data", "synthetic profile bytes"),
          ]),
          snapshot("browser-profile-login-data-companion", [
            utf8File("tmp/profile/Default/Login Data-journal", "synthetic profile bytes"),
          ]),
          snapshot("browser-profile-web-data-companion", [
            utf8File("tmp/profile/Default/Web Data-wal", "synthetic profile bytes"),
          ]),
          snapshot("browser-profile-local-storage", [
            utf8File(
              "tmp/profile/Default/LOCAL STORAGE/leveldb/000003.log",
              "synthetic profile bytes",
            ),
          ]),
          snapshot("browser-profile-session-storage", [
            utf8File("tmp/profile/Default/Session Storage/000001", "synthetic profile bytes"),
          ]),
          snapshot("browser-profile-indexeddb", [
            utf8File(
              "tmp/profile/Default/IndexedDB/https_example_0.indexeddb.leveldb/000003.log",
              "synthetic profile bytes",
            ),
          ]),
          snapshot("browser-playwright-auth-admin-alias", [
            utf8File("Playwright/Auth/admin.json", "synthetic state bytes"),
          ]),
          snapshot("browser-nested-playwright-auth-admin-alias", [
            utf8File(
              "packages/sheet-workflows/playwright/auth/nested/Admin.JSON",
              "synthetic state bytes",
            ),
          ]),
          snapshot("browser-drive-profile-alias", [
            utf8File(
              "C:\\Users\\dev\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Cookies",
              "synthetic cookie bytes",
            ),
          ]),
          snapshot("browser-unc-profile-alias", [
            utf8File("\\\\server\\share\\playwright\\.auth\\user.json", "synthetic state"),
          ]),
          snapshot("browser-traversal-alias", [
            utf8File("..\\..\\private\\Cookies", "synthetic cookie bytes"),
          ]),
          snapshot("browser-binary-alias", [
            utf8File("browser-binaries/chromium", "synthetic binary bytes"),
          ]),
          snapshot("browser-aliased-state", [
            utf8File("packages/sheet-workflows\\playwright\\.auth\\user.json", "synthetic state"),
          ]),
        ];

        for (const candidate of candidates) {
          const status = yield* activateInEnvironment(environment, candidate, browserIdentity);
          expect(status).toMatchObject({
            requestedRevision: candidate.revision,
            activeRevision: null,
            unavailableRoles: ["browser-runner"],
            failure: "excluded-or-unsafe-path",
          });
        }

        expect(preparationCalls).toBe(0);
        expect(runtimeCalls).toBe(0);
        expect(
          yield* fileSystem.exists(
            join(workspaceRoot, "staged", runnerSourceIdentityKey(browserIdentity)),
          ),
        ).toBe(false);
        expect(
          yield* fileSystem.exists(
            join(workspaceRoot, "active", runnerSourceIdentityKey(browserIdentity)),
          ),
        ).toBe(false);
      }).pipe(Effect.provide(testFileSystemLayer));
    },
  );

  it.live("stages legitimate auth and cookies source modules", () => {
    const workspaceRoot = join("/tmp", `browser-runner-source-modules-${randomUUID()}`);
    return Effect.gen(function* () {
      let preparationCalls = 0;
      const environment = supervisorEnvironment(workspaceRoot, {
        ...runtimeStorageDefaults,
        prepareSnapshot: () => {
          preparationCalls += 1;
          return Effect.void;
        },
        restart: () => Effect.void,
        verifyReadiness: () => Effect.succeed(true),
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const candidate = snapshot("browser-source-modules", [
        utf8File("packages/sheet-workflows/src/authState.ts", "export const authState = true;"),
        utf8File(
          "packages/sheet-workflows/src/authState/index.ts",
          "export const authStateModule = true;",
        ),
        utf8File(
          "packages/sheet-workflows/src/STORAGE-STATE/Store.mts",
          "export const storageStateStore = {};",
        ),
        utf8File(
          "packages/sheet-workflows/src/cookies/index.ts",
          "export const cookies = [] as const;",
        ),
        utf8File("packages/sheet-workflows/playwright/auth/admin.ts", "export const auth = true;"),
        utf8File("tmp/profile/Default/Local Storage/index.ts", "export const localStore = true;"),
      ]);
      const status = yield* activateInEnvironment(environment, candidate, browserIdentity);

      expect(status).toMatchObject({
        requestedRevision: "browser-source-modules",
        activeRevision: "browser-source-modules",
        unavailableRoles: [],
        failure: null,
      });
      expect(preparationCalls).toBe(1);
      const activeRoot = join(workspaceRoot, "active", runnerSourceIdentityKey(browserIdentity));
      expect(
        yield* fileSystem.readFileString(
          join(activeRoot, "current/packages/sheet-workflows/src/authState.ts"),
        ),
      ).toContain("authState");
      expect(
        yield* fileSystem.readFileString(
          join(activeRoot, "current/packages/sheet-workflows/src/authState/index.ts"),
        ),
      ).toContain("authStateModule");
      expect(
        yield* fileSystem.readFileString(
          join(activeRoot, "current/packages/sheet-workflows/src/STORAGE-STATE/Store.mts"),
        ),
      ).toContain("storageStateStore");
      expect(
        yield* fileSystem.readFileString(
          join(activeRoot, "current/packages/sheet-workflows/src/cookies/index.ts"),
        ),
      ).toContain("cookies");
      expect(
        yield* fileSystem.readFileString(
          join(activeRoot, "current/packages/sheet-workflows/playwright/auth/admin.ts"),
        ),
      ).toContain("auth");
      expect(
        yield* fileSystem.readFileString(
          join(activeRoot, "current/tmp/profile/Default/Local Storage/index.ts"),
        ),
      ).toContain("localStore");
    }).pipe(
      Effect.provide(testFileSystemLayer),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("skips the snapshot root prepare sentinel and runs pending dependency setup", () => {
    const sourceRoot = join("/tmp", `runner-source-install-${randomUUID()}`);
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const commands: Array<string> = [];
      const spawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = {
        spawn: () => Effect.die("spawn is not used by the install contract test"),
        exitCode: (command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand")
              return yield* Effect.die("expected a standard pnpm command");
            expect(command.command).toBe("pnpm");
            expect(command.options.stdout).toBe("ignore");
            expect(command.options.stderr).toBe("ignore");
            expect(command.options.env?.pnpm_config_side_effects_cache_readonly).toBe("true");
            const cwd = command.options.cwd ?? sourceRoot;
            const rootManifest = JSON.parse(
              yield* fileSystem.readFileString(join(cwd, "package.json")),
            );
            if (command.args[0] === "install") {
              commands.push("install");
              expect(command.args).toEqual([
                "install",
                "--offline",
                "--frozen-lockfile",
                "--frozen-store",
                "--filter",
                "sheet-workflows...",
                "--prod",
                "--ignore-scripts",
              ]);
              if (
                rootManifest.scripts?.prepare !== undefined &&
                !command.args.includes("--ignore-scripts")
              )
                yield* fileSystem.writeFileString(join(cwd, "root-prepare-ran"), "executed");
            } else {
              commands.push("rebuild");
              expect(command.args).toEqual([
                "rebuild",
                "--pending",
                "--filter",
                "sheet-workflows...",
              ]);
              const nativeDependency = JSON.parse(
                yield* fileSystem.readFileString(join(cwd, "packages/native-dep/package.json")),
              );
              expect(nativeDependency.scripts?.install).toBe("touch dep-install-ran");
              yield* fileSystem.writeFileString(
                join(cwd, "packages/native-dep/dep-install-ran"),
                "executed",
              );
            }
            return ChildProcessSpawner.ExitCode(0);
          }),
        streamString: () => Stream.empty,
        streamLines: () => Stream.empty,
        lines: () => Effect.succeed([]),
        string: () => Effect.succeed(""),
      };
      const runtimeLayer = RunnerSourceRuntimeLive.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            NodeFileSystem.layer,
            NodePath.layer,
            Layer.succeed(RunnerSourceProcessController, {
              estimatePreparedSnapshotBytes: () => Effect.succeed(1),
              restart: () => Effect.void,
              verifyReadiness: () => Effect.succeed(true),
            }),
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
          ),
        ),
      );
      yield* fileSystem.makeDirectory(join(sourceRoot, "packages/sheet-workflows"), {
        recursive: true,
      });
      yield* fileSystem.makeDirectory(join(sourceRoot, "packages/native-dep"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        join(sourceRoot, "package.json"),
        JSON.stringify({
          name: "fixture-root",
          private: true,
          scripts: { prepare: "touch root-prepare-ran" },
        }),
      );
      yield* fileSystem.writeFileString(
        join(sourceRoot, "pnpm-workspace.yaml"),
        "packages:\n  - packages/*\n",
      );
      yield* fileSystem.writeFileString(
        join(sourceRoot, "packages/sheet-workflows/package.json"),
        JSON.stringify({
          name: "sheet-workflows",
          version: "1.0.0",
          private: true,
          dependencies: { "native-dep": "workspace:*" },
        }),
      );
      yield* fileSystem.writeFileString(
        join(sourceRoot, "packages/native-dep/package.json"),
        JSON.stringify({
          name: "native-dep",
          version: "1.0.0",
          scripts: { install: "touch dep-install-ran" },
        }),
      );
      const runtime = yield* RunnerSourceRuntime.pipe(Effect.provide(runtimeLayer));
      yield* runtime.prepareSnapshot(sourceRoot);

      expect(commands).toEqual(["install", "rebuild"]);
      expect(yield* fileSystem.exists(join(sourceRoot, "root-prepare-ran"))).toBe(false);
      expect(
        yield* fileSystem.exists(join(sourceRoot, "packages/native-dep/dep-install-ran")),
      ).toBe(true);
      const restoredManifest = yield* fileSystem.readFileString(join(sourceRoot, "package.json"));
      expect(JSON.parse(restoredManifest).scripts.prepare).toBe("touch root-prepare-ran");
    }).pipe(
      Effect.provide(testFileSystemLayer),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(sourceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("rejects a truncated tree before filesystem or process effects", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const calls: Array<string> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () =>
        Effect.sync(() => {
          calls.push("prepare");
        }),
      restart: () =>
        Effect.sync(() => {
          calls.push("restart");
        }),
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const complete = snapshot("r1", [utf8File("src/ordinary.ts", "export const ready = true")]);
      const truncated = { ...complete, files: complete.files.slice(0, 2) };
      const supervisor = yield* RunnerSourceSupervisor;
      const result = yield* supervisor.activate({ identity: sourceIdentity, snapshot: truncated });

      expect(result.failure).toBe("snapshot-completion-mismatch");
      expect(result.activeRevision).toBeNull();
      expect(calls).toEqual([]);
      expect(yield* fileSystem.exists(join(workspaceRoot, "staged"))).toBe(false);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("requires trusted compatibility authority before same-identity revision staging", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const calls: Array<string> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () => Effect.sync(() => void calls.push("prepare")),
      restart: () => Effect.sync(() => void calls.push("restart")),
      verifyReadiness: () => Effect.sync(() => void calls.push("readiness")).pipe(Effect.as(true)),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, undefined, null);

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const initial = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r1"),
      });
      const beforeReplacement = [...calls];
      const replacement = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r2"),
      });

      expect(initial.failure).toBe("snapshot-activation-authority-unavailable");
      expect(replacement).toMatchObject({
        requestedRevision: "r2",
        activeRevision: null,
        failure: "snapshot-activation-authority-unavailable",
      });
      expect(calls).toEqual(beforeReplacement);
      expect(calls).toEqual([]);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("writes binary bytes, installs from the frozen store, and atomically activates", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const calls: Array<string> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: (sourceRoot) =>
        Effect.sync(() => {
          calls.push(`install:${sourceRoot}`);
        }),
      restart: ({ revision }) =>
        Effect.sync(() => {
          calls.push(
            `restart:${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ revision /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
          );
        }),
      verifyReadiness: ({ revision }) =>
        Effect.sync(() => {
          calls.push(`ready:${revision}`);
          return true;
        }),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const bytes = Uint8Array.from([0x00, 0x80, 0xff, 0x28, 0x00]);
      const binaryFile: StagedSourceFile = {
        path: "assets/opaque.bin",
        contentEncoding: "base64",
        content: Buffer.from(bytes).toString("base64"),
        mode: 0o644,
      };
      const supervisor = yield* RunnerSourceSupervisor;
      const result = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r1", [binaryFile]),
      });
      const activeLink = join(workspaceRoot, "active", identityKey, "current");
      const activatedBytes = yield* fileSystem.readFile(join(activeLink, binaryFile.path));

      expect(result).toEqual({
        requestedRevision: "r1",
        activeRevision: "r1",
        unavailableRoles: [],
        failure: null,
      });
      expect([...activatedBytes]).toEqual([...bytes]);
      expect(calls.some((call) => call.startsWith("install:"))).toBe(true);
      expect(calls).toContain("restart:r1");
      expect(calls).toContain("ready:r1");
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("times out snapshot preparation and releases the activation permit", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    let preparationHangs = true;
    let prepareCalls = 0;
    let announcePreparationStarted!: () => void;
    const preparationStarted = new Promise<void>((resolve) => {
      announcePreparationStarted = resolve;
    });
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () =>
        Effect.sync(() => {
          prepareCalls += 1;
          if (preparationHangs) announcePreparationStarted();
        }).pipe(Effect.andThen(preparationHangs ? Effect.never : Effect.void)),
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime).pipe(
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const candidate = snapshot("r-timeout");
      const stalledActivation = yield* supervisor
        .activate({ identity: sourceIdentity, snapshot: candidate })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => preparationStarted);
      yield* TestClockService.adjust(stagedSourceActivationTimeouts.preparation);
      const timeoutResult = yield* Fiber.join(stalledActivation);

      expect(timeoutResult.failure).toBe("snapshot-preparation-timeout");
      expect(prepareCalls).toBe(1);

      preparationHangs = false;
      const retry = yield* supervisor.activate({ identity: sourceIdentity, snapshot: candidate });
      expect(retry.failure).toBeNull();
      expect(retry.activeRevision).toBe("r-timeout");
      expect(prepareCalls).toBe(2);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("bounds storage estimates and releases the activation permit", () => {
    const workspaceRoot = join("/tmp", `runner-source-estimate-timeout-${randomUUID()}`);
    let announceEstimateStarted!: () => void;
    const estimateStarted = new Promise<void>((resolve) => {
      announceEstimateStarted = resolve;
    });
    const lateEstimate = Deferred.makeUnsafe<number>();
    let estimateCalls = 0;
    let lateEstimateCompleted = false;
    let prepareCalls = 0;
    let authorityCalls = 0;
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      estimatePreparedSnapshotBytes: () =>
        Effect.gen(function* () {
          estimateCalls += 1;
          if (estimateCalls === 1) {
            announceEstimateStarted();
            const bytes = yield* Deferred.await(lateEstimate);
            lateEstimateCompleted = true;
            return bytes;
          }
          return 1_000;
        }),
      prepareSnapshot: () =>
        Effect.sync(() => {
          prepareCalls += 1;
        }),
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, undefined, () =>
      Effect.sync(() => {
        authorityCalls += 1;
      }),
    ).pipe(Layer.provideMerge(TestClockService.layer()));

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const stalled = yield* supervisor
        .activate({ identity: sourceIdentity, snapshot: snapshot("r-estimate-timeout") })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => estimateStarted);
      const later = yield* supervisor
        .activate({ identity: sourceIdentity, snapshot: snapshot("r-estimate-after-timeout") })
        .pipe(Effect.forkScoped);

      yield* TestClockService.adjust(stagedSourceActivationTimeouts.preparation);
      yield* Effect.yieldNow;
      expect(stalled.pollUnsafe()).not.toBeUndefined();
      const timedOut = yield* Fiber.join(stalled);
      const activated = yield* Fiber.join(later);
      yield* Deferred.succeed(lateEstimate, 4_096);
      yield* Effect.yieldNow;

      expect(timedOut.failure).toBe("staged-storage-capacity-exceeded");
      expect(activated.failure).toBeNull();
      expect(activated.activeRevision).toBe("r-estimate-after-timeout");
      expect(estimateCalls).toBe(2);
      expect(lateEstimateCompleted).toBe(false);
      expect(prepareCalls).toBe(1);
      expect(authorityCalls).toBe(2);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("bounds revision reclamation checks without pruning on a late proof", () => {
    const workspaceRoot = join("/tmp", `runner-source-reclaim-timeout-${randomUUID()}`);
    let announceReclamationStarted!: () => void;
    const reclamationStarted = new Promise<void>((resolve) => {
      announceReclamationStarted = resolve;
    });
    const lateReclamationProof = Deferred.makeUnsafe<boolean>();
    let reclamationCalls = 0;
    let lateReclamationCompleted = false;
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      isRevisionSafelyReclaimable: () =>
        Effect.gen(function* () {
          reclamationCalls += 1;
          if (reclamationCalls === 1) {
            announceReclamationStarted();
            const isSafe = yield* Deferred.await(lateReclamationProof);
            lateReclamationCompleted = true;
            return isSafe;
          }
          return true;
        }),
      prepareSnapshot: () => Effect.void,
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, 10_192).pipe(
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const first = snapshot("r-reclaim-first");
      const current = snapshot("r-reclaim-current");
      const requested = snapshot("r-reclaim-requested");
      expect(
        (yield* supervisor.activate({ identity: sourceIdentity, snapshot: first })).failure,
      ).toBeNull();
      expect(
        (yield* supervisor.activate({ identity: sourceIdentity, snapshot: current })).failure,
      ).toBeNull();

      const stalled = yield* supervisor
        .activate({ identity: sourceIdentity, snapshot: requested })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => reclamationStarted);
      yield* TestClockService.adjust(stagedSourceActivationTimeouts.preparation);
      yield* Effect.yieldNow;
      expect(stalled.pollUnsafe()).not.toBeUndefined();
      const timedOut = yield* Fiber.join(stalled);

      expect(timedOut.failure).toBe("staged-storage-capacity-exceeded");
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, current))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, requested))).toBe(false);

      yield* Deferred.succeed(lateReclamationProof, true);
      yield* Effect.yieldNow;
      expect(lateReclamationCompleted).toBe(false);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(true);

      const retry = yield* supervisor.activate({ identity: sourceIdentity, snapshot: requested });
      expect(retry.failure).toBeNull();
      expect(retry.activeRevision).toBe("r-reclaim-requested");
      expect(reclamationCalls).toBe(2);
      expect(lateReclamationCompleted).toBe(false);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(false);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, current))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, requested))).toBe(true);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("bounds sequential reclamation checks under one activation deadline", () => {
    const workspaceRoot = join("/tmp", `runner-source-reclaim-scan-timeout-${randomUUID()}`);
    let announceFirstCheckStarted!: () => void;
    const firstCheckStarted = new Promise<void>((resolve) => {
      announceFirstCheckStarted = resolve;
    });
    let announceSecondCheckStarted!: () => void;
    const secondCheckStarted = new Promise<void>((resolve) => {
      announceSecondCheckStarted = resolve;
    });
    let reclamationCalls = 0;
    const runtime: RunnerSourceRuntimeApi = {
      // The first attempt needs both older revisions. A positive first proof must
      // not cause deletion while the second observation is still outstanding.
      estimatePreparedSnapshotBytes: (candidate) =>
        Effect.succeed(
          candidate.revision === "r-reclaim-scan-requested" && reclamationCalls === 0
            ? 2_000
            : 1_000,
        ),
      isRevisionSafelyReclaimable: () =>
        Effect.gen(function* () {
          reclamationCalls += 1;
          if (reclamationCalls === 1) announceFirstCheckStarted();
          if (reclamationCalls === 2) announceSecondCheckStarted();
          if (reclamationCalls <= 2) {
            yield* Effect.sleep(Duration.seconds(70));
          }
          return true;
        }),
      prepareSnapshot: () => Effect.void,
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, 15_288).pipe(
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const first = snapshot("r-reclaim-scan-first");
      const second = snapshot("r-reclaim-scan-second");
      const current = snapshot("r-reclaim-scan-current");
      const requested = snapshot("r-reclaim-scan-requested");
      for (const candidate of [first, second, current]) {
        expect(
          (yield* supervisor.activate({ identity: sourceIdentity, snapshot: candidate })).failure,
        ).toBeNull();
      }

      const stalled = yield* supervisor
        .activate({ identity: sourceIdentity, snapshot: requested })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstCheckStarted);
      yield* TestClockService.adjust(Duration.seconds(70));
      yield* Effect.promise(() => secondCheckStarted);
      // The first read has used 70 seconds; the second gets only the remainder of the shared
      // preparation budget, rather than another full per-revision timeout.
      yield* TestClockService.adjust(Duration.seconds(50));
      yield* Effect.yieldNow;
      expect(stalled.pollUnsafe()).not.toBeUndefined();
      const timedOut = yield* Fiber.join(stalled);

      expect(timedOut.failure).toBe("staged-storage-capacity-exceeded");
      expect(reclamationCalls).toBe(2);
      for (const candidate of [first, second, current])
        expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, candidate))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, requested))).toBe(false);

      const retry = yield* supervisor.activate({ identity: sourceIdentity, snapshot: requested });
      expect(retry.failure).toBeNull();
      expect(retry.activeRevision).toBe("r-reclaim-scan-requested");
      expect(reclamationCalls).toBe(3);
      const retainedOlderRevisions = yield* Effect.forEach([first, second], (candidate) =>
        fileSystem.exists(revisionRoot(workspaceRoot, candidate)),
      );
      expect(retainedOlderRevisions.filter(Boolean)).toHaveLength(1);
      expect(retainedOlderRevisions.filter((exists) => !exists)).toHaveLength(1);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, current))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, requested))).toBe(true);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("shares the preparation deadline across storage checks and snapshot preparation", () => {
    const workspaceRoot = join("/tmp", `runner-source-shared-preparation-budget-${randomUUID()}`);
    let slowPreparation = false;
    let announceEstimateStarted!: () => void;
    const estimateStarted = new Promise<void>((resolve) => {
      announceEstimateStarted = resolve;
    });
    let announceReclamationStarted!: () => void;
    const reclamationStarted = new Promise<void>((resolve) => {
      announceReclamationStarted = resolve;
    });
    let announceSnapshotPreparationStarted!: () => void;
    const snapshotPreparationStarted = new Promise<void>((resolve) => {
      announceSnapshotPreparationStarted = resolve;
    });
    let estimateCalls = 0;
    let reclamationCalls = 0;
    let preparationCalls = 0;
    let preparationInterrupted = false;
    let preparationInterruptedAtNanos = 0n;
    let preparationCompleted = false;
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      estimatePreparedSnapshotBytes: () =>
        Effect.gen(function* () {
          estimateCalls += 1;
          if (slowPreparation) {
            announceEstimateStarted();
            yield* Effect.sleep(Duration.seconds(50));
          }
          return 1_000;
        }),
      isRevisionSafelyReclaimable: () =>
        Effect.gen(function* () {
          reclamationCalls += 1;
          if (slowPreparation) {
            announceReclamationStarted();
            yield* Effect.sleep(Duration.seconds(40));
          }
          return true;
        }),
      prepareSnapshot: () =>
        Effect.gen(function* () {
          preparationCalls += 1;
          if (slowPreparation) {
            announceSnapshotPreparationStarted();
            yield* Effect.sleep(Duration.seconds(40)).pipe(
              Effect.onInterrupt(() =>
                Effect.flatMap(Clock.currentTimeNanos, (interruptedAt) =>
                  Effect.sync(() => {
                    preparationInterrupted = true;
                    preparationInterruptedAtNanos = interruptedAt;
                  }),
                ),
              ),
            );
          }
          preparationCompleted = true;
        }),
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, 10_192).pipe(
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const first = snapshot("r-shared-budget-first");
      const current = snapshot("r-shared-budget-current");
      const requested = snapshot("r-shared-budget-requested");
      expect(
        (yield* supervisor.activate({ identity: sourceIdentity, snapshot: first })).failure,
      ).toBeNull();
      expect(
        (yield* supervisor.activate({ identity: sourceIdentity, snapshot: current })).failure,
      ).toBeNull();

      preparationCompleted = false;
      slowPreparation = true;
      const stalled = yield* supervisor
        .activate({ identity: sourceIdentity, snapshot: requested })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => estimateStarted);
      yield* TestClockService.adjust(Duration.seconds(50));
      yield* Effect.promise(() => reclamationStarted);
      yield* TestClockService.adjust(Duration.seconds(40));
      yield* Effect.promise(() => snapshotPreparationStarted);
      // Estimate (50s) and reclamation planning (40s) have completed, leaving 30s of the shared
      // preparation allowance for the 40s snapshot-preparation callback.
      yield* TestClockService.adjust(Duration.seconds(30));
      yield* Effect.yieldNow;
      if (stalled.pollUnsafe() === undefined) {
        // Let cancellation cleanup finish without changing the recorded interruption instant.
        yield* TestClockService.adjust(Duration.seconds(10));
      }
      const timedOut = yield* Fiber.join(stalled);

      expect(timedOut.failure).toBe("snapshot-preparation-timeout");
      expect(preparationInterrupted).toBe(true);
      expect(preparationInterruptedAtNanos).toBe(120_000_000_000n);
      expect(preparationCompleted).toBe(false);
      expect(estimateCalls).toBe(3);
      expect(reclamationCalls).toBe(1);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(false);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, current))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, requested))).toBe(false);
      expect(
        yield* fileSystem.readLink(join(workspaceRoot, "active", identityKey, "current")),
      ).toBe(
        relative(join(workspaceRoot, "active", identityKey), revisionRoot(workspaceRoot, current)),
      );
      const stageParent = join(workspaceRoot, "staged", identityKey);
      const remainingStageEntries = yield* fileSystem.readDirectory(stageParent);
      expect(remainingStageEntries.some((name) => name.startsWith(".staging-"))).toBe(false);

      slowPreparation = false;
      const retry = yield* supervisor.activate({ identity: sourceIdentity, snapshot: requested });
      expect(retry.failure).toBeNull();
      expect(retry.activeRevision).toBe("r-shared-budget-requested");
      expect(preparationCalls).toBe(4);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, current))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, requested))).toBe(true);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("times out activation authority and releases the shared activation permit", () => {
    const workspaceRoot = join("/tmp", `runner-source-authority-timeout-${randomUUID()}`);
    let announceAuthorityStarted!: () => void;
    const authorityStarted = new Promise<void>((resolve) => {
      announceAuthorityStarted = resolve;
    });
    let authorityHangs = true;
    let authorityDenies = false;
    let authorityCalls = 0;
    let prepareCalls = 0;
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () =>
        Effect.sync(() => {
          prepareCalls += 1;
        }),
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const authorizeActivation: RunnerSourceSnapshotActivationAuthorityApi["authorizeActivation"] =
      () =>
        Effect.gen(function* () {
          authorityCalls += 1;
          if (authorityHangs) {
            announceAuthorityStarted();
            return yield* Effect.never;
          }
          if (authorityDenies)
            return yield* Effect.fail(
              new RunnerSourceSupervisorError({ reason: "controlled-authority-denial" }),
            );
        });
    const environment = supervisorEnvironment(
      workspaceRoot,
      runtime,
      undefined,
      authorizeActivation,
    ).pipe(Layer.provideMerge(TestClockService.layer()));

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const candidate = snapshot("r-authority-timeout");
      const activationFiber = yield* Effect.race(
        supervisor
          .activate({ identity: sourceIdentity, snapshot: candidate })
          .pipe(Effect.map((status) => ({ _tag: "status" as const, status }))),
        Effect.as(Effect.sleep(Duration.seconds(360)), { _tag: "guard-timeout" as const }),
      ).pipe(Effect.forkScoped);

      yield* Effect.promise(() => authorityStarted);
      yield* TestClockService.adjust(Duration.seconds(60));
      yield* Effect.yieldNow;
      if (activationFiber.pollUnsafe() === undefined)
        yield* TestClockService.adjust(Duration.seconds(300));
      const first = yield* Fiber.join(activationFiber);

      expect(first._tag).toBe("status");
      if (first._tag !== "status") return;
      expect(first.status.failure).toBe("snapshot-activation-authority-timeout");
      expect(first.status.activeRevision).toBeNull();
      expect(prepareCalls).toBe(0);

      authorityHangs = false;
      const retry = yield* supervisor.activate({ identity: sourceIdentity, snapshot: candidate });
      expect(retry.failure).toBeNull();
      expect(retry.activeRevision).toBe("r-authority-timeout");
      expect(authorityCalls).toBe(2);
      expect(prepareCalls).toBe(1);

      authorityDenies = true;
      const denied = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r-authority-denied"),
      });
      expect(denied.failure).toBe("snapshot-activation-authority-rejected");
      expect(denied.activeRevision).toBe("r-authority-timeout");
      expect(authorityCalls).toBe(3);
      expect(prepareCalls).toBe(1);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("keeps the requested pointer unavailable when its revision is not ready", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const restarts: Array<string | null> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () => Effect.void,
      restart: ({ revision }) =>
        Effect.sync(() => {
          restarts.push(revision);
        }),
      verifyReadiness: ({ revision }) => Effect.succeed(revision === "r1"),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const first = snapshot("r1", [utf8File("src/ordinary.ts", "old source")]);
      const second = snapshot("r2", [utf8File("src/ordinary.ts", "new source")]);
      const firstResult = yield* supervisor.activate({ identity: sourceIdentity, snapshot: first });
      const activeLink = join(workspaceRoot, "active", identityKey, "current");
      const previousTarget = yield* fileSystem.readLink(activeLink);
      const secondResult = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: second,
      });

      expect(firstResult.failure).toBeNull();
      expect(secondResult).toEqual({
        requestedRevision: "r2",
        activeRevision: "r2",
        unavailableRoles: ["ordinary-runner"],
        failure: "readiness-check-failed",
      });
      expect(yield* fileSystem.readLink(activeLink)).not.toBe(previousTarget);
      expect(restarts).toEqual(["r1", "r2"]);
      expect(yield* supervisor.readiness(sourceIdentity)).toEqual({
        requestedRevision: "r2",
        activeRevision: "r2",
        unavailableRoles: ["ordinary-runner"],
        failure: "readiness-check-failed",
      });
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("keeps browser-runner activation and readiness scoped to its role identity", () => {
    const workspaceRoot = join("/tmp", `runner-source-browser-${randomUUID()}`);
    const browserIdentity: StagedRunnerSnapshotIdentity = {
      ...sourceIdentity,
      role: "browser-runner",
    };
    const readinessRoles: Array<string> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () => Effect.void,
      restart: () => Effect.void,
      verifyReadiness: ({ identity, revision }) =>
        Effect.sync(() => {
          readinessRoles.push(identity.role);
          return revision === "r1";
        }),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const first = yield* supervisor.activate({
        identity: browserIdentity,
        snapshot: snapshot("r1", [utf8File("src/browser.ts", "ready")]),
      });
      const second = yield* supervisor.activate({
        identity: browserIdentity,
        snapshot: snapshot("r2", [utf8File("src/browser.ts", "not-ready")]),
      });

      expect(first.unavailableRoles).toEqual([]);
      expect(second).toEqual({
        requestedRevision: "r2",
        activeRevision: "r2",
        unavailableRoles: ["browser-runner"],
        failure: "readiness-check-failed",
      });
      expect(yield* supervisor.readiness(browserIdentity)).toEqual({
        requestedRevision: "r2",
        activeRevision: "r2",
        unavailableRoles: ["browser-runner"],
        failure: "readiness-check-failed",
      });
      expect(readinessRoles).toEqual(["browser-runner", "browser-runner"]);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("keeps the prior pointer but marks it unavailable when staging fails", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    let failPreparation = false;
    const restarts: Array<string | null> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () =>
        failPreparation
          ? Effect.fail(new RunnerSourceSupervisorError({ reason: "offline-install-failed" }))
          : Effect.void,
      restart: ({ revision }) =>
        Effect.sync(() => {
          restarts.push(revision);
        }),
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const first = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r1", [utf8File("src/ordinary.ts", "old source")]),
      });
      const activeLink = join(workspaceRoot, "active", identityKey, "current");
      const previousTarget = yield* fileSystem.readLink(activeLink);
      failPreparation = true;
      const failed = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r2", [utf8File("src/ordinary.ts", "new source")]),
      });

      expect(first.failure).toBeNull();
      expect(failed).toEqual({
        requestedRevision: "r2",
        activeRevision: "r1",
        unavailableRoles: ["ordinary-runner"],
        failure: "offline-install-failed",
      });
      expect(yield* fileSystem.readLink(activeLink)).toBe(previousTarget);
      expect(restarts).toEqual(["r1"]);
      expect(yield* supervisor.readiness(sourceIdentity)).toEqual({
        requestedRevision: "r1",
        activeRevision: "r1",
        unavailableRoles: ["ordinary-runner"],
        failure: "offline-install-failed",
      });
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("reuses a previously staged immutable revision on activation retry", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const prepareCalls: Array<string> = [];
    const restartCalls: Array<string | null> = [];
    const authorityCalls: Array<string> = [];
    let ready = false;
    const runtime = Layer.sync(RunnerSourceRuntime, () => ({
      ...runtimeStorageDefaults,
      prepareSnapshot: (sourceRoot: string) =>
        Effect.sync(() => {
          prepareCalls.push(sourceRoot);
        }),
      restart: ({ revision }: { readonly revision: string | null }) =>
        Effect.sync(() => {
          restartCalls.push(revision);
        }),
      verifyReadiness: () => Effect.sync(() => ready),
    }));
    const environment = RunnerSourceSupervisorLive({
      stagedRoot: join(workspaceRoot, "staged"),
      activeRoot: join(workspaceRoot, "active"),
      workspaceRoot,
      authorizeActivation: ({ proposed, previous }) =>
        Effect.sync(() => {
          authorityCalls.push(`${previous?.revision ?? "fresh"}:${proposed.revision}`);
        }),
    }).pipe(Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, runtime)));

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const candidate = snapshot("r1", [utf8File("src/ordinary.ts", "retry me")]);
      const first = yield* supervisor.activate({ identity: sourceIdentity, snapshot: candidate });
      ready = true;
      const retry = yield* supervisor.activate({ identity: sourceIdentity, snapshot: candidate });

      expect(first.failure).toBe("readiness-check-failed");
      expect(retry.failure).toBeNull();
      expect(prepareCalls).toHaveLength(1);
      expect(restartCalls).toEqual(["r1", "r1"]);
      expect(authorityCalls).toEqual(["fresh:r1", "r1:r1"]);
      expect(yield* fileSystem.exists(join(workspaceRoot, "active", identityKey, "current"))).toBe(
        true,
      );
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("does not recover an unavailable same revision after durable authority denies it", () => {
    const workspaceRoot = join("/tmp", `runner-source-stale-authority-${randomUUID()}`);
    const calls: Array<string> = [];
    let authorityDenies = false;
    let readinessSucceeds = false;
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () => Effect.void,
      restart: ({ revision }) =>
        Effect.sync(() => {
          calls.push(`restart:${String(revision)}`);
        }),
      verifyReadiness: ({ revision }) =>
        Effect.sync(() => {
          calls.push(`readiness:${revision}`);
          return readinessSucceeds;
        }),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, undefined, () =>
      Effect.gen(function* () {
        calls.push("authority");
        if (authorityDenies)
          return yield* Effect.fail(
            new RunnerSourceSupervisorError({ reason: "stale-session-generation" }),
          );
      }),
    );

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const candidate = snapshot("r-stale-authority");
      const initial = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: candidate,
      });
      const effectsBeforeDeniedRecovery = [...calls];
      authorityDenies = true;
      readinessSucceeds = true;

      const denied = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: candidate,
      });

      expect(initial.failure).toBe("readiness-check-failed");
      expect(denied).toEqual({
        requestedRevision: "r-stale-authority",
        activeRevision: "r-stale-authority",
        unavailableRoles: ["ordinary-runner"],
        failure: "snapshot-activation-authority-rejected",
      });
      expect(calls).toEqual([...effectsBeforeDeniedRecovery, "authority"]);
      expect(calls.filter((call) => call === "restart:r-stale-authority")).toHaveLength(1);
      expect(calls.filter((call) => call === "readiness:r-stale-authority")).toHaveLength(1);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live(
    "does not restart or verify an unavailable same revision before authority timeout",
    () => {
      const workspaceRoot = join(
        "/tmp",
        `runner-source-same-revision-authority-timeout-${randomUUID()}`,
      );
      let authorityHangs = false;
      let announceAuthorityStarted!: () => void;
      const authorityStarted = new Promise<void>((resolve) => {
        announceAuthorityStarted = resolve;
      });
      const effects: Array<string> = [];
      let ready = false;
      const runtime: RunnerSourceRuntimeApi = {
        ...runtimeStorageDefaults,
        prepareSnapshot: () => Effect.void,
        restart: ({ revision }) =>
          Effect.sync(() => {
            effects.push(`restart:${String(revision)}`);
          }),
        verifyReadiness: ({ revision }) =>
          Effect.sync(() => {
            effects.push(`readiness:${revision}`);
            return ready;
          }),
      };
      const environment = supervisorEnvironment(workspaceRoot, runtime, undefined, () =>
        Effect.gen(function* () {
          effects.push("authority");
          if (authorityHangs) {
            announceAuthorityStarted();
            return yield* Effect.never;
          }
        }),
      ).pipe(Layer.provideMerge(TestClockService.layer()));

      return Effect.gen(function* () {
        const supervisor = yield* RunnerSourceSupervisor;
        const candidate = snapshot("r-same-revision-authority-timeout");
        const initial = yield* supervisor.activate({
          identity: sourceIdentity,
          snapshot: candidate,
        });
        const effectsBeforeRecovery = [...effects];
        expect(initial.failure).toBe("readiness-check-failed");

        authorityHangs = true;
        ready = true;
        const retry = yield* supervisor
          .activate({ identity: sourceIdentity, snapshot: candidate })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => authorityStarted);
        yield* TestClockService.adjust(stagedSourceActivationTimeouts.authority);
        yield* Effect.yieldNow;
        if (retry.pollUnsafe() === undefined) yield* TestClockService.adjust(Duration.seconds(300));
        const timedOut = yield* Fiber.join(retry);

        expect(timedOut.failure).toBe("snapshot-activation-authority-timeout");
        expect(timedOut.activeRevision).toBe(candidate.revision);
        expect(effects).toEqual([...effectsBeforeRecovery, "authority"]);
        expect(effects.filter((call) => call === `restart:${candidate.revision}`)).toHaveLength(1);
        expect(effects.filter((call) => call === `readiness:${candidate.revision}`)).toHaveLength(
          1,
        );
      }).pipe(
        Effect.provide(environment),
        Effect.ensuring(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
          }).pipe(
            Effect.provide(testFileSystemLayer),
            Effect.catch(() => Effect.void),
          ),
        ),
      );
    },
  );

  it.live("retains referenced or unknown immutable revisions when capacity is exhausted", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    let referenceState: "referenced" | "unknown" = "referenced";
    let prepareCalls = 0;
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      isRevisionSafelyReclaimable: () =>
        referenceState === "referenced"
          ? Effect.succeed(false)
          : Effect.fail(new RunnerSourceSupervisorError({ reason: "reference-check-unavailable" })),
      prepareSnapshot: () => Effect.sync(() => void (prepareCalls += 1)),
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime, 10_192);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const supervisor = yield* RunnerSourceSupervisor;
      const first = snapshot("r1");
      const second = snapshot("r2");
      const third = snapshot("r3");
      yield* supervisor.activate({ identity: sourceIdentity, snapshot: first });
      yield* supervisor.activate({ identity: sourceIdentity, snapshot: second });

      const referencedCapacityFailure = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: third,
      });
      referenceState = "unknown";
      const unknownCapacityFailure = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: third,
      });

      expect(referencedCapacityFailure.failure).toBe("staged-storage-capacity-exceeded");
      expect(unknownCapacityFailure.failure).toBe("staged-storage-capacity-exceeded");
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, second))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, third))).toBe(false);
      expect(prepareCalls).toBe(2);
      expect((yield* supervisor.readiness(sourceIdentity)).activeRevision).toBe("r2");
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("prunes only an affirmatively unreferenced non-current revision", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      isRevisionSafelyReclaimable: () => Effect.succeed(true),
      prepareSnapshot: () => Effect.void,
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const firstEnvironment = supervisorEnvironment(workspaceRoot, runtime, 10_192);
    const restartedEnvironment = supervisorEnvironment(workspaceRoot, runtime, 10_192);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const first = snapshot("r1");
      const second = snapshot("r2");
      const third = snapshot("r3");
      yield* activateInEnvironment(firstEnvironment, first);
      yield* activateInEnvironment(firstEnvironment, second);
      const activated = yield* activateInEnvironment(restartedEnvironment, third);

      expect(activated.failure).toBeNull();
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(false);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, second))).toBe(true);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, third))).toBe(true);
      expect(
        yield* fileSystem.readLink(join(workspaceRoot, "active", identityKey, "current")),
      ).toBe(
        relative(join(workspaceRoot, "active", identityKey), revisionRoot(workspaceRoot, third)),
      );
    }).pipe(
      Effect.provide(testFileSystemLayer),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("uses canonical identity keys across property order and supervisor restart", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const preparedRoots: Array<string> = [];
    const restartCalls: Array<string | null> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      estimatePreparedSnapshotBytes: () => Effect.succeed(1_000),
      isRevisionSafelyReclaimable: () => Effect.succeed(false),
      prepareSnapshot: (sourceRoot) => Effect.sync(() => void preparedRoots.push(sourceRoot)),
      restart: ({ revision }) => Effect.sync(() => void restartCalls.push(revision)),
      verifyReadiness: () => Effect.succeed(true),
    };
    const firstEnvironment = supervisorEnvironment(workspaceRoot, runtime);
    const restartedEnvironment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const candidate = snapshot("r1");
      expect(runnerSourceIdentityKey(sourceIdentityReordered)).toBe(identityKey);
      expect(revisionDirectory(candidate, sourceIdentityReordered)).toBe(
        revisionDirectory(candidate),
      );

      const first = yield* activateInEnvironment(firstEnvironment, candidate, sourceIdentity);
      const [afterRestart, sameRevisionWithOriginalOrder] = yield* Effect.gen(function* () {
        const supervisor = yield* RunnerSourceSupervisor;
        const afterRestart = yield* supervisor.activate({
          identity: sourceIdentityReordered,
          snapshot: candidate,
        });
        const sameRevisionWithOriginalOrder = yield* supervisor.activate({
          identity: sourceIdentity,
          snapshot: candidate,
        });
        return [afterRestart, sameRevisionWithOriginalOrder] as const;
      }).pipe(Effect.provide(restartedEnvironment));
      const activeDirectory = join(workspaceRoot, "active", identityKey);

      expect(first.failure).toBeNull();
      expect(afterRestart.failure).toBeNull();
      expect(sameRevisionWithOriginalOrder.failure).toBeNull();
      expect(preparedRoots).toHaveLength(1);
      expect(restartCalls).toEqual(["r1", "r1"]);
      expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, candidate))).toBe(true);
      expect(yield* fileSystem.readLink(join(activeDirectory, "current"))).toBe(
        relative(activeDirectory, revisionRoot(workspaceRoot, candidate)),
      );
    }).pipe(
      Effect.provide(testFileSystemLayer),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live(
    "retains an old revision if the accepted-work reference check is missing after restart",
    () => {
      const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
      const referencedRuntime: RunnerSourceRuntimeApi = {
        ...runtimeStorageDefaults,
        isRevisionSafelyReclaimable: () => Effect.succeed(true),
        prepareSnapshot: () => Effect.void,
        restart: () => Effect.void,
        verifyReadiness: () => Effect.succeed(true),
      };
      const runtimeWithoutReferenceCheck: RunnerSourceRuntimeApi = {
        ...runtimeStorageDefaults,
        isRevisionSafelyReclaimable: undefined,
        prepareSnapshot: () => Effect.void,
        restart: () => Effect.void,
        verifyReadiness: () => Effect.succeed(true),
      };
      const firstEnvironment = supervisorEnvironment(workspaceRoot, referencedRuntime, 10_192);
      const restartedEnvironment = supervisorEnvironment(
        workspaceRoot,
        runtimeWithoutReferenceCheck,
        10_192,
      );

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const first = snapshot("r1");
        const second = snapshot("r2");
        const third = snapshot("r3");
        yield* activateInEnvironment(firstEnvironment, first);
        yield* activateInEnvironment(firstEnvironment, second);
        const failed = yield* activateInEnvironment(restartedEnvironment, third);

        expect(failed.failure).toBe("staged-storage-capacity-exceeded");
        expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(true);
        expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, second))).toBe(true);
        expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, third))).toBe(false);
      }).pipe(
        Effect.provide(testFileSystemLayer),
        Effect.ensuring(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
          }).pipe(
            Effect.provide(testFileSystemLayer),
            Effect.catch(() => Effect.void),
          ),
        ),
      );
    },
  );

  it.live(
    "cleans abandoned temporary trees and fails capacity before touching the active revision",
    () => {
      const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
      let prepareCalls = 0;
      const runtime: RunnerSourceRuntimeApi = {
        ...runtimeStorageDefaults,
        isRevisionSafelyReclaimable: () => Effect.succeed(true),
        prepareSnapshot: () => Effect.sync(() => void (prepareCalls += 1)),
        restart: () => Effect.void,
        verifyReadiness: () => Effect.succeed(true),
      };
      const environment = supervisorEnvironment(workspaceRoot, runtime, 5_096);

      return Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const supervisor = yield* RunnerSourceSupervisor;
        const first = snapshot("r1");
        const second = snapshot("r2");
        const stageParent = join(workspaceRoot, "staged", identityKey);
        const abandonedTemporaryRoot = join(stageParent, ".staging-abandoned");
        yield* fileSystem.makeDirectory(abandonedTemporaryRoot, { recursive: true });
        yield* fileSystem.writeFileString(join(abandonedTemporaryRoot, "partial.ts"), "partial");
        const firstResult = yield* supervisor.activate({
          identity: sourceIdentity,
          snapshot: first,
        });
        const activeLink = join(workspaceRoot, "active", identityKey, "current");
        const previousTarget = yield* fileSystem.readLink(activeLink);
        const secondResult = yield* supervisor.activate({
          identity: sourceIdentity,
          snapshot: second,
        });

        expect(firstResult.failure).toBeNull();
        expect(secondResult).toEqual({
          requestedRevision: "r2",
          activeRevision: "r1",
          unavailableRoles: ["ordinary-runner"],
          failure: "staged-storage-capacity-exceeded",
        });
        expect(yield* fileSystem.exists(abandonedTemporaryRoot)).toBe(false);
        expect(yield* fileSystem.readLink(activeLink)).toBe(previousTarget);
        expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, first))).toBe(true);
        expect(yield* fileSystem.exists(revisionRoot(workspaceRoot, second))).toBe(false);
        expect(prepareCalls).toBe(1);
        expect(yield* supervisor.readiness(sourceIdentity)).toEqual({
          requestedRevision: "r1",
          activeRevision: "r1",
          unavailableRoles: ["ordinary-runner"],
          failure: "staged-storage-capacity-exceeded",
        });
      }).pipe(
        Effect.provide(environment),
        Effect.ensuring(
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
          }).pipe(
            Effect.provide(environment),
            Effect.catch(() => Effect.void),
          ),
        ),
      );
    },
  );

  it.live("finishes pointer promotion after the activation caller is interrupted", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    return Effect.gen(function* () {
      const restartEntered = yield* Deferred.make<void>();
      const releaseRestart = yield* Deferred.make<void>();
      const restarts: Array<string | null> = [];
      const runtime: RunnerSourceRuntimeApi = {
        ...runtimeStorageDefaults,
        prepareSnapshot: () => Effect.void,
        restart: ({ revision }) =>
          Effect.gen(function* () {
            restarts.push(revision);
            if (revision === "r2") {
              yield* Deferred.succeed(restartEntered, undefined);
              yield* Deferred.await(releaseRestart);
            }
          }),
        verifyReadiness: () => Effect.succeed(true),
      };
      const environment = supervisorEnvironment(workspaceRoot, runtime);
      const run = Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const supervisor = yield* RunnerSourceSupervisor;
        const previous = snapshot("r1", [utf8File("src/ordinary.ts", "previous")]);
        const requested = snapshot("r2", [utf8File("src/ordinary.ts", "requested")]);
        const previousStatus = yield* supervisor.activate({
          identity: sourceIdentity,
          snapshot: previous,
        });
        const activeDirectory = join(workspaceRoot, "active", identityKey);
        const activeLink = join(activeDirectory, "current");
        const requestedTarget = relative(activeDirectory, revisionRoot(workspaceRoot, requested));
        const caller = yield* supervisor
          .activate({ identity: sourceIdentity, snapshot: requested })
          .pipe(Effect.forkScoped);

        yield* Deferred.await(restartEntered);
        expect(yield* fileSystem.readLink(activeLink)).toBe(requestedTarget);

        yield* Fiber.interrupt(caller);
        const callerExit = yield* Fiber.await(caller);
        expect(Exit.isFailure(callerExit) && Cause.hasInterrupts(callerExit.cause)).toBe(true);

        yield* Deferred.succeed(releaseRestart, undefined);

        // This waits behind the in-flight activation permit. When it proceeds,
        // the requested pointer and the supervisor's active revision must agree.
        const repeated = yield* supervisor.activate({
          identity: sourceIdentity,
          snapshot: requested,
        });
        const readiness = yield* supervisor.readiness(sourceIdentity);

        expect(previousStatus.failure).toBeNull();
        expect(repeated.failure).toBeNull();
        expect(readiness).toEqual({
          requestedRevision: "r2",
          activeRevision: "r2",
          unavailableRoles: [],
          failure: null,
        });
        expect(yield* fileSystem.readLink(activeLink)).toBe(requestedTarget);
        expect(restarts).toEqual(["r1", "r2"]);
      }).pipe(Effect.provide(environment));

      yield* run;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("does not restart an already healthy same revision", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const restarts: Array<string | null> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: () => Effect.void,
      restart: ({ revision }) =>
        Effect.sync(() => {
          restarts.push(revision);
        }),
      verifyReadiness: () => Effect.succeed(true),
    };
    const environment = supervisorEnvironment(workspaceRoot, runtime);

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const candidate = snapshot("r1", [utf8File("src/ordinary.ts", "same source")]);
      const first = yield* supervisor.activate({ identity: sourceIdentity, snapshot: candidate });
      const repeated = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: candidate,
      });

      expect(first.failure).toBeNull();
      expect(repeated.failure).toBeNull();
      expect(restarts).toEqual(["r1"]);
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("does not restart the prior revision when requested restart fails", () => {
    const workspaceRoot = join("/tmp", `runner-source-${randomUUID()}`);
    const restarts: Array<string | null> = [];
    let failRequestedRestart = true;
    const runtime = Layer.sync(RunnerSourceRuntime, () => ({
      ...runtimeStorageDefaults,
      prepareSnapshot: () => Effect.void,
      restart: ({ revision }: { readonly revision: string | null }) =>
        Effect.gen(function* () {
          restarts.push(revision);
          if (revision === "r2" && failRequestedRestart)
            return yield* Effect.fail(
              new RunnerSourceSupervisorError({ reason: "requested-process-restart-failed" }),
            );
        }),
      verifyReadiness: () => Effect.succeed(true),
    }));
    const environment = RunnerSourceSupervisorLive({
      stagedRoot: join(workspaceRoot, "staged"),
      activeRoot: join(workspaceRoot, "active"),
      workspaceRoot,
      authorizeActivation: () => Effect.void,
    }).pipe(Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, runtime)));

    return Effect.gen(function* () {
      const supervisor = yield* RunnerSourceSupervisor;
      const previous = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r1", [utf8File("src/ordinary.ts", "old")]),
      });
      const failed = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r2", [utf8File("src/ordinary.ts", "new")]),
      });

      expect(previous.failure).toBeNull();
      expect(failed).toEqual({
        requestedRevision: "r2",
        activeRevision: "r2",
        unavailableRoles: ["ordinary-runner"],
        failure: "requested-process-restart-failed",
      });
      expect(restarts).toEqual(["r1", "r2"]);
      const unavailableReadiness = yield* supervisor.readiness(sourceIdentity);
      expect(unavailableReadiness.activeRevision).toBe("r2");
      expect(unavailableReadiness.failure).toBe("requested-process-restart-failed");

      failRequestedRestart = false;
      const retried = yield* supervisor.activate({
        identity: sourceIdentity,
        snapshot: snapshot("r2", [utf8File("src/ordinary.ts", "new")]),
      });
      const readiness = yield* supervisor.readiness(sourceIdentity);

      expect(retried.failure).toBeNull();
      expect(restarts).toEqual(["r1", "r2", "r2"]);
      expect(readiness.activeRevision).toBe("r2");
      expect(readiness.failure).toBeNull();
    }).pipe(
      Effect.provide(environment),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(environment),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("authenticates the exact session role before invoking source activation", () => {
    const authorizationChecks: Array<string> = [];
    const activations: Array<string> = [];
    const supervisor: RunnerSourceSupervisorApi = {
      activate: ({ identity, snapshot: requested }) =>
        Effect.sync(() => {
          activations.push(`${identity.sessionId}:${identity.generation}:${identity.role}`);
          return {
            requestedRevision: requested.revision,
            activeRevision: requested.revision,
            unavailableRoles: [],
            failure: null,
          };
        }),
      readiness: () =>
        Effect.succeed({
          requestedRevision: "r1",
          activeRevision: "r1",
          unavailableRoles: [],
          failure: null,
        }),
    };
    const authorizer: RunnerSourceSnapshotAuthorizerApi = {
      authorize: ({ headers }) =>
        Effect.sync(() => {
          authorizationChecks.push(headers.authorization ?? "");
          return sourceIdentity;
        }),
    };
    const routes = runnerSourceSnapshotRoutesLayer.pipe(
      Layer.provide(Layer.sync(RunnerSourceSupervisor, () => supervisor)),
      Layer.provide(Layer.sync(RunnerSourceSnapshotAuthorizer, () => authorizer)),
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      const request = new Request("http://localhost/_internal/runner-source/v1/activate", {
        method: "POST",
        headers: {
          authorization: "Bearer session-bound-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          identity: sourceIdentity,
          snapshot: snapshot("r1"),
        }),
      });
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(request),
        ),
      );

      expect(response.status).toBe(200);
      expect(authorizationChecks).toEqual(["Bearer session-bound-token"]);
      expect(activations).toEqual(["session-1:1:ordinary-runner"]);
    }).pipe(Effect.provide(HttpRouter.layer));
  });

  it.live("rejects an unauthorized session before source activation", () => {
    const activations: Array<string> = [];
    let authorizationCalls = 0;
    let bodyReads = 0;
    const supervisor: RunnerSourceSupervisorApi = {
      activate: ({ snapshot: requested }) =>
        Effect.sync(() => {
          activations.push(requested.revision);
          return {
            requestedRevision: requested.revision,
            activeRevision: requested.revision,
            unavailableRoles: [],
            failure: null,
          };
        }),
      readiness: () =>
        Effect.succeed({
          requestedRevision: "",
          activeRevision: null,
          unavailableRoles: ["ordinary-runner"],
          failure: "no-active-revision",
        }),
    };
    const authorizer: RunnerSourceSnapshotAuthorizerApi = {
      authorize: () =>
        Effect.sync(() => {
          authorizationCalls += 1;
        }).pipe(
          Effect.andThen(
            Effect.fail(new RunnerSourceSupervisorError({ reason: "session-role-unauthorized" })),
          ),
        ),
    };
    const routes = runnerSourceSnapshotRoutesLayer.pipe(
      Layer.provide(Layer.sync(RunnerSourceSupervisor, () => supervisor)),
      Layer.provide(Layer.sync(RunnerSourceSnapshotAuthorizer, () => authorizer)),
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            bodyReads += 1;
            controller.enqueue(new TextEncoder().encode("not read"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      const requestOptions: RequestInit & { readonly duplex: "half" } = {
        method: "POST",
        headers: {
          authorization: "Bearer rejected-token",
          "content-type": "application/json",
        },
        body,
        duplex: "half",
      };
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/_internal/runner-source/v1/activate", requestOptions),
          ),
        ),
      );

      expect(response.status).toBe(401);
      expect(authorizationCalls).toBe(1);
      expect(bodyReads).toBe(0);
      expect(activations).toEqual([]);
    }).pipe(Effect.provide(HttpRouter.layer));
  });

  it.live("enforces replacement authority through the authenticated activation route", () => {
    const workspaceRoot = join("/tmp", `runner-source-route-${randomUUID()}`);
    const stagedRevisions: Array<string> = [];
    const runtime: RunnerSourceRuntimeApi = {
      ...runtimeStorageDefaults,
      prepareSnapshot: (sourceRoot) =>
        Effect.sync(() => {
          stagedRevisions.push(sourceRoot);
        }),
      restart: () => Effect.void,
      verifyReadiness: () => Effect.succeed(true),
    };
    const authorizer: RunnerSourceSnapshotAuthorizerApi = {
      authorize: () => Effect.succeed(sourceIdentity),
    };
    const authorityRequests: Array<{
      readonly previous: { readonly revision: string; readonly digest: string } | null;
      readonly proposedRevision: string;
    }> = [];
    let allowCompatibleReplacement = false;
    const activationAuthority: RunnerSourceSnapshotActivationAuthorityApi["authorizeActivation"] =
      ({ previous, proposed }) => {
        const record = () =>
          authorityRequests.push({
            previous,
            proposedRevision: proposed.revision,
          });
        return previous === null || allowCompatibleReplacement
          ? Effect.sync(record)
          : Effect.sync(record).pipe(
              Effect.andThen(
                Effect.fail(new RunnerSourceSupervisorError({ reason: "incompatible-transition" })),
              ),
            );
      };
    const routes = runnerSourceSnapshotRoutesLayer.pipe(
      Layer.provideMerge(
        supervisorEnvironment(workspaceRoot, runtime, undefined, activationAuthority),
      ),
      Layer.provide(Layer.sync(RunnerSourceSnapshotAuthorizer, () => authorizer)),
    );

    return Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      const postSnapshot = (candidate: StagedSourceSnapshot) =>
        Effect.gen(function* () {
          const request = new Request("http://localhost/_internal/runner-source/v1/activate", {
            method: "POST",
            headers: {
              authorization: "Bearer session-bound-token",
              "content-type": "application/json",
            },
            body: JSON.stringify({ identity: sourceIdentity, snapshot: candidate }),
          });
          const response = yield* handler.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(request),
            ),
          );
          return response.status;
        });

      const first = yield* postSnapshot(snapshot("r1"));
      const stageCount = stagedRevisions.length;
      const replacement = yield* postSnapshot(snapshot("r2"));

      expect(first).toBe(200);
      expect(replacement).toBe(200);
      expect(authorityRequests[1]?.previous).toEqual({
        revision: "r1",
        digest: snapshot("r1").completion.filesDigest,
      });
      expect(authorityRequests).toEqual([
        { previous: null, proposedRevision: "r1" },
        {
          previous: { revision: "r1", digest: snapshot("r1").completion.filesDigest },
          proposedRevision: "r2",
        },
      ]);
      expect(stagedRevisions).toHaveLength(stageCount);

      allowCompatibleReplacement = true;
      const compatibleReplacement = yield* postSnapshot(snapshot("r2"));
      expect(compatibleReplacement).toBe(200);
      expect(stagedRevisions).toHaveLength(stageCount + 1);
      expect(authorityRequests.at(-1)?.previous).toEqual({
        revision: "r1",
        digest: snapshot("r1").completion.filesDigest,
      });
    }).pipe(
      Effect.provide(HttpRouter.layer),
      Effect.ensuring(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          yield* fileSystem.remove(workspaceRoot, { recursive: true, force: true });
        }).pipe(
          Effect.provide(testFileSystemLayer),
          Effect.catch(() => Effect.void),
        ),
      ),
    );
  });

  it.live("rejects a body identity that differs from the authenticated runner", () => {
    let activationCalls = 0;
    const supervisor: RunnerSourceSupervisorApi = {
      activate: () =>
        Effect.sync(() => {
          activationCalls += 1;
          return {
            requestedRevision: "r1",
            activeRevision: "r1",
            unavailableRoles: [],
            failure: null,
          };
        }),
      readiness: () =>
        Effect.succeed({
          requestedRevision: "",
          activeRevision: null,
          unavailableRoles: ["ordinary-runner"],
          failure: "no-active-revision",
        }),
    };
    const authorizer: RunnerSourceSnapshotAuthorizerApi = {
      authorize: () => Effect.succeed(sourceIdentity),
    };
    const routes = runnerSourceSnapshotRoutesLayer.pipe(
      Layer.provide(Layer.sync(RunnerSourceSupervisor, () => supervisor)),
      Layer.provide(Layer.sync(RunnerSourceSnapshotAuthorizer, () => authorizer)),
    );

    return Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      const response = yield* handler.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("http://localhost/_internal/runner-source/v1/activate", {
              method: "POST",
              headers: {
                authorization: "Bearer session-bound-token",
                "content-type": "application/json",
              },
              body: JSON.stringify({
                identity: { ...sourceIdentity, sessionId: "another-session" },
                snapshot: snapshot("r1"),
              }),
            }),
          ),
        ),
      );

      expect(response.status).toBe(401);
      expect(activationCalls).toBe(0);
    }).pipe(Effect.provide(HttpRouter.layer));
  });

  it.live("rejects oversized declared and streamed request bodies before activation", () => {
    let authorizationCalls = 0;
    let activationCalls = 0;
    const supervisor: RunnerSourceSupervisorApi = {
      activate: () =>
        Effect.sync(() => {
          activationCalls += 1;
          return {
            requestedRevision: "r1",
            activeRevision: "r1",
            unavailableRoles: [],
            failure: null,
          };
        }),
      readiness: () =>
        Effect.succeed({
          requestedRevision: "",
          activeRevision: null,
          unavailableRoles: ["ordinary-runner"],
          failure: "no-active-revision",
        }),
    };
    const authorizer: RunnerSourceSnapshotAuthorizerApi = {
      authorize: () =>
        Effect.sync(() => {
          authorizationCalls += 1;
          return sourceIdentity;
        }),
    };
    const routes = runnerSourceSnapshotRoutesLayer.pipe(
      Layer.provide(Layer.sync(RunnerSourceSupervisor, () => supervisor)),
      Layer.provide(Layer.sync(RunnerSourceSnapshotAuthorizer, () => authorizer)),
    );

    return Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      const invoke = (request: Request) =>
        handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
          Effect.provideService(HttpIncomingMessage.MaxBodySize, FileSystem.Size(32)),
        );
      const headers = {
        authorization: "Bearer session-bound-token",
        "content-type": "application/json",
      };
      const declaredLengthResponse = yield* invoke(
        new Request("http://localhost/_internal/runner-source/v1/activate", {
          method: "POST",
          headers: { ...headers, "content-length": "33" },
        }),
      );
      const streamedRequest = new Request("http://localhost/_internal/runner-source/v1/activate", {
        method: "POST",
        headers,
        body: new Uint8Array(33),
      });
      expect(streamedRequest.headers.get("content-length")).toBeNull();
      const streamedResponse = yield* invoke(streamedRequest);

      expect(declaredLengthResponse.status).toBe(413);
      expect(streamedResponse.status).toBe(413);
      expect(authorizationCalls).toBe(2);
      expect(activationCalls).toBe(0);
    }).pipe(Effect.provide(HttpRouter.layer));
  });

  it.live("times out a stalled request body and releases the body permit", () => {
    let authorizationCalls = 0;
    let activationCalls = 0;
    let activeReaders = 0;
    let maxActiveReaders = 0;
    let announceFirstRead!: () => void;
    const firstReadStarted = new Promise<void>((resolve) => {
      announceFirstRead = resolve;
    });
    const supervisor: RunnerSourceSupervisorApi = {
      activate: ({ snapshot: requested }) =>
        Effect.sync(() => {
          activationCalls += 1;
          return {
            requestedRevision: requested.revision,
            activeRevision: requested.revision,
            unavailableRoles: [],
            failure: null,
          };
        }),
      readiness: () =>
        Effect.succeed({
          requestedRevision: "",
          activeRevision: null,
          unavailableRoles: ["ordinary-runner"],
          failure: "no-active-revision",
        }),
    };
    const authorizer: RunnerSourceSnapshotAuthorizerApi = {
      authorize: () =>
        Effect.sync(() => {
          authorizationCalls += 1;
          return sourceIdentity;
        }),
    };
    const routes = runnerSourceSnapshotRoutesLayer.pipe(
      Layer.provide(Layer.sync(RunnerSourceSupervisor, () => supervisor)),
      Layer.provide(Layer.sync(RunnerSourceSnapshotAuthorizer, () => authorizer)),
      Layer.provideMerge(TestClockService.layer()),
    );

    return Effect.gen(function* () {
      const handler = yield* HttpRouter.toHttpEffect(routes);
      const headers = {
        authorization: "Bearer session-bound-token",
        "content-type": "application/json",
      };
      const makeRequest = (content: string, blockFirstRead = false) => {
        const body = new ReadableStream<Uint8Array>(
          {
            async pull(controller) {
              activeReaders += 1;
              maxActiveReaders = Math.max(maxActiveReaders, activeReaders);
              try {
                if (blockFirstRead) {
                  announceFirstRead();
                  await new Promise<void>(() => undefined);
                }
                controller.enqueue(new TextEncoder().encode(content));
                controller.close();
              } finally {
                activeReaders -= 1;
              }
            },
          },
          { highWaterMark: 0 },
        );
        const requestOptions: RequestInit & { readonly duplex: "half" } = {
          method: "POST",
          headers,
          body,
          duplex: "half",
        };
        return new Request("http://localhost/_internal/runner-source/v1/activate", requestOptions);
      };
      const invoke = (request: Request) =>
        handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(request),
          ),
        );
      const malformedRequest = makeRequest("{ malformed", true);
      const validRequest = makeRequest(
        JSON.stringify({ identity: sourceIdentity, snapshot: snapshot("r-serialized") }),
      );
      const malformedResponse = yield* invoke(malformedRequest).pipe(Effect.forkScoped);
      yield* Effect.promise(() => firstReadStarted);
      const validResponse = yield* invoke(validRequest).pipe(Effect.forkScoped);
      yield* Effect.yieldNow;

      expect(maxActiveReaders).toBe(1);
      yield* TestClockService.adjust(stagedSourceActivationTimeouts.requestBody);
      const responses = yield* Effect.all([
        Fiber.join(malformedResponse),
        Fiber.join(validResponse),
      ]);

      expect(responses.map((response) => response.status)).toEqual([408, 200]);
      expect(JSON.stringify(responses[0]?.body.toJSON())).toContain("request-body-timeout");
      expect(authorizationCalls).toBe(2);
      expect(activationCalls).toBe(1);
    }).pipe(Effect.provide(Layer.mergeAll(TestClockService.layer(), HttpRouter.layer)));
  });
});

const ownedIdentity = {
  ...sourceIdentity,
  sessionId: "11111111-1111-4111-8111-111111111111",
  generation: 7,
};
const ownedEnv = {
  SHEET_WORKFLOWS_ROLE: "runner",
  WORKFLOWS_STATE_PLANE_POLICY: "owned-admission",
  WORKFLOWS_PREVIEW_SESSION_ID: ownedIdentity.sessionId,
  WORKFLOWS_PREVIEW_GENERATION: "7",
};
const ownedFixture = (workspaceRoot: string) => {
  const events: string[] = [];
  const state = { token: ownedIdentity, allow: false, interrupt: false };
  const options = {
    workspaceRoot,
    stagedRoot: join(workspaceRoot, "staged"),
    activeRoot: join(workspaceRoot, "active"),
    runtime: {
      ...runtimeStorageDefaults,
      prepareSnapshot: () =>
        Effect.sync(() => {
          events.push("prepare");
        }),
      restart: () =>
        Effect.sync(() => {
          events.push("restart");
        }),
      verifyReadiness: () => Effect.succeed(true),
    },
    authorizer: {
      authorize: (): Effect.Effect<StagedRunnerSnapshotIdentity, RunnerSourceSupervisorError> =>
        state.interrupt ? Effect.interrupt : Effect.succeed(state.token),
    },
    authorizeActivation: (({ identity, previous, proposed }) => {
      expect(identity).toEqual(ownedIdentity);
      expect(previous).toEqual(
        events.length === 0
          ? null
          : { revision: "one", digest: snapshot("one").completion.filesDigest },
      );
      events.push("authorize:" + proposed.revision + ":" + proposed.completion.filesDigest);
      if (previous && !state.allow)
        return Effect.fail(new RunnerSourceSupervisorError({ reason: "denied" }));
      return Effect.void;
    }) satisfies RunnerSourceSnapshotActivationAuthorityApi["authorizeActivation"],
    identity: browserIdentity,
    runtimeRole: "browser-runner",
    statePlanePolicy: "shared-admission",
  };
  return { options, state, events };
};
const activationPath = "/_internal/runner-source/v1/activate";
const webRequest = (path: string, body?: unknown) =>
  HttpServerRequest.fromWeb(
    new Request(
      "http://localhost" + path,
      body === undefined
        ? {}
        : {
            method: "POST",
            headers: { authorization: "Bearer synthetic", "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    ),
  );
const ownedEnvironment = (env: Record<string, unknown>) =>
  Layer.mergeAll(
    testFileSystemLayer,
    HttpRouter.layer,
    ConfigProvider.layer(ConfigProvider.fromUnknown(env)),
  );

it.live(
  "pins owned receiver configuration, verifier and durable authority through replacement",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspace = yield* fs.makeTempDirectoryScoped();
        const { options, state, events } = ownedFixture(workspace);
        const routes = ownedRunnerHealthRoutesWithSource(Effect.succeed(true), options);
        options.authorizer.authorize = () => Effect.succeed(ownedIdentity);
        options.authorizeActivation = () => Effect.void;
        const handler = yield* HttpRouter.toHttpEffect(routes);
        const send = (request: HttpServerRequest.HttpServerRequest) =>
          handler.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
        const post = (revision: string, identity: StagedRunnerSnapshotIdentity = ownedIdentity) =>
          send(webRequest(activationPath, { identity, snapshot: snapshot(revision) }));
        expect((yield* send(webRequest("/live"))).status).toBe(200);
        expect((yield* send(webRequest("/ready"))).status).toBe(200);
        for (const foreign of [
          { ...ownedIdentity, generation: 8 },
          { ...ownedIdentity, sessionId: randomUUID() },
          { ...ownedIdentity, role: browserIdentity.role },
        ]) {
          state.token = foreign;
          expect((yield* post("one", foreign)).status).toBe(401);
          expect((yield* post("one")).status).toBe(401);
          state.token = ownedIdentity;
          expect((yield* post("one", foreign)).status).toBe(401);
        }
        state.interrupt = true;
        const interrupted = yield* Effect.exit(post("one"));
        expect(interrupted._tag === "Failure" && Cause.hasInterruptsOnly(interrupted.cause)).toBe(
          true,
        );
        state.interrupt = false;
        expect(events).toEqual([]);
        expect(yield* fs.readDirectory(workspace)).toEqual([]);
        const activate = (revision: string) =>
          Effect.gen(function* () {
            const response = yield* post(revision);
            expect(response.status).toBe(200);
            return yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
          });
        expect(yield* activate("one")).toMatchObject({ activeRevision: "one", failure: null });
        const denied = yield* activate("two");
        expect(denied).toMatchObject({
          requestedRevision: "two",
          activeRevision: "one",
          failure: "snapshot-activation-authority-rejected",
        });
        const one = "authorize:one:" + snapshot("one").completion.filesDigest;
        const two = "authorize:two:" + snapshot("two").completion.filesDigest;
        expect(events).toEqual([one, "prepare", "restart", two]);
        state.allow = true;
        expect(yield* activate("two")).toMatchObject({ activeRevision: "two", failure: null });
        expect(events).toEqual([one, "prepare", "restart", two, two, "prepare", "restart"]);
      }),
    ).pipe(Effect.provide(ownedEnvironment(ownedEnv))),
);

it.live("requires explicit owned runner session, generation and authorization", () =>
  Effect.gen(function* () {
    const { options, events } = ownedFixture("/tmp/synthetic-unused");
    const rejection = (candidate: typeof options, env: Record<string, unknown> = ownedEnv) =>
      Effect.flip(
        Effect.scoped(
          HttpRouter.toHttpEffect(
            ownedRunnerHealthRoutesWithSource(Effect.succeed(false), candidate),
          ),
        ).pipe(Effect.provide(ownedEnvironment(env))),
      );
    for (const patch of [
      { WORKFLOWS_PREVIEW_GENERATION: undefined },
      { WORKFLOWS_PREVIEW_GENERATION: "0" },
      { WORKFLOWS_PREVIEW_GENERATION: "1.5" },
      { WORKFLOWS_PREVIEW_SESSION_ID: "invalid" },
    ]) {
      expect(yield* rejection(options, { ...ownedEnv, ...patch })).toMatchObject({
        _tag: "ConfigError",
      });
    }
    for (const key of [
      "SHEET_WORKFLOWS_ROLE",
      "WORKFLOWS_PREVIEW_SESSION_ID",
      "WORKFLOWS_PREVIEW_GENERATION",
    ]) {
      const failure = yield* rejection(options, { ...ownedEnv, [key]: "private-fixture-value" });
      expect(failure._tag, key).toBe("ConfigError");
      expect(String(failure)).toContain(key);
      expect(String(failure)).not.toContain("private-fixture-value");
      expect(JSON.stringify(failure)).not.toContain("private-fixture-value");
    }
    const invalid = (field: string) => ({
      _tag: "RunnerSourceSupervisorError",
      reason: "owned-runner-source-config-invalid:" + field,
    });
    for (const [patch, field] of [
      [{ WORKFLOWS_PREVIEW_SESSION_ID: undefined }, "sessionId"],
      [{ WORKFLOWS_PREVIEW_SESSION_ID: "" }, "sessionId"],
      [{ SHEET_WORKFLOWS_ROLE: "browser-runner" }, "role"],
      [{ SHEET_WORKFLOWS_ROLE: "api" }, "role"],
      [{ SHEET_WORKFLOWS_ROLE: undefined }, "role"],
      [{ WORKFLOWS_STATE_PLANE_POLICY: "shared-admission" }, "policy"],
      [{ WORKFLOWS_STATE_PLANE_POLICY: "private-fixture-value" }, "policy"],
      [{ WORKFLOWS_STATE_PLANE_POLICY: undefined }, "policy"],
    ] as const) {
      expect(yield* rejection(options, { ...ownedEnv, ...patch })).toMatchObject(invalid(field));
    }
    for (const key of ["authorizeActivation", "authorizer", "runtime"]) {
      expect(yield* rejection({ ...options, [key]: undefined })).toMatchObject(invalid(key));
    }
    for (const key of ["stagedRoot", "activeRoot", "workspaceRoot"]) {
      for (const value of [undefined, "  "]) {
        expect(yield* rejection({ ...options, [key]: value })).toMatchObject(invalid(key));
      }
    }
    expect(events).toEqual([]);
  }),
);
it.live("identifies each malformed runtime method before invoking it", () =>
  Effect.gen(function* () {
    const { options, events } = ownedFixture("/tmp/synthetic-unused");
    for (const name of Object.keys(options.runtime)) {
      for (const value of [null, undefined, "private-fixture-value"]) {
        if (name === "isRevisionSafelyReclaimable" && value === undefined) continue;
        const runtime = { ...options.runtime, [name]: value };
        const failure = yield* Effect.flip(
          Effect.scoped(
            HttpRouter.toHttpEffect(
              ownedRunnerHealthRoutesWithSource(Effect.succeed(false), { ...options, runtime }),
            ),
          ).pipe(Effect.provide(ownedEnvironment(ownedEnv))),
        );
        expect(failure).toMatchObject({
          _tag: "RunnerSourceSupervisorError",
          reason: "owned-runner-source-config-invalid:runtime." + name,
        });
      }
    }
    expect(events).toEqual([]);
  }),
);

it.live("keeps default and shared runner health routes free of activation", () =>
  Effect.gen(function* () {
    for (const env of [{}, { WORKFLOWS_STATE_PLANE_POLICY: "shared-admission" }]) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const handler = yield* HttpRouter.toHttpEffect(runnerHealthRoutes(Effect.succeed(false)));
          const send = (request: HttpServerRequest.HttpServerRequest) =>
            handler.pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
          expect((yield* send(webRequest("/live"))).status).toBe(200);
          expect((yield* send(webRequest("/ready"))).status).toBe(503);
          expect(yield* Effect.flip(send(webRequest(activationPath, {})))).toMatchObject({
            reason: { _tag: "RouteNotFound" },
          });
        }),
      ).pipe(Effect.provide(ownedEnvironment(env)));
    }
  }),
);

for (const implementation of ["authorizer", "runtime", "without reclaim"] as const) {
  it.live("preserves the original class receiver for " + implementation, () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { options } = ownedFixture(yield* fs.makeTempDirectoryScoped());
        class Authorizer {
          #identity = ownedIdentity;
          authorize() {
            return Effect.succeed(this.#identity);
          }
        }
        class Runtime {
          #calls: string[] = [];
          get calls() {
            return this.#calls;
          }
          estimatePreparedSnapshotBytes() {
            this.#calls.push("estimate");
            return Effect.succeed(1000);
          }
          prepareSnapshot() {
            this.#calls.push("prepare");
            return Effect.void;
          }
          restart() {
            this.#calls.push("restart");
            return Effect.void;
          }
          verifyReadiness() {
            this.#calls.push("ready");
            return Effect.succeed(true);
          }
          isRevisionSafelyReclaimable() {
            this.#calls.push("reclaim");
            return Effect.succeed(true);
          }
        }
        const authorizer = new Authorizer();
        const runtime = new Runtime();
        const captured = {
          ...options,
          authorizer: implementation === "authorizer" ? authorizer : options.authorizer,
          runtime:
            implementation === "runtime"
              ? runtime
              : {
                  ...options.runtime,
                  isRevisionSafelyReclaimable:
                    implementation === "without reclaim"
                      ? undefined
                      : options.runtime.isRevisionSafelyReclaimable,
                },
          authorizeActivation: () => Effect.void,
          maxStagedStorageBytes: 2 * (4096 + 1000),
        };
        const routes = ownedRunnerHealthRoutesWithSource(Effect.succeed(true), captured);
        Object.assign(captured, {
          authorizer: null,
          runtime: null,
          authorizeActivation: () => Effect.die("replaced authority"),
        });
        authorizer.authorize = () => Effect.die("replaced authorizer");
        runtime.estimatePreparedSnapshotBytes = () => Effect.die("replaced estimate");
        runtime.restart = () => Effect.die("replaced restart");
        runtime.verifyReadiness = () => Effect.die("replaced readiness");
        runtime.prepareSnapshot = () => Effect.die("replaced runtime");
        runtime.isRevisionSafelyReclaimable = () => Effect.die("replaced reclaim");
        const handler = yield* HttpRouter.toHttpEffect(routes);
        for (const revision of ["one", "two", "three"]) {
          const request = webRequest(activationPath, {
            identity: ownedIdentity,
            snapshot: snapshot(revision),
          });
          const response = yield* handler.pipe(
            Effect.provideService(HttpServerRequest.HttpServerRequest, request),
          );
          expect(response.status).toBe(200);
          const result = yield* Effect.promise(() => HttpServerResponse.toWeb(response).json());
          if (implementation === "without reclaim" && revision === "three") {
            expect(result).toMatchObject({
              activeRevision: "two",
              failure: "staged-storage-capacity-exceeded",
            });
          } else expect(result).toMatchObject({ activeRevision: revision, failure: null });
        }
        if (implementation === "runtime") {
          expect(runtime.calls).toContain("reclaim");
          expect(runtime.calls.filter((call) => call === "ready")).toHaveLength(3);
        }
      }),
    ).pipe(Effect.provide(ownedEnvironment(ownedEnv))),
  );
}
