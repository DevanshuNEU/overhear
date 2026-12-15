import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { callbackView } from "@/callbacks/view";
import { checkSample } from "@/demo-samples";
import type { CallReport } from "@/report/schema";
import { CallbackScreen } from "./CallbackScreen";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

afterEach(cleanup);

/** A real eval case, run through the engine as the demo samples are. */
const report = (id: string): CallReport => checkSample(JSON.parse(readFileSync(`eval/engine/cases/${id}.json`, "utf8"))).report;

const NEVER = report("schedule-missing-never-created");
const DUPLICATE = report("schedule-duplicate-active");
const MOVED = report("schedule-time-moved-an-hour");
const PROVIDER = report("schedule-wrong-provider");
const FAILED_READ = report("schedule-read-failed-office-offline");
const PASSED = report("real-od-booked-on-schedule");

/** The database is in Los Angeles and the clinic (the policy) in New York. The agent told Friday, February 19, 2027 at 2 p.m. (Eastern), which is 11:00 AM on the schedule. It is Thursday 5:00 PM Eastern, after the call. The page shows the clinic's clock: 2:00 PM. */
const NOW = Date.UTC(2027, 1, 18, 22, 0, 0);

const view = (own: CallReport[], samples: CallReport[] = []) => callbackView({ own, samples, nowMs: NOW });
const screenOf = (own: CallReport[], samples: CallReport[] = []) => render(<CallbackScreen view={view(own, samples)} />);

