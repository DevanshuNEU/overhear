import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

import { ReportChecking } from "./ReportChecking";

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the report page of a local call being checked", () => {
  it("asks no route, renders the page again every 5 seconds, and never gives up", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    render(<ReportChecking callId="call_1" dueInSec={20} refreshOnly />);
    expect(screen.getByRole("status")).toHaveTextContent("Checking the clinic’s schedule.");
    expect(document.body).toHaveTextContent("checked in 20 seconds. This page updates.");
    await advance(5000);
    expect(refresh).toHaveBeenCalledTimes(1);
    await advance(10 * 60_000);
    expect(refresh.mock.calls.length).toBeGreaterThan(100);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("with no countdown to give, says the page updates when the check is done", () => {
    render(<ReportChecking callId="call_1" refreshOnly />);
    expect(document.body).toHaveTextContent("This page updates when the clinic’s schedule has been checked.");
  });
});
