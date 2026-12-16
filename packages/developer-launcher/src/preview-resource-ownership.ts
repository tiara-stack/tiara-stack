import path from "node:path";
import { Effect, Schema } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import { digestIdentity } from "./preview-sessions";
import { RelayResourceReferenceSchema, relayListenerKey } from "./preview-relay-provider";

type Owner = { readonly sessionId: string; readonly resource: string; readonly ownerToken: string };
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(RelayResourceReferenceSchema));
const canonical = (id: string) => {
  if (id.startsWith("{") || !id) return "";
  if (!id.startsWith("owned-application:")) return id;
  const match = /^(owned-application:[^:]+)(?::seed=[^:;]+;status=complete)?$/.exec(id);
  return match?.[1] ?? "";
};
const physicalId = (raw: string, owner?: Owner) => {
  if (typeof raw !== "string") return "";
  const id = raw.trim();
  if (!id.startsWith("{")) return canonical(id);
  const parsed = decode(id);
  if (parsed._tag === "None") return "";
  const ref = parsed.value;
  if (
    owner &&
    (ref.sessionId !== owner.sessionId ||
      ref.ownerTokenDigest !== digestIdentity(owner.ownerToken).slice(0, 63) ||
      owner.resource !== `preview-relay-${ref.kind}-${ref.role}`)
  )
    return "";
  return canonical(ref.providerResourceId.trim());
};

// NULL is an explicit atomic-create contract, not a missing claim. Only the
// matching publication or found resolution can bind that slot to an ID.
export const initializePhysicalClaims = (
  sql: SqlClient.SqlClient,
) => sql`CREATE TABLE IF NOT EXISTS preview_physical_claims (
 session_id TEXT NOT NULL, resource TEXT NOT NULL, owner_digest TEXT NOT NULL, physical_id TEXT,
 PRIMARY KEY(session_id,resource))`;

// Called with SQLite write ownership during dispatch, publication and resolution.
// Include legacy owners without a claim. Terminal rows permit ordinary reuse.
const conflict = (sql: SqlClient.SqlClient, owner: Owner, id: string) =>
  Effect.gen(function* () {
    const rows =
      yield* sql`SELECT l.provider_resource_id,c.physical_id FROM preview_allocation_ledger l
 LEFT JOIN preview_physical_claims c USING(session_id,resource)
 WHERE l.state NOT IN ('deleted','not-allocated') AND NOT(l.session_id=${owner.sessionId} AND l.resource=${owner.resource} AND l.owner_token=${owner.ownerToken})`;
    const lease = relayListenerKey(id);
    const overlaps = (other: unknown) =>
      typeof other === "string" &&
      (other === id || (lease !== undefined && relayListenerKey(other) === lease));
    return rows.some(
      (row) =>
        overlaps(row.physical_id) ||
        (typeof row.provider_resource_id === "string" &&
          overlaps(physicalId(row.provider_resource_id))),
    );
  });

export const preclaimPhysical = (
  sql: SqlClient.SqlClient,
  owner: Owner,
  ownership: { readonly id: string } | { readonly atomicCreate: true } | undefined,
) =>
  Effect.gen(function* () {
    if (!ownership || typeof ownership !== "object") return false;
    const id = "id" in ownership ? physicalId(ownership.id, owner) : null;
    if (
      id === null
        ? !("atomicCreate" in ownership) || ownership.atomicCreate !== true
        : !id || (yield* conflict(sql, owner, id))
    )
      return false;
    const rows =
      yield* sql`INSERT INTO preview_physical_claims VALUES(${owner.sessionId},${owner.resource},${digestIdentity(owner.ownerToken)},${id})
 ON CONFLICT(session_id,resource) DO NOTHING RETURNING resource`;
    return rows.length === 1;
  });

const checkedId = (sql: SqlClient.SqlClient, owner: Owner, raw: string) =>
  Effect.gen(function* () {
    const id = physicalId(raw, owner);
    if (!id || (yield* conflict(sql, owner, id))) return undefined;
    return id;
  });
