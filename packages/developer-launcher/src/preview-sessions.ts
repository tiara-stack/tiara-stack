import { credentialClaims } from "./runner-cleanup";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Context, Duration, Effect, Layer, Match, Predicate, Schema, Scope } from "effect";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { SqlClient, SqlError } from "effect/unstable/sql";
import {
  connectedPreviewGroups,
  connectedPreviewRoles,
  type ConnectedPreviewGroup,
  type ConnectedPreviewRole,
} from "./types";
import { sharedWorkflowRouteFor } from "./preview-shared-workflow";
import { ownedInertSmokeTargetId } from "sheet-workflow-contracts";
import {
  hasPhysicalWorkTarget,
  NamedTriggerSelection,
  verifyNamedTriggerIntent,
  type TriggerSelection,
} from "./preview-targets";
import { isApprovedDevelopmentGatewayDomain } from "./preview-gateway-domain";

export const previewSessionLeaseMs = 120_000;
export const previewSessionHeartbeatMs = 15_000;
export const previewSessionHeartbeatFailureLimit = 3;
export const previewSupervisorLeaseMs = 30_000;
const previewCredentialIssueReservationMs = 10 * 60_000;
const generationBoundEndpoint = (generation: number, endpoint: string) =>
  `generation:${generation}:${endpoint}`;

export const PreviewSessionPhase = Schema.Literals([
  "pending",
  "starting",
  "active",
  "stopping",
  "ended",
  "expired",
]);
export type PreviewSessionPhase = typeof PreviewSessionPhase.Type;

export const PreviewSessionSchema = Schema.Struct({
  id: Schema.String,
  owner: Schema.String,
  checkout: Schema.String,
  resources: Schema.Record(Schema.String, Schema.String),
  manifests: Schema.Record(Schema.String, Schema.String),
  requestedRevision: Schema.String,
  activeRevision: Schema.NullOr(Schema.String),
  phase: PreviewSessionPhase,
  generation: Schema.Number,
  leaseDeadline: Schema.Number,
  lastRenewedAt: Schema.Number,
  unsettled: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
});
export type PreviewSession = typeof PreviewSessionSchema.Type;

export const CreatePreviewSessionSchema = Schema.Struct({
  owner: Schema.String,
  checkout: Schema.String,
  manifests: Schema.Record(Schema.String, Schema.String),
  requestedRevision: Schema.String,
  groups: Schema.optionalKey(Schema.Array(Schema.Literals(connectedPreviewGroups))),
  endpoints: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  targets: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  triggers: Schema.optionalKey(NamedTriggerSelection),
}).check(
  Schema.makeFilter((input) => {
    const allowed = new Set(input.targets);
    if (allowed.has(ownedInertSmokeTargetId)) return "Reserved inert smoke target";
    if (input.triggers?.some((trigger) => trigger.targets.some((target) => !allowed.has(target))))
      return "Undeclared trigger target";
    return undefined;
  }),
);
export const SessionCredentialsSchema = Schema.Struct({
  ownerIdentity: Schema.String,
  supervisorIdentity: Schema.String,
});
export const PreviewWorkloadAdmissionSchema = Schema.Struct({
  admissionId: Schema.NonEmptyString,
  sessionId: Schema.NonEmptyString,
  generation: Schema.Number.check(Schema.isGreaterThan(0)),
  role: Schema.Literals(connectedPreviewRoles),
  oauthClientId: Schema.NonEmptyString,
  groupId: Schema.NonEmptyString,
  invocationId: Schema.NonEmptyString,
  continuationId: Schema.NullOr(Schema.NonEmptyString),
  endpoint: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
});
export type PreviewWorkloadAdmission = typeof PreviewWorkloadAdmissionSchema.Type;

