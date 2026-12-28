import { useAtomSuspense } from "@effect/atom-react";
import { Effect, Option, Schema } from "effect";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/unstable/http";
import { useEffect, useState, useSyncExternalStore, useRef } from "react";
import { sheetWorkflowsBaseUrlAtom } from "#/lib/configAtoms";
import { ensureSheetWebOAuthAccessToken } from "#/lib/oauth";

const Start = Schema.Struct({
  clientId: Schema.NonEmptyString,
  recoverable: Schema.optional(Schema.Boolean),
  previewOnly: Schema.optional(Schema.Boolean),
  state: Schema.String.check(Schema.isUUID()),
});
const Preview = Schema.Struct({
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
          Preview only. Replacing a spreadsheet requires individual mapping review, which is not yet
          available. Your draft and live settings will stay unchanged.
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
  const consent = () => {
    const google = window.google;
    if (!start || !google) return fail();
    setBusy(true);
    const firstAction = start.recoverable ? "recover" : "preview";
    const action = preview ? "stage" : firstAction;
    const callback = async (code: string) => {
      if (!isCurrent()) return;
      const payload = { ticket, action, state: start.state, code };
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
        if (action === "recover") {
          setStart(undefined);
          setMessage(
            "Draft preview restored for your account until this link expires. Reopen the draft from /sheet status. Nothing was staged or approved.",
          );
        } else if (!info.previewOnly)
          setStart(await post(base, { ticket, action: "begin" }, Start));
        setPreview(info);
      }
      setBusy(false);
    };
    requestAccess(google, start, callback, fail);
  };
  const cancel = () => {
    setStart(undefined);
    setPreview(undefined);
    setMessage("Confirming cancellation…");
    void post(base, { ticket, action: "cancel" }, Schema.Struct({ cancelled: Schema.Boolean }))
      .then(({ cancelled }) => {
        setMessage(
          cancelled
            ? "Cancelled. Nothing was staged."
            : "This setup was already staged. Review it with /sheet status.",
        );
      })
      .catch(() => setMessage("Cancellation could not be confirmed. Check /sheet status."));
  };
  const verifyLabel = start?.recoverable ? "Re-verify draft preview" : "Verify with Google";
  return (
    <section className="mx-auto max-w-xl space-y-5 rounded-2xl border border-white/20 bg-slate-900 p-7">
      <h1 className="text-2xl font-semibold">Connect a spreadsheet</h1>
      <p>
        Google will ask for read-only access to your spreadsheets. We request only this file’s ID,
        title and tab names. We discard the Google token after each check.
      </p>
      <PreviewNotice start={start} />
      <p role="status">{message}</p>
      {preview && (
        <div className="space-y-2 break-words">
          <h2 className="text-lg font-semibold">{preview.title}</h2>
          <details>
            <summary>ID ending in {preview.spreadsheetId.slice(-6)}</summary>
            {preview.spreadsheetId}
          </details>
          <p>Tabs · {preview.tabNames.join(", ")}</p>
          <p>Verified {preview.verifiedAt}</p>
          {!preview.previewOnly && (
            <p>
              Confirm Google access again to stage incomplete setup. Live settings stay unchanged.
            </p>
          )}
        </div>
      )}
      {start && (
        <div className="flex flex-wrap gap-3">
          {!preview?.previewOnly && (
            <button type="button" className={button} disabled={busy} onClick={consent}>
              {preview ? "Verify and stage draft" : verifyLabel}
            </button>
          )}
          <button type="button" disabled={busy} onClick={cancel}>
            Cancel
          </button>
        </div>
      )}
    </section>
  );
}
