import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FORGET_WORDS } from "./ForgetEverythingSection";
import { OPEN_DENTAL_WORDS } from "./OpenDentalSection";
import { RETELL_WORDS } from "./RetellSection";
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
    render(<SettingsSections retellConnected location="~/.overhear/key" />);
    expect(await screen.findByText(OPEN_DENTAL_WORDS.connected)).toBeInTheDocument();
    expect(screen.queryByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.button }));
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));

    expect(await screen.findByText(FORGET_WORDS.done)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(RETELL_WORDS.notConnected))).toBeInTheDocument();
    expect(screen.queryByText(/Connected to Retell\./)).toBeNull();
    await waitFor(() => expect(screen.getByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeEnabled());
    expect(screen.queryByText(OPEN_DENTAL_WORDS.connected)).toBeNull();
  });

  it("leaves the Open Dental section as it was when the removal fails", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/local-data" && init?.method === "DELETE"
        ? new Response(JSON.stringify({ ok: false, failed: ["open_dental_keys"] }), { status: 500 })
        : new Response(JSON.stringify({ stored: true, checkedAtMs: null }), { status: 200 }),
    );
    render(<SettingsSections retellConnected location="~/.overhear/key" />);
    await screen.findByText(OPEN_DENTAL_WORDS.connected);
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.button }));
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    await screen.findByRole("alert");
    expect(screen.getByText(OPEN_DENTAL_WORDS.connected)).toBeInTheDocument();
  });

  it("keeps the Retell section connected when the removal fails", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/local-data" && init?.method === "DELETE"
        ? new Response(JSON.stringify({ ok: false, failed: ["retell_key"] }), { status: 500 })
        : new Response(JSON.stringify({ stored: true, checkedAtMs: null }), { status: 200 }),
    );
    render(<SettingsSections retellConnected location="~/.overhear/key" />);
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.button }));
    fireEvent.click(screen.getByRole("button", { name: FORGET_WORDS.confirm }));
    await screen.findByRole("alert");
    expect(screen.getByText(/Connected to Retell\./)).toBeInTheDocument();
  });

  it("shows Retell not connected after its own Disconnect, and leaves Open Dental alone", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === "/api/connect" && init?.method === "DELETE"
        ? new Response(JSON.stringify({ connected: false }), { status: 200 })
        : new Response(JSON.stringify({ stored: true, checkedAtMs: null }), { status: 200 }),
    );
    render(<SettingsSections retellConnected location="~/.overhear/key" />);
    await screen.findByText(OPEN_DENTAL_WORDS.connected);
    fireEvent.click(screen.getAllByRole("button", { name: "Disconnect" })[0]);
    expect(await screen.findByRole("link", { name: RETELL_WORDS.connect })).toHaveAttribute("href", "/");
    expect(screen.getByText(OPEN_DENTAL_WORDS.connected)).toBeInTheDocument();
  });
});
