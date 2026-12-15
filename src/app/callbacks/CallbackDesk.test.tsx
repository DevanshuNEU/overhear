import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { applyDesk, callbackView } from "@/callbacks/view";
import { deskState } from "@/callbacks/desk";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import { CallbackDesk } from "./CallbackDesk";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

const report = (id: string): CallReport => checkSample(JSON.parse(readFileSync(`eval/engine/cases/${id}.json`, "utf8"))).report;
const NEVER = report("schedule-missing-never-created");
const DUPLICATE = report("schedule-duplicate-active");
const MOVED = report("schedule-time-moved-an-hour");
const FAILED_READ = report("schedule-read-failed-office-offline");

/** Thursday 2:00 PM in Los Angeles, the day before the visit in NEVER. */
const NOW = Date.UTC(2027, 1, 18, 22, 0, 0);
/** The eval cases all name one patient; the list gets made-up names in row order so each row can be told apart. */
const NAMES = ["Jordan Ellis", "Daniel Okafor", "Maya Shah", "Lucia Moreno"];
function viewOf(own: CallReport[], samples: CallReport[] = []) {
  const view = callbackView({ own, samples, nowMs: NOW });
  view.rows = view.rows.map((r, i) => ({ ...r, patient: NAMES[i], patientKey: NAMES[i] }));
  view.couldntCheck = view.couldntCheck.map((r) => ({ ...r, patient: "Priya Rao" }));
  return view;
}

