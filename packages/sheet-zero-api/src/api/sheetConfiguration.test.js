import { configurationPublicationDiagnostics } from "sheet-domain";
import { Schema } from "effect";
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
  return { tx, writes, audits, revision, configuration, current, reads };
};

for (const operation of ["activateSheetConfigurationRevision", "rollbackSheetConfiguration"]) {
  const endpoint = endpoints[operation];
  for (const endRow of [20, "sheet-end"]) {
    it(`${operation} restores the original rectangle ending at ${endRow} with value-free audit`, async () => {
      const { tx, writes, audits, configuration, revision, reads } = fixture(endRow);
      if (operation === "rollbackSheetConfiguration")
        reads.splice(2, 0, [{ metadata: { revisionId: "stored" }, deletedAt: null }]);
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

const warning = {
  severity: "warning",
  code: "InvalidRange",
  path: "schedules[0].visibleCell",
  message: "Legacy schedule visibility uses only the first cell of this range.",
};
const rejected = {
  severity: "error",
  code: "ProviderRejected",
  path: "spreadsheetId",
  message: "Sheet bindings are unverified. Check sharing and retry before publication.",
};
const workflow = {
  principalId: "sheet-workflows",
  visibilityKey: "service:sheet-workflows",
  ownerKey: "service:sheet-workflows",
  trustedWorkflowPersistence: true,
};

const publication = (operation, diagnostics, context = workflow, version = 4) => {
  const { tx, current, revision, configuration, reads, writes, audits } = fixture(20);
  current.diagnostics = diagnostics;
  if (diagnostics?.includes(warning)) {
    current.baselineDigest = "legacy-snapshot";
    current.source = {
      kind: "legacy",
      binding: {
        status: "bound",
        expectedTitle: "Settings",
        sheetId: 1,
        spreadsheetId: configuration.spreadsheetId,
        layoutVersion: "legacy-settings-layout-v1",
        scheduleTimeReference: configuration.event.scheduleTimeReference,
      },
    };
  }
  configuration.schedules[0].visibleCell = { startRow: 7, endRow: 8, startColumn: 2, endColumn: 3 };
  revision.configuration = structuredClone(configuration);
  const save = operation === "saveRevision";
  if (save) reads[1] = undefined;
  tx.mutate.configWorkspaceSheetRevision = {
    upsert: async (value) => {
      writes.push(value);
    },
  };
  const endpoint = save
    ? endpoints.saveSheetConfigurationRevision
    : endpoints.activateSheetConfigurationRevision;
  const input = {
    ...args,
    expectedBaselineDigest: current.baselineDigest,
    ...(version === null ? {} : { verifiedDraftVersion: version }),
    configuration,
    createdBy: "manager",
    createdAtEpochMs: 1,
  };
  return {
    current,
    writes,
    audits,
    reads,
    run: () =>
      endpoint.mutator({
        tx,
        ctx: context,
        args: Schema.decodeUnknownSync(endpoint.request)(input),
      }),
  };
};

for (const operation of ["saveRevision", "activate"]) {
  it(`${operation} keeps explicit Hour 1 at the previous Hour 49 anchor`, async () => {
    const { current, run, writes, audits } = publication(operation, []);
    current.source.scheduleTimeReference = { kind: "chapter-start", instantEpochMs: 0, hour: 49 };
    await run();
    const reference =
      operation === "activate"
        ? writes[0].source.scheduleTimeReference
        : writes[0].configuration.event.scheduleTimeReference;
    expect(reference).toEqual({ kind: "event-start", instantEpochMs: 0, hour: 1 });
    expect(JSON.stringify(audits)).not.toContain("instantEpochMs");
  });

  it(`${operation} accepts only the lossless visibility warning and verified provider recovery`, async () => {
    for (const diagnostics of [[warning], [rejected], [warning, rejected]]) {
      const { run, writes, audits } = publication(operation, diagnostics);
      await run();
      expect(writes).toHaveLength(1);
      if (operation === "activate")
        expect(writes[0].diagnostics).toEqual(diagnostics.filter((d) => d === warning));
      expect(audits).toHaveLength(1);
      expect(audits[0].operation).toBe(operation);
      expect(JSON.stringify(audits)).not.toContain("private-file");
    }
  });
  it(`${operation} cannot reuse verification for a different checkpoint or mapping`, async () => {
    const stale = publication(operation, [rejected]);
    stale.current.draftVersion++;
    await expect(stale.run()).rejects.toThrow(/changed in another session/);
    const mismatch = publication(operation, [rejected]);
    mismatch.current.draft = { ...mismatch.current.draft, spreadsheetId: "another-file" };
    await expect(mismatch.run()).rejects.toThrow(/current Sheet Configuration/);
    for (const attempt of [stale, mismatch]) {
      expect(attempt.writes).toEqual([]);
      expect(attempt.audits).toEqual([]);
    }
  });
  it(`${operation} fails closed on mixed, malformed and unverified diagnostics`, async () => {
    for (const attempt of [
      publication(operation, [rejected], ctx),
      publication(operation, [rejected], { ...workflow, trustedWorkflowPersistence: false }),
      publication(operation, [rejected], workflow, null),
      publication(operation, [rejected], workflow, 3),
      publication(operation, [rejected, { ...warning, severity: "error" }]),
      publication(operation, [warning, { ...warning, code: "DuplicateScheduleIdentity" }]),
      publication(operation, [{ ...warning, message: "Dropped schedule" }]),
      publication(operation, [{ ...warning, path: "schedules[0].fillRange" }]),
      publication(operation, [{ ...rejected, path: "users.userIds" }]),
      publication(operation, [{ ...rejected, extra: true }]),
      publication(operation, [null]),
      publication(operation, null),
    ]) {
      await expect(attempt.run()).rejects.toThrow(/diagnostics/);
      expect(attempt.writes).toEqual([]);
      expect(attempt.audits).toEqual([]);
    }
  });
}

it("keeps activation bound to the imported baseline even with a compatibility warning", async () => {
  const attempt = publication("activate", [warning], workflow, null);
  attempt.current.baselineDigest = "changed";
  await expect(attempt.run()).rejects.toThrow(/changed since it was imported/);
  expect(attempt.writes).toEqual([]);
  expect(attempt.audits).toEqual([]);
});

it("rejects a never-live rollback before changing the workspace or audit", async () => {
  const { tx, writes, audits, reads } = fixture(20);
  reads.splice(2, 0, [
    { metadata: { revisionId: "other" }, deletedAt: null },
    { metadata: { revisionId: "stored" }, deletedAt: 123 },
  ]);
  await expect(endpoints.rollbackSheetConfiguration.mutator({ tx, ctx, args })).rejects.toThrow(
    /previously active/,
  );
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});
for (const operation of ["activate", "rollback"]) {
  it("does not allow generic audit writes to manufacture " + operation + " evidence", async () => {
    const { tx, audits } = fixture(20);
    await expect(
      endpoints.recordSheetConfigurationAudit.mutator({
        tx,
        ctx,
        args: {
          ...args,
          operation,
          outcome: "succeeded",
          metadata: { revisionId: "stored" },
          reason: null,
        },
      }),
    ).rejects.toThrow(/reserved/);
    expect(audits).toEqual([]);
  });
}

it("keeps a deleted revision ID reserved so its history cannot transfer", async () => {
  const { reads, run, writes, audits } = publication("saveRevision", []);
  reads[1] = { deletedAt: 123 };
  await expect(run()).rejects.toThrow(/already exists/);
  expect(writes).toEqual([]);
  expect(audits).toEqual([]);
});

for (const { baselineDigest, baseRevisionId } of [
  { baselineDigest: null, baseRevisionId: null },
  { baselineDigest: "private-baseline", baseRevisionId: "private-base-revision" },
]) {
  it(`discard clears a matching ${baselineDigest === null ? "null" : "non-null"} baseline and retains live state and history with value-free audit`, async () => {
    const { tx, current, revision, writes, audits, reads } = fixture(20);
    Object.assign(current, { activeRevisionId: "live", baselineDigest, baseRevisionId });
    const expectedSource = structuredClone(current.source);
    const original = structuredClone(revision);
    reads.splice(1, 1);
    await endpoints.discardSheetConfigurationDraft.mutator({
      tx,
      ctx,
      args: { ...args, expectedBaselineDigest: baselineDigest },
    });
    expect(writes).toMatchObject([
      {
        source: expectedSource,
        activeRevisionId: "live",
        draftVersion: 5,
        draft: null,
        baseRevisionId: null,
        baselineDigest: null,
        diagnostics: [],
      },
    ]);
    expect(revision).toEqual(original);
    expect(audits).toMatchObject([{ operation: "discardDraft", metadata: { draftVersion: 5 } }]);
    expect(audits[0].metadata).toEqual({ draftVersion: 5 });
    expect(JSON.stringify(audits)).not.toMatch(
      /private-file|private-baseline|private-base-revision/,
    );
  });
}

for (const changed of [{ draftVersion: 5 }, { baselineDigest: "other" }]) {
  it("rejects discard after a change to " + Object.keys(changed)[0], async () => {
    const { tx, current, writes, audits } = fixture(20);
    Object.assign(current, changed);
    await expect(
      endpoints.discardSheetConfigurationDraft.mutator({ tx, ctx, args }),
    ).rejects.toThrow();
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });
}

const grid = (rowCount) => ({
  spreadsheetId: "private-file",
  tabs: [{ sheetId: 2, rowCount, columnCount: 10 }],
});
const gridDraft = async () => {
  const f = fixture(99);
  const { configuration, current, reads, tx, writes } = f;
  const hourRange = { startRow: 7, endRow: "sheet-end", startColumn: 1, endColumn: 2 };
  const users = { sheetId: 2, ...hourRange };
  configuration.users = { userIds: users, userSheetNames: users };
  configuration.schedules = [
    {
      ...configuration.schedules[0],
      hourRange,
      fillRange: { ...hourRange, endRow: 99 },
      overfillRange: hourRange,
      standbyRange: hourRange,
      visibleCell: { ...hourRange, endRow: 8 },
    },
  ];
  current.activeRevisionId = "live";
  current.draftVersion = 3;
  reads.splice(1);
  const diagnostics = configurationPublicationDiagnostics(configuration, [
    { ...grid(100).tabs[0], title: "Schedule" },
  ]);
  const endpoint = endpoints.upsertSheetConfigurationDraft;
  await endpoint.mutator({
    tx,
    ctx: workflow,
    args: Schema.decodeUnknownSync(endpoint.request)({
      ...args,
      expectedDraftVersion: 3,
      source: current.source,
      baseRevisionId: "live",
      legacyBinding: null,
      baselineDigest: null,
      draft: configuration,
      diagnostics,
    }),
  });
  const draft = writes[0];
  tx.mutate.configWorkspaceSheetRevision = {
    upsert: async (value) => {
      writes.push(value);
    },
  };
  const publish = (operation, proof = {}, context = workflow) => {
    const save = operation === "saveRevision";
    const target = save
      ? endpoints.saveSheetConfigurationRevision
      : endpoints.activateSheetConfigurationRevision;
    reads.splice(
      0,
      reads.length,
      draft,
      save ? undefined : (writes[1] ?? { configuration, revisionId: args.revisionId }),
    );
    return target.mutator({
      tx,
      ctx: context,
      args: Schema.decodeUnknownSync(target.request)({
        ...args,
        configuration,
        createdBy: "manager",
        createdAtEpochMs: 1,
        verifiedDraftVersion: 4,
        verifiedGrid: grid(99),
        ...proof,
      }),
    });
  };
  return { ...f, draft, publish };
};

it("publishes the stored 93/92 draft after a grid resize with no second draft save", async () => {
  const { draft, writes, audits, publish } = await gridDraft();
  expect(draft).toMatchObject({
    draftVersion: 4,
    diagnostics: [
      { code: "GridDimensionMismatch", message: "Expected 93 hour rows, got 92 fill rows." },
    ],
  });
  await expect(publish("saveRevision", { verifiedGrid: grid(100) })).rejects.toThrow(/diagnostics/);
  await publish("saveRevision");
  await publish("activate");
  expect(writes).toHaveLength(3);
  expect(writes[2]).toMatchObject({ activeRevisionId: args.revisionId, diagnostics: [] });
  expect(audits.map((a) => a.operation)).toEqual(["saveDraft", "saveRevision", "activate"]);
});

for (const action of ["saveRevision", "activate"]) {
  it(action + " requires trusted matching metadata for the identical checkpoint", async () => {
    const { draft, publish, writes, audits } = await gridDraft();
    await expect(publish(action, {}, ctx)).rejects.toThrow();
    for (const proof of [
      { verifiedDraftVersion: 3 },
      { verifiedDraftVersion: undefined },
      { verifiedGrid: undefined },
      { verifiedGrid: grid(100) },
      { verifiedGrid: { ...grid(99), tabs: [] } },
      { verifiedGrid: { ...grid(99), spreadsheetId: "other" } },
      { verifiedGrid: { ...grid(99), tabs: [...grid(99).tabs, ...grid(99).tabs] } },
    ]) {
      await expect(publish(action, proof)).rejects.toThrow(/diagnostics/);
    }
    draft.draftVersion = 5;
    await expect(publish(action)).rejects.toThrow();
    draft.draftVersion = 4;
    draft.draft = { ...draft.draft, spreadsheetId: "other" };
    await expect(publish(action)).rejects.toThrow();
    expect(writes).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });
  it(action + " never clears semantic range errors or malformed findings", async () => {
    const { draft, publish, writes, audits } = await gridDraft();
    const [finding] = draft.diagnostics;
    for (const invalid of [
      { ...finding, code: "InvalidRange" },
      { ...finding, path: "event" },
      { ...finding, message: "" },
    ]) {
      draft.diagnostics = [finding, invalid];
      await expect(publish(action)).rejects.toThrow(/diagnostics/);
    }
    expect(writes).toHaveLength(1);
    expect(audits).toHaveLength(1);
  });
}