export const bindPhysical = (sql: SqlClient.SqlClient, owner: Owner, raw: string) =>
  Effect.gen(function* () {
    const id = yield* checkedId(sql, owner, raw);
    if (!id) return false;
    const rows = yield* sql`UPDATE preview_physical_claims SET physical_id=${id}
 WHERE session_id=${owner.sessionId} AND resource=${owner.resource} AND owner_digest=${digestIdentity(owner.ownerToken)}
 AND (physical_id IS NULL OR physical_id=${id}) RETURNING resource`;
    return rows.length === 1;
  });

// Only explicit found resolution calls this after consuming the exact
// dispatch. Never backfill from a ledger ID during ordinary cleanup.
export const bindResolvedPhysical = (
  sql: SqlClient.SqlClient,
  owner: Owner,
  raw: string,
  localRoot: string | undefined,
) =>
  Effect.gen(function* () {
    const existing =
      yield* sql`SELECT 1 FROM preview_physical_claims WHERE session_id=${owner.sessionId} AND resource=${owner.resource}`;
    if (existing.length) return yield* bindPhysical(sql, owner, raw);

    if (localRoot && raw === path.join(localRoot, owner.sessionId, owner.resource + ".owner"))
      return yield* preclaimPhysical(sql, owner, { id: raw });
    if (owner.resource === "application-zero") {
      if (raw !== "owned-application:" + owner.sessionId) return false;
      const fenced =
        yield* sql`SELECT 1 FROM preview_application_planes WHERE session_id=${owner.sessionId} AND owner_token=${owner.ownerToken} AND phase='fenced' AND released=0`;
      if (fenced.length !== 1) return false;
    } else return false;
    return yield* preclaimPhysical(sql, owner, { id: raw });
  });

// Recheck the persisted deletion claim after any wait. The active ledger
// continues to exclude new owners while the adapter runs outside SQLite.
export const ownsPhysical = (
  sql: SqlClient.SqlClient,
  owner: Owner,
  raw: string,
  claimTime: number,
  proof: { generation: number; proofAt: number },
  timely: () => boolean,
  startId: string,
) =>
  sql.withTransaction(
    Effect.gen(function* () {
      const rows =
        yield* sql`UPDATE preview_allocation_ledger SET state=state WHERE session_id=${owner.sessionId} AND resource=${owner.resource}
    AND owner_token=${owner.ownerToken} AND provider_resource_id=${raw} AND state='deleting' AND updated_at=${claimTime}
    AND NOT EXISTS(SELECT 1 FROM preview_cleanup_delete_dispatch WHERE session_id=${owner.sessionId})
    AND EXISTS(SELECT 1 FROM preview_cleanup_state s JOIN preview_cleanup_proof_fences f USING(session_id)
       WHERE s.session_id=${owner.sessionId} AND s.completed_at IS NULL AND s.proof_at=${proof.proofAt} AND f.generation=${proof.generation})
    RETURNING resource`;
      if (rows.length !== 1) return false;
      const id = yield* checkedId(sql, owner, raw);
      const claims =
        yield* sql`SELECT 1 FROM preview_physical_claims WHERE session_id=${owner.sessionId} AND resource=${owner.resource}
     AND owner_digest=${digestIdentity(owner.ownerToken)} AND physical_id=${id ?? null}`;
      if (claims.length === 1 && timely()) {
        yield* sql`INSERT INTO preview_cleanup_delete_dispatch(session_id,resource,owner_token,provider_resource_id,claim_time,generation,operation_id)
          VALUES(${owner.sessionId},${owner.resource},${owner.ownerToken},${raw},${claimTime},${proof.generation},${startId})`;
        return true;
      }
      yield* sql`UPDATE preview_allocation_ledger SET state='quarantined',failure='physical-ownership-or-deadline-unconfirmed'
        WHERE session_id=${owner.sessionId} AND resource=${owner.resource} AND owner_token=${owner.ownerToken}
          AND provider_resource_id=${raw} AND state='deleting' AND updated_at=${claimTime}`;
      yield* sql`UPDATE preview_cleanup_state SET quarantine_reason='physical-ownership-or-deadline-unconfirmed'
        WHERE session_id=${owner.sessionId} AND completed_at IS NULL AND proof_at=${proof.proofAt}`;
      return false;
    }),
  );
