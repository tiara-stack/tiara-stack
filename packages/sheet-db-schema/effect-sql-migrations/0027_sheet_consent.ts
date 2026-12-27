import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// Server only. Never replicate OAuth state or proof records through Zero.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE sheet_connect_consent (
  ticket uuid PRIMARY KEY, discord_id text NOT NULL, workspace_id text NOT NULL,
  spreadsheet_id text NOT NULL, draft_version integer NOT NULL, active_revision_id text,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  state_hash text, probe_id uuid UNIQUE, stage_id uuid UNIQUE, verified boolean NOT NULL DEFAULT false
 )`;
  yield* sql`CREATE INDEX sheet_connect_expiry ON sheet_connect_consent (expires_at)`;
  yield* sql`CREATE TABLE sheet_verified_binding (
 workspace_id text NOT NULL, spreadsheet_id text NOT NULL, review_required boolean NOT NULL DEFAULT false, PRIMARY KEY(workspace_id, spreadsheet_id)
 )`;
});
