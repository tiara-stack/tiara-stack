import { expect, it } from "@effect/vitest";
import {
  nextTriggerAdmission,
  triggerSettlementPrincipal,
  triggerWorkTransitionIdentityMatches,
} from "./trigger-work";

const pair = { api: "client-a", runner: "client-b" };
const api = {
  sessionId: "s",
  generation: 1,
  name: "autoCheckin",
  targets: ["sheet"],
  workId: "execution",
  owner: "s",
  role: "sheet-workflows-api",
  oauthClientId: pair.api,
};
const runner = { ...api, role: "sheet-workflows-runner", oauthClientId: pair.runner };
// Pure state-machine inputs only. No controller, authority, or database is seeded.
const dispatched = {
  session_id: "s",
  generation: 1,
  trigger_name: "autoCheckin",
  targets: '["sheet"]',
  work_id: "execution",
  owner: "s",
  state: "active",
  unsettled_counted: 1,
  admitting_role: api.role,
  admitting_oauth_client_id: pair.api,
  runner_client: pair.runner,
  runner_claimed: 0,
};
it("selects one enqueue and one distinct runner claim and rejects lost-reply replay", () => {
  expect(nextTriggerAdmission(api, pair, undefined)).toBe("enqueue");
  expect(nextTriggerAdmission(runner, pair, undefined)).toBeUndefined();
  expect(nextTriggerAdmission(api, pair, dispatched)).toBeUndefined();
  expect(triggerSettlementPrincipal(dispatched)).toBeUndefined();
  expect(nextTriggerAdmission(runner, pair, dispatched)).toBe("claim");
  const claimed = { ...dispatched, runner_claimed: 1 };
  expect(nextTriggerAdmission(runner, pair, claimed)).toBeUndefined();
  expect(nextTriggerAdmission(api, pair, claimed)).toBeUndefined();
  expect(triggerSettlementPrincipal(claimed)).toBe(pair.runner);
  expect(triggerSettlementPrincipal({ ...claimed, state: "quarantined" })).toBe(pair.runner);
  expect(nextTriggerAdmission(runner, pair, { ...claimed, state: "settled" })).toBeUndefined();
});
it("refuses mismatched or uncertain split trigger admissions", () => {
  for (const change of [
    { session_id: "b" },
    { generation: 2 },
    { trigger_name: "autoRoleCleanup" },
    { owner: "b" },
    { work_id: "b" },
    { targets: '["b"]' },
    { admitting_role: runner.role },
    { admitting_oauth_client_id: "changed" },
    { runner_client: null },
    { unsettled_counted: 0 },
    { state: "quarantined" },
    { state: "settled" },
  ]) {
    expect(nextTriggerAdmission(runner, pair, { ...dispatched, ...change })).toBeUndefined();
  }
  expect(
    nextTriggerAdmission({ ...runner, oauthClientId: pair.api }, pair, dispatched),
  ).toBeUndefined();
  expect(
    nextTriggerAdmission(api, { api: "client-a", runner: "client-a" }, undefined),
  ).toBeUndefined();
  expect(
    nextTriggerAdmission({ ...api, name: "autoRoleCleanup" }, pair, undefined),
  ).toBeUndefined();
  expect(nextTriggerAdmission(runner, { ...pair, api: "rotated" }, dispatched)).toBeUndefined();
  expect(triggerSettlementPrincipal({ ...dispatched, runner_client: null })).toBeUndefined();
});

