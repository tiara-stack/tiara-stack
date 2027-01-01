import { channelCommandLayer } from "./channel";
import { checkinCommandLayer } from "./checkin";
import { contextCommandLayer } from "./context";
import { helpCommandLayer } from "./help";
import { roomCommandLayer } from "./room";
import { featureFlagCommandLayer } from "./featureFlags";
import { fillersCommandLayer } from "./fillers";
import { kickCommandLayer } from "./kick";
import { preferenceCommandLayer } from "./preference";
import { roomOrderCommandLayer } from "./roomOrder";
import { scheduleCommandLayer } from "./schedule";
import { requestsCommandLayer } from "./requests";
import { sheetCommandLayer } from "./sheetLayer";
import { screenshotCommandLayer } from "./screenshot";
import { serverCommandLayer } from "./server";
import { slotCommandLayer } from "./slot";
import { statusCommandLayer } from "./status";
import { teamCommandLayer } from "./team";

export const commandLayers = [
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
] as const;
