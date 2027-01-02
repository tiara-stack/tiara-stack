import { Effect, Match, Option, Predicate, Schema } from "effect";
import {
  ScheduleTimeReferenceMetadata,
  scheduleTimeReferenceMetadataForEventFromSource,
  type ScheduleTimeReferenceEvent,
} from "./scheduleTime";

/** The current persisted representation of the web-native Sheet Configuration. */
export const sheetConfigurationSchemaVersion = 2 as const;
const legacySheetConfigurationSchemaVersion = 1 as const;

export const SheetConfigurationImportAttemptStatus = Schema.Literals([
  "running",
  "succeeded",
  "needs-review",
  "failed",
]);
export type SheetConfigurationImportAttemptStatus =
  typeof SheetConfigurationImportAttemptStatus.Type;

export const SheetConfigurationAuditOutcome = Schema.Literals([
  "succeeded",
  "invalid",
  "conflict",
  "denied",
  "failed",
]);
export type SheetConfigurationAuditOutcome = typeof SheetConfigurationAuditOutcome.Type;

const Identifier = Schema.Trimmed.check(Schema.isNonEmpty()).check(Schema.isMaxLength(256));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonEmptyText = Schema.Trimmed.check(Schema.isNonEmpty());
const maximumSheetColumnStart = 18_277;
const maximumSheetColumnEnd = 18_278;
const SheetColumnStart = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: maximumSheetColumnStart }),
);
const SheetColumnEnd = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: maximumSheetColumnEnd }),
);
const RowEnd = Schema.Union([NonNegativeInt, Schema.Literal("sheet-end")]);

/** A stable, zero-based, half-open rectangle in a Google Sheets GRID tab. */
export const SheetRange = Schema.Struct({
  sheetId: NonNegativeInt,
  startRow: NonNegativeInt,
  endRow: RowEnd,
  startColumn: SheetColumnStart,
  endColumn: SheetColumnEnd,
});
export type SheetRange = Schema.Schema.Type<typeof SheetRange>;

export const SheetRangeEnd = RowEnd;
export type SheetRangeEnd = Schema.Schema.Type<typeof SheetRangeEnd>;

export const SheetRangeCoordinates = Schema.Struct({
  startRow: NonNegativeInt,
  endRow: RowEnd,
  startColumn: SheetColumnStart,
  endColumn: SheetColumnEnd,
});
export type SheetRangeCoordinates = Schema.Schema.Type<typeof SheetRangeCoordinates>;

export const SheetRangeOrAuto = Schema.Union([SheetRangeCoordinates, Schema.Literal("auto")]);
export type SheetRangeOrAuto = Schema.Schema.Type<typeof SheetRangeOrAuto>;

/** Attaches a stable tab identity to coordinates at a provider boundary. */
export const sheetRangeFromCoordinates = (
  sheetId: number,
  coordinates: SheetRangeCoordinates,
): SheetRange => ({ sheetId, ...coordinates });

/** Removes the inherited tab identity from an entry-local range. */
export const sheetRangeCoordinatesFrom = ({
  sheetId: _sheetId,
  ...coordinates
}: SheetRange): SheetRangeCoordinates => coordinates;

export const LegacySourceBinding = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("unresolved"),
    expectedTitle: NonEmptyText,
  }),
  Schema.Struct({
    status: Schema.Literal("bound"),
    expectedTitle: NonEmptyText,
    spreadsheetId: Identifier,
    sheetId: NonNegativeInt,
    layoutVersion: Schema.optional(Identifier),
    /** Established separately so the legacy event timestamp remains an identity input. */
    scheduleTimeReference: Schema.optional(ScheduleTimeReferenceMetadata),
    scheduleTimeReferenceBaselineDigest: Schema.optional(Identifier),
  }),
]);
export type LegacySourceBinding = Schema.Schema.Type<typeof LegacySourceBinding>;

/** Migrates the pre-versioned legacy binding field before strict schema decoding. */
export const migrateLegacySourceBinding = (value: unknown): unknown => {
  if (!Predicate.isObject(value) || !Predicate.hasProperty(value, "layoutDigest")) return value;
  const { layoutDigest, ...binding } = value;
  return Predicate.hasProperty(value, "layoutVersion")
    ? binding
    : { ...binding, layoutVersion: layoutDigest };
};

