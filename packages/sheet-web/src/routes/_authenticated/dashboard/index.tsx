import { SheetConnect } from "#/components/SheetConnect";
import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_authenticated/dashboard/")({
  component: SheetConnect,
  beforeLoad: ({ location }) => {
    if (new URLSearchParams(location.searchStr).get("connect") === "google") return;
    throw redirect({ to: "/dashboard/guilds", replace: true });
  },
});
