import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Fiber } from "effect";
import { digestIdentity } from "./preview-sessions";
import { bindStockRoles } from "./stock-role-assignments";

const attempt = {
  sessionId: "session-123",
  generation: 3,
  attemptId: "attempt",
  sourceRevision: "revision",
  checkout: "/work/tree",
};
const ownerIdentity = "synthetic-owner";
const common = {
  sessionId: attempt.sessionId,
  generation: 3,
  credentialName: "workload-identity",
  audience: "sheet-workflows",
  issuedAt: 1000,
  expiresAt: 601000,
  expirationSeconds: 600,
};
const mountPath = "/var/run/tiara-preview/session-123/3/sheet-workflows-runner";
const pair = {
  attempt,
  ownerIdentityDigest: digestIdentity(ownerIdentity),
  api: {
    ...common,
    role: "sheet-workflows-api",
    kind: "host-token-request",
    serviceAccount: "fixture/api",
    oauthClientId: "api-client",
    credentialFile: "/managed/session-123/3/sheet-workflows-api/workload-identity.token",
  },
  runner: {
    ...common,
    role: "sheet-workflows-runner",
    kind: "projected",
    serviceAccount: "tiara-owned-preview-runners/runner",
    oauthClientId: "runner-client",
    credentialFile: mountPath + "/token",
    projectedVolume: {
      name: "preview-session--sheet-workflows-runner",
      mountPath,
      tokenPath: "token",
      audience: "sheet-workflows",
      expirationSeconds: 600,
    },
  },
};
type Input = Parameters<typeof bindStockRoles>[0];
const fixture = () => {
  const events: string[] = [];
  const state = { time: 1000, value: structuredClone(pair) };
  const input: Input = {
    attempt: { ...attempt },
    ownerIdentity,
    checkout: attempt.checkout,
    now: () => state.time,
    readCurrent: (actual, digest) =>
      Effect.sync(() => {
        events.push("read");
        expect(actual).toEqual(attempt);
        expect(digest === pair.ownerIdentityDigest).toBe(true);
        return state.value;
      }),
    bindOwnedRolePair: (binding) =>
      Effect.sync(() => {
        events.push(binding.verifyOnly ? "verify" : "bind");
        expect(binding.attempt).toEqual(attempt);
        expect(binding.ownerIdentity === ownerIdentity).toBe(true);
        expect(binding.api).toEqual(pair.api);
        expect(binding.runner).toEqual(pair.runner);
        Object.assign(binding.runner.projectedVolume ?? {}, { tokenPath: "mutated" });
      }),
  };
  return { input, state, events };
};
it.effect("pins the exact attempt and repeats both observations without sharing references", () =>
  Effect.gen(function* () {
    const f = fixture();
    const operation = bindStockRoles(f.input);
    Object.assign(f.input.attempt, { generation: 4 });
    Object.assign(f.input, {
      checkout: "other",
      ownerIdentity: "other",
      bindOwnedRolePair: () => Effect.die("replacement"),
    });
    yield* operation;
    expect(f.events).toEqual(["read", "bind", "read", "verify"]);
    expect(f.state.value).toEqual(pair);
  }),
);
const rejected = (value: unknown) =>
  Effect.gen(function* () {
    const f = fixture();
    const result = yield* Effect.flip(
      bindStockRoles({ ...f.input, readCurrent: () => Effect.succeed(value) }),
    );
    expect(result.reason).toBe("assignment-unproved");
    expect(f.events).toEqual([]);
  });
