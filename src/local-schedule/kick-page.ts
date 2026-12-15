// The kick for a page that renders on GET. A page may be opened by another site (an image, an iframe, a link prefetch), so it
// starts the schedule tick only when the browser says the request is the person's own: same origin, or a typed address.
import { mayKickTick } from "@/pull/local";
import { kickScheduleTick } from "./tick";

/** Kicks the tick when this request's Fetch Metadata allows it. Never throws and never blocks the page. */
export async function kickScheduleTickForPage(): Promise<void> {
  try {
    const { headers } = await import("next/headers");
    if (mayKickTick(await headers())) kickScheduleTick();
  } catch {
    // No request headers to judge by: no kick. The next page or poll starts one.
  }
}
