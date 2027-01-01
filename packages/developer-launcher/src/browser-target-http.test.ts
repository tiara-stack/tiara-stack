import { expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/unstable/http";
import { browserTargetRoutes } from "./browser-target-http";

const attempt = {
  workId: "screenshot:27326d65-56cf-419e-8f8c-5e0802e8ec0c",
  admissionAttemptId: "27326d65-56cf-419e-8f8c-5e0802e8ec0d",
};
const admission = {
  ...attempt,
  resourceId: "sheet_a",
  consumer: "browser-navigation",
  kind: "spreadsheet",
  mode: "read",
};
const fixture = Effect.gen(function* () {
  const calls: string[] = [];
  const binding = { sessionId: "session", generation: 2, role: "sheet-workflows-runner" };
  const token = {
    previewSession: binding,
    clientId: "client",
    accountId: undefined,
    actorClientId: undefined,
    actorSub: undefined,
    exp: undefined,
    sub: undefined,
    scopes: new Set<string>(),
  };
  let reservation: string | undefined;
  const authority: Parameters<typeof browserTargetRoutes>[0] = {
    requireAuthorizedHeaders(headers) {
      calls.push("live");
      return headers.authorization === "Bearer synthetic"
        ? Effect.succeed(token)
        : Effect.fail("private");
    },
    requireAuthorizedHeadersForTargetWork(headers, work, id) {
      calls.push("exact");
      return this === authority &&
        headers.authorization === "Bearer synthetic" &&
        work === attempt.workId &&
        id === attempt.admissionAttemptId &&
        reservation === JSON.stringify(token)
        ? Effect.succeed(token)
        : Effect.fail("private");
    },
  };
  const backend: Parameters<typeof browserTargetRoutes>[1] = {
    admit(input) {
      calls.push("admit");
      if (
        input.sessionId !== binding.sessionId ||
        input.oauthClientId !== token.clientId ||
        input.role !== binding.role
      )
        return Effect.fail("foreign");
      if (
        this !== backend ||
        reservation ||
        input.resourceId !== "sheet_a" ||
        input.generation !== 2
      )
        return Effect.fail("private");
      reservation = JSON.stringify(token);
      return Effect.succeed({ target: "logical-slot" });
    },
    settle(input) {
      calls.push("settle");
      return this === backend && input.admissionAttemptId === attempt.admissionAttemptId
        ? Effect.succeed({ settled: true })
        : Effect.fail("private");
    },
    quarantine() {
      calls.push("quarantine");
      return Effect.succeed({ quarantined: true });
    },
  };
  const handler = yield* HttpRouter.toHttpEffect(
    browserTargetRoutes(authority, backend).pipe(Layer.provide(HttpRouter.layer)),
  );
  const send = (op: string, body: unknown, auth = "Bearer synthetic") =>
    Effect.gen(function* () {
      const req = new Request("https://controller.invalid/_internal/preview/v1/target/work/" + op, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const response = yield* handler.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(req)),
      );
      const text = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
      expect(text).not.toContain("private");
      return { status: response.status, text };
    });
  return { send, calls, authority, backend, binding, token };
});

for (const op of ["settle", "quarantine"])
  it.effect("uses only exact accepted work for " + op, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      if (op === "quarantine") f.binding.role = "sheet-workflows-browser-runner";
      expect((yield* f.send(op, attempt)).status).toBe(401);
      expect(yield* f.send("admit", admission)).toEqual({
        status: 202,
        text: '{"target":"logical-slot"}',
      });
      for (const patch of [{ generation: 3 }, { sessionId: "other" }, { role: "sheet-bot" }]) {
        const before = { ...f.binding };
        Object.assign(f.binding, patch);
        expect((yield* f.send(op, attempt)).status).toBe(401);
        Object.assign(f.binding, before);
      }
      f.token.clientId = "other";
      expect((yield* f.send(op, attempt)).status).toBe(401);
      f.token.clientId = "client";
      expect(
        (yield* f.send(op, { ...attempt, admissionAttemptId: attempt.workId.slice(11) })).status,
      ).toBe(401);
      expect((yield* f.send(op, { ...attempt, sessionId: "other" })).status).toBe(400);
      expect(yield* f.send(op, attempt)).toEqual({
        status: 200,
        text: op === "settle" ? '{"settled":true}' : '{"quarantined":true}',
      });
      expect(f.calls.filter((x) => x !== "exact")).toEqual(["live", "admit", op]);
    }),
  );
it.effect("rejects overrides and incomplete authority and keeps unknown commits ambiguous", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    for (const patch of [
      { consumer: "bot-delivery" },
      { mode: "write" },
      { kind: "guild" },
      { resourceId: "../" },
      { role: "sheet-workflows-runner" },
      { generation: 2 },
      { workId: "foreign" },
      { oauthClientId: "other" },
    ]) {
      expect((yield* f.send("admit", { ...admission, ...patch })).status).toBe(400);
    }
    expect((yield* f.send("admit", admission, "")).status).toBe(401);
    f.binding.role = "sheet-bot";
    expect((yield* f.send("admit", admission)).status).toBe(403);
    expect(f.calls).not.toContain("admit");
    f.binding.role = "sheet-workflows-runner";
    const accept = f.backend.admit.bind(f.backend);
    f.backend.admit = (input) => accept(input).pipe(Effect.andThen(Effect.fail("private")));
    expect(yield* f.send("admit", admission)).toEqual({ status: 503, text: "" });
    f.backend.settle = () => Effect.succeed({ settled: true, private: true });
    expect((yield* f.send("settle", attempt)).status).toBe(503);
    f.backend.quarantine = () => Effect.die("private");
    expect((yield* f.send("quarantine", attempt)).status).toBe(503);
    Reflect.deleteProperty(f.authority, "requireAuthorizedHeadersForTargetWork");
    expect((yield* f.send("admit", admission)).status).toBe(503);
  }),
);
it.effect("requires verified allocation and exclusive admission", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    expect((yield* f.send("admit", { ...admission, resourceId: "unknown" })).status).toBe(503);
    expect((yield* f.send("admit", admission)).status).toBe(202);
    expect((yield* f.send("admit", admission)).status).toBe(503);
    Reflect.deleteProperty(f.backend, "quarantine");
    expect((yield* f.send("settle", attempt)).status).toBe(503);
  }),
);
