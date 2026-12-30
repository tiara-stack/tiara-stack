import { Schema } from "effect";
export const spreadsheetId = Schema.Trimmed.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,256}$/u));
const base = "https://docs.google.com/spreadsheets/d/";
export const embedUrl = (id: string, gid: number, range: string) => {
  const url = new URL(base + encodeURIComponent(id) + "/htmlembed");
  url.searchParams.set("single", "true");
  url.searchParams.set("gid", String(gid));
  url.searchParams.set("range", range);
  url.searchParams.set("widget", "false");
  url.searchParams.set("chrome", "false");
  url.searchParams.set("headers", "false");
  return url.toString();
};
export const allowed = (id: string, value: string) => {
  if (!Schema.is(spreadsheetId)(id) || value.length > 2048 || /[#\\\s\p{Cc}]/u.test(value))
    return false;
  const url = URL.parse(value);
  if (!url || url.href !== value || value.split("?")[0] !== base + id + "/htmlembed") return false;
  const keys = [...url.searchParams.keys()];
  return (
    new Set(keys).size === keys.length &&
    !keys.some((key) => /^(id|key|spreadsheetId|url)$/i.test(key))
  );
};
export const legacyId = (value: string) => {
  const url = URL.parse(value);
  const id = url?.pathname.split("/")[3];
  const gid = Number(url?.searchParams.get("gid"));
  const range = url?.searchParams.get("range");
  if (
    !id ||
    !allowed(id, value) ||
    !Number.isSafeInteger(gid) ||
    gid < 0 ||
    !range ||
    range.trim() !== range ||
    range.length > 256 ||
    /[#?&\p{Cc}]/u.test(range)
  )
    return undefined;
  return embedUrl(id, gid, range) === value ? id : undefined;
};
