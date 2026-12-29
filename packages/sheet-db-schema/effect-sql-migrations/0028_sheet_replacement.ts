import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// Private workflow state. Only the current draft can have a replacement review.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sheet_connect_consent ADD COLUMN review_fingerprint text`;
  yield* sql`CREATE TABLE sheet_replacement_review (
    workspace_id text PRIMARY KEY, spreadsheet_id text NOT NULL, active_revision_id text,
    draft_version integer NOT NULL, fingerprint text NOT NULL, approved integer NOT NULL,
    total integer NOT NULL
  )`;
});
