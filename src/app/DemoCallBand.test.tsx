import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { sampleRows } from "@/demo-samples";
import { DemoCallBand } from "./DemoCallBand";
import { DEMO_PERSONAS } from "@/demo/personas";
import { DEMO_PROVIDERS } from "@/demo/providers";
import { busyMinutes, DEMO_CALL_WORDS as WORDS, formatElapsed, hyphenSpelling } from "./demoCallWords";

// A stand-in for the SDK's client: enough of an event emitter to drive call_started, call_ended and error without a microphone,
// a transport or the network. Defined in vi.hoisted because vi.mock's factory is hoisted above the imports.
const { FakeClient, clients } = vi.hoisted(() => {
  const clients: InstanceType<typeof FakeClient>[] = [];
  class FakeClient {
    static failStart = false;
    startCall = vi.fn(async () => {
      if (FakeClient.failStart) throw new Error("could not join");
    });
    stopCall = vi.fn(() => {
      if (this.connected) this.emit("call_ended");
      this.connected = false;
    });
    removeAllListeners = vi.fn();
    connected = false;
    private listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    constructor() {
      clients.push(this);
    }
    on(event: string, handler: (...args: unknown[]) => void) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), handler]);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const handler of this.listeners.get(event) ?? []) handler(...args);
    }
  }
  return { FakeClient, clients };
});
vi.mock("retell-client-js-sdk", () => ({ RetellWebClient: FakeClient }));

const CALL = { callId: "call_1", accessToken: "tok_1", transport: "gateway", iceServers: [] };
const ROW = sampleRows().find((r) => r.verdict === "failed")!;
const READY = { status: "ready", row: { ...ROW, callId: "call_1" } };

type Script = { status: number; body: unknown };
/** A fake server. `start` answers the POST; `results` is the script for the GET: each ask takes the next entry, the last one repeats. */
function fakeServer(opts: { start?: Script | (() => Promise<Response>); results?: Script[] } = {}) {
  const calls: { method: string; url: string }[] = [];
  const asks: number[] = [];
  const bodies: unknown[] = [];
  let ask = 0;
  const json = (s: Script) => new Response(JSON.stringify(s.body), { status: s.status });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ method, url });
      if (method === "POST" && url === "/api/demo-calls") {
        bodies.push(init?.body);
        const start = opts.start;
        if (typeof start === "function") return start();
        return json(start ?? { status: 200, body: CALL });
      }
      if (method === "GET" && url === "/api/demo-calls/call_1") {
        const script = opts.results ?? [{ status: 200, body: { status: "processing" } }];
        const entry = script[Math.min(ask, script.length - 1)];
        ask += 1;
        asks.push(Date.now());
        return json(entry);
      }
      throw new Error(`unexpected ${method} ${url}`);
    }),
  );
  return { calls, asks, bodies, asked: () => calls.filter((c) => c.method === "GET").length };
}

