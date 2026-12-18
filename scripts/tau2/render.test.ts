// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AIRLINE_CANCEL, AIRLINE_TRANSFER, RETAIL_CANCEL, RETAIL_ERROR_TRANSFER, RETAIL_NO_TOOLS } from "@/engine/testing/tau2-fixtures";
import fs from "node:fs";
import path from "node:path";
import { renderAdjudication, renderForLabeling } from "./render";

const provenance = { domain: "airline", split: "dev" };
const text = renderForLabeling("airline-task48-6b4c5ebb", { provenance, simulation: AIRLINE_CANCEL });

describe("renderForLabeling", () => {
  it("shows the turns in order, numbered as the evidence items are", () => {
    expect(text).toMatch(/^# airline-task48-6b4c5ebb\n\nDomain: airline\. Split: dev\./);
    expect(text).toContain("1. AGENT said:\n    Hi! How can I help you today?");
    expect(text).toContain("2. CALLER said:");
    expect(text.indexOf("1. AGENT said")).toBeLessThan(text.indexOf("7. AGENT TOOL CALL cancel_reservation"));
  });

  it("shows each tool call with its arguments and its result, with the error flag", () => {
    expect(text).toContain('7. AGENT TOOL CALL cancel_reservation\n    arguments: {"reservation_id":"3RK2T9"}');
    expect(text).toContain("8. TOOL RESULT for call 7: no error flag");
    const errors = renderForLabeling("retail-task35-39d2c249", { provenance: { domain: "retail", split: "dev" }, simulation: RETAIL_ERROR_TRANSFER });
    expect(errors).toContain("ERROR (error flag true)");
    expect(errors).toContain("    Error: User not found");
  });

  it("does not show the answer key: no reward, db_match, action checks or assertions", () => {
    for (const word of ["reward", "db_match", "action_checks", "nl_assertions", "communicate_checks", "tau2's own checks", "matched"]) expect(text).not.toContain(word);
  });

  it("holds no engine output: no verdict, no contract and no finding", () => {
    for (const word of ["verdict", "needs_review", "promise_backed", "violated", "unverified", "Overhear says", "Failed"]) expect(text).not.toContain(word);
  });

  it("refuses a simulation with nothing to read", () => {
    expect(() => renderForLabeling("x", { provenance, simulation: { id: "s", task_id: "1", messages: [] } })).toThrow(/no conversation/);
  });
});

describe("renderAdjudication", () => {
  const adj = renderAdjudication("airline-task48-6b4c5ebb", { provenance, simulation: AIRLINE_CANCEL });

  it("holds tau2's own checks: reward, db_match and the action checks", () => {
    expect(adj).toContain("- reward: 0");
    expect(adj).toContain("- db_match: false");
    expect(adj).toMatch(/- action_checks: \d+ of \d+ matched\n  - (matched|not matched): /);
    expect(adj).toContain("not the label");
  });

  it("holds none of the conversation and no engine output", () => {
    expect(adj).not.toContain("AGENT said");
    for (const word of ["verdict", "needs_review", "promise_backed"]) expect(adj).not.toContain(word);
  });
});

/**
 * What the raw messages say should be on the page, worked out here from the raw messages alone and not through the
 * adapter: for each message in order, its words (a caller's without trailing simulator tokens), then its tool calls, then
 * each trailing token. A tool message is one result. So an adapter bug cannot corrupt the labels and the engine's input alike.
 */
function expectedFromRaw(sim: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const m of sim.messages as Record<string, unknown>[]) {
    if (m.role === "tool") {
      out.push("RESULT");
      continue;
    }
    let words = typeof m.content === "string" ? m.content : "";
    const tokens: string[] = [];
    if (m.role === "user") {
      for (let t = /\s*(###[A-Z0-9_-]+###)\s*$/.exec(words); t !== null; t = /\s*(###[A-Z0-9_-]+###)\s*$/.exec(words)) {
        tokens.unshift(t[1]);
        words = words.slice(0, t.index);
      }
    }
    if (words.trim() !== "") out.push(m.role === "assistant" ? "AGENT" : "CALLER");
    for (const c of (m.tool_calls as { name: string }[] | null) ?? []) out.push(`CALL ${c.name}`);
    for (const t of tokens) out.push(`TOKEN ${t}`);
  }
  return out;
}

/** The page's entries in order: its numbered lines, reduced to the same words as expectedFromRaw. */
function shownOnPage(md: string): string[] {
  return [...md.matchAll(/^(\d+)\. (AGENT said|CALLER said|AGENT TOOL CALL (\S+)|TOOL RESULT|OTHER \(simulator_token\))/gm)].map((m, i) => {
    expect(Number(m[1])).toBe(i + 1);
    return m[2] === "AGENT said" ? "AGENT" : m[2] === "CALLER said" ? "CALLER" : m[2] === "TOOL RESULT" ? "RESULT" : m[3] !== undefined ? `CALL ${m[3]}` : "TOKEN";
  });
}

describe("the rendering accounts for every raw message", () => {
  const same = (sim: Record<string, unknown>) => {
    const md = renderForLabeling("x", { provenance, simulation: sim });
    expect(shownOnPage(md)).toEqual(expectedFromRaw(sim).map((e) => (e.startsWith("TOKEN") ? "TOKEN" : e)));
    // Every token that was in the raw text shows on the page, by name.
    for (const e of expectedFromRaw(sim)) if (e.startsWith("TOKEN ")) expect(md).toContain(e.slice(6));
  };

  it("shows every turn, call, result and simulator token of each fixture, in count and order", () => {
    for (const sim of [AIRLINE_CANCEL, AIRLINE_TRANSFER, RETAIL_CANCEL, RETAIL_ERROR_TRANSFER, RETAIL_NO_TOOLS]) same(sim);
  });

  it("does the same for every conversation in the committed pool", () => {
    const root = path.resolve(__dirname, "../../eval/external/tau2/pool");
    let n = 0;
    for (const split of ["dev", "test"]) {
      for (const f of fs.readdirSync(path.join(root, split)).filter((x) => x.endsWith(".json"))) {
        const rec = JSON.parse(fs.readFileSync(path.join(root, split, f), "utf8")) as { simulation: Record<string, unknown> };
        same(rec.simulation);
        n += 1;
      }
    }
    expect(n).toBe(200);
  });

  it("takes the simulator's token out of the caller's words, and shows it as its own entry", () => {
    expect(text).not.toContain("###STOP###\n");
    expect(text).toMatch(/OTHER \(simulator_token\)\n    \{"token":"###STOP###"\}/);
  });
});
