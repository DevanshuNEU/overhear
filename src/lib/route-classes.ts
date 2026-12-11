// The class of every page and API route under src/app, as an explicit list. `src/proxy.ts` uses it to decide which
// paths are unknown (a mistyped address, answered 404 by Next's not-found page), and `route-classes.test.ts` walks
// src/app and fails when a route is missing here, so a new page cannot become public by accident.
//
// Classes, on a hosted copy with OVERHEAR_PUBLIC_SAMPLES=1:
// - public-sample: served without the password (the home page, the sample reports, the two pictures).
// - demo-call-api: the live demo call routes, public with a same-origin check on changes.
// - machine: verified by their own signature or open by design (Retell callbacks, health); never behind the password.
// - private: needs the password (/owner).
// - hosted-404: the product, local mode only; the proxy answers 404 on a hosted copy.
// - hosted-redirect: a local-only page whose address a hosted visitor may type; the proxy sends them to HOSTED_REDIRECTS.

export type RouteClass = "public-sample" | "demo-call-api" | "machine" | "private" | "hosted-404" | "hosted-redirect";

export const ROUTE_CLASSES: ReadonlyArray<{ route: string; class: RouteClass }> = [
  { route: "/", class: "public-sample" },
  { route: "/reports/[callId]", class: "public-sample" },
  { route: "/icon.svg", class: "public-sample" },
  { route: "/opengraph-image", class: "public-sample" },
  { route: "/api/demo-calls", class: "demo-call-api" },
  { route: "/api/demo-calls/[callId]", class: "demo-call-api" },
  { route: "/api/health", class: "machine" },
  { route: "/api/webhooks/retell", class: "machine" },
  { route: "/api/tools/book-appointment", class: "machine" },
  { route: "/api/tools/cancel-appointment", class: "machine" },
  { route: "/api/tools/check-availability", class: "machine" },
  { route: "/api/tools/reschedule-appointment", class: "machine" },
  { route: "/api/tools/verify-patient", class: "machine" },
  { route: "/owner", class: "private" },
  { route: "/files", class: "hosted-redirect" },
  { route: "/test-call", class: "hosted-redirect" },
  { route: "/api/agents", class: "hosted-404" },
  { route: "/api/calls/[id]/refetch", class: "hosted-404" },
  { route: "/api/connect", class: "hosted-404" },
  { route: "/api/files", class: "hosted-404" },
  { route: "/api/pins", class: "hosted-404" },
  { route: "/api/pins/[id]", class: "hosted-404" },
  { route: "/api/pulls", class: "hosted-404" },
  { route: "/api/pulls/[id]", class: "hosted-404" },
  { route: "/api/pulls/[id]/cancel", class: "hosted-404" },
  { route: "/api/test-calls", class: "hosted-404" },
  { route: "/api/test-calls/[callId]/live", class: "hosted-404" },
  { route: "/api/test-calls/[callId]/release", class: "hosted-404" },
  { route: "/api/test-calls/[callId]/result", class: "hosted-404" },
];

/** Where a hosted visitor to a local-only page goes (307). The home page's live call section has the id "call". */
export const HOSTED_REDIRECTS: Readonly<Record<string, string>> = {
  "/test-call": "/#call",
  "/files": "/",
};

// First path segment of every route above, plus the old demo links and Next's own files.
const KNOWN_ROOTS = new Set([...ROUTE_CLASSES.map((r) => r.route.split("/")[1]), "demo", "calls", "_next", "favicon.ico"].map((s) => s.toLowerCase()));

function firstSegment(path: string): string | null {
  return path.toLowerCase().replace(/\\/g, "/").split("/").find((s) => s !== "") ?? null;
}

/**
 * True when no route can answer this path, so Next will render its not-found page. Deliberately cautious: a path counts
 * as unknown only if neither its raw nor its decoded form starts with the name of a route (or that name plus a dot, as
 * in `/owner.rsc`), in any letter case, with extra slashes ignored. Anything that might reach a route keeps the old
 * handling (the password).
 */
export function isUnknownPath(pathname: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  for (const path of [pathname, decoded]) {
    const seg = firstSegment(path);
    if (seg === null) return false;
    for (const root of KNOWN_ROOTS) if (seg === root || seg.startsWith(root + ".")) return false;
  }
  return true;
}

/** The redirect target for a local-only page on a hosted copy ("/test-call", "/files/"), or null. */
export function hostedRedirectFor(pathname: string): string | null {
  const bare = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return Object.prototype.hasOwnProperty.call(HOSTED_REDIRECTS, bare) ? HOSTED_REDIRECTS[bare] : null;
}
