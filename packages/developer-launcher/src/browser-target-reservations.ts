import { Redacted, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { browserTargetRoutes } from "./browser-target-http";
import { makePreviewSessionController } from "./preview-sessions";
import { makeDevelopmentTargetRegistry, verifyNamedTriggerIntent } from "./preview-targets";

type Backend = Parameters<typeof browserTargetRoutes>[1];
type Principal = Parameters<Backend["settle"]>[0];
export class ReservationDenied extends Schema.TaggedErrorClass<ReservationDenied>()(
  "BrowserReservationDenied",
  {},
) {}
const denied = Effect.fail(new ReservationDenied());
// A delivery key cannot be replayed by moving it to another session.
// Keep the external prefix so both modes share the existing attempt index.
const key = (p: Principal, mode: Mode) =>
  "preview-external-target:" +
  JSON.stringify(mode === "read" ? [p.sessionId, p.workId] : [p.workId]);
type Mode = "read" | "write";
const standalone = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* denied;
  });
const ordinary = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const markers =
      yield* sql`SELECT name FROM sqlite_schema WHERE lower(name) IN ('preview_isolated_domain','preview_trigger_owners','preview_trigger_target_locks','preview_verified_holds_v3','preview_owned_workflow_ledger_only_preparations')`;
    if (markers.length) return yield* denied;
  });
// Only this version's exact DDL is supported. Keep the persisted text stable:
// even semantically similar schemas need a separately reviewed migration.
const definitions = [
  {
    name: "preview_target_reservations",
    type: "table",
    ddl: `CREATE TABLE preview_target_reservations (
 work_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, generation INTEGER NOT NULL,
 target TEXT NOT NULL REFERENCES preview_verified_targets(target), mode TEXT NOT NULL CHECK(mode IN ('read','write')),
 state TEXT NOT NULL CHECK(state IN ('active','settled','quarantined')),
 admitting_role TEXT, admitting_oauth_client_id TEXT, admission_attempt_id TEXT,
 definitive_rejection INTEGER NOT NULL DEFAULT 0 CHECK(definitive_rejection IN (0,1)))`,
  },
  {
    name: "preview_target_reservation_attempts",
    type: "table",
    ddl: `CREATE TABLE preview_target_reservation_attempts (
 work_id TEXT NOT NULL, admission_attempt_id TEXT NOT NULL, PRIMARY KEY(work_id,admission_attempt_id))`,
  },
  {
    name: "preview_browser_attempt_v1",
    type: "index",
    ddl: `CREATE UNIQUE INDEX preview_browser_attempt_v1 ON preview_target_reservation_attempts(admission_attempt_id) WHERE work_id LIKE 'preview-external-target:%'`,
  },
];
const verifyStore = (sql: SqlClient.SqlClient, create = false) =>
  Effect.gen(function* () {
    yield* ordinary(sql);
    const objects = yield* sql`SELECT name,type,sql FROM main.sqlite_schema
 WHERE lower(name) IN ('preview_target_reservations','preview_target_reservation_attempts','preview_browser_attempt_v1')
 OR (type='trigger' AND lower(tbl_name) IN ('preview_target_reservations','preview_target_reservation_attempts'))
 UNION ALL SELECT name,type,sql FROM temp.sqlite_schema
 WHERE lower(name) IN ('preview_target_reservations','preview_target_reservation_attempts','preview_browser_attempt_v1')
 OR lower(tbl_name) IN ('preview_target_reservations','preview_target_reservation_attempts')`;
    if (create && objects.length === 0) {
      for (const definition of definitions) yield* sql.unsafe(definition.ddl);
      return;
    }
    if (
      objects.length !== definitions.length ||
      !definitions.every((d) =>
        objects.some((row) => row.name === d.name && row.type === d.type && row.sql === d.ddl),
      )
    )
      return yield* denied;
    // Rebuilding history from current rows would lose earlier attempts.
    const missing = yield* sql`SELECT 1 FROM preview_target_reservations r
 WHERE r.work_id LIKE 'preview-external-target:%' AND NOT EXISTS (
 SELECT 1 FROM preview_target_reservation_attempts h WHERE h.work_id=r.work_id AND h.admission_attempt_id=r.admission_attempt_id
 ) LIMIT 1`;
    if (missing.length) return yield* denied;
  });
