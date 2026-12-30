import { Effect, Option, Schema } from "effect";
import { SqlClient, type SqlError } from "effect/unstable/sql";
import { ownedInertSmokeTargetId } from "sheet-workflow-contracts";

const Identifier = Schema.NonEmptyString.check(Schema.isTrimmed());

/** Evidence returned by an operator-controlled provider permission check. */
export const VerifiedDevelopmentTarget = Schema.Struct({
  target: Identifier,
  kind: Schema.Literals(["spreadsheet", "guild"]),
  resourceId: Identifier,
  credentialIdentity: Identifier,
  permissionChecks: Schema.Struct({ read: Schema.Boolean, write: Schema.Boolean }),
  verifiedAt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type VerifiedDevelopmentTarget = typeof VerifiedDevelopmentTarget.Type;
class DevelopmentTargetError extends Schema.TaggedErrorClass<DevelopmentTargetError>()(
  "DevelopmentTargetError",
  { reason: Schema.String },
) {}
const PreflightRequest = Schema.Struct({
  sessionId: Identifier,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  triggers: Schema.suspend(() => NamedTriggerSelection),
  botIdentity: Schema.optionalKey(Identifier),
});
interface DevelopmentTargetRegistry {
  /** A snapshot only. Never grants activation, credentials or ownership. */
  readonly preflight: (
    input: {
      sessionId: string;
      generation: number;
      triggers: TriggerSelection;
      botIdentity?: string;
    },
    now: () => number,
  ) => Effect.Effect<void, DevelopmentTargetError | SqlError.SqlError>;
  /** Registration is reserved for the provider verifier/operator boundary. */
  readonly registerVerified: (
    input: VerifiedDevelopmentTarget,
  ) => Effect.Effect<void, DevelopmentTargetError | SqlError.SqlError>;
  readonly findVerifiedTarget: (input: {
    readonly kind: "spreadsheet" | "guild";
    readonly resourceId: string;
  }) => Effect.Effect<string, DevelopmentTargetError | SqlError.SqlError>;
}

const fail = (reason: string) => Effect.fail(new DevelopmentTargetError({ reason }));

// A registry cannot validate an isolated supervisor lease. Refuse marked
// stores on open and again in each transaction, including cached handles.
const requireOrdinaryStore = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const marked =
      yield* sql`SELECT 1 FROM main.sqlite_schema WHERE name='preview_isolated_domain' COLLATE NOCASE`;
    if (marked.length) return yield* fail("isolated-trigger-store-unsupported");
  });

