// The report page starts the schedule tick only for the person's own request. A cross-site top-level navigation to /reports/... is allowed
// by design, so the page itself must not start a read of the clinic's schedule for it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const seen = vi.hoisted(() => ({ headers: {} as Record<string, string>, kicks: 0 }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(seen.headers), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/local-schedule/tick", () => ({ kickScheduleTick: () => void (seen.kicks += 1) }));

import ReportPage from "./page";

const open = async () => {
  await ReportPage({ params: Promise.resolve({ callId: "call_nope" }) }).catch(() => undefined);
};

beforeEach(() => {
  seen.kicks = 0;
  seen.headers = {};
});

describe("/reports/[callId] and the schedule tick", () => {
  it("starts it for the same origin, a typed address and a client with no Fetch Metadata", async () => {
    const allowed: Record<string, string>[] = [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}];
    for (const h of allowed) {
      seen.headers = h;
      await open();
    }
    expect(seen.kicks).toBe(3);
  });

  it("does not start it for a cross-site or same-site navigation", async () => {
    for (const h of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }]) {
      seen.headers = h;
      await open();
    }
    expect(seen.kicks).toBe(0);
  });
});
