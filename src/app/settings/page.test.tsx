import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { ROUTE_CLASSES } from "@/lib/route-classes";
import { OPEN_DENTAL_WORDS } from "../OpenDentalSection";
import { FORGET_WORDS } from "../ForgetEverythingSection";
import { RETELL_WORDS } from "../RetellSection";
import SettingsPage from "./page";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));
vi.mock("../navView", () => ({ navView: async () => "retell" }));

const hasKey = vi.fn<() => Promise<boolean>>();
vi.mock("@/pull/key-store", async (importOriginal) => ({ ...(await importOriginal<object>()), hasKey: () => hasKey() }));

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-settings-page-"));
  fs.chmodSync(home, 0o700);
  vi.stubEnv("OVERHEAR_HOME", home);
  hasKey.mockReset();
  hasKey.mockResolvedValue(true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ stored: false, checkedAtMs: null }), { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete process.env.DASHBOARD_PASSWORD;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("/settings", () => {
  it("is a hosted-404 route", () => {
    expect(ROUTE_CLASSES.find((r) => r.route === "/settings")?.class).toBe("hosted-404");
  });

  it("answers 404 from the proxy on a hosted copy, whatever the method, with or without the password", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    for (const password of [undefined, "secret"]) {
      if (password) process.env.DASHBOARD_PASSWORD = password;
      for (const p of ["/settings", "/settings/"]) {
        for (const method of ["GET", "POST"]) {
          const res = await proxy(new NextRequest(new Request(`http://localhost${p}`, { method, headers: { host: "overhear.up.railway.app", origin: "https://overhear.up.railway.app" } })));
          expect(res.status, `${method} ${p}`).toBe(404);
        }
      }
    }
  });

  it("renders no page on a hosted copy", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    await expect(SettingsPage()).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_HTTP_ERROR_FALLBACK;404") });
  });

  it("renders the heading, then Retell, Open Dental and Remove everything, in that order", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await SettingsPage());
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeInTheDocument();
    const headings = screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent ?? "");
    expect(headings).toHaveLength(3);
    expect(headings[0]).toBe(RETELL_WORDS.heading);
    expect(headings[1]).toContain(OPEN_DENTAL_WORDS.heading);
    expect(headings[2]).toBe(FORGET_WORDS.heading);
    expect(await screen.findByLabelText(OPEN_DENTAL_WORDS.developerLabel)).toBeInTheDocument();
  });

  it("marks Settings as the current page in the nav", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await SettingsPage());
    expect(within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  });

  it("shows Retell connected, where the key is saved, and Disconnect", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    render(await SettingsPage());
    const section = screen.getByRole("region", { name: RETELL_WORDS.heading });
    expect(within(section).getByText(/Connected to Retell\./)).toBeInTheDocument();
    expect(within(section).getByText(/config\.json/)).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Disconnect" })).toBeInTheDocument();
  });

  it("says Retell is not connected, with a link to the connect screen, when no key is saved", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    hasKey.mockResolvedValue(false);
    render(await SettingsPage());
    const section = screen.getByRole("region", { name: RETELL_WORDS.heading });
    expect(within(section).getByText(new RegExp(RETELL_WORDS.notConnected))).toBeInTheDocument();
    expect(within(section).getByRole("link", { name: RETELL_WORDS.connect })).toHaveAttribute("href", "/");
    expect(within(section).queryByRole("button")).toBeNull();
  });

  it("counts a key store that will not open as not connected", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    hasKey.mockRejectedValue(new Error("boom"));
    render(await SettingsPage());
    expect(within(screen.getByRole("region", { name: RETELL_WORDS.heading })).getByRole("link", { name: RETELL_WORDS.connect })).toBeInTheDocument();
  });
});
