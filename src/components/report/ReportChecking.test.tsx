import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { ReportChecking } from "./ReportChecking";

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the report page while a schedule read is due", () => {
  it("shows the checking state, counts down, and does not refresh while a read is still due", async () => {
    vi.stubGlobal("fetch", answer({ status: "ready", scheduleReads: [{ ref: "1", dueInSec: 20 }], booking: "Friday, December 11 at 4:00 PM" }));
    render(<ReportChecking callId="call_1" dueInSec={10} />);
    expect(screen.getByRole("status")).toHaveTextContent("Checking the clinic’s schedule.");
    expect(document.body).toHaveTextContent("checked in 10 seconds. This page updates.");
    await advance(2000);
    expect(document.body).toHaveTextContent("checked in 8 seconds");
    await advance(1000);
    // The answer at 3 seconds resets the countdown and adds the booking.
    expect(document.body).toHaveTextContent("checked in 20 seconds");
    expect(screen.getByRole("status")).toHaveTextContent("Booked for Friday, December 11 at 4:00 PM. Checking the clinic’s schedule.");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("asks the page to render again once nothing is waiting", async () => {
    vi.stubGlobal("fetch", answer({ status: "ready" }));
    render(<ReportChecking callId="call_1" dueInSec={5} />);
    await advance(3000);
    expect(refresh).toHaveBeenCalled();
  });

  it("keeps asking after a failed ask, and gives up after five minutes with one last render", async () => {
    const fetchMock = answer({}, 500);
    vi.stubGlobal("fetch", fetchMock);
    render(<ReportChecking callId="call_1" dueInSec={5} />);
    await advance(30_000);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(5);
    expect(refresh).not.toHaveBeenCalled();
    await advance(5 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    const asked = fetchMock.mock.calls.length;
    await advance(30_000);
    expect(fetchMock.mock.calls.length).toBe(asked);
  });
});
