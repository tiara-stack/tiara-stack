import { createHash } from "node:crypto";
import { Effect, Exit, Option } from "effect";
import type { SqlClient, SqlError } from "effect/unstable/sql";
import type {
  PreviewWorkloadCredentialGrant as Grant,
  PreviewWorkloadCredentialRequest as Request,
} from "./preview-workload-credentials";
import type { PreviewSessionControllerApi, PreviewSessionError } from "./preview-sessions";

type Registration = Parameters<PreviewSessionControllerApi["registerCredentialIdentity"]>[0];
const issued = new WeakMap<Registration, { binding: string; expiresAt: number }>();
const binding = (g: Grant) =>
  JSON.stringify([
    g.sessionId,
    g.generation,
    g.role,
    g.credentialName,
    g.serviceAccount,
    g.oauthClientId,
    g.credentialFile,
    g.kind,
    g.audience,
    g.issuedAt,
    g.expiresAt,
    g.projectedVolume && [
      g.projectedVolume.name,
      g.projectedVolume.mountPath,
      g.projectedVolume.tokenPath,
      g.projectedVolume.audience,
      g.projectedVolume.expirationSeconds,
    ],
  ]);
export const issuedRegistration = (reservationId: string, g: Grant) => {
  const input = Object.freeze({
    id: g.sessionId,
    generation: g.generation,
    role: g.role,
    reservationId,
    credentialName: g.credentialName,
    serviceAccount: g.serviceAccount,
    oauthClientId: g.oauthClientId,
    credentialFile: g.credentialFile,
  });
  issued.set(input, { binding: binding(g), expiresAt: g.expiresAt });
  return input;
};

