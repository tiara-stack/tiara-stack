import { Schema } from "effect";
import { SpreadsheetId } from "sheet-workflow-contracts";
export const connectFields =
  "spreadsheetId,properties(title),sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))";
export const connectMetadata = Schema.Struct({
  spreadsheetId: SpreadsheetId,
  properties: Schema.Struct({ title: Schema.NonEmptyString }),
  sheets: Schema.NonEmptyArray(
    Schema.Struct({
      properties: Schema.Struct({
        title: Schema.NonEmptyString,
        sheetId: Schema.optional(Schema.Int),
        gridProperties: Schema.optional(
          Schema.Struct({ rowCount: Schema.Int, columnCount: Schema.Int }),
        ),
      }),
    }),
  ),
});
