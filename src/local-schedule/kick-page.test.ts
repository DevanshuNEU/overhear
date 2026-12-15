// @vitest-environment node
// The schedule tick starts only for a request the person made: same origin, a typed address, or a client with no Fetch Metadata.
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ headers: {} as Record<string, string>, kicks: 0 }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(seen.headers) }));
vi.mock("./tick", () => ({ kickScheduleTick: () => void (seen.kicks += 1) }));

import { GET as progress } from "@/app/api/pulls/[id]/route";
import { mayKickTick } from "@/pull/local";
import { kickScheduleTickForPage } from "./kick-page";

const ALLOWED: Record<string, string>[] = [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}];
const REFUSED: Record<string, string>[] = [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }];

beforeEach(() => {
  seen.kicks = 0;
  seen.headers = {};
  vi.stubEnv("OVERHEAR_LOCAL", "1");
  vi.stubEnv("__NEXT_PRIVATE_ORIGIN", "http://127.0.0.1:3000");
});

describe("mayKickTick", () => {
  it("allows same-origin, none and no header, and refuses cross-site and same-site", () => {
    for (const h of ALLOWED) expect(mayKickTick(new Headers(h))).toBe(true);
    for (const h of REFUSED) expect(mayKickTick(new Headers(h))).toBe(false);
  });
});

describe("a page that renders on GET", () => {
  it("kicks the tick for the person's own request", async () => {
    for (const h of ALLOWED) {
      seen.headers = h;
      await kickScheduleTickForPage();
    }
    expect(seen.kicks).toBe(ALLOWED.length);
  });

  it("does not kick it for a cross-site or same-site request", async () => {
    for (const h of REFUSED) {
      seen.headers = h;
      await kickScheduleTickForPage();
    }
    expect(seen.kicks).toBe(0);
  });
});

describe("GET /api/pulls/<id>", () => {
  const get = (extra: Record<string, string>) => progress(new Request("http://localhost:3000/api/pulls/pull_x", { headers: { host: "localhost:3000", ...extra } }), { params: Promise.resolve({ id: "pull_x" }) });

  it("kicks the tick for the same origin, and not for another site", async () => {
    await get({ "sec-fetch-site": "same-origin" });
    expect(seen.kicks).toBe(1);
    await get({ "sec-fetch-site": "same-site" });
    await get({ "sec-fetch-site": "cross-site" });
    expect(seen.kicks).toBe(1);
  });
});