/** Migrates a legacy source wrapper before strict schema decoding. */
export const migrateLegacySource = (value: unknown): unknown =>
  Predicate.isObject(value) && Predicate.hasProperty(value, "binding")
    ? { ...value, binding: migrateLegacySourceBinding(value.binding) }
    : value;

export const SheetConfigurationSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("legacy"),
    binding: LegacySourceBinding,
  }),
  Schema.Struct({
    kind: Schema.Literal("owned"),
    revisionId: Schema.NullOr(Identifier),
    scheduleTimeReference: Schema.optional(ScheduleTimeReferenceMetadata),
    scheduleTimeReferenceBaselineDigest: Schema.optional(Identifier),
  }),
]);
export type SheetConfigurationSource = Schema.Schema.Type<typeof SheetConfigurationSource>;

/** Returns the timing metadata owned by the selected Configuration Source. */
export const scheduleTimeReferenceMetadataForSource = (
  source: SheetConfigurationSource,
): typeof ScheduleTimeReferenceMetadata.Type | undefined =>
  Match.value(source).pipe(
    Match.when({ kind: "legacy" }, ({ binding }) =>
      Match.value(binding).pipe(
        Match.when({ status: "bound" }, ({ scheduleTimeReference }) => scheduleTimeReference),
        Match.when({ status: "unresolved" }, () => undefined),
        Match.exhaustive,
      ),
    ),
    Match.when({ kind: "owned" }, ({ scheduleTimeReference }) => scheduleTimeReference),
    Match.exhaustive,
  );

/** An owned draft can deliberately move Hour 1 to the live chapter anchor. */
export const scheduleTimeReferenceForDraft = (
  event: ScheduleTimeReferenceEvent,
  source: SheetConfigurationSource,
) => {
  const explicit = event.scheduleTimeReference;
  if (
    source.kind === "owned" &&
    explicit?.kind === "event-start" &&
    explicit.instantEpochMs === event.startTimeEpochMs
  )
    return explicit;
  return scheduleTimeReferenceMetadataForEventFromSource(
    event,
    scheduleTimeReferenceMetadataForSource(source),
  );
};

/** Returns the fresh-observation digest captured with an established source reference. */
export const scheduleTimeReferenceBaselineDigestForSource = (
  source: SheetConfigurationSource,
): string | undefined =>
  Match.value(source).pipe(
    Match.when({ kind: "legacy" }, ({ binding }) =>
      Match.value(binding).pipe(
        Match.when(
          { status: "bound" },
          ({ scheduleTimeReferenceBaselineDigest }) => scheduleTimeReferenceBaselineDigest,
        ),
        Match.when({ status: "unresolved" }, () => undefined),
        Match.exhaustive,
      ),
    ),
    Match.when(
      { kind: "owned" },
      ({ scheduleTimeReferenceBaselineDigest }) => scheduleTimeReferenceBaselineDigest,
    ),
    Match.exhaustive,
  );

const MonitorRange = Schema.Struct({
  ids: Schema.optional(SheetRange),
  names: Schema.optional(SheetRange),
});

export const SheetUsersConfiguration = Schema.Struct({
  userIds: SheetRange,
  userSheetNames: SheetRange,
  userNotes: Schema.optional(SheetRange),
  monitors: Schema.optional(MonitorRange),
  oshis: Schema.optional(SheetRange),
});
export type SheetUsersConfiguration = Schema.Schema.Type<typeof SheetUsersConfiguration>;

const TeamIsvConfiguration = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("combined"),
    range: SheetRangeCoordinates,
  }),
  Schema.Struct({
    kind: Schema.Literal("split"),
    lead: SheetRangeCoordinates,
    backline: SheetRangeCoordinates,
    talent: SheetRangeCoordinates,
  }),
]);
export type TeamIsvConfiguration = Schema.Schema.Type<typeof TeamIsvConfiguration>;

const TeamTagsConfiguration = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("constants"),
    values: Schema.Array(NonEmptyText),
  }),
  Schema.Struct({
    kind: Schema.Literal("ranges"),
    range: SheetRangeCoordinates,
  }),
]);
export type TeamTagsConfiguration = Schema.Schema.Type<typeof TeamTagsConfiguration>;

