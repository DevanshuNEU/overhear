import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { callbackView } from "@/callbacks/view";
import { POLL_EVERY_MS, POLL_WINDOW_MS } from "@/callbacks/recheck";
import type { RecheckAnswer, RecheckFn } from "@/callbacks/recheck-client";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import { CallbackDesk } from "./CallbackDesk";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

const NEVER: CallReport = checkSample(JSON.parse(readFileSync("eval/engine/cases/schedule-missing-never-created.json", "utf8"))).report;
const NOW = Date.UTC(2027, 1, 18, 22, 0, 0);
const FOUND: RecheckAnswer = { status: "found", visit: "Monday, December 14 at 9:00 AM with Dr. Nair" };

function viewOf(own: CallReport[], samples: CallReport[] = []) {
  const view = callbackView({ own, samples, nowMs: NOW });
  view.rows = view.rows.map((r) => ({ ...r, patient: "Jordan Ellis" }));
  return view;
}

let recheck: ReturnType<typeof vi.fn<RecheckFn>>;
const answer = (a: RecheckAnswer) => recheck.mockImplementation(async () => a);

beforeEach(() => {
  vi.useFakeTimers();
  window.sessionStorage.clear();
  recheck = vi.fn<RecheckFn>(async () => ({ status: "missing" }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
const advance = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const click = (el: HTMLElement) => fireEvent.click(el);

async function rebook(own: CallReport[] = [NEVER], mode: "session" | "local" = "session", samples: CallReport[] = []) {
  const ui = render(<CallbackDesk view={viewOf(own, samples)} mode={mode} recheck={recheck} />);
  await flush();
  click(screen.getByRole("button", { name: "I'll call Jordan Ellis" }));
  click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
  await flush();
  return ui;
}
const done = () => (screen.getByText("Done today").closest("details") as HTMLDetailsElement).textContent ?? "";
const stored = () => JSON.parse(window.sessionStorage.getItem(Object.keys(window.sessionStorage)[0])!) as Array<{ type: string; visit?: string }>;

describe("the schedule recheck on the visitor's own call", () => {
  it("asks at once with the call, the row and the Rebooked time, then says Checking the schedule", async () => {
    const before = Date.now();
    await rebook();
    expect(recheck).toHaveBeenCalledTimes(1);
    const [target, rebookedAtMs] = recheck.mock.calls[0];
    expect(target).toEqual({ callId: NEVER.callId, key: `${NEVER.callId}:booked_on_schedule:0`, mode: "session" });
    expect(rebookedAtMs).toBe(before);
    expect(done()).toContain("Rebooked. Checking the schedule. Overhear closes this row when the new visit shows up.");
    expect(done()).not.toContain("Found on the schedule");
  });

  it("asks again every 10 seconds", async () => {
    await rebook();
    await advance(POLL_EVERY_MS - 1);
    expect(recheck).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(recheck).toHaveBeenCalledTimes(2);
    await advance(POLL_EVERY_MS);
    expect(recheck).toHaveBeenCalledTimes(3);
  });

  it("closes the row with the visit in words when the schedule has it, announces it once, and stops asking", async () => {
    await rebook();
    answer(FOUND);
    await advance(POLL_EVERY_MS);
    expect(done()).toContain("Rebooked. Found on the schedule: Monday, December 14 at 9:00 AM with Dr. Nair.");
    expect(screen.queryByRole("button", { name: /Check again/ })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Jordan Ellis is on the schedule: Monday, December 14 at 9:00 AM with Dr. Nair.");
    const calls = recheck.mock.calls.length;
    await advance(5 * POLL_EVERY_MS);
    expect(recheck).toHaveBeenCalledTimes(calls);
    expect(stored().map((e) => e.type)).toEqual(["claimed", "rebooked", "recheck_found"]);
    expect(stored().at(-1)?.visit).toBe("Monday, December 14 at 9:00 AM with Dr. Nair");
  });

  it("shows a found row again after a reload, without asking", async () => {
    await rebook();
    answer(FOUND);
    await advance(POLL_EVERY_MS);
    cleanup();
    recheck.mockClear();
    render(<CallbackDesk view={viewOf([NEVER])} mode="session" recheck={recheck} />);
    await flush();
    expect(done()).toContain("Found on the schedule: Monday, December 14 at 9:00 AM with Dr. Nair.");
    await advance(2 * POLL_EVERY_MS);
    expect(recheck).not.toHaveBeenCalled();
  });

  it("says Not on the schedule yet after the 5 minute window, with Check again and Reopen", async () => {
    await rebook();
    await advance(POLL_WINDOW_MS);
    // One ask at the start and one every 10 seconds, the last at exactly 5 minutes.
    expect(recheck).toHaveBeenCalledTimes(POLL_WINDOW_MS / POLL_EVERY_MS + 1);
    expect(done()).toContain("Rebooked. Not on the schedule yet.");
    expect(screen.getByRole("button", { name: "Check again: Jordan Ellis" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen: Jordan Ellis" })).toBeInTheDocument();
    const calls = recheck.mock.calls.length;
    await advance(3 * POLL_EVERY_MS);
    expect(recheck).toHaveBeenCalledTimes(calls);
    expect(stored().map((e) => e.type)).toEqual(["claimed", "rebooked", "recheck_missing"]);
  });

  it("looks again on Check again, and says Checking while it does", async () => {
    await rebook();
    await advance(POLL_WINDOW_MS);
    const calls = recheck.mock.calls.length;
    click(screen.getByRole("button", { name: "Check again: Jordan Ellis" }));
    await flush();
    expect(recheck.mock.calls.length).toBe(calls + 1);
    expect(done()).toContain("Checking the schedule.");
    answer(FOUND);
    await advance(POLL_EVERY_MS);
    expect(done()).toContain("Found on the schedule");
    expect(stored().map((e) => e.type)).toEqual(["claimed", "rebooked", "recheck_missing", "recheck_again", "recheck_found"]);
  });

  it("puts the row back on the list on Reopen, open and not claimed", async () => {
    await rebook();
    await advance(POLL_WINDOW_MS);
    click(screen.getByRole("button", { name: "Reopen: Jordan Ellis" }));
    await flush();
    expect(screen.queryByText("Done today")).toBeNull();
    const list = screen.getByRole("region", { name: "Patients to call back" });
    expect(within(list).getByRole("heading", { level: 3, name: "Jordan Ellis" })).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "I'll call Jordan Ellis" })).toBeInTheDocument();
    const calls = recheck.mock.calls.length;
    await advance(3 * POLL_EVERY_MS);
    expect(recheck).toHaveBeenCalledTimes(calls);
  });

  it("says it could not check, never Not on the schedule, when every read failed", async () => {
    answer({ status: "read_failed" });
    await rebook();
    await advance(POLL_WINDOW_MS);
    expect(done()).toContain("Rebooked. Couldn't check the schedule. Try again.");
    expect(done()).not.toContain("Not on the schedule yet");
    expect(screen.getByRole("button", { name: "Check again: Jordan Ellis" })).toBeInTheDocument();
    expect(stored().map((e) => e.type)).toEqual(["claimed", "rebooked"]);
  });

  it("keeps asking after one failed read and finds the visit when a later read does", async () => {
    answer({ status: "read_failed" });
    await rebook();
    answer(FOUND);
    await advance(POLL_EVERY_MS);
    expect(done()).toContain("Found on the schedule");
  });

  it("stops and says so when the patient on the booking cannot be told, with only Reopen", async () => {
    answer({ status: "cant_check" });
    await rebook();
    expect(done()).toContain("Overhear can't tell which patient this booking was for, so check it in Open Dental.");
    expect(screen.queryByRole("button", { name: /Check again/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Reopen: Jordan Ellis" })).toBeInTheDocument();
    await advance(3 * POLL_EVERY_MS);
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("stops asking when the page goes away", async () => {
    const ui = await rebook();
    await advance(POLL_EVERY_MS);
    ui.unmount();
    const calls = recheck.mock.calls.length;
    await advance(POLL_WINDOW_MS);
    expect(recheck).toHaveBeenCalledTimes(calls);
  });

  it("says nothing is moving with no spinner under reduced motion: the pulse is motion-safe only", async () => {
    await rebook();
    const pulse = document.querySelector("#done-today")?.closest("details")?.querySelector("[class*='animate-pulse']");
    expect(pulse?.className).toContain("motion-safe:animate-pulse");
    expect(pulse?.className).not.toMatch(/(^|\s)animate-pulse/);
  });
});

describe("a copy on this computer", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn(async (_u: string, init?: RequestInit) => (init?.method === "POST" ? new Response("{}", { status: 201 }) : Response.json({ events: [] }))));
  });

  it("looks up a Rebooked row in local mode, says Checking, and asks with mode local", async () => {
    await rebook([NEVER], "local");
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(recheck.mock.calls[0][0]).toEqual({ callId: NEVER.callId, key: `${NEVER.callId}:booked_on_schedule:0`, mode: "local" });
    expect(done()).toContain("Rebooked. Checking the schedule.");
    expect(done()).not.toContain("This copy doesn't read the schedule");
  });

  it("closes the row with the visit when the schedule has it", async () => {
    await rebook([NEVER], "local");
    answer(FOUND);
    await advance(POLL_EVERY_MS);
    expect(done()).toContain("Rebooked. Found on the schedule: Monday, December 14 at 9:00 AM with Dr. Nair.");
  });

  it("says Not on the schedule yet after the window, with Check again and Reopen", async () => {
    await rebook([NEVER], "local");
    await advance(POLL_WINDOW_MS);
    expect(done()).toContain("Rebooked. Not on the schedule yet.");
    expect(screen.getByRole("button", { name: "Check again: Jordan Ellis" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reopen: Jordan Ellis" })).toBeInTheDocument();
  });

  it("says it could not check when every read failed, with Check again", async () => {
    answer({ status: "read_failed" });
    await rebook([NEVER], "local");
    await advance(POLL_WINDOW_MS);
    expect(done()).toContain("Rebooked. Couldn't check the schedule. Try again.");
    expect(screen.getByRole("button", { name: "Check again: Jordan Ellis" })).toBeInTheDocument();
  });

  it("says it cannot check, with only Reopen, when the patient is not known", async () => {
    answer({ status: "cant_check" });
    await rebook([NEVER], "local");
    expect(done()).toContain("Overhear can't tell which patient this booking was for");
    expect(screen.queryByRole("button", { name: /Check again/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Reopen: Jordan Ellis" })).toBeInTheDocument();
  });

  it("says Open Dental is not connected, with Reopen and no Check again, and stops asking", async () => {
    answer({ status: "not_connected" });
    await rebook([NEVER], "local");
    expect(done()).toContain("Rebooked. Open Dental isn't connected here, so check it in Open Dental.");
    expect(screen.queryByRole("button", { name: /Check again/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Reopen: Jordan Ellis" })).toBeInTheDocument();
    await advance(3 * POLL_EVERY_MS);
    expect(recheck).toHaveBeenCalledTimes(1);
  });

  it("keeps the sample wording on a sample row and never asks", async () => {
    await rebook([], "local", [NEVER]);
    expect(done()).toContain("On a sample, Overhear doesn't re-read the schedule.");
    await advance(POLL_WINDOW_MS);
    expect(recheck).not.toHaveBeenCalled();
  });

  it("keeps the sample wording and never asks", async () => {
    await rebook([], "session", [NEVER]);
    expect(done()).toContain("On a sample, Overhear doesn't re-read the schedule.");
    expect(done()).not.toContain("Checking the schedule");
    await advance(POLL_WINDOW_MS);
    expect(recheck).not.toHaveBeenCalled();
  });
});
