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
  { route: "/privacy", class: "public-sample" },
  { route: "/callbacks", class: "public-sample" },
  { route: "/reports/[callId]", class: "public-sample" },
  { route: "/icon.svg", class: "public-sample" },
  { route: "/opengraph-image", class: "public-sample" },
  { route: "/api/demo-calls", class: "demo-call-api" },
  { route: "/api/demo-calls/[callId]", class: "demo-call-api" },
  { route: "/api/demo-calls/[callId]/recheck", class: "demo-call-api" },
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
  { route: "/settings", class: "hosted-404" },
  { route: "/settings/open-dental", class: "hosted-404" },
  { route: "/api/agents", class: "hosted-404" },
  { route: "/api/callbacks/[id]", class: "hosted-404" },
  { route: "/api/callbacks/[id]/recheck", class: "hosted-404" },
  { route: "/api/calls/[id]/refetch", class: "hosted-404" },
  { route: "/api/connect", class: "hosted-404" },
  { route: "/api/files", class: "hosted-404" },
  { route: "/api/pins", class: "hosted-404" },
  { route: "/api/pins/[id]", class: "hosted-404" },
  { route: "/api/pulls", class: "hosted-404" },
  { route: "/api/pulls/[id]", class: "hosted-404" },
  { route: "/api/pulls/[id]/cancel", class: "hosted-404" },
  { route: "/api/schedule-keys", class: "hosted-404" },
  { route: "/api/local-data", class: "hosted-404" },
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

// Always known besides the first segment of every route above: the old demo links and Next's own files.
const ALWAYS_KNOWN = ["demo", "calls", "_next", "favicon.ico"];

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
  return isUnknownPathFor(ROUTE_CLASSES.map((r) => r.route), pathname);
}

/**
 * `isUnknownPath` over any route list. It fails closed: a route whose first segment is dynamic (`[slug]`,
 * `[...slug]`) or a route group (`(x)`) could answer any path, so then nothing is unknown.
 */
export function isUnknownPathFor(routes: readonly string[], pathname: string): boolean {
  const roots = new Set(ALWAYS_KNOWN);
  for (const route of routes) {
    const first = route.split("/")[1] ?? "";
    if (first.startsWith("[") || first.startsWith("(")) return false;
    roots.add(first.toLowerCase());
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  for (const path of [pathname, decoded]) {
    const seg = firstSegment(path);
    if (seg === null) return false;
    for (const root of roots) if (seg === root || seg.startsWith(root + ".")) return false;
  }
  return true;
}

/** The redirect target for a local-only page on a hosted copy ("/test-call", "/files/"), or null. */
export function hostedRedirectFor(pathname: string): string | null {
  const bare = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return Object.prototype.hasOwnProperty.call(HOSTED_REDIRECTS, bare) ? HOSTED_REDIRECTS[bare] : null;
}