export const SheetTeamConfiguration = Schema.Struct({
  entryId: Identifier,
  /** The legacy team configuration name retained for team-submission routing. */
  name: Schema.optional(Identifier),
  sheetId: NonNegativeInt,
  teamName: Schema.Union([SheetRangeCoordinates, Schema.Literal("auto")]),
  userNames: SheetRangeCoordinates,
  isv: TeamIsvConfiguration,
  tags: TeamTagsConfiguration,
  oshiRange: Schema.optional(SheetRangeCoordinates),
});
export type SheetTeamConfiguration = Schema.Schema.Type<typeof SheetTeamConfiguration>;

export const SheetEventConfiguration = Schema.Struct({
  /** UTC milliseconds since Unix epoch. This is the JSON-safe instant representation. */
  startTimeEpochMs: Schema.Int,
  /** Optional explicit timing meaning. Older configurations omit this field. */
  scheduleTimeReference: Schema.optional(ScheduleTimeReferenceMetadata),
});
export type SheetEventConfiguration = Schema.Schema.Type<typeof SheetEventConfiguration>;

export const ScheduleEncoding = Schema.Literals(["none", "regex", "bold", "underline"]);
export type ScheduleEncoding = Schema.Schema.Type<typeof ScheduleEncoding>;

export const SheetScheduleConfiguration = Schema.Struct({
  entryId: Identifier,
  channel: NonEmptyText,
  day: PositiveInt,
  sheetId: NonNegativeInt,
  hourRange: SheetRangeCoordinates,
  breakRange: SheetRangeOrAuto,
  monitorRange: Schema.optional(SheetRangeCoordinates),
  encoding: ScheduleEncoding,
  fillRange: SheetRangeCoordinates,
  overfillRange: SheetRangeCoordinates,
  standbyRange: SheetRangeCoordinates,
  screenshotRange: Schema.optional(SheetRangeCoordinates),
  noteRange: Schema.optional(SheetRangeCoordinates),
  visibleCell: SheetRangeCoordinates,
});
export type SheetScheduleConfiguration = Schema.Schema.Type<typeof SheetScheduleConfiguration>;

export const SheetRunnerInterval = Schema.Struct({
  start: NonNegativeInt,
  end: NonNegativeInt,
});
export type SheetRunnerInterval = Schema.Schema.Type<typeof SheetRunnerInterval>;

export const SheetRunnerConfiguration = Schema.Struct({
  entryId: Identifier,
  name: NonEmptyText,
  hours: Schema.Array(SheetRunnerInterval),
});
export type SheetRunnerConfiguration = Schema.Schema.Type<typeof SheetRunnerConfiguration>;

const sheetConfigurationFields = {
  spreadsheetId: Identifier,
  users: SheetUsersConfiguration,
  teams: Schema.Array(SheetTeamConfiguration),
  schedules: Schema.Array(SheetScheduleConfiguration),
  runners: Schema.Array(SheetRunnerConfiguration),
} as const;

const LegacyWebSheetConfiguration = Schema.Struct({
  schemaVersion: Schema.Literal(legacySheetConfigurationSchemaVersion),
  ...sheetConfigurationFields,
  event: Schema.Struct({
    startTimeEpochMs: Schema.Int,
  }),
});

export const CurrentWebSheetConfiguration = Schema.Struct({
  schemaVersion: Schema.Literal(sheetConfigurationSchemaVersion),
  ...sheetConfigurationFields,
  event: SheetEventConfiguration,
});
export type CurrentWebSheetConfiguration = Schema.Schema.Type<typeof CurrentWebSheetConfiguration>;

/** Accepts both persisted versions while new writers emit version 2. */
export const WebSheetConfiguration = Schema.Union([
  LegacyWebSheetConfiguration,
  CurrentWebSheetConfiguration,
]);
export type WebSheetConfiguration = Schema.Schema.Type<typeof WebSheetConfiguration>;

/** Returns explicit timing metadata carried by the current configuration representation. */
export const scheduleTimeReferenceMetadataForConfiguration = (
  configuration: WebSheetConfiguration,
): typeof ScheduleTimeReferenceMetadata.Type | undefined =>
  Match.value(configuration).pipe(
    Match.when({ schemaVersion: legacySheetConfigurationSchemaVersion }, () => undefined),
    Match.when(
      { schemaVersion: sheetConfigurationSchemaVersion },
      ({ event }) => event.scheduleTimeReference,
    ),
    Match.exhaustive,
  );

