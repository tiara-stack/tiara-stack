import { vi } from "vitest";
import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Fiber, Redacted, Option } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse, FetchHttpClient } from "effect/unstable/http";
import { dispatchRunnerSource, dispatchManagedRunnerSource } from "./runner-source-dispatch";
import { sealStagedSourceSnapshot } from "./staged-source";
const token = Redacted.make("synthetic-private");
const snapshot = sealStagedSourceSnapshot(
  "new",
  ["package.json", "pnpm-lock.yaml"].map((path) => ({
    path,
    contentEncoding: "utf8",
    content: path === "package.json" ? '{"name":"synthetic"}' : "lockfileVersion: '9.0'",
    mode: 420,
  })),
);
const target = {
  identity: { sessionId: "session", generation: 3, role: "ordinary-runner" as const },
  endpoint: "https://runner-session-g3.tiara-owned-preview-runners.svc.cluster.local:34431",
  attemptId: "attempt",
  providerResourceId: "resource",
  providerUid: "service",
  sourceSnapshotDigest: snapshot.completion.filesDigest,
  ownerDigest: "c".repeat(64),
};
const status = {
  requestedRevision: "new",
  activeRevision: "new",
  failure: null,
  unavailableRoles: [],
};
type Deps = Parameters<typeof dispatchRunnerSource>[2];
const fixture = (previousRevision: string | null = null) => {
  const input = {
    target: structuredClone(target),
    snapshot: structuredClone(snapshot),
    validUntil: 20000,
    transition: {
      revision: "new",
      previousRevision,
      runnerArtifactDigest: "sha256:" + "a".repeat(64),
      deployedManifestDigest: "sha256:" + "b".repeat(64),
    },
  };
  const proof = {
    sessionId: "session",
    generation: 3,
    role: "sheet-workflows-runner",
    phase: previousRevision === "old" ? "starting" : "active",
    requestedRevision: "new",
    previousRevision: previousRevision ?? "new",
    runnerArtifactDigest: input.transition.runnerArtifactDigest,
    deployedManifestDigest: input.transition.deployedManifestDigest,
  };
  const state = {
    time: 10000,
    live: true,
    sends: 0,
    reads: 0,
    auth: 0,
    response: () => Response.json(status),
  };
  const deps: Deps = {
    now: () => state.time,
    current: (candidate, t) =>
      state.live && t === token && candidate.ownerDigest === target.ownerDigest,
    observe: () =>
      Effect.sync(() => {
        state.reads++;
        return structuredClone(target);
      }),
    authorize: (request, t) =>
      Effect.sync(() => {
        state.auth++;
        expect(t === token).toBe(true);
        expect(request.revision).toBe("new");
        return proof;
      }),
    http: HttpClient.make((request) =>
      Effect.gen(function* () {
        state.sends++;
        expect(
          Option.getOrThrow(yield* Effect.serviceOption(FetchHttpClient.RequestInit)).redirect,
        ).toBe("manual");
        expect(request.url).toBe(target.endpoint + "/_internal/runner-source/v1/activate");
        expect(request.method).toBe("POST");
        expect(request.headers.authorization === "Bearer synthetic-private").toBe(true);
        if (request.body._tag !== "Uint8Array") return yield* Effect.die("missing body");
        expect(JSON.parse(new TextDecoder().decode(request.body.body))).toEqual({
          identity: target.identity,
          snapshot,
        });
        return HttpClientResponse.fromWeb(request, state.response());
      }),
    ),
  };
  return {
    input,
    proof,
    state,
    deps,
    send: (patch: Partial<Deps> = {}) => dispatchRunnerSource(input, token, { ...deps, ...patch }),
  };
};
it.effect("dispatches one exact initial, retry or replacement snapshot", () =>
  Effect.gen(function* () {
    for (const previous of [null, "new", "old"]) {
      const f = fixture(previous);
      expect(yield* f.send()).toEqual(status);
      expect(f.state).toMatchObject({ auth: 2, reads: 3, sends: 1 });
    }
  }),
);
it.effect("refuses each substituted controller field and changed final authority", () =>
  Effect.gen(function* () {
    for (const key of Object.keys(fixture().proof)) {
      for (const at of [1, 2]) {
        const f = fixture("old");
        const outcome = yield* Effect.isFailure(
          f.send({
            authorize: (r, t) =>
              f.deps
                .authorize(r, t)
                .pipe(
                  Effect.map((value) =>
                    f.state.auth === at ? { ...f.proof, [key]: "foreign" } : value,
                  ),
                ),
          }),
        );
        expect(outcome, key).toBe(true);
        expect(f.state.sends).toBe(0);
      }
    }
    const f = fixture();
    const error = yield* Effect.flip(
      f.send({ authorize: () => Effect.fail(new Error("synthetic-private")) }),
    );
    expect(Cause.pretty(Cause.fail(error))).not.toContain("synthetic-private");
    expect(f.state.sends).toBe(0);
  }),
);
it.effect("rejects rotated owner, identity and endpoint through the last observation", () =>
  Effect.gen(function* () {
    for (const patch of [
      { endpoint: "https://other.invalid" },
      { attemptId: "other" },
      { providerUid: "other" },
      { providerResourceId: "other" },
      { ownerDigest: "a".repeat(64) },
      { identity: { ...target.identity, generation: 4 } },
    ]) {
      const f = fixture();
      expect(
        yield* Effect.isFailure(
          f.send({
            observe: () =>
              f.deps
                .observe()
                .pipe(
                  Effect.map((value) => (f.state.reads === 3 ? { ...value, ...patch } : value)),
                ),
          }),
        ),
      ).toBe(true);
      expect(f.state.sends).toBe(0);
    }
  }),
);
it.effect("pins caller data before waits and refuses a corrupt snapshot or destination", () =>
  Effect.gen(function* () {
    const f = fixture();
    const op = f.send({
      authorize: (r, t) =>
        f.deps.authorize(r, t).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              f.input.target.endpoint = "https://other.invalid";
              Object.assign(f.input.snapshot.files[0] ?? {}, { content: "changed" });
            }),
          ),
        ),
    });
    yield* op;
    expect(f.state.sends).toBe(1);
    for (const corrupt of ["snapshot", "target"]) {
      const bad = fixture();
      if (corrupt === "snapshot")
        Object.assign(bad.input.snapshot.files[0] ?? {}, { content: "wrong" });
      else bad.input.target.endpoint += "@other.invalid";
      expect(yield* Effect.isFailure(bad.send())).toBe(true);
      expect(bad.state.sends).toBe(0);
    }
  }),
);
it.effect("checks expiration and token rotation after encoding and the last wait", () =>
  Effect.gen(function* () {
    for (const [time, live] of [
      [19999, true],
      [20000, true],
      [20001, true],
      [10000, false],
    ] as const) {
      const f = fixture();
      const op = f.send({
        observe: () =>
          f.deps.observe().pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (f.state.reads === 3) {
                  f.state.time = time;
                  f.state.live = live;
                }
              }),
            ),
          ),
      });
      expect(yield* Effect.isSuccess(op)).toBe(time === 19999);
      expect(f.state.sends).toBe(time === 19999 ? 1 : 0);
    }
  }),
);
it.effect("never follows redirects or treats a refused or inconsistent reply as success", () =>
  Effect.gen(function* () {
    for (const response of [
      () => new Response(null, { status: 307, headers: { location: "https://other.invalid" } }),
      () => new Response("synthetic-private", { status: 403 }),
      () => new Response("bad"),
      ...[
        { failure: "synthetic-private" },
        { requestedRevision: "other" },
        { activeRevision: null },
        { unavailableRoles: ["ordinary-runner"] },
      ].map((p) => () => Response.json({ ...status, ...p })),
    ]) {
      const f = fixture();
      f.state.response = response;
      const error = yield* Effect.flip(f.send());
      expect(Cause.pretty(Cause.fail(error))).not.toContain("synthetic-private");
      expect(f.state.sends).toBe(1);
    }
  }),
);
it.effect("bounds authorization and cancels stalled response reads without replay", () =>
  Effect.gen(function* () {
    const f = fixture();
    const stalled = yield* Effect.forkChild(f.send({ authorize: () => Effect.never }));
    yield* TestClock.adjust("5 seconds");
    expect((yield* Fiber.await(stalled))._tag).toBe("Failure");
    expect(f.state.sends).toBe(0);
    for (const interrupt of [true, false]) {
      const started = yield* Deferred.make<void>();
      let cancelled = false;
      const call = fixture();
      call.state.response = () =>
        new Response(
          new ReadableStream({
            pull: () => {
              Deferred.doneUnsafe(started, Effect.void);
            },
            cancel: () => {
              cancelled = true;
            },
          }),
        );
      const fiber = yield* Effect.forkChild(call.send());
      yield* Deferred.await(started);
      if (interrupt) yield* Fiber.interrupt(fiber);
      else yield* TestClock.adjust("6 minutes");
      const exit = yield* Fiber.await(fiber);
      expect(exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)).toBe(interrupt);
      expect(cancelled).toBe(true);
      expect(call.state.sends).toBe(1);
    }
  }),
);

