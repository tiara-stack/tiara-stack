import { NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { ownedInertSmokeTargetId } from "sheet-workflow-contracts";
import { makeDevelopmentTargetRegistry, type VerifiedDevelopmentTarget } from "./preview-targets";

const account = "approved-dev-account@example.test";
const sheet: VerifiedDevelopmentTarget = {
  target: "sheets-development-a",
  kind: "spreadsheet",
  resourceId: "spreadsheet-123",
  credentialIdentity: account,
  permissionChecks: { read: true, write: true },
  verifiedAt: 1,
};
const other = { ...sheet, target: "sheets-development-b", resourceId: "spreadsheet-456" };
const guild: VerifiedDevelopmentTarget = {
  ...sheet,
  kind: "guild",
  target: "guild-development-a",
  credentialIdentity: "approved-development-bot",
};

it.live(
  "registers only verified physical identities and preserves them on rollback and reopen",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "target-registry-" });
        const filename = path.join(directory, "registry.sqlite");
        const connect = <A, E>(operation: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          Effect.scoped(operation.pipe(Effect.provide(SqliteClient.layer({ filename }))));
        yield* connect(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const registry = yield* makeDevelopmentTargetRegistry(account);
            const register = registry.registerVerified;
            expect(yield* Effect.flip(makeDevelopmentTargetRegistry(" "))).toMatchObject({
              reason: "invalid-development-google-account",
            });
            for (const invalid of [
              { ...sheet, credentialIdentity: "unapproved" },
              { ...sheet, permissionChecks: { read: true, write: false } },
              { ...sheet, permissionChecks: { read: false, write: true } },
              { ...sheet, target: ownedInertSmokeTargetId },
              { ...sheet, resourceId: ownedInertSmokeTargetId },
              { ...sheet, resourceId: " " },
              { ...sheet, verifiedAt: NaN },
            ])
              expect(yield* Effect.isFailure(register(invalid))).toBe(true);
            expect(yield* sql`SELECT * FROM preview_target_credential_identity`).toEqual([]);
            expect(yield* Effect.isFailure(registry.findVerifiedTarget(sheet))).toBe(true);
            yield* register(sheet);
            yield* register({ ...sheet, verifiedAt: 2 });
            const conflict = sql.withTransaction(
              Effect.gen(function* () {
                yield* register(other);
                yield* register({ ...sheet, target: "alias" });
              }),
            );
            expect(yield* Effect.flip(conflict)).toMatchObject({
              reason: "development-target-identity-conflict",
            });
            expect(yield* Effect.isFailure(registry.findVerifiedTarget(other))).toBe(true);
            expect(yield* sql`SELECT verified_at FROM preview_verified_targets`).toEqual([
              { verified_at: 2 },
            ]);
            yield* register(other);
            yield* register(guild);
            for (const invalid of [
              { ...other, credentialIdentity: "other" },
              { ...sheet, resourceId: "replacement" },
              { ...guild, credentialIdentity: "other-bot" },
              { ...guild, target: sheet.target },
            ]) {
              expect(yield* Effect.isFailure(register(invalid))).toBe(true);
            }
            expect(yield* sql`SELECT identity FROM preview_target_credential_identity`).toEqual([
              { identity: account },
            ]);
          }),
        );
        yield* connect(
          Effect.gen(function* () {
            const registry = yield* makeDevelopmentTargetRegistry(account);
            for (const proof of [sheet, other, guild])
              expect(yield* registry.findVerifiedTarget(proof)).toBe(proof.target);
            for (const missing of [
              { ...other, kind: "guild" as const },
              { ...sheet, resourceId: sheet.target },
              { ...sheet, resourceId: "SPREADSHEET-123" },
            ])
              expect(yield* Effect.isFailure(registry.findVerifiedTarget(missing))).toBe(true);
            const changed = yield* makeDevelopmentTargetRegistry("other");
            expect(yield* Effect.isFailure(changed.findVerifiedTarget(sheet))).toBe(true);
            expect(
              yield* Effect.isFailure(
                changed.registerVerified({ ...other, credentialIdentity: "other" }),
              ),
            ).toBe(true);
            const sql = yield* SqlClient.SqlClient;
            // An empty marker is enough to refuse an unsupported store. No owner is installed.
            yield* sql`CREATE TABLE preview_isolated_domain(singleton INTEGER PRIMARY KEY)`;
            for (const operation of [
              registry.findVerifiedTarget(sheet).pipe(Effect.asVoid),
              registry.registerVerified(sheet),
              makeDevelopmentTargetRegistry(account).pipe(Effect.asVoid),
            ])
              expect(yield* Effect.flip(operation)).toMatchObject({
                reason: "isolated-trigger-store-unsupported",
              });
          }),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