const writeText = vi.fn();
beforeEach(() => {
  window.sessionStorage.clear();
  writeText.mockReset();
  writeText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** A recheck that never answers: these tests are about the desk, not the schedule (see CallbackRecheck.test.tsx). */
const NO_ANSWER = () => new Promise<never>(() => undefined);
const open = (own: CallReport[], samples: CallReport[] = []) => render(<CallbackDesk view={viewOf(own, samples)} mode="session" recheck={NO_ANSWER} />);
const headline = () => screen.getByRole("heading", { level: 1 }).textContent;
const list = () => screen.getByRole("region", { name: "Patients to call back" });
const rows = () => within(list()).getAllByRole("listitem");
const rowOf = (name: string) => rows().find((li) => within(li).queryByRole("heading", { level: 3, name }))!;
const click = (el: HTMLElement) => fireEvent.click(el);
const claim = async (name: string) => click(await screen.findByRole("button", { name: `I'll call ${name}` }));
/** "Already on the schedule" asks first: this clicks it and then Confirm. */
const markAlready = async (name: string) => {
  click(await screen.findByRole("button", { name: `Already on the schedule: ${name}` }));
  click(screen.getByRole("button", { name: "Confirm" }));
};
const doneGroup = () => screen.getByText("Done today").closest("details") as HTMLDetailsElement;

describe("claiming a row", () => {
  it("shows You're calling, the three outcomes, Hand back and the suggested words, and no named person", async () => {
    open([NEVER, DUPLICATE]);
    await claim("Jordan Ellis");
    const row = rowOf("Jordan Ellis");
    expect(within(row).getByText("You're calling")).toBeInTheDocument();
    for (const name of ["Rebooked", "Left a message", "Couldn't reach", "Hand back", "Already on the schedule: Jordan Ellis", "Copy link for your vendor for Jordan Ellis"]) {
      expect(within(row).getByRole("button", { name })).toBeInTheDocument();
    }
    expect(within(row).queryByRole("button", { name: /^I'll call/ })).toBeNull();
    // The other row is untouched.
    expect(within(rowOf("Daniel Okafor") ?? rows()[1]).queryByText("You're calling")).toBeNull();
    expect(headline()).toMatch(/^2 patients need a call back\./);
  });

  it("puts suggested words behind a disclosure: two editable boxes, no time offered, no appointment details in the voicemail", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    const row = rowOf("Jordan Ellis");
    const details = row.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(within(row).getByText("Suggested words")).toBeInTheDocument();
    const answer = within(row).getByLabelText("If they answer") as HTMLTextAreaElement;
    const voicemail = within(row).getByLabelText("If it goes to voicemail") as HTMLTextAreaElement;
    expect(answer.value).toContain("Jordan Ellis");
    expect(answer.value).not.toMatch(/\d/);
    expect(voicemail.value).not.toMatch(/\d|Jordan|visit|appointment/i);
    fireEvent.change(answer, { target: { value: "Edited words" } });
    expect(answer.value).toBe("Edited words");
  });

  it("hands a claim back: the row is open again with I'll call", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Hand back" }));
    const row = rowOf("Jordan Ellis");
    expect(within(row).getByRole("button", { name: "I'll call Jordan Ellis" })).toBeInTheDocument();
    expect(within(row).queryByText("You're calling")).toBeNull();
    expect(row.querySelector("details")).toBeNull();
  });

  it("moves the focus to the next control of the row", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    expect(screen.getByRole("button", { name: "Rebooked" })).toHaveFocus();
    click(screen.getByRole("button", { name: "Hand back" }));
    expect(screen.getByRole("button", { name: "I'll call Jordan Ellis" })).toHaveFocus();
  });
});

describe("outcomes that leave the row open", () => {
  it("notes Left a message with the time, keeps the row and the count, and offers I'll call again", async () => {
    open([NEVER, DUPLICATE]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Left a message" }));
    const row = rowOf("Jordan Ellis");
    expect(row.textContent).toMatch(/Left a message at \d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]{1,7}\./);
    expect(within(row).getByRole("button", { name: "I'll call again Jordan Ellis" })).toBeInTheDocument();
    expect(headline()).toMatch(/^2 patients need a call back\./);
    expect(screen.queryByText("Done today")).toBeNull();
  });

  it("notes Couldn't reach with the time and the first name", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Couldn't reach" }));
    expect(rowOf("Jordan Ellis").textContent).toMatch(/Couldn't reach Jordan at \d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]{1,7}\./);
  });

  it("keeps the earlier note after a second claim is handed back", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Left a message" }));
    click(screen.getByRole("button", { name: "I'll call again Jordan Ellis" }));
    expect(rowOf("Jordan Ellis").textContent).toContain("Left a message at");
    click(screen.getByRole("button", { name: "Hand back" }));
    expect(rowOf("Jordan Ellis").textContent).toContain("Left a message at");
    expect(screen.getByRole("button", { name: "I'll call again Jordan Ellis" })).toBeInTheDocument();
  });
});

describe("rebooked", () => {
  it("moves the row to Done today with a Checking the schedule note, and the count and headline follow", async () => {
    open([NEVER, DUPLICATE, MOVED]);
    expect(headline()).toMatch(/^3 patients need a call back\./);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    expect(headline()).toMatch(/^2 patients need a call back\./);
    expect(rows()).toHaveLength(2);
    expect(within(list()).queryByRole("heading", { level: 3, name: "Jordan Ellis" })).toBeNull();
    const done = doneGroup();
    expect(done.open).toBe(true);
    expect(within(done).getByText("Done today").parentElement?.textContent).toContain("1");
    expect(done.textContent).toContain("Jordan Ellis.");
    expect(done.textContent).toContain("Rebooked. Checking the schedule.");
    expect(done.textContent).toMatch(/\d{1,2}:\d{2} [AP]M/);
    expect(screen.getByText(/rebooked and being checked\./)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Found on the schedule/i);
    expect(screen.getByText("Done today").closest("summary")).toHaveFocus();
  });

  it("keeps no urgency badge on a rebooked row", async () => {
    open([NEVER, DUPLICATE]);
    const before = screen.getAllByText(/^Visit (today|tomorrow)$/).length;
    expect(before).toBeGreaterThan(0);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    expect(screen.getAllByText(/^Visit (today|tomorrow)$/).length).toBe(before - 1);
    expect(doneGroup().textContent).not.toMatch(/Visit (today|tomorrow)/);
  });

  it("says plainly that a sample is not re-read, and never claims the schedule was checked", async () => {
    open([], [NEVER]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    const done = doneGroup();
    expect(done.textContent).toContain("On a sample, Overhear doesn't re-read the schedule.");
    expect(done.textContent).not.toContain("Checking the schedule");
    expect(document.body.textContent).not.toMatch(/Found on the schedule/i);
  });

  it("says no one else needs a call back when the last row is rebooked", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    expect(headline()).toBe("No one else needs a call back. 1 rebooking is waiting for the schedule.");
    expect(screen.queryByRole("region", { name: "Patients to call back" })).toBeNull();
  });
});

describe("rebooked asks first, and can be undone", () => {
  it("asks once, inline, before closing, and Cancel leaves the row claimed", async () => {
    open([NEVER, DUPLICATE]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    const row = rowOf("Jordan Ellis");
    expect(row.textContent).toContain("Mark as rebooked? This closes the row.");
    expect(screen.queryByText("Done today")).toBeNull();
    expect(headline()).toMatch(/^2 patients need a call back\./);
    click(within(row).getByRole("button", { name: "Cancel" }));
    expect(within(rowOf("Jordan Ellis")).getByRole("button", { name: "Rebooked" })).toBeInTheDocument();
    expect(screen.queryByText("Done today")).toBeNull();
  });

  it("can be undone from Done today while Overhear is still looking: the row comes back and the counts follow", async () => {
    open([NEVER, DUPLICATE]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    expect(headline()).toMatch(/^1 patient needs a call back\./);
    click(within(doneGroup()).getByRole("button", { name: "Undo: Jordan Ellis" }));
    expect(headline()).toMatch(/^2 patients need a call back\./);
    expect(screen.queryByText("Done today")).toBeNull();
    expect(within(rowOf("Jordan Ellis")).getByRole("button", { name: "I'll call Jordan Ellis" })).toBeInTheDocument();
  });

  it("can be undone on a sample too, and the status line counts the row while it is closed", async () => {
    open([], [NEVER, DUPLICATE]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    expect(document.body.textContent).toContain("1 marked rebooked by the front desk.");
    click(within(doneGroup()).getByRole("button", { name: "Undo: Jordan Ellis" }));
    expect(document.body.textContent).not.toContain("marked rebooked by the front desk");
  });
});

describe("a promise that is not a booking", () => {
  const TRANSFER = checkSample(JSON.parse(readFileSync("eval/engine/cases/sample-failed.json", "utf8"))).report;
  const openTransfer = () => render(<CallbackDesk view={callbackView({ own: [TRANSFER], samples: [], nowMs: NOW })} mode="session" recheck={NO_ANSWER} />);

  it("is a row that says what the call record shows, with no Rebooked and no schedule talk", async () => {
    openTransfer();
    expect(headline()).toMatch(/^1 patient needs a call back\./);
    const item = rows()[0];
    expect(item.textContent).toContain("What happened");
    expect(item.textContent).toContain("The agent said it would transfer the call. No transfer happened.");
    expect(item.textContent).not.toContain("Schedule");
    click(within(item).getByRole("button", { name: /^I'll call/ }));
    expect(within(rows()[0]).queryByRole("button", { name: "Rebooked" })).toBeNull();
    expect(within(rows()[0]).queryByRole("button", { name: /Already on the schedule/ })).toBeNull();
    click(within(rows()[0]).getByRole("button", { name: "Handled" }));
    expect(rows()[0].textContent).toContain("Mark as handled? This closes the row.");
    click(screen.getByRole("button", { name: "Confirm" }));
    expect(headline()).toBe("No one else needs a call back.");
    expect(doneGroup().textContent).toContain("Marked as handled.");
    expect(document.body.textContent).not.toContain("marked already on the schedule");
    click(within(doneGroup()).getByRole("button", { name: /^Undo:/ }));
    expect(headline()).toMatch(/^1 patient needs a call back\./);
  });
});

describe("already on the schedule", () => {
  it("closes the row as a false alarm, without claiming it first", async () => {
    open([NEVER, DUPLICATE]);
    await markAlready("Jordan Ellis");
    expect(headline()).toMatch(/^1 patient needs a call back\./);
    expect(doneGroup().textContent).toContain("Jordan Ellis. Marked already on the schedule.");
    expect(doneGroup().open).toBe(true);
    expect(document.body.textContent).not.toMatch(/Found on the schedule/i);
  });

  it("is also there while claimed", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    await markAlready("Jordan Ellis");
    expect(doneGroup().textContent).toContain("Marked already on the schedule.");
    expect(headline()).toBe("No one else needs a call back.");
  });

  it("asks once, inline, before closing, and Cancel leaves the row as it was", async () => {
    open([NEVER, DUPLICATE]);
    click(await screen.findByRole("button", { name: "Already on the schedule: Jordan Ellis" }));
    const row = rowOf("Jordan Ellis");
    expect(row.textContent).toContain("Mark as already on the schedule? This closes the row.");
    expect(screen.queryByText("Done today")).toBeNull();
    expect(headline()).toMatch(/^2 patients need a call back\./);
    click(within(row).getByRole("button", { name: "Cancel" }));
    expect(within(rowOf("Jordan Ellis")).getByRole("button", { name: "Already on the schedule: Jordan Ellis" })).toBeInTheDocument();
    expect(screen.queryByText("Done today")).toBeNull();
  });

  it("can be undone from Done today: the row comes back and the counts follow", async () => {
    open([NEVER, DUPLICATE]);
    await markAlready("Jordan Ellis");
    expect(headline()).toMatch(/^1 patient needs a call back\./);
    expect(screen.getByRole("status", { hidden: true }).parentElement?.textContent).toContain("1 marked already on the schedule by the front desk.");
    click(within(doneGroup()).getByRole("button", { name: "Undo: Jordan Ellis" }));
    expect(headline()).toMatch(/^2 patients need a call back\./);
    expect(screen.queryByText("Done today")).toBeNull();
    expect(document.body.textContent).not.toContain("marked already on the schedule by the front desk");
    expect(within(rowOf("Jordan Ellis")).getByRole("button", { name: "I'll call Jordan Ellis" })).toBeInTheDocument();
  });

  it("keeps Overhear's own count apart from what the front desk marked", async () => {
    open([NEVER, DUPLICATE]);
    const before = screen.getByText(/of \d+ bookings? from these calls/).textContent;
    await markAlready("Jordan Ellis");
    const after = screen.getByText(/of \d+ bookings? from these calls/).textContent;
    expect(after).toContain(before!.match(/\d+ of \d+ bookings? from these calls (is|are) on the schedule\./)![0]);
    expect(after).toContain("1 marked already on the schedule by the front desk.");
  });

  it("shows no Done today group while nothing is closed", async () => {
    open([NEVER, DUPLICATE]);
    expect(screen.queryByText("Done today")).toBeNull();
  });
});

describe("send to your vendor", () => {
  it("copies the absolute link to the report, says Link copied and notes it on the row", async () => {
    open([NEVER, DUPLICATE]);
    click(await screen.findByRole("button", { name: "Copy link for your vendor for Jordan Ellis" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/reports/${encodeURIComponent(NEVER.callId)}`);
    const row = rowOf("Jordan Ellis");
    await waitFor(() => expect(row.textContent).toContain("Link copied"));
    expect(row.textContent).toMatch(/Link copied for your vendor at \d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]{1,7}\./);
    expect(headline()).toMatch(/^2 patients need a call back\./);
  });

  it("carries the vendor note into Done today when the row is closed after", async () => {
    open([NEVER]);
    click(await screen.findByRole("button", { name: "Copy link for your vendor for Jordan Ellis" }));
    await waitFor(() => expect(rowOf("Jordan Ellis").textContent).toContain("Link copied for your vendor at"));
    await markAlready("Jordan Ellis");
    expect(doneGroup().textContent).toContain("Marked already on the schedule. Link copied for your vendor.");
  });

  it("offers a booking that could not be checked only that action", async () => {
    open([NEVER, FAILED_READ]);
    const group = await screen.findByRole("region", { name: /Couldn't check yet/ });
    expect(within(group).getAllByRole("button").map((b) => b.textContent)).toEqual(["Copy link for your vendor"]);
    click(within(group).getByRole("button"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expect.stringContaining(`/reports/${encodeURIComponent(FAILED_READ.callId)}`)));
    await waitFor(() => expect(within(group).getByText("Link copied")).toBeInTheDocument());
    expect(group.textContent).toMatch(/Link copied for your vendor at/);
  });

  it("says so when the link could not be copied, and notes nothing on the row", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    open([NEVER]);
    click(await screen.findByRole("button", { name: "Copy link for your vendor for Jordan Ellis" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't copy the link.");
    expect(rowOf("Jordan Ellis").textContent).not.toContain("Link copied for your vendor at");
    expect(screen.queryByText("Link copied")).toBeNull();
  });

  it("shows the link in a read-only field to copy by hand when the clipboard fails", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    open([NEVER]);
    click(await screen.findByRole("button", { name: "Copy link for your vendor for Jordan Ellis" }));
    const field = (await within(rowOf("Jordan Ellis")).findByLabelText("Link to the report")) as HTMLInputElement;
    expect(field).toHaveAttribute("readonly");
    expect(field.value).toBe(`${window.location.origin}/reports/${encodeURIComponent(NEVER.callId)}`);
  });

  it("names Hand back for people who use a screen reader", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    const hand = within(rowOf("Jordan Ellis")).getByRole("button", { name: "Hand back" });
    expect(hand).toHaveAccessibleDescription("Let someone else take this call.");
  });
});

describe("send to your vendor, local copy", () => {
  /** A local desk reads and writes its notes over the local API: an empty list to start, and every write accepted. */
  const stubLocalApi = () =>
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? new Response("{}", { status: 201 }) : Response.json({ events: [] }))));

  it("offers Copy call id, never a link, and copies only the call id", async () => {
    stubLocalApi();
    render(<CallbackDesk view={viewOf([NEVER])} mode="local" recheck={NO_ANSWER} />);
    click(await screen.findByRole("button", { name: "Copy call id for Jordan Ellis" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith(NEVER.callId);
    expect(screen.queryByRole("button", { name: /Copy link for your vendor/ })).toBeNull();
    const row = rowOf("Jordan Ellis");
    await waitFor(() => expect(row.textContent).toContain("Call id copied. Your vendor can find this call in Retell by its id."));
    expect(row.textContent).toMatch(/Call id copied for your vendor at \d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]{1,7}\./);
    expect(row.textContent).not.toContain("Link copied");
  });

  it("offers a booking that could not be checked the same action", async () => {
    stubLocalApi();
    render(<CallbackDesk view={viewOf([NEVER, FAILED_READ])} mode="local" recheck={NO_ANSWER} />);
    const group = await screen.findByRole("region", { name: /Couldn't check yet/ });
    expect(within(group).getAllByRole("button").map((b) => b.textContent)).toEqual(["Copy call id"]);
    click(within(group).getByRole("button"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(FAILED_READ.callId));
  });

  it("shows the id in a read-only field when the clipboard fails", async () => {
    stubLocalApi();
    writeText.mockRejectedValue(new Error("denied"));
    render(<CallbackDesk view={viewOf([NEVER])} mode="local" recheck={NO_ANSWER} />);
    click(await screen.findByRole("button", { name: "Copy call id for Jordan Ellis" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't copy the id.");
    const field = (await within(rowOf("Jordan Ellis")).findByLabelText("Retell call id")) as HTMLInputElement;
    expect(field).toHaveAttribute("readonly");
    expect(field.value).toBe(NEVER.callId);
  });

  it("the hosted copy still offers the link, with the old words", async () => {
    open([NEVER]);
    expect(await screen.findByRole("button", { name: "Copy link for your vendor for Jordan Ellis" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Copy call id/ })).toBeNull();
    expect(document.body.textContent).not.toContain("Retell");
  });
});

describe("what is kept, hosted copy", () => {
  it("keeps the desk in sessionStorage and brings it back after a fresh render", async () => {
    const first = open([NEVER, DUPLICATE]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Left a message" }));
    await markAlready("Daniel Okafor");
    first.unmount();

    open([NEVER, DUPLICATE]);
    await waitFor(() => expect(headline()).toMatch(/^1 patient needs a call back\./));
    expect(rowOf("Jordan Ellis").textContent).toContain("Left a message at");
    expect(doneGroup().textContent).toContain("Daniel Okafor. Marked already on the schedule.");
  });

  it("writes one entry per row, holding only types and times, and sends nothing to the server", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    open([NEVER]);
    await claim("Jordan Ellis");
    click(screen.getByRole("button", { name: "Rebooked" }));
    click(screen.getByRole("button", { name: "Confirm" }));
    const keys = Object.keys(window.sessionStorage);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain("overhear:callbacks:");
    const stored = window.sessionStorage.getItem(keys[0])!;
    expect(JSON.parse(stored).map((e: { type: string }) => e.type)).toEqual(["claimed", "rebooked"]);
    expect(stored).not.toContain("Jordan");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("ignores corrupt or old data and shows the row as open", async () => {
    const row = viewOf([NEVER]).rows[0];
    window.sessionStorage.setItem(`overhear:callbacks:${row.key}`, "{not json");
    open([NEVER]);
    expect(await screen.findByRole("button", { name: "I'll call Jordan Ellis" })).toBeInTheDocument();
    cleanup();
    window.sessionStorage.setItem(`overhear:callbacks:${row.key}`, JSON.stringify([{ kind: "old" }, { type: "bogus", atMs: 1 }, 7, null]));
    open([NEVER]);
    expect(await screen.findByRole("button", { name: "I'll call Jordan Ellis" })).toBeInTheDocument();
    expect(headline()).toMatch(/^1 patient needs a call back\./);
  });

  it("still works when the browser will not keep anything, and says so", async () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    open([NEVER]);
    await claim("Jordan Ellis");
    expect(screen.getByText("You're calling")).toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent("That didn't save.");
    spy.mockRestore();
  });
});

describe("what is kept, local copy", () => {
  it("reads each row's events from the local API and writes each new one there", async () => {
    const key = viewOf([NEVER]).rows[0].key;
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
        if (init?.method === "POST") return new Response("{}", { status: 201 });
        return Response.json({ events: [{ type: "claimed", atMs: 1700000000000 }] });
      }),
    );
    render(<CallbackDesk view={viewOf([NEVER])} mode="local" />);
    expect(await screen.findByText("You're calling")).toBeInTheDocument();
    expect(calls[0]).toMatchObject({ url: `/api/callbacks/${encodeURIComponent(key)}`, method: "GET" });
    click(screen.getByRole("button", { name: "Left a message" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const post = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(post.body!)).toMatchObject({ type: "left_message" });
    expect(Object.keys(window.sessionStorage)).toHaveLength(0);
  });

  it("says so when the local write fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => (init?.method === "POST" ? new Response("{}", { status: 500 }) : Response.json({ events: [] }))),
    );
    render(<CallbackDesk view={viewOf([NEVER])} mode="local" />);
    await claim("Jordan Ellis");
    expect(await screen.findByRole("alert")).toHaveTextContent("That didn't save.");
  });
});

describe("the page around the rows", () => {
  it("keeps indigo for I'll call and You're calling, and the buttons are native", async () => {
    open([NEVER, DUPLICATE]);
    const buttons = await screen.findAllByRole("button");
    for (const b of buttons) {
      expect(b.tagName).toBe("BUTTON");
      expect(b.getAttribute("type")).toBe("button");
      const indigo = /bg-report-accent|text-report-accent/.test(b.className);
      expect(indigo, b.textContent ?? "").toBe(/^I'll call/.test(b.textContent ?? ""));
    }
    await claim("Jordan Ellis");
    expect(screen.getByText("You're calling").className).toContain("text-report-accent");
    for (const b of within(rowOf("Jordan Ellis")).getAllByRole("button")) expect(b.className).not.toMatch(/bg-report-accent|text-report-accent/);
  });

  it("gives every control a 44 px target on a phone", async () => {
    open([NEVER]);
    await claim("Jordan Ellis");
    for (const b of screen.getAllByRole("button")) expect(b.className, b.textContent ?? "").toMatch(/\b(h-11|min-h-11)\b/);
    expect(screen.getByText("Suggested words").closest("summary")?.className).toContain("min-h-11");
  });

  it("reads the Done today group in the order they were closed, newest first", async () => {
    open([NEVER, DUPLICATE]);
    await markAlready("Daniel Okafor");
    await markAlready("Jordan Ellis");
    const items = within(doneGroup()).getAllByRole("listitem");
    expect(items.map((li) => li.textContent?.split(".")[0])).toEqual(["Jordan Ellis", "Daniel Okafor"]);
  });

  it("changes nothing for a list with no rows", () => {
    open([]);
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });
});

describe("applyDesk", () => {
  const view = viewOf([NEVER, DUPLICATE, MOVED, FAILED_READ]);
  const [a, b] = view.rows;
  const at = (type: string, key: string, atMs: number) => ({ type, key, atMs }) as never;

  it("is the same view when nothing was done", () => {
    // The fixture renames the rows after the view is built, so only its headline (a count of different patients) is recomputed.
    expect(applyDesk(view, {})).toEqual({ ...view, headline: "3 patients need a call back." });
  });

  it("drops closed rows from the rows and the count, and keeps the first visit to the rows left", () => {
    const next = applyDesk(view, deskState([at("false_alarm", a.key, 10), at("claimed", b.key, 11), at("rebooked", b.key, 12)]));
    expect(next.rows).toHaveLength(view.rows.length - 2);
    expect(next.closed.map((c) => [c.row.key, c.how])).toEqual([
      [b.key, "rebooked_checking"],
      [a.key, "false_alarm"],
    ]);
    expect(next.headline).toBe(`1 patient needs a call back.`);
    expect(next.status).toContain("1 is rebooked and being checked.");
    expect(next.status).toMatch(/1 couldn't be checked yet\.$/);
  });

  it("says no one needs a call back when every row is closed and a booking could not be checked", () => {
    const all = view.rows.flatMap((r, i) => [at("false_alarm", r.key, 10 + i)]);
    const next = applyDesk(view, deskState(all));
    expect(next.headline).toBe("No one else needs a call back.");
    expect(next.more).toBe(" 1 booking couldn't be checked yet.");
  });

  it("leaves a view with no list alone", () => {
    const none = viewOf([]);
    expect(applyDesk(none, deskState([at("false_alarm", "x", 1)]))).toBe(none);
  });
});
