import { expect, it } from "@effect/vitest";
import { Cause, Deferred, Effect, Exit, Fiber, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/unstable/http";
import { deliverPreviewGuildMessage, PreviewDeliveryFailure } from "./previewTargetWork";

const credential = Redacted.make("synthetic-token");
const payload = () => ({
  deliveryKey: "stable",
  conversation: {
    workspace: { client: { platform: "discord", clientId: "11" }, workspaceId: "22" },
    conversationId: "33",
  },
  message: { content: "private-text" },
});
const fixture = (fault = "") =>
  Effect.gen(function* () {
    const events: string[] = [];
    const bodies: unknown[] = [];
    const entered = yield* Deferred.make<void>();
    const reply = (req: HttpClientRequest.HttpClientRequest, op: string) =>
      Effect.gen(function* () {
        if (op === "admit") {
          if (fault === "stall" || fault === "redirect") {
            const stream = new ReadableStream({
              cancel() {
                events.push("cancel-body");
                return new Promise<void>(() => {});
              },
            });
            yield* Deferred.succeed(entered, undefined);
            return HttpClientResponse.fromWeb(
              req,
              new Response(stream, { status: fault === "stall" ? 202 : 307 }),
            );
          }
          return HttpClientResponse.fromWeb(
            req,
            Response.json(
              { target: fault === "alias" ? "other" : "logical" },
              { status: fault === "status" ? 200 : 202 },
            ),
          );
        }
        const ok: Record<string, unknown> = {
          settle: { settled: true },
          quarantine: { quarantined: true },
          "release-rejected": { released: true },
        };
        const invalid = ["bad-", "lost-", "foreign-"].some((prefix) => fault === prefix + op);
        return HttpClientResponse.fromWeb(
          req,
          Response.json(invalid ? { unexpected: true } : ok[op]),
        );
      });
    const host: Parameters<typeof deliverPreviewGuildMessage>[0] = {
      controller: "https://controller.invalid",
      clientId: "11",
      guildId: "22",
      target: "logical",
      authority: {
        requireAuthorizedBearerToken: (b) =>
          b === "synthetic-token"
            ? Effect.succeed({
                clientId: "runner",
                actorClientId: undefined,
                actorSub: undefined,
                sub: undefined,
                accountId: undefined,
                exp: undefined,
                scopes: new Set(["bot.delivery.write"]),
                previewSession: {
                  sessionId: "session",
                  generation: 1,
                  role: fault === "role" ? "sheet-web" : "sheet-workflows-runner",
                },
              })
            : Effect.fail("missing"),
      },
      channel: (id) =>
        Effect.sync(() => {
          events.push("lookup");
          return { id, guild_id: fault.startsWith("foreign") ? "44" : "22" };
        }),
      sendMessage: (input) =>
        Effect.gen(function* () {
          events.push("write");
          if (fault === "cancel" || fault === "late") {
            yield* Deferred.succeed(entered, undefined);
            yield* Effect.sleep("10 seconds");
          }
          if (fault.startsWith("lost")) return yield* Effect.fail("private-text");
          return {
            operation: "sendMessage" as const,
            deliveryKey: input.deliveryKey,
            target: {
              _tag: "Message" as const,
              message: {
                conversation: input.conversation,
                messageId: fault === "receipt" ? "" : "55",
              },
            },
          };
        }),
      http: HttpClient.make((req) =>
        Effect.gen(function* () {
          expect(req.method).toBe("POST");
          expect(req.headers.authorization === "Bearer synthetic-token").toBe(true);
          const op = req.url.slice(
            "https://controller.invalid/_internal/preview/v1/target/work/".length,
          );
          events.push(op);
          expect(req.url).toBe("https://controller.invalid/_internal/preview/v1/target/work/" + op);
          if (fault === "drop-" + op) return yield* Effect.die("private-text");
          if (op === "quarantine" && fault === "lost-stall")
            return yield* Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never));
          if (req.body._tag !== "Uint8Array") return yield* Effect.die("missing body");
          bodies.push(JSON.parse(new TextDecoder().decode(req.body.body)));
          return yield* reply(req, op);
        }),
      ),
    };
    return {
      host,
      events,
      bodies,
      entered,
      run: () => deliverPreviewGuildMessage(host, credential, payload()),
    };
  });
