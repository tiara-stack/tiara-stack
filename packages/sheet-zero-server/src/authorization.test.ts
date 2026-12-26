import { Cause, Effect, Exit } from "effect";
import { describe, expect, it } from "@effect/vitest";
import type { VerifiedOAuthResourceToken } from "sheet-auth/oauth-resource-authorization";
import { zeroContextFromToken } from "./authorization";

const token = (input: Partial<VerifiedOAuthResourceToken> = {}): VerifiedOAuthResourceToken => ({
  accountId: undefined,
  actorClientId: undefined,
  actorSub: undefined,
  clientId: undefined,
  exp: undefined,
  scopes: new Set(),
  sub: undefined,
  ...input,
});

const failure = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.find(Cause.isFailReason)?.error : undefined;

describe("Zero OAuth context", () => {
  it.effect(
    "restricts cleanup observations to the authenticated observer even with domain access",
    () =>
      Effect.gen(function* () {
        for (const procedure of [
          "workflow:members%2Ekick:v:1.get",
          "workflow:members%2Ekick:v:1.list",
        ]) {
          const user = { accountId: "discord-account-1", sub: "auth-user-1" };
          const denied = yield* Effect.exit(
            zeroContextFromToken([procedure], token({ ...user, scopes: new Set(["zero.read"]) })),
          );
          expect(failure(denied)).toMatchObject({
            _tag: "ZeroDispatchUnauthorizedError",
            message: "Workflow observation requires workflow.observe scope",
          });
          const observer = token({ ...user, scopes: new Set(["workflow.observe", "zero.read"]) });
          expect((yield* zeroContextFromToken([procedure], observer)).ownerKey).toBe(
            "user:auth-user-1",
          );
          const mixed = yield* Effect.exit(
            zeroContextFromToken([procedure, "messageSlot.get"], observer),
          );
          expect(failure(mixed)).toMatchObject({ _tag: "ZeroDispatchUnauthorizedError" });
        }
      }),
  );
  it.effect("uses the authenticated user principal for workflow observations", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["workflow:checkinMessages%2Eload:v:1.get"],
        token({
          accountId: "discord-account-1",
          scopes: new Set(["workflow.observe"]),
          sub: "auth-user-1",
        }),
      );

      expect(context).toEqual({
        principalId: "discord-account-1",
        visibilityKey: "account:discord-account-1",
        ownerKey: "user:auth-user-1",
      });
    }),
  );

  it.effect("does not let actor claims replace the effective observation owner", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["workflow:checkinMessages%2Eload:v:1.get"],
        token({
          accountId: "discord-account-1",
          actorClientId: "other-service",
          actorSub: "other-service",
          scopes: new Set(["workflow.observe"]),
          sub: "auth-user-1",
        }),
      );

      expect(context).toMatchObject({
        visibilityKey: "account:discord-account-1",
        ownerKey: "user:auth-user-1",
      });
    }),
  );

  it.effect("keeps a service principal observation owner separate from user runs", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["workflow:checkinMessages%2Eload:v:1.get"],
        token({
          clientId: "sheet-bot",
          scopes: new Set(["service", "workflow.observe"]),
        }),
      );

      expect(context.ownerKey).toBe("service:sheet-bot");
      expect(context.visibilityKey).toBe("service:sheet-bot");
    }),
  );

  it.effect("maps the gateway OAuth client to the workflow gateway service", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["workflow:checkinMessages%2Eload:v:1.get"],
        token({
          clientId: "sheet-bot-client",
          scopes: new Set(["service", "workflow.observe"]),
        }),
        { serviceId: "sheet-bot.gateway", oauthClientId: "sheet-bot-client" },
      );

      expect(context.ownerKey).toBe("service:sheet-bot.gateway");
      expect(context.visibilityKey).toBe("service:sheet-bot.gateway");
    }),
  );

  it.effect("requires observation scope for service principals too", () =>
    Effect.gen(function* () {
      const denied = yield* Effect.exit(
        zeroContextFromToken(
          ["workflow:checkinMessages%2Eload:v:1.get"],
          token({ clientId: "sheet-bot", scopes: new Set(["service"]) }),
        ),
      );

      expect(failure(denied)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Workflow observation requires workflow.observe scope",
      });
    }),
  );

  it.effect("rejects service-shaped observation tokens without service scope", () =>
    Effect.gen(function* () {
      const denied = yield* Effect.exit(
        zeroContextFromToken(
          ["workflow:checkinMessages%2Eload:v:1.get"],
          token({
            clientId: "sheet-bot",
            scopes: new Set(["workflow.observe"]),
          }),
        ),
      );

      expect(failure(denied)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Workflow observation identity is invalid",
      });
    }),
  );

  it.effect("requires workflow observation scope without changing domain scope rules", () =>
    Effect.gen(function* () {
      const denied = yield* Effect.exit(
        zeroContextFromToken(
          ["workflow:checkinMessages%2Eload:v:1.get"],
          token({ accountId: "discord-account-1", sub: "auth-user-1" }),
        ),
      );

      expect(failure(denied)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Workflow observation requires workflow.observe scope",
      });
    }),
  );

  it.effect("rejects workflow observations mixed with domain procedures", () =>
    Effect.gen(function* () {
      const denied = yield* Effect.exit(
        zeroContextFromToken(
          ["workflow:checkinMessages%2Eload:v:1.get", "messageSlot.get"],
          token({
            accountId: "discord-account-1",
            scopes: new Set(["zero.read", "workflow.observe"]),
            sub: "auth-user-1",
          }),
        ),
      );

      expect(failure(denied)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Workflow observations cannot be mixed with other procedures",
      });
    }),
  );

  it.effect("rejects workflow observations mixed with delegated enqueue", () =>
    Effect.gen(function* () {
      const denied = yield* Effect.exit(
        zeroContextFromToken(
          ["runs.enqueueAsCaller", "workflow:checkinMessages%2Eload:v:1.get"],
          token({
            accountId: "discord-account-1",
            scopes: new Set(["workflow.observe", "workflow.enqueue"]),
            sub: "auth-user-1",
          }),
        ),
      );

      expect(failure(denied)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Workflow observations cannot be mixed with other procedures",
      });
    }),
  );

  it.effect("rejects service-only mixed observation batches", () =>
    Effect.gen(function* () {
      const denied = yield* Effect.exit(
        zeroContextFromToken(
          ["runs.enqueueAsCaller", "workflow:checkinMessages%2Eload:v:1.get"],
          token({
            clientId: "sheet-bot",
            scopes: new Set(["service", "workflow.observe"]),
          }),
        ),
      );

      expect(failure(denied)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Workflow observations cannot be mixed with other procedures",
      });
    }),
  );

  it.effect("rejects an empty procedure batch without a domain scope", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(zeroContextFromToken([], token()));

      expect(failure(exit)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        procedure: "zero",
        message: "Domain access requires zero.read and, for mutations, zero.mutate scopes",
      });
    }),
  );

  it.effect("allows an empty procedure batch for a service caller", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        [],
        token({ clientId: "sheet-db-server", scopes: new Set(["service"]) }),
      );

      expect(context).toEqual({
        principalId: "sheet-db-server",
        visibilityKey: "service:sheet-db-server",
        ownerKey: "service:sheet-db-server",
      });
    }),
  );

  it.effect("allows an empty procedure batch for an account caller with zero.read", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        [],
        token({ accountId: "discord-account-1", scopes: new Set(["zero.read"]) }),
      );

      expect(context).toEqual({
        principalId: "discord-account-1",
        visibilityKey: "account:discord-account-1",
        ownerKey: "account:discord-account-1",
      });
    }),
  );

  it.effect("allows runs.get without workflow.dispatch", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.get"],
        token({
          accountId: "discord-account-1",
          sub: "auth-user-1",
        }),
      );

      expect(context).toEqual({
        principalId: "discord-account-1",
        visibilityKey: "account:discord-account-1",
        ownerKey: "account:discord-account-1",
      });
    }),
  );

  it.effect("allows runs.list without workflow.dispatch", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.list"],
        token({ accountId: "discord-account-1" }),
      );

      expect(context).toEqual({
        principalId: "discord-account-1",
        visibilityKey: "account:discord-account-1",
        ownerKey: "account:discord-account-1",
      });
    }),
  );

  it.effect("allows a batch containing both public run queries", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.get", "runs.list"],
        token({ accountId: "discord-account-1" }),
      );

      expect(context.visibilityKey).toBe("account:discord-account-1");
    }),
  );

  it.effect("accepts existing service clients for calls outside the runs API", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["messageSlot.get"],
        token({
          clientId: "sheet-db-server",
          scopes: new Set(["service"]),
        }),
      );

      expect(context).toEqual({
        principalId: "sheet-db-server",
        visibilityKey: "service:sheet-db-server",
        ownerKey: "service:sheet-db-server",
      });
    }),
  );

  it.effect("allows the service caller to batch run and domain procedures", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.list", "messageSlot.get"],
        token({
          clientId: "sheet-db-server",
          scopes: new Set(["service"]),
        }),
      );

      expect(context).toEqual({
        principalId: "sheet-db-server",
        visibilityKey: "service:sheet-db-server",
        ownerKey: "service:sheet-db-server",
      });
    }),
  );

  for (const scopes of [[], ["service"], ["workflow.enqueue"]] as const) {
    it.effect(
      `rejects delegated workflow enqueue with scopes: ${scopes.join(", ") || "none"}`,
      () =>
        Effect.gen(function* () {
          const exit = yield* Effect.exit(
            zeroContextFromToken(
              ["runs.enqueueAsCaller"],
              token({
                clientId: "sheet-workflows",
                scopes: new Set(scopes),
              }),
            ),
          );

          expect(failure(exit)).toMatchObject({
            _tag: "ZeroDispatchUnauthorizedError",
            message: "Delegated workflow enqueue requires service and workflow.enqueue scopes",
          });
        }),
    );
  }

  it.effect("allows a trusted service to enqueue a delegated workflow", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.enqueueAsCaller"],
        token({
          clientId: "sheet-workflows",
          scopes: new Set(["service", "workflow.enqueue"]),
        }),
      );

      expect(context).toEqual({
        principalId: "sheet-workflows",
        visibilityKey: "service:sheet-workflows",
        ownerKey: "service:sheet-workflows",
      });
    }),
  );

  it.effect("requires delegated scopes for mixed delegated and domain batches", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.enqueueAsCaller", "messageSlot.mutate"],
        token({
          clientId: "sheet-workflows",
          scopes: new Set(["service", "workflow.enqueue"]),
        }),
      );

      expect(context).toEqual({
        principalId: "sheet-workflows",
        visibilityKey: "service:sheet-workflows",
        ownerKey: "service:sheet-workflows",
      });

      const exit = yield* Effect.exit(
        zeroContextFromToken(
          ["runs.enqueueAsCaller", "messageSlot.mutate"],
          token({
            clientId: "sheet-workflows",
            scopes: new Set(["service"]),
          }),
        ),
      );
      expect(failure(exit)).toMatchObject({
        message: "Delegated workflow enqueue requires service and workflow.enqueue scopes",
      });
    }),
  );

  it.effect("rejects domain procedures for account tokens", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(
          ["runs.list", "messageSlot.get"],
          token({
            accountId: "discord-account-1",
            scopes: new Set(["workflow.dispatch"]),
          }),
        ),
      );

      expect(failure(exit)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Access outside the runs API requires service scope",
      });
    }),
  );

  it.effect("allows account tokens to read domain procedures with zero.read", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["sheetConfiguration.getSheetConfiguration"],
        token({ accountId: "discord-account-1", scopes: new Set(["zero.read"]) }),
      );

      expect(context).toEqual({
        principalId: "discord-account-1",
        visibilityKey: "account:discord-account-1",
        ownerKey: "account:discord-account-1",
      });
    }),
  );

  it.effect("rejects account tokens from service-only procedures", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(
          ["sheetConfiguration.getSheetConfigurationRevisionsBySpreadsheetId"],
          token({ accountId: "discord-account-1", scopes: new Set(["zero.read"]) }),
        ),
      );

      expect(failure(exit)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Service procedures require service scope",
      });
    }),
  );

  it.effect("keeps hourly check-in message reads and writes service-only", () =>
    Effect.gen(function* () {
      for (const procedure of [
        "checkinMessages.getMessageSet",
        "checkinMessages.saveHourlyMessage",
      ]) {
        const exit = yield* Effect.exit(
          zeroContextFromToken(
            [procedure],
            token({
              accountId: "discord-account-1",
              scopes: new Set(["zero.read", "zero.mutate"]),
            }),
          ),
        );

        expect(failure(exit)).toMatchObject({
          _tag: "ZeroDispatchUnauthorizedError",
          message: "Service procedures require service scope",
        });
      }
    }),
  );

  it.effect("classifies recordWorkspaceUpdateAnnouncementDelivery as a domain mutation", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(
          ["workspaceConfig.recordWorkspaceUpdateAnnouncementDelivery"],
          token({ accountId: "discord-account-1", scopes: new Set(["zero.read"]) }),
        ),
      );

      expect(failure(exit)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Domain access requires zero.read and, for mutations, zero.mutate scopes",
      });
    }),
  );

  it.effect("requires zero.mutate for account domain mutations", () =>
    Effect.gen(function* () {
      const readOnlyExit = yield* Effect.exit(
        zeroContextFromToken(
          ["messageSlot.upsertMessageSlotData"],
          token({ accountId: "discord-account-1", scopes: new Set(["zero.read"]) }),
        ),
      );

      expect(failure(readOnlyExit)).toMatchObject({
        _tag: "ZeroDispatchUnauthorizedError",
        message: "Domain access requires zero.read and, for mutations, zero.mutate scopes",
      });

      const context = yield* zeroContextFromToken(
        ["messageSlot.upsertMessageSlotData"],
        token({
          accountId: "discord-account-1",
          scopes: new Set(["zero.read", "zero.mutate"]),
        }),
      );

      expect(context.visibilityKey).toBe("account:discord-account-1");
    }),
  );

  it.effect("requires workflow.dispatch for mixed run query and mutator batches", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(
          ["runs.list", "runs.command"],
          token({ accountId: "discord-account-1" }),
        ),
      );

      expect(failure(exit)).toMatchObject({
        message: "Runs access token is missing workflow.dispatch",
      });
    }),
  );

  it.effect("allows mixed run query and mutator batches with workflow.dispatch", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(
        ["runs.get", "runs.command"],
        token({
          accountId: "discord-account-1",
          scopes: new Set(["workflow.dispatch"]),
        }),
      );

      expect(context.visibilityKey).toBe("account:discord-account-1");
    }),
  );

  it.effect("rejects mixed runs and domain batches without service scope", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(
          ["runs.command", "messageSlot.get"],
          token({
            accountId: "discord-account-1",
            scopes: new Set(["workflow.dispatch"]),
          }),
        ),
      );

      expect(failure(exit)).toMatchObject({
        message: "Access outside the runs API requires service scope",
      });
    }),
  );

  it.effect("rejects service tokens without a client identity", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(["messageSlot.get"], token({ scopes: new Set(["service"]) })),
      );

      expect(failure(exit)).toMatchObject({
        message: "Service access token is missing a client identity",
      });
    }),
  );

  it.effect("rejects dispatched run mutations without an account identity", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        zeroContextFromToken(["runs.command"], token({ scopes: new Set(["workflow.dispatch"]) })),
      );

      expect(failure(exit)).toMatchObject({
        message: "Account access token is missing an account identity",
      });
    }),
  );

  it.effect("uses public visibility for anonymous public run queries", () =>
    Effect.gen(function* () {
      const context = yield* zeroContextFromToken(["runs.get"], token());

      expect(context).toEqual({
        principalId: "anonymous",
        visibilityKey: "public",
        ownerKey: "public",
      });
    }),
  );
});