/** Adds the current schema marker to a version-1 configuration without changing its values. */
export const migrateWebSheetConfiguration = (value: unknown): unknown =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "schemaVersion") &&
  value.schemaVersion === legacySheetConfigurationSchemaVersion
    ? { ...value, schemaVersion: sheetConfigurationSchemaVersion }
    : value;

/** Decodes a configuration for a write boundary after upgrading older persisted values. */
export const decodeCurrentWebSheetConfiguration = (value: unknown): CurrentWebSheetConfiguration =>
  Schema.decodeUnknownSync(CurrentWebSheetConfiguration)(migrateWebSheetConfiguration(value), {
    onExcessProperty: "error",
  });

export const SheetConfigurationRevision = Schema.Struct({
  revisionId: Identifier,
  workspaceId: Identifier,
  createdAtEpochMs: Schema.Int,
  createdBy: Identifier,
  configuration: WebSheetConfiguration,
});
export type SheetConfigurationRevision = Schema.Schema.Type<typeof SheetConfigurationRevision>;

// These exact messages also identify diagnostics persisted before publication retries.
export const legacyVisibilityWarningMessage =
  "Legacy schedule visibility uses only the first cell of this range.";
export const unverifiedSheetBindingsMessage =
  "Sheet bindings are unverified. Check sharing and retry before publication.";

export const SheetConfigurationDiagnosticCode = Schema.Literals([
  "InvalidSchema",
  "InvalidRange",
  "GridDimensionMismatch",
  "MissingPairedRange",
  "DuplicateScheduleIdentity",
  "TooManyTeams",
  "InvalidRunnerInterval",
  "LegacySourceUnresolved",
  "LegacyHeadersChanged",
  "LegacySourceChanged",
  "SheetMissing",
  "SheetOutOfBounds",
  "UnsupportedSheetType",
  "Conflict",
  "ProviderRejected",
  "ScheduleTimeReferenceUnresolved",
]);
export type SheetConfigurationDiagnosticCode = Schema.Schema.Type<
  typeof SheetConfigurationDiagnosticCode
>;

export const SheetConfigurationDiagnostic = Schema.Struct({
  code: SheetConfigurationDiagnosticCode,
  path: Schema.String,
  message: Schema.String,
  severity: Schema.Literals(["error", "warning"]),
});
export type SheetConfigurationDiagnostic = Schema.Schema.Type<typeof SheetConfigurationDiagnostic>;

export const decodeSheetDiagnostics = Schema.decodeUnknownOption(
  Schema.Array(SheetConfigurationDiagnostic),
  {
    onExcessProperty: "error",
  },
);

const isLegacyVisibilityWarning = Schema.is(
  Schema.Struct({
    severity: Schema.Literal("warning"),
    code: Schema.Literal("InvalidRange"),
    path: Schema.String.check(Schema.isPattern(/^schedules\[(?:0|[1-9]\d*)\]\.visibleCell$/u)),
    message: Schema.Literal(legacyVisibilityWarningMessage),
  }),
);

const isUnverifiedBinding = Schema.is(
  Schema.Struct({
    severity: Schema.Literal("error"),
    code: Schema.Literal("ProviderRejected"),
    path: Schema.Literal("spreadsheetId"),
    message: Schema.Literal(unverifiedSheetBindingsMessage),
  }),
);

// Only row-count diagnostics emitted for grid-dependent pairs can be refreshed.
// Ordinary InvalidRange errors (including closed ranges and width) require edits.
export const isGridDimensionMismatch = Schema.is(
  Schema.Struct({
    severity: Schema.Literal("error"),
    code: Schema.Literal("GridDimensionMismatch"),
    path: Schema.String.check(
      Schema.isPattern(
        /^(?:users\.(?:userSheetNames|userNotes|monitors\.names)|schedules\[(?:0|[1-9]\d*)\]\.(?:fill|break|monitor|overfill|standby|note)Range)$/u,
      ),
    ),
    message: Schema.NonEmptyString,
  }),
);

// Return the diagnostics that may survive publication, or undefined if any block it.
// Persistence must independently establish trusted verification for the same checkpoint.
export const sheetPublicationDiagnostics = (
  value: unknown,
  verified: boolean,
  gridVerified = false,
) => {
  const decoded = decodeSheetDiagnostics(value);
  if (Option.isNone(decoded)) return undefined;
  const retained = verified
    ? decoded.value.filter(
        (diagnostic) =>
          !isUnverifiedBinding(diagnostic) &&
          !(gridVerified && isGridDimensionMismatch(diagnostic)),
      )
    : decoded.value;
  return retained.every(isLegacyVisibilityWarning) ? retained : undefined;
};