it.effect("pins the guild, channel and stable delivery key and settles one confirmed write", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    const input = payload();
    const run = deliverPreviewGuildMessage(f.host, credential, input);
    input.conversation.workspace.workspaceId = "99";
    expect((yield* run).target.message.messageId).toBe("55");
    expect(yield* Effect.isFailure(run)).toBe(true);
    expect(f.events).toEqual(["admit", "lookup", "write", "settle"]);
    expect(f.bodies[0]).toEqual({
      consumer: "bot-delivery",
      mode: "write",
      kind: "guild",
      resourceId: "22",
      workId: "bot-delivery:stable",
      admissionAttemptId: expect.any(String),
    });
    expect(f.bodies[1]).toMatchObject({ workId: "bot-delivery:stable" });
    expect(f.bodies[0]).toMatchObject(f.bodies[1] ?? {});
  }),
);
it.effect("rejects missing or foreign inputs before admission", () =>
  Effect.gen(function* () {
    const f = yield* fixture("role");
    expect(yield* Effect.isFailure(f.run())).toBe(true);
    for (const patch of [
      { clientId: "33" },
      { guildId: "44" },
      { controller: "http://controller.invalid" },
      { controller: "https://user@controller.invalid" },
    ])
      expect(
        yield* Effect.isFailure(
          deliverPreviewGuildMessage({ ...f.host, ...patch }, credential, payload()),
        ),
      ).toBe(true);
    expect(f.events).toEqual([]);
  }),
);
const checkEvents = (fault: string, events: string[]) => {
  if (fault === "stall" || fault === "redirect") expect(events).toContain("cancel-body");
  expect(events.filter((e) => e === "write")).toHaveLength(
    ["alias", "status", "stall", "redirect"].includes(fault) || fault.startsWith("foreign") ? 0 : 1,
  );
  expect(events.includes("release-rejected")).toBe(fault.startsWith("foreign"));
  expect(events.includes("settle")).toBe(fault === "bad-settle");
  expect(events.at(-1)).toBe(fault === "foreign" ? "release-rejected" : "quarantine");
};
for (const fault of [
  "alias",
  "status",
  "receipt",
  "lost",
  "lost-quarantine",
  "bad-settle",
  "foreign",
  "foreign-release-rejected",
  "stall",
  "redirect",
  "late",
  "cancel",
])
  it.effect("bounds and fences " + fault, () =>
    Effect.gen(function* () {
      const f = yield* fixture(fault);
      const fiber = yield* Effect.forkChild(f.run());
      if (["stall", "late", "cancel"].includes(fault)) {
        yield* Deferred.await(f.entered);
        if (fault === "cancel") fiber.interruptUnsafe();
        else yield* TestClock.adjust("11 seconds");
      }
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) return;
      if (fault === "cancel") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      else {
        const error = yield* Effect.flip(Fiber.join(fiber));
        expect(error).toBeInstanceOf(PreviewDeliveryFailure);
        expect(JSON.stringify(error)).not.toContain("private-text");
        if (fault === "foreign") expect(error.outcome).toBe("rejected");
        else expect(error.quarantine).toBe(fault === "lost-quarantine" ? "requested" : "confirmed");
      }
      checkEvents(fault, f.events);
    }),
  );

it.effect("assigns fresh attempts to independent requests without retrying a lost settlement", () =>
  Effect.gen(function* () {
    const f = yield* fixture("drop-settle");
    expect((yield* Effect.flip(f.run())).quarantine).toBe("confirmed");
    expect(f.events).toEqual(["admit", "lookup", "write", "settle", "quarantine"]);
    expect(f.bodies[0]).toMatchObject(f.bodies[1] ?? {});
    const other = yield* fixture("alias");
    yield* Effect.flip(other.run());
    expect(other.bodies[0]).toMatchObject({ workId: "bot-delivery:stable" });
    expect(other.bodies[0]).not.toEqual(f.bodies[0]);
  }),
);
it.effect("bounds an unacknowledged quarantine after ambiguous submission", () =>
  Effect.gen(function* () {
    const f = yield* fixture("lost-stall");
    const fiber = yield* Effect.forkChild(f.run());
    yield* Deferred.await(f.entered);
    yield* TestClock.adjust("6 seconds");
    expect((yield* Effect.flip(Fiber.join(fiber))).quarantine).toBe("requested");
    expect(f.events).toEqual(["admit", "lookup", "write", "quarantine"]);
  }),
);