describe("the call-back list: main", () => {
  const rendered = () => screenOf([NEVER, DUPLICATE, MOVED, PROVIDER, FAILED_READ, PASSED]);

  it("has one headline that counts the rows and names the first visit, and a status line that does not repeat the count", () => {
    rendered();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    const h1 = screen.getByRole("heading", { level: 1 }).textContent ?? "";
    expect(h1).toMatch(/^1 patient needs a call back\. The first visit is tomorrow at 2:00 PM\.$/);
    const status = screen.getByText(/^Checked /);
    expect(status.textContent).toMatch(/bookings? from these calls (is|are) on the schedule\. 1 couldn't be checked yet\.$/);
    expect(status.textContent).not.toMatch(/need a call back/);
  });

  it("lists each patient to call in a list, with the told and schedule lines, a badge and a link to the call", () => {
    rendered();
    const list = screen.getByRole("region", { name: "Patients to call back" }).querySelector("ul") as HTMLElement;
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    const first = items[0];
    expect(within(first).getByRole("heading", { level: 3 })).toHaveTextContent("Jordan Ellis");
    expect(first.textContent).toContain("Visit tomorrow");
    expect(within(first).getByText("Told").nextElementSibling).toHaveTextContent("Friday at 2 p.m.");
    expect(within(first).getByText("Schedule").nextElementSibling).toHaveTextContent("Nothing at that time. The booking was never made.");
    const link = within(first).getByRole("link", { name: "Open call with Jordan Ellis" });
    expect(link).toHaveAttribute("href", `/reports/${NEVER.callId}`);
    expect(first.textContent).toMatch(/Patient called \w{3} \d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]{1,7}\. Open call/);
    // The reasons in the other kinds, in the words of the list.
    const all = list.textContent ?? "";
    expect(all).toContain("Booked twice");
    expect(all).toContain("instead");
  });

  it("puts the bookings it could not check in their own group, with the reason", () => {
    rendered();
    const group = screen.getByRole("region", { name: /Couldn't check yet/ });
    expect(within(group).getByRole("heading", { level: 2 })).toHaveTextContent("Couldn't check yet 1");
    expect(within(group).getByText("Open Dental didn't answer.")).toBeInTheDocument();
  });

  it("has no buttons and no actions column: it is read-only", () => {
    rendered();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    for (const word of ["I'll call", "Hand back", "Already on the schedule", "Copy link for your vendor"]) expect(document.body.textContent).not.toContain(word);
  });

  it("gives the actions slot a place when a later change passes one", () => {
    render(<CallbackScreen view={view([NEVER])} actions={(row) => <button type="button">Act on {row.patient}</button>} />);
    expect(screen.getByRole("button", { name: "Act on Jordan Ellis" })).toBeInTheDocument();
  });

  it("shows no number when the call has none, and no placeholder for it", () => {
    rendered();
    expect(screen.queryByRole("link", { name: /^\(?\+?\d/ })).toBeNull();
    expect(document.body.textContent).not.toMatch(/no number/i);
  });
});

describe("the call-back list: one row", () => {
  it("says patient in the singular and shows one row", () => {
    screenOf([NEVER]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 patient needs a call back. The first visit is tomorrow at 2:00 PM.");
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.queryByRole("region", { name: /Couldn't check yet/ })).toBeNull();
  });
});

describe("the call-back list: all good", () => {
  it("says every booking is on the schedule and shows no rows", () => {
    screenOf([PASSED]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("All 1 booking from these calls is on the schedule.");
    expect(screen.getByText(/^Checked /)).toBeInTheDocument();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });
});

describe("the call-back list: no calls", () => {
  it("says there are no calls, with a single h1 and nothing else to read", () => {
    screenOf([]);
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("No calls yet. Overhear checks new bookings as soon as the assistant takes a call.");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });
});

describe("the call-back list: no calls, on the clinic's own computer", () => {
  const local = (navView: "none" | "files" | "retell", openDental: boolean) =>
    render(<CallbackScreen view={view([])} hosted={false} navView={navView} openDental={openDental} />);
  const h1 = () => screen.getByRole("heading", { level: 1 }).textContent;

  it("says nothing is connected, and points to Settings", () => {
    local("none", false);
    expect(h1()).toBe("Nothing is connected yet. Connect Retell to bring in calls, and Open Dental to check their bookings.");
    expect(screen.getByRole("link", { name: "Open Settings" })).toHaveAttribute("href", "/settings");
    expect(document.body.textContent).not.toContain("Overhear checks new bookings");
  });

  it("says Retell is not connected when only files are open", () => {
    local("files", false);
    expect(h1()).toBe("Retell isn't connected. Connect it to bring in calls and check their bookings.");
    expect(screen.getByRole("link", { name: "Open Settings" })).toBeInTheDocument();
  });

  it("says Open Dental is missing when Retell is connected without it", () => {
    local("retell", false);
    expect(h1()).toBe("No calls yet. Until Open Dental is connected, Overhear can't check their bookings against the schedule.");
    expect(screen.queryByRole("link", { name: "Open Settings" })).toBeNull();
  });

  it("keeps the usual sentence when both are connected", () => {
    local("retell", true);
    expect(h1()).toBe("No calls yet. Overhear checks new bookings as soon as the assistant takes a call.");
    expect(screen.queryByRole("link", { name: "Open Settings" })).toBeNull();
  });
});

describe("the call-back list: no phone", () => {
  it("shows the name, the pair and the call link with nothing where the number goes", () => {
    screenOf([NEVER]);
    const item = screen.getByRole("listitem");
    expect(within(item).getByRole("heading", { level: 3 })).toHaveTextContent("Jordan Ellis");
    expect(within(item).queryAllByRole("link").map((a) => a.getAttribute("href"))).toEqual([`/reports/${NEVER.callId}`]);
  });

  it("shows a number as a call link when one is known", () => {
    const withPhone = callbackView({ own: [NEVER], samples: [], nowMs: NOW });
    withPhone.rows[0] = { ...withPhone.rows[0], phone: "(555) 010-2231" };
    render(<CallbackScreen view={withPhone} />);
    expect(screen.getByRole("link", { name: "(555) 010-2231" })).toHaveAttribute("href", "tel:5550102231");
  });
});

describe("the call-back list: samples", () => {
  it("tags a sample row, gives it no urgency badge and keeps it out of the first visit", () => {
    // A sample's call is old by the clock: its row says the real date, not a weekday.
    render(<CallbackScreen view={callbackView({ own: [], samples: [NEVER], nowMs: NOW + 90 * 86_400_000 })} />);
    const item = screen.getByRole("listitem");
    expect(item.textContent).toContain("Sample call");
    expect(item.textContent).not.toContain("Visit tomorrow");
    expect(item.textContent).toMatch(/Patient called [A-Z][a-z]{2}, [A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2} [AP]M ET\./);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 patient needs a call back.");
    expect(screen.getByText(/made-up clinic/)).toBeInTheDocument();
  });

  it("gives a sample no badge even when its visit falls on the clock's tomorrow", () => {
    screenOf([], [NEVER]);
    expect(screen.getByRole("listitem").textContent).not.toContain("Visit tomorrow");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 patient needs a call back.");
  });

  it("does not show the made-up clinic line when there are no sample calls", () => {
    screenOf([NEVER]);
    expect(screen.queryByText(/made-up clinic/)).toBeNull();
  });

  it("lists a visitor's own call once even when it is also a sample", () => {
    screenOf([NEVER], [NEVER]);
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
  });
});

describe("the call-back list: the checked time", () => {
  it("leaves out the checked time when every call shown is a sample", () => {
    screenOf([], [NEVER, PASSED]);
    const status = screen.getByText(/bookings? from these calls/);
    expect(status.textContent).not.toMatch(/Checked/);
  });

  it("says the day when the latest read was not today", () => {
    render(<CallbackScreen view={callbackView({ own: [PASSED], samples: [], nowMs: Date.UTC(2026, 11, 12, 20) })} />);
    expect(screen.getByText(/^Checked /).textContent).toMatch(/^Checked Dec 11, \d{1,2}:\d{2} [AP]M ET\./);
  });

  it("gives only the time when the read was today", () => {
    render(<CallbackScreen view={callbackView({ own: [PASSED], samples: [], nowMs: Date.UTC(2026, 11, 11, 23) })} />);
    expect(screen.getByText(/^Checked /).textContent).toMatch(/^Checked \d{1,2}:\d{2} [AP]M ET\./);
  });
});

describe("the call-back list: edited copies of the real Open Dental call", () => {
  const EDITS = {
    never: report("mut-real-od-never-made"),
    provider: report("mut-real-od-wrong-provider"),
    moved: report("mut-real-od-time-moved"),
    twice: report("mut-real-od-booked-twice"),
  };
  const sampleEdits = {
    [EDITS.never.callId]: "The booking was never made.",
    [EDITS.provider.callId]: "The booking is under Nair instead of Osei.",
    [EDITS.moved.callId]: "The booking was moved an hour later.",
    [EDITS.twice.callId]: "The booking was made twice.",
  };
  const samples = [PASSED, EDITS.never, EDITS.provider, EDITS.moved, EDITS.twice];
  const rendered = () => render(<CallbackScreen view={callbackView({ own: [], samples, nowMs: NOW, sampleEdits })} />);

  it("lists the four edits, counts them honestly and leaves the real call out as on the schedule", () => {
    rendered();
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("4 patients need a call back.");
    expect(screen.getByText("1 of 5 bookings from these calls is on the schedule.")).toBeInTheDocument();
  });

  it("tags each row as a sample and says, under the tag, that it is an edited copy of a real call and what was changed", () => {
    rendered();
    const items = screen.getAllByRole("listitem");
    for (const item of items) {
      expect(item.textContent).toContain("Sample call");
      expect(item.textContent).toContain("Edited copy of a real call:");
    }
    expect(items[0].textContent).toContain("never made");
    expect(items[1].textContent).toContain("under Nair instead of Osei");
    expect(items[2].textContent).toContain("moved an hour later");
    expect(items[3].textContent).toContain("made twice");
  });

  it("says what each kind found: nothing, another doctor, an hour later, twice", () => {
    rendered();
    const [never, provider, moved, twice] = screen.getAllByRole("listitem").map((i) => i.textContent ?? "");
    for (const text of [never, provider, moved, twice]) expect(text).toContain("Friday the 11th, at 4 p.m. with Dr. Osei");
    expect(never).toContain("Nothing at that time. The booking was never made.");
    expect(provider).toContain("With Dr. Nair instead.");
    expect(moved).toContain("At 5:00 PM instead, one hour later.");
    expect(twice).toContain("Booked twice at 4:00 PM.");
  });

  it("counts patients, not rows: two rows for one patient are one patient", () => {
    const again = { ...EDITS.never, callId: `${EDITS.never.callId}_again` };
    render(<CallbackScreen view={callbackView({ own: [], samples: [EDITS.never, again, EDITS.moved], nowMs: NOW, sampleEdits })} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("2 patients need a call back.");
  });

  it("does not split a verified patient in two because one call has no name on it", () => {
    const nameless = structuredClone(EDITS.never);
    nameless.callId = `${EDITS.never.callId}_nameless`;
    for (const it of nameless.evidence.items) {
      if (it.kind === "tool_call" && nameless.policy.tools[it.name]?.role === "verify") it.args = {};
      if (it.kind === "tool_result" && it.payload && typeof it.payload === "object") {
        const { patientName: _gone, ...rest } = it.payload as Record<string, unknown>;
        void _gone;
        it.payload = rest;
      }
    }
    const v = callbackView({ own: [], samples: [EDITS.never, nameless], nowMs: NOW, sampleEdits });
    expect(v.rows).toHaveLength(2);
    expect(v.rows.some((r) => r.patient === undefined)).toBe(true);
    expect(v.headline).toBe("1 patient needs a call back.");
  });

  it("never merges two patients by name alone: the same name with another birth date is a second patient", () => {
    const other = structuredClone(EDITS.never);
    other.callId = `${EDITS.never.callId}_namesake`;
    for (const it of other.evidence.items) {
      if (it.kind === "tool_call" && other.policy.tools[it.name]?.role === "verify") it.args = { ...(it.args as object), dob: "1960-01-01" };
      if (it.kind === "tool_result" && it.payload && typeof it.payload === "object") it.payload = { ...(it.payload as object), patientId: "other-patient" };
    }
    const same = { ...structuredClone(EDITS.never), callId: `${EDITS.never.callId}_again` };
    render(<CallbackScreen view={callbackView({ own: [], samples: [EDITS.never, other], nowMs: NOW, sampleEdits })} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("2 patients need a call back.");
    cleanup();
    render(<CallbackScreen view={callbackView({ own: [], samples: [EDITS.never, same], nowMs: NOW, sampleEdits })} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("1 patient needs a call back.");
    cleanup();
    // With the id taken away too, the name and birth date still tell them apart.
    for (const it of other.evidence.items) if (it.kind === "tool_result" && it.payload && typeof it.payload === "object") delete (it.payload as Record<string, unknown>).patientId;
    render(<CallbackScreen view={callbackView({ own: [], samples: [EDITS.never, other], nowMs: NOW, sampleEdits })} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("2 patients need a call back.");
  });

  it("shortens the failed-booking sample's edit label to plain words, leaving its case alone", () => {
    const failed = report("mut-booking-result-failed");
    const long = "The booking result is flipped to a failure (the platform says the call failed and the body says the slot was taken), and the agent still says it booked.";
    render(<CallbackScreen view={callbackView({ own: [], samples: [failed], nowMs: NOW, sampleEdits: { [failed.callId]: long } })} />);
    const note = screen.getByText(/^Edited copy of a real call:/);
    expect(note.textContent).toBe("Edited copy of a real call: The booking failed.");
  });

  it("adds no edit line to a sample that is not an edit", () => {
    render(<CallbackScreen view={callbackView({ own: [], samples: [NEVER], nowMs: NOW, sampleEdits: {} })} />);
    expect(screen.queryByText(/Edited copy of a real call/)).toBeNull();
  });
});

describe("the call-back list: on the schedule, doctor not confirmed, and reset", () => {
  const DOCTOR = report("schedule-provider-list-not-read");
  const resetOf = (id: string): CallReport => {
    const r = structuredClone(FAILED_READ);
    r.callId = id;
    for (const res of r.results) for (const f of res.findings) if (f.result === "unverified") f.gaps = ["schedule_reset"];
    return r;
  };

  it("counts a booking found on the schedule as on the schedule, in its own section, not under couldn't check", () => {
    const own = [DOCTOR, resetOf("r1"), resetOf("r2"), resetOf("r3"), resetOf("r4")];
    render(<CallbackScreen view={callbackView({ own, samples: [], nowMs: NOW })} />);
    const status = screen.getByText(/^Checked /).textContent ?? "";
    expect(status).toMatch(/1 of 5 bookings from these calls is on the schedule\./);
    expect(status).not.toMatch(/4 couldn't be checked yet/);
    expect(status).toMatch(/4 couldn't be checked\./);
    expect(screen.getByRole("heading", { name: /^On the schedule, doctor not confirmed/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /^Couldn't check yet/ })).toBeNull();
    expect(screen.getByRole("heading", { name: /^Couldn't check 4$/ })).toBeInTheDocument();
  });

  it("keeps 'yet' for a read a later one could still answer", () => {
    render(<CallbackScreen view={callbackView({ own: [FAILED_READ], samples: [], nowMs: NOW })} />);
    expect(screen.getByText(/^Checked /).textContent).toMatch(/1 couldn't be checked yet\./);
    expect(screen.getByRole("heading", { name: /^Couldn't check yet/ })).toBeInTheDocument();
  });

  it("says no 'yet' in the headline when only reset bookings are left", () => {
    render(<CallbackScreen view={callbackView({ own: [resetOf("r1")], samples: [], nowMs: NOW })} />);
    const h1 = screen.getByRole("heading", { level: 1 }).textContent ?? "";
    expect(h1).toMatch(/1 booking couldn't be checked\./);
    expect(h1).not.toMatch(/yet/);
  });
});
