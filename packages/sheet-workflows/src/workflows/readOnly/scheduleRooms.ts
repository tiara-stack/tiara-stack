import { Effect, Match, Option, Predicate } from "effect";
import type { SchedulesLoadRoomsInput } from "sheet-workflow-contracts";
import type { TrustedSheetPersistence } from "sheet-zero-server/persistence";
import {
  missingConfigurationKey,
  resolveAuthoritativeSheetConfiguration,
} from "@/services/authoritativeSheetConfiguration";
import { makeUserScheduleProvider } from "../schedules/provider";
import type { UserScheduleView } from "../schedules/schema";
import { legacyScreenshotRooms } from "../screenshots/sourceProvider";
import {
  makeRunnerLocalSheetsClient,
  readSheetsValueRanges,
  scheduleConfigRange,
  valueRowsAt,
} from "../shared/runnerLocalSheets";

export const fillerRooms = (
  schedules: ReadonlyArray<
    Pick<UserScheduleView["schedules"][number], "channel" | "hour" | "break">
  >,
  start: number,
  end: number,
) => [
  ...new Set(
    schedules.flatMap((row) =>
      row.channel?.trim() && !row.break && row.hour !== null && row.hour >= start && row.hour <= end
        ? [row.channel.trim()]
        : [],
    ),
  ),
];

export const loadScheduleRooms = Effect.fn("schedules.loadRooms")(function* (
  persistence: TrustedSheetPersistence["Service"],
  { workspaceId, query }: SchedulesLoadRoomsInput,
) {
  const active = yield* resolveAuthoritativeSheetConfiguration(persistence, workspaceId);
  if (Option.isNone(active))
    return yield* Effect.fail({
      _tag: "ConfigurationMissing" as const,
      configuration: missingConfigurationKey(persistence),
    });
  const { spreadsheetId, configuration } = active.value;
  const makeError = (cause: unknown) => ({ cause });
  const sheets = makeRunnerLocalSheetsClient(makeError);
  const rooms = yield* Match.value(query).pipe(
    Match.when({ day: Match.number }, ({ day }) =>
      Effect.gen(function* () {
        if (configuration) {
          const names = configuration.schedules
            .filter((s) => s.day === day && Predicate.isNotUndefined(s.screenshotRange))
            .map((s) => s.channel.trim())
            .filter(Boolean);
          return [...new Set(names)];
        }
        const ranges = yield* readSheetsValueRanges({
          client: yield* sheets,
          spreadsheetId,
          ranges: [scheduleConfigRange],
          makeError,
        });
        return legacyScreenshotRooms(valueRowsAt(ranges, 0), day);
      }),
    ),
    Match.orElse(({ startHour, finishHour }) =>
      Effect.gen(function* () {
        const view = yield* makeUserScheduleProvider(yield* sheets).loadAll(
          spreadsheetId,
          configuration,
        );
        return fillerRooms(view.schedules, startHour, finishHour);
      }),
    ),
  );
  return { workspaceId, rooms };
});
