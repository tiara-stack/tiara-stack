import { Effect, Layer } from "effect";
import { sheetWorkflowsRuntimePolicy } from "@/config/runtimePolicy";
import { AutonomousTriggerService } from "@/services";
import {
  autoCheckinTriggerWorkflowLayer,
  autoRoleCleanupTriggerWorkflowLayer,
  autonomousTriggerWorkflowLayer,
} from "@/workflows/autoCheckin";
import { selectAutonomousTriggerSelection } from "@/workflows/autonomousTriggerLayer";
export const selectedAutonomousTriggerWorkflowLayer = Layer.unwrap(
  Effect.gen(function* () {
    const { autonomousTriggerNames } = yield* sheetWorkflowsRuntimePolicy;
    const triggerWorkflowLayers = {
      all: autonomousTriggerWorkflowLayer,
      autoCheckin: autoCheckinTriggerWorkflowLayer,
      autoRoleCleanup: autoRoleCleanupTriggerWorkflowLayer,
    };
    const selection = selectAutonomousTriggerSelection(autonomousTriggerNames);
    if (selection === "none") return Layer.empty;
    return triggerWorkflowLayers[selection].pipe(Layer.provide(AutonomousTriggerService.layer));
  }),
);
