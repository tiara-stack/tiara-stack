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
              registry.preflight(
                {
                  sessionId: "absent",
                  generation: 1,
                  triggers: [{ name: "autoCheckin", targets: [sheet.target] }],
                },
                () => 1000,
              ),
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

const exactSheets = [sheet, other].map((s) => ({ ...s, target: s.resourceId }));
const bot = { ...guild, target: "12345", resourceId: "12345" };
const checkin = { name: "autoCheckin" as const, targets: exactSheets.map((s) => s.target) };
const cleanup = { name: "autoRoleCleanup" as const, targets: [bot.target] };
const declaration = {
  owner: "owner",
  checkout: "/synthetic",
  requestedRevision: "rev",
  manifests: { "sheet-workflows-runner": "runner" },
  targets: [...checkin.targets, ...cleanup.targets],
  triggers: [checkin, cleanup],
};

it.live("checks both pending declarations on committed evidence without granting work", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = (yield* Path.Path).join(
      yield* fs.makeTempDirectoryScoped(),
      "preflight.sqlite",
    );
    const connect = <A, E>(op: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
    let time = 1000;
    const now = () => time;
    const created = yield* connect(
      Effect.gen(function* () {
        const api = yield* makePreviewSessionController(now);
        const registry = yield* makeDevelopmentTargetRegistry(account);
        const session = yield* api.create(declaration);
        const input = {
          sessionId: session.session.id,
          generation: 1,
          triggers: declaration.triggers,
          botIdentity: bot.credentialIdentity,
        };
        const sql = yield* SqlClient.SqlClient;
        for (const target of exactSheets) yield* registry.registerVerified(target);
        expect(yield* Effect.isFailure(registry.preflight(input, now))).toBe(true);
        const rollback = sql.withTransaction(
          Effect.gen(function* () {
            yield* registry.registerVerified(bot);
            expect(yield* Effect.flip(registry.preflight(input, now))).toMatchObject({
              reason: "trigger-preflight-uncommitted",
            });
            return yield* Effect.fail("rollback");
          }),
        );
        expect(yield* Effect.flip(rollback)).toBe("rollback");
        expect(yield* Effect.isFailure(registry.preflight(input, now))).toBe(true);
        yield* registry.registerVerified(bot);
        yield* registry.preflight(input, now);
        return session;
      }),
    );
    yield* connect(
      Effect.gen(function* () {
        const api = yield* makePreviewSessionController(now);
        const registry = yield* makeDevelopmentTargetRegistry(account);
        const { id } = created.session;
        const input = {
          sessionId: id,
          generation: 1,
          triggers: [cleanup, { ...checkin, targets: [...checkin.targets].reverse() }],
          botIdentity: bot.credentialIdentity,
        };
        const before = yield* api.status(id);
        yield* registry.preflight(input, now);
        expect(yield* api.status(id)).toEqual(before);
        for (const patch of [
          { sessionId: "other" },
          { generation: 2 },
          { botIdentity: "foreign" },
          { triggers: [] },
          { triggers: [checkin] },
          { triggers: [cleanup, { ...checkin, targets: [sheet.resourceId] }] },
          { triggers: [cleanup, { ...checkin, targets: [...checkin.targets, "extra"] }] },
        ])
          expect(yield* Effect.isFailure(registry.preflight({ ...input, ...patch }, now))).toBe(
            true,
          );
        expect(
          yield* Effect.isFailure(
            registry.preflight({ sessionId: id, generation: 1, triggers: input.triggers }, now),
          ),
        ).toBe(true);
        const foreign = yield* makeDevelopmentTargetRegistry("other");
        expect(yield* Effect.isFailure(foreign.preflight(input, now))).toBe(true);
        expect(
          yield* Effect.isFailure(api.authorizeCredentialIssue(id, 1, "sheet-workflows-runner")),
        ).toBe(true);
        expect(yield* Effect.isFailure(api.admit(id, 1))).toBe(true);
        expect(
          yield* Effect.isFailure(api.activate(id, 1, created.supervisorIdentity, "rev")),
        ).toBe(true);
        const sql = yield* SqlClient.SqlClient;
        expect(
          yield* sql`SELECT name FROM sqlite_schema WHERE name LIKE 'preview_trigger_%'`,
        ).toEqual([]);
        time += 31000;
        const resumed = yield* api.resume(id, created.ownerIdentity);
        expect(yield* Effect.isFailure(registry.preflight(input, now))).toBe(true);
        const current = { ...input, generation: resumed.session.generation };
        yield* registry.preflight(current, now);
        yield* api.stop(id, created.ownerIdentity);
        expect(yield* Effect.isFailure(registry.preflight(current, now))).toBe(true);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("rejects aliases, wrong kinds, invalid evidence and the exact deadline", () =>
  Effect.gen(function* () {
    const now = () => 1000;
    const api = yield* makePreviewSessionController(now);
    const registry = yield* makeDevelopmentTargetRegistry(account);
    const check = (target: string) =>
      Effect.gen(function* () {
        const { session } = yield* api.create({
          ...declaration,
          targets: [target],
          triggers: [{ ...checkin, targets: [target] }],
        });
        const input = {
          sessionId: session.id,
          generation: session.generation,
          triggers: [{ ...checkin, targets: [target] }],
        };
        return (time = 1000) => registry.preflight(input, () => time);
      });
    yield* registry.registerVerified(sheet);
    yield* registry.registerVerified(bot);
    for (const name of [sheet.target, sheet.resourceId, bot.target])
      expect(yield* Effect.isFailure((yield* check(name))())).toBe(true);
    const exact = { ...other, target: other.resourceId };
    const preflight = yield* check(exact.target);
    expect(
      yield* Effect.isFailure(
        registry.registerVerified({ ...exact, permissionChecks: { read: true, write: false } }),
      ),
    ).toBe(true);
    expect(yield* Effect.isFailure(preflight())).toBe(true);
    yield* registry.registerVerified(exact);
    yield* preflight(120999);
    expect(yield* Effect.isFailure(preflight(Number.NaN))).toBe(true);
    expect(yield* Effect.isFailure(preflight(121000))).toBe(true);
    yield* registry.registerVerified({ ...guild, target: "another", resourceId: exact.resourceId });
    expect(yield* Effect.isFailure(preflight())).toBe(true);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const pendingFixture = Effect.gen(function* () {
  const now = () => 1000;
  const api = yield* makePreviewSessionController(now);
  const registry = yield* makeDevelopmentTargetRegistry(account);
  const created = yield* api.create(declaration);
  for (const target of [...exactSheets, bot]) yield* registry.registerVerified(target);
  const input = {
    sessionId: created.session.id,
    generation: created.session.generation,
    triggers: declaration.triggers,
    botIdentity: bot.credentialIdentity,
  };
  const check = registry.preflight(input, now);
  yield* check;
  return { registry, created, input, check, sql: yield* SqlClient.SqlClient };
});

for (const table of [
  "preview_sessions",
  "preview_session_trigger_intents",
  "preview_session_allowed_work",
  "preview_verified_targets",
  "preview_target_credential_identity",
]) {
  it.live("ignores empty temporary shadow of " + table, () =>
    Effect.gen(function* () {
      const { sql, check } = yield* pendingFixture;
      yield* sql`CREATE TEMP TABLE ${sql(table)} AS SELECT * FROM main.${sql(table)} WHERE 0`;
      yield* check;
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
}

it.live("a temporary view cannot hide a committed physical collision or a peer stop", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = (yield* Path.Path).join(yield* fs.makeTempDirectoryScoped(), "main.sqlite");
    const connect = <A, E>(op: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
    yield* connect(
      Effect.gen(function* () {
        const { registry, created, input, check, sql } = yield* pendingFixture;
        yield* sql`CREATE TEMP TABLE unrelated(value TEXT)`;
        yield* check;
        yield* sql`CREATE TEMP VIEW preview_verified_targets AS SELECT * FROM main.preview_verified_targets WHERE target=resource_id`;
        yield* check;
        yield* connect(
          Effect.gen(function* () {
            const peer = yield* SqlClient.SqlClient;
            expect(peer).not.toBe(sql);
            const peerRegistry = yield* makeDevelopmentTargetRegistry(account);
            yield* peerRegistry.registerVerified({ ...guild, resourceId: sheet.resourceId });
            expect(yield* Effect.isFailure(peerRegistry.preflight(input, () => 1000))).toBe(true);
          }),
        );
        expect(yield* Effect.isFailure(check)).toBe(true);
        const clean = yield* connect(
          Effect.gen(function* () {
            const api = yield* makePreviewSessionController(() => 1000);
            return yield* api.create({ ...declaration, triggers: [cleanup] });
          }),
        );
        const botOnly = registry.preflight(
          { ...input, sessionId: clean.session.id, triggers: [cleanup] },
          () => 1000,
        );
        yield* botOnly;
        yield* sql`CREATE TEMP VIEW preview_sessions AS SELECT * FROM main.preview_sessions`;
        yield* connect(
          Effect.gen(function* () {
            const api = yield* makePreviewSessionController(() => 1000);
            yield* api.stop(clean.session.id, clean.ownerIdentity);
          }),
        );
        expect(yield* Effect.isFailure(botOnly)).toBe(true);
        expect(yield* sql`SELECT * FROM main.preview_session_credential_issuances`).toEqual([]);
        expect(
          yield* sql`SELECT name FROM main.sqlite_schema WHERE name LIKE 'preview_trigger_%'`,
        ).toEqual([]);
        expect(
          yield* sql`SELECT phase,unsettled FROM main.preview_sessions WHERE id=${created.session.id}`,
        ).toEqual([{ phase: "pending", unsettled: 0 }]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

const shadowRegistry = (shadow: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TEMP TABLE unrelated_registry_data (id INTEGER)`;
    if (shadow !== "identity") {
      yield* sql`CREATE TEMP TABLE preview_verified_targets (
 target TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('spreadsheet','guild')),
 resource_id TEXT NOT NULL, credential_identity TEXT NOT NULL,
 can_read INTEGER NOT NULL, can_write INTEGER NOT NULL, verified_at INTEGER NOT NULL)`;
      yield* sql`CREATE UNIQUE INDEX temp.preview_verified_target_resource ON preview_verified_targets(kind,resource_id)`;
    }
    if (shadow !== "targets")
      yield* sql`CREATE TEMP TABLE preview_target_credential_identity (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),identity TEXT NOT NULL)`;
  });
const proofs = [...exactSheets, bot];
const inspectRegistration = (sessionId: string) =>
  Effect.gen(function* () {
    const registry = yield* makeDevelopmentTargetRegistry(account);
    for (const proof of proofs)
      expect(yield* registry.findVerifiedTarget(proof)).toBe(proof.target);
    yield* registry.preflight(
      {
        sessionId,
        generation: 1,
        triggers: declaration.triggers,
        botIdentity: bot.credentialIdentity,
      },
      () => 1000,
    );
  });
for (const shadow of ["targets", "identity", "both"])
  for (const fresh of [true, false])
    it.live("durable registration under " + shadow + " shadow, fresh=" + fresh, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const filename = (yield* Path.Path).join(
          yield* fs.makeTempDirectoryScoped(),
          "registration.sqlite",
        );
        const connect = <A, E>(op: Effect.Effect<A, E, SqlClient.SqlClient>) =>
          Effect.scoped(op.pipe(Effect.provide(SqliteClient.layer({ filename }))));
        const id = yield* connect(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const controller = yield* makePreviewSessionController(() => 1000);
            const { session } = yield* controller.create(declaration);
            if (fresh) yield* shadowRegistry(shadow);
            const registry = yield* makeDevelopmentTargetRegistry(account);
            if (!fresh) yield* shadowRegistry(shadow);
            for (const proof of proofs) yield* registry.registerVerified(proof);
            if (shadow !== "identity")
              expect(yield* sql`SELECT target FROM temp.preview_verified_targets`).toEqual([]);
            if (shadow !== "targets")
              expect(
                yield* sql`SELECT identity FROM temp.preview_target_credential_identity`,
              ).toEqual([]);
            expect(
              yield* sql`SELECT identity FROM main.preview_target_credential_identity`,
            ).toEqual([{ identity: account }]);
            expect(
              yield* sql`SELECT name FROM main.sqlite_schema WHERE type='index' AND name='preview_verified_target_resource'`,
            ).toHaveLength(1);
            yield* connect(inspectRegistration(session.id));
            yield* registry.registerVerified({ ...bot, verifiedAt: 2 });
            expect(
              yield* Effect.isFailure(
                registry.registerVerified({ ...bot, credentialIdentity: "wrong" }),
              ),
            ).toBe(true);
            expect(
              yield* Effect.isFailure(registry.registerVerified({ ...bot, target: "other" })),
            ).toBe(true);
            const foreign = yield* makeDevelopmentTargetRegistry("foreign");
            expect(
              yield* Effect.isFailure(
                foreign.registerVerified({
                  ...sheet,
                  target: "another",
                  resourceId: "another",
                  credentialIdentity: "foreign",
                }),
              ),
            ).toBe(true);
            const rollback = sql.withTransaction(
              registry
                .registerVerified({ ...bot, verifiedAt: 3 })
                .pipe(Effect.andThen(Effect.fail("rollback"))),
            );
            expect(yield* Effect.flip(rollback)).toBe("rollback");
            expect(
              yield* sql`SELECT verified_at FROM main.preview_verified_targets WHERE target=${bot.target}`,
            ).toEqual([{ verified_at: 2 }]);
            return session.id;
          }),
        );
        yield* connect(inspectRegistration(id));
      }).pipe(Effect.provide(NodeServices.layer)),
    );