it.effect("refuses a different valid tree at the same revision and a missing observation", () =>
  Effect.gen(function* () {
    const f = fixture();
    f.input.snapshot = sealStagedSourceSnapshot(
      "new",
      snapshot.files.map((file) =>
        file.path === "package.json" ? { ...file, content: '{"name":"substitute"}' } : file,
      ),
    );
    expect(yield* Effect.isFailure(f.send())).toBe(true);
    expect(f.state.sends).toBe(0);
    const other = fixture();
    expect(
      yield* Effect.isFailure(other.send({ observe: () => Effect.fail(new Error("private")) })),
    ).toBe(true);
    expect(other.state.sends).toBe(0);
  }),
);

it.effect("charges actual request encoding to the original grant deadline", () =>
  Effect.gen(function* () {
    const f = fixture();
    const encoder = new TextEncoder();
    const encode = encoder.encode.bind(encoder);
    let encoded = false;
    const spy = vi.spyOn(TextEncoder.prototype, "encode").mockImplementation((text) => {
      const bytes = encode(text);
      if (text?.includes('"snapshot":') && text.includes('"filesDigest":')) {
        encoded = true;
        f.state.time = f.input.validUntil;
      }
      return bytes;
    });
    const result = yield* Effect.exit(f.send()).pipe(
      Effect.ensuring(Effect.sync(() => spy.mockRestore())),
    );
    expect(encoded).toBe(true);
    expect(result._tag).toBe("Failure");
    expect(f.state.sends).toBe(0);
  }),
);

