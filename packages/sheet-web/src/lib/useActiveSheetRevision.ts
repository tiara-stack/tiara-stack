import { useEffect, useState } from "react";
import { AsyncResult } from "effect/unstable/reactivity";
import type { SheetConfigurationRevision } from "sheet-domain";
import type { SheetConfigurationState } from "./sheetConfiguration";
import { resultValue } from "./asyncResult";

export const useActiveSheetRevision = (
  state:
    | Pick<SheetConfigurationState, "workspaceId" | "draftVersion" | "activeRevisionId">
    | undefined,
  history: AsyncResult.AsyncResult<ReadonlyArray<SheetConfigurationRevision>, unknown>,
) => {
  const workspaceId = state?.workspaceId;
  const draftVersion = state?.draftVersion;
  const revisionId = state?.activeRevisionId;
  const active = resultValue(history)?.find(
    (row) => row.workspaceId === workspaceId && row.revisionId === revisionId,
  );
  const [last, setLast] = useState<{
    revision: SheetConfigurationRevision;
    draftVersion: number;
  }>();
  // Only bridge a transient history outage for the same mounted draft.
  const cached =
    (history.waiting || AsyncResult.isFailure(history)) &&
    last &&
    last.draftVersion === draftVersion &&
    last.revision.workspaceId === workspaceId &&
    last.revision.revisionId === revisionId
      ? last.revision
      : undefined;
  const revision = active ?? cached;
  useEffect(() => {
    setLast(revision && draftVersion !== undefined ? { revision, draftVersion } : undefined);
  }, [revision, draftVersion]);

  return revision?.configuration;
};