/** Typed messages shared by the embedded controller and future transport adapters. */
export const PreviewSessionProtocolRequest = Schema.Union([
  Schema.TaggedStruct("Create", { input: CreatePreviewSessionSchema }),
  Schema.TaggedStruct("Status", { id: Schema.String }),
  Schema.TaggedStruct("Heartbeat", {
    id: Schema.String,
    supervisorIdentity: Schema.String,
    generation: Schema.Number,
  }),
  Schema.TaggedStruct("Resume", {
    id: Schema.String,
    ownerIdentity: Schema.String,
    supervisorIdentity: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("RequestRevision", {
    id: Schema.String,
    generation: Schema.Number.check(Schema.isGreaterThan(0)),
    supervisorIdentity: Schema.String,
    requestedRevision: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("AuthorizeWorkEndpoint", {
    id: Schema.String,
    supervisorIdentity: Schema.String,
    generation: Schema.Number.check(Schema.isGreaterThan(0)),
    endpoint: Schema.String.check(Schema.isPattern(/^https:\/\//)),
  }),
  Schema.TaggedStruct("Stop", {
    id: Schema.String,
    ownerIdentity: Schema.String,
    expectedGeneration: Schema.optional(Schema.Number),
  }),
  Schema.TaggedStruct("Admit", { id: Schema.String, generation: Schema.Number }),
  Schema.TaggedStruct("Settle", { id: Schema.String, generation: Schema.Number }),
  Schema.TaggedStruct("AuthorizeCredential", {
    id: Schema.String,
    generation: Schema.Number,
    role: Schema.Literals(connectedPreviewRoles),
  }),
  Schema.TaggedStruct("AuthorizeWorkload", {
    id: Schema.String,
    generation: Schema.Number,
    role: Schema.Literals(connectedPreviewRoles),
    oauthClientId: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("ClientRequiresPreviewBinding", { oauthClientId: Schema.NonEmptyString }),
  Schema.TaggedStruct("AdmitWorkload", {
    sessionId: Schema.NonEmptyString,
    generation: Schema.Number.check(Schema.isGreaterThan(0)),
    role: Schema.Literals(connectedPreviewRoles),
    oauthClientId: Schema.NonEmptyString,
    groupId: Schema.NonEmptyString,
    invocationId: Schema.NonEmptyString,
    continuationId: Schema.NullOr(Schema.NonEmptyString),
    endpoint: Schema.NonEmptyString,
    target: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("FindWorkloadAdmission", {
    sessionId: Schema.NonEmptyString,
    generation: Schema.Number.check(Schema.isGreaterThan(0)),
    role: Schema.Literals(connectedPreviewRoles),
    oauthClientId: Schema.NonEmptyString,
    groupId: Schema.NonEmptyString,
    invocationId: Schema.NonEmptyString,
    endpoint: Schema.NonEmptyString,
    target: Schema.NonEmptyString,
  }),
  Schema.TaggedStruct("SettleWorkload", { admission: PreviewWorkloadAdmissionSchema }),
]);
export type PreviewSessionProtocolRequest = typeof PreviewSessionProtocolRequest.Type;
export const PreviewSessionProtocolResponse = Schema.Union([
  Schema.TaggedStruct("Created", {
    session: PreviewSessionSchema,
    ownerIdentity: Schema.String,
    supervisorIdentity: Schema.String,
  }),
  Schema.TaggedStruct("Session", { session: PreviewSessionSchema }),
  Schema.TaggedStruct("Resumed", {
    session: PreviewSessionSchema,
    supervisorIdentity: Schema.String,
  }),
  Schema.TaggedStruct("Settled", { id: Schema.String, generation: Schema.Number }),
  Schema.TaggedStruct("CredentialAuthorized", { session: PreviewSessionSchema }),
  Schema.TaggedStruct("WorkloadAuthorized", { session: PreviewSessionSchema }),
  Schema.TaggedStruct("PreviewClientBindingRequired", { required: Schema.Boolean }),
  Schema.TaggedStruct("WorkloadAdmitted", { admission: PreviewWorkloadAdmissionSchema }),
  Schema.TaggedStruct("WorkloadAdmissionFound", {
    admission: Schema.NullOr(PreviewWorkloadAdmissionSchema),
  }),
  Schema.TaggedStruct("WorkloadSettled", { admissionId: Schema.NonEmptyString }),
]);
export type PreviewSessionProtocolResponse = typeof PreviewSessionProtocolResponse.Type;

export type CreatePreviewSession = {
  readonly owner: string;
  readonly checkout: string;
  readonly manifests: Readonly<Record<string, string>>;
  readonly requestedRevision: string;
  readonly groups?: readonly ConnectedPreviewGroup[];
  readonly endpoints?: readonly string[];
  readonly targets?: readonly string[];
  readonly triggers?: TriggerSelection;
};

export type SessionCredentials = {
  readonly session: PreviewSession;
  /** Owner proof authorizes resume and stop; never use it to renew a supervisor lease. */
  readonly ownerIdentity: string;
  /** Rotated on resume; only the matching generation can renew or activate. */
  readonly supervisorIdentity: string;
};

export type SupervisorCredentials = {
  readonly session: PreviewSession;
  readonly supervisorIdentity: string;
};

export class PreviewSessionError extends Schema.TaggedErrorClass<PreviewSessionError>()(
  "PreviewSessionError",
  { reason: Schema.String },
) {}

type ControllerError = PreviewSessionError | SqlError.SqlError;

export interface PreviewSessionControllerApi {
  /** Scoped local transport fences. Remote gateways require a verified revocation adapter. */
  readonly watchFences: <E>(
    id: string,
    fence: Effect.Effect<void, E, never>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  /** Compares the complete declaration without granting permission to run. */
  readonly verifyNamedTriggerIntent?: (
    id: string,
    triggers: TriggerSelection,
  ) => Effect.Effect<void, ControllerError>;
  readonly create: (
    input: CreatePreviewSession,
  ) => Effect.Effect<SessionCredentials, ControllerError>;
  readonly status: (id: string) => Effect.Effect<PreviewSession, ControllerError>;
  readonly heartbeat: (
    id: string,
    supervisorIdentity: string,
    generation: number,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly resume: (
    id: string,
    ownerIdentity: string,
    supervisorIdentity?: string,
  ) => Effect.Effect<SupervisorCredentials, ControllerError>;
  readonly requestRevision: (
    id: string,
    generation: number,
    supervisorIdentity: string,
    requestedRevision: string,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly activate: (
    id: string,
    generation: number,
    supervisorIdentity: string,
    activeRevision: string,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  /** Records the one session API origin admitted by the selected route adapter. */
  readonly authorizeWorkEndpoint: (
    id: string,
    generation: number,
    supervisorIdentity: string,
    endpoint: string,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  /** Owner stop; when expectedGeneration is supplied, the write is fenced to that generation. */
  readonly stop: (
    id: string,
    ownerIdentity: string,
    expectedGeneration?: number,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  /** Atomically ends a session only while this supervisor still owns its generation. */
  readonly stopSupervised: (
    id: string,
    supervisorIdentity: string,
    generation: number,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly admit: (
    id: string,
    generation: number,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly settle: (id: string, generation: number) => Effect.Effect<void, ControllerError>;
  readonly authorizeCredential: (
    id: string,
    generation: number,
    role: ConnectedPreviewRole,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly credentialClaims?: ReturnType<typeof credentialClaims>["api"];
  readonly authorizeCredentialIssue: (
    id: string,
    generation: number,
    role: ConnectedPreviewRole,
  ) => Effect.Effect<
    { readonly session: PreviewSession; readonly reservationId: string },
    ControllerError
  >;
  readonly releaseCredentialIssue: (input: {
    readonly id: string;
    readonly generation: number;
    readonly role: ConnectedPreviewRole;
    readonly reservationId: string;
  }) => Effect.Effect<void, ControllerError>;
  readonly registerCredentialIdentity: (input: {
    readonly id: string;
    readonly generation: number;
    readonly role: ConnectedPreviewRole;
    readonly reservationId: string;
    readonly credentialName: string;
    readonly serviceAccount: string;
    readonly oauthClientId: string;
    readonly credentialFile: string;
  }) => Effect.Effect<void, ControllerError>;
  readonly authorizeWorkload: (
    id: string,
    generation: number,
    role: ConnectedPreviewRole,
    oauthClientId: string,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly isPreviewOAuthClient: (oauthClientId: string) => Effect.Effect<boolean, ControllerError>;
  readonly authorizeCredentialRemoval: (input: {
    readonly id: string;
    readonly generation: number;
    readonly role: ConnectedPreviewRole;
    readonly oauthClientId: string;
    readonly serviceAccount: string;
  }) => Effect.Effect<void, ControllerError>;
  readonly removeCredentialIdentity: (input: {
    readonly id: string;
    readonly generation: number;
    readonly role: ConnectedPreviewRole;
    readonly oauthClientId: string;
    readonly serviceAccount: string;
  }) => Effect.Effect<void, ControllerError>;
  readonly isCredentialIdentityRegistered: (
    id: string,
    generation: number,
    role: ConnectedPreviewRole,
  ) => Effect.Effect<boolean, ControllerError>;
  readonly admitWorkload: (
    input: Omit<PreviewWorkloadAdmission, "admissionId">,
  ) => Effect.Effect<PreviewWorkloadAdmission, ControllerError>;
  /** Finds only the original enqueue admission for a same-invocation retry or observation. */
  readonly findWorkloadAdmission: (input: {
    readonly sessionId: string;
    readonly generation: number;
    readonly role: ConnectedPreviewRole;
    readonly oauthClientId: string;
    readonly groupId: string;
    readonly invocationId: string;
    readonly endpoint: string;
    readonly target: string;
  }) => Effect.Effect<PreviewWorkloadAdmission, ControllerError>;
  readonly settleWorkload: (
    admission: PreviewWorkloadAdmission,
  ) => Effect.Effect<void, ControllerError>;
}

export const dispatchPreviewSessionProtocol = (
  controller: PreviewSessionControllerApi,
  input: unknown,
): Effect.Effect<PreviewSessionProtocolResponse, ControllerError> => {
  let request: PreviewSessionProtocolRequest;
  try {
    request = Schema.decodeUnknownSync(PreviewSessionProtocolRequest)(input);
  } catch {
    return Effect.fail(new PreviewSessionError({ reason: "invalid-protocol-message" }));
  }
  return Match.value(request).pipe(
    Match.tag("Create", ({ input }) =>
      Effect.map(controller.create(input), ({ session, ownerIdentity, supervisorIdentity }) => ({
        _tag: "Created" as const,
        session,
        ownerIdentity,
        supervisorIdentity,
      })),
    ),
    Match.tag("Status", ({ id }) =>
      Effect.map(controller.status(id), (session) => ({ _tag: "Session" as const, session })),
    ),
    Match.tag("Heartbeat", ({ id, supervisorIdentity, generation }) =>
      Effect.map(controller.heartbeat(id, supervisorIdentity, generation), (session) => ({
        _tag: "Session" as const,
        session,
      })),
    ),
    Match.tag("RequestRevision", ({ id, generation, supervisorIdentity, requestedRevision }) =>
      Effect.map(
        controller.requestRevision(id, generation, supervisorIdentity, requestedRevision),
        (session) => ({ _tag: "Session" as const, session }),
      ),
    ),
    Match.tag("AuthorizeWorkEndpoint", ({ id, supervisorIdentity, generation, endpoint }) =>
      Effect.map(
        controller.authorizeWorkEndpoint(id, generation, supervisorIdentity, endpoint),
        (session) => ({ _tag: "Session" as const, session }),
      ),
    ),
    Match.tag("Resume", ({ id, ownerIdentity, supervisorIdentity }) =>
      Effect.map(
        controller.resume(id, ownerIdentity, supervisorIdentity),
        ({ session, supervisorIdentity }) => ({
          _tag: "Resumed" as const,
          session,
          supervisorIdentity,
        }),
      ),
    ),
    Match.tag("Stop", ({ id, ownerIdentity, expectedGeneration }) =>
      Effect.map(controller.stop(id, ownerIdentity, expectedGeneration), (session) => ({
        _tag: "Session" as const,
        session,
      })),
    ),
    Match.tag("Admit", ({ id, generation }) =>
      Effect.map(controller.admit(id, generation), (session) => ({
        _tag: "Session" as const,
        session,
      })),
    ),
    Match.tag("Settle", ({ id, generation }) =>
      Effect.map(controller.settle(id, generation), () => ({
        _tag: "Settled" as const,
        id,
        generation,
      })),
    ),
    Match.tag("AuthorizeCredential", ({ id, generation, role }) =>
      Effect.map(controller.authorizeCredential(id, generation, role), (session) => ({
        _tag: "CredentialAuthorized" as const,
        session,
      })),
    ),
    Match.tag("AuthorizeWorkload", ({ id, generation, role, oauthClientId }) =>
      Effect.map(controller.authorizeWorkload(id, generation, role, oauthClientId), (session) => ({
        _tag: "WorkloadAuthorized" as const,
        session,
      })),
    ),
    Match.tag("ClientRequiresPreviewBinding", ({ oauthClientId }) =>
      Effect.map(controller.isPreviewOAuthClient(oauthClientId), (required) => ({
        _tag: "PreviewClientBindingRequired" as const,
        required,
      })),
    ),
    Match.tag("AdmitWorkload", (input) =>
      Effect.map(controller.admitWorkload(input), (admission) => ({
        _tag: "WorkloadAdmitted" as const,
        admission,
      })),
    ),
    Match.tag("FindWorkloadAdmission", (input) =>
      Effect.map(controller.findWorkloadAdmission(input), (admission) => ({
        _tag: "WorkloadAdmissionFound" as const,
        admission,
      })),
    ),
    Match.tag("SettleWorkload", ({ admission }) =>
      Effect.map(controller.settleWorkload(admission), () => ({
        _tag: "WorkloadSettled" as const,
        admissionId: admission.admissionId,
      })),
    ),
    Match.exhaustive,
  );
};

export class PreviewSessionController extends Context.Service<
  PreviewSessionController,
  PreviewSessionControllerApi
>()("developer-launcher/PreviewSessionController") {}

export interface PreviewSessionRuntimeApi {
  readonly admit: (
    id: string,
    generation: number,
  ) => Effect.Effect<PreviewSession, ControllerError>;
  readonly settle: (id: string, generation: number) => Effect.Effect<void, ControllerError>;
  readonly authorizeCredential: PreviewSessionControllerApi["authorizeCredential"];
  readonly admitWorkload: PreviewSessionControllerApi["admitWorkload"];
  readonly settleWorkload: PreviewSessionControllerApi["settleWorkload"];
}

/** Narrow authority for runtime consumers: no create, heartbeat, resume, or stop operations. */
export class PreviewSessionRuntime extends Context.Service<
  PreviewSessionRuntime,
  PreviewSessionRuntimeApi
>()("developer-launcher/PreviewSessionRuntime") {}

export const digestIdentity = (identity: string) =>
  createHash("sha256").update(identity).digest("hex");
const sessionError = (reason: string) => new PreviewSessionError({ reason });
/** A heartbeat timeout is an unconfirmed lease renewal, not a successful heartbeat. */
export const timeoutPreviewSessionHeartbeat = <A, E, R>(
  heartbeat: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | PreviewSessionError, R> =>
  Effect.gen(function* () {
    const result = yield* heartbeat.pipe(
      Effect.timeoutOption(Duration.millis(previewSessionHeartbeatMs)),
    );
    if (Option.isNone(result)) return yield* Effect.fail(sessionError("heartbeat-timeout"));
    return result.value;
  });

const previewSessionDatabaseRowSchema = Schema.Record(Schema.String, Schema.Unknown);
const previewSessionStringRecordSchema = Schema.Record(Schema.String, Schema.String);
const workloadCredentialIdentityRowSchema = Schema.Struct({
  credential_name: Schema.String,
  service_account: Schema.String,
  oauth_client_id: Schema.String,
  credential_file: Schema.String,
});

const decodeRow = (input: unknown): Effect.Effect<PreviewSession, PreviewSessionError> =>
  Effect.try({
    try: () => {
      const row = Schema.decodeUnknownSync(previewSessionDatabaseRowSchema)(input);
      const decodeNumber = (value: unknown) =>
        Schema.decodeUnknownSync(Schema.Number)(Number(value));
      const decodeStringRecord = (serialized: unknown) =>
        Schema.decodeUnknownSync(previewSessionStringRecordSchema)(JSON.parse(String(serialized)));

      return Schema.decodeUnknownSync(PreviewSessionSchema)({
        id: String(row.id),
        owner: String(row.owner),
        checkout: String(row.checkout),
        resources: decodeStringRecord(row.resource_ids),
        manifests: decodeStringRecord(row.manifests),
        requestedRevision: String(row.requested_revision),
        activeRevision: typeof row.active_revision === "string" ? row.active_revision : null,
        phase: Schema.decodeUnknownSync(PreviewSessionPhase)(row.phase),
        generation: decodeNumber(row.generation),
        leaseDeadline: decodeNumber(row.lease_deadline),
        lastRenewedAt: decodeNumber(row.last_renewed_at),
        unsettled: decodeNumber(row.unsettled),
        endedAt: row.ended_at === null ? null : decodeNumber(row.ended_at),
      });
    },
    catch: () => sessionError("invalid-session-row"),
  });

const isActiveRevisionNoOpOwnedBy = (
  input: unknown,
  supervisorIdentity: string,
  generation: number,
  revision: string,
  time: number,
): Effect.Effect<boolean, PreviewSessionError> =>
  Effect.gen(function* () {
    const row = yield* Effect.try({
      try: () => Schema.decodeUnknownSync(previewSessionDatabaseRowSchema)(input),
      catch: () => sessionError("invalid-session-row"),
    });
    const session = yield* decodeRow(row);
    return (
      digestIdentity(supervisorIdentity) === row.supervisor_identity_digest &&
      session.generation === generation &&
      session.phase === "active" &&
      session.activeRevision === revision &&
      session.requestedRevision === revision &&
      session.endedAt === null &&
      session.leaseDeadline > time
    );
  });

const sourceDigest = Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/));
export const RunnerSourceRequest = Schema.Struct({
  revision: Schema.NonEmptyString,
  previousRevision: Schema.NullOr(Schema.NonEmptyString),
  runnerArtifactDigest: sourceDigest,
  deployedManifestDigest: sourceDigest,
});
export const RunnerSourceProof = Schema.Struct({
  requestedRevision: RunnerSourceRequest.fields.revision,
  previousRevision: RunnerSourceRequest.fields.previousRevision,
  runnerArtifactDigest: sourceDigest,
  deployedManifestDigest: sourceDigest,
  sessionId: Schema.NonEmptyString,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  role: Schema.Literal("sheet-workflows-runner"),
  phase: Schema.Literals(["active", "starting"]),
});
const sourceInput = Schema.Struct({
  ...RunnerSourceRequest.fields,
  sessionId: RunnerSourceProof.fields.sessionId,
  generation: RunnerSourceProof.fields.generation,
  role: RunnerSourceProof.fields.role,
  oauthClientId: Schema.NonEmptyString,
});
const sourceTransition = (session: PreviewSession, input: typeof sourceInput.Type) => {
  if (session.requestedRevision !== input.revision) return false;
  if (session.phase === "active")
    return (
      session.activeRevision === input.revision &&
      (input.previousRevision === null || input.previousRevision === input.revision)
    );
  return (
    session.phase === "starting" &&
    input.previousRevision !== null &&
    session.activeRevision === input.previousRevision &&
    input.previousRevision !== input.revision
  );
};
const checkSourceBinding = (
  sql: SqlClient.SqlClient,
  session: PreviewSession,
  input: typeof sourceInput.Type,
) =>
  Effect.gen(function* () {
    const table =
      yield* sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='preview_owned_workflow_ledger_only_preparations' LIMIT 1`;
    if (table.length) {
      const markers =
        yield* sql`SELECT 1 FROM preview_owned_workflow_ledger_only_preparations WHERE session_id=${session.id} LIMIT 1`;
      if (markers.length)
        return yield* Effect.fail(sessionError("ledger-only-session-transition-refused"));
    }
    const identities =
      yield* sql`SELECT oauth_client_id FROM preview_session_workload_identities WHERE session_id=${session.id} AND generation=${session.generation} AND role='sheet-workflows-runner'`;
    if (
      ![
        identities.length === 1,
        identities[0]?.oauth_client_id === input.oauthClientId,
        session.manifests["sheet-workflows-runner"] === input.runnerArtifactDigest,
        session.manifests["deployed-manifest"] === input.deployedManifestDigest,
        sourceTransition(session, input),
      ].every(Boolean)
    )
      return yield* Effect.fail(sessionError("runner-source-unproved"));
    return yield* Schema.decodeUnknownEffect(RunnerSourceProof)({
      sessionId: session.id,
      generation: session.generation,
      role: input.role,
      requestedRevision: session.requestedRevision,
      runnerArtifactDigest: input.runnerArtifactDigest,
      deployedManifestDigest: input.deployedManifestDigest,
      phase: session.phase,
      previousRevision: session.activeRevision,
    }).pipe(Effect.mapError(() => sessionError("runner-source-unproved")));
  });

/** Durable authority store. The caller supplies time so lease boundaries are deterministic. */
export const makeRunnerSourceController = (now: () => number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fences = new Map<string, Set<Effect.Effect<void, unknown, never>>>();
    const fenceSession = (id: string) =>
      Effect.forEach([...(fences.get(id) ?? [])], (fence) => Effect.forkDetach(fence), {
        discard: true,
        concurrency: "unbounded",
      });
    yield* sql`
      CREATE TABLE IF NOT EXISTS preview_sessions (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        checkout TEXT NOT NULL,
        resource_ids TEXT NOT NULL,
        manifests TEXT NOT NULL,
        requested_revision TEXT NOT NULL,
        active_revision TEXT,
        phase TEXT NOT NULL CHECK (phase IN ('pending','starting','active','stopping','ended','expired')),
        generation INTEGER NOT NULL,
        identity_digest TEXT NOT NULL,
        supervisor_identity_digest TEXT NOT NULL DEFAULT '',
        lease_deadline INTEGER NOT NULL,
        last_renewed_at INTEGER NOT NULL,
        supervisor_lease_until INTEGER NOT NULL DEFAULT 0,
        ended_at INTEGER,
        unsettled INTEGER NOT NULL DEFAULT 0
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS preview_session_admissions (
        session_id TEXT NOT NULL REFERENCES preview_sessions(id),
        generation INTEGER NOT NULL,
        outstanding INTEGER NOT NULL,
        PRIMARY KEY (session_id, generation)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS preview_session_workload_identities (
        session_id TEXT NOT NULL REFERENCES preview_sessions(id),
        generation INTEGER NOT NULL,
        role TEXT NOT NULL,
        credential_name TEXT NOT NULL,
        service_account TEXT NOT NULL,
        oauth_client_id TEXT NOT NULL,
        credential_file TEXT NOT NULL,
        PRIMARY KEY (session_id, generation, role)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS preview_session_credential_issuances (
        session_id TEXT NOT NULL REFERENCES preview_sessions(id),
        generation INTEGER NOT NULL,
        role TEXT NOT NULL,
        reservation_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, generation, role)
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS preview_session_work_items (
        admission_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES preview_sessions(id),
        generation INTEGER NOT NULL,
        role TEXT NOT NULL,
        oauth_client_id TEXT NOT NULL,
        group_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        continuation_id TEXT,
        endpoint TEXT NOT NULL,
        target TEXT NOT NULL,
        settled_at INTEGER
      )
    `;
    yield* sql`
      CREATE TABLE IF NOT EXISTS preview_session_allowed_work (
        session_id TEXT NOT NULL REFERENCES preview_sessions(id),
        kind TEXT NOT NULL CHECK (kind IN ('group','endpoint','target')),
        value TEXT NOT NULL,
        PRIMARY KEY (session_id, kind, value)
      )
    `;

    yield* sql.withTransaction(
      Effect.gen(function* () {
        const columns = yield* sql`PRAGMA table_info(preview_session_work_items)`;
        const missing = (name: string) => !columns.some((c) => c.name === name);
        if (missing("admission_route"))
          yield* sql`ALTER TABLE preview_session_work_items ADD COLUMN admission_route TEXT NOT NULL DEFAULT 'legacy'`;
        if (missing("target_kind"))
          yield* sql`ALTER TABLE preview_session_work_items ADD COLUMN target_kind TEXT NOT NULL DEFAULT 'unknown' CHECK(target_kind IN ('unknown','logical','physical'))`;
        if (missing("target_mode"))
          yield* sql`ALTER TABLE preview_session_work_items ADD COLUMN target_mode TEXT NOT NULL DEFAULT 'write' CHECK(target_mode IN ('read','write'))`;
        if (missing("target_reserved"))
          yield* sql`ALTER TABLE preview_session_work_items ADD COLUMN target_reserved INTEGER NOT NULL DEFAULT 0 CHECK(target_reserved IN (0,1))`;
      }),
    );

    yield* sql.withTransaction(
      Effect.gen(function* () {
        // Keep the declared count independent of the rows so missing evidence
        // cannot turn a declared session into an ordinary one on restart.
        yield* sql`UPDATE preview_sessions SET phase=phase WHERE 0`;
        const columns = yield* sql`PRAGMA table_info(preview_sessions)`;
        if (!columns.some((column) => column.name === "trigger_count"))
          yield* sql`ALTER TABLE preview_sessions ADD COLUMN trigger_count INTEGER NOT NULL DEFAULT 0`;
        yield* sql`CREATE TABLE IF NOT EXISTS preview_session_trigger_intents (
          session_id TEXT NOT NULL REFERENCES preview_sessions(id), trigger_name TEXT NOT NULL,
          targets TEXT NOT NULL, PRIMARY KEY(session_id,trigger_name)
        )`;
      }),
    );
    const insertAllowedWork = (
      id: string,
      kind: "group" | "endpoint" | "target",
      values: readonly string[] = [],
    ) =>
      Effect.forEach(
        new Set(values),
        (value) =>
          sql`INSERT INTO preview_session_allowed_work (session_id, kind, value) VALUES (${id}, ${kind}, ${value})`,
        { concurrency: 1, discard: true },
      );

    const noTriggerIntent = sql`trigger_count=0 AND NOT EXISTS (
      SELECT 1 FROM preview_session_trigger_intents WHERE session_id=preview_sessions.id
    )`;
    const checkIntent = (id: string, triggers: TriggerSelection) =>
      verifyNamedTriggerIntent(sql, id, triggers).pipe(
        Effect.mapError((error) =>
          error._tag === "DevelopmentTargetError" ? sessionError(error.reason) : error,
        ),
      );

    const find = (id: string) =>
      sql`SELECT * FROM preview_sessions WHERE id = ${id}`.pipe(Effect.map((rows) => rows[0]));
    const readSession = (id: string) =>
      Effect.gen(function* () {
        const row = yield* find(id);
        if (row === undefined) return yield* Effect.fail(sessionError("unknown-session"));
        return { row, session: yield* decodeRow(row) };
      });
    type Snapshot = Effect.Success<ReturnType<typeof readSession>>;
    // Never signal from a savepoint: only the outer commit makes expiry visible.
    const expireIfNeeded = (observed: Snapshot, time: number) =>
      Effect.gen(function* () {
        const { session, row } = observed;
        if (session.endedAt !== null || session.leaseDeadline > time) return observed;
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
          return yield* Effect.fail(sessionError("session-not-active-or-expired"));
        const [expired] = yield* sql`UPDATE preview_sessions SET phase='expired', ended_at=${time}
          WHERE id=${session.id} AND generation=${session.generation} AND lease_deadline=${session.leaseDeadline}
            AND supervisor_identity_digest=${row.supervisor_identity_digest} AND identity_digest=${row.identity_digest}
            AND ended_at IS NULL AND lease_deadline<=${time} RETURNING *`;
        if (expired === undefined) return yield* readSession(session.id);
        yield* fenceSession(session.id);
        return { row: expired, session: yield* decodeRow(expired) };
      });
    const validateSessionAccess = (
      row: Record<string, unknown>,
      session: PreviewSession,
      identity?: string,
      generation?: number,
      allowEnded = false,
    ) =>
      Effect.gen(function* () {
        if (!allowEnded && session.endedAt !== null)
          return yield* Effect.fail(sessionError("session-ended"));
        if (identity !== undefined && digestIdentity(identity) !== row.identity_digest) {
          return yield* Effect.fail(sessionError("identity-mismatch"));
        }
        if (generation !== undefined && session.generation !== generation) {
          return yield* Effect.fail(sessionError("stale-supervisor"));
        }
        return session;
      });
    const validSnapshot = (
      id: string,
      identity?: string,
      generation?: number,
      allowEnded = false,
    ) =>
      Effect.gen(function* () {
        const observed = yield* readSession(id);
        yield* validateSessionAccess(
          observed.row,
          observed.session,
          identity,
          generation,
          allowEnded,
        );
        const time = now();
        const current = yield* expireIfNeeded(observed, time);
        if (current !== observed) {
          yield* validateSessionAccess(
            current.row,
            current.session,
            identity,
            generation,
            allowEnded,
          );
          // One bounded reread. A different lease needs its own observation.
          if (current.session.endedAt === null && current.session.leaseDeadline <= time)
            return yield* Effect.fail(sessionError("lease-expired-or-fenced"));
        }
        return current;
      });
    const valid = (id: string, identity?: string, generation?: number, allowEnded = false) =>
      Effect.map(validSnapshot(id, identity, generation, allowEnded), ({ session }) => session);

    const checkLeaseTime = (snapshot: Snapshot) =>
      Effect.gen(function* () {
        const time = now();
        if (snapshot.session.leaseDeadline <= time) {
          yield* expireIfNeeded(snapshot, time);
          return yield* Effect.fail(sessionError("lease-expired-or-fenced"));
        }
        return time;
      });

    // Admission, lookup and credential changes must roll back before expiry
    // can commit. Reconcile only the lease actually seen in this transaction.
    const sessionTransaction = <A>(
      id: string,
      generation: number,
      operation: (session: PreviewSession) => Effect.Effect<A, ControllerError>,
    ) =>
      Effect.gen(function* () {
        let observed: Snapshot | undefined;
        const result = yield* Effect.exit(
          sql.withTransaction(
            Effect.gen(function* () {
              const snapshot = yield* readSession(id);
              const session = yield* validateSessionAccess(
                snapshot.row,
                snapshot.session,
                undefined,
                generation,
              );
              observed = snapshot;
              if (session.leaseDeadline <= now())
                return yield* Effect.fail(sessionError("session-ended"));
              // Pending intent is never a workload, credential or endpoint grant.
              yield* checkIntent(id, []);
              const value = yield* operation(session);
              if (session.leaseDeadline <= now())
                return yield* Effect.fail(sessionError("session-not-active-or-expired"));
              return value;
            }),
          ),
        );
        if (Exit.isSuccess(result)) return result.value;
        if (observed !== undefined) yield* expireIfNeeded(observed, now());
        return yield* Effect.failCause(result.cause);
      });
    const persistRequestedRevision = (
      id: string,
      generation: number,
      supervisorIdentity: string,
      requestedRevision: string,
      time: number,
    ) =>
      Effect.gen(function* () {
        const rows = yield* sql`UPDATE preview_sessions
          SET requested_revision=${requestedRevision}, phase='starting'
          WHERE id=${id} AND supervisor_identity_digest=${digestIdentity(supervisorIdentity)}
            AND generation=${generation} AND phase IN ('active','pending','starting') AND ended_at IS NULL
            AND lease_deadline > ${time} AND ${noTriggerIntent} RETURNING *`;
        if (rows.length === 0) return yield* Effect.fail(sessionError("stale-supervisor"));
        return yield* decodeRow(rows[0]);
      });
    const prepareResumeIdentity = (
      current: PreviewSession,
      currentRow: Record<string, unknown>,
      previousSupervisorIdentity: string | undefined,
    ) => {
      if (current.manifests["sheet-web"] === undefined)
        return Effect.succeed({
          supervisorIdentity: randomBytes(32).toString("base64url"),
          generation: current.generation + 1,
        });
      if (
        previousSupervisorIdentity === undefined ||
        digestIdentity(previousSupervisorIdentity) !== currentRow.supervisor_identity_digest
      )
        return Effect.fail(sessionError("identity-mismatch"));
      return Effect.succeed({
        supervisorIdentity: randomBytes(32).toString("base64url"),
        generation: current.generation,
      });
    };
    const persistResume = (
      id: string,
      ownerIdentity: string,
      current: PreviewSession,
      previousDigest: unknown,
      supervisorIdentity: string,
      generation: number,
      time: number,
    ) =>
      Effect.gen(function* () {
        const rows = yield* sql`UPDATE preview_sessions
          SET generation=${generation}, phase='pending', supervisor_identity_digest=${digestIdentity(supervisorIdentity)}, supervisor_lease_until=${time + previewSupervisorLeaseMs}
          WHERE id=${id} AND identity_digest=${digestIdentity(ownerIdentity)}
            AND generation=${current.generation} AND supervisor_identity_digest=${previousDigest} AND supervisor_lease_until <= ${time}
            AND ended_at IS NULL AND lease_deadline > ${time} RETURNING *`;
        if (rows.length === 0) return yield* Effect.fail(sessionError("resume-raced-or-expired"));
        yield* fenceSession(id);
        return {
          session: yield* decodeRow(rows[0]),
          supervisorIdentity,
        };
      });

    const authorizeSelectedCredential = (
      id: string,
      generation: number,
      role: ConnectedPreviewRole,
    ) =>
      Effect.gen(function* () {
        const session = yield* valid(id, undefined, generation);
        yield* checkIntent(id, []);
        if (session.manifests[role] === undefined)
          return yield* Effect.fail(sessionError("role-not-selected"));
        return session;
      });
    const activeTransaction = <A>(
      input: { readonly sessionId: string; readonly generation: number },
      operation: (session: PreviewSession) => Effect.Effect<A, ControllerError>,
    ) =>
      sessionTransaction(input.sessionId, input.generation, (session) =>
        session.phase === "active"
          ? operation(session)
          : Effect.fail(sessionError("session-not-active-or-expired")),
      );

    const requireWorkloadIdentity = (input: Omit<PreviewWorkloadAdmission, "admissionId">) =>
      Effect.gen(function* () {
        const rows =
          yield* sql`SELECT oauth_client_id FROM preview_session_workload_identities WHERE session_id=${input.sessionId} AND generation=${input.generation} AND role=${input.role}`;
        if (rows.length !== 1 || rows[0]?.oauth_client_id !== input.oauthClientId)
          return yield* Effect.fail(sessionError("workload-identity-mismatch"));
      });
    const requireAllowedWork = (
      input: Omit<PreviewWorkloadAdmission, "admissionId">,
      session: PreviewSession,
    ) =>
      Effect.gen(function* () {
        const generationBoundProducerEndpoint =
          input.role === "sheet-workflows-api" &&
          session.manifests["shared-execution-mode"] === "producer-only";
        for (const [kind, value] of [
          ["group", input.groupId],
          ["endpoint", input.endpoint],
          ["target", input.target],
        ] as const) {
          const allowedKind = kind;
          const allowedValue =
            kind === "endpoint" && generationBoundProducerEndpoint
              ? generationBoundEndpoint(input.generation, value)
              : value;
          const rows =
            yield* sql`SELECT value FROM preview_session_allowed_work WHERE session_id=${input.sessionId} AND kind=${allowedKind} AND value=${allowedValue}`;
          if (rows.length !== 1) return yield* Effect.fail(sessionError(`unapproved-work-${kind}`));
        }
      });
    const classifyWorkload = (
      input: Omit<PreviewWorkloadAdmission, "admissionId">,
      session: PreviewSession,
    ) =>
      Effect.gen(function* () {
        if (yield* hasPhysicalWorkTarget(sql, input.target))
          return yield* Effect.fail(sessionError("physical-target-reservation-required"));
        const route = sharedWorkflowRouteFor(input);
        if (!route) return "direct" as const;
        const { group } = route;
        const manifests = session.manifests;
        if (
          manifests["shared-execution-mode"] !== "producer-only" ||
          manifests["sheet-workflows-api"] !== group.apiArtifactDigest ||
          manifests["workflow-catalog"] !== group.workflowContractCatalogDigest ||
          manifests["schema-artifact"] !== group.schemaArtifactDigest
        )
          return yield* Effect.fail(sessionError("unapproved-shared-workflow"));
        return route.operation;
      });
    // A resumed producer may rotate its credential. Within a generation
    // the original client must still match. Never continue a child row.
    const rootScope = (
      input: Parameters<PreviewSessionControllerApi["findWorkloadAdmission"]>[0],
      route?: "shared" | "direct",
    ) =>
      sql`session_id=${input.sessionId} AND role=${input.role} AND group_id=${input.groupId}
        AND invocation_id=${input.invocationId} AND endpoint=${input.endpoint} AND target=${input.target}
        AND continuation_id IS NULL AND length(trim(oauth_client_id))>0
        AND typeof(generation)='integer' AND generation BETWEEN 1 AND ${input.generation}
        AND (generation<${input.generation} OR oauth_client_id=${input.oauthClientId})
        AND target_mode='write' AND target_reserved=0
        ${route === undefined ? sql`` : sql`AND admission_route IN ('legacy',${route})`}
        AND ((admission_route='shared' AND target_kind='logical')
          OR (admission_route IN ('legacy','direct') AND target_kind='unknown'))`;

    // Count only roots the validated observation could actually continue.
    const findRoot = (
      input: Parameters<PreviewSessionControllerApi["findWorkloadAdmission"]>[0],
      route?: "shared",
    ) =>
      Effect.gen(function* () {
        const rows = yield* sql`SELECT admission_id AS "admissionId", session_id AS "sessionId",
          generation, role, oauth_client_id AS "oauthClientId", group_id AS "groupId",
          invocation_id AS "invocationId", continuation_id AS "continuationId", endpoint, target
          FROM preview_session_work_items WHERE ${rootScope(input, route)} LIMIT 2`;
        if (rows.length !== 1)
          return yield* Effect.fail(sessionError("original-work-admission-not-found"));
        return yield* Schema.decodeUnknownEffect(PreviewWorkloadAdmissionSchema)(rows[0]).pipe(
          Effect.mapError(() => sessionError("stored-work-admission-invalid")),
        );
      });

    const requireOriginalContinuation = (
      input: Omit<PreviewWorkloadAdmission, "admissionId">,
      route: "shared" | "direct",
    ) =>
      Effect.gen(function* () {
        if (input.continuationId === null) return;
        const rows = yield* sql`SELECT admission_id FROM preview_session_work_items
          WHERE admission_id=${input.continuationId} AND ${rootScope(input, route)}`;
        if (rows.length !== 1)
          return yield* Effect.fail(sessionError("continuation-not-bound-to-original-work"));
      });
    const reserveWorkloadAdmission = (
      input: Omit<PreviewWorkloadAdmission, "admissionId">,
      time: number,
    ) =>
      Effect.gen(function* () {
        const rows =
          yield* sql`UPDATE preview_sessions SET unsettled=unsettled+1 WHERE id=${input.sessionId} AND generation=${input.generation} AND phase='active' AND ended_at IS NULL AND lease_deadline > ${time} RETURNING id`;
        if (rows.length !== 1)
          return yield* Effect.fail(sessionError("session-not-active-or-expired"));
      });

    const updateOwnerStoppedSession = (
      id: string,
      ownerIdentity: string,
      expectedGeneration: number | undefined,
      time: number,
    ) =>
      expectedGeneration === undefined
        ? sql`UPDATE preview_sessions SET phase='ended', supervisor_lease_until=0, ended_at=${time} WHERE id=${id} AND identity_digest=${digestIdentity(ownerIdentity)} AND ended_at IS NULL RETURNING *`
        : sql`UPDATE preview_sessions SET phase='ended', supervisor_lease_until=0, ended_at=${time} WHERE id=${id} AND identity_digest=${digestIdentity(ownerIdentity)} AND generation=${expectedGeneration} AND ended_at IS NULL RETURNING *`;

    const ownerStopSnapshot = (id: string, ownerIdentity: string, expectedGeneration?: number) =>
      valid(id, ownerIdentity, expectedGeneration, true).pipe(
        Effect.mapError((error) =>
          error instanceof PreviewSessionError && error.reason === "stale-supervisor"
            ? sessionError("stale-session-generation")
            : error,
        ),
      );
    const reconcileGenerationBoundStop = (
      id: string,
      ownerIdentity: string,
      expectedGeneration: number,
    ) =>
      Effect.gen(function* () {
        const latest = yield* ownerStopSnapshot(id, ownerIdentity, expectedGeneration);
        if (latest.endedAt !== null) {
          if (latest.phase !== "expired") yield* fenceSession(id);
          return latest;
        }
        return yield* Effect.fail(sessionError("session-stop-unconfirmed"));
      });

    const stopByOwner = (
      id: string,
      ownerIdentity: string,
      expectedGeneration: number | undefined,
    ) =>
      Effect.gen(function* () {
        const current = yield* ownerStopSnapshot(id, ownerIdentity, expectedGeneration);
        if (current.endedAt !== null) {
          if (current.phase !== "expired") yield* fenceSession(id);
          return current;
        }
        const rows = yield* updateOwnerStoppedSession(id, ownerIdentity, expectedGeneration, now());
        if (rows.length === 0 && expectedGeneration !== undefined)
          return yield* reconcileGenerationBoundStop(id, ownerIdentity, expectedGeneration);
        if (rows.length === 0) return yield* valid(id, ownerIdentity, undefined, true);
        yield* fenceSession(id);
        return yield* decodeRow(rows[0]);
      });

    const claims = credentialClaims(sql, now, sessionError);
    yield* claims.initialize;
    const api: PreviewSessionControllerApi = {
      credentialClaims: claims.api,
      watchFences: <E>(id: string, fence: Effect.Effect<void, E, never>) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listeners = fences.get(id) ?? new Set<Effect.Effect<void, unknown, never>>();
            listeners.add(fence);
            fences.set(id, listeners);
          }),
          () =>
            Effect.sync(() => {
              const listeners = fences.get(id);
              listeners?.delete(fence);
              if (listeners?.size === 0) fences.delete(id);
            }),
        ),
      verifyNamedTriggerIntent: (id, triggers) => sql.withTransaction(checkIntent(id, triggers)),
      create: (request) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const input = yield* Schema.decodeUnknownEffect(CreatePreviewSessionSchema)(
              request,
            ).pipe(Effect.mapError(() => sessionError("create-session-request-invalid")));
            const triggers = input.triggers ?? [];
            const time = now();
            const id = randomUUID();
            const ownerIdentity = randomBytes(32).toString("base64url");
            const supervisorIdentity = randomBytes(32).toString("base64url");
            // Allocation IDs are written only after the allocation ledger confirms ownership.
            const resourceIds: Record<string, string> = {};
            yield* sql`INSERT INTO preview_sessions (
              id, owner, checkout, resource_ids, manifests, requested_revision, phase, generation,
              identity_digest, supervisor_identity_digest, lease_deadline, last_renewed_at,
              supervisor_lease_until, trigger_count
            ) VALUES (
              ${id}, ${input.owner}, ${input.checkout}, ${JSON.stringify(resourceIds)},
              ${JSON.stringify(input.manifests)}, ${input.requestedRevision}, 'pending', 1,
              ${digestIdentity(ownerIdentity)}, ${digestIdentity(supervisorIdentity)},
              ${time + previewSessionLeaseMs}, ${time}, ${time + previewSupervisorLeaseMs}, ${triggers.length}
            )`;
            yield* insertAllowedWork(id, "group", input.groups);
            yield* insertAllowedWork(id, "endpoint", input.endpoints);
            yield* insertAllowedWork(id, "target", input.targets);
            for (const trigger of triggers)
              yield* sql`INSERT INTO preview_session_trigger_intents(session_id,trigger_name,targets)
                VALUES(${id},${trigger.name},${JSON.stringify([...trigger.targets].sort())})`;
            yield* checkIntent(id, triggers);
            return { ownerIdentity, supervisorIdentity, session: yield* valid(id) };
          }),
        ),
      status: (id) => valid(id, undefined, undefined, true),
      heartbeat: (id, supervisorIdentity, generation) =>
        timeoutPreviewSessionHeartbeat(
          Effect.gen(function* () {
            const snapshot = yield* validSnapshot(id, undefined, generation);
            const current = snapshot.session;
            if (current.phase === "ended" || current.phase === "expired")
              return yield* Effect.fail(sessionError("session-ended"));
            const time = yield* checkLeaseTime(snapshot);
            const rows =
              yield* sql`UPDATE preview_sessions SET lease_deadline=${time + previewSessionLeaseMs}, supervisor_lease_until=${time + previewSupervisorLeaseMs}, last_renewed_at=${time} WHERE id=${id} AND supervisor_identity_digest=${digestIdentity(supervisorIdentity)} AND generation=${generation} AND ended_at IS NULL AND lease_deadline > ${time} RETURNING *`;
            if (rows.length === 0)
              return yield* Effect.fail(sessionError("lease-expired-or-fenced"));

            return yield* decodeRow(rows[0]);
          }),
        ),
      resume: (id, ownerIdentity, previousSupervisorIdentity) =>
        Effect.gen(function* () {
          const snapshot = yield* validSnapshot(id, ownerIdentity);
          const current = snapshot.session;
          if (current.phase === "ended" || current.phase === "expired")
            return yield* Effect.fail(sessionError("session-ended"));
          const time = yield* checkLeaseTime(snapshot);
          const currentRow = snapshot.row;
          if (Number(currentRow.supervisor_lease_until) > time)
            return yield* Effect.fail(sessionError("supervisor-already-active"));
          const prepared = yield* prepareResumeIdentity(
            current,
            currentRow,
            previousSupervisorIdentity,
          );
          return yield* persistResume(
            id,
            ownerIdentity,
            current,
            currentRow.supervisor_identity_digest,
            prepared.supervisorIdentity,
            prepared.generation,
            time,
          );
        }),
      requestRevision: (id, generation, supervisorIdentity, requestedRevision) =>
        Effect.gen(function* () {
          const snapshot = yield* validSnapshot(id, undefined, generation);
          const current = snapshot.session;
          const canRequest =
            current.phase === "active" ||
            current.phase === "pending" ||
            current.phase === "starting";
          if (!canRequest) return yield* Effect.fail(sessionError("session-not-revision-ready"));
          if (
            current.phase === "active" &&
            requestedRevision === current.requestedRevision &&
            requestedRevision === current.activeRevision
          ) {
            const row = yield* find(id);
            if (
              row === undefined ||
              !(yield* isActiveRevisionNoOpOwnedBy(
                row,
                supervisorIdentity,
                generation,
                requestedRevision,
                yield* checkLeaseTime(snapshot),
              ))
            )
              return yield* Effect.fail(sessionError("stale-supervisor"));
            return yield* decodeRow(row);
          }
          return yield* persistRequestedRevision(
            id,
            generation,
            supervisorIdentity,
            requestedRevision,
            yield* checkLeaseTime(snapshot),
          );
        }),
      activate: (id, generation, supervisorIdentity, activeRevision) =>
        Effect.gen(function* () {
          const snapshot = yield* validSnapshot(id, undefined, generation);
          const current = snapshot.session;
          if (current.phase !== "pending" && current.phase !== "starting")
            return yield* Effect.fail(sessionError("invalid-lifecycle-transition"));
          if (current.requestedRevision !== activeRevision)
            return yield* Effect.fail(sessionError("requested-revision-mismatch"));
          const time = yield* checkLeaseTime(snapshot);
          const rows =
            yield* sql`UPDATE preview_sessions SET phase='active', active_revision=${activeRevision}, supervisor_lease_until=${time + previewSupervisorLeaseMs} WHERE id=${id} AND supervisor_identity_digest=${digestIdentity(supervisorIdentity)} AND generation=${generation} AND phase IN ('pending','starting') AND ended_at IS NULL AND lease_deadline > ${time} AND ${noTriggerIntent} RETURNING *`;
          if (rows.length === 0) return yield* Effect.fail(sessionError("stale-supervisor"));

          return yield* decodeRow(rows[0]);
        }),
      authorizeWorkEndpoint: (id, generation, supervisorIdentity, endpoint) =>
        Effect.gen(function* () {
          const safeEndpoint = yield* Effect.try({
            try: () => {
              const url = new URL(endpoint);
              if (
                url.protocol !== "https:" ||
                url.username.length > 0 ||
                url.password.length > 0 ||
                url.pathname !== "/" ||
                url.search.length > 0 ||
                url.hash.length > 0 ||
                !isApprovedDevelopmentGatewayDomain(url.hostname.toLowerCase())
              )
                throw new Error("endpoint is not a fixed development HTTPS origin");
              return url.origin;
            },
            catch: () => sessionError("session-api-endpoint-invalid"),
          });
          return yield* sessionTransaction(id, generation, (session) =>
            Effect.gen(function* () {
              if (session.phase !== "pending" && session.phase !== "starting")
                return yield* Effect.fail(
                  sessionError("route-must-be-authorized-before-readiness"),
                );
              const value =
                session.manifests["shared-execution-mode"] === "producer-only"
                  ? generationBoundEndpoint(generation, safeEndpoint)
                  : safeEndpoint;
              const time = now();
              const currentSupervisor = yield* sql`SELECT id FROM preview_sessions
                    WHERE id=${id} AND generation=${generation}
                      AND supervisor_identity_digest=${digestIdentity(supervisorIdentity)}
                      AND phase IN ('pending','starting') AND ended_at IS NULL
                      AND lease_deadline > ${time}
                      AND supervisor_lease_until > ${time}`;
              if (currentSupervisor.length !== 1)
                return yield* Effect.fail(sessionError("stale-supervisor-or-expired"));
              yield* sql`INSERT OR IGNORE INTO preview_session_allowed_work (session_id, kind, value)
                  SELECT id, 'endpoint', ${value} FROM preview_sessions
                  WHERE id=${id} AND generation=${generation}
                    AND supervisor_identity_digest=${digestIdentity(supervisorIdentity)}
                    AND phase IN ('pending','starting') AND ended_at IS NULL
                    AND lease_deadline > ${time}
                    AND supervisor_lease_until > ${time}`;
              const authorized =
                yield* sql`SELECT value FROM preview_session_allowed_work WHERE session_id=${id} AND kind='endpoint' AND value=${value}`;
              if (authorized.length !== 1)
                return yield* Effect.fail(sessionError("stale-supervisor-or-expired"));
              return session;
            }),
          );
        }),
      stop: stopByOwner,
      stopSupervised: (id, supervisorIdentity, generation) =>
        Effect.gen(function* () {
          const current = yield* valid(id, undefined, generation, true);
          if (current.endedAt !== null) return yield* Effect.fail(sessionError("session-ended"));
          const time = now();
          const rows = yield* sql`UPDATE preview_sessions
            SET phase='ended', supervisor_lease_until=0, ended_at=${time}
            WHERE id=${id} AND supervisor_identity_digest=${digestIdentity(supervisorIdentity)}
              AND generation=${generation} AND ended_at IS NULL RETURNING *`;
          if (rows.length === 0) return yield* Effect.fail(sessionError("stale-supervisor"));
          yield* fenceSession(id);

          return yield* decodeRow(rows[0]);
        }),
      admit: (id, generation) =>
        sessionTransaction(id, generation, () =>
          Effect.gen(function* () {
            const time = now();
            const rows =
              yield* sql`UPDATE preview_sessions SET unsettled=unsettled+1 WHERE id=${id} AND generation=${generation} AND phase='active' AND ended_at IS NULL AND lease_deadline > ${time} RETURNING *`;
            if (rows.length === 0)
              return yield* Effect.fail(sessionError("session-not-active-or-expired"));
            yield* sql`INSERT INTO preview_session_admissions (session_id, generation, outstanding) VALUES (${id}, ${generation}, 1) ON CONFLICT(session_id, generation) DO UPDATE SET outstanding=outstanding+1`;

            return yield* decodeRow(rows[0]);
          }),
        ),
      authorizeCredential: (id, generation, role) =>
        authorizeSelectedCredential(id, generation, role),
      authorizeCredentialIssue: (id, generation, role) =>
        sessionTransaction(id, generation, (session) =>
          Effect.gen(function* () {
            if (session.manifests[role] === undefined)
              return yield* Effect.fail(sessionError("role-not-selected"));
            const time = now();
            const registered =
              yield* sql`SELECT 1 FROM preview_session_workload_identities WHERE session_id=${id} AND generation=${generation} AND role=${role}`;
            if (registered.length > 0)
              return yield* Effect.fail(sessionError("workload-identity-already-bound"));
            yield* claims.retireUnstarted(id, generation, role, time);
            const open =
              yield* sql`SELECT 1 FROM preview_credential_creation_receipts WHERE session_id=${id} AND generation=${generation} AND role=${role} AND state NOT IN ('committed','reconciled') LIMIT 1`;
            if (open.length)
              return yield* Effect.fail(sessionError("workload-identity-issuance-in-progress"));
            const reservationId = randomBytes(32).toString("base64url");
            const reserved =
              yield* sql`INSERT INTO preview_session_credential_issuances (session_id, generation, role, reservation_id, expires_at) VALUES (${id}, ${generation}, ${role}, ${reservationId}, ${time + previewCredentialIssueReservationMs}) ON CONFLICT(session_id, generation, role) DO UPDATE SET reservation_id=excluded.reservation_id, expires_at=excluded.expires_at WHERE preview_session_credential_issuances.expires_at <= ${time} RETURNING reservation_id`;
            if (reserved.length !== 1)
              return yield* Effect.fail(sessionError("workload-identity-issuance-in-progress"));
            return { session, reservationId };
          }),
        ),
      releaseCredentialIssue: ({ id, generation, role, reservationId }) =>
        sql`DELETE FROM preview_session_credential_issuances WHERE session_id=${id} AND generation=${generation} AND role=${role} AND reservation_id=${reservationId} AND NOT EXISTS(SELECT 1 FROM preview_credential_creation_receipts WHERE reservation_id=${reservationId} AND state NOT IN ('committed','reconciled'))`.pipe(
          Effect.asVoid,
        ),
      registerCredentialIdentity: (input) => {
        const {
          id,
          generation,
          role,
          reservationId,
          credentialName,
          serviceAccount,
          oauthClientId,
          credentialFile,
        } = input;
        return Effect.andThen(
          claims.standalone,
          sessionTransaction(id, generation, (session) =>
            Effect.gen(function* () {
              if (session.manifests[role] === undefined)
                return yield* Effect.fail(sessionError("role-not-selected"));
              yield* claims.commit(input);
              const reservations =
                yield* sql`SELECT reservation_id FROM preview_session_credential_issuances WHERE session_id=${id} AND generation=${generation} AND role=${role} AND reservation_id=${reservationId} AND expires_at > ${now()}`;
              if (reservations.length !== 1)
                return yield* Effect.fail(sessionError("workload-identity-issuance-not-reserved"));
              const existing =
                yield* sql`SELECT credential_name, service_account, oauth_client_id, credential_file FROM preview_session_workload_identities WHERE session_id=${id} AND generation=${generation} AND role=${role}`;
              if (existing.length > 0) {
                const row = yield* Effect.try({
                  try: () =>
                    Schema.decodeUnknownSync(workloadCredentialIdentityRowSchema)(existing[0]),
                  catch: () => sessionError("invalid-workload-identity-row"),
                });
                if (
                  row.credential_name !== credentialName ||
                  row.service_account !== serviceAccount ||
                  row.oauth_client_id !== oauthClientId ||
                  row.credential_file !== credentialFile
                )
                  return yield* Effect.fail(sessionError("workload-identity-already-bound"));
                yield* sql`DELETE FROM preview_session_credential_issuances WHERE session_id=${id} AND generation=${generation} AND role=${role} AND reservation_id=${reservationId}`;
                return;
              }
              yield* sql`INSERT INTO preview_session_workload_identities (session_id, generation, role, credential_name, service_account, oauth_client_id, credential_file) VALUES (${id}, ${generation}, ${role}, ${credentialName}, ${serviceAccount}, ${oauthClientId}, ${credentialFile})`;
              yield* sql`DELETE FROM preview_session_credential_issuances WHERE session_id=${id} AND generation=${generation} AND role=${role} AND reservation_id=${reservationId}`;
            }),
          ),
        );
      },
      authorizeWorkload: (id, generation, role, oauthClientId) =>
        Effect.gen(function* () {
          const snapshot = yield* validSnapshot(id, undefined, generation);
          const session = snapshot.session;
          yield* checkLeaseTime(snapshot);
          if (session.phase !== "active")
            return yield* Effect.fail(sessionError("session-not-active-or-expired"));
          const rows =
            yield* sql`SELECT oauth_client_id FROM preview_session_workload_identities WHERE session_id=${id} AND generation=${generation} AND role=${role}`;
          if (
            session.manifests[role] === undefined ||
            rows.length !== 1 ||
            rows[0]?.oauth_client_id !== oauthClientId
          )
            return yield* Effect.fail(sessionError("workload-identity-mismatch"));
          return session;
        }),
      isPreviewOAuthClient: (oauthClientId) =>
        Effect.map(
          sql`SELECT oauth_client_id FROM preview_session_workload_identities WHERE oauth_client_id=${oauthClientId} LIMIT 1`,
          (rows) => rows.length > 0,
        ),
      admitWorkload: (input) =>
        activeTransaction(input, (session) =>
          Effect.gen(function* () {
            yield* requireWorkloadIdentity(input);
            yield* requireAllowedWork(input, session);
            yield* reserveWorkloadAdmission(input, now());
            const operation = yield* classifyWorkload(input, session);
            const route = operation === "direct" ? "direct" : "shared";
            const mode = operation === "observe" ? "read" : "write";
            // Resolve implicit observations after taking the session writer lock.
            const continuationId =
              operation === "observe" && input.continuationId === null
                ? (yield* findRoot(input, "shared")).admissionId
                : input.continuationId;
            yield* requireOriginalContinuation({ ...input, continuationId }, route);
            const admissionId = randomBytes(32).toString("base64url");
            yield* sql`INSERT INTO preview_session_work_items (
              admission_id, session_id, generation, role, oauth_client_id, group_id, invocation_id,
              continuation_id, endpoint, target, admission_route, target_kind, target_mode
            ) VALUES (
              ${admissionId}, ${input.sessionId}, ${input.generation}, ${input.role}, ${input.oauthClientId},
              ${input.groupId}, ${input.invocationId}, ${continuationId}, ${input.endpoint}, ${input.target},
              ${route}, ${route === "shared" ? "logical" : "unknown"}, ${mode}
            )`;
            return yield* Schema.decodeUnknownEffect(PreviewWorkloadAdmissionSchema)({
              ...input,
              continuationId,
              admissionId,
            }).pipe(Effect.mapError(() => sessionError("invalid-work-admission")));
          }),
        ),
      findWorkloadAdmission: (input) =>
        activeTransaction(input, (session) =>
          Effect.gen(function* () {
            const admissionInput = { ...input, continuationId: null };
            yield* requireWorkloadIdentity(admissionInput);
            yield* requireAllowedWork(admissionInput, session);
            if (yield* hasPhysicalWorkTarget(sql, input.target))
              return yield* Effect.fail(sessionError("physical-target-reservation-required"));
            return yield* findRoot(input);
          }),
        ),
      settleWorkload: (admission) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const settled =
              yield* sql`UPDATE preview_session_work_items SET settled_at=${now()} WHERE admission_id=${admission.admissionId} AND session_id=${admission.sessionId} AND generation=${admission.generation} AND role=${admission.role} AND oauth_client_id=${admission.oauthClientId} AND group_id=${admission.groupId} AND invocation_id=${admission.invocationId} AND continuation_id IS ${admission.continuationId} AND endpoint=${admission.endpoint} AND target=${admission.target} AND target_reserved=0 AND target_kind IN ('unknown','logical') AND settled_at IS NULL RETURNING session_id`;
            if (settled.length !== 1)
              return yield* Effect.fail(sessionError("settlement-authority-mismatch"));
            const decremented =
              yield* sql`UPDATE preview_sessions SET unsettled=unsettled-1 WHERE id=${admission.sessionId} AND unsettled > 0 RETURNING id`;
            if (decremented.length !== 1)
              return yield* Effect.fail(sessionError("settlement-count-invariant-failed"));
          }),
        ),
      authorizeCredentialRemoval: ({ id, generation, role, oauthClientId, serviceAccount }) =>
        Effect.gen(function* () {
          const session = yield* valid(id, undefined, undefined, true);
          if (session.endedAt === null || session.unsettled !== 0)
            return yield* Effect.fail(
              sessionError("credential-removal-requires-ended-settled-session"),
            );
          const rows =
            yield* sql`SELECT oauth_client_id, service_account FROM preview_session_workload_identities WHERE session_id=${id} AND generation=${generation} AND role=${role}`;
          if (
            rows.length !== 1 ||
            rows[0]?.oauth_client_id !== oauthClientId ||
            rows[0]?.service_account !== serviceAccount
          )
            return yield* Effect.fail(sessionError("workload-identity-mismatch"));
        }),
      isCredentialIdentityRegistered: (id, generation, role) =>
        Effect.map(
          sql`SELECT 1 FROM preview_session_workload_identities WHERE session_id=${id} AND generation=${generation} AND role=${role}`,
          (rows) => rows.length > 0,
        ),
      removeCredentialIdentity: ({ id, generation, role, oauthClientId, serviceAccount }) =>
        sql.withTransaction(
          Effect.gen(function* () {
            const ended =
              yield* sql`SELECT id FROM preview_sessions WHERE id=${id} AND ended_at IS NOT NULL AND unsettled=0`;
            if (ended.length === 0)
              return yield* Effect.fail(
                sessionError("credential-removal-requires-ended-settled-session"),
              );
            const rows =
              yield* sql`DELETE FROM preview_session_workload_identities WHERE session_id=${id} AND generation=${generation} AND role=${role} AND oauth_client_id=${oauthClientId} AND service_account=${serviceAccount} RETURNING session_id`;
            if (rows.length !== 1)
              return yield* Effect.fail(sessionError("workload-identity-mismatch"));
          }),
        ),
      settle: (id, generation) =>
        sql.withTransaction(
          Effect.gen(function* () {
            // Accepted work can settle after closure so the session's outstanding count can drain.
            const admitted =
              yield* sql`UPDATE preview_session_admissions SET outstanding=outstanding-1 WHERE session_id=${id} AND generation=${generation} AND outstanding > 0 RETURNING session_id`;
            if (admitted.length === 0)
              return yield* Effect.fail(sessionError("no-settlement-authority"));
            yield* sql`UPDATE preview_sessions SET unsettled=unsettled-1 WHERE id=${id} AND unsettled > 0`;
          }),
        ),
    };
    const authorizeRunnerSourceActivation = (request: typeof sourceInput.Type) =>
      Effect.gen(function* () {
        // Never return authorization derived from uncommitted registration or revision changes.
        if (Option.isSome(yield* Effect.serviceOption(sql.transactionService)))
          return yield* Effect.fail(sessionError("runner-source-transaction-uncommitted"));
        const input = yield* Schema.decodeUnknownEffect(sourceInput)(request, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(() => sessionError("runner-source-invalid")));
        return yield* sessionTransaction(input.sessionId, input.generation, (session) =>
          checkSourceBinding(sql, session, input),
        );
      });
    return { api, authorizeRunnerSourceActivation };
  });

export const makePreviewSessionController = (now: () => number) =>
  Effect.map(makeRunnerSourceController(now), ({ api }) => api);

export const PreviewSessionControllerLive = (now: () => number) =>
  Layer.effect(PreviewSessionController, makePreviewSessionController(now));

/** Promise adapter for sheet-auth's per-exchange and per-resource authorization port. */
export const makePreviewSessionAuthority = (
  controller: PreviewSessionControllerApi,
): {
  readonly requiresBinding: (oauthClientId: string) => Promise<boolean>;
  readonly authorize: (input: {
    readonly binding: {
      readonly sessionId: string;
      readonly generation: number;
      readonly role: string;
    };
    readonly clientId: string | undefined;
  }) => Promise<boolean>;
} => ({
  requiresBinding: async (oauthClientId) => {
    try {
      return await Effect.runPromise(
        dispatchPreviewSessionProtocol(controller, {
          _tag: "ClientRequiresPreviewBinding",
          oauthClientId,
        }).pipe(
          Effect.map(
            (response) => response._tag === "PreviewClientBindingRequired" && response.required,
          ),
        ),
      );
    } catch {
      return true;
    }
  },
  authorize: async ({ binding, clientId }) => {
    const role = connectedPreviewRoles.find((candidate) => candidate === binding.role);
    if (!clientId || !role) return false;
    try {
      const response = await Effect.runPromise(
        dispatchPreviewSessionProtocol(controller, {
          _tag: "AuthorizeWorkload",
          id: binding.sessionId,
          generation: binding.generation,
          role,
          oauthClientId: clientId,
        }),
      );
      return response._tag === "WorkloadAuthorized";
    } catch {
      return false;
    }
  },
});

export const PreviewSessionRuntimeLive = Layer.effect(
  PreviewSessionRuntime,
  Effect.map(
    PreviewSessionController,
    (controller): PreviewSessionRuntimeApi => ({
      admit: controller.admit,
      settle: controller.settle,
      authorizeCredential: controller.authorizeCredential,
      admitWorkload: controller.admitWorkload,
      settleWorkload: controller.settleWorkload,
    }),
  ),
);

type PreviewSessionLeaseHeartbeatOutcome = "renewed" | "ended" | "fenced" | "failed";

const permanentlyFencedHeartbeatReasons: Readonly<Record<string, true>> = {
  "stale-supervisor": true,
  "identity-mismatch": true,
  "lease-expired-or-fenced": true,
};

const hasPermanentFenceReason = Predicate.and(
  Predicate.isTagged("PreviewSessionError"),
  Predicate.hasProperty("reason"),
);

const isPermanentlyFencedHeartbeat = (cause: Cause.Cause<ControllerError>) =>
  Option.match(Cause.findErrorOption(cause), {
    onNone: () => false,
    onSome: (error) =>
      hasPermanentFenceReason(error) &&
      Predicate.isString(error.reason) &&
      permanentlyFencedHeartbeatReasons[error.reason] === true,
  });

const attemptPreviewSessionLeaseHeartbeat = (
  controller: PreviewSessionControllerApi,
  id: string,
  supervisorIdentity: string,
  generation: number,
): Effect.Effect<PreviewSessionLeaseHeartbeatOutcome, ControllerError> =>
  Effect.gen(function* () {
    const heartbeat = yield* Effect.exit(controller.heartbeat(id, supervisorIdentity, generation));
    if (Exit.isSuccess(heartbeat)) return "renewed" as const;
    if (Cause.hasInterruptsOnly(heartbeat.cause)) return yield* Effect.failCause(heartbeat.cause);
    const permanentlyFenced = isPermanentlyFencedHeartbeat(heartbeat.cause);
    const current = yield* Effect.exit(
      controller.status(id).pipe(Effect.timeoutOption(Duration.millis(previewSessionHeartbeatMs))),
    );
    if (Exit.isFailure(current) && Cause.hasInterruptsOnly(current.cause))
      return yield* Effect.failCause(current.cause);
    if (
      Exit.isSuccess(current) &&
      Option.isSome(current.value) &&
      current.value.value.endedAt !== null
    )
      return "ended";
    return permanentlyFenced ? "fenced" : "failed";
  });

/** Supervisor loop. Fiber interruption cancels its future renewals. */
export const supervisePreviewSessionLease = (
  id: string,
  supervisorIdentity: string,
  generation: number,
) =>
  Effect.gen(function* () {
    const controller = yield* PreviewSessionController;
    let consecutiveHeartbeatFailures = 0;
    while (true) {
      const heartbeat = yield* attemptPreviewSessionLeaseHeartbeat(
        controller,
        id,
        supervisorIdentity,
        generation,
      );
      if (heartbeat === "ended" || heartbeat === "fenced") return;
      if (heartbeat === "failed") {
        consecutiveHeartbeatFailures += 1;
        if (consecutiveHeartbeatFailures >= previewSessionHeartbeatFailureLimit)
          return yield* Effect.fail(
            new PreviewSessionError({ reason: "lease-heartbeat-unconfirmed" }),
          );
      } else {
        consecutiveHeartbeatFailures = 0;
      }
      yield* Effect.sleep(Duration.millis(previewSessionHeartbeatMs));
    }
  });
