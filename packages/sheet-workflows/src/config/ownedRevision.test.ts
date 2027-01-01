import { clusterSelectionLayer } from "../cluster/storage";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Option, Stream } from "effect";
import { HttpRouter, HttpServerRequest } from "effect/unstable/http";
import { Reactivity } from "effect/unstable/reactivity";
import { SqlClient, Statement } from "effect/unstable/sql";
import { apiHealthRoutesLayer } from "../http";
import { config } from "./config";
import { sheetWorkflowsRuntimePolicy } from "./runtimePolicy";

const git = "a".repeat(40);
const digest = "sha256:" + "b".repeat(64);
const sessionId = "00000000-0000-4000-8000-000000000223";
const binding = {
  schemaVersion: 1,
  statePlanePolicy: "owned-admission",
  sessionId,
  owner: sessionId,
  generation: 7,
  attemptId: "attempt-7",
  sourceRevision: git,
  workflowClusterStorePrefix: "wf6911c4b5799f2e1821dbc8c_cluster",
  controllerUrl: "https://controller.fixture.invalid/owned%23route",
  triggers: [],
  smokeEnabled: true,
  smokeTargets: [],
  ownedInertSmokeTarget: { schemaVersion: 1, kind: "owned-inert", target: "smoke.echo" },
};
const env = (role: string, revision = git) => ({
  SHEET_WORKFLOWS_ROLE: role,
  WORKFLOWS_STATE_PLANE_POLICY: "owned-admission",
  WORKFLOWS_PREVIEW_SESSION_ID: sessionId,
  WORKFLOWS_PREVIEW_GENERATION: "7",
  WORKFLOWS_PREVIEW_GROUP_TARGET: "workflow-execution:" + "c".repeat(64),
  WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: "c".repeat(64),
  WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY: digest,
  WORKFLOWS_PREVIEW_ATTEMPT_ID: "attempt-7",
  WORKFLOWS_SOURCE_REVISION: revision,
  WORKFLOWS_TRIGGER_CONTROLLER_URL: binding.controllerUrl,
  WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({ ...binding, sourceRevision: revision }),
  WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "autoCheckin",
  WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "true",
  WORKFLOWS_TRIGGER_TARGET_OWNER: "inherited",
});
const layer = (values: Record<string, unknown>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(values));
const policy = (values: Record<string, unknown>) =>
  sheetWorkflowsRuntimePolicy.pipe(Effect.provide(layer(values)));
