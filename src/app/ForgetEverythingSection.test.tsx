import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FORGET_WORDS, ForgetEverythingSection } from "./ForgetEverythingSection";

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
    const text = Object.values(FORGET_WORDS).flat().join(" ");
    expect(text).not.toMatch(/[—–]/);
    expect(text).not.toContain("'");
  });
});