export const SheetConfigurationDraft = Schema.Struct({
  workspaceId: Identifier,
  draftVersion: NonNegativeInt,
  baseRevisionId: Schema.NullOr(Identifier),
  baselineDigest: Schema.NullOr(Identifier),
  source: SheetConfigurationSource,
  configuration: Schema.NullOr(WebSheetConfiguration),
  diagnostics: Schema.Array(SheetConfigurationDiagnostic),
  updatedAtEpochMs: Schema.Int,
});
export type SheetConfigurationDraft = Schema.Schema.Type<typeof SheetConfigurationDraft>;

const isValidRange = (range: SheetRange): boolean =>
  range.endColumn > range.startColumn &&
  (range.endRow === "sheet-end" || range.endRow > range.startRow);

// Keep parsed provider ranges inside the same practical row bound used by calculation reads.
const maximumSheetRow = 10_000_000;

const isWithinSheetRowBounds = (range: Pick<SheetRange, "startRow" | "endRow">): boolean =>
  Number.isInteger(range.startRow) &&
  range.startRow >= 0 &&
  range.startRow < maximumSheetRow &&
  Number.isInteger(range.endRow === "sheet-end" ? range.startRow : range.endRow) &&
  (range.endRow === "sheet-end" || range.endRow <= maximumSheetRow);

const diagnostic = (
  code: SheetConfigurationDiagnosticCode,
  path: string,
  message: string,
): SheetConfigurationDiagnostic => ({ code, path, message, severity: "error" });

type VisibilityPolicy = "single-cell" | "stored-first-cell";

const rangeDiagnostics = (
  path: string,
  range: SheetRange,
  visibility: VisibilityPolicy,
): ReadonlyArray<SheetConfigurationDiagnostic> => {
  if (!isValidRange(range) || !isWithinSheetRowBounds(range)) {
    return [
      diagnostic(
        "InvalidRange",
        path,
        "The range must be a non-empty half-open rectangle within the supported sheet bounds.",
      ),
    ];
  }
  if (
    visibility === "single-cell" &&
    path.endsWith(".visibleCell") &&
    (range.endRow !== range.startRow + 1 || range.endColumn !== range.startColumn + 1)
  ) {
    return [
      diagnostic("InvalidRange", path, "Schedule visibility must reference exactly one cell."),
    ];
  }
  return [];
};

/** Returns every persisted range as a tab-qualified range for provider validation. */
export const sheetConfigurationRanges = (configuration: WebSheetConfiguration) => {
  const ranges: Array<readonly [string, SheetRange]> = [
    ["users.userIds", configuration.users.userIds],
    ["users.userSheetNames", configuration.users.userSheetNames],
  ];
  const add = (path: string, range: SheetRange | undefined) => {
    if (range !== undefined) ranges.push([path, range]);
  };
  const addLocal = (path: string, sheetId: number, range: SheetRangeCoordinates | undefined) => {
    if (range !== undefined) add(path, sheetRangeFromCoordinates(sheetId, range));
  };
  add("users.userNotes", configuration.users.userNotes);
  add("users.monitors.ids", configuration.users.monitors?.ids);
  add("users.monitors.names", configuration.users.monitors?.names);
  add("users.oshis", configuration.users.oshis);
  configuration.teams.forEach((team, index) => {
    addLocal(
      `teams[${index}].teamName`,
      team.sheetId,
      team.teamName === "auto" ? undefined : team.teamName,
    );
    addLocal(`teams[${index}].userNames`, team.sheetId, team.userNames);
    Match.value(team.isv).pipe(
      Match.discriminator("kind")("split", ({ lead, backline, talent }) => {
        addLocal(`teams[${index}].isv.lead`, team.sheetId, lead);
        addLocal(`teams[${index}].isv.backline`, team.sheetId, backline);
        addLocal(`teams[${index}].isv.talent`, team.sheetId, talent);
      }),
      Match.discriminator("kind")("combined", ({ range }) => {
        addLocal(`teams[${index}].isv.range`, team.sheetId, range);
      }),
      Match.exhaustive,
    );
    addLocal(
      `teams[${index}].tags`,
      team.sheetId,
      Match.value(team.tags).pipe(
        Match.discriminator("kind")("ranges", ({ range }) => range),
        Match.orElse(() => undefined),
      ),
    );
    addLocal(`teams[${index}].oshiRange`, team.sheetId, team.oshiRange);
  });
  configuration.schedules.forEach((schedule, index) => {
    addLocal(`schedules[${index}].hourRange`, schedule.sheetId, schedule.hourRange);
    if (schedule.breakRange !== "auto") {
      addLocal(`schedules[${index}].breakRange`, schedule.sheetId, schedule.breakRange);
    }
    addLocal(`schedules[${index}].monitorRange`, schedule.sheetId, schedule.monitorRange);
    addLocal(`schedules[${index}].fillRange`, schedule.sheetId, schedule.fillRange);
    addLocal(`schedules[${index}].overfillRange`, schedule.sheetId, schedule.overfillRange);
    addLocal(`schedules[${index}].standbyRange`, schedule.sheetId, schedule.standbyRange);
    addLocal(`schedules[${index}].screenshotRange`, schedule.sheetId, schedule.screenshotRange);
    addLocal(`schedules[${index}].noteRange`, schedule.sheetId, schedule.noteRange);
    addLocal(`schedules[${index}].visibleCell`, schedule.sheetId, schedule.visibleCell);
  });
  return ranges;
};

