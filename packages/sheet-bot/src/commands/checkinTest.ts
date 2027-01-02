import { Ix } from "dfx";
import { Effect, Schema } from "effect";
import {
  autoCheckinTestHour,
  WorkspaceId,
  type CheckinsTestAutoInput,
} from "sheet-workflow-contracts";
import { denied } from "./context";
import type { checkinServices } from "./room";
import {
  reviewWithAccess,
  reviewButtons,
  beginRoomReview,
  makeRoomConfirmation,
  reply,
  type Room,
} from "./roomConfirmation";

type Input = Omit<CheckinsTestAutoInput, "responseReference">;
type Dependencies<R> = Pick<Effect.Success<typeof checkinServices>, "monitor"> & {
  capabilities: (
    server: string,
  ) => Effect.Effect<
    { readonly workspaceId: string; readonly capabilities: readonly string[] },
    unknown,
    Ix.Interaction
  >;
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  send: (input: Input) => Effect.Effect<unknown, unknown, R>;
};
const prefix = "checkin-test:";
const retry =
  "Check your Manage Server permission and the running rooms in this server, then run /checkin test again.";
const matchesReviewLocation = (input: Input, ix: typeof Ix.Interaction.Service) =>
  input.workspaceId === (ix.guild_id ?? ix.guild?.id) &&
  input.anchorConversationId === ix.channel_id;

export const makeTestHandler = <R>(deps: Dependencies<R>) =>
  Effect.gen(function* () {
    const accessForTest = Effect.gen(function* () {
      const ix = yield* Ix.Interaction;
      const guild = ix.guild_id ?? ix.guild?.id;
      if (!guild || !ix.channel_id) return;
      const access = yield* deps.capabilities(guild);
      if (access.workspaceId !== guild || !access.capabilities.includes("manage")) return;
      const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(guild);
      return { workspaceId, guild, anchorConversationId: ix.channel_id };
    });
    const resolve = (hour: number | undefined) =>
      reviewWithAccess(accessForTest, ({ workspaceId, guild, anchorConversationId }) =>
        Effect.gen(function* () {
          const monitor = yield* deps.monitor(guild);
          const reviewedRoutes = (yield* deps.rooms(guild))
            .flatMap((room) =>
              room.workspaceId === guild && room.running && room.name
                ? [
                    {
                      conversationName: room.name,
                      runningConversationId: room.conversationId,
                      checkinConversationId: room.checkinConversationId ?? room.conversationId,
                      monitorConversationId: monitor ?? room.conversationId,
                    },
                  ]
                : [],
            )
            .sort((a, b) => a.runningConversationId.localeCompare(b.runningConversationId));
          if (!reviewedRoutes.length) return;
          return {
            input: {
              workspaceId,
              reviewedRoutes,
              anchorConversationId,
              ...(hour === undefined ? {} : { hour }),
            },
          };
        }),
      );
    const { deliver, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/checkin test",
      cancelled: "Cancelled. No previews sent.",
      retry,
      resolve,
      send: deps.send,
      matchesLocation: matchesReviewLocation,
    });
    const submit = (hour: number | undefined) =>
      Effect.gen(function* () {
        const { ix, user, response } = yield* beginRoomReview;
        const target = yield* resolve(hour);
        if (!user || target === undefined) return yield* reply(denied);
        if (!target) return yield* reply(retry);
        const routes = target.input.reviewedRoutes.map(
          (route) =>
            `Check-in <#${route.checkinConversationId}> · monitor <#${route.monitorConversationId}> · running <#${route.runningConversationId}> (if applicable)`,
        );
        const content = `TEST RUN · hour ${hour ?? autoCheckinTestHour} · public summary in <#${target.input.anchorConversationId}>\n${routes.join("\n")}\nSend these previews? Confirm within five minutes.`;
        const attachment =
          content.length > 2000
            ? new File([content], "checkin-destinations.txt", { type: "text/plain" })
            : undefined;

        const payload: Parameters<typeof response.editReply>[0]["payload"] = {
          content: attachment
            ? "TEST RUN · Review checkin-destinations.txt and confirm within five minutes."
            : content,
          components: [reviewButtons(prefix, ix.id)],
        };
        yield* deliver(
          ix.id,
          user,
          hour,
          target,
          attachment
            ? response.editReplyWithFiles([attachment], { payload })
            : response.editReply({ payload }),
        );
      });
    return { submit, select, prefix };
  });