const readiness = (
  values: Record<string, unknown>,
  ready: boolean,
  route = "ready",
  drift?: {
    admitted: Record<string, unknown>;
    request: Record<string, unknown>;
    queries: string[];
  },
) =>
  Effect.gen(function* () {
    const rows = (query: string) => {
      drift?.queries.push(query);
      return Effect.succeed([{ ready }]);
    };
    const sql = yield* SqlClient.make({
      acquirer: Effect.succeed({
        execute: rows,
        executeRaw: () => Effect.void,
        executeUnprepared: rows,
        executeValues: () => Effect.succeed([]),
        executeStream: () => Stream.empty,
      }),
      compiler: Statement.makeCompilerSqlite(),
      spanAttributes: [],
    }).pipe(Effect.provide(Reactivity.layer));
    const admission = drift
      ? clusterSelectionLayer(yield* policy(drift.admitted)).pipe(
          Layer.provide(layer(drift.admitted)),
        )
      : Layer.empty;
    const handler = yield* HttpRouter.toHttpEffect(
      apiHealthRoutesLayer.pipe(Layer.provide(admission), Layer.provide(HttpRouter.layer)),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    return yield* handler.pipe(
      Effect.provide(layer(drift?.request ?? values)),
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://fixture.invalid/" + route)),
      ),
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  }).pipe(Effect.provide(layer(values)), Effect.scoped);
it.effect("preserves owned Git identity without claiming evidence or readiness", () =>
  Effect.gen(function* () {
    for (const revision of [git, digest]) {
      for (const role of ["api", "runner"]) {
        const values = env(role, revision);
        const p = yield* policy(values);
        expect(p.sourceRevision).toBe(revision);
        expect(p.evidenceSourceDigest).toBe(revision === git ? "" : digest);
        expect(p.triggerTargetOwner).toEqual(Option.none());
        expect(p.autonomousTriggerNames).toEqual([]);
        expect(p.smokeEnqueue).toBe(false);
        expect(
          yield* Effect.isSuccess(
            config.workflowsSourceRevision.pipe(Effect.provide(layer(values))),
          ),
        ).toBe(revision === digest);
      }
      for (const ready of [false, true]) {
        const response = yield* readiness(env("api", revision), ready);
        expect(response.status).toBe(ready ? 200 : 503);
        expect(response.headers["x-tiara-workflows-source-revision"]).toBe(revision);
        expect(response.headers["x-tiara-preview-generation"]).toBe("7");
      }
    }
  }),
);
it.effect("requires unambiguous exact owned revision evidence", () =>
  Effect.gen(function* () {
    for (const role of ["api", "runner"]) {
      const values = env(role);
      for (const revision of [
        "",
        git.slice(1),
        git.toUpperCase(),
        "a".repeat(64),
        "0".repeat(40),
        "sha256:" + "0".repeat(64),
        "c".repeat(40),
        digest,
      ]) {
        expect(
          yield* Effect.isFailure(policy({ ...values, WORKFLOWS_SOURCE_REVISION: revision })),
        ).toBe(true);
      }
      for (const patch of [
        { attemptId: undefined },
        { attemptId: "other" },
        { owner: "other" },
        { generation: 8 },
        { sessionId: "other" },
        { sourceRevision: "other" },
        { workflowClusterStorePrefix: undefined },
        { controllerUrl: "other" },
      ]) {
        expect(
          yield* Effect.isFailure(
            policy({
              ...values,
              WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({ ...binding, ...patch }),
            }),
          ),
        ).toBe(true);
      }
      for (const key of [
        "WORKFLOWS_PREVIEW_ATTEMPT_ID",
        "WORKFLOWS_PREVIEW_GENERATION",
        "WORKFLOWS_OWNED_PREVIEW_BINDINGS",
        "WORKFLOWS_PREVIEW_SESSION_ID",
        "WORKFLOWS_SOURCE_REVISION",
      ]) {
        expect(yield* Effect.isFailure(policy({ ...values, [key]: undefined }))).toBe(true);
      }
      for (const raw of [
        "private",
        '{"owner":"private",' + values.WORKFLOWS_OWNED_PREVIEW_BINDINGS.slice(1),
      ]) {
        const error = yield* Effect.flip(
          policy({ ...values, WORKFLOWS_OWNED_PREVIEW_BINDINGS: raw }),
        );
        expect(JSON.stringify(error)).not.toContain("private");
      }
    }
  }),
);
it.effect("keeps all other policies digest-only and unbound defaults unavailable", () =>
  Effect.gen(function* () {
    for (const role of ["runner", "api", "combined", "browser-runner", "producer"]) {
      for (const state of ["deployment-default", "shared-admission", "owned-admission"]) {
        if (state === "owned-admission" && (role === "api" || role === "runner")) continue;
        expect(
          yield* Effect.isFailure(policy({ ...env(role), WORKFLOWS_STATE_PLANE_POLICY: state })),
        ).toBe(true);
      }
    }
    expect((yield* policy({})).evidenceSourceDigest).toBe("");
  }),
);

const group = "c".repeat(64);
const uid = (n: number) => "00000000-0000-4000-8000-00000000000" + n;
const complete = Effect.fnUntraced(function* (revision: string) {
  const loaded = yield* policy({});
  return {
    ...env("api", revision),
    WORKFLOWS_PREVIEW_API_ENDPOINT: "https://api.fixture.invalid",
    WORKFLOWS_PREVIEW_GROUP_TARGET: "workflow-execution:" + group,
    WORKFLOWS_PREVIEW_API_ARTIFACT_DIGEST: digest,
    WORKFLOWS_PREVIEW_MANIFEST_DIGEST: digest,
    WORKFLOWS_PREVIEW_SCHEMA_ARTIFACT_DIGEST: loaded.schemaArtifactDigest,
    WORKFLOWS_PREVIEW_CATALOG_DIGEST: loaded.workflowContractCatalogDigest,
    WORKFLOWS_PREVIEW_API_CLIENT_ID_DIGEST: "a".repeat(64),
    WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY: digest,
    WORKFLOWS_PREVIEW_DATABASE_OID: "42",
    WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: group,
    WORKFLOWS_PREVIEW_RUNNER_SERVICE_UID: uid(1),
    WORKFLOWS_PREVIEW_RUNNER_WORKLOAD_UID: uid(2),
    WORKFLOWS_PREVIEW_RUNNER_MANIFEST_DIGEST: "d".repeat(64),
    WORKFLOWS_PREVIEW_NAMESPACE_UID: uid(3),
    WORKFLOWS_PREVIEW_SOURCE_SNAPSHOT_DIGEST: "e".repeat(64),
  };
});
const extra = {
  "x-tiara-workflows-state-plane-policy": "owned-admission",
  "x-tiara-preview-attempt": "attempt-7",
  "x-tiara-preview-api-client-id-digest": "a".repeat(64),
  "x-tiara-preview-execution-database": digest,
  "x-tiara-preview-database-oid": "42",
  "x-tiara-preview-state-binding": group,
  "x-tiara-preview-workflow-cluster-store-prefix": "wf6911c4b5799f2e1821dbc8c_cluster",
  "x-tiara-preview-runner-service-uid": uid(1),
  "x-tiara-preview-runner-workload-uid": uid(2),
  "x-tiara-preview-runner-manifest": "d".repeat(64),
  "x-tiara-preview-namespace-uid": uid(3),
  "x-tiara-preview-source-snapshot": "e".repeat(64),
};
it.effect("projects complete owned API identity independently of SQL readiness", () =>
  Effect.gen(function* () {
    for (const revision of [git, digest]) {
      const values = yield* complete(revision);
      for (const ready of [true, false]) {
        const r = yield* readiness(values, ready);
        expect(r.status).toBe(ready ? 200 : 503);
        expect(
          Object.fromEntries(Object.entries(r.headers).filter(([k]) => k.startsWith("x-tiara-"))),
        ).toEqual({
          ...extra,
          "x-tiara-workflows-source-revision": revision,
          "x-tiara-workflows-role": "api",
          "x-tiara-workflows-producer-only": "false",
          "x-tiara-workflows-runner": "false",
          "x-tiara-workflows-reconciliation-consumer": "false",
          "x-tiara-workflows-autonomous-triggers": "",
          "x-tiara-workflows-smoke-enqueue": "false",
          "x-tiara-preview-session": sessionId,
          "x-tiara-preview-generation": "7",
          "x-tiara-preview-api-endpoint": "https://api.fixture.invalid",
          "x-tiara-preview-workflow-group": "workflow-execution:" + group,
          "x-tiara-preview-api-artifact": digest,
          "x-tiara-preview-deployed-manifest": digest,
          "x-tiara-preview-schema-artifact": values.WORKFLOWS_PREVIEW_SCHEMA_ARTIFACT_DIGEST,
          "x-tiara-preview-workflow-catalog": values.WORKFLOWS_PREVIEW_CATALOG_DIGEST,
        });
      }
      expect(
        Object.keys((yield* readiness(values, false, "live")).headers).some((k) =>
          k.startsWith("x-tiara-"),
        ),
      ).toBe(false);
    }
  }),
);

const withheld = (headers: Readonly<Record<string, string>>) => {
  for (const name of Object.keys(extra)) expect(headers[name]).toBeUndefined();
};
it.effect("withholds the entire owned set for incomplete, unsafe or inconsistent claims", () =>
  Effect.gen(function* () {
    const values = yield* complete(git);
    for (const key of Object.keys(values).filter(
      (k) => k.startsWith("WORKFLOWS_PREVIEW_") && !/_(SESSION_ID|GENERATION|ATTEMPT_ID)$/.test(k),
    )) {
      const response = yield* readiness({ ...values, [key]: undefined }, true);
      expect(response.status).toBe(
        [
          "WORKFLOWS_PREVIEW_GROUP_TARGET",
          "WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST",
          "WORKFLOWS_PREVIEW_EXECUTION_DATABASE_IDENTITY",
        ].includes(key)
          ? 503
          : 200,
      );
      withheld(response.headers);
    }
    for (const patch of [
      { WORKFLOWS_PREVIEW_DATABASE_OID: "4294967296" },
      { WORKFLOWS_PREVIEW_DATABASE_OID: "042" },
      { WORKFLOWS_PREVIEW_NAMESPACE_UID: uid(2) },
      { WORKFLOWS_PREVIEW_RUNNER_WORKLOAD_UID: "private-marker\r\nx-other: value" },
      { WORKFLOWS_PREVIEW_RUNNER_SERVICE_UID: "Bearer private-marker" },
      { WORKFLOWS_PREVIEW_API_CLIENT_ID_DIGEST: "private-marker" },
      { WORKFLOWS_PREVIEW_SOURCE_SNAPSHOT_DIGEST: "0".repeat(64) },
      { WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: "d".repeat(64) },
      { WORKFLOWS_PREVIEW_CATALOG_DIGEST: digest },
      { WORKFLOWS_PREVIEW_SCHEMA_ARTIFACT_DIGEST: digest },
      {
        WORKFLOWS_PREVIEW_ATTEMPT_ID: "private-marker",
        WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({
          ...binding,
          attemptId: "private-marker",
        }),
      },
    ]) {
      const r = yield* readiness({ ...values, ...patch }, false);
      expect(r.status).toBe(503);
      withheld(r.headers);
      expect(JSON.stringify(r.headers)).not.toContain("private-marker");
    }
  }),
);
it.effect("keeps owned API metadata out of unrelated policies and unbound restarts", () =>
  Effect.gen(function* () {
    const values = yield* complete(digest);
    for (const [role, state] of [
      ["api", "shared-admission"],
      ["api", "deployment-default"],
      ["producer", "shared-admission"],
      ["combined", "deployment-default"],
      ["browser-runner", "owned-admission"],
      ["runner", "owned-admission"],
    ] as const) {
      const r = yield* readiness(
        {
          ...values,
          SHEET_WORKFLOWS_ROLE: role,
          WORKFLOWS_STATE_PLANE_POLICY: state,
          WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "",
          WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "false",
          WORKFLOWS_TRIGGER_TARGET_OWNER: "",
        },
        true,
      );
      withheld(r.headers);
    }
    withheld(
      (yield* readiness(
        { ...values, WORKFLOWS_PREVIEW_ATTEMPT_ID: "", WORKFLOWS_OWNED_PREVIEW_BINDINGS: "" },
        true,
      )).headers,
    );
    withheld((yield* readiness({}, true)).headers);
  }),
);
it.effect("keeps admitted headers and SQL together across provider changes", () =>
  Effect.gen(function* () {
    const a = yield* complete(git);
    const otherPrefix = "w" + "a".repeat(24) + "_cluster";
    const b = {
      ...a,
      WORKFLOWS_PREVIEW_ATTEMPT_ID: "attempt-8",
      WORKFLOWS_PREVIEW_STATE_BINDING_DIGEST: "d".repeat(64),
      WORKFLOWS_PREVIEW_GROUP_TARGET: "workflow-execution:" + "d".repeat(64),
      WORKFLOWS_OWNED_PREVIEW_BINDINGS: JSON.stringify({
        ...binding,
        attemptId: "attempt-8",
        workflowClusterStorePrefix: otherPrefix,
      }),
    };
    for (const [mounted, request] of [
      [b, a],
      [a, b],
      [b, b],
    ] as const) {
      const queries: string[] = [];
      const res = yield* readiness(mounted, true, "ready", { admitted: a, request, queries });
      expect(res.status).toBe(200);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain(binding.workflowClusterStorePrefix + "_runners");
      expect(res.headers).toMatchObject(extra);
    }
  }),
);

it.effect("keeps role and physical claims from admission even if later configuration changes", () =>
  Effect.gen(function* () {
    const a = yield* complete(digest);
    const producer = {
      ...a,
      SHEET_WORKFLOWS_ROLE: "producer",
      WORKFLOWS_STATE_PLANE_POLICY: "shared-admission",
      WORKFLOWS_AUTONOMOUS_TRIGGER_NAMES: "",
      WORKFLOWS_SMOKE_WORKFLOW_ENABLED: "false",
      WORKFLOWS_TRIGGER_TARGET_OWNER: "",
    };
    const shared = { ...producer, SHEET_WORKFLOWS_ROLE: "api" };
    const changed = {
      ...a,
      WORKFLOWS_PREVIEW_DATABASE_OID: "43",
      WORKFLOWS_PREVIEW_RUNNER_SERVICE_UID: uid(4),
    };
    for (const other of [producer, shared, changed]) {
      const queries: string[] = [];
      const res = yield* readiness(other, false, "ready", { admitted: a, request: other, queries });
      expect(res.status).toBe(503);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain(binding.workflowClusterStorePrefix + "_locks");
      expect(res.headers).toMatchObject(extra);
      const live = yield* readiness(other, true, "live", { admitted: a, request: other, queries });
      expect(live.status).toBe(200);
      expect(queries).toHaveLength(1);
      withheld(live.headers);
    }
    for (const admitted of [producer, shared]) {
      const queries: string[] = [];
      const res = yield* readiness(a, true, "ready", { admitted, request: a, queries });
      expect(res.status).toBe(200);
      expect(res.headers["x-tiara-workflows-role"]).toBe(admitted.SHEET_WORKFLOWS_ROLE);
      withheld(res.headers);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain(
        admitted === producer ? "SELECT TRUE" : "sheet_workflows_runners",
      );
    }
  }),
);