it("keeps legacy API uncertainty distinct from exact legacy runner settlement", () => {
  const legacy = { ...dispatched, runner_client: null, runner_claimed: 0 };
  const original = {
    ...legacy,
    admitting_role: runner.role,
    admitting_oauth_client_id: runner.oauthClientId,
  };
  for (const state of ["active", "quarantined", "settled"]) {
    expect(triggerSettlementPrincipal({ ...original, state })).toBe(runner.oauthClientId);
    expect(triggerSettlementPrincipal({ ...legacy, state })).toBeUndefined();
    expect(nextTriggerAdmission(runner, pair, { ...legacy, state })).toBeUndefined();
  }
  const claimed = { ...dispatched, runner_claimed: 1 };
  expect(triggerSettlementPrincipal(claimed)).not.toBe(api.oauthClientId);
  expect(triggerSettlementPrincipal(claimed)).not.toBe("old-runner");
  expect(nextTriggerAdmission(api, pair, { ...claimed, state: "settled" })).toBeUndefined();
  expect(
    nextTriggerAdmission({ ...runner, oauthClientId: "old-runner" }, pair, dispatched),
  ).toBeUndefined();
  expect(nextTriggerAdmission({ ...runner, workId: "other" }, pair, dispatched)).toBeUndefined();
});

it("rejects missing owners and malformed work before selecting either role", () => {
  for (const change of [
    { owner: "" },
    { sessionId: "", owner: "" },
    { workId: " " },
    { generation: 0 },
    { generation: 1.5 },
    { targets: [] },
    { targets: ["sheet", "sheet"] },
    { targets: [" "] },
    { role: "other" },
    { oauthClientId: "changed" },
  ]) {
    expect(nextTriggerAdmission({ ...api, ...change }, pair, undefined)).toBeUndefined();
  }
  expect(nextTriggerAdmission(api, { ...pair, runner: "" }, undefined)).toBeUndefined();
  expect(nextTriggerAdmission({ ...runner, generation: 2 }, pair, dispatched)).toBeUndefined();
  expect(
    nextTriggerAdmission({ ...runner, targets: ["sheet", "extra"] }, pair, dispatched),
  ).toBeUndefined();
});
it("requires the owning session and an identifiable runner for settlement", () => {
  const claimed = { ...dispatched, runner_claimed: 1 };
  for (const change of [
    { owner: null },
    { session_id: "other" },
    { admitting_oauth_client_id: null },
    { runner_client: pair.api },
    { runner_client: "" },
    { runner_client: 42 },
    { state: "unknown" },
  ]) {
    expect(triggerSettlementPrincipal({ ...claimed, ...change })).toBeUndefined();
  }
});

it("matches every target and rejects both roles after an uncertain claim", () => {
  const work = { ...runner, targets: ["a", "b"] };
  const row = { ...dispatched, targets: JSON.stringify(work.targets) };
  expect(nextTriggerAdmission(work, pair, row)).toBe("claim");
  for (const targets of [["a"], ["a", "c"], ["b", "a"]])
    expect(nextTriggerAdmission({ ...work, targets }, pair, row)).toBeUndefined();
  for (const state of ["quarantined", "settled"]) {
    const prior = { ...row, state, runner_claimed: 1 };
    expect(nextTriggerAdmission({ ...api, targets: work.targets }, pair, prior)).toBeUndefined();
    expect(nextTriggerAdmission(work, pair, prior)).toBeUndefined();
    expect(triggerSettlementPrincipal(prior)).toBe(pair.runner);
  }
});

it("binds settlement identity to the exact runner, work, owner and generation", () => {
  const claimed = { ...dispatched, runner_claimed: 1 };
  const legacy = {
    ...dispatched,
    runner_client: null,
    admitting_role: runner.role,
    admitting_oauth_client_id: runner.oauthClientId,
  };
  for (const row of [claimed, legacy]) {
    expect(triggerWorkTransitionIdentityMatches(row, runner)).toBe(true);
    for (const patch of [
      { role: api.role },
      { oauthClientId: api.oauthClientId },
      { sessionId: "other" },
      { workId: "other" },
      { generation: 2 },
    ])
      expect(triggerWorkTransitionIdentityMatches(row, { ...runner, ...patch })).toBe(false);
    expect(triggerWorkTransitionIdentityMatches({ ...row, owner: null }, runner)).toBe(false);
  }
  expect(triggerWorkTransitionIdentityMatches(dispatched, runner)).toBe(false);
  expect(triggerWorkTransitionIdentityMatches(undefined, runner)).toBe(false);
});
