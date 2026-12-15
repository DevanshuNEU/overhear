import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SCHEDULE_KEYS_MESSAGE } from "@/schedule/opendental/key-words";
import { OPEN_DENTAL_WORDS, OpenDentalSection } from "./OpenDentalSection";

const DEV = "devSECRET0123456789";
const CUST = "custSECRET0123456789";
const CHECKED = Date.UTC(2026, 11, 14, 15, 4);

type Handler = (method: string) => Response | Promise<Response>;
let handler: Handler;
const calls: { method: string; body: unknown }[] = [];

beforeEach(() => {
  calls.length = 0;
  handler = () => json({ stored: false, checkedAtMs: null });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe("/api/schedule-keys");
    const method = init?.method ?? "GET";
    calls.push({ method, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return handler(method);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const failure = (error: keyof typeof SCHEDULE_KEYS_MESSAGE, status: number) => json({ stored: false, error, message: SCHEDULE_KEYS_MESSAGE[error] }, status);

const developer = () => screen.getByLabelText(OPEN_DENTAL_WORDS.developerLabel) as HTMLInputElement;
const customer = () => screen.getByLabelText(OPEN_DENTAL_WORDS.customerLabel) as HTMLInputElement;
const save = () => screen.getByRole("button", { name: OPEN_DENTAL_WORDS.save });

async function ready() {
  render(<OpenDentalSection />);
  await waitFor(() => expect(developer()).toBeEnabled());
}

function paste(dev = DEV, cust = CUST) {
  fireEvent.change(developer(), { target: { value: dev } });
  fireEvent.change(customer(), { target: { value: cust } });
}

describe("the Open Dental section, nothing saved", () => {
  it("explains where the keys come from and that Overhear only reads", async () => {
    await ready();
    expect(screen.getByRole("heading", { name: new RegExp(OPEN_DENTAL_WORDS.heading) })).toBeInTheDocument();
    expect(screen.getByText(/only reads the schedule and never writes/)).toBeInTheDocument();
    expect(screen.getByText(OPEN_DENTAL_WORDS.whereDeveloper)).toBeInTheDocument();
    expect(screen.getByText(OPEN_DENTAL_WORDS.whereCustomer)).toBeInTheDocument();
  });

  it("has two password fields with labels, and a Save button", async () => {
    await ready();
    expect(developer().type).toBe("password");
    expect(customer().type).toBe("password");
    expect(save()).toBeEnabled();
    expect(screen.queryByRole("button", { name: OPEN_DENTAL_WORDS.disconnect })).toBeNull();
  });

  it("is disabled while it asks whether keys are saved", async () => {
    let release!: (r: Response) => void;
    handler = () => new Promise<Response>((r) => (release = r));
    render(<OpenDentalSection />);
    expect(developer()).toBeDisabled();
    expect(save()).toBeDisabled();
    await act(async () => release(json({ stored: false, checkedAtMs: null })));
    await waitFor(() => expect(developer()).toBeEnabled());
  });

  it("asks for both keys without calling the server when one is empty, and ties the problem to the fields", async () => {
    await ready();
    fireEvent.change(developer(), { target: { value: DEV } });
    fireEvent.click(save());
    const problem = await screen.findByText(SCHEDULE_KEYS_MESSAGE.bad_request);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(developer()).toHaveAttribute("aria-invalid", "true");
    expect(customer()).toHaveAttribute("aria-invalid", "true");
    expect(developer().getAttribute("aria-describedby")).toBe(problem.closest("p")?.id);
    expect(developer()).toHaveFocus();
  });
});

describe("saving the keys", () => {
  it("sends both trimmed keys, shows a checking state, then Connected with the time, and empties the fields", async () => {
    await ready();
    let release!: (r: Response) => void;
    handler = (m) => (m === "POST" ? new Promise<Response>((r) => (release = r)) : json({}));
    paste(`  ${DEV} `, ` ${CUST}\n`);
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByRole("button", { name: OPEN_DENTAL_WORDS.saving })).toBeDisabled());
    expect(developer()).toHaveAttribute("readonly");
    expect(calls[1]).toEqual({ method: "POST", body: { developerKey: DEV, customerKey: CUST } });
    await act(async () => release(json({ stored: true, checkedAtMs: CHECKED, message: SCHEDULE_KEYS_MESSAGE.saved })));
    const status = await screen.findByText(OPEN_DENTAL_WORDS.connected);
    expect(status.closest("p")).toHaveTextContent(/Connected, last checked .*2026/);
    expect(screen.queryByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeNull();
    expect(screen.getByRole("button", { name: OPEN_DENTAL_WORDS.disconnect })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("SECRET");
  });

  it.each([
    ["refused", 422],
    ["unreachable", 502],
    ["unknown", 503],
    ["rate_limited", 429],
    ["store_failed", 500],
  ] as const)("shows the fixed sentence for %s and gives focus back to the first field", async (error, status) => {
    await ready();
    handler = () => failure(error, status);
    paste();
    fireEvent.click(save());
    const message = await screen.findByText(SCHEDULE_KEYS_MESSAGE[error], {}, { timeout: 5000 });
    await waitFor(() => expect(developer()).toHaveFocus(), { timeout: 5000 });
    expect(developer().getAttribute("aria-describedby")).toBe(message.closest("p")?.id);
    expect(developer().value).toBe(DEV);
    await waitFor(() => expect(save()).toBeEnabled(), { timeout: 5000 });
  });

  it("marks the fields invalid when Open Dental refused the keys", async () => {
    await ready();
    handler = () => failure("refused", 422);
    paste();
    fireEvent.click(save());
    await screen.findByText(SCHEDULE_KEYS_MESSAGE.refused);
    expect(developer()).toHaveAttribute("aria-invalid", "true");
  });

  it("never shows what the server sent beyond a known error", async () => {
    await ready();
    handler = () => json({ stored: false, error: "x", message: `echoed ${DEV}` }, 500);
    paste();
    fireEvent.click(save());
    await screen.findByText(OPEN_DENTAL_WORDS.serverDown);
    expect(document.body.textContent).not.toContain(DEV);
  });

  it("says Overhear can't be reached when the request fails or the answer is plain text", async () => {
    await ready();
    handler = () => {
      throw new TypeError("Failed to fetch");
    };
    paste();
    fireEvent.click(save());
    await screen.findByText(OPEN_DENTAL_WORDS.serverDown, {}, { timeout: 5000 });
    // The button is disabled while a save is in flight: wait for it before saving again.
    await waitFor(() => expect(save()).toBeEnabled(), { timeout: 5000 });
    handler = () => new Response("Overhear only answers requests from this computer.", { status: 403 });
    fireEvent.click(save());
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(2), { timeout: 5000 });
    await waitFor(() => expect(save()).toBeEnabled(), { timeout: 5000 });
    expect(screen.getByText(OPEN_DENTAL_WORDS.serverDown)).toBeInTheDocument();
  });
});

describe("keys already saved", () => {
  beforeEach(() => {
    handler = (m) => (m === "GET" ? json({ stored: true, checkedAtMs: CHECKED }) : json({ stored: false, checkedAtMs: null }));
  });

  it("shows Connected with the last check, and no key fields", async () => {
    render(<OpenDentalSection />);
    const status = await screen.findByText(OPEN_DENTAL_WORDS.connected);
    // The clock follows the machine's locale (12 or 24 hour), so the time and the zone label are matched on their own.
    expect(status.closest("p")).toHaveTextContent(/Connected, last checked .*\d{1,2}:\d{2}(?:\s?[AP]M)? [A-Z][A-Za-z0-9+:-]{1,7}\./);
    expect(screen.queryByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeNull();
  });

  it("shows plain Connected when the time is unknown", async () => {
    handler = () => json({ stored: true, checkedAtMs: null });
    render(<OpenDentalSection />);
    const status = await screen.findByText(OPEN_DENTAL_WORDS.connected);
    expect(status.closest("p")).toHaveTextContent("Connected. The keys are saved on this computer.");
  });

  it("Disconnect removes the keys and brings back the empty fields with focus on the first", async () => {
    render(<OpenDentalSection />);
    fireEvent.click(await screen.findByRole("button", { name: OPEN_DENTAL_WORDS.disconnect }));
    await waitFor(() => expect(developer()).toBeInTheDocument());
    expect(calls.map((c) => c.method)).toEqual(["GET", "DELETE"]);
    expect(developer().value).toBe("");
    expect(developer()).toHaveFocus();
  });

  it("keeps Connected and says so when the keys could not be removed", async () => {
    handler = (m) => (m === "GET" ? json({ stored: true, checkedAtMs: CHECKED }) : failure("store_failed", 500));
    render(<OpenDentalSection />);
    fireEvent.click(await screen.findByRole("button", { name: OPEN_DENTAL_WORDS.disconnect }));
    const problem = await screen.findByText(OPEN_DENTAL_WORDS.removeFailed);
    expect(screen.getByText(OPEN_DENTAL_WORDS.connected)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: OPEN_DENTAL_WORDS.disconnect })).toHaveAttribute("aria-describedby", problem.closest("p")?.id);
  });
});

describe("a saved file that cannot be read", () => {
  it("says so and offers the fields to save again", async () => {
    handler = () => failure("file_unreadable", 500);
    render(<OpenDentalSection />);
    await screen.findByText(SCHEDULE_KEYS_MESSAGE.file_unreadable);
    expect(developer()).toBeEnabled();
  });
});

describe("the words", () => {
  it("use no em dash or en dash", () => {
    const all = JSON.stringify([OPEN_DENTAL_WORDS, SCHEDULE_KEYS_MESSAGE]);
    expect(all).not.toMatch(/[–—]/);
  });
});
