// @vitest-environment node
// The committed scoreboard is what a run would write now. It holds no timestamps, so a fresh run is byte-identical.
// When this fails, run `npm run scoreboard` and commit eval/scoreboard.md.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LIVE_JSON, REPO_ROOT, SCOREBOARD_MD, freshScoreboard, readLive } from "../../../scripts/scoreboard/scoreboard";

const FIX = "Run npm run scoreboard and commit eval/scoreboard.md.";

describe("the committed scoreboard is fresh", () => {
  it("matches a fresh offline run", () => {
    const committed = fs.readFileSync(path.join(REPO_ROOT, SCOREBOARD_MD), "utf8");
    expect(committed, `The scoreboard differs from a fresh run. ${FIX}`).toBe(freshScoreboard());
  });

  it("has no timestamp, so it stays deterministic", () => {
    expect(freshScoreboard()).not.toMatch(/\d{2}:\d{2}/);
    expect(freshScoreboard()).toBe(freshScoreboard());
  });

  it("reads live numbers that each carry a date or a reason", () => {
    expect(() => readLive(), `${LIVE_JSON} is not valid.`).not.toThrow();
  });
});