function mic(grant = true) {
  const getUserMedia = vi.fn(async () => {
    if (!grant) throw new DOMException("denied", "NotAllowedError");
    return { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;
  });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  return getUserMedia;
}

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const client = () => clients[clients.length - 1];
const connect = async () => {
  press(WORDS.call);
  await flush();
  act(() => {
    client().connected = true;
    client().emit("call_started");
  });
};

beforeEach(() => {
  vi.useFakeTimers();
  clients.length = 0;
  FakeClient.failStart = false;
  mic();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the demo call band", () => {
  const DOCTORS = DEMO_PROVIDERS.map((p) => p.name);
  const FIRST = DEMO_PERSONAS.find((p) => p.name !== "Devanshu Chicholikar")!;

  it("idle: the heading, the lead and three numbered steps that name the first test patient, in that order", () => {
    fakeServer();
    render(<DemoCallBand />);
    const heading = screen.getByRole("heading", { name: WORDS.heading });
    expect(heading).toHaveTextContent("Call our demo agent. Get your own report in seconds.");
    const lead = screen.getByText(WORDS.lead);
    const steps = Array.from(document.querySelectorAll("ol > li"));
    expect(steps.map((li) => li.textContent?.replace(/^\d/, ""))).toEqual([
      "Call Riley from this page. Calls end after 5 minutes.",
      `Book, move or cancel an appointment as ${FIRST.name}, a test patient.`,
      "Hang up. Your report appears here a few seconds later.",
    ]);
    expect(steps[0].querySelector("b")).toHaveTextContent("Call Riley");
    const button = screen.getByRole("button", { name: "Call the demo agent" });
    expect(heading.compareDocumentPosition(lead) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(lead.compareDocumentPosition(steps[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(steps[2].compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("idle: a primary call button with a microphone icon, full width on a phone, and the microphone note under it", () => {
    fakeServer();
    render(<DemoCallBand />);
    const button = screen.getByRole("button", { name: "Call the demo agent" });
    expect(button).toHaveClass("bg-report-accent");
    expect(button).toBeEnabled();
    expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(button).toHaveClass("w-full", "sm:w-auto");
    const note = screen.getByText("Works in Safari and Chrome on a phone. Your browser will ask to use the microphone. Retell records demo calls, so use the test patient.");
    // Normal-size text, not the small gray fine print.
    expect(note).not.toHaveClass("text-report-muted", "text-[13px]");
    expect(button.parentElement).toContainElement(note);
  });

  it("idle: the privacy fine print sits in a closed details element under the button", () => {
    fakeServer();
    render(<DemoCallBand />);
    const summary = screen.getByText("What happens to your call");
    const details = summary.closest("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details).toHaveTextContent("The demo clinic logs each request for a day. Overhear keeps your call in memory for an hour and shows it only to you.");
    expect(screen.getByRole("button", { name: WORDS.call }).compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("idle: the sheet names the first test patient, born date and the name as letter chips, never the excluded name", () => {
    fakeServer();
    render(<DemoCallBand />);
    const sheet = screen.getByRole("complementary", { name: "Keep this open on the call" });
    expect(within(sheet).getByText("Call as this test patient")).toBeInTheDocument();
    expect(within(sheet).getByText("Maya Shah")).toBeInTheDocument();
    expect(within(sheet).getByText("Born May 14, 1992")).toBeInTheDocument();
    // No letter chips: the spelling is one plain line under the birth date.
    expect(within(sheet).queryByRole("img")).toBeNull();
    expect(within(sheet).getByText("If asked to spell it: M-A-Y-A, S-H-A-H.")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/Devanshu|Chicholikar|D, E, V/);
    expect(DEMO_PERSONAS.map((p) => p.name)).toContain("Devanshu Chicholikar");
  });

  it("idle: the sheet's facts come from the shared provider list, with the zone and what Riley can't do", () => {
    fakeServer();
    render(<DemoCallBand />);
    const sheet = screen.getByRole("complementary");
    expect(DOCTORS.length).toBeGreaterThan(0);
    expect(Array.from(sheet.querySelectorAll("dd li")).map((li) => li.textContent)).toEqual(DOCTORS);
    const terms = Array.from(sheet.querySelectorAll("dt")).map((t) => [t.textContent, t.nextElementSibling?.textContent]);
    expect(terms).toEqual([
      ["Doctors", DOCTORS.join("")],
      ["Times", "Eastern Time. The clinic is in New York."],
      ["Riley can\u2019t", "Give medical advice or transfer calls."],
    ]);
  });

  it("idle: Riley's transfer line shows only when the featured call is that transfer", () => {
    fakeServer();
    const line = "In September she promised a transfer anyway. That\u2019s the call at the top of this page.";
    const { unmount } = render(<DemoCallBand />);
    expect(screen.queryByText(line)).toBeNull();
    unmount();
    render(<DemoCallBand heroTransfer />);
    const fact = screen.getByText("Riley can\u2019t").nextElementSibling as HTMLElement;
    expect(fact).toHaveTextContent("Give medical advice or transfer calls.");
    expect(within(fact).getByText(line)).toHaveClass("text-report-muted");
  });

  it("idle: the other test patients are under a details element in DEMO_PERSONAS order, without the excluded name", () => {
    fakeServer();
    render(<DemoCallBand />);
    const sheet = screen.getByRole("complementary");
    const details = sheet.querySelector("details") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")).toHaveTextContent("8 more test patients");
    const lines = Array.from(details.querySelectorAll("li")).map((li) => li.textContent);
    expect(lines).toEqual([
      "Emily Carter, born January 30, 1997",
      "Oliver Hughes, born November 11, 1982",
      "Diego Hernandez, born March 21, 1989",
      "Kofi Mensah, born December 3, 1984",
      "Zara Okafor, born February 26, 1993",
      "Luca Rossi, born September 12, 1990",
      "Lena Fischer, born June 19, 1986",
      "Jordan Ellis, born March 14, 1985",
    ]);
    expect(within(details).getByText("If the agent can’t find the file, it will ask you to spell the name.")).toBeInTheDocument();
  });

  it("derives the spelled line from the persona's name, hyphen-joined with a comma between first and last", () => {
    expect(hyphenSpelling("Aisha Rahman")).toBe("A-I-S-H-A, R-A-H-M-A-N");
    expect(hyphenSpelling("Kenji Watanabe")).toBe("K-E-N-J-I, W-A-T-A-N-A-B-E");
    expect(hyphenSpelling("Mary-Jane O'Neil")).toBe("M-A-R-Y-J-A-N-E, O-N-E-I-L");
    expect(hyphenSpelling("Cher")).toBe("C-H-E-R");
    expect(WORDS.spellLine("Maya Shah")).toBe("If asked to spell it: M-A-Y-A, S-H-A-H.");
  });

  it("keeps the sheet and the two-column layout while connecting, live and checking, and changes only the left column", async () => {
    fakeServer();
    const { container } = render(<DemoCallBand />);
    const columns = container.querySelector("section > div") as HTMLElement;
    expect(columns.className).toContain("min-[900px]:grid-cols-");
    const sheet = () => screen.getByRole("complementary", { name: "Keep this open on the call" });
    press(WORDS.call);
    await flush();
    expect(screen.getByText("Connecting")).toBeInTheDocument();
    expect(sheet()).toBeVisible();
    expect(within(sheet()).getByText("Maya Shah")).toBeVisible();
    expect(screen.queryByText(WORDS.heading)).toBeNull();
    act(() => {
      client().connected = true;
      client().emit("call_started");
    });
    expect(screen.getByText("On the call with the demo agent")).toBeInTheDocument();
    expect(sheet()).toBeVisible();
    expect(within(sheet()).getByText("Eastern Time. The clinic is in New York.")).toBeVisible();
    press("Hang up");
    expect(screen.getByText("Checking your call")).toBeInTheDocument();
    expect(sheet()).toBeVisible();
    expect(within(sheet()).getByText("Born May 14, 1992")).toBeVisible();
  });

  it("sends the browser's time zone in the start request, and nothing else", async () => {
    const server = fakeServer();
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(JSON.parse(String(server.bodies[0]))).toEqual({ timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  it("is a band, not a card: a hairline above and below, no shadow", () => {
    fakeServer();
    render(<DemoCallBand />);
    const band = screen.getByRole("region");
    expect(band).toHaveClass("border-y", "border-report-line");
    expect(band.className).not.toMatch(/shadow|rounded|bg-/);
    expect(screen.getByRole("complementary").className).not.toMatch(/shadow/);
  });

  it("asks for the microphone first: the button is disabled and says to allow it, and no call is made yet", async () => {
    const server = fakeServer();
    let grant: (stream: MediaStream) => void = () => {};
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia: () => new Promise<MediaStream>((resolve) => (grant = resolve)) },
      configurable: true,
    });
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByRole("button", { name: "Allow the microphone to start" })).toBeDisabled();
    expect(server.calls).toEqual([]);
    await act(async () => grant({ getTracks: () => [] } as unknown as MediaStream));
    expect(server.calls).toEqual([{ method: "POST", url: "/api/demo-calls" }]);
  });

  it("a blocked microphone says so and offers Try again; no call is made", async () => {
    const server = fakeServer();
    mic(false);
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText("Your browser blocked the microphone. Allow it for this site, then try again.")).toBeInTheDocument();
    expect(server.calls).toEqual([]);
    mic(true);
    press("Try again");
    await flush();
    expect(server.calls.length).toBe(1);
  });

  it("a browser with no microphone API reads as blocked", async () => {
    fakeServer();
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText(WORDS.micBlocked)).toBeInTheDocument();
  });

  it("says Connecting while the call is joining, and starts the SDK with the four fields only", async () => {
    fakeServer();
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText("Connecting")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(client().startCall).toHaveBeenCalledWith({ callId: "call_1", accessToken: "tok_1", transport: "gateway", iceServers: [] });
  });

  it("in the call: says who it is on with the time, which moves once a second, and offers Hang up", async () => {
    fakeServer();
    render(<DemoCallBand />);
    await connect();
    expect(screen.getByText("On the call with the demo agent")).toBeInTheDocument();
    expect(screen.getByLabelText(WORDS.elapsedLabel)).toHaveTextContent("0:00");
    await advance(1000);
    expect(screen.getByLabelText(WORDS.elapsedLabel)).toHaveTextContent("0:01");
    await advance(64_000);
    expect(screen.getByLabelText(WORDS.elapsedLabel)).toHaveTextContent("1:05");
    const hang = screen.getByRole("button", { name: "Hang up" });
    expect(hang).toHaveClass("border-report-critical", "text-report-critical");
    expect(hang).not.toHaveClass("bg-report-accent");
  });

  it("Hang up ends the call and goes on to Checking your call, with the spinner held back", async () => {
    fakeServer();
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    expect(client().stopCall).toHaveBeenCalled();
    expect(screen.getByText("Checking your call")).toBeInTheDocument();
    // The spinner comes in through the report-delayed class, which holds it back for 250 ms and fades it in over 150: about 400.
    expect(document.querySelector(".report-delayed")).toBeInTheDocument();
  });

  it("after the call, asks for the result every 3 seconds, never faster than every 2, and then shows Your call with the row", async () => {
    const server = fakeServer({ results: [{ status: 200, body: { status: "processing" } }, { status: 200, body: { status: "processing" } }, { status: 200, body: READY }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    expect(server.asked()).toBe(0);
    await advance(3000);
    await advance(3000);
    await advance(3000);
    expect(server.asked()).toBe(3);
    for (let i = 1; i < server.asks.length; i++) expect(server.asks[i] - server.asks[i - 1]).toBeGreaterThanOrEqual(2000);
    expect(screen.getByText("Your call")).toBeInTheDocument();
    const card = document.querySelector('[data-call-id="call_1"]')!;
    expect(card).toHaveAttribute("data-state", "failed");
    expect(within(card as HTMLElement).getByRole("link", { name: "Open your report" })).toHaveAttribute("href", "/reports/call_1");
    expect(within(card as HTMLElement).getByText("Failed")).toBeInTheDocument();
    expect(within(card as HTMLElement).getByText(ROW.lead ?? ROW.headline!)).toBeInTheDocument();
    expect(card.querySelector("button")).toHaveTextContent("Call again");
    // A call with a broken promise has no nudge to book something.
    expect(screen.queryByText(WORDS.noPromiseNudge)).toBeNull();
    // It stops asking once it has the answer.
    await advance(30_000);
    expect(server.asked()).toBe(3);
  });

  it("never asks faster than every 2 seconds even when told to", async () => {
    const server = fakeServer({ results: [{ status: 200, body: { status: "processing" } }, { status: 200, body: READY }] });
    render(<DemoCallBand pollMs={10} />);
    await connect();
    press("Hang up");
    await advance(1999);
    expect(server.asked()).toBe(0);
    await advance(1);
    expect(server.asked()).toBe(1);
  });

  it("Call again starts the next call at once", async () => {
    const server = fakeServer({ results: [{ status: 200, body: READY }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    press("Call again");
    await flush();
    expect(server.calls.filter((c) => c.method === "POST").length).toBe(2);
    expect(clients.length).toBe(2);
    expect(screen.getByText("Connecting")).toBeInTheDocument();
  });

  it("a call that never connects says so, with Try again", async () => {
    fakeServer();
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    act(() => client().emit("error"));
    expect(screen.getByText(WORDS.didNotConnect)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("an SDK that cannot start the call says it did not connect", async () => {
    fakeServer();
    FakeClient.failStart = true;
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText(WORDS.didNotConnect)).toBeInTheDocument();
    expect(client().stopCall).toHaveBeenCalled();
  });

  it("the server saying the call did not connect gives the same sentence", async () => {
    fakeServer({ results: [{ status: 200, body: { status: "did_not_connect" } }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    expect(screen.getByText(WORDS.didNotConnect)).toBeInTheDocument();
  });

  async function finishWith(row: object) {
    const server = fakeServer({ results: [{ status: 200, body: { status: "ready", row: { ...row, callId: "call_1" } } }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    return server;
  }

  it("Your call result: the verdict, the row's own sentence, Open your report and Call again, and no nudge when a promise was checked", async () => {
    await finishWith(ROW);
    const card = document.querySelector('[data-call-id="call_1"]') as HTMLElement;
    expect(screen.getByRole("heading", { name: "Your call" })).toBeInTheDocument();
    expect(card).toHaveTextContent(ROW.lead ?? ROW.headline!);
    const buttons = within(card).getAllByRole("link").concat(within(card).getAllByRole("button"));
    expect(buttons.map((b) => b.textContent)).toEqual(["Open your report", "Call again"]);
    expect(within(card).getByRole("link", { name: "Open your report" })).toHaveClass("bg-report-accent");
    expect(card.querySelector("ul")).toBeNull();
  });

  it("keeps asking while a schedule read is still to come, says when, and shows the final row when it is in", async () => {
    const passed = sampleRows().find((r) => r.verdict === "passed")!;
    const wait = { status: "ready", row: { ...ROW, callId: "call_1" }, scheduleReads: [{ ref: "5001", dueInSec: 12 }] };
    const server = fakeServer({ results: [{ status: 200, body: wait }, { status: 200, body: wait }, { status: 200, body: { status: "ready", row: { ...passed, callId: "call_1" } } }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    const card = () => document.querySelector('[data-call-id="call_1"]') as HTMLElement;
    expect(card()).toHaveAttribute("data-state", "checking");
    expect(card()).toHaveTextContent(WORDS.scheduleWait(12));
    // The link would stop the polling and open a stale report, so it is not there yet.
    expect(within(card()).queryByRole("link", { name: "Open your report" })).toBeNull();
    await advance(3000);
    expect(server.asked()).toBeGreaterThanOrEqual(2);
    await advance(3000);
    expect(card()).toHaveAttribute("data-state", "passed");
    expect(card()).not.toHaveTextContent("schedule is checked in");
    expect(within(card()).getByRole("link", { name: "Open your report" })).toBeInTheDocument();
    const asked = server.asked();
    await advance(30_000);
    expect(server.asked()).toBe(asked);
  });

  describe("while a schedule read is still due", () => {
    const BOOKING = "Friday, December 11 at 4:00 PM with Dr. Osei";
    const waiting = (dueInSec: number, extra: object = {}) => ({ status: "ready", row: { ...ROW, callId: "call_1" }, scheduleReads: [{ ref: "5001", dueInSec }], ...extra });
    const card = () => document.querySelector('[data-call-id="call_1"]') as HTMLElement;
    async function hangUpAndPoll(results: Script[], pollMs?: number) {
      const server = fakeServer({ results });
      render(<DemoCallBand pollMs={pollMs} />);
      await connect();
      press("Hang up");
      await advance(pollMs ?? 3000);
      return server;
    }
    const noMatchMedia = () => Object.defineProperty(window, "matchMedia", { value: undefined, configurable: true, writable: true });
    const reducedMotion = (reduce: boolean) =>
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: (query: string) => ({ matches: reduce && query.includes("reduce"), media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
      });
    afterEach(noMatchMedia);

    it("with the booking known: a Checking status, what is known, and the countdown, with no verdict", async () => {
      await hangUpAndPoll([{ status: 200, body: waiting(47, { booking: BOOKING }) }]);
      expect(card()).toHaveAttribute("data-state", "checking");
      const status = within(card()).getByRole("status");
      expect(status).toHaveAttribute("aria-live", "polite");
      expect(status).toHaveTextContent(WORDS.checkingStatus);
      expect(status).toHaveTextContent(`Booked for ${BOOKING}. Checking the clinic’s schedule.`);
      expect(card()).toHaveTextContent("The clinic’s schedule is checked in 47 seconds. This card updates.");
      // The ticking line is outside the live region, so a screen reader hears the status once and not every second.
      expect(status).not.toHaveTextContent("47 seconds");
      expect(card()).not.toHaveTextContent("Needs review");
      expect(card()).not.toHaveTextContent(ROW.lead ?? ROW.headline!);
      expect(within(card()).queryByRole("link", { name: "Open your report" })).toBeNull();
      expect(within(card()).getByRole("button", { name: "Call again" })).toBeInTheDocument();
    });

    it("with no booking details: says only that it is checking", async () => {
      await hangUpAndPoll([{ status: 200, body: waiting(47) }]);
      const status = within(card()).getByRole("status");
      expect(status).toHaveTextContent(WORDS.checkingStatus);
      expect(status).toHaveTextContent("Checking the clinic’s schedule.");
      expect(status).not.toHaveTextContent("Booked for");
      expect(card()).not.toHaveTextContent("Needs review");
    });

    it("due now: says it is checking now, with no number", async () => {
      await hangUpAndPoll([{ status: 200, body: waiting(0, { booking: BOOKING }) }]);
      expect(card()).toHaveTextContent("Checking the clinic’s schedule now.");
      expect(card()).not.toHaveTextContent("is checked in");
      expect(card()).not.toHaveTextContent("0 seconds");
    });

    it("counts down each second between polls, down to checking now, and does not touch the status text", async () => {
      const server = await hangUpAndPoll([{ status: 200, body: waiting(3, { booking: BOOKING }) }], 30_000);
      const asked = server.asked();
      const status = within(card()).getByRole("status");
      const before = status.textContent;
      expect(card()).toHaveTextContent("checked in 3 seconds");
      await advance(1000);
      expect(card()).toHaveTextContent("checked in 2 seconds");
      await advance(1000);
      expect(card()).toHaveTextContent("checked in 1 second.");
      await advance(1000);
      expect(card()).toHaveTextContent("Checking the clinic’s schedule now.");
      await advance(5000);
      expect(card()).toHaveTextContent("Checking the clinic’s schedule now.");
      expect(server.asked()).toBe(asked);
      expect(within(card()).getByRole("status")).toBe(status);
      expect(status.textContent).toBe(before);
    });

    it("a new poll answer sets the countdown again", async () => {
      await hangUpAndPoll([{ status: 200, body: waiting(8) }, { status: 200, body: waiting(30) }]);
      expect(card()).toHaveTextContent("checked in 8 seconds");
      await advance(3000);
      expect(card()).toHaveTextContent("checked in 30 seconds");
    });

    it("spins the checking mark, unless the person asked for reduced motion; the words are the same either way", async () => {
      reducedMotion(false);
      await hangUpAndPoll([{ status: 200, body: waiting(20, { booking: BOOKING }) }], 30_000);
      expect(card().querySelector(".animate-spin")).not.toBeNull();
      const words = card().textContent;
      cleanup();
      reducedMotion(true);
      await hangUpAndPoll([{ status: 200, body: waiting(20, { booking: BOOKING }) }], 30_000);
      expect(card().querySelector(".animate-spin")).toBeNull();
      expect(card().textContent).toBe(words);
      await advance(1000);
      expect(card()).toHaveTextContent("checked in 19 seconds");
    });

    it("when the read lands, the verdict, its sentence and the report link replace the checking state", async () => {
      const passed = sampleRows().find((r) => r.verdict === "passed")!;
      await hangUpAndPoll([{ status: 200, body: waiting(2, { booking: BOOKING }) }, { status: 200, body: { status: "ready", row: { ...passed, callId: "call_1" } } }]);
      expect(card()).toHaveAttribute("data-state", "checking");
      await advance(3000);
      expect(card()).toHaveAttribute("data-state", "passed");
      expect(card()).toHaveTextContent("Passed");
      expect(card()).not.toHaveTextContent("Checking");
      expect(within(card()).getByRole("link", { name: "Open your report" })).toBeInTheDocument();
    });

    it("when the read failed and the answer has nothing more due, the real verdict shows with its reason", async () => {
      await hangUpAndPoll([{ status: 200, body: waiting(2, { booking: BOOKING }) }, { status: 200, body: { status: "ready", row: { ...ROW, callId: "call_1" } } }]);
      await advance(3000);
      expect(card()).toHaveAttribute("data-state", "failed");
      expect(card()).toHaveTextContent(ROW.lead ?? ROW.headline!);
      expect(card()).not.toHaveTextContent("Checking the clinic");
    });

    it("an answer with a booking line but nothing due shows the verdict, not the checking state", async () => {
      await hangUpAndPoll([{ status: 200, body: { status: "ready", row: { ...ROW, callId: "call_1" }, booking: BOOKING } }]);
      expect(card()).toHaveAttribute("data-state", "failed");
    });
  });

  it("stops asking after five minutes even if a schedule read is still to come", async () => {
    const wait = { status: "ready", row: { ...ROW, callId: "call_1" }, scheduleReads: [{ ref: "5001", dueInSec: 30 }] };
    const server = fakeServer({ results: [{ status: 200, body: wait }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(5 * 60_000 + 10_000);
    const asked = server.asked();
    await advance(60_000);
    expect(server.asked()).toBe(asked);
    const card = document.querySelector('[data-call-id="call_1"]') as HTMLElement;
    expect(card).not.toHaveTextContent("schedule is checked in");
    // The poll gave up: the real verdict stands, with its reason.
    expect(card).toHaveAttribute("data-state", "failed");
    // At the hard stop the link is back: the report says the read is still waiting.
    expect(within(card).getByRole("link", { name: "Open your report" })).toBeInTheDocument();
  });

  it("Your call result: a call where no promise was made says so, and how to get one checked", async () => {
    const passed = sampleRows().find((r) => r.verdict === "passed" && r.notes?.includes("no_promises_made"));
    const row = passed ?? { ...sampleRows().find((r) => r.verdict === "passed")!, notes: ["no_promises_made"] };
    await finishWith(row);
    const card = document.querySelector('[data-call-id="call_1"]') as HTMLElement;
    expect(card).toHaveTextContent("No promises to check.");
    expect(within(card).getByText("Nothing was confirmed on this call, so there was no promise to check. Call again and book an appointment to see one checked.")).toBeInTheDocument();
  });

  it("Your call result: a call with nothing done gets the same nudge", async () => {
    const row = sampleRows().find((r) => r.verdict === "nothing_done")!;
    await finishWith(row);
    expect(screen.getByText(WORDS.noPromiseNudge)).toBeInTheDocument();
  });

  it("Your call result: a passed call that kept its promises gets no nudge, and Call again starts a new call", async () => {
    const row = sampleRows().find((r) => r.verdict === "passed" && !r.notes?.includes("no_promises_made"))!;
    const server = await finishWith(row);
    expect(screen.getByText("Every promise was kept.")).toBeInTheDocument();
    expect(screen.queryByText(WORDS.noPromiseNudge)).toBeNull();
    press("Call again");
    await flush();
    expect(server.calls.filter((c) => c.method === "POST").length).toBe(2);
  });

  it("after a timeout, Check again asks about the same call, and Call again starts a new one", async () => {
    const server = fakeServer({ results: [{ status: 200, body: { status: "timeout" } }, { status: 200, body: READY }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    expect(screen.getByText(WORDS.timeout)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Call again" })).toBeInTheDocument();
    press("Check again");
    expect(screen.getByText("Checking your call")).toBeInTheDocument();
    await advance(3000);
    expect(server.calls.filter((c) => c.method === "GET").map((c) => c.url)).toEqual(["/api/demo-calls/call_1", "/api/demo-calls/call_1"]);
    expect(server.calls.filter((c) => c.method === "POST").length).toBe(1);
    expect(screen.getByRole("heading", { name: "Your call" })).toBeInTheDocument();
  });

  it("after a timeout, Call again starts a new call", async () => {
    const server = fakeServer({ results: [{ status: 200, body: { status: "timeout" } }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    press("Call again");
    await flush();
    expect(server.calls.filter((c) => c.method === "POST").length).toBe(2);
  });

  it("rate limited: says how many minutes, with Try again", async () => {
    fakeServer({ start: { status: 429, body: { error: "rate_limited", message: "x", retryAfter: 421 } } });
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText("The demo is busy. Try again in 8 minutes, or open a sample call above.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(clients.length).toBe(0);
  });

  it("a server error on start says a fixed sentence, not the server's words", async () => {
    fakeServer({ start: { status: 500, body: { error: "failed", message: "Retell said something private" } } });
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText(WORDS.error)).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent("private");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("a network failure on start says the same sentence", async () => {
    fakeServer({ start: () => Promise.reject(new TypeError("network")) });
    render(<DemoCallBand />);
    press(WORDS.call);
    await flush();
    expect(screen.getByText(WORDS.error)).toBeInTheDocument();
  });

  it("gives up after three failed asks for the result, in a fixed sentence", async () => {
    const server = fakeServer({ results: [{ status: 502, body: { error: "unavailable", message: "x" } }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    await advance(6000);
    await advance(12_000);
    expect(server.asked()).toBe(3);
    expect(screen.getByText(WORDS.error)).toBeInTheDocument();
  });

  it("a 404 for the result ends the wait at once", async () => {
    const server = fakeServer({ results: [{ status: 404, body: { error: "not_found", message: "x" } }] });
    render(<DemoCallBand />);
    await connect();
    press("Hang up");
    await advance(3000);
    expect(server.asked()).toBe(1);
    expect(screen.getByText(WORDS.error)).toBeInTheDocument();
  });

  it("two quick clicks make one call", async () => {
    const server = fakeServer();
    render(<DemoCallBand />);
    const button = screen.getByRole("button", { name: WORDS.call });
    fireEvent.click(button);
    fireEvent.click(button);
    await flush();
    expect(server.calls.filter((c) => c.method === "POST").length).toBe(1);
  });

  it("lets go of the call when the page goes away", async () => {
    fakeServer();
    const view = render(<DemoCallBand />);
    await connect();
    view.unmount();
    expect(client().stopCall).toHaveBeenCalled();
    expect(client().removeAllListeners).toHaveBeenCalled();
  });

  it("says nothing with a dash, an exclamation mark or a straight apostrophe", () => {
    const texts = Object.values(WORDS).flatMap((w) => {
      if (typeof w === "string") return [w];
      const say = w as (...args: unknown[]) => string;
      if (w.length === 2) return [say("Ann Lee", "May 1, 2000")];
      if (w === WORDS.steps) return WORDS.steps("Ann Lee").map((x) => x.bold + x.rest);
      // One-argument phrases take a number (busy) or a list of names (doctors).
      return [1, 2, ["Dr. Ann Lee", "Dr. Bo Kim"]].flatMap((arg) => {
        try {
          return [say(arg)];
        } catch {
          return [];
        }
      });
    });
    for (const text of texts) {
      expect(text).not.toMatch(/[—–!']/);
      expect(text).not.toMatch(/ - /);
    }
  });
});

describe("the helpers", () => {
  it("formats time as m:ss", () => {
    expect([0, 9, 60, 65, 600].map(formatElapsed)).toEqual(["0:00", "0:09", "1:00", "1:05", "10:00"]);
  });
  it("rounds the wait up to whole minutes, at least one", () => {
    expect([0, 1, 60, 61, 421, undefined, "x"].map(busyMinutes)).toEqual([1, 1, 1, 2, 8, 1, 1]);
  });
});
