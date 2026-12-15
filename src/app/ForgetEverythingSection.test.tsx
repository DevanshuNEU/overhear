import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FORGET_WORDS, ForgetEverythingSection, failedSentence } from "./ForgetEverythingSection";

const calls: { url: string; method: string; body: unknown }[] = [];
let answer: () => Response | Promise<Response>;

beforeEach(() => {
  calls.length = 0;
  answer = () => new Response(JSON.stringify({ ok: true, removed: [] }), { status: 200 });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
    return answer();
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const start = () => screen.getByRole("button", { name: FORGET_WORDS.button });

describe("the remove-everything section", () => {
  it("says what goes and what stays, and sends nothing yet", () => {
    render(<ForgetEverythingSection />);
    expect(screen.getByRole("heading", { name: FORGET_WORDS.heading })).toBeInTheDocument();
    for (const line of FORGET_WORDS.goes) expect(screen.getByText(line)).toBeInTheDocument();
    expect(screen.getByText(/calls in Retell and the appointments in Open Dental are not touched/)).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("does not claim a clean slate: it says the policy file and other files stay", () => {
    render(<ForgetEverythingSection />);
    expect(screen.getByText(/policy file \(policy\.json\) and any other files you keep in that folder stay/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("never been set up");
  });

  it("tells its parent once everything is removed, and not when it failed", async () => {
    const removed = vi.fn();
    render(<ForgetEverythingSection onRemoved={removed} />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    await screen.findByText(FORGET_WORDS.done);
    expect(removed).toHaveBeenCalledTimes(1);
    cleanup();
    removed.mockClear();
    answer = () => new Response("{}", { status: 500 });
    render(<ForgetEverythingSection onRemoved={removed} />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    await screen.findByRole("alert");
    expect(removed).not.toHaveBeenCalled();
  });

  it("asks first, in place, and Keep it goes back without sending anything", () => {
    render(<ForgetEverythingSection />);
    fireEvent.click(start());
    expect(screen.getByText(FORGET_WORDS.ask)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: FORGET_WORDS.confirm })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.cancel }));
    expect(start()).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it("confirming sends the confirming body, then shows the done state", async () => {
    render(<ForgetEverythingSection />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    expect(await screen.findByText(FORGET_WORDS.done)).toBeInTheDocument();
    expect(calls).toEqual([{ url: "/api/local-data", method: "DELETE", body: { confirm: "remove everything" } }]);
    expect(screen.queryByRole("button", { name: FORGET_WORDS.button })).toBeNull();
  });

  it("disables both buttons while it works", async () => {
    let finish: (r: Response) => void = () => undefined;
    answer = () => new Promise<Response>((r) => (finish = r));
    render(<ForgetEverythingSection />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    expect(await screen.findByRole("button", { name: FORGET_WORDS.removing })).toBeDisabled();
    expect(screen.getByRole("button", { name: FORGET_WORDS.cancel })).toBeDisabled();
    finish(new Response("{}", { status: 200 }));
    await screen.findByText(FORGET_WORDS.done);
  });

  it("says in plain words when Overhear could not remove it, and lets the person try again", async () => {
    answer = () => new Response(JSON.stringify({ ok: false, message: "ignored" }), { status: 500 });
    render(<ForgetEverythingSection />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORGET_WORDS.failed);
    expect(screen.queryByText(FORGET_WORDS.done)).toBeNull();
    await waitFor(() => expect(start()).toHaveFocus());
  });

  async function failWith(status: number, body: unknown) {
    answer = () => new Response(JSON.stringify(body), { status });
    render(<ForgetEverythingSection />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    return screen.findByRole("alert");
  }

  it("names what is still there when the server lists the groups it could not empty", async () => {
    expect(await failWith(500, { ok: false, failed: ["checks"] })).toHaveTextContent("Couldn’t remove the schedule checks. Everything else is gone.");
  });

  it("joins two or three groups in plain words", async () => {
    expect(await failWith(500, { ok: false, failed: ["call_backs", "retell_key"] })).toHaveTextContent("Couldn’t remove your Retell key and the call-back marks. Everything else is gone.");
    cleanup();
    expect(await failWith(500, { ok: false, failed: ["kept_tests", "open_dental_keys", "checks"] })).toHaveTextContent("Couldn’t remove your Open Dental keys, the schedule checks and the kept tests. Everything else is gone.");
  });

  it("says nothing was removed when every group failed", async () => {
    const all = ["retell_key", "open_dental_keys", "checks", "call_backs", "kept_tests"];
    const alert = await failWith(500, { ok: false, failed: all });
    expect(alert).toHaveTextContent(FORGET_WORDS.failedNothing);
    expect(alert).not.toHaveTextContent("Everything else is gone");
  });

  it("uses the general sentence when the 500 names nothing it knows", async () => {
    expect(await failWith(500, { ok: false, failed: ["something_else"] })).toHaveTextContent(FORGET_WORDS.failed);
  });

  it("says Overhear refused, not that it could not be reached, on a 4xx", async () => {
    for (const status of [400, 403, 404]) {
      const alert = await failWith(status, "x");
      expect(alert).toHaveTextContent(FORGET_WORDS.refused);
      expect(alert).not.toHaveTextContent("reach");
      cleanup();
    }
  });

  it("says when it could not reach Overhear", async () => {
    answer = () => {
      throw new Error("offline");
    };
    render(<ForgetEverythingSection />);
    fireEvent.click(start());
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    expect(await screen.findByRole("alert")).toHaveTextContent(FORGET_WORDS.serverDown);
  });

  it("uses no dashes and no straight apostrophes in what it says", () => {
    const text = [...Object.values(FORGET_WORDS).flat(), failedSentence(["checks", "kept_tests"])].join(" ");
    expect(text).not.toMatch(/[—–]/);
    expect(text).not.toContain("'");
  });
});