const scope = (
  sql: SqlClient.SqlClient,
  p: Principal,
  mode: Mode,
) => sql`work_id=${key(p, mode)} AND session_id=${p.sessionId} AND generation=${p.generation}
 AND admitting_role=${p.role} AND admitting_oauth_client_id=${p.oauthClientId} AND mode=${mode} AND definitive_rejection=0`;

const reserve = (sql: SqlClient.SqlClient, p: Principal, target: string, mode: Mode) =>
  Effect.gen(function* () {
    const history =
      yield* sql`INSERT OR IGNORE INTO preview_target_reservation_attempts(work_id,admission_attempt_id) VALUES(${key(p, mode)},${p.admissionAttemptId}) RETURNING work_id`;
    if (history.length !== 1) return yield* denied;
    const rows =
      yield* sql`INSERT INTO preview_target_reservations(work_id,session_id,generation,target,mode,state,admitting_role,admitting_oauth_client_id,admission_attempt_id)
 VALUES(${key(p, mode)},${p.sessionId},${p.generation},${target},${mode},'active',${p.role},${p.oauthClientId},${p.admissionAttemptId})
 ON CONFLICT(work_id) DO UPDATE SET state='active',admission_attempt_id=excluded.admission_attempt_id
 WHERE excluded.mode='read' AND ${scope(sql, p, mode)} AND target=excluded.target AND state='settled' AND admission_attempt_id<>excluded.admission_attempt_id
 RETURNING work_id`;
    if (rows.length !== 1) return yield* denied;
  });

const requireWriter = (sql: SqlClient.SqlClient, target: string, issuer: string | undefined) =>
  Effect.gen(function* () {
    if (!issuer?.trim()) return yield* denied;
    const eligible = yield* sql`SELECT 1 FROM preview_verified_targets v
 WHERE v.target=${target} AND v.kind='guild' AND v.credential_identity=${issuer}
 AND NOT EXISTS (SELECT 1 FROM preview_target_reservations r WHERE r.target=v.target
 AND r.mode='write' AND r.state IN ('active','quarantined'))`;
    if (eligible.length !== 1) return yield* denied;
  });