/** Internal verifier input only. Registration confers no work or reservation authority. */
export const makeDevelopmentTargetRegistry = (approvedGoogleIdentity: string) =>
  Effect.gen(function* () {
    if (!Schema.is(Identifier)(approvedGoogleIdentity))
      return yield* fail("invalid-development-google-account");
    const sql = yield* SqlClient.SqlClient;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* requireOrdinaryStore(sql);
        yield* sql`CREATE TABLE IF NOT EXISTS main.preview_verified_targets (
          target TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('spreadsheet','guild')),
          resource_id TEXT NOT NULL, credential_identity TEXT NOT NULL,
          can_read INTEGER NOT NULL, can_write INTEGER NOT NULL, verified_at INTEGER NOT NULL
        )`;
        yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS main.preview_verified_target_resource
          ON preview_verified_targets(kind, resource_id)`;
        yield* sql`CREATE TABLE IF NOT EXISTS main.preview_target_credential_identity (
          singleton INTEGER PRIMARY KEY CHECK(singleton=1), identity TEXT NOT NULL
        )`;
      }),
    );
    const requireSharedGoogleAccount = (target: VerifiedDevelopmentTarget) =>
      Effect.gen(function* () {
        if (target.kind !== "spreadsheet") return;
        if (target.credentialIdentity !== approvedGoogleIdentity)
          return yield* fail("development-google-account-must-be-shared");
        const sharedAccount =
          yield* sql`SELECT identity FROM main.preview_target_credential_identity WHERE singleton=1`;
        if (sharedAccount.length > 0 && sharedAccount[0]?.identity !== target.credentialIdentity)
          return yield* fail("development-google-account-must-be-shared");
      });
    const requireRegisteredTargetIdentity = (target: VerifiedDevelopmentTarget) =>
      Effect.gen(function* () {
        const existing =
          yield* sql`SELECT target, kind, resource_id, credential_identity FROM main.preview_verified_targets
            WHERE target=${target.target} OR (kind=${target.kind} AND resource_id=${target.resourceId})`;
        if (existing.length === 0) return;
        const row = existing[0];
        if (
          existing.length !== 1 ||
          row === undefined ||
          row.target !== target.target ||
          row.kind !== target.kind ||
          row.resource_id !== target.resourceId ||
          row.credential_identity !== target.credentialIdentity
        )
          return yield* fail("development-target-identity-conflict");
      });
    const registry: DevelopmentTargetRegistry = {
      registerVerified: (input) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const target = yield* Schema.decodeUnknownEffect(VerifiedDevelopmentTarget)(input).pipe(
              Effect.mapError(() => new DevelopmentTargetError({ reason: "invalid-target-proof" })),
            );
            yield* requireOrdinaryStore(sql);
            if (
              target.target === ownedInertSmokeTargetId ||
              target.resourceId === ownedInertSmokeTargetId
            )
              return yield* fail("development-target-reserved-for-inert-smoke");
            if (!target.permissionChecks.read || !target.permissionChecks.write)
              return yield* fail("development-target-permission-unverified");
            yield* requireSharedGoogleAccount(target);
            yield* requireRegisteredTargetIdentity(target);
            yield* sql`INSERT INTO main.preview_verified_targets (target, kind, resource_id, credential_identity, can_read, can_write, verified_at)
          VALUES (${target.target}, ${target.kind}, ${target.resourceId}, ${target.credentialIdentity}, 1, 1, ${target.verifiedAt})
          ON CONFLICT(target) DO UPDATE SET can_read=1, can_write=1, verified_at=excluded.verified_at
          WHERE excluded.verified_at > preview_verified_targets.verified_at`;
            if (target.kind === "spreadsheet")
              yield* sql`INSERT INTO main.preview_target_credential_identity (singleton, identity) VALUES (1, ${target.credentialIdentity}) ON CONFLICT(singleton) DO NOTHING`;
          }),
        ),
      preflight: (input, now) =>
        Effect.gen(function* () {
          if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
            return yield* fail("trigger-preflight-uncommitted");
          const request = yield* Schema.decodeUnknownEffect(PreflightRequest, {
            onExcessProperty: "error",
          })(input).pipe(
            Effect.mapError(
              () => new DevelopmentTargetError({ reason: "invalid-trigger-preflight" }),
            ),
          );
          if (!request.triggers.length) return yield* fail("trigger-preflight-disabled");
          return yield* sql.withTransaction(checkRegistration(sql, registry, request, now));
        }),
      findVerifiedTarget: ({ kind, resourceId }) =>
        sql.withTransaction(
          Effect.gen(function* () {
            yield* requireOrdinaryStore(sql);
            const rows =
              yield* sql`SELECT target FROM main.preview_verified_targets WHERE kind=${kind} AND resource_id=${resourceId}
              AND can_read=1 AND can_write=1 AND length(trim(credential_identity))>0
              AND resource_id<>${ownedInertSmokeTargetId}
              AND (kind='guild' OR (kind='spreadsheet' AND credential_identity=${approvedGoogleIdentity}
              AND credential_identity=(SELECT identity FROM main.preview_target_credential_identity WHERE singleton=1)))`;
            if (rows.length !== 1)
              return yield* fail("development-target-resource-not-uniquely-verified");
            return yield* Schema.decodeUnknownEffect(Identifier)(rows[0]?.target).pipe(
              Effect.mapError(
                () => new DevelopmentTargetError({ reason: "development-target-resource-invalid" }),
              ),
              Effect.flatMap((target) =>
                target === ownedInertSmokeTargetId
                  ? fail("development-target-reserved-for-inert-smoke")
                  : Effect.succeed(target),
              ),
            );
          }),
        ),
    };
    return registry;
  });

// Physical reservations need the supervisor and allocator transaction.
// Until they are available even a workflow-shaped alias must fail closed.
export const hasPhysicalWorkTarget = (sql: SqlClient.SqlClient, target: string) =>
  Effect.gen(function* () {
    const tables =
      yield* sql`SELECT lower(name) AS name FROM sqlite_schema WHERE lower(name) IN ('preview_verified_targets','preview_isolated_domain')`;
    if (tables.some((row) => row.name === "preview_isolated_domain")) return true;
    if (tables.length === 0) return false;
    const rows =
      yield* sql`SELECT 1 FROM preview_verified_targets WHERE target=${target} OR resource_id=${target} LIMIT 1`;
    return rows.length > 0;
  });

// A declaration is a request only. It does not attest permissions or ownership.
export const NamedTriggerSelection = Schema.Array(
  Schema.Struct({
    name: Schema.Literals(["autoCheckin", "autoRoleCleanup"]),
    targets: Schema.NonEmptyArray(Identifier).check(
      Schema.makeFilter((targets) =>
        targets.includes(ownedInertSmokeTargetId) || new Set(targets).size !== targets.length
          ? "Invalid trigger targets"
          : undefined,
      ),
    ),
  }),
).check(
  Schema.makeFilter((triggers) =>
    new Set(triggers.map((t) => t.name)).size !== triggers.length
      ? "Duplicate trigger name"
      : undefined,
  ),
);

export type TriggerSelection = ReadonlyArray<{
  readonly name: (typeof NamedTriggerSelection.Type)[number]["name"];
  readonly targets: readonly string[];
}>;

export const verifyNamedTriggerIntent = (
  sql: SqlClient.SqlClient,
  id: string,
  selection: TriggerSelection,
) =>
  Effect.gen(function* () {
    const triggers = yield* Schema.decodeUnknownEffect(NamedTriggerSelection)(selection).pipe(
      Effect.mapError(() => new DevelopmentTargetError({ reason: "invalid-trigger-intent" })),
    );
    const [session] = yield* sql`SELECT trigger_count FROM main.preview_sessions WHERE id=${id}`;
    const rows =
      yield* sql`SELECT trigger_name,targets FROM main.preview_session_trigger_intents WHERE session_id=${id}`;
    if (session?.trigger_count !== triggers.length || rows.length !== triggers.length)
      return yield* fail("stored-trigger-intent-mismatch");
    if (triggers.length === 0) return;
    const allowed =
      yield* sql`SELECT value FROM main.preview_session_allowed_work WHERE session_id=${id} AND kind='target'`;
    const registered = new Set(allowed.map((row) => row.value));
    for (const { name, targets } of triggers) {
      const encoded = JSON.stringify([...targets].sort());
      if (!rows.some((row) => row.trigger_name === name && row.targets === encoded))
        return yield* fail("stored-trigger-intent-mismatch");
      if (!targets.every((target) => registered.has(target)))
        return yield* fail("trigger-target-not-allowed");
    }
  });

const checkPhysicalTarget = (
  sql: SqlClient.SqlClient,
  registry: DevelopmentTargetRegistry,
  kind: VerifiedDevelopmentTarget["kind"],
  target: string,
  botIdentity: string | undefined,
) =>
  Effect.gen(function* () {
    const resolved = yield* registry.findVerifiedTarget({ kind, resourceId: target });
    if (resolved !== target) return yield* fail("trigger-target-alias");
    // A second logical or physical interpretation is ambiguous even across kinds.
    const rows =
      yield* sql`SELECT credential_identity,verified_at FROM main.preview_verified_targets WHERE target=${target} OR resource_id=${target}`;
    if (
      rows.length !== 1 ||
      !Schema.is(VerifiedDevelopmentTarget.fields.verifiedAt)(rows[0]?.verified_at)
    )
      return yield* fail("ambiguous-trigger-target");
    if (kind === "guild" && rows[0]?.credential_identity !== botIdentity)
      return yield* fail("trigger-bot-identity-mismatch");
  });
// Read durable evidence from main throughout the transaction. A connection
// may have temporary objects with the same names as the registry or session tables.
const checkRegistration = (
  sql: SqlClient.SqlClient,
  registry: DevelopmentTargetRegistry,
  request: typeof PreflightRequest.Type,
  now: () => number,
) =>
  Effect.gen(function* () {
    yield* requireOrdinaryStore(sql);
    const unsupported =
      yield* sql`SELECT 1 FROM main.sqlite_schema WHERE lower(name) IN ('preview_trigger_owners','preview_trigger_target_locks','preview_trigger_work','preview_verified_holds_v3','preview_owned_workflow_ledger_only_preparations')`;
    if (unsupported.length) return yield* fail("unsupported-trigger-store");
    const { sessionId, generation, triggers, botIdentity } = request;
    yield* verifyNamedTriggerIntent(sql, sessionId, triggers);
    for (const { name, targets } of triggers) {
      const kind = name === "autoCheckin" ? "spreadsheet" : "guild";
      for (const target of targets) {
        yield* checkPhysicalTarget(sql, registry, kind, target, botIdentity);
      }
    }
    const pending =
      yield* sql`SELECT lease_deadline FROM main.preview_sessions WHERE id=${sessionId} AND generation=${generation} AND phase='pending' AND ended_at IS NULL`;
    if (!liveDeadline(pending[0]?.lease_deadline, now()))
      return yield* fail("trigger-session-not-pending");
  });

const liveDeadline = (deadline: unknown, time: number) =>
  Schema.is(Schema.Int)(deadline) && Number.isSafeInteger(time) && time >= 0 && deadline > time;
