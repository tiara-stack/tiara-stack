import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { NodeServices } from "@effect/platform-node";
import { parseAllDocuments } from "yaml";
import {
  ownedRunnerHpaAdmissionBlockReason,
  protectedRunnerNamespace,
} from "./owned-runner-hpa-admission";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Stream, Schema } from "effect";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const chartPath = resolve(repositoryRoot, "charts/tiara-owned-runner-hpa-guard");

const runHelm = (args: readonly string[]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(process.env.HELM_BIN ?? "helm", args, {
          cwd: chartPath,
          extendEnv: false,
          env: {
            PATH: process.env.PATH,
            HOME: home,
            KUBECONFIG: resolve(home, "empty"),
            HELM_CONFIG_HOME: home,
            HELM_CACHE_HOME: home,
            HELM_DATA_HOME: home,
          },
        }),
      );
      return yield* Effect.all(
        {
          status: child.exitCode,
          stdout: child.stdout.pipe(Stream.decodeText, Stream.mkString),
          stderr: child.stderr.pipe(Stream.decodeText, Stream.mkString),
        },
        { concurrency: "unbounded" },
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const rendered = Schema.Struct({
  kind: Schema.String,
  metadata: Schema.Struct({ name: Schema.String, annotations: Schema.optionalKey(Schema.Unknown) }),
  spec: Schema.optionalKey(Schema.Unknown),
  subjects: Schema.optionalKey(Schema.Unknown),
  rules: Schema.optionalKey(Schema.Unknown),
  aggregationRule: Schema.optionalKey(Schema.Unknown),
  roleRef: Schema.optionalKey(Schema.Unknown),
  apiVersion: Schema.String,
});
const checkRendered = (output: string) => {
  const docs = parseAllDocuments(output).map((doc) =>
    Schema.decodeUnknownSync(rendered)(doc.toJS()),
  );
  const resource = (kind: string) => {
    const matches = docs.filter((doc) => doc.kind === kind);
    expect(matches).toHaveLength(1);
    const doc = matches[0]!;
    return {
      ...doc,
      metadata: { ...doc.metadata, uid: kind, resourceVersion: "1", generation: 1 },
    };
  };
  expect(docs).toHaveLength(4);
  const role = resource("ClusterRole");
  const binding = resource("ClusterRoleBinding");
  const readerName = "tiara-owned-runner-hpa-guard-reader";
  expect(role.apiVersion).toBe("rbac.authorization.k8s.io/v1");
  expect(role.metadata.name).toBe(readerName);
  expect(role.aggregationRule).toBeUndefined();
  expect(role.rules).toStrictEqual([
    {
      apiGroups: [""],
      resources: ["namespaces"],
      resourceNames: [protectedRunnerNamespace],
      verbs: ["get"],
    },
    {
      apiGroups: ["admissionregistration.k8s.io"],
      resources: ["validatingadmissionpolicies"],
      resourceNames: ["tiara-owned-runner-hpa-deny"],
      verbs: ["get"],
    },
    {
      apiGroups: ["admissionregistration.k8s.io"],
      resources: ["validatingadmissionpolicybindings"],
      resourceNames: ["tiara-owned-runner-hpa-deny-binding"],
      verbs: ["get"],
    },
  ]);
  expect(binding.apiVersion).toBe("rbac.authorization.k8s.io/v1");
  expect(binding.metadata.name).toBe(readerName);
  expect(binding.roleRef).toStrictEqual({
    apiGroup: "rbac.authorization.k8s.io",
    kind: "ClusterRole",
    name: readerName,
  });
  expect(binding.subjects).toStrictEqual([
    { kind: "ServiceAccount", name: "sheet-workflows", namespace: "tiara-stack-dev" },
  ]);
  const namespaceUid = "namespace-uid-fixture";
  expect(
    ownedRunnerHpaAdmissionBlockReason({
      namespace: protectedRunnerNamespace,
      namespaceUid,
      namespaceObject: {
        kind: "Namespace",
        apiVersion: "v1",
        metadata: {
          name: protectedRunnerNamespace,
          uid: namespaceUid,
          resourceVersion: "1",
          labels: { "kubernetes.io/metadata.name": protectedRunnerNamespace },
        },
      },
      policy: {
        ...resource("ValidatingAdmissionPolicy"),
        status: { observedGeneration: 1, typeChecking: {} },
      },
      binding: resource("ValidatingAdmissionPolicyBinding"),
    }),
  ).toBeUndefined();
};
const templateArguments = [
  "template",
  "operator-release",
  chartPath,
  "--kube-version",
  "1.30.0",
  "--namespace",
  "platform-operators",
] as const;

const enabledValues = (
  input: {
    readonly namespace?: string;
    readonly namespaceUid?: string;
    readonly dedicatedConfirmed?: boolean;
    readonly readerNamespace?: string;
    readonly readerServiceAccountName?: string;
  } = {},
) => [
  "--set",
  "policy.enabled=true",
  "--set-string",
  `policy.protectedNamespace.name=${input.namespace ?? "tiara-owned-preview-runners"}`,
  "--set-string",
  `policy.protectedNamespace.uid=${input.namespaceUid ?? "namespace-uid-fixture"}`,
  "--set",
  `policy.protectedNamespace.dedicatedConfirmed=${input.dedicatedConfirmed ?? true}`,
  "--set-string",
  `reader.namespace=${input.readerNamespace ?? "tiara-stack-dev"}`,
  "--set-string",
  `reader.serviceAccountName=${input.readerServiceAccountName ?? "sheet-workflows"}`,
];

describe("owned runner HPA guard chart", () => {
  it.live("renders no cluster policy by default", () =>
    Effect.gen(function* () {
      const result = yield* runHelm(templateArguments);

      expect(result.status).toBe(0);
      expect(result.stdout).not.toContain("ValidatingAdmissionPolicy");
      expect(result.stdout).not.toContain("ValidatingAdmissionPolicyBinding");
    }),
  );

  it.live("renders a fail-closed HPA deny scoped to the explicit namespace", () =>
    Effect.gen(function* () {
      const result = yield* runHelm([...templateArguments, ...enabledValues()]);

      expect(result.status).toBe(0);
      expect(result.stdout).toContain("kind: ValidatingAdmissionPolicy\n");
      expect(result.stdout).toContain("failurePolicy: Fail");
      expect(result.stdout).toContain('apiVersions: ["v1", "v2"]');
      expect(result.stdout).toContain('operations: ["CREATE", "UPDATE"]');
      expect(result.stdout).toContain('resources: ["horizontalpodautoscalers"]');
      expect(result.stdout).toContain('expression: "false"');
      expect(result.stdout).toContain("kind: ValidatingAdmissionPolicyBinding");
      expect(result.stdout).toContain('validationActions: ["Deny"]');
      expect(result.stdout).toContain('kubernetes.io/metadata.name: "tiara-owned-preview-runners"');
      expect(result.stdout).toContain(
        'tiara.stack.io/protected-namespace-uid: "namespace-uid-fixture"',
      );
      expect(result.stdout).not.toContain("kind: Namespace");
      expect(result.stdout).not.toContain(".Release.Namespace");
      checkRendered(result.stdout);
    }),
  );

  it.live("rejects missing identity and shared or unconfirmed namespace targets", () =>
    Effect.gen(function* () {
      const cases = [
        enabledValues({ readerNamespace: "" }),
        enabledValues({ readerServiceAccountName: "" }),
        enabledValues({ namespace: "" }),
        enabledValues({ namespaceUid: "" }),
        enabledValues({ dedicatedConfirmed: false }),
        enabledValues({ namespace: "default" }),
        enabledValues({ namespace: "kube-system" }),
        enabledValues({ namespace: "tiara-stack-dev" }),
        enabledValues({ namespace: "tiara-stack-prod" }),
      ];
      for (const values of cases) {
        const result = yield* runHelm([...templateArguments, ...values]);

        expect(result.status).not.toBe(0);
      }
    }),
  );

  it.live("rejects Kubernetes versions before the stable admission API", () =>
    Effect.gen(function* () {
      const result = yield* runHelm([
        "template",
        "operator-release",
        chartPath,
        "--kube-version",
        "1.29.0",
        "--namespace",
        "platform-operators",
        ...enabledValues(),
      ]);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/kubeVersion|Kubernetes version/i);
    }),
  );
});
