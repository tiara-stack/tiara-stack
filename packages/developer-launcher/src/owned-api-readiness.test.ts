import { expect, it } from "@effect/vitest";
import { Effect, Cause } from "effect";
import { observeOwnedApiReadiness as observe } from "./owned-api-readiness";
const digest = (n: string) => "sha256:" + n.repeat(64);
const uid = (n: number) => "00000000-0000-4000-8000-00000000000" + n;
const pins = {
  sessionId: uid(1),
  generation: 7,
  attemptId: "attempt-7",
  apiOAuthClientIdDigest: "b".repeat(64),
  revision: "a".repeat(40),
  endpoint: "https://api.fixture.invalid",
  workflowGroupTarget: "workflow-execution:" + "c".repeat(64),
  executionDatabaseIdentity: digest("1"),
  databaseOid: "42",
  workflowStateBindingDigest: "c".repeat(64),
  workflowClusterStorePrefix: "wf6911c4b5799f2e1821dbc8c_cluster",
  apiArtifactDigest: digest("2"),
  deployedManifestDigest: digest("3"),
  schemaArtifactDigest: digest("4"),
  workflowContractCatalogDigest: digest("5"),
  runnerServiceUid: uid(2),
  runnerWorkloadUid: uid(3),
  namespaceUid: uid(4),
  runnerManifestDigest: "d".repeat(64),
  sourceSnapshotDigest: "e".repeat(64),
  role: "api",
  statePlanePolicy: "owned-admission",
  producerOnly: false,
  workflowRunner: false,
  reconciliationConsumer: false,
  autonomousTriggers: [],
  smokeEnqueue: false,
};
const headers: Record<string, string> = {
  "x-tiara-preview-session": uid(1),
  "x-tiara-preview-generation": "7",
  "x-tiara-preview-attempt": "attempt-7",
  "x-tiara-preview-api-client-id-digest": "b".repeat(64),
  "x-tiara-workflows-source-revision": "a".repeat(40),
  "x-tiara-preview-api-endpoint": "https://api.fixture.invalid",
  "x-tiara-preview-workflow-group": "workflow-execution:" + "c".repeat(64),
  "x-tiara-preview-execution-database": digest("1"),
  "x-tiara-preview-database-oid": "42",
  "x-tiara-preview-state-binding": "c".repeat(64),
  "x-tiara-preview-workflow-cluster-store-prefix": "wf6911c4b5799f2e1821dbc8c_cluster",
  "x-tiara-preview-api-artifact": digest("2"),
  "x-tiara-preview-deployed-manifest": digest("3"),
  "x-tiara-preview-schema-artifact": digest("4"),
  "x-tiara-preview-workflow-catalog": digest("5"),
  "x-tiara-preview-runner-service-uid": uid(2),
  "x-tiara-preview-runner-workload-uid": uid(3),
  "x-tiara-preview-runner-manifest": "d".repeat(64),
  "x-tiara-preview-namespace-uid": uid(4),
  "x-tiara-preview-source-snapshot": "e".repeat(64),
  "x-tiara-workflows-state-plane-policy": "owned-admission",
  "x-tiara-workflows-role": "api",
  "x-tiara-workflows-producer-only": "false",
  "x-tiara-workflows-runner": "false",
  "x-tiara-workflows-reconciliation-consumer": "false",
  "x-tiara-workflows-autonomous-triggers": "",
  "x-tiara-workflows-smoke-enqueue": "false",
};
it.effect("requires numeric 200 independently of matching Git or digest identity", () =>
  Effect.gen(function* () {
    for (const revision of [pins.revision, digest("f")]) {
      const actual = {
        ...headers,
        "x-tiara-workflows-source-revision": revision,
        date: "unrelated",
      };
      const expected = { ...pins, revision };
      yield* observe(200, actual, expected);
      expect(actual.date).toBe("unrelated");
      for (const status of [undefined, "200", 201, 204, 302, 503])
        expect(yield* Effect.isFailure(observe(status, actual, expected))).toBe(true);
    }
  }),
);
it.effect("requires every explicit field once without coercion or disclosure", () =>
  Effect.gen(function* () {
    for (const [key, value] of Object.entries(headers)) {
      const missing = { ...headers };
      Reflect.deleteProperty(missing, key);
      for (const actual of [
        missing,
        { ...headers, [key]: "private-marker" },
        { ...headers, [key]: [value] },
        { ...headers, [key]: value + "," + value },
        { ...headers, [key.toUpperCase()]: value },
      ]) {
        const error = yield* Effect.flip(observe(200, actual, pins));
        expect(error._tag).toBe("OwnedApiReadinessUnproved");
        expect(Cause.pretty(Cause.fail(error))).not.toContain("private-marker");
      }
    }
    for (const generation of ["07", "7.0", "+7", " 7", "7e0", "0x7", 7])
      expect(
        yield* Effect.isFailure(
          observe(200, { ...headers, "x-tiara-preview-generation": generation }, pins),
        ),
      ).toBe(true);
  }),
);
it.effect("rejects matching malformed pins, active expectations and foreign identities", () =>
  Effect.gen(function* () {
    for (const [field, key, value] of [
      ["databaseOid", "x-tiara-preview-database-oid", "042"],
      ["databaseOid", "x-tiara-preview-database-oid", "4294967296"],
      ["revision", "x-tiara-workflows-source-revision", "0".repeat(40)],
      ["sourceSnapshotDigest", "x-tiara-preview-source-snapshot", "A".repeat(64)],
      ["role", "x-tiara-workflows-role", "producer"],
      ["statePlanePolicy", "x-tiara-workflows-state-plane-policy", "shared-admission"],
      ["runnerServiceUid", "x-tiara-preview-runner-service-uid", uid(3)],
      ["endpoint", "x-tiara-preview-api-endpoint", "https://user@host"],
      ["attemptId", "x-tiara-preview-attempt", "private-marker"],
    ] as const)
      expect(
        yield* Effect.isFailure(
          observe(200, { ...headers, [key]: value }, { ...pins, [field]: value }),
        ),
      ).toBe(true);
    for (const patch of [
      { generation: 8 },
      { sessionId: uid(5) },
      { attemptId: "attempt-8" },
      { apiOAuthClientIdDigest: "f".repeat(64) },
      { databaseOid: "43" },
      { namespaceUid: uid(6) },
      { smokeEnqueue: true },
      { autonomousTriggers: ["autoCheckin"] },
    ])
      expect(yield* Effect.isFailure(observe(200, headers, { ...pins, ...patch }))).toBe(true);
    for (const key of ["producer-only", "runner", "reconciliation-consumer", "smoke-enqueue"])
      for (const value of ["true", "False", "0", ""])
        expect(
          yield* Effect.isFailure(
            observe(200, { ...headers, ["x-tiara-workflows-" + key]: value }, pins),
          ),
        ).toBe(true);
  }),
);
