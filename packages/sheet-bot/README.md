# Request history rollout

The bot keeps the existing owner-and-number receipt for 30 days. Direct lookup and Check status continue to work for receipts written before deployment. My requests lists receipts indexed by upgraded writers only. Finish rolling out all bot replicas before counting the 30-day transition window. No keyspace scan or backfill runs on the request path. After the window, all legacy receipts have aged out. If indexing fails after saving a receipt, the reply warns the caller to keep the number. That receipt remains directly accessible but may never appear in the list.

Redis must allow scripts, sorted sets and expiry. Each owner has two keys under the bot prefix, `request-history:{owner}` and its `:expiry` companion. The hash tag keeps both in one cluster slot. Writers atomically upsert zero-score, 20-digit snowflakes and track cleanup deadlines separately. Reads page newest first with an exclusive cursor. Concurrent newer inserts appear on the next browse. Inactive indexes expire after 30 days. Each write removes up to 128 stale members. The receipt's own TTL and current authorization remain authoritative even when cleanup lags. Very large inaccessible histories can still hit the 15-second private timeout.

The in-process adapter serializes updates only within one process. Use Redis across replicas.

## Private spreadsheet verification

The bot submits `sheets.verifyMetadata` as the invoking user and observes that
invocation with the same identity. Deploy the workflow runner and API before the
bot. The runner uses its existing Google credentials and needs Viewer access to
the spreadsheet. Each verification fetches only the ID, title and tab names.
The bot requires no Google credentials. Verification leaves the draft and live
configuration unchanged. Snapshot reads still require a bound spreadsheet.

Preview a link or ID, then repeat the command with the same server and spreadsheet
and choose `full`, `stage` or `cancel`. Staging leaves both user ranges incomplete.
Use `/sheet status` to resume in SheetWeb.
