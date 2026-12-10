// @vitest-environment node
// src/schedule is read-only by construction, checked by reading the source: no write method, no network module except
// the global fetch in client.ts (called once, GET only), and no import from the clinic writer, the app or the database.
// A schedule reader that could write could change a real practice's book.
//
// The checks read the raw text, comments included, with no comment stripping: stripping is how a string holding " //"
// could hide code. So the source files must not even mention a write verb in a comment.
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
const files = [...walk(__dirname).filter(isCode), path.join(SCRIPTS, "od-probe.ts"), path.join(SCRIPTS, "od-record-fixtures.ts")]
  .filter((f) => fs.existsSync(f))
  .map((f) => ({ file: path.relative(path.join(SRC, ".."), f), abs: f, text: fs.readFileSync(f, "utf8") }));

const importsOf = (text: string): string[] => [...text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]);

const FORBIDDEN_DIRS = ["clinic", "app", "db"];

// The network-import ban list from src/pinned/boundaries.test.ts, plus the other ways to open a socket.
const BANNED_NETWORK = [/^node:(http|https|http2|net|tls|dgram|dns|child_process)$/, /^(http|https|http2|net|tls|dgram|dns|child_process|axios|undici|node-fetch)$/, /^undici/];

describe("src/schedule boundaries", () => {
  it("has source files to check", () => {
    expect(files.map((f) => f.file)).toEqual(
      expect.arrayContaining(["src/schedule/types.ts", "src/schedule/reader.ts", "src/schedule/opendental/client.ts", "src/schedule/opendental/map.ts", "src/schedule/opendental/keys.ts", "src/schedule/opendental/fake.ts", "src/schedule/opendental/record.ts", "scripts/od-probe.ts", "scripts/od-record-fixtures.ts"]),
    );
  });

  it.each(files)("$file has no POST, PUT, PATCH or DELETE anywhere, not even in a comment", ({ text }) => {
    expect(text.match(/\b(POST|PUT|PATCH|DELETE)\b/gi) ?? []).toEqual([]);
  });

  it.each(files)("$file builds no method name from pieces and runs no generated code", ({ text }) => {
    // "PO" + "ST" or a template that joins pieces cannot be told from other strings, so the options object is pinned
    // down below; here we only refuse the ways to make code or to reach fetch indirectly.
    expect(text.match(/\beval\s*\(|new\s+Function\b|\bXMLHttpRequest\b|\bWebSocket\b|\bglobalThis\s*\[|\bReflect\.apply\b|\bsendBeacon\b/g) ?? []).toEqual([]);
    expect(text.match(/\b(require|import)\s*\(\s*[^"'\s]/g) ?? []).toEqual([]);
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

  it.each(files)("$file imports no network module", ({ text }) => {
    expect(importsOf(text).filter((spec) => BANNED_NETWORK.some((re) => re.test(spec)))).toEqual([]);
  });

  describe("client.ts", () => {
    const client = files.find((f) => f.file === "src/schedule/opendental/client.ts")!.text;

    it("calls the fetch function exactly once, through one name", () => {
      expect(client.match(/\bdoFetch\s*\(/g) ?? []).toHaveLength(1);
      // The global is only ever read as a value (the default for doFetch), never called under its own name.
      expect(client.match(/(?<![.\w])fetch\s*\(/g) ?? []).toEqual([]);
      expect(client.match(/\.fetch\s*\(/g) ?? []).toEqual([]);
      expect(client.match(/\bfetch\b(?!\s*\()/g)?.length).toBeGreaterThan(0);
    });

    it("has one method option, and it is method: \"GET\"", () => {
      expect(client.match(/\bmethod\b/g) ?? []).toHaveLength(1);
      expect(client.match(/\bmethod\s*:\s*"GET"\s*,/g) ?? []).toHaveLength(1);
    });

    it("spreads nothing into the request options", () => {
      const call = client.slice(client.indexOf("doFetch("), client.indexOf("});", client.indexOf("doFetch(")));
      expect(call).not.toMatch(/\.\.\./);
    });
  });

  it("the checks catch what they are meant to catch", () => {
    expect("method: 'PO' + 'ST'".match(/\bmethod\b/g)).toHaveLength(1);
    expect('const x = "a // b"; fetch(url, { method: "POST" });'.match(/\b(POST|PUT|PATCH|DELETE)\b/gi)).not.toBeNull();
    expect(BANNED_NETWORK.some((re) => re.test("undici"))).toBe(true);
    expect(BANNED_NETWORK.some((re) => re.test("node:https"))).toBe(true);
  });
});
