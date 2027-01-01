import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";

// Server-only continuation of the expiring Google consent ticket. No OAuth codes or tokens.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sheet_connect_consent ADD COLUMN chat_preview text`;
  yield* sql`ALTER TABLE sheet_connect_consent ADD COLUMN chat_action text`;
});