const managed = (previous: string | null = null) => {
  const f = fixture(previous);
  const common = {
    sessionId: "session",
    generation: 3,
    credentialName: "workload-identity",
    serviceAccount: "tiara-owned-preview-runners/runner",
    oauthClientId: "client",
  };
  const grant = {
    ...common,
    source: "launcher-managed-oauth",
    role: "sheet-workflows-runner",
    audience: "sheet-workflows-http",
    scopes: ["workflow.observe"],
    issuedAt: 9000,
    expiresAt: 15000,
    accessToken: token,
  };
  const physical = {
    ...common,
    resource: "workflow-execution",
    providerResourceId: "resource",
    namespace: "tiara-owned-preview-runners",
    namespaceUid: "ns",
    serviceName: "runner-session-g3",
    ownerTokenDigest: target.ownerDigest,
    workloadManifestDigest: "d".repeat(64),
    serviceAccountUid: "sa",
    workloadUid: "pod",
  };
  const record = {
    ...physical,
    attemptId: "attempt",
    sourceRevision: "new",
    serviceUid: "service",
  };
  const receipt = {
    ...physical,
    schemaVersion: 1,
    recordedByAttemptId: "attempt",
    recordedSourceRevision: "new",
    providerUid: "service",
    servicePort: 34431,
    observedAt: 100,
  };
  return {
    ...f,
    grant,
    record,
    receipt,
    dispatch: (deps = f.deps) => dispatchManagedRunnerSource(f.input, grant, record, receipt, deps),
  };
};
it.effect("binds initial, retry and replacement grants to independent physical evidence", () =>
  Effect.gen(function* () {
    for (const previous of [null, "new", "old"]) {
      const f = managed(previous);
      expect(yield* f.dispatch()).toEqual(status);
      expect(f.state).toMatchObject({ sends: 1, reads: 3, auth: 2 });
    }
    for (const patch of [
      { source: "other" },
      { role: "ordinary-runner" },
      { credentialName: "other" },
      { sessionId: "foreign" },
      { generation: 4 },
      { serviceAccount: "foreign" },
      { oauthClientId: "other" },
      { audience: "other" },
      { scopes: [] },
      { scopes: ["workflow.observe", "extra"] },
      { scopes: ["other"] },
      { issuedAt: 11001 },
      { expiresAt: 309001 },
      { expiresAt: 10000 },
      { expiresAt: NaN },
      { issuedAt: 1.5 },
      { accessToken: "invalid" },
      { accessToken: Redacted.make("") },
      { accessToken: Redacted.make("synthetic-private") },
    ]) {
      const f = managed();
      Object.assign(f.grant, patch);
      const exit = yield* Effect.exit(f.dispatch());
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.pretty(exit.cause)).not.toContain("synthetic-private");
      expect(f.state.sends).toBe(0);
    }
    for (const patch of [
      { providerUid: "other" },
      { workloadUid: "other" },
      { ownerTokenDigest: "a".repeat(64) },
      { recordedSourceRevision: "old" },
      { serviceAccountUid: "changed" },
      { recordedByAttemptId: "other" },
    ]) {
      const f = managed();
      Object.assign(f.receipt, patch);
      expect(yield* Effect.isFailure(f.dispatch())).toBe(true);
      expect(f.state.reads).toBe(0);
    }
  }),
);
it.effect("holds original grant expiry through the final observation", () =>
  Effect.gen(function* () {
    for (const time of [9999, 14999, 15000, 15001, Infinity]) {
      const f = managed();
      class Host {
        #base = f.deps;
        http = f.deps.http;
        now() {
          return this.#base.now();
        }
        current(t: typeof target, k: typeof token) {
          return this.#base.current(t, k);
        }
        authorize = f.deps.authorize;
        observe() {
          return this.#base.observe().pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (f.state.reads === 3) f.state.time = time;
              }),
            ),
          );
        }
      }
      const host = new Host();
      const effect = f.dispatch(host);
      host.observe = () => Effect.die("substituted");
      f.grant.expiresAt = 30000;
      f.grant.accessToken = Redacted.make("other");
      f.input.validUntil = 30000;
      expect(yield* Effect.isSuccess(effect)).toBe(time === 14999);
      expect(f.state.sends).toBe(Number(time === 14999));
    }
  }),
);
it.effect("keeps caller deadline, drift, refusal, interruption and revocation gates", () =>
  Effect.gen(function* () {
    for (const mode of ["deadline", "rotate", "deny", "interrupt", "revoke"]) {
      const f = managed();
      f.input.validUntil = 12000;
      const exit = yield* Effect.exit(
        f.dispatch({
          ...f.deps,
          authorize: (r, t) => {
            if (mode === "deny") return Effect.fail("denied");
            if (mode === "interrupt") return Effect.interrupt;
            return f.deps.authorize(r, t).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (mode === "deadline") f.state.time = 12000;
                  if (mode === "revoke") f.state.live = false;
                }),
              ),
            );
          },
          observe: () =>
            f.deps
              .observe()
              .pipe(
                Effect.map((t) =>
                  mode === "rotate" && f.state.auth > 0 ? { ...t, attemptId: "other" } : t,
                ),
              ),
        }),
      );
      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure")
        expect(Cause.hasInterruptsOnly(exit.cause)).toBe(mode === "interrupt");
      expect(f.state.sends).toBe(0);
    }
  }),
);

for (const validUntil of [Infinity, 20000.5, Number.MAX_SAFE_INTEGER + 1, "20000", NaN]) {
  it.effect(
    "rejects invalid caller deadline " + String(validUntil) + " before applying grant expiry",
    () =>
      Effect.gen(function* () {
        const f = managed();
        Object.assign(f.input, { validUntil });
        const error = yield* Effect.flip(f.dispatch());
        expect(f.state).toMatchObject({ sends: 0, reads: 0, auth: 0 });
        expect(error.reason).toBe("runner-source-unproved");
      }),
  );
}

it.effect("accepts valid caller deadlines on either side of grant expiry", () =>
  Effect.gen(function* () {
    for (const validUntil of [10001, 15000, 20000]) {
      const f = managed();
      f.input.validUntil = validUntil;
      expect(yield* f.dispatch()).toEqual(status);
      expect(f.state.sends).toBe(1);
    }
  }),
);
