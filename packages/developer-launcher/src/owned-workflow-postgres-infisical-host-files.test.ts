import fs from "node:fs";
import path from "node:path";
import { vi } from "vitest";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem } from "effect";
import { NodeServices } from "@effect/platform-node";
import {
  readOwnedWorkflowPostgresInfisicalRoleBundlePreparationAuthority as production,
  readOwnedWorkflowPostgresInfisicalRoleBundlePreparationAuthorityFromHostFiles as inspect,
} from "./owned-workflow-postgres-infisical";

const fixture = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  const root = fs.realpathSync(
    yield* files.makeTempDirectoryScoped({ directory: "/tmp", prefix: "tiara-host-" }),
  );
  const checkoutRoot = path.join(root, "checkout");
  const directory = path.join(root, "credentials");
  for (const dir of [directory, checkoutRoot]) fs.mkdirSync(dir, { mode: 0o700 });
  const placeholder = path.join(directory, "placeholder");
  fs.writeFileSync(placeholder, "invalid synthetic placeholder", { mode: 0o400 });
  const descriptorPath = path.join(root, "descriptor.json");
  const postgresConfiguration = {
    authorityId: "fixture-owned-postgres-authority",
    serverEndpoint: "postgres://workflow.tiara-stack-dev.svc.cluster.local:5432/postgres",
    controlDatabase: "postgres",
  };
  const request = {
    checkoutRoot,
    postgresConfiguration,
    descriptorPath,
    expectedAuthorityId: postgresConfiguration.authorityId,
    isolatedLoopbackFixture: true as const,
  };
  const pin = (name: string) => {
    const info = fs.lstatSync(name, { bigint: true });
    return {
      path: name,
      device: String(info.dev),
      inode: String(info.ino),
      ownerUid: Number(info.uid),
    };
  };
  const machineIdentityId = "fixture-machine-identity";
  const store = {
    machineIdentityId,
    apiOrigin: "http://127.0.0.1",
    projectId: "fixture-infisical-project",
    environmentSlug: "dev",
    secretPathPrefix: "/tiara-stack/owned-workflow-postgres",
  };
  const descriptor = {
    schemaVersion: 1,
    descriptorId: "fixture-infisical-host-descriptor",
    machineIdentityId,
    clientId: "fixture-machine-client-id",
    store,
    credentialFile: pin(placeholder),
  };
  const write = (value: unknown) =>
    fs.writeFileSync(descriptorPath, typeof value === "string" ? value : JSON.stringify(value), {
      mode: 0o600,
    });
  write(descriptor);
  return { root, directory, placeholder, descriptorPath, request, descriptor, write, pin };
}).pipe(Effect.provide(NodeServices.layer));
const refused = (request: Effect.Success<typeof fixture>["request"]) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(inspect(request));
    expect(error.reason).toBe("owned-postgres-role-credential-unavailable");
    expect(JSON.stringify(error)).not.toContain(request.checkoutRoot);
  });