/** Validates cross-field configuration rules after schema decoding has completed. */
const configurationDiagnostics = (
  configuration: WebSheetConfiguration,
  visibility: VisibilityPolicy,
): ReadonlyArray<SheetConfigurationDiagnostic> => {
  const diagnostics = sheetConfigurationRanges(configuration).flatMap(([path, range]) =>
    rangeDiagnostics(path, range, visibility),
  );
  configuration.runners.forEach((runner, runnerIndex) => {
    runner.hours.forEach((interval, intervalIndex) => {
      if (interval.start > interval.end) {
        diagnostics.push(
          diagnostic(
            "InvalidRunnerInterval",
            `runners[${runnerIndex}].hours[${intervalIndex}]`,
            "Runner hour intervals must end at or after their start.",
          ),
        );
      }
    });
  });
  if (configuration.teams.length > 32) {
    diagnostics.push(
      diagnostic("TooManyTeams", "teams", "A configuration can contain at most 32 teams."),
    );
  }
  const entryIds = new Set<string>();
  for (const [collection, entries] of [
    ["teams", configuration.teams],
    ["schedules", configuration.schedules],
    ["runners", configuration.runners],
  ] as const) {
    entries.forEach(({ entryId }, index) => {
      if (entryIds.has(entryId)) {
        diagnostics.push(
          diagnostic(
            "InvalidSchema",
            `${collection}[${index}].entryId`,
            "Entry IDs must be unique across teams, schedules, and runners.",
          ),
        );
      }
      entryIds.add(entryId);
    });
  }
  if (
    (configuration.users.monitors?.ids === undefined) !==
    (configuration.users.monitors?.names === undefined)
  ) {
    diagnostics.push(
      diagnostic(
        "MissingPairedRange",
        "users.monitors",
        "Monitor ID and monitor name ranges must be configured together.",
      ),
    );
  }
  const scheduleTimeReference = scheduleTimeReferenceMetadataForConfiguration(configuration);
  if (
    scheduleTimeReference !== undefined &&
    scheduleTimeReference.instantEpochMs !== configuration.event.startTimeEpochMs
  ) {
    diagnostics.push(
      diagnostic(
        "InvalidSchema",
        "event.scheduleTimeReference",
        "The timing reference instant must match the event configuration timestamp.",
      ),
    );
  }
  const scheduleIdentities = new Set<string>();
  configuration.schedules.forEach((schedule, index) => {
    const identity = `${schedule.channel}\u0000${schedule.day}`;
    if (scheduleIdentities.has(identity)) {
      diagnostics.push(
        diagnostic(
          "DuplicateScheduleIdentity",
          `schedules[${index}]`,
          "Schedule channel and day must be unique.",
        ),
      );
    }
    scheduleIdentities.add(identity);
  });
  return diagnostics;
};

export const validateDecodedWebSheetConfiguration = (configuration: WebSheetConfiguration) =>
  configurationDiagnostics(configuration, "single-cell");

