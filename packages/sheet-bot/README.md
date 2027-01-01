# Request history rollout

The bot keeps the existing owner-and-number receipt for 30 days. Direct lookup and Check status continue to work for receipts written before deployment. My requests lists receipts indexed by upgraded writers only. Finish rolling out all bot replicas before counting the 30-day transition window. No keyspace scan or backfill runs on the request path. After the window, all legacy receipts have aged out. If indexing fails after saving a receipt, the reply warns the caller to keep the number. That receipt remains directly accessible but may never appear in the list.

Redis must allow scripts, sorted sets and expiry. Each owner has two keys under the bot prefix, `request-history:{owner}` and its `:expiry` companion. The hash tag keeps both in one cluster slot. Writers atomically upsert zero-score, 20-digit snowflakes and track cleanup deadlines separately. Reads page newest first with an exclusive cursor. Concurrent newer inserts appear on the next browse. Inactive indexes expire after 30 days. Each write removes up to 128 stale members. The receipt's own TTL and current authorization remain authoritative even when cleanup lags. Very large inaccessible histories can still hit the 15-second private timeout.

The in-process adapter serializes updates only within one process. Use Redis across replicas.

## Private spreadsheet verification

Run `/sheet connect` with a Sheets link or ID. Open the private SheetWeb link
within five minutes while signed in with the same Discord account. If login
redirects you away, reopen the private link. The dashboard verifies Google
access before showing the title, ID suffix, full ID on demand, tab names and
verification time. Cancel before staging to leave configuration unchanged.
Return to Discord and follow the private `action:resume` instruction to inspect the file. Choose `action:stage` in chat and authorize Google again to save incomplete setup. SheetWeb also supports **Verify and stage draft**. Reauthorizing a matching pending draft preserves its ranges. Resume
with `/sheet status`. After a timeout check status before retrying.

Use `/sheet connect action:cancel` with the same server, spreadsheet and approval number in the original conversation. Cancellation and staging compete for the same server-side ticket. A confirmed cancellation blocks outstanding links and callbacks. If staging finished first, inspect the draft with `/sheet status`. Cancellation never rolls back completed work. If the bot cannot confirm the result, do not authorize the link.

### Operator setup

1. Apply all pending sheet database migrations in order through 0029 before
   deploying the workflow API and runner. Migration 0027 (`sheet_consent`)
   creates `sheet_connect_consent`. Migration 0028 (`sheet_replacement`) adds
   `sheet_connect_consent.review_fingerprint` and creates `sheet_replacement_review`.
   Migration 0029 adds the private chat preview and requested action to the same expiring consent ticket.
   Both workflow processes must use the same PostgreSQL database. Keep the
   consent and review tables private to the server. Deploy SheetWeb and the bot last.
2. Enable the Google Sheets API and create a Web application OAuth client.
   Register the exact HTTPS SheetWeb origin (scheme, host and optional port,
   e.g. `https://sheets.example.org`) as the authorized JavaScript origin and
   redirect URI. The Google Identity Services popup code flow uses that origin
   for server code exchange. It has no redirect page. Keep the existing Discord
   callback unchanged. Allow the Google Identity Services script and popup.
3. Set `SHEET_WEB_BASE_URL` to that origin on the workflow API and bot. Supply
   `SHEET_CONNECT_GOOGLE_CLIENT_ID` and `SHEET_CONNECT_GOOGLE_CLIENT_SECRET`
   only on the workflow API. Route authenticated POST requests for
   `/sheet-connect` there. Disable request body and authorization header
   logging. Missing configuration fails closed.
4. Share the file with the existing runner account as Viewer. The invoking
   Google account also needs Viewer access. The popup requests
   `https://www.googleapis.com/auth/spreadsheets.readonly` because arbitrary
   pasted IDs are not Picker-selected files. This scope covers all spreadsheets
   the user can read. The server requests only the selected file’s ID, title
   and tab IDs, names and grid bounds. It discards tokens after each check. Google may retain the
   user’s consent until revoked in their Google Account.

Discord remains the login provider. The workflow result contains an opaque
handoff reference or a probe acknowledgement, never Google tokens, titles,
tab names or cells. A successful stage establishes a workspace binding for the
matching draft. Previously unverified pending drafts need proof before grid
reads. Direct draft, revision or legacy configuration changes cannot be used
to introduce an unverified spreadsheet.

### Replacing a spreadsheet

Run `/sheet connect` with the replacement link or ID. Verify privately in SheetWeb
and compare the full live, pending and proposed file IDs, even if the titles match.
Staging changes the shared draft and keeps unrelated pending edits. It approves
zero ranges. Follow the Discord `action:replace` prompt, then `action:resume` and `action:approve` for each mapping. Google read authorization is required for each change. If a tab is missing
or a range no longer fits, repair the draft from `/sheet status` and reopen
`/sheet connect` with the pending ID. Select **Review replacement** to resume.

Draft edits restart review. A changed tab ID, title or grid size requires a
fresh review. Stopping after staging leaves the draft pending. Live changes
only after a separate revision save and activation. Run `/sheet check` first.
Use `/sheet history action:restore` only for revisions previously live in this workspace.
A saved revision must pass activation before it becomes a rollback target.

### Recovering preview for a draft created before migration 0027

If a different spreadsheet is already pending while another is live, run
`/sheet connect` with the **pending** file ID or link. Open the private
dashboard link and select **Re-verify draft preview**. After the manager and
runner checks succeed, reopen the draft from `/sheet status`. Preview is only
available to that manager for the remainder of the five-minute ticket and
ends when the draft version, file or live revision changes. Repeat the flow
after expiry. This records a value-free audit without changing the draft,
trusted binding, live configuration or history. It cannot authorize staging
or publication. Migration 0027 does not backfill trust from draft contents.

### Moving and removing teams and runners

Use `/sheet edit group:teams name:Blue field:after range:Sky` to preview Blue
immediately after Sky. For `before` and `after`, enter the other entry's name
in `range`. You can include changes such as a rename in the same preview.
To position a copy, use `/sheet edit group:runners copy_from:Mika name:New field:before range:Kai`.
Mika stays in place and New gets a separate entry with Mika’s hours.

Use `/sheet edit group:runners name:Mika field:remove` to review the hours
that would be lost. Removing a team shows its mappings. Neither operation
deletes spreadsheet data. Use the private preview's `save_to_draft` number
to stage the change, or `/sheet edit cancel:true` to discard the preview.

To combine changes, preview an edit to an entry you want to keep, such as
`/sheet edit group:runners name:Kai hours:16-18`. Then use
`/sheet edit resume:true group:teams name:Blue field:remove`. Review both
changes and use the latest preview number once. You can also preview a removal
first, then resume with an edit to another entry. You cannot edit and remove
the same entry. Cancel the private edit first if you only want to remove it.
