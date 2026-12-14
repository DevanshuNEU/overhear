// @vitest-environment node
// Local mode and the hosted demo's Open Dental writer stay apart, checked by reading the source: the local keys route and
// the local Open Dental code import nothing from "@/clinic" (the hosted writer and its OD_* env reader), and read no OD_*
// variable. Local code reads the keys only through src/schedule/opendental/keys.ts.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..", "..", "..");
const LOCAL_FILES = [
  "app/api/schedule-keys/route.ts",
  "app/OpenDentalSection.tsx",
  "schedule/opendental/check-keys.ts",
  "schedule/opendental/key-words.ts",
  "schedule/opendental/keys.ts",
  "schedule/opendental/client.ts",
];
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("local Open Dental code", () => {
  it("lists files that exist", () => {
    for (const rel of LOCAL_FILES) expect(fs.existsSync(path.join(SRC, rel)), rel).toBe(true);
  });

  it("imports nothing from @/clinic, by any path form", () => {
    for (const rel of LOCAL_FILES) {
      const text = read(rel);
      expect(/from\s+["'][^"']*\bclinic\b[^"']*["']/.test(text), `${rel} static`).toBe(false);
      expect(/import\(\s*["'][^"']*\bclinic\b/.test(text), `${rel} dynamic`).toBe(false);
      expect(/require\(\s*["'][^"']*\bclinic\b/.test(text), `${rel} require`).toBe(false);
    }
  });

  it("reads no OD_* environment variable", () => {
    for (const rel of LOCAL_FILES) expect(/env(\.|\[\s*["'`])OD_/.test(read(rel)), rel).toBe(false);
  });

  it("the route has no way to send anything but a read, and never reads the keys from a URL or a cookie", () => {
    const route = read("app/api/schedule-keys/route.ts");
    for (const banned of ["searchParams", "nextUrl", "cookies", 'headers.get("cookie")', "request.url", "req.url", "process.env.OD_"]) {
      expect(route.includes(banned), banned).toBe(false);
    }
  });
});
