# Rolling out shared draft discard

Keep the workflow identity `sheetConfiguration.discardDraft` and wire version 1.
The original payload contains only the workspace and draft version. The decoder
preserves the missing key so an exact retry retains its canonical input and
invocation identity. A completed invocation keeps its recorded result. If an
old request still needs execution, authorization runs as usual and the operation
returns `DiscardReviewRequired` before attempting a discard. The existing
failure audit applies. Never fill the missing digest from current workspace data.

Deploy the Zero mutation guard and workflow workers before enabling the updated
bot and SheetWeb clients. Drain old workers before accepting new confirmations.
An old worker can ignore the additional field. Pause discard during a mixed
deployment or rollback. Refresh old browser sessions and start a new review
with a new invocation ID after a rejection. Do not change the payload of a retry.

Current clients send the reviewed draft version and an explicit baseline digest.
An explicit `null` means the review observed no baseline. The transaction checks
both fields against the current row. A conflict requires another review.
