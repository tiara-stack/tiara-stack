import { InteractionsRegistry } from "dfx/gateway";
import { Ix } from "dfx/index";
import type { InteractionDefinition } from "dfx/Interactions/definitions";
import { CommandHelper } from "dfx-discord-utils/utils";
import { Effect, Layer } from "effect";
import { discordApplicationLayer } from "../discord/application";
import { discordGatewayLayer } from "../discord/gateway";

type BuiltCommand = {
  readonly data: Parameters<typeof CommandHelper.makeGlobalCommand>[0];
  readonly handler: Parameters<typeof CommandHelper.makeGlobalCommand>[1];
};

export const registerGlobalCommandLayer = <E, R>(makeCommand: Effect.Effect<BuiltCommand, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* InteractionsRegistry;
      const commandDefinition = yield* makeCommand;
      const command = CommandHelper.makeGlobalCommand(
        commandDefinition.data,

        commandDefinition.handler /* oxlint-disable typescript/no-unsafe-type-assertion -- inherited master site */ as never /* oxlint-enable typescript/no-unsafe-type-assertion -- inherited master site */,
      );

      yield* registry.register(Ix.builder.add(command).catchAllCause(Effect.log));
    }),
  ).pipe(Layer.provide(Layer.mergeAll(discordGatewayLayer, discordApplicationLayer)));

export const registerGlobalAutocompleteLayer = <E, R>(
  makeAutocomplete: Effect.Effect<InteractionDefinition<never, never>, E, R>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* InteractionsRegistry;
      const autocomplete = yield* makeAutocomplete;
      yield* registry.register(Ix.builder.add(autocomplete).catchAllCause(Effect.log));
    }),
  ).pipe(Layer.provide(Layer.mergeAll(discordGatewayLayer, discordApplicationLayer)));