it.live("derives a stable fixture issuer while opening only the descriptor", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const opened = vi.spyOn(fs, "openSync");
    try {
      const first = yield* inspect(f.request);
      expect(first).toEqual({
        issuerId:
          "infisical-universal-auth-v1:78f7c6f94d7bc1ab767c5efa551b12bc2840d9e3538b820b97ddb73ba8e243eb",
        store: f.descriptor.store,
      });
      expect(yield* inspect(f.request)).toEqual(first);
      expect(opened.mock.calls.map(([name]) => name)).toEqual([f.descriptorPath, f.descriptorPath]);
    } finally {
      opened.mockRestore();
    }
  }),
);
it.live("pins production to the operator descriptor despite extra fixture properties", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const realpath = fs.realpathSync;
    const paths: string[] = [];
    const spy = vi.spyOn(fs, "realpathSync").mockImplementation((name) => {
      if (name === f.request.checkoutRoot) return realpath(name);
      paths.push(String(name));
      throw new Error("intercepted before access");
    });
    try {
      expect(yield* Effect.isFailure(production(f.request))).toBe(true);
      expect(paths).toEqual([
        "/etc/tiara-stack/owned-workflow-postgres-infisical-host-identity-v1.json",
      ]);
    } finally {
      spy.mockRestore();
    }
  }),
);
it.live("rejects descriptor ambiguity, wrong identity and unapproved targets", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const d = f.descriptor;
    const json = JSON.stringify(d);
    for (const value of [
      "{",
      "x".repeat(8193),
      json.replace('{"schemaVersion"', '{"schemaVersion":1,"schemaVersion"'),
      json.replace('"inode":', '"\\u0069node":"x","inode":'),
      { ...d, unexpected: true },
      { ...d, machineIdentityId: "other" },
      { ...d, clientId: " " },
      { ...d, credentialFile: { ...d.credentialFile, ownerUid: d.credentialFile.ownerUid + 1 } },
    ]) {
      f.write(value);
      yield* refused(f.request);
    }
    for (const patch of [
      { projectId: "other" },
      { environmentSlug: "prod" },
      { apiOrigin: "https://infisical.theerapakg.moe" },
      { secretPathPrefix: "/other" },
    ]) {
      f.write({ ...d, store: { ...d.store, ...patch } });
      yield* refused(f.request);
    }
    f.write(d);
    for (const patch of [
      { authorityId: "other" },
      { controlDatabase: "other" },
      { serverEndpoint: "postgres://localhost/postgres" },
      { serverEndpoint: "bad" },
    ])
      yield* refused({
        ...f.request,
        postgresConfiguration: { ...f.request.postgresConfiguration, ...patch },
      });
  }),
);
for (const which of ["descriptor", "placeholder"] as const) {
  it.live("rejects links and insecure modes on " + which, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const name = which === "descriptor" ? f.descriptorPath : f.placeholder;
      const other = name + ".other";
      fs.chmodSync(name, 0o666);
      yield* refused(f.request);
      fs.chmodSync(name, 0o600);
      fs.linkSync(name, other);
      yield* refused(f.request);
      fs.unlinkSync(name);
      fs.symlinkSync(other, name);
      yield* refused(f.request);
    }),
  );
}
it.live(
  "rejects stale pins, checkout paths, nonprivate directories and oversized placeholders",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      fs.chmodSync(f.directory, 0o755);
      yield* refused(f.request);
      fs.chmodSync(f.directory, 0o700);
      fs.renameSync(f.placeholder, f.placeholder + ".old");
      fs.writeFileSync(f.placeholder, "", { mode: 0o600 });
      yield* refused(f.request);
      f.write({ ...f.descriptor, credentialFile: f.pin(f.placeholder) });
      fs.truncateSync(f.placeholder, 8193);
      yield* refused(f.request);
      const inside = path.join(f.request.checkoutRoot, "inside");
      fs.renameSync(f.placeholder, inside);
      fs.truncateSync(inside, 1);
      f.write({ ...f.descriptor, credentialFile: f.pin(inside) });
      yield* refused(f.request);
    }),
);
it.live("rejects replacement of the descriptor while reading its open handle", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const original = fs.readSync;
    const spy = vi
      .spyOn(fs, "readSync")
      .mockImplementationOnce((...args: Parameters<typeof original>) => {
        fs.renameSync(f.descriptorPath, f.descriptorPath + ".old");
        f.write(f.descriptor);
        return original(...args);
      });
    try {
      yield* refused(f.request);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  }),
);

it.live("rejects a replaced credential directory and noncanonical pins", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const file = f.descriptor.credentialFile;
    for (const patch of [
      { device: "0" + file.device },
      { inode: "0" + file.inode },
      { path: f.directory + "/../credentials/placeholder" },
    ]) {
      f.write({ ...f.descriptor, credentialFile: { ...file, ...patch } });
      yield* refused(f.request);
    }
    f.write(f.descriptor);
    fs.renameSync(f.directory, f.directory + ".old");
    fs.symlinkSync(f.directory + ".old", f.directory);
    yield* refused(f.request);
  }),
);

it.live("distinguishes adjacent device and inode values above safe integer precision", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const base = 2n ** 54n;
    const pinned = { ...f.descriptor.credentialFile, device: String(base), inode: String(base) };
    f.write({ ...f.descriptor, credentialFile: pinned });
    const original = fs.lstatSync;
    const stat = original(f.placeholder, { bigint: true });
    const spy = vi.spyOn(fs, "lstatSync").mockImplementation((name, options) => {
      if (name !== f.placeholder) return original(name, options);
      return Object.assign(stat, { dev: base, ino: base });
    });
    try {
      yield* inspect(f.request);
      for (const patch of [{ device: String(base + 1n) }, { inode: String(base + 1n) }]) {
        f.write({ ...f.descriptor, credentialFile: { ...pinned, ...patch } });
        yield* refused(f.request);
      }
    } finally {
      spy.mockRestore();
    }
  }),
);
