import { useAtomSuspense } from "@effect/atom-react";
import { Effect, Match, Option, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";
import { useEffect, useState, useSyncExternalStore, useRef } from "react";
import { sheetWorkflowsBaseUrlAtom } from "#/lib/configAtoms";
import { ensureSheetWebOAuthAccessToken } from "#/lib/oauth";

const Review = Schema.Struct({
  liveId: Schema.NullOr(Schema.String),
  pendingId: Schema.NullOr(Schema.String),
  fingerprint: Schema.String,
  approved: Schema.Int,
  total: Schema.Int,
  staged: Schema.Boolean,
  path: Schema.String,
  liveRange: Schema.String,
  proposed: Schema.String,
  repair: Schema.Boolean,
});
const Start = Schema.Struct({
  chat: Schema.optional(
    Schema.Struct({
      action: Schema.Literals(["stage", "replace", "approve"]),
      review: Schema.optional(Review),
    }),
  ),
  clientId: Schema.NonEmptyString,
  recoverable: Schema.optional(Schema.Boolean),
  previewOnly: Schema.optional(Schema.Boolean),
  state: Schema.String.check(Schema.isUUID()),
});
const Preview = Schema.Struct({
  review: Schema.optional(Review),
  title: Schema.String,
  spreadsheetId: Schema.String,
  tabNames: Schema.Array(Schema.String),
  verifiedAt: Schema.String,
  previewOnly: Schema.optional(Schema.Boolean),
});
const Done = Schema.Struct({ staged: Schema.Literal(true) });
type CodeOptions = {
  client_id: string;
  scope: string;
  ux_mode: "popup";
  state: string;
  include_granted_scopes: false;
  callback: (result: { code?: string; error?: string }) => void;
  error_callback: () => void;
};
declare global {
  interface Window {
    google?: {
      accounts: {
        oauth2: { initCodeClient: (options: CodeOptions) => { requestCode: () => void } };
      };
    };
  }
}

const post = <A,>(base: URL, payload: unknown, schema: Schema.Decoder<A, never>) =>
  Effect.gen(function* () {
    const token = yield* ensureSheetWebOAuthAccessToken();
    if (Option.isNone(token)) return yield* Effect.fail("Sign in");
    const request = yield* HttpClientRequest.bodyJson(
      HttpClientRequest.post(base.href.replace(/\/+$/u, "") + "/sheet-connect").pipe(
        HttpClientRequest.bearerToken(token.value),
      ),
      payload,
    );
    const client = yield* HttpClient.HttpClient;
    const response = yield* client
      .execute(request)
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    return yield* HttpClientResponse.schemaBodyJson(schema)(response);
  }).pipe(Effect.provide(FetchHttpClient.layer), Effect.timeout("80 seconds"), Effect.runPromise);
const failed =
  "Could not verify access. Check both Google accounts have Viewer access, then retry /sheet connect. Check /sheet status before repeating a stage request.";
const button =
  "rounded-lg bg-white px-4 py-2 text-sm font-semibold text-slate-950 disabled:opacity-50";

const requestAccess = (
  google: NonNullable<Window["google"]>,
  start: typeof Start.Type,
  callback: (code: string) => Promise<void>,
  fail: () => void,
) => {
  try {
    google.accounts.oauth2
      .initCodeClient({
        client_id: start.clientId,
        scope: "https://www.googleapis.com/auth/spreadsheets.readonly",
        include_granted_scopes: false,
        ux_mode: "popup",
        state: start.state,
        callback: (result) => {
          if (result.code && !result.error) void callback(result.code).catch(fail);
          else fail();
        },
        error_callback: fail,
      })
      .requestCode();
  } catch {
    fail();
  }
};

const currentTicket = () => window.location.hash.slice(1);
const subscribeTicket = (notify: () => void) => {
  window.addEventListener("hashchange", notify);
  window.addEventListener("popstate", notify);
  return () => {
    window.removeEventListener("hashchange", notify);
    window.removeEventListener("popstate", notify);
  };
};
export function SheetConnect() {
  const ticket = useSyncExternalStore(subscribeTicket, currentTicket, () => "");
  return <TicketConsent key={ticket} ticket={ticket} />;
}

function PreviewNotice({ start }: { readonly start: typeof Start.Type | undefined }) {
  return (
    <>
      {" "}
      {start?.previewOnly && (
        <p>
          Preview only until you explicitly stage a replacement. Individual mapping review is
          required before saving a revision. Live settings stay unchanged.
        </p>
      )}
      {start?.recoverable && (
        <p>
          Re-verify this exact pending draft for your account only. Preview access ends when the
          five-minute link expires or the draft changes. This does not approve a replacement.
        </p>
      )}
    </>
  );
}

function FilePreview({ preview }: { readonly preview: typeof Preview.Type }) {
  const review = preview.review;
  return (
    <div className="space-y-2 break-words">
      <h2 className="text-lg font-semibold">{preview.title}</h2>
      <details>
        <summary>ID ending in {preview.spreadsheetId.slice(-6)}</summary>
        {preview.spreadsheetId}
      </details>
      <p>Tabs · {preview.tabNames.join(", ")}</p>
      <p>Verified {preview.verifiedAt}</p>
      {review && (
        <div className="space-y-2">
          <p>Live ID · {review.liveId ?? "None"}</p>
          <p>Pending ID · {review.pendingId ?? "None"}</p>
          <p>Replacement ID · {preview.spreadsheetId}</p>
          <p>
            {review.approved} of {review.total} approved
          </p>
          {review.path && (
            <>
              <p>{review.path}</p>
              <p>Live · {review.liveRange}</p>
              <p>Proposed · {review.proposed}</p>
              {review.repair && (
                <p>
                  Missing or out of bounds. Repair this range in the staged draft from /sheet
                  status, then resume with /sheet connect.
                </p>
              )}
            </>
          )}
          {!review.staged && <p>Staging keeps your other pending edits and approves no ranges.</p>}
        </div>
      )}
      {!preview.previewOnly && (
        <p>Confirm Google access again to stage incomplete setup. Live settings stay unchanged.</p>
      )}
    </div>
  );
}

type ConsentAction = "preview" | "recover" | "stage" | "replace" | "approve";
const consentActions = (
  start: typeof Start.Type,
  preview: typeof Preview.Type | undefined,
): ReadonlyArray<{ action: ConsentAction; label: string }> => {
  if (start.chat)
    return [{ action: start.chat.action, label: "Authorize the Discord request with Google" }];
  if (!preview) {
    if (start.recoverable)
      return [
        { action: "recover", label: "Re-verify draft preview" },
        { action: "preview", label: "Review replacement" },
      ];
    return [{ action: "preview", label: "Verify with Google" }];
  }
  if (!preview.previewOnly) return [{ action: "stage", label: "Verify and stage draft" }];
  return Match.value(preview.review).pipe(
    Match.when(
      { staged: false },
      () => [{ action: "replace", label: "Stage replacement" }] as const,
    ),
    Match.when(
      { staged: true, repair: false },
      ({ path }) => [{ action: "approve", label: "Approve " + path }] as const,
    ),
    Match.orElse(() => []),
  );
};

const reviewComplete = (info: typeof Preview.Type) =>
  info.review && info.review.approved === info.review.total;
const canContinue = (info: typeof Preview.Type) => !info.previewOnly || info.review;

function ConsentNotice({ start }: { start: typeof Start.Type | undefined }) {
  if (!start?.chat) return <PreviewNotice start={start} />;
  return (
    <p>
      Discord requested {start.chat.action} {start.chat.review?.path}. Authorize read access to
      finish that request. Return to Discord to continue.
    </p>
  );
}
const selectedReview = (
  start: typeof Start.Type | undefined,
  preview: typeof Preview.Type | undefined,
) => start?.chat?.review ?? preview?.review;
const approvalDetails = (review: typeof Review.Type | undefined) => ({
  fingerprint: review?.fingerprint,
  approved: review?.approved,
});
function TicketConsent({ ticket }: { readonly ticket: string }) {
  const base = useAtomSuspense(sheetWorkflowsBaseUrlAtom).value;
  const mounted = useRef(false);
  const isCurrent = () => mounted.current && currentTicket() === ticket;
  const [start, setStart] = useState<typeof Start.Type>();
  const [preview, setPreview] = useState<typeof Preview.Type>();
  const [message, setMessage] = useState("Preparing a private connection…");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const key = ticket;
    if (!Schema.is(Schema.String.check(Schema.isUUID()))(key)) {
      setMessage("Open a fresh link from /sheet connect after signing in.");
      return;
    }
    let active = true;
    mounted.current = true;
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.referrerPolicy = "no-referrer";
    script.onload = () => {
      if (active)
        void post(base, { ticket: key, action: "begin" }, Start)
          .then((value) => {
            if (active) {
              setStart(value);
              setMessage("");
            }
          })
          .catch(() => {
            if (active) setMessage(failed);
          });
    };
    script.onerror = () => setMessage(failed);
    document.head.append(script);
    return () => {
      mounted.current = false;
      active = false;
      script.remove();
    };
  }, [base, ticket]);
  const fail = () => {
    setPreview(undefined);
    setStart(undefined);
    setBusy(false);
    setMessage(failed);
  };
  const review = selectedReview(start, preview);
  const consent = (action: ConsentAction) => {
    const google = window.google;
    if (!start || !google) return fail();
    setBusy(true);
    const callback = async (code: string) => {
      if (!isCurrent()) return;
      const payload = {
        ticket,
        action,
        state: start.state,
        code,
        ...approvalDetails(review),
      };
      if (action === "stage") {
        await post(base, payload, Done);
        setPreview(undefined);
        setStart(undefined);
        setMessage(
          "Incomplete setup staged. Live is unchanged. Configure user ranges from /sheet status.",
        );
      } else {
        const info = await post(base, payload, Preview);
        if (!isCurrent()) return;
        if (reviewComplete(info)) {
          setStart(undefined);
          setMessage(
            "All ranges approved. Run /sheet check before saving a revision. Live is unchanged.",
          );
        } else if (start.chat) {
          setStart(undefined);
          setMessage(
            "Google access confirmed. Return to Discord and use the resume command in your private reply.",
          );
        } else if (action === "recover") {
          setStart(undefined);
          setMessage(
            "Draft preview restored for your account until this link expires. Reopen the draft from /sheet status. Nothing was staged or approved.",
          );
        } else if (canContinue(info)) {
          setMessage(
            "You can also return to your private Discord reply and run the suggested /sheet connect resume command.",
          );
          setStart(await post(base, { ticket, action: "begin" }, Start));
        }
        setPreview(info);
      }
      setBusy(false);
    };
    requestAccess(google, start, callback, fail);
  };
  const cancelMessage = review?.staged
    ? "Review stopped. The pending draft remains. Live is unchanged."
    : "Cancelled. Nothing was staged.";
  const cancel = () => {
    setStart(undefined);
    setPreview(undefined);
    setMessage("Confirming cancellation…");
    void post(base, { ticket, action: "cancel" }, Schema.Struct({ cancelled: Schema.Boolean }))
      .then(({ cancelled }) => {
        setMessage(
          cancelled
            ? cancelMessage
            : "This setup was already staged. Review it with /sheet status.",
        );
      })
      .catch(() => setMessage("Cancellation could not be confirmed. Check /sheet status."));
  };

  return (
    <section className="mx-auto max-w-xl space-y-5 rounded-2xl border border-white/20 bg-slate-900 p-7">
      <h1 className="text-2xl font-semibold">Connect a spreadsheet</h1>
      <p>
        Google will ask for read-only access to your spreadsheets. We request only this file’s ID,
        title, tab IDs, names and grid bounds. We discard the Google token after each check.
      </p>
      {!preview && <ConsentNotice start={start} />}
      <p role="status">{message}</p>
      {preview && <FilePreview preview={preview} />}
      {start && (
        <div className="flex flex-wrap gap-3">
          {consentActions(start, preview).map(({ action, label }) => (
            <button
              key={action}
              type="button"
              className={button}
              disabled={busy}
              onClick={() => consent(action)}
            >
              {label}
            </button>
          ))}
          <button type="button" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
