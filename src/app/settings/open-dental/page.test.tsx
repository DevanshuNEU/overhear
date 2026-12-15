import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
import { writeOpenDentalKeys } from "@/schedule/opendental/keys";
import { openDentalConnected } from "@/schedule/opendental/connected";
import { ROUTE_CLASSES } from "@/lib/route-classes";
import OpenDentalSettingsPage from "./page";

vi.mock("next/navigation", async (original) => ({ ...(await original<object>()), ...(await import("@/test-utils/fakeNavigation")).navigationMock }));

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "overhear-od-page-"));
  fs.chmodSync(home, 0o700);
  vi.stubEnv("OVERHEAR_HOME", home);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ stored: false, checkedAtMs: null }), { status: 200 })));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete process.env.DASHBOARD_PASSWORD;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("/settings/open-dental (the old address)", () => {
  it("is a hosted-404 route", () => {
    expect(ROUTE_CLASSES.find((r) => r.route === "/settings/open-dental")?.class).toBe("hosted-404");
  });

  it("answers 404 from the proxy on a hosted copy, whatever the method, with or without the password", async () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    for (const password of [undefined, "secret"]) {
      if (password) process.env.DASHBOARD_PASSWORD = password;
      for (const p of ["/settings/open-dental", "/settings/open-dental/"]) {
        for (const method of ["GET", "POST"]) {
          const res = await proxy(new NextRequest(new Request(`http://localhost${p}`, { method, headers: { host: "overhear.up.railway.app", origin: "https://overhear.up.railway.app" } })));
          expect(res.status, `${method} ${p}`).toBe(404);
        }
      }
    }
  });

  it("renders no page and does not redirect on a hosted copy", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "");
    expect(() => OpenDentalSettingsPage()).toThrowError(expect.objectContaining({ digest: expect.stringContaining("NEXT_HTTP_ERROR_FALLBACK;404") }));
  });

  it("redirects for good to the Open Dental section of /settings in local mode", () => {
    vi.stubEnv("OVERHEAR_LOCAL", "1");
    expect(() => OpenDentalSettingsPage()).toThrowError(expect.objectContaining({ digest: expect.stringMatching(/^NEXT_REDIRECT;[a-z]+;\/settings#open-dental;308;/) }));
  });
});

describe("openDentalConnected", () => {
  it("is false with nothing saved, true once keys are saved, false when the file is unsafe", async () => {
    expect(await openDentalConnected()).toBe(false);
    await writeOpenDentalKeys({ developerKey: "dev123", customerKey: "cust456" });
    expect(await openDentalConnected()).toBe(true);
    fs.chmodSync(path.join(home, "opendental.json"), 0o644);
    expect(await openDentalConnected()).toBe(false);
  });
});
