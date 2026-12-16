import { makePreviewSessionController } from "./preview-sessions";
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

it.live("a verified target and exact intent never grant trigger ownership", () =>
  Effect.gen(function* () {
    const controller = yield* makePreviewSessionController(() => 1000);
    const registry = yield* makeDevelopmentTargetRegistry(account);
    yield* registry.registerVerified(sheet);
    const trigger = { name: "autoCheckin" as const, targets: [sheet.target] };
    const role = "sheet-workflows-runner" as const;
    const request = {
      owner: "owner",
      checkout: "/synthetic",
      requestedRevision: "rev",
      manifests: { [role]: "runner" },
      targets: trigger.targets,
    };
    const created = yield* controller.create({ ...request, triggers: [trigger] });
    const verify = controller.verifyNamedTriggerIntent;
    if (!verify) return yield* Effect.die("missing intent reader");
    const { id } = created.session;
    yield* verify(id, [trigger]);
    expect(
      yield* Effect.isFailure(
        controller.requestRevision(id, 1, created.supervisorIdentity, "other"),
      ),
    ).toBe(true);
    expect(
      yield* Effect.isFailure(controller.activate(id, 1, created.supervisorIdentity, "rev")),
    ).toBe(true);
    expect(yield* Effect.flip(controller.authorizeCredential(id, 1, role))).toMatchObject({
      reason: "stored-trigger-intent-mismatch",
    });
    const ordinary = yield* controller.create(request);
    expect(yield* controller.authorizeCredential(ordinary.session.id, 1, role)).toMatchObject({
      id: ordinary.session.id,
      phase: "pending",
    });
    expect(yield* Effect.isFailure(controller.authorizeCredentialIssue(id, 1, role))).toBe(true);
    const sql = yield* SqlClient.SqlClient;
    expect(yield* sql`SELECT * FROM preview_session_credential_issuances`).toEqual([]);
    expect(yield* sql`SELECT * FROM preview_session_work_items`).toEqual([]);
    expect(
      yield* sql`SELECT name FROM sqlite_schema WHERE name IN ('preview_trigger_owners','preview_trigger_target_locks','preview_trigger_work')`,
    ).toEqual([]);
    expect(yield* controller.status(id)).toMatchObject({
      phase: "pending",
      unsettled: 0,
      requestedRevision: "rev",
    });
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
    Effect.provide(NodeServices.layer),
  ),
);

it.live("rejects malformed or lost declaration evidence without treating it as empty", () =>
  Effect.gen(function* () {
    const controller = yield* makePreviewSessionController(() => 1000);
    const trigger = { name: "autoCheckin" as const, targets: [sheet.target] };
    const created = yield* controller.create({
      owner: "owner",
      checkout: "/synthetic",
      requestedRevision: "rev",
      manifests: {},
      targets: trigger.targets,
      triggers: [trigger],
    });
    const verify = controller.verifyNamedTriggerIntent;
    if (!verify) return yield* Effect.die("missing intent reader");
    const { id } = created.session;
    const sql = yield* SqlClient.SqlClient;
    // Corrupt only the request record. No ownership or locks are created.
    yield* sql`UPDATE preview_session_trigger_intents SET targets='invalid' WHERE session_id=${id}`;
    expect(yield* Effect.isFailure(verify(id, [trigger]))).toBe(true);
    yield* sql`DELETE FROM preview_session_trigger_intents WHERE session_id=${id}`;
    expect(yield* Effect.isFailure(verify(id, []))).toBe(true);
    expect(
      yield* Effect.isFailure(controller.activate(id, 1, created.supervisorIdentity, "rev")),
    ).toBe(true);
  }).pipe(
    Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
    Effect.provide(NodeServices.layer),
  ),
);
