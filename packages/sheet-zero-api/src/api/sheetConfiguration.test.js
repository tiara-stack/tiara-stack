import { expect, it } from "@effect/vitest";
import { makeSheetConfigurationGroup } from "./sheetConfiguration";
import { defaultSuccessSchemas } from "./successSchemas";

const endpoints = makeSheetConfigurationGroup(defaultSuccessSchemas).endpoints;
const args = {
  workspaceId: "workspace",
  revisionId: "stored",
  expectedDraftVersion: 4,
  expectedBaselineDigest: null,
  invocationId: "restore",
  effectivePrincipal: null,
  actorProvenance: null,
};
const ctx = { principalId: "manager", visibilityKey: "account:manager" };

const fixture = (endRow) => {
  const range = { startRow: 7, endRow, startColumn: 2, endColumn: 4 };
  const users = { sheetId: 2, ...range };
  const configuration = {
    schemaVersion: 2,
    spreadsheetId: "private-file",
    event: {
      startTimeEpochMs: 0,
      scheduleTimeReference: { kind: "event-start", instantEpochMs: 0, hour: 1 },
    },
    users: { userIds: users, userSheetNames: users },
    teams: [],
    runners: [],
    schedules: [
      {
        entryId: "schedule",
        channel: "main",
        day: 1,
        sheetId: 2,
        hourRange: range,
        breakRange: "auto",
        encoding: "none",
        fillRange: range,
        overfillRange: range,
        standbyRange: range,
        visibleCell: { ...range },
      },
    ],
  };
  const current = {
    source: { kind: "owned", revisionId: "live" },
    draftVersion: 4,
    draft: configuration,
    diagnostics: [],
    baselineDigest: null,
    legacyBinding: null,
    createdAt: 0,
  };
  const revision = { configuration: structuredClone(configuration) };
  const reads = [current, revision, undefined];
  const writes = [];
  const audits = [];
  const tx = {
    run: async () => reads.shift(),
    mutate: {
      configWorkspaceSheet: {
        upsert: async (value) => {
          writes.push(value);
        },
      },
      auditSheetConfiguration: {
        upsert: async (value) => {
          audits.push(value);
        },
      },
    },
  };
  return { tx, writes, audits, revision, configuration };
};

for (const operation of ["activateSheetConfigurationRevision", "rollbackSheetConfiguration"]) {
  const endpoint = endpoints[operation];
  for (const endRow of [20, "sheet-end"]) {
    it(`${operation} restores the original rectangle ending at ${endRow} with value-free audit`, async () => {
      const { tx, writes, audits, configuration, revision } = fixture(endRow);
      const original = structuredClone(configuration);
      await endpoint.mutator({ tx, ctx, args });
      expect(writes).toMatchObject([
        { draftVersion: 5, activeRevisionId: "stored", draft: original },
      ]);
      expect(revision.configuration).toEqual(original);
      expect(audits).toHaveLength(1);
      expect(audits[0].metadata).toEqual({
        revisionId: "stored",
        draftVersion: operation === "activateSheetConfigurationRevision" ? 4 : 5,
      });
      expect(JSON.stringify(audits)).not.toContain("private-file");
    });
  }
  it(`${operation} rejects malformed stored visibility before writing`, async () => {
    const { tx, configuration, revision, writes, audits } = fixture("sheet-end");
    configuration.schedules[0].visibleCell.endColumn = 2;
    revision.configuration = structuredClone(configuration);
    await expect(endpoint.mutator({ tx, ctx, args })).rejects.toThrow(
      /not valid|invalid configuration/,
    );
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });
  it(`${operation} rejects a stale checkpoint before writing`, async () => {
    const { tx, writes, audits } = fixture("sheet-end");
    await expect(
      endpoint.mutator({ tx, ctx, args: { ...args, expectedDraftVersion: 3 } }),
    ).rejects.toThrow(/changed in another session/);
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });
}

it("does not re-save a historical visibility rectangle as a new revision", async () => {
  const { tx, configuration, writes, audits } = fixture("sheet-end");
  await expect(
    endpoints.saveSheetConfigurationRevision.mutator({
      tx,
      ctx,
      args: { ...args, configuration, createdBy: "manager", createdAtEpochMs: 1 },
    }),
  ).rejects.toThrow(/not valid/);
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});