for (const change of ["revoked", "client", "generation", "session", "role", "scope", "expiry"])
  it.effect("rejects changed live authority after lookup: " + change, () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const token = yield* f.host.authority.requireAuthorizedBearerToken("synthetic-token");
      const binding = { sessionId: "session", generation: 1, role: "sheet-workflows-runner" };
      const scopes = new Set(token.scopes);
      const current = { ...token, previewSession: binding, scopes, exp: 20 };
      let revoked = false;
      const host = {
        ...f.host,
        authority: {
          requireAuthorizedBearerToken: () =>
            revoked ? Effect.fail("private-text") : Effect.succeed(current),
        },
        channel: (id: string) =>
          f.host.channel(id).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                switch (change) {
                  case "client":
                    current.clientId = "other";
                    break;
                  case "generation":
                    binding.generation++;
                    break;
                  case "role":
                    binding.role = "sheet-bot";
                    break;
                  case "session":
                    binding.sessionId = "other";
                    break;
                  case "scope":
                    scopes.clear();
                    break;
                  case "expiry":
                    current.exp = 0;
                    break;
                  default:
                    revoked = true;
                }
              }),
            ),
          ),
      };
      const result = yield* Effect.exit(deliverPreviewGuildMessage(host, credential, payload()));
      expect(f.events).toEqual(["admit", "lookup", "quarantine"]);
      expect(Exit.isFailure(result)).toBe(true);
      expect(f.bodies[0]).toMatchObject(f.bodies[1] ?? {});
    }),
  );

for (const mode of ["timeout", "interrupt", "expiry", "valid"] as const)
  it.effect("fences final verification: " + mode, () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let checks = 0;
      const authority = {
        requireAuthorizedBearerToken: (b: string | undefined) =>
          Effect.gen(function* () {
            const token = yield* f.host.authority.requireAuthorizedBearerToken(b);
            checks++;
            if (checks === 2) {
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.uninterruptible(Deferred.await(release));
            }
            if (checks > 2) return yield* Effect.fail("revoked");
            return { ...token, exp: 3 };
          }),
      };
      const fiber = yield* Effect.forkChild(
        deliverPreviewGuildMessage({ ...f.host, authority }, credential, payload()),
      );
      yield* Deferred.await(entered);
      const delays = { valid: 2999, expiry: 3000, timeout: 6000, interrupt: 0 };
      if (mode === "interrupt") fiber.interruptUnsafe();
      else yield* TestClock.adjust(delays[mode]);
      if (["valid", "expiry"].includes(mode)) yield* Deferred.succeed(release, undefined);
      const exit = yield* Fiber.await(fiber);
      yield* Deferred.succeed(release, undefined);
      yield* Effect.yieldNow;
      expect(Exit.isSuccess(exit)).toBe(mode === "valid");
      if (mode === "interrupt")
        expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(checks).toBe(2);
      expect(f.events).toEqual(
        mode === "valid"
          ? ["admit", "lookup", "write", "settle"]
          : ["admit", "lookup", "quarantine"],
      );
      expect(f.bodies[0]).toMatchObject(f.bodies[1] ?? {});
    }),
  );

it.effect("settles the exact receipt even after the live session stops", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    let live = true;
    const host = {
      ...f.host,
      authority: {
        requireAuthorizedBearerToken: (bearer: string | undefined) =>
          live ? f.host.authority.requireAuthorizedBearerToken(bearer) : Effect.fail("stopped"),
      },
      sendMessage: (input: Parameters<typeof f.host.sendMessage>[0]) =>
        f.host.sendMessage(input).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              live = false;
            }),
          ),
        ),
    };
    yield* deliverPreviewGuildMessage(host, credential, payload());
    expect(live).toBe(false);
    expect(f.events).toEqual(["admit", "lookup", "write", "settle"]);
    expect(f.bodies[0]).toMatchObject(f.bodies[1] ?? {});
  }),
);