// Older immutable revisions stored rectangles whose first cell controls visibility.
// Keep the original coordinates for fresh binding checks and history comparisons.
export const validateStoredSheetConfigurationRevision = (configuration: WebSheetConfiguration) =>
  configurationDiagnostics(configuration, "stored-first-cell");

/** Returns structured diagnostics without throwing on untrusted draft or import data. */
export const validateWebSheetConfiguration = (
  input: unknown,
): Effect.Effect<ReadonlyArray<SheetConfigurationDiagnostic>> =>
  Schema.decodeUnknownEffect(WebSheetConfiguration)(input, { onExcessProperty: "error" }).pipe(
    Effect.map(validateDecodedWebSheetConfiguration),
    Effect.catch((error) =>
      Effect.succeed([
        diagnostic(
          "InvalidSchema",
          "configuration",
          Schema.isSchemaError(error)
            ? `The configuration does not match the current schema version: ${error.message}`
            : "The configuration does not match the current schema version.",
        ),
      ]),
    ),
  );

/** Merges overlapping or adjacent inclusive runner intervals deterministically. */
export const normalizeRunnerIntervals = (
  intervals: ReadonlyArray<SheetRunnerInterval>,
): ReadonlyArray<SheetRunnerInterval> => {
  const sorted = [...intervals]
    .filter(({ start, end }) => start <= end)
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const normalized: Array<SheetRunnerInterval> = [];
  for (const interval of sorted) {
    const previous = normalized.at(-1);
    if (previous !== undefined && interval.start <= previous.end + 1) {
      normalized[normalized.length - 1] = {
        ...previous,
        end: Math.max(previous.end, interval.end),
      };
    } else {
      normalized.push({ ...interval });
    }
  }
  return normalized;
};

export const normalizeConfiguration = (
  configuration: WebSheetConfiguration,
): WebSheetConfiguration => ({
  ...configuration,
  users: {
    ...configuration.users,
  },
  teams: configuration.teams.map((team) =>
    team.tags.kind === "constants"
      ? {
          ...team,
          tags: {
            kind: "constants",
            values: [...new Set(team.tags.values.map((value) => value.trim()).filter(Boolean))],
          },
        }
      : { ...team },
  ),
  schedules: configuration.schedules.map((schedule) => ({ ...schedule })),
  runners: configuration.runners.map((runner) => ({
    ...runner,
    hours: normalizeRunnerIntervals(runner.hours),
  })),
});

const unquotedSheetTitle = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const cellReferenceSheetTitle = /^[A-Za-z]{1,3}[1-9]\d*$/u;

export const sheetColumnLabel = (zeroBasedIndex: number): string => {
  let value = zeroBasedIndex + 1;
  let label = "";
  while (value > 0) {
    const remainder = (value - 1) % 26;
    label = `${String.fromCharCode(65 + remainder)}${label}`;
    value = Math.floor((value - 1) / 26);
  }
  return label;
};

const columnIndex = (label: string): number => {
  let value = 0;
  for (const character of label.toUpperCase()) {
    value = value * 26 + character.charCodeAt(0) - 64;
  }
  return value - 1;
};

const quoteSheetTitle = (title: string): string =>
  unquotedSheetTitle.test(title) && !cellReferenceSheetTitle.test(title)
    ? title
    : `'${title.replaceAll("'", "''")}'`;

/** Formats a stable range as a tab-qualified A1 reference for provider calls and UI labels. */
export const formatSheetRange = (sheetTitle: string, range: SheetRange): string => {
  if (!isValidRange(range)) {
    throw new RangeError("The range must have a non-empty half-open rectangle.");
  }
  const start = `${sheetColumnLabel(range.startColumn)}${range.startRow + 1}`;
  const endRow = range.endRow === "sheet-end" ? "" : String(range.endRow);
  const end = `${sheetColumnLabel(range.endColumn - 1)}${endRow}`;
  return `${quoteSheetTitle(sheetTitle)}!${start}:${end}`;
};

/** Formats a range when valid, returning undefined for an invalid persisted value. */
export const formatSheetRangeOption = (sheetTitle: string, range: SheetRange): string | undefined =>
  isValidRange(range) ? formatSheetRange(sheetTitle, range) : undefined;

const a1Pattern =
  /^(?:'((?:[^']|'')+)'|([^!]+))!\$?([A-Z]+)(?:\$?(\d+))?(?::\$?([A-Z]+)(?:\$?(\d+))?)?$/iu;

