// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { recheckOverHttp } from "./recheck-client";

const KEY = "call_8f2a9c:booked_on_schedule:0";
const signal = new AbortController().signal;

function stub(body: unknown, ok = true) {
  const fetchMock = vi.fn(async () => (ok ? Response.json(body) : new Response("no", { status: 500 })));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
afterEach(() => vi.unstubAllGlobals());

describe("recheckOverHttp", () => {
  it("asks the hosted route with the key and the time, by default and for the session mode", async () => {
    for (const mode of [undefined, "session" as const]) {
      const fetchMock = stub({ status: "missing" });
      expect(await recheckOverHttp({ callId: "call_8f2a9c", key: KEY, mode }, 123, signal)).toEqual({ status: "missing" });
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe("/api/demo-calls/call_8f2a9c/recheck");
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body as string)).toEqual({ key: KEY, rebookedAtMs: 123 });
    }
  });

  it("asks the local route with the encoded row key and only the time, in local mode", async () => {
    const fetchMock = stub({ status: "missing" });
    await recheckOverHttp({ callId: "call_8f2a9c", key: KEY, mode: "local" }, 123, signal);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/callbacks/${encodeURIComponent(KEY)}/recheck`);
    expect(JSON.parse(init.body as string)).toEqual({ rebookedAtMs: 123 });
  });

  it("reads every answer the same way in both modes", async () => {
    for (const mode of ["session", "local"] as const) {
      stub({ status: "found", startLocal: "2027-02-22 09:00:00", provider: "Dr. Nair" });
      expect(await recheckOverHttp({ callId: "c", key: KEY, mode }, 1, signal)).toEqual({ status: "found", visit: "Monday, February 22 at 9:00 AM with Dr. Nair" });
      stub({ status: "found", startLocal: "2027-02-22 09:00:00" });
      expect(await recheckOverHttp({ callId: "c", key: KEY, mode }, 1, signal)).toEqual({ status: "found", visit: "Monday, February 22 at 9:00 AM" });
      for (const status of ["missing", "cant_check", "not_connected"] as const) {
        stub({ status });
        expect(await recheckOverHttp({ callId: "c", key: KEY, mode }, 1, signal)).toEqual({ status });
      }
      stub({ status: "read_failed" });
      expect(await recheckOverHttp({ callId: "c", key: KEY, mode }, 1, signal)).toEqual({ status: "read_failed" });
    }
  });

  it("calls a refusal, an unknown status and a network failure read_failed", async () => {
    stub({}, false);
    expect(await recheckOverHttp({ callId: "c", key: KEY, mode: "local" }, 1, signal)).toEqual({ status: "read_failed" });
    stub({ status: "bogus" });
    expect(await recheckOverHttp({ callId: "c", key: KEY, mode: "local" }, 1, signal)).toEqual({ status: "read_failed" });
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("down"); }));
    expect(await recheckOverHttp({ callId: "c", key: KEY }, 1, signal)).toEqual({ status: "read_failed" });
  });
});
