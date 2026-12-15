import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { HttpClient } from "effect/unstable/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/unstable/reactivity";
import { beforeEach, vi } from "vitest";
import { acquireSheetWebZeroClient, settledSheetZeroClient } from "./sheetZero";

const instances = vi.hoisted(() => new Array<{ purge: () => void; close: () => void }>());

vi.mock("@rocicorp/zero", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rocicorp/zero")>()),
  Zero: class {
    readonly connection = { state: { subscribe: () => () => undefined } };
    readonly close = vi.fn();
    constructor(options: { onClientStateNotFound: () => void }) {
      instances.push({ purge: options.onClientStateNotFound, close: this.close });
    }
  },
}));

const options = {
  principalId: "dashboard-user",
  endpoint: new URL("https://zero.example.com"),
  workflowEndpoint: new URL("https://workflow.example.com"),
  accessToken: "test-token",
  httpClient: HttpClient.make(() => Effect.die("Unexpected HTTP request")),
};

describe("dashboard Zero recovery", () => {
  beforeEach(() => {
    instances.length = 0;
  });

  it("suspends a read started while the previous client is being replaced", () => {
    const registry = AtomRegistry.make();
    const original = acquireSheetWebZeroClient(options, vi.fn());
    const source = Atom.make(AsyncResult.waiting(AsyncResult.success(original.client)));
    const client = Atom.map(source, settledSheetZeroClient);
    const read = vi.fn();
    const query = Atom.make(
      Effect.fnUntraced(function* (get) {
        const current = yield* get.result(client);
        read(current);
        return current;
      }),
    );
    original.release();
    const unmount = registry.mount(query);
    expect(read).not.toHaveBeenCalled();
    const replacement = acquireSheetWebZeroClient(options, vi.fn());
    registry.set(source, AsyncResult.success(replacement.client));
    expect(read).toHaveBeenCalledExactlyOnceWith(replacement.client);
    unmount();
    registry.dispose();
    replacement.release();
  });

  it("rebinds live consumers once and ignores late notifications from a purged group", () => {
    const registry = AtomRegistry.make();
    const client = Atom.make((get) => {
      const lease = acquireSheetWebZeroClient(options, () => get.refreshSelf());
      get.addFinalizer(lease.release);
      return lease.client;
    });
    const unmount = registry.mount(client);
    const original = registry.get(client);
    const refresh = vi.fn();
    const shared = acquireSheetWebZeroClient(options, refresh);
    expect(shared.client).toBe(original);
    const released = vi.fn();
    acquireSheetWebZeroClient(options, released).release();

    const stale = instances[0];
    if (!stale) throw new Error("Expected a Zero client");
    stale.purge();
    const replacement = registry.get(client);
    expect(replacement).not.toBe(original);
    expect(replacement.sheet).not.toBe(original.sheet);
    expect(refresh).toHaveBeenCalledOnce();
    expect(released).not.toHaveBeenCalled();
    expect(stale.close).not.toHaveBeenCalled();
    shared.release();
    expect(stale.close).toHaveBeenCalledOnce();

    stale.purge();
    expect(registry.get(client)).toBe(replacement);
    expect(instances).toHaveLength(2);
    unmount();
    registry.dispose();
    expect(instances[1]?.close).toHaveBeenCalledOnce();
  });
});
