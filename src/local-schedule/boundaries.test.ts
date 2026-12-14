// @vitest-environment node
// src/local-schedule may use the pull and the local store, but never the hosted clinic or the database, and it has no
// Open Dental write path: it reads through src/schedule, which is read-only (src/schedule/boundaries.test.ts).
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.join(__dirname, "..");
const files = fs
  .readdirSync(__dirname)
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
  .map((f) => ({ file: `src/local-schedule/${f}`, text: fs.readFileSync(path.join(__dirname, f), "utf8") }));

const importsOf = (text: string): string[] => [...text.matchAll(/(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g)].map((m) => m[1]);

describe("src/local-schedule boundaries", () => {
  it("has source files to check", () => {
    expect(files.map((f) => f.file)).toEqual(expect.arrayContaining(["src/local-schedule/enroll.ts", "src/local-schedule/tick.ts"]));
  });

  it.each(files)("$file imports nothing from src/clinic or src/db", ({ text }) => {
    const bad = importsOf(text).filter((spec) => {
      if (/^@\/(clinic|db)(\/|$)/.test(spec)) return true;
      if (!spec.startsWith(".")) return false;
      return ["clinic", "db"].includes(path.relative(SRC, path.resolve(__dirname, spec)).split(path.sep)[0]);
    });
    expect(bad).toEqual([]);
  });

  it.each(files)("$file has no write verb, no network module and no direct fetch", ({ text }) => {
    expect(text.match(/\b(POST|PUT|PATCH|DELETE)\b/gi) ?? []).toEqual([]);
    expect(importsOf(text).filter((s) => /^(node:)?(http|https|http2|net|tls|dgram|dns|child_process)$|^undici|^axios$|^node-fetch$/.test(s))).toEqual([]);
    expect(text.match(/(?<![.\w])fetch\s*\(/g) ?? []).toEqual([]);
  });
});
