// @vitest-environment node
// src/schedule is read-only by construction, checked by reading the source: no write method and no import from the
// clinic writer, the app or the database. A schedule reader that could write could change a real practice's book.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..");
const SCRIPTS = path.join(SRC, "..", "scripts");

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full) : [full];
  });
}

const isCode = (f: string) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f);
const files = [...walk(__dirname).filter(isCode), path.join(SCRIPTS, "od-probe.ts")]
  .filter((f) => fs.existsSync(f))
  .map((f) => ({ file: path.relative(path.join(SRC, ".."), f), abs: f, text: fs.readFileSync(f, "utf8") }));

/** Code only: whole-line and trailing // comments and block comments removed, so a sentence about POST is not a call. */
const codeOf = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/(^|\s)\/\/.*$/, ""))
    .join("\n");

const importsOf = (text: string): string[] => [...text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]);

const FORBIDDEN_DIRS = ["clinic", "app", "db"];

describe("src/schedule boundaries", () => {
  it("has source files to check", () => {
    expect(files.map((f) => f.file)).toEqual(
      expect.arrayContaining(["src/schedule/types.ts", "src/schedule/reader.ts", "src/schedule/opendental/client.ts", "src/schedule/opendental/map.ts", "src/schedule/opendental/keys.ts", "src/schedule/opendental/fake.ts", "scripts/od-probe.ts"]),
    );
  });

  it.each(files)("$file has no POST, PUT, PATCH or DELETE as an HTTP method", ({ text }) => {
    const code = codeOf(text);
    // A quoted method name, or a method option that is not GET. (A Map's delete() is not HTTP, so verb calls are not scanned.)
    expect(code.match(/["'`](POST|PUT|PATCH|DELETE)["'`]/gi) ?? []).toEqual([]);
    expect(code.match(/\bmethod\s*:\s*["'`](?!GET["'`])[^"'`]*["'`]/g) ?? []).toEqual([]);
  });

  it.each(files)("$file imports nothing from src/clinic, src/app or src/db", ({ abs, text }) => {
    const bad = importsOf(text).filter((spec) => {
      if (new RegExp(`^@/(${FORBIDDEN_DIRS.join("|")})(/|$)`).test(spec)) return true;
      if (!spec.startsWith(".")) return false;
      const target = path.relative(SRC, path.resolve(path.dirname(abs), spec)).split(path.sep)[0];
      return FORBIDDEN_DIRS.includes(target);
    });
    expect(bad).toEqual([]);
  });

  it("catches a write method when one is written (the check itself works)", () => {
    const bad = codeOf('await fetch(url, { method: "POST" });');
    expect(bad.match(/["'`](POST|PUT|PATCH|DELETE)["'`]/gi)).not.toBeNull();
    expect(codeOf('// POST is not allowed\nconst m = "GET";').match(/["'`](POST|PUT|PATCH|DELETE)["'`]/gi)).toBeNull();
  });
});
