import { Ix } from "dfx";
import { Effect, Layer } from "effect";
import { prefixedUnstorageLayer } from "../discord/cache";
import {
  registerGlobalCommandLayer,
  registerGlobalAutocompleteLayer,
} from "../utils/registerGlobalCommandLayer";
import { contextAutocompleteDefinition, makeReads, resolveServer, targetingLayer } from "./context";
import { isDiscordSnowflakeId } from "../utils/commandHelpers";
import { makeSheetCommand } from "./sheet";
export const sheetCommandLayer = Layer.mergeAll(
  registerGlobalCommandLayer(
    makeReads.pipe(
      Effect.flatMap((reads) =>
        makeSheetCommand((value) =>
          Effect.gen(function* () {
            if (value && isDiscordSnowflakeId(value))
              return yield* resolveServer(reads, value, undefined);
            const ix = yield* Ix.Interaction;
            return yield* resolveServer(reads, ix.guild_id ?? ix.guild?.id, value);
          }),
        ),
      ),
    ),
  ),
  registerGlobalAutocompleteLayer(
    makeReads.pipe(Effect.map((reads) => contextAutocompleteDefinition(reads, "server", "sheet"))),
  ),
).pipe(Layer.provide(Layer.merge(targetingLayer, prefixedUnstorageLayer)));
