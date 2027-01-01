import { NodeFileSystem, NodeHttpClient, NodeRuntime } from "@effect/platform-node";
import { Layer, Logger } from "effect";
import { dotEnvConfigProviderLayer } from "typhoon-core/config";
import { channelCommandLayer } from "./commands/channel";
import { checkinCommandLayer } from "./commands/checkin";
import { contextCommandLayer } from "./commands/context";
import { helpCommandLayer } from "./commands/help";
import { roomCommandLayer } from "./commands/room";
import { featureFlagCommandLayer } from "./commands/featureFlags";
import { fillersCommandLayer } from "./commands/fillers";
import { kickCommandLayer } from "./commands/kick";
import { preferenceCommandLayer } from "./commands/preference";
import { roomOrderCommandLayer } from "./commands/roomOrder";
import { scheduleCommandLayer } from "./commands/schedule";
import { requestsCommandLayer } from "./commands/requests";
import { sheetCommandLayer } from "./commands/sheetLayer";
import { screenshotCommandLayer } from "./commands/screenshot";
import { serverCommandLayer } from "./commands/server";
import { slotCommandLayer } from "./commands/slot";
import { statusCommandLayer } from "./commands/status";
import { teamCommandLayer } from "./commands/team";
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
  channelCommandLayer,
  checkinCommandLayer,
  contextCommandLayer,
  helpCommandLayer,
  roomCommandLayer,
  featureFlagCommandLayer,
  fillersCommandLayer,
  kickCommandLayer,
  preferenceCommandLayer,
  roomOrderCommandLayer,
  screenshotCommandLayer,
  scheduleCommandLayer,
  sheetCommandLayer,
  requestsCommandLayer,
  serverCommandLayer,
  slotCommandLayer,
  statusCommandLayer,
  teamCommandLayer,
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
