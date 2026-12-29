import { Cause, Deferred, Fiber, Option, FileSystem, Exit } from "effect";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlClient, SqlError } from "effect/unstable/sql";
import { makePreviewSessionController } from "./preview-sessions";
import { describe, expect, it } from "@effect/vitest";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
  rename,
  symlink,
  readlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import {
  sameCreatedFile,
  issuePreviewWorkloadCredential,
  kubernetesProjectedTokenMountFor,
  makePreviewWorkloadCredentialRequest,
  previewWorkloadCredentialRenewalAt,
  previewWorkloadCredentialRequestedLifetimeSeconds,
  PreviewWorkloadCredentialIssuer,
  PreviewWorkloadCredentialIssuerLive,
  PreviewWorkloadCredentialError,
  PreviewWorkloadCredentialProvider,
  PreviewOAuthClientProvisioner,
  KubernetesProjectedWorkloadClient,
  KubernetesWorkloadIdentityProvisioner,
  KubernetesWorkloadIdentityProvisionerLive,
  SheetAuthOAuthClientProvisionerLive,
  type PreviewWorkloadCredentialProviderApi,
  renewPreviewWorkloadCredential,
  validatePreviewWorkloadCredentialGrant,
  type PreviewWorkloadCredentialGrant,
} from "./preview-workload-credentials";
import {
  PreviewSessionController,
  PreviewSessionError,
  type PreviewSession,
  type PreviewSessionControllerApi,
} from "./preview-sessions";
import {
  KubernetesServiceAccountClient,
  KubernetesServiceAccountClientError,
} from "./kubernetes-token-request";
import type { OAuthClientDetails, SheetAuthClient } from "sheet-auth/client";

const request = makePreviewWorkloadCredentialRequest({
  sessionId: "session-a",
  generation: 3,
  role: "sheet-workflows-runner",
  kind: "projected",
  credentialName: "workload-identity",
  audience: "sheet-auth-subject-token",
  serviceAccount: "tiara-stack-dev/preview-session-a-runner",
});

const grant: PreviewWorkloadCredentialGrant = {
  ...request,
  oauthClientId: "preview-client",
  credentialFile: "/private/session-a/runner/token",
  issuedAt: 10_000,
  expiresAt: 610_000,
};
const hostRequest = makePreviewWorkloadCredentialRequest({
  ...request,
  kind: "host-token-request",
});

