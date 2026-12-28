import { createHash } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import { Effect, Schema } from "effect";
import {
  controlTargetIsApproved,
  ownedWorkflowPostgresServerIdentity,
  OwnedWorkflowPostgresPlanIdentityConfigurationSchema,
  type OwnedWorkflowPostgresPlanIdentityConfiguration,
} from "./owned-workflow-postgres";

class HostMetadataError extends Schema.TaggedErrorClass<HostMetadataError>()("HostMetadataError", {
  reason: Schema.Literal("owned-postgres-role-credential-unavailable"),
}) {}
const InfisicalOrigin = "https://infisical.theerapakg.moe";
const InfisicalProjectId = "55408658-aa53-475f-9ac6-e1bfa9e207fe";
const InfisicalEnvironment = "dev";
const InfisicalPathPrefix = "/tiara-stack/owned-workflow-postgres";
const MaximumHostIdentityFileBytes = 8 * 1024;
const OperatorHostIdentityDescriptorPath =
  "/etc/tiara-stack/owned-workflow-postgres-infisical-host-identity-v1.json";
export const SafePathSegment = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
);

/** Fixed development store declared by charts/tiara-stack/values-development.yaml. */
export const ownedWorkflowPostgresDevelopmentInfisicalStore = {
  apiOrigin: InfisicalOrigin,
  projectId: InfisicalProjectId,
  environmentSlug: InfisicalEnvironment,
  secretPathPrefix: InfisicalPathPrefix,
} as const;

export const OwnedWorkflowPostgresInfisicalStoreSchema = Schema.Struct({
  apiOrigin: Schema.NonEmptyString,
  projectId: Schema.NonEmptyString,
  environmentSlug: Schema.NonEmptyString,
  secretPathPrefix: Schema.NonEmptyString,
  machineIdentityId: SafePathSegment,
});
type OwnedWorkflowPostgresInfisicalStore = typeof OwnedWorkflowPostgresInfisicalStoreSchema.Type;
const OwnedWorkflowPostgresInfisicalHostIdentityDescriptorSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  descriptorId: SafePathSegment,
  machineIdentityId: SafePathSegment,
  clientId: SafePathSegment,
  store: OwnedWorkflowPostgresInfisicalStoreSchema,
  credentialFile: Schema.Struct({
    path: Schema.NonEmptyString,
    device: Schema.NonEmptyString,
    inode: Schema.NonEmptyString,
    ownerUid: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
});
type OwnedWorkflowPostgresInfisicalHostIdentityDescriptor =
  typeof OwnedWorkflowPostgresInfisicalHostIdentityDescriptorSchema.Type;
interface OwnedWorkflowPostgresInfisicalRoleBundlePreparationAuthority {
  readonly issuerId: string;
  readonly store: OwnedWorkflowPostgresInfisicalStore;
}

const issuerIdFor = (input: {
  readonly store: OwnedWorkflowPostgresInfisicalStore;
  readonly clientId: string;
  readonly postgresConfiguration: OwnedWorkflowPostgresPlanIdentityConfiguration;
}) => {
  const expectedServerIdentity = ownedWorkflowPostgresServerIdentity(
    input.postgresConfiguration.serverEndpoint,
  );
  return `infisical-universal-auth-v1:${createHash("sha256")
    .update(
      JSON.stringify([
        input.store.apiOrigin,
        input.store.projectId,
        input.store.environmentSlug,
        input.store.secretPathPrefix,
        input.store.machineIdentityId,
        input.clientId,
        input.postgresConfiguration.authorityId,
        expectedServerIdentity,
      ]),
    )
    .digest("hex")}`;
};

const reject = (): never => {
  throw new Error("invalid host metadata");
};
const stat = (name: string) => fs.lstatSync(name, { bigint: true });
const same = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.uid === b.uid &&
  a.mode === b.mode &&
  a.nlink === b.nlink &&
  a.size === b.size &&
  a.ctimeNs === b.ctimeNs &&
  a.mtimeNs === b.mtimeNs;
