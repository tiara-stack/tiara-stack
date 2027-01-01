import { NodeFileSystem, NodeHttpClient, NodeRuntime } from "@effect/platform-node";
import { Layer, Logger } from "effect";
import { dotEnvConfigProviderLayer } from "typhoon-core/config";
import { commandLayers } from "./commands/layers";
import { guildWelcomeEventLayer } from "./events/guildWelcome";
import { slotStickyEventLayer } from "./events/slotSticky";
import { teamSubmissionMonitorEventLayer } from "./events/teamSubmissionMonitor";
import { updateAnnouncementsEventLayer } from "./events/updateAnnouncements";
import { httpLayer } from "./http";
import { checkinButtonLayer } from "./messageComponents/buttons/checkin";
import { roomOrderButtonLayer } from "./messageComponents/buttons/roomOrder";
import { slotButtonLayer } from "./messageComponents/buttons/slot";
import { teamSubmissionButtonLayer } from "./messageComponents/buttons/teamSubmission";
import { MetricsLive } from "./metrics";
import { TracesLive } from "./traces";

const botLayer = Layer.mergeAll(
  ...commandLayers,
  guildWelcomeEventLayer,
  slotStickyEventLayer,
  teamSubmissionMonitorEventLayer,
  updateAnnouncementsEventLayer,
  checkinButtonLayer,
  roomOrderButtonLayer,
  slotButtonLayer,
  teamSubmissionButtonLayer,
);

const configProviderLayer = dotEnvConfigProviderLayer().pipe(Layer.provide(NodeFileSystem.layer));

Layer.mergeAll(botLayer, httpLayer).pipe(
  Layer.provide(MetricsLive),
  Layer.provide(TracesLive),
  Layer.provide(Logger.layer([Logger.consoleLogFmt])),
  Layer.provide(NodeHttpClient.layerFetch),
  Layer.provide(NodeFileSystem.layer),
  Layer.provide(configProviderLayer),
  Layer.launch,
  NodeRuntime.runMain(),
);