// Only the private HTTP adapter can supply the authenticated principal.
// A fresh read needs a fresh attempt. Duplicate admission cannot launch twice.
export const makeBrowserReservationRoutes = (
  authority: Parameters<typeof browserTargetRoutes>[0],
  account: string,
  now: () => number,
  guild?: { readonly credentialIdentity: string },
  authorityToken?: Redacted.Redacted<string>,
) =>
  Effect.gen(function* () {
    if (authorityToken !== undefined && !Redacted.value(authorityToken).trim())
      return yield* denied;
    const issuer = guild?.credentialIdentity;
    const sql = yield* SqlClient.SqlClient;
    yield* standalone(sql);
    yield* sql.withTransaction(verifyStore(sql, true));
    const registry = yield* makeDevelopmentTargetRegistry(account);
    const sessions = yield* makePreviewSessionController(now);
    const transaction = <A, E>(p: Principal, operation: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        yield* standalone(sql);
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            // Take SQLite writer ownership before reading fences or sampling time.
            yield* sql`UPDATE preview_sessions SET unsettled=unsettled WHERE id=${p.sessionId}`;
            yield* verifyStore(sql);
            yield* verifyNamedTriggerIntent(sql, p.sessionId, []);
            return yield* operation;
          }),
        );
      });
    const predicate = (p: Principal, mode: Mode) => {
      const issuerGuard =
        mode === "read"
          ? sql`EXISTS (SELECT 1 FROM preview_verified_targets v WHERE v.target=preview_target_reservations.target AND v.kind='spreadsheet' AND v.credential_identity=${account} AND v.credential_identity=(SELECT identity FROM preview_target_credential_identity WHERE singleton=1))`
          : sql`EXISTS (SELECT 1 FROM preview_verified_targets v WHERE v.target=preview_target_reservations.target AND v.kind='guild' AND v.credential_identity=${issuer ?? null})`;
      return sql`${issuerGuard} AND ${scope(sql, p, mode)} AND admission_attempt_id=${p.admissionAttemptId}
 AND EXISTS (SELECT 1 FROM preview_session_workload_identities WHERE session_id=${p.sessionId} AND generation=${p.generation} AND role=${p.role} AND oauth_client_id=${p.oauthClientId})
 AND EXISTS (SELECT 1 FROM preview_sessions WHERE id=${p.sessionId} AND ((generation=${p.generation} AND phase='active' AND lease_deadline>${now()}) OR (generation>=${p.generation} AND ended_at IS NOT NULL)))`;
    };
    // An advisory snapshot only. Mutations independently recheck under the writer lock.
    const check = (p: Principal, mode: Mode) =>
      Effect.gen(function* () {
        yield* standalone(sql);
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* verifyStore(sql);
            yield* verifyNamedTriggerIntent(sql, p.sessionId, []);
            const rows =
              yield* sql`SELECT 1 FROM preview_target_reservations WHERE ${predicate(p, mode)} AND state IN ('active','quarantined','settled')`;
            return rows.length === 1;
          }),
        );
      });
    const transition = (p: Principal, mode: Mode, state: "settled" | "quarantined") =>
      transaction(
        p,
        Effect.gen(function* () {
          const exact = predicate(p, mode);
          const changed =
            yield* sql`UPDATE preview_target_reservations SET state=${state} WHERE ${exact} AND state='active' RETURNING work_id`;
          if (!changed.length) {
            const applied =
              yield* sql`SELECT 1 FROM preview_target_reservations WHERE ${exact} AND state=${state}`;
            if (applied.length !== 1) return yield* denied;
            return;
          }
          if (state === "settled") {
            const drained =
              yield* sql`UPDATE preview_sessions SET unsettled=unsettled-1 WHERE id=${p.sessionId} AND unsettled>0 RETURNING id`;
            if (drained.length !== 1) return yield* denied;
          }
        }),
      );
    const backend = (mode: Mode): Backend => ({
      admit: (p) =>
        transaction(
          p,
          Effect.gen(function* () {
            yield* sessions.authorizeWorkload(p.sessionId, p.generation, p.role, p.oauthClientId);
            const target = yield* registry.findVerifiedTarget({
              kind: mode === "read" ? "spreadsheet" : "guild",
              resourceId: p.resourceId,
            });
            const allowed =
              yield* sql`SELECT 1 FROM preview_session_allowed_work WHERE session_id=${p.sessionId} AND kind='target' AND value=${target}`;
            if (allowed.length !== 1) return yield* denied;
            if (mode === "write") yield* requireWriter(sql, target, issuer);
            yield* reserve(sql, p, target, mode);
            const counted =
              yield* sql`UPDATE preview_sessions SET unsettled=unsettled+1 WHERE id=${p.sessionId} AND generation=${p.generation} AND phase='active' AND ended_at IS NULL AND lease_deadline>${now()} RETURNING id`;
            if (counted.length !== 1) return yield* denied;
            return { target };
          }),
        ),
      settle: (p) => transition(p, mode, "settled").pipe(Effect.as({ settled: true as const })),
      quarantine: (p) =>
        transition(p, mode, "quarantined").pipe(Effect.as({ quarantined: true as const })),
    });
    // No trusted pre-write rejection witness exists on the ordinary store.
    const writer = guild ? { ...backend("write"), releaseIfNotExecuted: () => denied } : undefined;
    return browserTargetRoutes(
      authority,
      backend("read"),
      writer,
      authorityToken ? { token: authorityToken, check } : undefined,
    );
  }).pipe(Effect.mapError(() => new ReservationDenied()));