const checkDirectory = (directory: string, owner: bigint) => {
  const info = stat(directory);
  const stickyRoot = info.uid === 0n && (info.mode & 0o1000n) !== 0n;
  if (
    !info.isDirectory() ||
    (info.uid !== owner && info.uid !== 0n) ||
    ((info.mode & 0o022n) !== 0n && !stickyRoot)
  )
    reject();
};
const checkedPath = (filename: string, checkout: string, owner: bigint) => {
  if (
    !path.isAbsolute(filename) ||
    path.resolve(filename) !== filename ||
    fs.realpathSync(filename) !== filename
  )
    reject();
  const relative = path.relative(checkout, filename);
  if (relative !== ".." && !relative.startsWith("../")) reject();
  for (let dir = path.dirname(filename); ; dir = path.dirname(dir)) {
    checkDirectory(dir, owner);
    if (dir === path.dirname(dir)) break;
  }
};
const checkedFile = (filename: string, checkout: string, owner: bigint) => {
  checkedPath(filename, checkout, owner);
  const info = stat(filename);
  if (
    !info.isFile() ||
    info.uid !== owner ||
    info.nlink !== 1n ||
    info.size > BigInt(MaximumHostIdentityFileBytes)
  )
    reject();
  return info;
};
const readBounded = (fd: number) => {
  const bytes = Buffer.alloc(MaximumHostIdentityFileBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const n = fs.readSync(fd, bytes, length, bytes.length - length, null);
    if (!n) break;
    length += n;
  }
  if (length > MaximumHostIdentityFileBytes) reject();
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
};
type JsonCursor = { index: number };

const skipJsonWhitespace = (text: string, cursor: JsonCursor) => {
  while (/\s/.test(text[cursor.index] ?? "")) cursor.index += 1;
};

const readJsonString = (text: string, cursor: JsonCursor) => {
  const start = cursor.index;
  if (text[cursor.index] !== '"') throw new Error("invalid-json");
  cursor.index += 1;
  while (cursor.index < text.length) {
    const character = text[cursor.index];
    if (character === "\\") {
      cursor.index += 2;
      continue;
    }
    cursor.index += 1;
    if (character === '"') {
      const decoded: unknown = JSON.parse(text.slice(start, cursor.index));
      if (typeof decoded !== "string") throw new Error("invalid-json");
      return decoded;
    }
  }
  throw new Error("invalid-json");
};

function readJsonValue(text: string, cursor: JsonCursor): void {
  skipJsonWhitespace(text, cursor);
  const character = text[cursor.index];
  if (character === '"') return void readJsonString(text, cursor);
  if (character === "{") return readJsonObject(text, cursor);
  if (character === "[") return readJsonArray(text, cursor);
  readJsonPrimitive(text, cursor);
}

function readJsonObject(text: string, cursor: JsonCursor) {
  cursor.index += 1;
  skipJsonWhitespace(text, cursor);
  const keys = new Set<string>();
  if (text[cursor.index] === "}") {
    cursor.index += 1;
    return;
  }
  for (;;) {
    skipJsonWhitespace(text, cursor);
    const key = readJsonString(text, cursor);
    if (keys.has(key)) throw new Error("duplicate-json-key");
    keys.add(key);
    skipJsonWhitespace(text, cursor);
    if (text[cursor.index] !== ":") throw new Error("invalid-json");
    cursor.index += 1;
    readJsonValue(text, cursor);
    skipJsonWhitespace(text, cursor);
    const separator = text[cursor.index];
    cursor.index += 1;
    if (separator === "}") return;
    if (separator !== ",") throw new Error("invalid-json");
  }
}

function readJsonArray(text: string, cursor: JsonCursor) {
  cursor.index += 1;
  skipJsonWhitespace(text, cursor);
  if (text[cursor.index] === "]") {
    cursor.index += 1;
    return;
  }
  for (;;) {
    readJsonValue(text, cursor);
    skipJsonWhitespace(text, cursor);
    const separator = text[cursor.index];
    cursor.index += 1;
    if (separator === "]") return;
    if (separator !== ",") throw new Error("invalid-json");
  }
}

function readJsonPrimitive(text: string, cursor: JsonCursor) {
  const literal = ["true", "false", "null"].find((candidate) =>
    text.startsWith(candidate, cursor.index),
  );
  if (literal !== undefined) {
    cursor.index += literal.length;
    return;
  }
  const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(
    text.slice(cursor.index),
  );
  if (number === null) throw new Error("invalid-json");
  cursor.index += number[0].length;
}

export const parseJsonWithoutDuplicateKeys = (text: string): unknown => {
  const cursor = { index: 0 };
  readJsonValue(text, cursor);
  skipJsonWhitespace(text, cursor);
  if (cursor.index !== text.length) throw new Error("invalid-json");
  const parsed: unknown = JSON.parse(text);
  return parsed;
};

const decodeDescriptor = (text: string) =>
  Schema.decodeUnknownSync(OwnedWorkflowPostgresInfisicalHostIdentityDescriptorSchema)(
    parseJsonWithoutDuplicateKeys(text),
    { onExcessProperty: "error" },
  );
