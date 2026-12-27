# Request history rollout

The bot keeps the existing owner-and-number receipt for 30 days. Direct lookup and Check status continue to work for receipts written before deployment. My requests lists receipts indexed by upgraded writers only. Finish rolling out all bot replicas before counting the 30-day transition window. No keyspace scan or backfill runs on the request path. After the window, all legacy receipts have aged out. If indexing fails after saving a receipt, the reply warns the caller to keep the number. That receipt remains directly accessible but may never appear in the list.

Redis must allow scripts, sorted sets and expiry. Each owner has two keys under the bot prefix, `request-history:{owner}` and its `:expiry` companion. The hash tag keeps both in one cluster slot. Writers atomically upsert zero-score, 20-digit snowflakes and track cleanup deadlines separately. Reads page newest first with an exclusive cursor. Concurrent newer inserts appear on the next browse. Inactive indexes expire after 30 days. Each write removes up to 128 stale members. The receipt's own TTL and current authorization remain authoritative even when cleanup lags. Very large inaccessible histories can still hit the 15-second private timeout.

The in-process adapter serializes updates only within one process. Use Redis across replicas.

## Private spreadsheet verification

For `/sheet connect`, configure Google Application Default Credentials for the bot
with Viewer access to the same spreadsheets as the workflow reader. The bot
requests the read-only Sheets scope and fetches only the spreadsheet ID, title
and tab names. Without credentials verification fails closed. The workflow
independently checks the spreadsheet before saving the pending draft.

Preview a link or ID, then repeat the command with the same server and spreadsheet
and choose `full`, `stage` or `cancel`. Staging leaves both user ranges incomplete.
Use `/sheet status` to resume in SheetWeb.