it.effect("requires trusted dependencies, owner and each attempt field before binding", () =>
  Effect.gen(function* () {
    const { input, events } = fixture();
    const { readCurrent: _read, ...noSource } = input;
    const { bindOwnedRolePair: _bind, ...noBinding } = input;
    for (const invalid of [
      noSource,
      noBinding,
      { ...input, ownerIdentity: " " },
      { ...input, checkout: "/other" },
    ])
      expect(yield* Effect.isFailure(bindStockRoles(invalid))).toBe(true);
    expect(events).toEqual([]);
    yield* rejected(null);
    yield* rejected({ ...pair, ownerIdentityDigest: digestIdentity("other") });
    for (const patch of [
      { sessionId: "other" },
      { generation: 4 },
      { attemptId: "other" },
      { checkout: "/other" },
      { sourceRevision: "new" },
    ])
      yield* rejected({ ...pair, attempt: { ...attempt, ...patch } });
  }),
);
it.effect("checks each grant and exact generation-specific host and volume metadata", () =>
  Effect.gen(function* () {
    for (const side of ["api", "runner"] as const) {
      const other = side === "api" ? pair.runner : pair.api;
      for (const patch of [
        { sessionId: "other" },
        { generation: 4 },
        { credentialName: "other" },
        { role: other.role },
        { kind: other.kind },
        { audience: "other" },
        { serviceAccount: other.serviceAccount },
        { oauthClientId: other.oauthClientId },
        { credentialFile: other.credentialFile },
        { oauthClientId: " " },
        { serviceAccount: "invalid" },
        { issuedAt: 0 },
        { issuedAt: 1001 },
        { issuedAt: 0.5 },
        { expiresAt: 1000 },
        { expiresAt: 601001 },
        { expiresAt: Infinity },
        { expirationSeconds: 599 },
      ]) {
        yield* rejected({ ...pair, [side]: { ...pair[side], ...patch } });
      }
    }
    for (const path of [
      "relative" + pair.api.credentialFile,
      "/x/.." + pair.api.credentialFile,
      "/x/" + pair.api.credentialFile,
      "/x\0" + pair.api.credentialFile,
      pair.api.credentialFile.replace("/3/", "/2/"),
    ])
      yield* rejected({ ...pair, api: { ...pair.api, credentialFile: path } });
    yield* rejected({
      ...pair,
      api: { ...pair.api, projectedVolume: pair.runner.projectedVolume },
    });
    for (const patch of [
      { name: "other" },
      { tokenPath: "other" },
      { audience: "other" },
      { expirationSeconds: 1 },
      { mountPath: "/other" },
    ])
      yield* rejected({
        ...pair,
        runner: { ...pair.runner, projectedVolume: { ...pair.runner.projectedVolume, ...patch } },
      });
    const legacy = mountPath.replace("/3/", "/");
    yield* rejected({
      ...pair,
      runner: {
        ...pair.runner,
        credentialFile: legacy + "/token",
        projectedVolume: { ...pair.runner.projectedVolume, mountPath: legacy },
      },
    });
  }),
);
const sequence = ["read", "bind", "read", "verify"];
const paused = (step: number) =>
  Effect.gen(function* () {
    const f = fixture();
    const entered = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const wait = () =>
      Effect.suspend(() =>
        f.events.length === step
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(resume)))
          : Effect.void,
      );
    const { readCurrent, bindOwnedRolePair } = f.input;
    if (!readCurrent || !bindOwnedRolePair) return yield* Effect.die("missing fixture");
    const fiber = yield* Effect.forkChild(
      bindStockRoles({
        ...f.input,
        readCurrent: (a, d) => readCurrent(a, d).pipe(Effect.tap(wait)),
        bindOwnedRolePair: (b) => bindOwnedRolePair(b).pipe(Effect.tap(wait)),
      }),
    );
    yield* Deferred.await(entered);
    return { ...f, fiber, resume };
  });
it.effect("samples expiry after every wait including verification", () =>
  Effect.gen(function* () {
    for (const step of [1, 2, 3, 4]) {
      const f = yield* paused(step);
      f.state.time = 601000;
      yield* Deferred.succeed(f.resume, undefined);
      expect((yield* Fiber.await(f.fiber))._tag).toBe("Failure");
      expect(f.events).toEqual(sequence.slice(0, step));
    }
  }),
);
it.effect("rejects coherent rotation of either shared grant after binding", () =>
  Effect.gen(function* () {
    for (const role of ["api", "runner"] as const) {
      const f = yield* paused(2);
      f.state.value[role].oauthClientId = "new-client";
      yield* Deferred.succeed(f.resume, undefined);
      expect((yield* Fiber.await(f.fiber))._tag).toBe("Failure");
      expect(f.events).toEqual(sequence.slice(0, 3));
    }
  }),
);
it.effect("never replays lost binding replies and preserves interruption", () =>
  Effect.gen(function* () {
    for (const step of [1, 2, 3, 4]) {
      const f = yield* paused(step);
      yield* Fiber.interrupt(f.fiber);
      const exit = yield* Fiber.await(f.fiber);
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(f.events).toEqual(sequence.slice(0, step));
    }
    for (const lost of [false, true]) {
      const f = fixture();
      const error = yield* Effect.flip(
        bindStockRoles({
          ...f.input,
          bindOwnedRolePair: (b) => {
            f.events.push(b.verifyOnly ? "verify" : "bind");
            return b.verifyOnly === lost ? Effect.fail(new Error(ownerIdentity)) : Effect.void;
          },
        }),
      );
      expect(error.reason).toBe("binding-unconfirmed");
      expect(Cause.pretty(Cause.fail(error))).not.toContain(ownerIdentity);
      expect(f.events).toEqual(sequence.slice(0, lost ? 4 : 2));
    }
  }),
);

it.effect("retains uncertainty when the second read fails or the clock regresses", () =>
  Effect.gen(function* () {
    for (const step of [1, 2]) {
      const f = fixture();
      let reads = 0;
      const failure = yield* Effect.flip(
        bindStockRoles({
          ...f.input,
          readCurrent: () =>
            ++reads === step ? Effect.fail(new Error(ownerIdentity)) : Effect.succeed(pair),
        }),
      );
      expect(failure.reason).toBe(step === 1 ? "assignment-unproved" : "binding-unconfirmed");
      expect(f.events).toEqual(step === 1 ? [] : ["bind"]);
      expect(Cause.pretty(Cause.fail(failure))).not.toContain(ownerIdentity);
    }
    const f = fixture();
    const times = [2000, 1999];
    const failure = yield* Effect.flip(
      bindStockRoles({ ...f.input, now: () => times.shift() ?? 2000 }),
    );
    expect(failure.reason).toBe("binding-unconfirmed");
    expect(f.events).toEqual(["read", "bind"]);
  }),
);
