// Runs before every request the matcher lets in: the shared-password access gate for the deployed demo, and the
// redirect for old demo links.
//
// Note for future readers: this project is on Next.js 16, where the
// `middleware.ts` file convention is deprecated in favor of `proxy.ts` (see
// node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/proxy.md).
// This file intentionally uses the current `proxy` convention rather than
// the deprecated `middleware` one.
//
// Reads `DASHBOARD_PASSWORD` directly from `process.env` rather than
// importing `@/lib/env` (the zod-validated env module), so this file has no
// dependency on the full env schema and stays light. If the password is
// unset or empty, a local copy and `next dev` let every request through; a hosted production copy answers 503 (step 3c).
//
// Machine-to-machine routes (`/api/tools/*`, `/api/webhooks/retell`) are
// already verified by `verifyRetellSignature` and must keep working for
// Retell's servers even when a password is set, so they skip the password
// (see `isExcludedPath`). The matcher runs the proxy on every path, those and
// Next's own files included, so local mode can check them too.
//
// Order of the checks, for every path:
// 1. Local mode only (`OVERHEAR_LOCAL=1`, see src/pull/local.ts): the server must be bound to 127.0.0.1, every
//    request needs a loopback Host, and every request that can change something needs a same-origin Origin, or it
//    gets a 403. This runs before the excluded paths, so health, `/_next/*`, the tools and the webhook answer only
//    this computer too, and it covers the server-rendered pages that show call transcripts. Every local-mode
//    answer also forbids framing. The route handlers repeat this check.
//    Then a request that says its body is over 1 MB gets a 413, except on `/api/files` (next.config.ts lets the proxy
//    buffer 64 MB for it).
// 2. Excluded paths pass untouched.
// 3-0. Hosted copy only, first of all: a request with a content-length over 1 MB, and a chunked POST to the demo call
//    routes (they take no body), get a 413 with a plain sentence.
// 3. Hosted copy only: the product API routes (`/api/connect`, `/api/schedule-keys`, `/api/local-data`, `/api/pulls`, `/api/calls/`, `/api/pins`, `/api/agents`,
//    `/api/test-calls`, `/api/files`) answer 404.
//    `/reports/` stays served, because there it shows only the samples.
// 3-. Old demo links (`/demo`, `/demo/calls/{id}`, `/calls/{id}`) redirect permanently to `/`. This runs before the
//    password: the redirect reveals nothing, and `/` then asks for whatever it asks for.
// 3a. A change (POST) to the demo call routes needs a same-origin Origin, with or without the password.
// 3b. Hosted copy with OVERHEAR_PUBLIC_SAMPLES=1: `/`, `/privacy`, `/callbacks`, `/reports/*` and the demo call routes (`/api/demo-calls`,
//    `/api/demo-calls/*`) pass without the password. Unset means this
//    step does not exist.
// 3c. Hosted copy with no password (and not `next dev`): every path that reached this step answers 503, "This copy has
//    no password set." Only the excluded paths and, with the flag, the public sample paths are served.
// 3b-. Same flag, with a password set (a copy with none still answers 503 below): `/test-call` and `/files` (local-only
//    pages) redirect with a 307 to `/#call` and `/`, and an address no route can answer (`isUnknownPath` in
//    src/lib/route-classes.ts) goes on to Next's not-found page: a real 404 with the way home, no password prompt. A path
//    that might reach a route (any case, encoded, a trailing dot suffix) is not unknown and keeps the password. That
//    file lists every route and its class, and its test walks src/app so a new route must be classed.
// 4. The shared password, when one is set. `/owner` is not a public sample path, so it always lands here.
import { NextResponse, type NextRequest } from "next/server";
import { checkBasicAuth, isDemoCallPath, isExcludedPath, isPublicSamplePath, requestScheme, sameOriginRequest } from "@/lib/auth-gate";
import { hostedRedirectFor, isUnknownPath } from "@/lib/route-classes";
import { movedDemoPath } from "@/lib/demo-paths";
import { checkLocalRequest, forbidFraming, hostedNotFound, isLocalMode, isProductApiPath } from "@/pull/local";

export function proxy(request: NextRequest): Response {
  if (!isLocalMode()) return hosted(request);
  const refused = checkLocalRequest(request) ?? (request.nextUrl.pathname === FILES_PATH || request.nextUrl.pathname.startsWith(`${FILES_PATH}/`) ? null : tooLarge(request));
  if (refused) return refused;
  const res = gate(request);
  forbidFraming(res.headers);
  return res;
}

