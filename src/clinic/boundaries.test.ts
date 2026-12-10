// @vitest-environment node
// Only src/clinic/opendental-writer.ts may send a write to Open Dental. Checked by reading the source of every
// non-test file in src and scripts: a file that carries the Open Dental key header, or names the Open Dental base URL or
// host, and also names a write method, must be the writer (or the in-memory fake that stands in for the server).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.join(__dirname, "..", "..");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.name === "node_modules" || e.name === ".next") return [];
    return e.isDirectory() ? walk(full) : [full];
  });
}

const files = [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "scripts"))]
  .filter((f) => /\.(tsx?|mjs|js)$/.test(f) && !/\.test\.(tsx?|mjs|js)$/.test(f))
  .map((abs) => ({ file: path.relative(ROOT, abs), text: fs.readFileSync(abs, "utf8") }));

const WRITER = "src/clinic/opendental-writer.ts";
const FAKE = "src/clinic/opendental-fake.ts";

const WRITE_METHOD = /(?:\bmethod\s*[:=]+\s*|["'`])(?:POST|PUT|PATCH|DELETE)["'`]/;
const TALKS_TO_OD = /ODFHIR|OPEN_DENTAL_BASE|api\.opendental\.com/;

describe("only the clinic writer writes to Open Dental", () => {
  it("has source files to check", () => {
    expect(files.map((f) => f.file)).toEqual(expect.arrayContaining([WRITER, FAKE, "src/schedule/opendental/client.ts"]));
  });

  it("no other file that talks to Open Dental names a write method", () => {
    const offenders = files.filter((f) => TALKS_TO_OD.test(f.text) && WRITE_METHOD.test(f.text)).map((f) => f.file).sort();
    expect(offenders).toEqual([FAKE, WRITER].sort());
  });

  it("only the reader, the writer and the two fakes carry the Open Dental key header", () => {
    const holders = files.filter((f) => /ODFHIR/.test(f.text)).map((f) => f.file).sort();
    expect(holders).toEqual([FAKE, WRITER, "src/schedule/opendental/client.ts", "src/schedule/opendental/fake.ts"].sort());
  });

  it("only the service imports the writer", () => {
    const importers = files.filter((f) => /from\s+["'][^"']*opendental-writer["']/.test(f.text)).map((f) => f.file).sort();
    expect(importers).toEqual(["src/clinic/service.ts"]);
  });

  it("the writer's write methods are POST and PUT only, with no DELETE or PATCH", () => {
    const writer = files.find((f) => f.file === WRITER)!.text;
    expect(writer.match(/\b(PATCH|DELETE)\b/g) ?? []).toEqual([]);
    expect(writer).toMatch(/method: "GET" \| "POST" \| "PUT"/);
  });

  it("the check catches what it is meant to catch", () => {
    expect(WRITE_METHOD.test('fetch(url, { method: "POST" })')).toBe(true);
    expect(WRITE_METHOD.test("fetch(url, { method })")).toBe(false);
    expect(WRITE_METHOD.test('type Verb = "GET" | "PUT"')).toBe(true);
    expect(TALKS_TO_OD.test("https://api.opendental.com/api/v1")).toBe(true);
  });
});