const parseSheetRangeInput = (input: string) => {
  const match = a1Pattern.exec(input.trim());
  if (match === null) return undefined;
  const title = (match[1] ?? match[2])?.replaceAll("''", "'");
  if (title === undefined || /[\p{Cc}]/u.test(title)) return undefined;
  return { match, title };
};

/** Returns the tab title from a tab-qualified A1 range without resolving its sheet identity. */
export const sheetTitleFromRange = (input: string): string | undefined =>
  parseSheetRangeInput(input)?.title;

/** Parses exactly one contiguous tab-qualified A1 range into the canonical coordinates. */
export const parseSheetRange = (input: string, sheetId: number): SheetRange | undefined => {
  const parsed = parseSheetRangeInput(input);
  if (parsed === undefined) return undefined;
  const { match } = parsed;
  const startColumnText = match[3];
  const startRowText = match[4];
  if (startColumnText === undefined || startRowText === undefined) {
    return undefined;
  }
  const startColumn = columnIndex(startColumnText);
  const startRow = Number(startRowText) - 1;
  const endColumn = columnIndex(match[5] ?? startColumnText) + 1;
  const endRow: number | "sheet-end" =
    match[5] === undefined // oxlint-disable-line no-nested-ternary -- inherited master site
      ? startRow + 1
      : match[6] === undefined || match[6] === ""
        ? "sheet-end"
        : Number(match[6]);
  const range = { sheetId, startRow, endRow, startColumn, endColumn };
  if (
    startColumn < 0 ||
    startColumn > maximumSheetColumnStart ||
    endColumn > maximumSheetColumnEnd ||
    !isValidRange(range) ||
    !isWithinSheetRowBounds(range)
  ) {
    return undefined;
  }
  return range;
};

export const sourceForLegacySettings = (
  expectedTitle = "Thee's Sheet Settings",
): SheetConfigurationSource => ({
  kind: "legacy",
  binding: { status: "unresolved", expectedTitle },
});

export const configurationBindingDiagnostics = (
  configuration: typeof WebSheetConfiguration.Type,
  tabs: ReadonlyArray<{
    readonly sheetId: number;
    readonly title: string;
    readonly rowCount: number;
    readonly columnCount: number;
  }>,
): ReadonlyArray<typeof SheetConfigurationDiagnostic.Type> => {
  const tabsById = new Map(tabs.map((tab) => [tab.sheetId, tab] as const));
  const diagnostics: Array<typeof SheetConfigurationDiagnostic.Type> = [];
  for (const [path, range] of sheetConfigurationRanges(configuration)) {
    const tab = tabsById.get(range.sheetId);
    if (tab === undefined) {
      diagnostics.push({
        code: "SheetMissing",
        path,
        message: `The configured sheet tab ${range.sheetId} is missing or was recreated.`,
        severity: "error",
      });
      continue;
    }
    const endRowOutOfBounds = range.endRow !== "sheet-end" && range.endRow > tab.rowCount;
    const rowStartOutOfBounds = range.startRow >= tab.rowCount;
    const columnOutOfBounds =
      range.startColumn >= tab.columnCount || range.endColumn > tab.columnCount;
    if (rowStartOutOfBounds || endRowOutOfBounds || columnOutOfBounds) {
      diagnostics.push({
        code: "SheetOutOfBounds",
        path,
        message: `The configured range is outside the current bounds of ${tab.title}.`,
        severity: "error",
      });
    }
  }
  return diagnostics;
};

export const starterSheetConfiguration = (spreadsheetId: string): WebSheetConfiguration => {
  const range = {
    sheetId: 0,
    startRow: 7,
    endRow: "sheet-end",
    startColumn: 0,
    endColumn: 0,
  } as const;
  return {
    schemaVersion: 1 as const,
    spreadsheetId,
    users: { userIds: range, userSheetNames: range },
    teams: [],
    schedules: [],
    runners: [],
    event: { startTimeEpochMs: 0 },
  };
};

export const replacementProgressDiagnostic = (
  approved: number,
  total: number,
): SheetConfigurationDiagnostic => ({
  code: "Conflict",
  severity: "error",
  path: "spreadsheetId",
  message: `Replacement review: ${approved} of ${total} approved. Resume with /sheet connect.`,
});