// next.config.ts lets the proxy buffer 64 MB so /api/files can take opened session reports, and that applies to every
// request the proxy sees. So no other request may carry more than 1 MB: nothing else in the app sends a body that large.
const FILES_PATH = "/api/files";
const SMALL_BODY_BYTES = 1024 * 1024;

function plain413(): Response {
  return new NextResponse("That request is too large.", { status: 413, headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" } });
}

/** A 413 for a request that says its body is over 1 MB, or null. */
function tooLarge(request: NextRequest): Response | null {
  const length = Number(request.headers.get("content-length"));
  return Number.isFinite(length) && length > SMALL_BODY_BYTES ? plain413() : null;
}

/** A 413 for a chunked POST to the demo call routes, which take no body and so have no length to check. */
function chunkedDemoCall(request: NextRequest): Response | null {
  if (!isDemoCallPath(request.nextUrl.pathname) || request.method === "GET" || request.method === "HEAD") return null;
  const chunked = (request.headers.get("transfer-encoding") ?? "").toLowerCase().includes("chunked");
  return chunked && !request.headers.has("content-length") ? plain413() : null;
}

/** A hosted copy: excluded paths untouched, then the product API routes 404, then the shared gate. */
function hosted(request: NextRequest): Response {
  const { pathname } = request.nextUrl;
  const big = tooLarge(request) ?? chunkedDemoCall(request);
  if (big) return big;
  if (isExcludedPath(pathname)) return NextResponse.next();
  if (isProductApiPath(pathname)) return hostedNotFound();
  const moved = movedResponse(request);
  if (moved) return moved;
  // A call started from another site would spend our Retell minutes: a POST to the demo call routes must be same-origin,
  // with or without the password. (The route repeats the check.)
  if (isDemoCallPath(pathname) && request.method !== "GET" && request.method !== "HEAD" && !sameOriginRequest(request.headers.get("origin"), request.headers.get("host") ?? request.nextUrl.host, requestScheme(request.headers.get("x-forwarded-proto"), request.url))) {
    return new NextResponse("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
  }
  // Opt in, set by whoever owns the deploy: the sample calls are public, every other path keeps the password.
  if (process.env.OVERHEAR_PUBLIC_SAMPLES === "1" && isPublicSamplePath(pathname)) return NextResponse.next();
  // Fail closed: a hosted copy that lost its password (a blank variable after a redeploy) must not open every page.
  // Only `next dev` keeps the open behaviour, so contributors can work without setting one.
  if (!process.env.DASHBOARD_PASSWORD && process.env.NODE_ENV !== "development") return noPassword();
  // Public samples on, a password set: a local-only page's address redirects, and an address no route can answer goes
  // on to Next's not-found page (a real 404, no password prompt). What might be a route keeps the password.
  if (process.env.OVERHEAR_PUBLIC_SAMPLES === "1") {
    const target = hostedRedirectFor(pathname);
    if (target) return hostedRedirect(request, target);
    if (isUnknownPath(pathname)) return NextResponse.next();
  }
  return gate(request);
}

/** A temporary redirect to a path on this site, with an optional #fragment. */
function hostedRedirect(request: NextRequest, target: string): Response {
  const url = request.nextUrl.clone();
  const [path, hash] = target.split("#");
  url.pathname = path;
  url.search = "";
  url.hash = hash ?? "";
  return NextResponse.redirect(url, 307);
}

/** The answer on a hosted copy with no password: a plain sentence, never the page. */
function noPassword(): Response {
  return new NextResponse("This copy has no password set.", { status: 503, headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" } });
}

/** Excluded paths pass; old demo links redirect; everything else meets the password. */
function gate(request: NextRequest): Response {
  const { pathname } = request.nextUrl;
  if (isExcludedPath(pathname)) return NextResponse.next();

  const moved = movedResponse(request);
  if (moved) return moved;

  return passwordGate(request) ?? NextResponse.next();
}

/** A permanent redirect to `/` for an old demo link, or null for any other path. */
function movedResponse(request: NextRequest): Response | null {
  const target = movedDemoPath(request.nextUrl.pathname);
  if (!target) return null;
  const url = request.nextUrl.clone();
  url.pathname = target;
  url.search = "";
  return NextResponse.redirect(url, 308);
}

/** A 401 when a password is set and the request does not carry it; null when the request may go on. */
function passwordGate(request: NextRequest): NextResponse | null {
  const password = process.env.DASHBOARD_PASSWORD;
  if (!password) return null;
  if (checkBasicAuth(request.headers.get("authorization"), password)) return null;
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Overhear"' },
  });
}

// Every path. Excluded paths are let through in code (step 2 above), after local mode has checked them.
export const config = {
  matcher: ["/(.*)"],
};
