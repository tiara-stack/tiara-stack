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
const guildAttempt = { ...attempt, workId: "bot-delivery:stable" };
const write = {
  ...guildAttempt,
  consumer: "bot-delivery",
  kind: "guild",
  mode: "write",
  resourceId: "22",
};
type Guild = NonNullable<Parameters<typeof browserTargetRoutes>[2]>;
const makeFixture = (enabled = false) =>
  Effect.gen(function* () {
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
    let accepted: string | undefined;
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
          id === attempt.admissionAttemptId &&
          (work === attempt.workId ? reservation : accepted) === JSON.stringify(token) &&
          (work === attempt.workId || work === guildAttempt.workId)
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
    let evidence = false;
    const guild: Guild = {
      admit(input) {
        calls.push("guild");
        if (this !== guild || input.resourceId !== write.resourceId || accepted)
          return Effect.fail("private");
        accepted = JSON.stringify(token);
        return Effect.succeed({ target: "guild-slot" });
      },
      settle(p) {
        calls.push("guild-settle");
        return this === guild && p.workId === guildAttempt.workId
          ? Effect.succeed({ settled: true })
          : Effect.fail("private");
      },
      quarantine() {
        calls.push("guild-quarantine");
        return Effect.succeed({ quarantined: true });
      },
      releaseIfNotExecuted(p) {
        calls.push("proof");
        return this === guild &&
          evidence &&
          p.admissionAttemptId === guildAttempt.admissionAttemptId
          ? Effect.succeed({ released: true, nonExecutionVerified: true })
          : Effect.fail("private");
      },
    };
    const handler = yield* HttpRouter.toHttpEffect(
      browserTargetRoutes(authority, backend, enabled ? guild : undefined).pipe(
        Layer.provide(HttpRouter.layer),
      ),
    );
    const send = (op: string, body: unknown, auth = "Bearer synthetic") =>
      Effect.gen(function* () {
        const req = new Request(
          "https://controller.invalid/_internal/preview/v1/target/work/" + op,
          {
            method: "POST",
            headers: { authorization: auth, "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        const response = yield* handler.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(req),
          ),
        );
        const text = yield* Effect.promise(() => HttpServerResponse.toWeb(response).text());
        expect(text).not.toContain("private");
        return { status: response.status, text };
      });
    return {
      send,
      calls,
      authority,
      backend,
      binding,
      token,
      guild,
      prove: () => {
        evidence = true;
      },
    };
  });

const fixture = makeFixture();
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

it.effect("requires explicit guild capability", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    expect((yield* f.send("admit", write)).status).toBe(400);
    expect(f.calls).toEqual([]);
  }),
);
it.effect("isolates both consumers and requires independent rejection evidence", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture(true);
    expect((yield* f.send("admit", admission)).status).toBe(202);
    expect((yield* f.send("release-rejected", attempt)).status).toBe(400);
    expect((yield* f.send("admit", { ...write, workId: attempt.workId })).status).toBe(400);
    expect((yield* f.send("admit", { ...admission, workId: write.workId })).status).toBe(400);
    expect((yield* f.send("settle", guildAttempt)).status).toBe(401);
    expect(yield* f.send("admit", write)).toEqual({ status: 202, text: '{"target":"guild-slot"}' });
    expect(yield* f.send("release-rejected", guildAttempt)).toEqual({ status: 503, text: "" });
    f.prove();
    expect(yield* f.send("release-rejected", guildAttempt)).toEqual({
      status: 200,
      text: '{"released":true}',
    });
    expect((yield* f.send("settle", attempt)).status).toBe(200);
    expect(f.calls.filter((x) => x !== "live" && x !== "exact")).toEqual([
      "admit",
      "guild",
      "proof",
      "proof",
      "settle",
    ]);
  }),
);
for (const op of ["settle", "quarantine"])
  it.effect("authenticates exact guild " + op, () =>
    Effect.gen(function* () {
      const f = yield* makeFixture(true);
      f.binding.role = "sheet-workflows-browser-runner";
      expect((yield* f.send("admit", write)).status).toBe(403);
      f.binding.role = "sheet-bot";
      for (const patch of [
        { role: "sheet-bot" },
        { mode: "read" },
        { kind: "spreadsheet" },
        { resourceId: "0" },
        { workId: "bot-delivery: " },
        { admissionAttemptId: "wrong" },
      ])
        expect((yield* f.send("admit", { ...write, ...patch })).status).toBe(400);
      expect((yield* f.send("admit", write)).status).toBe(202);
      f.binding.generation++;
      expect((yield* f.send(op, guildAttempt)).status).toBe(401);
      f.binding.generation--;
      expect(
        (yield* f.send(op, { ...guildAttempt, admissionAttemptId: attempt.workId.slice(11) }))
          .status,
      ).toBe(401);
      expect((yield* f.send(op, guildAttempt, "")).status).toBe(401);
      expect((yield* f.send(op, guildAttempt)).status).toBe(200);
      expect(f.calls.at(-1)).toBe("guild-" + op);
    }),
  );
it.effect("fails closed on conflicting or unavailable guild decisions", () =>
  Effect.gen(function* () {
    const f = yield* makeFixture(true);
    const original = f.guild.admit.bind(f.guild);
    f.guild.admit = (p) => original(p).pipe(Effect.andThen(Effect.fail("private")));
    expect((yield* f.send("admit", write)).status).toBe(503);
    f.guild.releaseIfNotExecuted = () =>
      Effect.succeed({ released: true, nonExecutionVerified: true, quarantined: true });
    expect((yield* f.send("release-rejected", guildAttempt)).status).toBe(503);
    Reflect.deleteProperty(f.guild, "releaseIfNotExecuted");
    expect((yield* f.send("admit", write)).status).toBe(503);
    expect((yield* f.send("admit", admission)).status).toBe(202);
  }),
);