const credentialMetadata = (
  descriptor: OwnedWorkflowPostgresInfisicalHostIdentityDescriptor,
  checkout: string,
  uid: bigint,
) => {
  const file = descriptor.credentialFile;
  const info = checkedFile(file.path, checkout, uid);
  const directory = stat(path.dirname(file.path));
  const mode = info.mode & 0o7777n;
  if (directory.uid !== uid || (directory.mode & 0o7777n) !== 0o700n) reject();
  if (mode !== 0o400n && mode !== 0o600n) reject();
  if (
    BigInt(file.ownerUid) !== uid ||
    String(info.dev) !== file.device ||
    String(info.ino) !== file.inode
  )
    reject();
  return info;
};

type Request = {
  readonly checkoutRoot: string;
  readonly postgresConfiguration: OwnedWorkflowPostgresPlanIdentityConfiguration;
  readonly expectedAuthorityId: string;
};
const checkedConfig = (input: Request) => {
  const config = input.postgresConfiguration;
  if (
    !Schema.is(OwnedWorkflowPostgresPlanIdentityConfigurationSchema)(config) ||
    !Schema.is(SafePathSegment)(input.expectedAuthorityId) ||
    config.authorityId !== input.expectedAuthorityId ||
    !controlTargetIsApproved(config)
  )
    reject();
  return config;
};
const checkFixture = (filename: string, checkout: string) => {
  const root = path.dirname(checkout);
  if (
    !/^\/tmp\/tiara-host-[^/]+$/.test(root) ||
    filename !== path.join(root, "descriptor.json") ||
    (stat(root).mode & 0o7777n) !== 0o700n
  )
    reject();
};
const checkStore = (
  descriptor: OwnedWorkflowPostgresInfisicalHostIdentityDescriptor,
  fixture: boolean,
  filename: string,
) => {
  const { store } = descriptor;
  const approved = fixture
    ? {
        ...ownedWorkflowPostgresDevelopmentInfisicalStore,
        apiOrigin: "http://127.0.0.1",
        projectId: "fixture-infisical-project",
      }
    : ownedWorkflowPostgresDevelopmentInfisicalStore;
  if (
    !Object.entries(approved).every(([key, value]) => Reflect.get(store, key) === value) ||
    store.machineIdentityId !== descriptor.machineIdentityId
  )
    reject();
  if (descriptor.credentialFile.path === filename) reject();
  if (
    fixture &&
    path.dirname(descriptor.credentialFile.path) !==
      path.join(path.dirname(filename), "credentials")
  )
    reject();
};
const currentUid = () => BigInt(process.getuid?.() ?? reject());
const readMetadata = (
  input: Request,
  filename: string,
  fixture: boolean,
): Effect.Effect<OwnedWorkflowPostgresInfisicalRoleBundlePreparationAuthority, HostMetadataError> =>
  Effect.try({
    try: () => {
      const config = checkedConfig(input);
      const uid = currentUid();
      const owner = fixture ? uid : 0n;
      const checkout = fs.realpathSync(input.checkoutRoot);
      if (fixture) checkFixture(filename, checkout);
      const before = checkedFile(filename, checkout, owner);
      if ((before.mode & 0o7022n) !== 0n) reject();
      const fd = fs.openSync(
        filename,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
      );
      try {
        const opened = () => fs.fstatSync(fd, { bigint: true });
        if (!same(before, opened())) reject();
        const descriptor = decodeDescriptor(readBounded(fd));
        const { store, clientId } = descriptor;
        checkStore(descriptor, fixture, filename);
        const pinned = credentialMetadata(descriptor, checkout, uid);
        if (!same(opened(), before) || !same(before, checkedFile(filename, checkout, owner)))
          reject();
        if (!same(pinned, credentialMetadata(descriptor, checkout, uid))) reject();
        return { issuerId: issuerIdFor({ store, clientId, postgresConfiguration: config }), store };
      } finally {
        fs.closeSync(fd);
      }
    },
    catch: () => new HostMetadataError({ reason: "owned-postgres-role-credential-unavailable" }),
  });

// The caller supplies trusted checkout and authority pins. No paths or trust
// overrides are accepted by the production entry point. Revalidate at use:
// these synchronous metadata observations do not lock the filesystem.
export const readOwnedWorkflowPostgresInfisicalRoleBundlePreparationAuthority = (input: Request) =>
  readMetadata(input, OperatorHostIdentityDescriptorPath, false);
export const readOwnedWorkflowPostgresInfisicalRoleBundlePreparationAuthorityFromHostFiles = (
  input: Request & { readonly descriptorPath: string; readonly isolatedLoopbackFixture: true },
) =>
  input.isolatedLoopbackFixture === true
    ? readMetadata(input, input.descriptorPath, true)
    : Effect.fail(new HostMetadataError({ reason: "owned-postgres-role-credential-unavailable" }));