describe("preview workload credentials", () => {
  it("requests ten minutes and schedules renewal halfway through the actual grant", () => {
    expect(request.expirationSeconds).toBe(previewWorkloadCredentialRequestedLifetimeSeconds);
    expect(previewWorkloadCredentialRenewalAt(grant)).toBe(310_000);

    const shorterGrant = { ...grant, expiresAt: 250_000 };
    expect(previewWorkloadCredentialRenewalAt(shorterGrant)).toBe(130_000);
  });

  it.each([
    ["sessionId", "session-b"],
    ["generation", 4],
    ["role", "sheet-bot"],
    ["credentialName", "google-service-account"],
    ["audience", "wrong-audience"],
    ["serviceAccount", "tiara-stack-dev/other"],
  ] as const)("rejects a grant with mismatched %s", (field, value) => {
    const invalid = { ...grant, [field]: value } as PreviewWorkloadCredentialGrant;
    expect(
      Effect.runSyncExit(validatePreviewWorkloadCredentialGrant(request, invalid, 10_100))._tag,
    ).toBe("Failure");
  });

  it("rejects expired grants", () => {
    expect(
      Effect.runSyncExit(validatePreviewWorkloadCredentialGrant(request, grant, grant.expiresAt))
        ._tag,
    ).toBe("Failure");
  });

  it("accepts an API-server-issued start time ahead of the local clock", () => {
    const clockSkewedGrant = { ...grant, issuedAt: 20_000, expiresAt: 620_000 };
    expect(
      Effect.runSyncExit(validatePreviewWorkloadCredentialGrant(request, clockSkewedGrant, 10_000))
        ._tag,
    ).toBe("Success");
  });

  it("rejects a grant longer than the requested ten minutes", () => {
    const overlong = { ...grant, expiresAt: grant.issuedAt + 600_001 };
    expect(
      Effect.runSyncExit(validatePreviewWorkloadCredentialGrant(request, overlong, 10_100))._tag,
    ).toBe("Failure");
  });

  it.live("removes a newly provisioned identity when host token issuance fails", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "preview-credential-rollback-"))),
        (directory) =>
          Effect.tryPromise(() => rm(directory, { recursive: true, force: true })).pipe(
            Effect.orDie,
          ),
      );
      let deletions = 0;
      const providerApi: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: (input) =>
          Effect.succeed({
            serviceAccount: input.serviceAccount,
            oauthClientId: "fresh-preview-client",
            serviceAccountUid: "service-account-uid",
            createdServiceAccount: true,
            createdOAuthClient: true,
          }),
        requestHostToken: () =>
          Effect.fail(new PreviewWorkloadCredentialError({ reason: "token-request-failed" })),
        requestProjectedToken: () => Effect.die("unused"),
        deleteRoleIdentity: (input) => {
          deletions += 1;
          expect(input.sessionId).toBe(hostRequest.sessionId);
          expect(input.oauthClientId).toBe("fresh-preview-client");
          expect(input.createdResources).toEqual({
            serviceAccount: true,
            serviceAccountUid: "service-account-uid",
            oauthClient: true,
            projectedWorkload: false,
          });
          return Effect.void;
        },
      };
      const provider = Layer.succeed(PreviewWorkloadCredentialProvider, providerApi);
      const issuerLayer = PreviewWorkloadCredentialIssuerLive(root).pipe(
        Layer.provideMerge(Layer.mergeAll(provider, NodeServices.layer)),
      );
      const issuer = yield* PreviewWorkloadCredentialIssuer.pipe(Effect.provide(issuerLayer));
      const result = yield* Effect.exit(issuer.issue(hostRequest));
      expect(result._tag).toBe("Failure");
      expect(deletions).toBe(1);
      expect(
        yield* Effect.tryPromise(() =>
          access(
            path.join(
              root,
              hostRequest.sessionId,
              String(hostRequest.generation),
              hostRequest.role,
              `${hostRequest.credentialName}.token`,
            ),
          ),
        ).pipe(
          Effect.as(true),
          Effect.catch(() => Effect.succeed(false)),
        ),
      ).toBe(false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("preserves an existing credential file when exclusive creation fails", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "preview-credential-existing-"))),
        (directory) =>
          Effect.tryPromise(() => rm(directory, { recursive: true, force: true })).pipe(
            Effect.orDie,
          ),
      );
      const credentialFile = path.join(
        root,
        hostRequest.sessionId,
        String(hostRequest.generation),
        hostRequest.role,
        `${hostRequest.credentialName}.token`,
      );
      yield* Effect.tryPromise(() => mkdir(path.dirname(credentialFile), { recursive: true }));
      yield* Effect.tryPromise(() =>
        writeFile(credentialFile, "previous-owner-token", { mode: 0o600 }),
      );
      let cleanupResources: unknown;
      const providerApi: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: (input) =>
          Effect.succeed({
            serviceAccount: input.serviceAccount,
            oauthClientId: "existing-preview-client",
            serviceAccountUid: "existing-service-account-uid",
            createdServiceAccount: false,
            createdOAuthClient: false,
          }),
        requestHostToken: () =>
          Effect.succeed({
            token: "new-host-token",
            issuedAt: 10_000,
            expiresAt: 610_000,
          }),
        requestProjectedToken: () => Effect.die("unused"),
        deleteRoleIdentity: (input) => {
          cleanupResources = input.createdResources;
          return Effect.void;
        },
      };
      const layer = PreviewWorkloadCredentialIssuerLive(root).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(PreviewWorkloadCredentialProvider, providerApi),
            NodeServices.layer,
          ),
        ),
      );
      const issuer = yield* PreviewWorkloadCredentialIssuer.pipe(Effect.provide(layer));
      const result = yield* Effect.exit(issuer.issue(hostRequest));
      expect(result._tag).toBe("Failure");
      expect(yield* Effect.tryPromise(() => readFile(credentialFile, "utf8"))).toBe(
        "previous-owner-token",
      );
      expect(cleanupResources).toEqual({
        serviceAccount: false,
        serviceAccountUid: "existing-service-account-uid",
        oauthClient: false,
        projectedWorkload: false,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("removes identity resources created by a renewal with a changed client ID", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "preview-credential-renewal-"))),
        (directory) =>
          Effect.tryPromise(() => rm(directory, { recursive: true, force: true })).pipe(
            Effect.orDie,
          ),
      );
      let cleanupResources: unknown;
      const providerApi: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: (input) =>
          Effect.succeed({
            serviceAccount: input.serviceAccount,
            oauthClientId: "rotated-preview-client",
            serviceAccountUid: "existing-service-account-uid",
            createdServiceAccount: false,
            createdOAuthClient: true,
          }),
        requestHostToken: () => Effect.die("unused"),
        requestProjectedToken: () => Effect.die("changed identity must fail before token request"),
        deleteRoleIdentity: (input) => {
          cleanupResources = input.createdResources;
          return Effect.void;
        },
      };
      const layer = PreviewWorkloadCredentialIssuerLive(root).pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(PreviewWorkloadCredentialProvider, providerApi),
            NodeServices.layer,
          ),
        ),
      );
      const issuer = yield* PreviewWorkloadCredentialIssuer.pipe(Effect.provide(layer));
      const result = yield* Effect.exit(issuer.renew(request, grant));
      expect(result._tag).toBe("Failure");
      expect(cleanupResources).toEqual({
        serviceAccount: false,
        serviceAccountUid: "existing-service-account-uid",
        oauthClient: true,
        projectedWorkload: false,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("rejects credential names outside the role allowlist", () => {
    expect(() =>
      makePreviewWorkloadCredentialRequest({
        sessionId: "session-a",
        generation: 3,
        role: "sheet-workflows-browser-runner",
        kind: "projected",
        credentialName: "google-service-account",
        audience: "sheet-auth-subject-token",
        serviceAccount: "tiara-stack-dev/preview-session-a-browser-runner",
      }),
    ).toThrow();
  });

  it.effect("issues and renews only the owned credential file", () =>
    Effect.gen(function* () {
      let value = 10_000;
      let renewedFrom: PreviewWorkloadCredentialGrant | undefined;
      let registeredClient: string | undefined;
      let issuedGrant = grant;
      let removedGrants = 0;
      let failRegistration = false;
      const issuer = Layer.succeed(PreviewWorkloadCredentialIssuer, {
        issue: () => Effect.succeed(issuedGrant),
        renew: (_request, previous) => {
          renewedFrom = previous;
          return Effect.succeed({ ...previous, issuedAt: value, expiresAt: value + 240_000 });
        },
        remove: () => {
          removedGrants += 1;
          return Effect.void;
        },
      });
      const controllerApi: PreviewSessionControllerApi = {
        watchFences: () => Effect.void,
        create: () => Effect.die("unused"),
        status: () => Effect.die("unused"),
        heartbeat: () => Effect.die("unused"),
        resume: () => Effect.die("unused"),
        requestRevision: () => Effect.die("unused"),
        activate: () => Effect.die("unused"),
        authorizeWorkEndpoint: () => Effect.die("unused"),
        stop: () => Effect.die("unused"),
        stopSupervised: () => Effect.die("unused"),
        admit: () => Effect.die("unused"),
        settle: () => Effect.die("unused"),
        authorizeCredential: () => Effect.succeed(authorizedSession),
        authorizeCredentialIssue: () =>
          Effect.succeed({ session: authorizedSession, reservationId: "issue-reservation-a" }),
        releaseCredentialIssue: () => Effect.void,
        authorizeWorkload: () => Effect.die("unused"),
        isPreviewOAuthClient: () => Effect.die("unused"),
        admitWorkload: () => Effect.die("unused"),
        findWorkloadAdmission: () => Effect.die("unused"),
        settleWorkload: () => Effect.die("unused"),
        authorizeCredentialRemoval: () => Effect.die("unused"),
        removeCredentialIdentity: () => Effect.die("unused"),
        isCredentialIdentityRegistered: () => Effect.succeed(false),
        registerCredentialIdentity: (input) => {
          if (failRegistration)
            return Effect.fail(new PreviewSessionError({ reason: "registry-unavailable" }));
          registeredClient = input.oauthClientId;
          return Effect.void;
        },
      };
      const controller = Layer.succeed(PreviewSessionController, controllerApi);
      const dependencies = Layer.mergeAll(issuer, controller);
      const created = yield* issuePreviewWorkloadCredential(request, () => value).pipe(
        Effect.provide(dependencies),
      );
      value = previewWorkloadCredentialRenewalAt(created);
      const renewed = yield* renewPreviewWorkloadCredential(request, created, () => value).pipe(
        Effect.provide(dependencies),
      );
      expect(renewedFrom).toBe(created);
      expect(renewed.credentialFile).toBe(created.credentialFile);
      expect(registeredClient).toBe("preview-client");
      expect(renewed.expiresAt - renewed.issuedAt).toBe(240_000);

      issuedGrant = { ...grant, expiresAt: grant.issuedAt + 600_001 };
      const validationFailure = yield* Effect.exit(
        issuePreviewWorkloadCredential(request, () => value).pipe(Effect.provide(dependencies)),
      );
      expect(validationFailure._tag).toBe("Failure");
      expect(removedGrants).toBe(0);

      issuedGrant = grant;
      failRegistration = true;
      const registrationFailure = yield* Effect.exit(
        issuePreviewWorkloadCredential(request, () => value).pipe(Effect.provide(dependencies)),
      );
      expect(registrationFailure._tag).toBe("Failure");
      expect(removedGrants).toBe(0);
    }),
  );

  it.live(
    "writes host TokenRequest tokens with owner-only permissions and builds projected-token specs",
    () =>
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "preview-credentials-"))),
          (directory) =>
            Effect.tryPromise(() => rm(directory, { recursive: true, force: true })).pipe(
              Effect.orDie,
            ),
        );
        let now = 20_000;
        let tokenVersion = 0;
        const providerApi: PreviewWorkloadCredentialProviderApi = {
          createRoleIdentity: (input) =>
            Effect.succeed({
              serviceAccount: input.serviceAccount,
              oauthClientId: `client-${input.sessionId}-${input.role}`,
              serviceAccountUid: "service-account-uid",
              createdServiceAccount: true,
              createdOAuthClient: true,
            }),
          requestHostToken: () => {
            tokenVersion += 1;
            return Effect.succeed({
              token: `host-token-${tokenVersion}`,
              issuedAt: now,
              expiresAt: now + 600_000,
            });
          },
          requestProjectedToken: () =>
            Effect.succeed({ issuedAt: now, expiresAt: now + 600_000, created: true }),
          deleteRoleIdentity: () => Effect.void,
        };
        const provider = Layer.succeed(PreviewWorkloadCredentialProvider, providerApi);
        const issuerLayer = PreviewWorkloadCredentialIssuerLive(root).pipe(
          Layer.provideMerge(Layer.mergeAll(provider, NodeServices.layer)),
        );
        const issuer = yield* PreviewWorkloadCredentialIssuer.pipe(Effect.provide(issuerLayer));
        const host = yield* issuer.issue(hostRequest);
        expect(yield* Effect.tryPromise(() => readFile(host.credentialFile, "utf8"))).toBe(
          "host-token-1",
        );
        expect((yield* Effect.tryPromise(() => stat(host.credentialFile))).mode & 0o777).toBe(
          0o600,
        );
        now = previewWorkloadCredentialRenewalAt(host);
        const renewedHost = yield* issuer.renew(hostRequest, host);
        expect(yield* Effect.tryPromise(() => readFile(host.credentialFile, "utf8"))).toBe(
          "host-token-2",
        );
        expect(renewedHost.credentialFile).toBe(host.credentialFile);

        const projectedRequest = makePreviewWorkloadCredentialRequest({
          sessionId: "sess-k8s",
          generation: 2,
          role: "sheet-workflows-browser-runner",
          kind: "projected",
          credentialName: "workload-identity",
          audience: "sheet-auth-subject-token",
          serviceAccount: "tiara-stack-dev/session-k8s-browser",
        });
        const projected = yield* issuer.issue(projectedRequest);
        expect(projected.projectedVolume).toEqual({
          name: "preview-sess-k8s-sheet-workflows-browser-runner",
          audience: "sheet-auth-subject-token",
          expirationSeconds: 600,
          mountPath: "/var/run/tiara-preview/sess-k8s/sheet-workflows-browser-runner",
          tokenPath: "token",
        });
        expect(projected.credentialFile).toBe(
          "/var/run/tiara-preview/sess-k8s/sheet-workflows-browser-runner/token",
        );
        expect(kubernetesProjectedTokenMountFor(projected)).toEqual({
          namespace: "tiara-stack-dev",
          serviceAccountName: "session-k8s-browser",
          volume: {
            name: "preview-sess-k8s-sheet-workflows-browser-runner",
            projected: {
              sources: [
                {
                  serviceAccountToken: {
                    audience: "sheet-auth-subject-token",
                    expirationSeconds: 600,
                    path: "token",
                  },
                },
              ],
            },
          },
          mount: {
            name: "preview-sess-k8s-sheet-workflows-browser-runner",
            mountPath: "/var/run/tiara-preview/sess-k8s/sheet-workflows-browser-runner",
            readOnly: true,
          },
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("creates, reuses, and deletes only the exact session-owned OAuth client", () =>
    Effect.gen(function* () {
      const clients: OAuthClientDetails[] = [];
      const calls: string[] = [];

      const client = {
        oauth2: {
          getClients: async () => ({ data: [...clients] }),
          createClient: async (input: {
            readonly client_name?: string;
            readonly scope?: string;
          }) => {
            calls.push("create");
            const detail: OAuthClientDetails = {
              client_id: "oauth-client-session-a",
              client_name: input.client_name,
              scope: input.scope,
            };
            clients.push(detail);
            return { data: detail };
          },
          deleteClient: async (input: { readonly client_id: string }) => {
            calls.push(`delete:${input.client_id}`);
            const index = clients.findIndex((candidate) => candidate.client_id === input.client_id);
            if (index >= 0) clients.splice(index, 1);
            return { data: null };
          },
        },
      } as unknown /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as SheetAuthClient /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */;
      const headers = { Authorization: "Bearer operator-auth-client-token" };
      const provisioner = yield* PreviewOAuthClientProvisioner.pipe(
        Effect.provide(SheetAuthOAuthClientProvisionerLive(client, headers)),
      );
      const first = yield* provisioner.ensure(request);
      const second = yield* provisioner.ensure(request);
      expect(first).toEqual({ oauthClientId: "oauth-client-session-a", created: true });
      expect(second).toEqual({ oauthClientId: "oauth-client-session-a", created: false });
      expect(calls).toEqual(["create"]);
      yield* provisioner.remove({ request, oauthClientId: first.oauthClientId });
      expect(calls).toEqual(["create", "delete:oauth-client-session-a"]);
      expect(clients).toEqual([]);
    }),
  );

  it.effect(
    "provisions and removes the matching service account, OAuth client, and projected workload",
    () =>
      Effect.gen(function* () {
        const calls: string[] = [];
        let appliedProjection: unknown;
        const dependencies = Layer.mergeAll(
          Layer.succeed(KubernetesServiceAccountClient, {
            ensureOwned: () => {
              calls.push("ensure-service-account");
              return Effect.succeed({ uid: "service-account-uid", created: true });
            },
            deleteOwned: () => {
              calls.push("delete-service-account");
              return Effect.void;
            },
          }),
          Layer.succeed(PreviewOAuthClientProvisioner, {
            ensure: () => {
              calls.push("ensure-oauth-client");
              return Effect.succeed({ oauthClientId: "oauth-client-a", created: true });
            },
            remove: () => {
              calls.push("delete-oauth-client");
              return Effect.void;
            },
          }),
          Layer.succeed(KubernetesProjectedWorkloadClient, {
            ensureProjection: (input) => {
              calls.push("apply-projection");
              appliedProjection = input.projection;
              return Effect.succeed({ issuedAt: 10_000, expiresAt: 610_000, created: true });
            },
            removeProjection: () => {
              calls.push("delete-projection");
              return Effect.void;
            },
          }),
        );
        const provisionerLayer = KubernetesWorkloadIdentityProvisionerLive.pipe(
          Layer.provideMerge(dependencies),
        );
        const provisioner = yield* KubernetesWorkloadIdentityProvisioner.pipe(
          Effect.provide(provisionerLayer),
        );
        const identity = yield* provisioner.ensureRoleIdentity(request);
        const projection = {
          name: "preview-session-a-sheet-workflows-runner",
          audience: request.audience,
          expirationSeconds: 600 as const,
          mountPath: "/var/run/tiara-preview/session-a/sheet-workflows-runner",
          tokenPath: "token" as const,
        };
        yield* provisioner.provisionProjectedWorkload({ request, identity, projection });
        yield* provisioner.deleteRoleIdentity({
          sessionId: request.sessionId,
          generation: request.generation,
          role: request.role,
          serviceAccount: identity.serviceAccount,
          oauthClientId: identity.oauthClientId,
        });
        expect(appliedProjection).toEqual(projection);
        expect(calls).toEqual([
          "ensure-service-account",
          "ensure-oauth-client",
          "apply-projection",
          "delete-projection",
          "delete-service-account",
          "delete-oauth-client",
        ]);
      }),
  );

  it.effect("orders owner-checked service-account, OAuth-client, and projection operations", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const apiLayers = Layer.mergeAll(
        Layer.succeed(KubernetesServiceAccountClient, {
          ensureOwned: () => {
            events.push("ensure-service-account");
            return Effect.succeed({ uid: "service-account-uid", created: true });
          },
          deleteOwned: () => {
            events.push("delete-service-account");
            return Effect.void;
          },
        }),
        Layer.succeed(PreviewOAuthClientProvisioner, {
          ensure: () => {
            events.push("ensure-oauth-client");
            return Effect.succeed({ oauthClientId: "oauth-client-a", created: true });
          },
          remove: ({ oauthClientId }) => {
            events.push(`delete-oauth-client:${oauthClientId}`);
            return Effect.void;
          },
        }),
        Layer.succeed(KubernetesProjectedWorkloadClient, {
          ensureProjection: ({ request: issuedRequest, identity, projection }) => {
            events.push(
              `apply:${issuedRequest.sessionId}:${identity.oauthClientId}:${projection.audience}`,
            );
            return Effect.succeed({ issuedAt: 10_000, expiresAt: 610_000, created: true });
          },
          removeProjection: ({ sessionId, generation, role }) => {
            events.push(`remove-projection:${sessionId}:${generation}:${role}`);
            return Effect.void;
          },
        }),
      );
      const provisionerLayer = KubernetesWorkloadIdentityProvisionerLive.pipe(
        Layer.provideMerge(apiLayers),
      );
      const provisioner = yield* KubernetesWorkloadIdentityProvisioner.pipe(
        Effect.provide(provisionerLayer),
      );
      const identity = yield* provisioner.ensureRoleIdentity(request);
      const projection = {
        name: "preview-session-a-sheet-workflows-runner",
        audience: request.audience,
        expirationSeconds: 600 as const,
        mountPath: "/var/run/tiara-preview/session-a/sheet-workflows-runner",
        tokenPath: "token" as const,
      };
      yield* provisioner.provisionProjectedWorkload({ request, identity, projection });
      yield* provisioner.deleteRoleIdentity({
        sessionId: request.sessionId,
        generation: request.generation,
        role: request.role,
        serviceAccount: identity.serviceAccount,
        oauthClientId: identity.oauthClientId,
      });
      expect(events).toEqual([
        "ensure-service-account",
        "ensure-oauth-client",
        "apply:session-a:oauth-client-a:sheet-auth-subject-token",
        "remove-projection:session-a:3:sheet-workflows-runner",
        "delete-service-account",
        "delete-oauth-client:oauth-client-a",
      ]);
    }),
  );

  it.effect("reports failure when rolling back a new service account also fails", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const dependencies = Layer.mergeAll(
        Layer.succeed(KubernetesServiceAccountClient, {
          ensureOwned: () => Effect.succeed({ uid: "new-service-account-uid", created: true }),
          deleteOwned: (_input, expectedUid?: string) => {
            events.push(
              `delete-service-account:${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ expectedUid /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
            );
            return Effect.fail(
              new KubernetesServiceAccountClientError({ reason: "cleanup failed" }),
            );
          },
        }),
        Layer.succeed(PreviewOAuthClientProvisioner, {
          ensure: () => {
            events.push("ensure-oauth-client");
            return Effect.fail(
              new PreviewWorkloadCredentialError({ reason: "oauth-client-create-failed" }),
            );
          },
          remove: () => Effect.void,
        }),
        Layer.succeed(KubernetesProjectedWorkloadClient, {
          ensureProjection: () =>
            Effect.succeed({ issuedAt: 10_000, expiresAt: 610_000, created: true }),
          removeProjection: () => Effect.void,
        }),
      );
      const layer = KubernetesWorkloadIdentityProvisionerLive.pipe(
        Layer.provideMerge(dependencies),
      );
      const provisioner = yield* KubernetesWorkloadIdentityProvisioner.pipe(Effect.provide(layer));
      const error = yield* Effect.flip(provisioner.ensureRoleIdentity(request));
      expect(error.reason).toBe("partial-service-account-cleanup-failed");
      expect(events).toEqual([
        "ensure-oauth-client",
        "delete-service-account:new-service-account-uid",
      ]);
    }),
  );

  it.effect("preserves the OAuth error when new service account rollback succeeds", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const dependencies = Layer.mergeAll(
        Layer.succeed(KubernetesServiceAccountClient, {
          ensureOwned: () => Effect.succeed({ uid: "new-service-account-uid", created: true }),
          deleteOwned: (_input, expectedUid?: string) => {
            events.push(
              `delete-service-account:${/* oxlint-disable typescript/restrict-template-expressions -- inherited master site */ expectedUid /* oxlint-enable typescript/restrict-template-expressions -- inherited master site */}`,
            );
            return Effect.void;
          },
        }),
        Layer.succeed(PreviewOAuthClientProvisioner, {
          ensure: () =>
            Effect.fail(
              new PreviewWorkloadCredentialError({ reason: "oauth-client-create-failed" }),
            ),
          remove: () => Effect.void,
        }),
        Layer.succeed(KubernetesProjectedWorkloadClient, {
          ensureProjection: () =>
            Effect.succeed({ issuedAt: 10_000, expiresAt: 610_000, created: true }),
          removeProjection: () => Effect.void,
        }),
      );
      const layer = KubernetesWorkloadIdentityProvisionerLive.pipe(
        Layer.provideMerge(dependencies),
      );
      const provisioner = yield* KubernetesWorkloadIdentityProvisioner.pipe(Effect.provide(layer));
      const error = yield* Effect.flip(provisioner.ensureRoleIdentity(request));
      expect(error.reason).toBe("oauth-client-create-failed");
      expect(events).toEqual(["delete-service-account:new-service-account-uid"]);
    }),
  );

  it.effect("preserves an existing service account when OAuth identity provisioning fails", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const dependencies = Layer.mergeAll(
        Layer.succeed(KubernetesServiceAccountClient, {
          ensureOwned: () =>
            Effect.succeed({ uid: "existing-service-account-uid", created: false }),
          deleteOwned: () => {
            events.push("delete-service-account");
            return Effect.void;
          },
        }),
        Layer.succeed(PreviewOAuthClientProvisioner, {
          ensure: () =>
            Effect.fail(
              new PreviewWorkloadCredentialError({ reason: "oauth-client-create-failed" }),
            ),
          remove: () => Effect.void,
        }),
        Layer.succeed(KubernetesProjectedWorkloadClient, {
          ensureProjection: () =>
            Effect.succeed({ issuedAt: 10_000, expiresAt: 610_000, created: true }),
          removeProjection: () => Effect.void,
        }),
      );
      const layer = KubernetesWorkloadIdentityProvisionerLive.pipe(
        Layer.provideMerge(dependencies),
      );
      const provisioner = yield* KubernetesWorkloadIdentityProvisioner.pipe(Effect.provide(layer));
      const error = yield* Effect.flip(provisioner.ensureRoleIdentity(request));
      expect(error.reason).toBe("oauth-client-create-failed");
      expect(events).toEqual([]);
    }),
  );
});

const authorizedSession: PreviewSession = {
  id: "session-a",
  owner: "owner",
  checkout: "/checkout",
  resources: {},
  manifests: { "sheet-workflows-runner": "sha256:runner" },
  requestedRevision: "rev-a",
  activeRevision: null,
  phase: "pending",
  generation: 3,
  leaseDeadline: Number.MAX_SAFE_INTEGER,
  lastRenewedAt: 0,
  unsettled: 0,
  endedAt: null,
};

const claimScenario = (
  mode:
    | "success"
    | "lost"
    | "interrupt"
    | "reject"
    | "invalid"
    | "unknown-remove"
    | "unknown-issue",
) =>
  Effect.gen(function* () {
    const clock = () => 10_000;
    const controller = yield* makePreviewSessionController(clock);
    const { session } = yield* controller.create({
      owner: "owner",
      checkout: "/checkout",
      requestedRevision: "rev",
      manifests: { [request.role]: "runner" },
    });
    const input = { ...request, sessionId: session.id, generation: session.generation };
    const invalid = mode === "invalid" || mode === "unknown-remove";
    const identity = { ...grant, ...input, expiresAt: invalid ? 0 : grant.expiresAt };
    let issues = 0;
    let removals = 0;
    let key = "";
    const sql = yield* SqlClient.SqlClient;
    const api: PreviewSessionControllerApi = {
      ...controller,
      authorizeCredentialIssue: (...args) =>
        controller.authorizeCredentialIssue(...args).pipe(
          Effect.tap((r) =>
            Effect.sync(() => {
              key = r.reservationId;
            }),
          ),
        ),
      registerCredentialIdentity: (r) =>
        Effect.gen(function* () {
          expect(yield* Effect.isFailure(controller.registerCredentialIdentity({ ...r }))).toBe(
            true,
          );
          if (mode === "reject")
            return yield* Effect.fail(new PreviewSessionError({ reason: "rejected" }));
          yield* controller.registerCredentialIdentity(r);
          if (mode === "lost")
            return yield* Effect.fail(new PreviewSessionError({ reason: "lost" }));
          if (mode === "interrupt") return yield* Effect.interrupt;
        }),
    };
    const issue = issuePreviewWorkloadCredential(input, clock).pipe(
      Effect.provideService(PreviewSessionController, api),
      Effect.provideService(PreviewWorkloadCredentialIssuer, {
        issue: () =>
          Effect.suspend(() => {
            issues++;
            return mode === "unknown-issue" ? Effect.interrupt : Effect.succeed(identity);
          }),
        renew: () => Effect.die("unused"),
        remove: () => Effect.die("unexpected general removal"),
        compensationFor: (g) =>
          Effect.succeed(
            Effect.suspend(() => {
              expect(g).toBe(identity);
              removals++;
              return mode === "unknown-remove" ? Effect.interrupt : Effect.void;
            }),
          ),
      }),
    );
    expect((yield* Effect.exit(sql.withTransaction(issue)))._tag).toBe("Failure");
    expect(issues).toBe(0);
    expect((yield* Effect.exit(issue))._tag).toBe(mode === "success" ? "Success" : "Failure");
    const reopened = yield* makePreviewSessionController(clock);
    const committed = ["success", "lost", "interrupt"].includes(mode);
    expect(
      yield* reopened.isCredentialIdentityRegistered(session.id, session.generation, input.role),
    ).toBe(committed);
    const claims = reopened.credentialClaims;
    if (!claims) return yield* Effect.die("missing claims");
    if (mode !== "unknown-issue") {
      expect(yield* claims.outcome(identity, key)).toBe(
        {
          success: "committed",
          lost: "committed",
          interrupt: "committed",
          reject: "unresolved",
          invalid: "reconciled",
          "unknown-remove": "unresolved",
        }[mode],
      );
      expect(yield* Effect.isFailure(claims.outcome({ ...identity, issuedAt: 9 }, key))).toBe(true);
      expect(yield* Effect.isFailure(claims.outcome(identity, key + "x"))).toBe(true);
    }
    const rows =
      yield* sql`SELECT state FROM preview_credential_creation_receipts WHERE reservation_id=${key}`;
    expect(rows).toEqual([
      {
        state: {
          success: "committed",
          lost: "committed",
          interrupt: "committed",
          reject: "uncertain",
          invalid: "reconciled",
          "unknown-remove": "compensating",
          "unknown-issue": "issuing",
        }[mode],
      },
    ]);
    if (mode !== "invalid") expect((yield* Effect.exit(issue))._tag).toBe("Failure");
    else yield* reopened.authorizeCredentialIssue(session.id, session.generation, input.role);
    expect(issues).toBe(1);
    expect(removals).toBe(invalid ? 1 : 0);
  });
for (const mode of [
  "success",
  "lost",
  "interrupt",
  "reject",
  "invalid",
  "unknown-remove",
  "unknown-issue",
] as const) {
  it.live("retains exact SQLite issuance evidence: " + mode, () =>
    claimScenario(mode).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
}

for (const mode of [
  "setup",
  "provider",
  "original",
  "replacement",
  "missing",
  "partial",
  "failed-delete",
] as const) {
  it.live("guards issuer boundary: " + mode, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "claim-"))),
        (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
      );
      const root = path.join(dir, "root");
      const c = yield* makePreviewSessionController(() => 10000);
      const { session } = yield* c.create({
        owner: "owner",
        checkout: "/checkout",
        requestedRevision: "rev",
        manifests: { [request.role]: "runner" },
      });
      const input = { ...request, sessionId: session.id, generation: 1 };
      let calls = 0;
      let uid = mode === "replacement" ? "new" : "original";
      let deletes = 0;
      let evidence: unknown;
      const provider: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: (r) =>
          Effect.gen(function* () {
            calls++;
            if (mode === "provider")
              return yield* Effect.fail(
                new PreviewWorkloadCredentialError({
                  reason: "managed-credential-file-operation-failed",
                }),
              );
            return {
              serviceAccount: r.serviceAccount,
              oauthClientId: "client",
              serviceAccountUid: mode === "missing" ? "" : "original",
              createdServiceAccount: true,
              createdOAuthClient: mode !== "partial",
            };
          }),
        requestHostToken: () => Effect.die("unused"),
        requestProjectedToken: () =>
          Effect.succeed({
            issuedAt: 10000,
            expiresAt: mode === "setup" ? 20000 : 0,
            created: true,
          }),
        deleteRoleIdentity: (i) =>
          Effect.sync(() => {
            deletes++;
            evidence = i.createdResources;
            if (mode === "failed-delete") return;
            if (uid === i.createdResources?.serviceAccountUid) uid = "deleted";
          }).pipe(
            Effect.andThen(() =>
              mode === "failed-delete"
                ? Effect.fail(new PreviewWorkloadCredentialError({ reason: "delete-failed" }))
                : Effect.void,
            ),
          ),
      };
      let stale = "";
      const issue = issuePreviewWorkloadCredential(input, () => 10000).pipe(
        Effect.provideService(PreviewSessionController, {
          ...c,
          authorizeCredentialIssue: (...args) =>
            c.authorizeCredentialIssue(...args).pipe(
              Effect.tap((slot) =>
                Effect.sync(() => {
                  stale ||= slot.reservationId;
                }),
              ),
            ),
          registerCredentialIdentity: (registration) =>
            Effect.gen(function* () {
              expect(registration.reservationId).not.toBe(stale);
              expect(
                yield* Effect.isFailure(
                  c.registerCredentialIdentity({ ...registration, reservationId: stale }),
                ),
              ).toBe(true);
              yield* c.registerCredentialIdentity(registration);
            }),
        }),
        Effect.provide(
          PreviewWorkloadCredentialIssuerLive(root).pipe(
            Layer.provide(Layer.succeed(PreviewWorkloadCredentialProvider, provider)),
          ),
        ),
      );
      if (mode === "setup") yield* Effect.promise(() => writeFile(root, "blocked"));
      expect((yield* Effect.exit(issue))._tag).toBe("Failure");
      if (mode === "setup") {
        expect(calls).toBe(0);
        const db = yield* SqlClient.SqlClient;
        expect(
          yield* db`SELECT 1 FROM preview_session_credential_issuances WHERE session_id=${session.id}`,
        ).toEqual([]);
        expect(
          yield* db`SELECT 1 FROM preview_credential_creation_receipts WHERE session_id=${session.id}`,
        ).toEqual([]);
        yield* Effect.promise(() => rm(root));
        yield* issue;
      }
      if (["provider", "failed-delete"].includes(mode))
        expect((yield* Effect.exit(issue))._tag).toBe("Failure");
      expect(calls).toBe(1);
      expect(deletes).toBe(["original", "replacement", "failed-delete"].includes(mode) ? 1 : 0);
      if (deletes)
        expect(evidence).toEqual({
          serviceAccount: true,
          oauthClient: true,
          projectedWorkload: true,
          serviceAccountUid: "original",
        });
      expect(uid).toBe(
        {
          setup: "original",
          provider: "original",
          replacement: "new",
          original: "deleted",
          missing: "original",
          partial: "original",
          "failed-delete": "original",
        }[mode],
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
}

for (const mode of ["lost", "interrupted", "unconfirmed"] as const) {
  it.live("recovers caller receipt after closing SQLite: " + mode, () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "receipt-"))),
        (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
      );
      const connect = <A, E>(op: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.scoped(
          op.pipe(
            Effect.provide(SqliteClient.layer({ filename: path.join(dir, "controller.sqlite") })),
          ),
        );
      const open = makePreviewSessionController(() => 10000);
      let token = "";
      let issues = 0;
      let removals = 0;
      const input = yield* connect(
        Effect.gen(function* () {
          const c = yield* open;
          const { session } = yield* c.create({
            owner: "owner",
            checkout: "/checkout",
            requestedRevision: "rev",
            manifests: { [request.role]: "runner" },
          });
          const r = { ...request, sessionId: session.id, generation: 1 };
          const result = yield* Effect.exit(
            issuePreviewWorkloadCredential(
              r,
              () => 10000,
              (t) =>
                Effect.sync(() => {
                  token = t;
                }),
            ).pipe(
              Effect.provideService(PreviewSessionController, {
                ...c,
                registerCredentialIdentity: (registration) =>
                  Effect.gen(function* () {
                    if (mode === "unconfirmed") return;
                    yield* c.registerCredentialIdentity(registration);
                    if (mode === "interrupted") return yield* Effect.interrupt;
                    return yield* Effect.fail(new PreviewSessionError({ reason: "lost" }));
                  }),
              }),
              Effect.provideService(PreviewWorkloadCredentialIssuer, {
                issue: () =>
                  Effect.sync(() => {
                    issues++;
                    return { ...grant, ...r };
                  }),
                renew: () => Effect.die("unused"),
                remove: () =>
                  Effect.sync(() => {
                    removals++;
                  }),
              }),
            ),
          );
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(Cause.hasInterrupts(result.cause)).toBe(mode === "interrupted");
          if (result._tag === "Failure" && mode === "unconfirmed")
            expect(Option.getOrUndefined(Cause.findErrorOption(result.cause))).toMatchObject({
              _tag: "PreviewWorkloadCredentialError",
              reason: "credential-registration-unconfirmed",
            });
          return r;
        }),
      );
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      yield* connect(
        Effect.gen(function* () {
          const c = yield* open;
          const claims = c.credentialClaims;
          if (!claims) return yield* Effect.die("missing recovery");
          expect(yield* claims.recover(input, token)).toBe(
            mode === "unconfirmed" ? "unresolved" : "committed",
          );
          expect(yield* Effect.isFailure(claims.recover({ ...input, generation: 2 }, token))).toBe(
            true,
          );
          expect(yield* Effect.isFailure(claims.recover(input, token + "x"))).toBe(true);
          const sql = yield* SqlClient.SqlClient;
          // Independent white-box verification only after public receipt recovery.
          const receipts = yield* sql<{
            reservation_id: string;
          }>`SELECT reservation_id FROM preview_credential_creation_receipts WHERE session_id=${input.sessionId} AND generation=1 AND role=${input.role}`;
          expect(receipts).toHaveLength(1);
          const exact = receipts[0];
          if (!exact) return yield* Effect.die("missing reservation");
          expect(yield* claims.outcome({ ...grant, ...input }, exact.reservation_id)).toBe(
            mode === "unconfirmed" ? "unresolved" : "committed",
          );
          expect(
            yield* Effect.isFailure(
              claims.outcome({ ...grant, ...input, issuedAt: 1 }, exact.reservation_id),
            ),
          ).toBe(true);
          const rows =
            yield* sql`SELECT service_account,oauth_client_id,credential_file FROM preview_session_workload_identities WHERE session_id=${input.sessionId} AND generation=1 AND role=${input.role}`;
          expect(rows).toEqual(
            mode === "unconfirmed"
              ? []
              : [
                  {
                    service_account: input.serviceAccount,
                    oauth_client_id: grant.oauthClientId,
                    credential_file: grant.credentialFile,
                  },
                ],
          );
        }),
      );
      expect([issues, removals]).toEqual([1, 0]);
    }),
  );
}

const checkCallbackCause = (mode: string, cause: Cause.Cause<unknown>, failure: Error) => {
  if (mode === "throw" || mode === "defect") expect(Cause.squash(cause)).toBe(failure);
  if (mode === "interrupt" || mode === "cancel") expect(Cause.hasInterruptsOnly(cause)).toBe(true);
};
for (const mode of [
  "throw",
  "cancel",
  "rotate",
  "defect",
  "interrupt",
  "equal",
  "late",
  "stop",
  "timely",
  "provider",
] as const) {
  it.live("checks provider entry after callback: " + mode, () =>
    Effect.gen(function* () {
      let time = 10000;
      const clock = () => time;
      const c = yield* makePreviewSessionController(clock);
      const claims = c.credentialClaims;
      if (!claims) return yield* Effect.die("missing claims");
      const { session, ownerIdentity } = yield* c.create({
        owner: "owner",
        checkout: "/checkout",
        requestedRevision: "rev",
        manifests: { [request.role]: "runner" },
      });
      const input = { ...request, sessionId: session.id, generation: 1 };
      const failure = new Error("callback failed");
      let token = "";
      let calls = 0;
      const started = yield* Deferred.make<void>();
      const callback = (receipt: string) => {
        token = receipt;
        switch (mode) {
          case "cancel":
            return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
          case "rotate":
            time += 31000;
            return c.resume(session.id, ownerIdentity).pipe(Effect.orDie, Effect.asVoid);
          case "throw":
            throw failure;
          case "defect":
            return Effect.die(failure);
          case "interrupt":
            return Effect.interrupt;
          case "stop":
            return c.stop(session.id, ownerIdentity, 1).pipe(Effect.orDie, Effect.asVoid);
          case "provider":
            return Effect.void;
          default:
            time = session.leaseDeadline + { equal: 0, late: 1, timely: -1 }[mode];
        }
        return Effect.void;
      };
      const issue = (notify?: typeof callback) =>
        issuePreviewWorkloadCredential(input, clock, notify).pipe(
          Effect.provideService(PreviewSessionController, c),
          Effect.provideService(PreviewWorkloadCredentialIssuer, {
            issue: () =>
              Effect.suspend(() => {
                calls++;
                return mode === "provider"
                  ? Effect.interrupt
                  : Effect.succeed({ ...grant, ...input });
              }),
            remove: () => Effect.die("unexpected removal"),
            renew: () => Effect.die("unused"),
          }),
        );
      const fiber = yield* Effect.forkChild(issue(callback));
      if (mode === "cancel") {
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
      }
      const result = yield* Fiber.await(fiber);
      expect(result._tag).toBe(mode === "timely" ? "Success" : "Failure");
      expect(calls).toBe(["timely", "provider"].includes(mode) ? 1 : 0);
      if (result._tag === "Failure") checkCallbackCause(mode, result.cause, failure);
      const status = yield* claims.recover(input, token);
      if (mode === "timely") {
        expect(status).toBe("committed");
        return;
      }
      if (mode === "provider") {
        expect(status).toBe("unresolved");
        expect((yield* Effect.exit(issue()))._tag).toBe("Failure");
        expect(calls).toBe(1);
        return;
      }
      expect(status).toBe("reconciled");
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`SELECT 1 FROM preview_session_credential_issuances WHERE session_id=${session.id}`,
      ).toEqual([]);
      if (["throw", "defect", "interrupt", "cancel"].includes(mode)) {
        yield* issue();
        expect(calls).toBe(1);
        expect(yield* claims.recover(input, token)).toBe("reconciled");
      }
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
}

for (const boundary of ["session", "reservation"] as const)
  for (const offset of [-1, 0, 1]) {
    it.live("samples " + boundary + " deadline after SQLite writer acquisition " + offset, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let time = 10000;
        let waiting = false;
        const deadline = time + (boundary === "reservation" ? 600000 : 120000);
        const clock = () => time;
        const delayed = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement = Reflect.apply(target, receiver, args);
            const [query] = statement.compile();
            if (!waiting || !query.includes("UPDATE preview_credential_creation_receipts"))
              return statement;
            waiting = false;
            // Advance only once SQLite has executed the first write, before its result returns.
            return statement.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  time = deadline + offset;
                }),
              ),
            );
          },
        });
        const c = yield* makePreviewSessionController(clock).pipe(
          Effect.provideService(SqlClient.SqlClient, delayed),
        );
        const { session, supervisorIdentity } = yield* c.create({
          owner: "owner",
          checkout: "/checkout",
          requestedRevision: "rev",
          manifests: { [request.role]: "runner" },
        });
        const input = { ...request, sessionId: session.id, generation: 1 };
        let token = "";
        let calls = 0;
        const callback = (t: string) =>
          Effect.gen(function* () {
            token = t;
            for (let i = 0; boundary === "reservation" && i < 9; i++) {
              time += 60000;
              yield* c.heartbeat(session.id, supervisorIdentity, 1).pipe(Effect.orDie);
            }
            waiting = true;
          });
        const issue = (notify?: typeof callback) =>
          issuePreviewWorkloadCredential(input, clock, notify).pipe(
            Effect.provideService(PreviewSessionController, c),
            Effect.provideService(PreviewWorkloadCredentialIssuer, {
              issue: () =>
                Effect.sync(() => {
                  calls++;
                  return { ...grant, ...input, issuedAt: time, expiresAt: time + 10000 };
                }),
              renew: () => Effect.die("unused"),
              remove: () => Effect.die("unused"),
            }),
          );
        const result = yield* Effect.exit(issue(callback));
        expect(waiting).toBe(false);
        if (boundary === "reservation")
          expect((yield* c.status(session.id)).leaseDeadline).toBeGreaterThan(time);
        expect(calls).toBe(offset < 0 ? 1 : 0);
        expect(result._tag).toBe(offset < 0 ? "Success" : "Failure");
        if (!c.credentialClaims) return yield* Effect.die("missing claims");
        expect(yield* c.credentialClaims.recover(input, token)).toBe(
          offset < 0 ? "committed" : "reconciled",
        );
        if (offset >= 0 && boundary === "reservation") {
          yield* issue();
          expect(calls).toBe(1);
        }
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    );
  }

const verifyDisplacedEntry = (error: unknown, file: string, scenario: string) =>
  Effect.gen(function* () {
    expect(error).toMatchObject({
      recoveryPath: expect.stringMatching(/^\.rollback-[a-zA-Z0-9]+\/candidate$/),
    });
    if (!(error instanceof PreviewWorkloadCredentialError) || !error.recoveryPath)
      return yield* Effect.die("no locator");
    const locator = error.recoveryPath;
    const moved = path.join(path.dirname(file), locator);
    if (scenario === "regular-occupied")
      expect(yield* Effect.promise(() => readFile(moved, "utf8"))).toBe("replacement");
    else
      expect(yield* Effect.promise(() => readFile(path.join(moved, "marker"), "utf8"))).toBe(
        "preserved",
      );
    if (["occupied", "regular-occupied"].includes(scenario))
      expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe("newer");
  });
for (const scenario of [
  "original",
  "replacement",
  "during-move",
  "symlink",
  "directory",
  "occupied",
  "regular-occupied",
] as const) {
  it.live("checks host file ownership on invalid grant, replacement " + scenario, () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "host-proof-"))),
        (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
      );
      const c = yield* makePreviewSessionController(() => 10000);
      const { session } = yield* c.create({
        owner: "owner",
        checkout: "/checkout",
        requestedRevision: "rev",
        manifests: { [request.role]: "runner" },
      });
      const input = { ...hostRequest, sessionId: session.id, generation: 1 };
      const file = path.join(root, session.id, "1", input.role, input.credentialName + ".token");
      const replace = scenario !== "original";
      const fs = yield* FileSystem.FileSystem;
      const swap = Effect.promise(async () => {
        await rm(file);
        await writeFile(file, "replacement");
      });
      const filesystem = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          Effect.gen(function* () {
            if (["during-move", "regular-occupied"].includes(scenario) && from === file)
              yield* swap;
            if (scenario === "directory" || scenario === "occupied")
              yield* Effect.promise(async () => {
                await rm(file);
                await mkdir(file);
                await writeFile(path.join(file, "marker"), "preserved");
              });
            yield* fs.rename(from, to);
            if (["occupied", "regular-occupied"].includes(scenario))
              yield* Effect.promise(() => writeFile(file, "newer"));
          }),
      });
      const claims = c.credentialClaims;
      if (!claims) return yield* Effect.die("missing claims");
      let deleted = 0;
      let token = "";
      const provider: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: () =>
          Effect.succeed({
            serviceAccount: input.serviceAccount,
            oauthClientId: "client",
            serviceAccountUid: "uid",
            createdServiceAccount: true,
            createdOAuthClient: true,
          }),
        requestHostToken: () => Effect.succeed({ token: "synthetic", issuedAt: 1, expiresAt: 2 }),
        requestProjectedToken: () => Effect.die("unused"),
        deleteRoleIdentity: () =>
          Effect.sync(() => {
            deleted++;
          }),
      };
      const result = yield* Effect.exit(
        issuePreviewWorkloadCredential(
          input,
          () => 10000,
          (t) =>
            Effect.sync(() => {
              token = t;
            }),
        ).pipe(
          Effect.provideService(PreviewSessionController, {
            ...c,
            credentialClaims: {
              ...claims,
              prepare: (g, k, state) =>
                Effect.gen(function* () {
                  yield* claims.prepare(g, k, state);
                  if (scenario === "replacement") yield* swap;
                  if (scenario === "symlink")
                    yield* Effect.promise(async () => {
                      await rename(file, file + ".original");
                      await symlink(file + ".original", file);
                    });
                  return undefined;
                }),
            },
          }),
          Effect.provide(
            PreviewWorkloadCredentialIssuerLive(root).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(PreviewWorkloadCredentialProvider, provider),
                  Layer.succeed(FileSystem.FileSystem, filesystem),
                ),
              ),
            ),
          ),
        ),
      );
      expect(result._tag).toBe("Failure");
      if (["directory", "occupied", "regular-occupied"].includes(scenario)) {
        if (result._tag !== "Failure") return yield* Effect.die("unexpected success");
        const errors = result.cause.reasons.filter(Cause.isFailReason).map((r) => r.error);
        expect(errors[0]).toMatchObject({ reason: "invalid-grant-lifetime" });
        yield* verifyDisplacedEntry(errors[1], file, scenario);
      } else if (scenario === "symlink")
        expect(yield* Effect.promise(() => readlink(file))).toBe(file + ".original");
      else if (replace)
        expect(yield* Effect.promise(() => readFile(file, "utf8"))).toBe("replacement");
      else
        expect(
          yield* Effect.promise(() =>
            access(file).then(
              () => true,
              () => false,
            ),
          ),
        ).toBe(false);
      expect(deleted).toBe(replace ? 0 : 1);
      expect(yield* claims.recover(input, token)).toBe(replace ? "unresolved" : "reconciled");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(NodeServices.layer, SqliteClient.layer({ filename: ":memory:" })),
      ),
    ),
  );
}

const boundaryExpectations = (stage: string, offset: number) => ({
  cutoff: stage === "reserve" ? 130000 : 20000,
  expiresAt: stage === "reserve" ? 200000 : 20000,
  calls: stage === "reserve" && offset >= 0 ? 0 : 1,
  result: offset < 0 ? "Success" : "Failure",
  status: offset < 0 ? "committed" : "unresolved",
});
for (const stage of ["reserve", "prepare", "commit"] as const)
  for (const offset of [-1, 0, 1]) {
    it.live("rechecks grant boundary " + stage + " " + offset, () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        let time = 10000;
        let writes = 0;
        let calls = 0;
        let callbacks = 0;
        let token = "";
        const {
          cutoff,
          expiresAt,
          calls: expected,
          result: expectedResult,
          status,
        } = boundaryExpectations(stage, offset);
        const delayed = new Proxy(sql, {
          apply(target, receiver, args) {
            const statement = Reflect.apply(target, receiver, args);
            const [query] = statement.compile();
            if (
              !query.includes("SET state=state WHERE 0") &&
              !query.includes("SET state='committed'")
            )
              return statement;
            return statement.pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  writes++;
                  if (writes === { reserve: 1, prepare: 3, commit: 4 }[stage])
                    time = cutoff + offset;
                }),
              ),
            );
          },
        });
        const clock = () => time;
        const c = yield* makePreviewSessionController(clock).pipe(
          Effect.provideService(SqlClient.SqlClient, delayed),
        );
        const { session } = yield* c.create({
          owner: "owner",
          checkout: "/checkout",
          requestedRevision: "rev",
          manifests: { [request.role]: "runner" },
        });
        const r = { ...request, sessionId: session.id, generation: 1 };
        const issued = { ...grant, ...r, expiresAt };
        const result = yield* Effect.exit(
          issuePreviewWorkloadCredential(r, clock, (t) =>
            Effect.sync(() => {
              callbacks++;
              token = t;
            }),
          ).pipe(
            Effect.provideService(PreviewSessionController, c),
            Effect.provideService(PreviewWorkloadCredentialIssuer, {
              issue: () =>
                Effect.sync(() => {
                  calls++;
                  return issued;
                }),
              renew: () => Effect.die("unused"),
              remove: () => Effect.die("unused"),
            }),
          ),
        );
        expect(time).toBe(cutoff + offset);
        expect(result._tag).toBe(expectedResult);
        expect([callbacks, calls]).toEqual([expected, expected]);
        expect(yield* c.isCredentialIdentityRegistered(session.id, 1, r.role)).toBe(offset < 0);
        const rows =
          yield* sql`SELECT state FROM preview_credential_creation_receipts WHERE session_id=${session.id}`;
        expect(rows.length).toBe(expected);
        if (!expected) return;
        if (!c.credentialClaims) return yield* Effect.die("missing claims");
        expect(yield* c.credentialClaims.recover(r, token)).toBe(status);
        if (offset >= 0) {
          expect(rows[0]?.state).toBe(stage === "prepare" ? "issuing" : "uncertain");
          expect(yield* Effect.isFailure(c.authorizeCredentialIssue(session.id, 1, r.role))).toBe(
            true,
          );
        }
      }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
    );
  }

it.live("refuses a built-in issuer without registration claims before setup", () =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "unsupported-"))),
      (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
    );
    const c = yield* makePreviewSessionController(() => 10000);
    const { credentialClaims, ...legacy } = c;
    expect(credentialClaims).toBeDefined();
    const { session } = yield* c.create({
      owner: "owner",
      checkout: "/checkout",
      requestedRevision: "rev",
      manifests: { [request.role]: "runner" },
    });
    let calls = 0;
    const provider: PreviewWorkloadCredentialProviderApi = {
      createRoleIdentity: (r) =>
        Effect.sync(() => {
          calls++;
          return {
            serviceAccount: r.serviceAccount,
            oauthClientId: "client",
            serviceAccountUid: "uid",
            createdServiceAccount: true,
            createdOAuthClient: true,
          };
        }),
      requestHostToken: () => Effect.succeed({ token: "synthetic", issuedAt: 1, expiresAt: 2 }),
      requestProjectedToken: () => Effect.die("unused"),
      deleteRoleIdentity: () => Effect.die("unexpected cleanup"),
    };
    const result = yield* Effect.exit(
      issuePreviewWorkloadCredential(
        { ...hostRequest, sessionId: session.id, generation: 1 },
        () => 10000,
      ).pipe(
        Effect.provideService(PreviewSessionController, legacy),
        Effect.provide(
          PreviewWorkloadCredentialIssuerLive(path.join(root, "managed")).pipe(
            Layer.provide(Layer.succeed(PreviewWorkloadCredentialProvider, provider)),
          ),
        ),
      ),
    );
    expect(calls).toBe(0);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure")
      expect(Option.getOrUndefined(Cause.findErrorOption(result.cause))).toMatchObject({
        reason: "credential-recovery-unavailable",
      });
    expect(
      yield* Effect.promise(() =>
        access(path.join(root, "managed")).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, SqliteClient.layer({ filename: ":memory:" })),
    ),
  ),
);

it("preserves exact large device and inode identities", () => {
  const original = { dev: 2n ** 54n, ino: 2n ** 55n };
  expect(sameCreatedFile(original, { ...original })).toBe(true);
  for (const field of ["dev", "ino"] as const) {
    const replacement = { ...original, [field]: original[field] + 1n };
    expect(Number(original[field])).toBe(Number(replacement[field]));
    expect(sameCreatedFile(original, replacement)).toBe(false);
  }
});

const newIssueSession = (clock: () => number) =>
  Effect.gen(function* () {
    const c = yield* makePreviewSessionController(clock);
    const { session, supervisorIdentity } = yield* c.create({
      owner: "owner",
      checkout: "/checkout",
      requestedRevision: "rev",
      manifests: { [request.role]: "runner" },
    });
    return { c, input: { ...request, sessionId: session.id, generation: 1 }, supervisorIdentity };
  });

const checkRefusal = (mode: string, steps: string[], result: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(result)) return;
  const cause = result.cause;
  const failures = cause.reasons.filter(Cause.isFailReason).map((r) => r.error);
  if (["grant", "reservation", "cleanup-failed", "lost-completion"].includes(mode)) {
    expect(steps).toEqual(["pending", "compensating"]);
    expect(failures[0]).toMatchObject({ reason: "credential-preparation-refused" });
  }
  if (mode === "invalid-expired") expect(steps).toEqual(["compensating"]);
  if (mode === "unknown")
    expect(failures).toMatchObject([
      { reason: "invalid-grant-lifetime" },
      { reason: "unavailable" },
    ]);
  if (mode === "cleanup-failed") expect(failures[1]).toMatchObject({ reason: "failed" });
  if (mode === "lost-completion") expect(failures[1]).toMatchObject({ reason: "lost" });
};
const refusalExpectations = (mode: string) => {
  const custom = ["custom", "mismatch", "registered", "unknown"].includes(mode);
  const held = ["mismatch", "registered", "unknown", "lost-prepare"].includes(mode);
  return {
    custom,
    held,
    invalid: custom || mode === "invalid-expired",
    unresolved: held || mode === "cleanup-failed",
  };
};

for (const mode of [
  "custom",
  "mismatch",
  "registered",
  "unknown",
  "grant",
  "reservation",
  "invalid-expired",
  "cleanup-failed",
  "lost-completion",
  "lost-prepare",
] as const) {
  it.live("compensates only an exact pre-registration refusal: " + mode, () =>
    Effect.gen(function* () {
      let time = 10000;
      const clock = () => time;
      const { c, input, supervisorIdentity } = yield* newIssueSession(clock);
      const { credentialClaims: claims, ...legacy } = c;
      if (!claims) return yield* Effect.die("missing claims");
      const { custom, invalid, held, unresolved } = refusalExpectations(mode);
      const g = {
        ...grant,
        ...input,
        expiresAt: invalid ? 0 : 20000,
        serviceAccount: mode === "mismatch" ? "other" : input.serviceAccount,
      };
      let removed = 0;
      let submitted = 0;
      const steps: string[] = [];
      let token = "";
      const controller: PreviewSessionControllerApi = custom
        ? {
            ...legacy,
            isCredentialIdentityRegistered: () =>
              mode === "unknown"
                ? Effect.fail(new PreviewSessionError({ reason: "unavailable" }))
                : Effect.succeed(mode === "registered"),
          }
        : {
            ...c,
            credentialClaims: {
              ...claims,
              prepare: (value, key, step) =>
                Effect.gen(function* () {
                  steps.push(step);
                  if (step === "pending" && mode !== "lost-prepare") time = Math.max(time, 20000);
                  const result = yield* claims.prepare(value, key, step);
                  if (mode === "lost-prepare")
                    return yield* Effect.fail(new PreviewSessionError({ reason: "lost" }));
                  return result;
                }),
              finish: (value, key, from) =>
                Effect.gen(function* () {
                  const result = yield* claims.finish(value, key, from);
                  if (mode === "lost-completion")
                    return yield* Effect.fail(new PreviewSessionError({ reason: "lost" }));
                  return result;
                }),
            },
          };
      const result = yield* Effect.exit(
        issuePreviewWorkloadCredential(
          input,
          clock,
          custom
            ? undefined
            : (t) =>
                Effect.sync(() => {
                  token = t;
                }),
        ).pipe(
          Effect.provideService(PreviewSessionController, {
            ...controller,
            registerCredentialIdentity: (r) => {
              submitted++;
              return c.registerCredentialIdentity(r);
            },
          }),
          Effect.provideService(PreviewWorkloadCredentialIssuer, {
            issue: () =>
              Effect.gen(function* () {
                if (mode === "reservation" || mode === "invalid-expired") {
                  for (let i = 0; i < 10; i++) {
                    time += 60000;
                    yield* c.heartbeat(input.sessionId, supervisorIdentity, 1).pipe(Effect.orDie);
                  }
                  if (mode === "reservation") {
                    g.issuedAt = time;
                    g.expiresAt = time + 10000;
                  }
                }
                return g;
              }),
            compensationFor: (value) =>
              Effect.succeed(
                Effect.gen(function* () {
                  expect(value).toBe(g);
                  removed++;
                  if (mode === "cleanup-failed")
                    return yield* Effect.fail(
                      new PreviewWorkloadCredentialError({ reason: "failed" }),
                    );
                }),
              ),
            renew: () => Effect.die("unused"),
            remove: () => Effect.die("generic cleanup"),
          }),
        ),
      );
      expect(result._tag).toBe("Failure");
      expect(submitted).toBe(0);
      checkRefusal(mode, steps, result);

      expect(removed).toBe(held ? 0 : 1);
      if (custom) return;

      expect(yield* claims.recover(input, token)).toBe(unresolved ? "unresolved" : "reconciled");
      expect(
        yield* Effect.isFailure(c.authorizeCredentialIssue(input.sessionId, 1, input.role)),
      ).toBe(unresolved);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
  );
}

for (const fault of ["lost", "failed", "persistent"] as const) {
  it.live("recovers unstarted callback after " + fault + " reconciliation", () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "callback-"))),
        (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
      );
      const connect = <A, E>(op: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.scoped(
          op.pipe(
            Effect.provide(SqliteClient.layer({ filename: path.join(dir, "controller.sqlite") })),
          ),
        );
      let time = 10000;
      const clock = () => time;
      let writes = 0;
      let calls = 0;
      let token = "";
      const failure = new Error("callback failed");
      const issuer = {
        issue: (input: typeof request) =>
          Effect.sync(() => {
            calls++;
            return { ...grant, ...input, issuedAt: time, expiresAt: time + 1000 };
          }),
        renew: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
      };
      const { input, supervisorIdentity } = yield* connect(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const faulty = new Proxy(sql, {
            apply(target, receiver, args) {
              const statement = Reflect.apply(target, receiver, args);
              const [query] = statement.compile();
              if (!query.includes("SET state='reconciled'") || query.includes("expires_at"))
                return statement;
              return Effect.suspend(() => {
                writes++;
                if (fault === "lost")
                  return statement.pipe(Effect.andThen(Effect.die("lost reply")));
                if (fault === "persistent" || writes === 1) return Effect.die("failed write");
                return statement;
              });
            },
          });
          const setup = yield* newIssueSession(clock).pipe(
            Effect.provideService(SqlClient.SqlClient, faulty),
          );
          const { c, input } = setup;
          const result = yield* Effect.exit(
            issuePreviewWorkloadCredential(input, clock, (t) =>
              Effect.gen(function* () {
                token = t;
                expect(
                  yield* Effect.isFailure(
                    c.authorizeCredentialIssue(input.sessionId, 1, input.role),
                  ),
                ).toBe(true);
                return yield* Effect.die(failure);
              }),
            ).pipe(
              Effect.provideService(PreviewSessionController, c),
              Effect.provideService(PreviewWorkloadCredentialIssuer, issuer),
            ),
          );
          if (result._tag !== "Failure") return yield* Effect.die("expected failure");
          expect(Cause.squash(result.cause)).toBe(failure);
          expect(calls).toBe(0);
          expect(writes).toBe(2);
          return setup;
        }),
      );
      yield* connect(
        Effect.gen(function* () {
          const c = yield* makePreviewSessionController(clock);
          const claims = c.credentialClaims;
          if (!claims) return yield* Effect.die("missing claims");
          const status = yield* claims.recover(input, token);
          if (fault === "persistent") {
            expect(status).toBe("unresolved");
            expect(
              yield* Effect.isFailure(c.authorizeCredentialIssue(input.sessionId, 1, input.role)),
            ).toBe(true);
            for (let i = 0; i < 10; i++) {
              time += 60000;
              yield* c.heartbeat(input.sessionId, supervisorIdentity, 1);
            }
          } else expect(status).toBe("reconciled");
          yield* issuePreviewWorkloadCredential(input, clock).pipe(
            Effect.provideService(PreviewSessionController, c),
            Effect.provideService(PreviewWorkloadCredentialIssuer, issuer),
          );
          expect(yield* claims.recover(input, token)).toBe("reconciled");
          expect(calls).toBe(1);
        }),
      );
    }),
  );
}

it.live("fences a delayed callback after exact unstarted retirement and successor commit", () =>
  Effect.gen(function* () {
    let time = 10000;
    const clock = () => time;
    const { c, input, supervisorIdentity } = yield* newIssueSession(clock);
    const claims = c.credentialClaims;
    if (!claims) return yield* Effect.die("missing claims");
    const waiting = yield* Deferred.make<string>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    const issue = (notify?: (token: string) => Effect.Effect<void>) =>
      issuePreviewWorkloadCredential(input, clock, notify).pipe(
        Effect.provideService(PreviewSessionController, c),
        Effect.provideService(PreviewWorkloadCredentialIssuer, {
          issue: () =>
            Effect.sync(() => {
              calls++;
              return { ...grant, ...input, issuedAt: time, expiresAt: time + 10000 };
            }),
          renew: () => Effect.die("unused"),
          remove: () => Effect.die("unexpected removal"),
        }),
      );
    const first = yield* Effect.forkChild(
      issue((t) => Deferred.succeed(waiting, t).pipe(Effect.andThen(Deferred.await(release)))),
    );
    const token = yield* Deferred.await(waiting);
    expect((yield* Effect.exit(issue()))._tag).toBe("Failure");
    expect(yield* claims.recover(input, token)).toBe("unresolved");
    for (let i = 0; i < 10; i++) {
      time += 60000;
      yield* c.heartbeat(input.sessionId, supervisorIdentity, 1);
    }
    expect(yield* claims.recover(input, token)).toBe("unresolved");
    let successor = "";
    yield* issue((t) =>
      Effect.sync(() => {
        successor = t;
      }),
    );
    yield* Deferred.succeed(release, undefined);
    expect((yield* Fiber.await(first))._tag).toBe("Failure");
    expect(calls).toBe(1);
    expect(yield* claims.recover(input, token)).toBe("reconciled");
    expect(yield* claims.recover(input, successor)).toBe("committed");
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.live("holds a provider entry without a reply across reservation expiry", () =>
  Effect.gen(function* () {
    let time = 10000;
    const clock = () => time;
    const { c, input, supervisorIdentity } = yield* newIssueSession(clock);
    const claims = c.credentialClaims;
    if (!claims) return yield* Effect.die("missing claims");
    let calls = 0;
    let token = "";
    const attempt = issuePreviewWorkloadCredential(input, clock, (t) =>
      Effect.sync(() => {
        token = t;
      }),
    ).pipe(
      Effect.provideService(PreviewSessionController, c),
      Effect.provideService(PreviewWorkloadCredentialIssuer, {
        issue: () =>
          Effect.suspend(() => {
            calls++;
            return Effect.interrupt;
          }),
        renew: () => Effect.die("unused"),
        remove: () => Effect.die("unexpected removal"),
      }),
    );
    expect((yield* Effect.exit(attempt))._tag).toBe("Failure");
    for (let i = 0; i < 10; i++) {
      time += 60000;
      yield* c.heartbeat(input.sessionId, supervisorIdentity, 1);
    }
    expect((yield* Effect.exit(attempt))._tag).toBe("Failure");
    expect(calls).toBe(1);
    expect(yield* claims.recover(input, token)).toBe("unresolved");
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.live("retires only an expired unstarted account across generations", () =>
  Effect.gen(function* () {
    let time = 10000;
    const clock = () => time;
    const sql = yield* SqlClient.SqlClient;
    let refuse = false;
    const delayed = new Proxy(sql, {
      apply(target, receiver, args) {
        const statement = Reflect.apply(target, receiver, args);
        if (
          !refuse ||
          !statement.compile()[0].includes("INSERT INTO preview_credential_creation_receipts")
        )
          return statement;
        return Effect.fail(new PreviewSessionError({ reason: "synthetic refusal" }));
      },
    });
    const c = yield* makePreviewSessionController(clock).pipe(
      Effect.provideService(SqlClient.SqlClient, delayed),
    );
    const claims = c.credentialClaims;
    if (!claims) return yield* Effect.die("missing claims");
    const { session, ownerIdentity } = yield* c.create({
      owner: "owner",
      checkout: "/checkout",
      requestedRevision: "rev",
      manifests: { [request.role]: "runner" },
    });
    const input = { ...request, sessionId: session.id, generation: 1 };
    const waiting = yield* Deferred.make<string>();
    const release = yield* Deferred.make<void>();
    let calls = 0;
    const issue = (generation: number, notify?: (t: string) => Effect.Effect<void>) =>
      issuePreviewWorkloadCredential({ ...input, generation }, clock, notify).pipe(
        Effect.provideService(PreviewSessionController, c),
        Effect.provideService(PreviewWorkloadCredentialIssuer, {
          issue: (r) =>
            Effect.sync(() => {
              calls++;
              return { ...grant, ...r, issuedAt: time, expiresAt: time + 10000 };
            }),
          renew: () => Effect.die("unused"),
          remove: () => Effect.die("unexpected removal"),
        }),
      );
    const first = yield* Effect.forkChild(
      issue(1, (t) => Deferred.succeed(waiting, t).pipe(Effect.andThen(Deferred.await(release)))),
    );
    const token = yield* Deferred.await(waiting);
    time += 60000;
    const next = yield* c.resume(session.id, ownerIdentity);
    yield* c.heartbeat(session.id, next.supervisorIdentity, 2);
    expect((yield* Effect.exit(issue(2)))._tag).toBe("Failure");
    for (let i = 0; i < 9; i++) {
      time += 60000;
      yield* c.heartbeat(session.id, next.supervisorIdentity, 2);
    }
    expect(yield* claims.recover(input, token)).toBe("unresolved");
    refuse = true;
    expect((yield* Effect.exit(issue(2)))._tag).toBe("Failure");
    expect(yield* claims.recover(input, token)).toBe("unresolved");
    refuse = false;
    yield* issue(2);
    expect(yield* claims.recover(input, token)).toBe("reconciled");
    yield* Deferred.succeed(release, undefined);
    expect((yield* Fiber.await(first))._tag).toBe("Failure");
    expect(calls).toBe(1);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const rollbackFault = (sql: SqlClient.SqlClient, mode: string) => {
  let attempts = 0;
  const failure = new SqlError.SqlError({
    reason: new SqlError.LockTimeoutError({ cause: "synthetic busy" }),
  });
  const client = new Proxy(sql, {
    apply(target, receiver, args) {
      const statement = Reflect.apply(target, receiver, args);
      const [query] = statement.compile();
      if (!query.includes("SET state='reconciled'") || !query.includes("kind='host-token-request'"))
        return statement;
      return Effect.suspend(() => {
        attempts++;
        if (mode === "permanent")
          return Effect.fail(
            new SqlError.SqlError({ reason: new SqlError.ConstraintError({ cause: "invalid" }) }),
          );
        if (["retry-loss", "transient"].includes(mode) && attempts === 1)
          return Effect.fail(failure);
        if (["reply-loss", "retry-loss"].includes(mode))
          return statement.pipe(Effect.andThen(Effect.fail(failure)));
        if (mode === "persistent") return Effect.fail(failure);
        if (mode === "miss") return Effect.succeed([]);
        return statement;
      });
    },
  });
  return { client, attempts: () => attempts };
};

const checkHostFailure = (mode: string, result: Exit.Exit<unknown, unknown>, writes: number) => {
  expect(result._tag).toBe("Failure");
  if (Exit.isSuccess(result)) return;
  const errors = result.cause.reasons.filter(Cause.isFailReason).map((r) => r.error);
  expect(errors[0]).toMatchObject({
    _tag: "PreviewWorkloadCredentialError",
    reason: "managed-credential-file-operation-failed",
  });
  if (mode === "lost")
    expect(errors[1]).toMatchObject({ _tag: "PreviewWorkloadCredentialError", reason: "lost" });
  if (mode === "permanent")
    expect(errors[1]).toMatchObject({ _tag: "SqlError", reason: { _tag: "ConstraintError" } });
  if (mode === "persistent")
    expect(errors[1]).toMatchObject({ _tag: "SqlError", reason: { _tag: "LockTimeoutError" } });
  if (mode === "miss") expect(errors[1]).toMatchObject({ reason: "credential-claim-conflict" });
  if (["complete", "retry-loss", "reply-loss", "transient"].includes(mode))
    expect(errors).toHaveLength(1);
  const counts: Readonly<Record<string, number>> = {
    complete: 1,
    transient: 2,
    persistent: 2,
    "reply-loss": 1,
    "retry-loss": 2,
    permanent: 1,
    miss: 1,
  };
  expect(writes).toBe(counts[mode] ?? 0);
};

for (const mode of [
  "complete",
  "reused",
  "lost",
  "replacement",
  "unknown",
  "transient",
  "persistent",
  "reply-loss",
  "retry-loss",
  "permanent",
  "miss",
] as const) {
  it.live("reopens after partial host rollback: " + mode, () =>
    Effect.gen(function* () {
      const reconciled = ["complete", "retry-loss", "transient", "reply-loss"].includes(mode);
      const root = yield* Effect.acquireRelease(
        Effect.tryPromise(() => mkdtemp(path.join(tmpdir(), "partial-"))),
        (d) => Effect.promise(() => rm(d, { recursive: true, force: true })),
      );
      const connect = <A, E>(op: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.scoped(
          op.pipe(
            Effect.provide(SqliteClient.layer({ filename: path.join(root, "controller.sqlite") })),
          ),
        );
      const fs = yield* FileSystem.FileSystem;
      let calls = 0;
      let deletes = 0;
      const provider: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: (r) =>
          Effect.sync(() => {
            calls++;
            return {
              serviceAccount: r.serviceAccount,
              oauthClientId: "client",
              serviceAccountUid: "fresh",
              createdServiceAccount: true,
              createdOAuthClient: mode !== "reused",
            };
          }),
        requestHostToken: () =>
          mode === "unknown"
            ? Effect.fail(
                new PreviewWorkloadCredentialError({
                  reason: "managed-credential-file-operation-failed",
                }),
              )
            : Effect.succeed({ token: "synthetic", issuedAt: 10000, expiresAt: 20000 }),
        requestProjectedToken: () => Effect.die("unused"),
        deleteRoleIdentity: () =>
          Effect.suspend(() => {
            deletes++;
            return mode === "lost"
              ? Effect.fail(new PreviewWorkloadCredentialError({ reason: "lost" }))
              : Effect.void;
          }),
      };
      const filesystem = FileSystem.FileSystem.of({
        ...fs,
        open: (file, opts) =>
          fs.open(file, opts).pipe(
            Effect.map(
              (handle) =>
                new Proxy(handle, {
                  get(target, key) {
                    if (key === "writeAll" && calls === 1)
                      return () =>
                        Effect.gen(function* () {
                          if (mode === "replacement")
                            yield* Effect.promise(async () => {
                              await rm(file);
                              await writeFile(file, "replacement");
                            });
                          return yield* fs.remove(path.join(root, "intentionally-missing"));
                        });
                    return Reflect.get(target, key, target);
                  },
                }),
            ),
          ),
      });
      const layer = PreviewWorkloadCredentialIssuerLive(path.join(root, "managed")).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(PreviewWorkloadCredentialProvider, provider),
            Layer.succeed(FileSystem.FileSystem, filesystem),
          ),
        ),
      );
      const clock = () => 10000;
      let token = "";
      const input = yield* connect(
        Effect.gen(function* () {
          const fault = rollbackFault(yield* SqlClient.SqlClient, mode);
          const { c, input } = yield* newIssueSession(clock).pipe(
            Effect.provideService(SqlClient.SqlClient, fault.client),
          );
          const r = { ...input, kind: "host-token-request" as const };
          const result = yield* Effect.exit(
            issuePreviewWorkloadCredential(r, clock, (t) =>
              Effect.sync(() => {
                token = t;
              }),
            ).pipe(Effect.provideService(PreviewSessionController, c), Effect.provide(layer)),
          );
          checkHostFailure(mode, result, fault.attempts());
          expect(calls).toBe(1);
          expect(deletes).toBe(mode === "replacement" ? 0 : 1);
          return r;
        }),
      );
      yield* connect(
        Effect.gen(function* () {
          const c = yield* makePreviewSessionController(clock);
          if (!c.credentialClaims) return yield* Effect.die("missing claims");
          expect(yield* c.credentialClaims.recover(input, token)).toBe(
            reconciled ? "reconciled" : "unresolved",
          );
          const retry = yield* Effect.exit(
            issuePreviewWorkloadCredential(input, clock).pipe(
              Effect.provideService(PreviewSessionController, c),
              Effect.provide(layer),
            ),
          );
          expect(retry._tag).toBe(reconciled ? "Success" : "Failure");
        }),
      );
      expect(calls).toBe(reconciled ? 2 : 1);
      expect(deletes).toBe(mode === "replacement" ? 0 : 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
}

it.live("keeps validation, compensation interruption and release failure together", () =>
  Effect.gen(function* () {
    const clock = () => 10000;
    const { c, input } = yield* newIssueSession(clock);
    const { credentialClaims, ...legacy } = c;
    expect(credentialClaims).toBeDefined();
    const result = yield* Effect.exit(
      issuePreviewWorkloadCredential(input, clock).pipe(
        Effect.provideService(PreviewSessionController, {
          ...legacy,
          releaseCredentialIssue: () =>
            Effect.fail(new PreviewSessionError({ reason: "release-failed" })),
        }),
        Effect.provideService(PreviewWorkloadCredentialIssuer, {
          issue: () => Effect.succeed({ ...grant, ...input, expiresAt: 0 }),
          compensationFor: () => Effect.succeed(Effect.interrupt),
          renew: () => Effect.die("unused"),
          remove: () => Effect.die("unused"),
        }),
      ),
    );
    if (Exit.isSuccess(result)) return yield* Effect.die("expected failure");
    expect(Cause.hasInterrupts(result.cause)).toBe(true);
    expect(result.cause.reasons.filter(Cause.isFailReason).map((r) => r.error)).toMatchObject([
      { reason: "invalid-grant-lifetime" },
      { reason: "release-failed" },
    ]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const ownedRequest = {
  ...request,
  audience: "sheet-workflows",
  serviceAccount: "tiara-owned-preview-runners/runner",
};
const ownedGrant = (generation: number) => {
  const mountPath = `/var/run/tiara-preview/session-a/${generation}/sheet-workflows-runner`;
  return {
    ...grant,
    ...ownedRequest,
    generation,
    credentialFile: mountPath + "/token",
    projectedVolume: {
      name: "preview-session--sheet-workflows-runner",
      mountPath,
      tokenPath: "token" as const,
      audience: "sheet-workflows",
      expirationSeconds: 600 as const,
    },
  };
};
it.live("scopes current ordinary projections to the generation before provider work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      let calls = 0;
      const provider: PreviewWorkloadCredentialProviderApi = {
        createRoleIdentity: (r) =>
          Effect.sync(() => {
            calls++;
            return {
              serviceAccount: r.serviceAccount,
              oauthClientId: "preview-client",
              serviceAccountUid: "synthetic",
              createdServiceAccount: true,
              createdOAuthClient: true,
            };
          }),
        requestHostToken: () => Effect.die("unexpected"),
        requestProjectedToken: (r, _identity, volume) =>
          Effect.sync(() => {
            if (r.audience === "sheet-workflows")
              expect(volume).toEqual(ownedGrant(r.generation).projectedVolume);
            return { issuedAt: 10000, expiresAt: 610000, created: true };
          }),
        deleteRoleIdentity: () => Effect.die("unexpected removal"),
      };
      const issuer = yield* PreviewWorkloadCredentialIssuer.pipe(
        Effect.provide(
          PreviewWorkloadCredentialIssuerLive(root).pipe(
            Layer.provide(Layer.succeed(PreviewWorkloadCredentialProvider, provider)),
          ),
        ),
      );
      for (const generation of [3, 4]) {
        const selected = { ...ownedRequest, generation };
        const actual = yield* issuer.issue(selected);
        expect(actual).toEqual(ownedGrant(generation));
        const mount = kubernetesProjectedTokenMountFor(actual);
        expect(mount.mount.mountPath + "/token").toBe(actual.credentialFile);
        expect(mount.volume.name).toBe(actual.projectedVolume?.name);
        expect(yield* issuer.renew(selected, actual)).toEqual(actual);
      }
      expect((yield* issuer.issue(request)).credentialFile).toBe(
        "/var/run/tiara-preview/session-a/sheet-workflows-runner/token",
      );
      const before = calls;
      for (const patch of [
        { generation: 0 },
        { generation: -1 },
        { generation: 1.5 },
        { generation: Infinity },
        { generation: Number.MAX_SAFE_INTEGER + 1 },
        { sessionId: "../x" },
        { sessionId: "a/b" },
        { sessionId: "." },
        { sessionId: "" },
      ]) {
        expect(yield* Effect.isFailure(issuer.issue({ ...ownedRequest, ...patch }))).toBe(true);
      }
      for (const invalid of invalidOwnedGrants()) {
        expect(yield* Effect.isFailure(issuer.renew(ownedRequest, invalid))).toBe(true);
        expect(
          yield* Effect.isFailure(
            validatePreviewWorkloadCredentialGrant(ownedRequest, invalid, 20000),
          ),
        ).toBe(true);
        expect(() => kubernetesProjectedTokenMountFor(invalid)).toThrow(
          PreviewWorkloadCredentialError,
        );
      }
      expect(calls).toBe(before);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
function invalidOwnedGrants() {
  const current = ownedGrant(3);
  const legacy = current.projectedVolume.mountPath.replace("/3/", "/");
  return [
    {
      ...current,
      credentialFile: legacy + "/token",
      projectedVolume: { ...current.projectedVolume, mountPath: legacy },
    },
    { ...current, generation: 4 },
    { ...current, sessionId: "other" },
    { ...current, credentialFile: "/other" },
    ...[
      { name: "other" },
      { audience: "other" },
      { mountPath: "/other" },
      { expirationSeconds: 599 },
      { tokenPath: "other" },
    ].map((patch) => ({
      ...current,
      projectedVolume: Object.assign({}, current.projectedVolume, patch),
    })),
  ];
}

it.effect("rejects custom projection drift before registration and after renewal", () =>
  Effect.gen(function* () {
    const controller = yield* makePreviewSessionController(() => 10000);
    const calls: string[] = [];
    const { credentialClaims: _claims, ...legacy } = controller;
    const sessions: PreviewSessionControllerApi = {
      ...legacy,
      authorizeCredential: () => Effect.succeed(authorizedSession),
      authorizeCredentialIssue: () =>
        Effect.succeed({ session: authorizedSession, reservationId: "synthetic" }),
      releaseCredentialIssue: () => Effect.void,
      registerCredentialIdentity: () => Effect.die("unexpected registration"),
    };
    const previous = ownedGrant(3);
    const issuer = Layer.succeed(PreviewWorkloadCredentialIssuer, {
      issue: () =>
        Effect.sync(() => {
          calls.push("issue");
          return { ...previous, credentialFile: "/wrong" };
        }),
      renew: (_request, g) =>
        Effect.sync(() => {
          calls.push("renew");
          Object.assign(g.projectedVolume ?? {}, { mountPath: "/wrong" });
          return { ...g, issuedAt: 310000, expiresAt: 910000 };
        }),
      remove: () => Effect.die("unexpected cleanup"),
    });
    const env = Layer.merge(issuer, Layer.succeed(PreviewSessionController, sessions));
    const issue = (generation: number) =>
      issuePreviewWorkloadCredential({ ...ownedRequest, generation }, () => 10000).pipe(
        Effect.provide(env),
      );
    expect(yield* Effect.isFailure(issue(0))).toBe(true);
    expect(calls).toEqual([]);
    expect(yield* Effect.isFailure(issue(3))).toBe(true);
    const renew = (g: PreviewWorkloadCredentialGrant) =>
      renewPreviewWorkloadCredential(ownedRequest, g, () => 310000).pipe(Effect.provide(env));
    for (const invalid of invalidOwnedGrants())
      expect(yield* Effect.isFailure(renew(invalid))).toBe(true);
    expect(calls).toEqual(["issue"]);
    expect(yield* Effect.isFailure(renew(previous))).toBe(true);
    expect(previous).toEqual(ownedGrant(3));
    expect(calls).toEqual(["issue", "renew"]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
