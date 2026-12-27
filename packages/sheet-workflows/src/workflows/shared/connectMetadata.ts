import { Schema } from "effect";
import { SpreadsheetId } from "sheet-workflow-contracts";
export const connectFields = "spreadsheetId,properties(title),sheets(properties(title))";
export const connectMetadata = Schema.Struct({
  spreadsheetId: SpreadsheetId,
  properties: Schema.Struct({ title: Schema.NonEmptyString }),
  sheets: Schema.NonEmptyArray(
    Schema.Struct({ properties: Schema.Struct({ title: Schema.NonEmptyString }) }),
  ),
});