// An unresolved issue outlives its lease. Only the original attempt can advance it.
// No provider operation runs in a transaction or follows an ambiguous acknowledgement.
export const credentialClaims = (
  sql: SqlClient.SqlClient,
  now: () => number,
  error: (reason: string) => PreviewSessionError,
) => {
  const denied = Effect.fail(error("credential-claim-conflict"));
  const standalone = Effect.gen(function* () {
    if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return yield* denied;
  });
  const initialize = sql`CREATE TABLE IF NOT EXISTS preview_credential_creation_receipts (
 reservation_id TEXT PRIMARY KEY,session_id TEXT NOT NULL REFERENCES preview_sessions(id),generation INTEGER NOT NULL,role TEXT NOT NULL,
 credential_name TEXT NOT NULL,service_account TEXT NOT NULL,kind TEXT NOT NULL,audience TEXT NOT NULL,
 oauth_client_id TEXT,credential_file TEXT,binding TEXT,
 state TEXT NOT NULL CHECK(state IN ('issuing','pending','committed','compensating','reconciled','uncertain')))`;
  const live = (g: Pick<Grant, "sessionId" | "generation">, time: number) => sql`EXISTS (
    SELECT 1 FROM preview_sessions WHERE id=${g.sessionId} AND generation=${g.generation}
    AND ended_at IS NULL AND lease_deadline>${time} AND trigger_count=0
    AND NOT EXISTS (SELECT 1 FROM preview_session_trigger_intents WHERE session_id=preview_sessions.id)
  )`;
  const receipt = (key: string) => createHash("sha256").update(key).digest("hex");
  // Never expose the reservation capability or the stored grant to a reader.
  const recover = (r: Request, token: string) =>
    Effect.andThen(
      standalone,
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT reservation_id,state FROM preview_credential_creation_receipts
    WHERE session_id=${r.sessionId} AND generation=${r.generation} AND role=${r.role}
    AND credential_name=${r.credentialName} AND service_account=${r.serviceAccount}
    AND kind=${r.kind} AND audience=${r.audience}`;
        const row = rows.find(
          (entry) =>
            typeof entry.reservation_id === "string" && receipt(entry.reservation_id) === token,
        );
        if (!row) return yield* denied;
        return disposition(row.state);
      }),
    );
  const disposition = (state: unknown) =>
    state === "committed" || state === "reconciled" ? state : "unresolved";
  // SQLite BEGIN is deferred. Take writer ownership before sampling either
  // deadline, then commit the decision before any callback or provider work.
  const decide = <A, E>(operation: (time: number) => Effect.Effect<A, E>) =>
    Effect.andThen(
      standalone,
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE preview_credential_creation_receipts SET state=state WHERE 0`;
          return yield* operation(now());
        }),
      ),
    );
  // Account exclusion spans generations and sessions. Only an untouched
  // pre-entry marker joined to its own expired slot can be retired here.
  const retireAccount = (
    account: string,
    time: number,
  ) => sql`UPDATE preview_credential_creation_receipts AS receipt SET state='reconciled'
    WHERE service_account=${account} AND state='issuing' AND binding='before-provider'
    AND EXISTS (SELECT 1 FROM preview_session_credential_issuances AS slot
      WHERE slot.reservation_id=receipt.reservation_id AND slot.session_id=receipt.session_id
      AND slot.generation=receipt.generation AND slot.role=receipt.role AND slot.expires_at<=${time})`;
  const reserve = (r: Request, key: string) =>
    decide((time) =>
      Effect.gen(function* () {
        yield* retireAccount(r.serviceAccount, time);
        const rows = yield* sql`INSERT INTO preview_credential_creation_receipts
 (reservation_id,session_id,generation,role,credential_name,service_account,kind,audience,state,binding)
 SELECT reservation_id,session_id,generation,role,${r.credentialName},${r.serviceAccount},${r.kind},${r.audience},'issuing','before-provider'
 FROM preview_session_credential_issuances WHERE session_id=${r.sessionId} AND generation=${r.generation} AND role=${r.role} AND reservation_id=${key} AND expires_at>${time}
 AND ${live(r, time)}
 AND NOT EXISTS(SELECT 1 FROM preview_credential_creation_receipts WHERE service_account=${r.serviceAccount} AND state NOT IN ('committed','reconciled'))
 AND NOT EXISTS(SELECT 1 FROM preview_session_workload_identities WHERE service_account=${r.serviceAccount})
 RETURNING reservation_id`;
        if (rows.length !== 1) return yield* denied;
        return receipt(key);
      }),
    );

  // Only this invocation can retire its own unstarted claim. A previous
  // version's issuing row (NULL binding) may already have entered the provider.
  const beforeProvider = (
    r: Request,
    key: string,
  ) => sql`reservation_id=${key} AND session_id=${r.sessionId}
    AND generation=${r.generation} AND role=${r.role} AND state='issuing' AND binding='before-provider'
    AND service_account=${r.serviceAccount} AND credential_name=${r.credentialName}
    AND kind=${r.kind} AND audience=${r.audience}`;
  const enter = (r: Request, key: string) =>
    decide((time) =>
      Effect.gen(function* () {
        const rows = yield* sql`UPDATE preview_credential_creation_receipts SET binding=NULL
      WHERE ${beforeProvider(r, key)} AND ${live(r, time)}
      AND EXISTS(SELECT 1 FROM preview_session_credential_issuances
        WHERE session_id=${r.sessionId} AND generation=${r.generation}
        AND role=${r.role} AND reservation_id=${key} AND expires_at>${time})
      RETURNING reservation_id`;
        if (rows.length !== 1) return yield* denied;
      }),
    );
  // A failed callback can lose its reconciliation write. On a later admission
  // retire only the matching expired slot whose entry marker was never consumed.
  // The same transaction replaces the slot, fencing a delayed callback.
  const retireUnstarted = (id: string, generation: number, role: Request["role"], time: number) =>
    sql`UPDATE preview_credential_creation_receipts SET state='reconciled'
      WHERE state='issuing' AND binding='before-provider'
      AND session_id=${id} AND generation=${generation} AND role=${role}
      AND reservation_id=(SELECT reservation_id FROM preview_session_credential_issuances
        WHERE session_id=${id} AND generation=${generation} AND role=${role} AND expires_at<=${time})`;
  const reconcileUnstarted = (r: Request, key: string) =>
    Effect.gen(function* () {
      const write = Effect.suspend(
        () => sql`UPDATE preview_credential_creation_receipts SET state='reconciled'
          WHERE ${beforeProvider(r, key)}`,
      );
      if (Exit.isFailure(yield* Effect.exit(write))) yield* Effect.exit(write);
    });
  const begin = (r: Request, key: string, notify?: (token: string) => Effect.Effect<void>) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const token = yield* reserve(r, key);
        const result = yield* Effect.exit(
          Effect.gen(function* () {
            yield* restore(Effect.suspend(() => (notify ? notify(token) : Effect.void)));
            yield* enter(r, key);
          }),
        );
        if (Exit.isFailure(result)) {
          // A lost gate acknowledgement cannot clear an entered attempt.
          yield* reconcileUnstarted(r, key);
          return yield* Effect.failCause(result.cause);
        }
        return token;
      }),
    );
  // Expiry closes admission. It cannot by itself grant or revoke cleanup:
  // compensation still needs the untouched issuance and exclusive resources.
  const refused = Effect.fail(error("credential-preparation-refused"));
  const prepare = (g: Grant, key: string, state: "pending" | "compensating") =>
    decide((time) =>
      Effect.gen(function* () {
        if (state === "pending" && !(time < g.expiresAt)) return yield* refused;
        const rows =
          yield* sql`UPDATE preview_credential_creation_receipts SET state=${state},binding=${binding(g)},oauth_client_id=${g.oauthClientId},credential_file=${g.credentialFile}
 WHERE ${live(g, time)} AND reservation_id=${key} AND state='issuing' AND binding IS NULL AND session_id=${g.sessionId} AND generation=${g.generation} AND role=${g.role}
 AND credential_name=${g.credentialName} AND kind=${g.kind} AND audience=${g.audience} AND service_account=${g.serviceAccount}
 AND EXISTS (SELECT 1 FROM preview_session_credential_issuances WHERE reservation_id=${key} AND session_id=${g.sessionId} AND generation=${g.generation} AND role=${g.role} AND (${state}='compensating' OR expires_at>${time}))
 AND NOT EXISTS (SELECT 1 FROM preview_session_workload_identities WHERE service_account=${g.serviceAccount} OR oauth_client_id=${g.oauthClientId} OR credential_file=${g.credentialFile})
 AND NOT EXISTS (SELECT 1 FROM preview_credential_creation_receipts WHERE state NOT IN ('committed','reconciled') AND reservation_id<>${key} AND (oauth_client_id=${g.oauthClientId} OR credential_file=${g.credentialFile}))
 RETURNING reservation_id`;
        if (rows.length !== 1) return yield* refused;
      }),
    );
  const commit = (r: Registration) =>
    Effect.gen(function* () {
      const proof = issued.get(r);
      if (proof) {
        const rows =
          yield* sql`UPDATE preview_credential_creation_receipts SET state='committed' WHERE reservation_id=${r.reservationId} AND state='pending' AND binding=${proof.binding} RETURNING reservation_id`;
        // The receipt update acquires the writer lock. Fail inside the identity
        // transaction so a deadline crossed during acquisition rolls it back.
        if (rows.length !== 1 || !(now() < proof.expiresAt)) return yield* denied;
      }
      const conflicts =
        yield* sql`SELECT 1 FROM preview_credential_creation_receipts WHERE state NOT IN ('committed','reconciled') AND (reservation_id=${r.reservationId} OR service_account=${r.serviceAccount} OR oauth_client_id=${r.oauthClientId} OR credential_file=${r.credentialFile}) LIMIT 1`;
      if (conflicts.length) return yield* denied;
    });
  const outcome = (g: Grant, key: string) =>
    Effect.andThen(
      standalone,
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT state FROM preview_credential_creation_receipts WHERE reservation_id=${key} AND binding=${binding(g)}`;
        if (rows.length !== 1) return yield* denied;
        return disposition(rows[0]?.state);
      }),
    );
  const finish = (g: Grant, key: string, from: "pending" | "compensating") =>
    Effect.andThen(
      standalone,
      Effect.gen(function* () {
        const rows =
          yield* sql`UPDATE preview_credential_creation_receipts SET state=${from === "pending" ? "uncertain" : "reconciled"} WHERE reservation_id=${key} AND binding=${binding(g)} AND state=${from} RETURNING reservation_id`;
        if (rows.length !== 1) return yield* denied;
      }),
    );
  const api = { recover, begin, prepare, outcome, finish };
  rollbackWriters.set(api, (r, key) =>
    Effect.andThen(
      standalone,
      Effect.gen(function* () {
        const exact = sql`reservation_id=${key} AND session_id=${r.sessionId} AND generation=${r.generation} AND role=${r.role}
      AND credential_name=${r.credentialName} AND kind='host-token-request' AND audience=${r.audience}
      AND service_account=${r.serviceAccount} AND binding IS NULL`;
        const write = Effect.suspend(
          () => sql`UPDATE preview_credential_creation_receipts SET state='reconciled'
        WHERE ${exact} AND state='issuing'
        AND EXISTS(SELECT 1 FROM preview_session_credential_issuances WHERE reservation_id=${key}
          AND session_id=${r.sessionId} AND generation=${r.generation} AND role=${r.role})
        RETURNING reservation_id`,
        );
        // Provider rollback already completed. Resolve a lost reply from this
        // exact receipt, or retry the guarded acknowledgement once, never cleanup.
        const acknowledge = (
          retry: boolean,
        ): Effect.Effect<void, SqlError.SqlError | PreviewSessionError> =>
          Effect.gen(function* () {
            const result = yield* Effect.result(write);
            if (result._tag === "Success") {
              if (result.success.length !== 1) return yield* denied;
              return;
            }
            const error = result.failure;
            if (!error.isRetryable) return yield* Effect.fail(error);
            const current =
              yield* sql`SELECT state FROM preview_credential_creation_receipts WHERE ${exact}`;
            const state = current.length === 1 ? current[0]?.state : undefined;
            if (state === "reconciled") return;
            if (state !== "issuing") return yield* denied;
            if (!retry) return yield* Effect.fail(error);
            return yield* acknowledge(false);
          });
        yield* acknowledge(true);
      }),
    ),
  );
  return {
    initialize,
    commit,
    standalone,
    retireUnstarted,
    api,
  };
};

// Internal only. Public controller adapters cannot assert provider rollback.
const rollbackWriters = new WeakMap<
  object,
  (request: Request, key: string) => Effect.Effect<void, PreviewSessionError | SqlError.SqlError>
>();
export const recordHostRollback = (claims: object, r: Request, key: string) =>
  rollbackWriters.get(claims)?.(r, key) ?? Effect.void;
