import { Schema } from "effect";
const OwnedWorkflowProviderResourceBindingSchema = Schema.Struct({
  resource: Schema.NonEmptyString,
  providerResourceId: Schema.NullOr(Schema.NonEmptyString),
});
export const OwnedWorkflowProviderResourceBindingsSchema = Schema.Array(
  OwnedWorkflowProviderResourceBindingSchema,
);
export type OwnedWorkflowProviderResourceBinding =
  typeof OwnedWorkflowProviderResourceBindingSchema.Type;
