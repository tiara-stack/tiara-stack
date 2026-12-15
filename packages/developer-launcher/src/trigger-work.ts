import { Schema } from "effect";

const Identifier = Schema.NonEmptyString.check(Schema.isTrimmed());
const identified = Schema.is(Identifier);

const triggerPair = Schema.Struct({
  api: Identifier,
  runner: Identifier,
});
type Pair = typeof triggerPair.Type;
const Work = Schema.Struct({
  sessionId: Identifier,
  generation: Schema.Int.check(Schema.isGreaterThan(0)),
  workId: Identifier,
  name: Schema.Literal("autoCheckin"),
  owner: Identifier,
  targets: Schema.NonEmptyArray(Identifier),
  role: Schema.Literals(["sheet-workflows-api", "sheet-workflows-runner"]),
  oauthClientId: Identifier,
});
const validWork = Schema.is(Work);
const validPair = Schema.is(triggerPair);

// Only the controller can supply the pair, from registrations inside its writer.
// A lost acknowledgement consumes the authorization just like a delivered one.
export const nextTriggerAdmission = (
  input: unknown,
  pair: Pair,
  prior: Record<string, unknown> | undefined,
) => {
  if (
    !validWork(input) ||
    !validPair(pair) ||
    input.owner !== input.sessionId ||
    pair.api === pair.runner ||
    new Set(input.targets).size !== input.targets.length
  )
    return;
  if (input.role === "sheet-workflows-api") {
    return prior === undefined && input.oauthClientId === pair.api ? "enqueue" : undefined;
  }
  if (input.role !== "sheet-workflows-runner" || input.oauthClientId !== pair.runner || !prior)
    return;
  const expected = {
    session_id: input.sessionId,
    generation: input.generation,
    work_id: input.workId,
    trigger_name: input.name,
    owner: input.owner,
    targets: JSON.stringify(input.targets),
    state: "active",
    unsettled_counted: 1,
    admitting_role: "sheet-workflows-api",
    admitting_oauth_client_id: pair.api,
    runner_client: pair.runner,
    runner_claimed: 0,
  };
  return Object.entries(expected).every(([key, value]) => prior[key] === value)
    ? "claim"
    : undefined;
};

const transitionStates = Schema.is(Schema.Literals(["active", "quarantined", "settled"]));

// This identifies the principal to compare, never permission to settle.
export const triggerSettlementPrincipal = (row: Record<string, unknown>) => {
  if (
    !identified(row.session_id) ||
    row.owner !== row.session_id ||
    !transitionStates(row.state) ||
    !identified(row.admitting_oauth_client_id)
  )
    return;
  // Unversioned runner admissions retain their original settlement path.
  if (row.runner_client === null)
    return row.admitting_role === "sheet-workflows-runner"
      ? row.admitting_oauth_client_id
      : undefined;
  return identified(row.runner_client) &&
    row.runner_claimed === 1 &&
    row.admitting_role === "sheet-workflows-api" &&
    row.runner_client !== row.admitting_oauth_client_id
    ? row.runner_client
    : undefined;
};

// A match identifies a caller only. The controller must still fence the
// generation and verify the durable owner and locks in its transaction.
const transitionCaller = Schema.is(
  Schema.Struct({
    sessionId: Identifier,
    generation: Schema.Int.check(Schema.isGreaterThan(0)),
    workId: Identifier,
    role: Schema.Literal("sheet-workflows-runner"),
    oauthClientId: Identifier,
  }),
);

export const triggerWorkTransitionIdentityMatches = (
  row: Record<string, unknown> | undefined,
  input: unknown,
) =>
  row !== undefined &&
  transitionCaller(input) &&
  row.work_id === input.workId &&
  row.session_id === input.sessionId &&
  row.generation === input.generation &&
  triggerSettlementPrincipal(row) === input.oauthClientId;
