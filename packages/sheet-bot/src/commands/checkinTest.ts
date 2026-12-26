import { Ix } from "dfx";
import { ButtonStyle, ComponentType } from "discord-api-types/v10";
import { Effect, Schema } from "effect";
import { WorkspaceId, type CheckinsTestAutoInput } from "sheet-workflow-contracts";
import type { checkinServices } from "./room";
import { beginRoomReview, makeRoomConfirmation, reply, type Room } from "./roomConfirmation";

type Input = Omit<CheckinsTestAutoInput, "responseReference">;
type Dependencies<R> = Pick<Effect.Success<typeof checkinServices>, "resolve" | "monitor"> & {
  rooms: (server: string) => Effect.Effect<readonly Room[], unknown>;
  send: (input: Input) => Effect.Effect<unknown, unknown, R>;
};
const prefix = "checkin-test:";
const retry =
  "Check monitor access and running rooms in this server, then run /checkin test again.";
const local = (input: Input, ix: typeof Ix.Interaction.Service) =>
  input.workspaceId === (ix.guild_id ?? ix.guild?.id) &&
  input.anchorConversationId === ix.channel_id;

export const makeTestHandler = <R>(deps: Dependencies<R>) =>
  Effect.gen(function* () {
    const resolve = (hour: number | undefined) =>
      Effect.gen(function* () {
        const ix = yield* Ix.Interaction;
        const guild = ix.guild_id ?? ix.guild?.id;
        if (!guild || !ix.channel_id) return;
        const server = yield* deps.resolve(undefined);
        if (server?.id !== guild) return;
        const workspaceId = yield* Schema.decodeUnknownEffect(WorkspaceId)(guild);
        const monitor = yield* deps.monitor(guild);
        const routes = (yield* deps.rooms(guild))
          .filter((room) => room.workspaceId === guild && room.running && room.name)
          .map((room) => {
            const running = room.conversationId;
            return `Check-in <#${room.checkinConversationId ?? running}> · monitor <#${monitor ?? running}> · running <#${running}> (if applicable)`;
          })
          .sort();
        if (!routes.length) return;
        return {
          input: {
            workspaceId,
            anchorConversationId: ix.channel_id,
            ...(hour === undefined ? {} : { hour }),
          },
          routes,
        };
      }).pipe(
        Effect.timeout("30 seconds"),
        Effect.catch(() => Effect.succeed(undefined)),
      );
    const { save, select } = yield* makeRoomConfirmation({
      prefix,
      command: "/checkin test",
      cancelled: "Cancelled. No previews sent.",
      retry,
      resolve,
      send: deps.send,
      publicConfirmation: local,
    });
    const submit = (hour: number | undefined) =>
      Effect.gen(function* () {
        const { ix, user, response } = yield* beginRoomReview;
        const target = yield* resolve(hour);
        if (!target || !user) return yield* reply(retry);
        const content = `TEST RUN · ${hour === undefined ? "automatic hour" : "hour " + hour} · public summary in <#${target.input.anchorConversationId}>\n${target.routes.join("\n")}\nSend these previews? Confirm within five minutes.`;
        const attachment =
          content.length > 2000
            ? new File([content], "checkin-destinations.txt", { type: "text/plain" })
            : undefined;
        yield* save(ix.id, user, hour, target);
        const payload: Parameters<typeof response.editReply>[0]["payload"] = {
          content: attachment
            ? "TEST RUN · Review checkin-destinations.txt and confirm within five minutes."
            : content,
          components: [
            {
              type: ComponentType.ActionRow,
              components: [
                {
                  type: ComponentType.Button,
                  style: ButtonStyle.Primary,
                  label: "Confirm",
                  custom_id: prefix + "confirm:" + ix.id,
                },
                {
                  type: ComponentType.Button,
                  style: ButtonStyle.Secondary,
                  label: "Cancel",
                  custom_id: prefix + "cancel:" + ix.id,
                },
              ],
            },
          ],
        };
        yield* attachment
          ? response.editReplyWithFiles([attachment], { payload })
          : response.editReply({ payload });
      });
    return { submit, select, prefix };
  });
