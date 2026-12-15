import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FORGET_WORDS } from "./ForgetEverythingSection";
import { OPEN_DENTAL_WORDS } from "./OpenDentalSection";
import { SettingsSections } from "./SettingsSections";

let stored: boolean;

beforeEach(() => {
  stored = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/local-data" && init?.method === "DELETE") {
      stored = false;
      return new Response(JSON.stringify({ ok: true, removed: ["open_dental_keys"] }), { status: 200 });
    }
    return new Response(JSON.stringify({ stored, checkedAtMs: stored ? Date.UTC(2026, 11, 14, 15, 4) : null }), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("the settings sections together", () => {
  it("shows the Open Dental key form again after everything is removed", async () => {
    render(<SettingsSections />);
    expect(await screen.findByText(OPEN_DENTAL_WORDS.connected)).toBeInTheDocument();
    expect(screen.queryByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.button }));
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));

    expect(await screen.findByText(FORGET_WORDS.done)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeEnabled());
    expect(screen.queryByText(OPEN_DENTAL_WORDS.connected)).toBeNull();
  });

  it("leaves the Open Dental section as it was when the removal fails", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/local-data" && init?.method === "DELETE"
        ? new Response(JSON.stringify({ ok: false, failed: ["open_dental_keys"] }), { status: 500 })
        : new Response(JSON.stringify({ stored: true, checkedAtMs: null }), { status: 200 }),
    );
    render(<SettingsSections />);
    await screen.findByText(OPEN_DENTAL_WORDS.connected);
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.button }));
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    await screen.findByRole("alert");
    expect(screen.getByText(OPEN_DENTAL_WORDS.connected)).toBeInTheDocument();
  });
});
