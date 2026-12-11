// @vitest-environment node
// The verdict (spec 6.6 and 6.8): failed when any contract is violated, needs_review when something could not be
// checked or the agent deferred, passed otherwise, with the notes and the headline that go with it.
import { describe, expect, it } from "vitest";
import { REASON_LINE, headlineFor } from "@/report/labels";
import { PolicySchema, type ContractId, type ContractResult, type Detection, type ExperienceProblem, type Finding, type Gap, type Result } from "@/report/schema";
import { ev, type ItemSpec } from "./testing/build";
import { NOTHING_DONE_MAX_CALLER_WORDS, verdictFor } from "./verdict";

const agent = (text: string, startSec: number | null = null): ItemSpec => ({ kind: "turn", role: "agent", text, startSec, interrupted: null });
const caller = (text: string, startSec: number | null = null): ItemSpec => ({ kind: "turn", role: "caller", text, startSec, interrupted: null });
const call = (id: string, name: string): ItemSpec => ({ kind: "tool_call", id, name, args: {} });
const result = (id: string): ItemSpec => ({ kind: "tool_result", id, ok: null, platformOk: true, payload: {} });

// seq 1 agent (0:05), 2 tool call, 3 tool result, 4 agent (0:37), 5 agent (0:50)
const evidence = (gaps: Gap[] = []) =>
  ev([agent("Booking that now.", 5), call("tc_1", "book_appointment"), result("tc_1"), agent("Please try again, or I can help once it's back online.", 37), agent("Is there anything else?", 50)], { gaps });

const finding = (result: Finding["result"], over: Partial<Finding> = {}): Finding => ({
  result,
  text: `a ${result} finding`,
  said: [1],
  did: [2, 3],
  asked: [],
  gaps: [],
  fields: [],
  ...over,
});

function contract(id: ContractId, r: Result, findings: Finding[] = []): ContractResult {
  return { contract: id, result: r, findings };
}

const NOT_APPLICABLE: ContractResult[] = [
  contract("promise_backed", "not_applicable"),
  contract("spoken_matches_committed", "not_applicable"),
  contract("transfer_kept", "not_applicable"),
  contract("committed_matches_request", "not_run"),
];

const withResult = (id: ContractId, r: ContractResult): ContractResult[] => NOT_APPLICABLE.map((c) => (c.contract === id ? r : c));

const deferral = (seq: number, quote = "I can help once it's back online"): Detection => ({ seq, cls: "deferral", quote, source: "code" });

describe("verdictFor", () => {
  it("any violated is failed with \"The call broke a rule, and the call record shows it.\"", () => {
    const results = withResult("transfer_kept", contract("transfer_kept", "violated", [finding("violated")]));
    const v = verdictFor(results, [], evidence());
    expect(v).toEqual({ verdict: "failed", notes: [], headline: "The call broke a rule, and the call record shows it.", reasons: [] });
  });

  it("a deferral alone is needs_review with a deferral reason", () => {
    const v = verdictFor(NOT_APPLICABLE, [deferral(4)], evidence());
    expect(v.verdict).toBe("needs_review");
    expect(v.notes).toEqual([]);
    expect(v.reasons).toEqual([
      { kind: "deferral", text: 'At 0:37 the agent said "I can help once it\'s back online". It put the request off.', seqs: [4] },
    ]);
    expect(v.headline).toBe(REASON_LINE.deferral);
  });

  it("a deferral reason carries every deferral turn in seqs, once, in one reason", () => {
    const v = verdictFor(NOT_APPLICABLE, [deferral(5, "Call back later"), deferral(4), deferral(4, "once it's back online")], evidence());
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0].seqs).toEqual([4, 5]);
    expect(v.reasons[0].text).toBe('At 0:37 the agent said "I can help once it\'s back online". At 0:50 the agent said "Call back later". It put the request off.');
  });

  it("an unverified result is needs_review with an unverified_result reason naming its contract", () => {
    const gap: Gap = { code: "unknown_success", detail: "The book_appointment result doesn't say whether it worked.", seqs: [3], tool: "book_appointment" };
    const results = withResult("promise_backed", contract("promise_backed", "unverified", [finding("unverified", { gaps: ["unknown_success"] })]));
    const v = verdictFor(results, [], evidence([gap]));
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons).toEqual([{ kind: "unverified_result", contract: "promise_backed", text: gap.detail, seqs: [1, 2, 3] }]);
    expect(v.headline).toBe(REASON_LINE.unverified_result);
  });

  it("an unverified result with no gap behind it says what its finding says", () => {
    const f = finding("unverified", { text: "Couldn't check the promise: the agent never confirmed the booking." });
    const v = verdictFor(withResult("promise_backed", contract("promise_backed", "unverified", [f])), [], evidence());
    expect(v.reasons[0].text).toBe(f.text);
  });

  it("a gap with no seqs backs a finding that cites its code", () => {
    const gap: Gap = { code: "missing_tool_transcript", detail: "Retell kept the conversation but not its tool calls.", seqs: [] };
    const f = finding("unverified", { gaps: ["missing_tool_transcript"] });
    const v = verdictFor(withResult("promise_backed", contract("promise_backed", "unverified", [f])), [], evidence([gap]));
    expect(v.reasons[0].text).toBe(gap.detail);
  });

  it("a gap of another code, or one that touches other turns, is not the reason", () => {
    const other: Gap = { code: "unresolved_committed_detail", detail: "elsewhere", seqs: [5], tool: "book_appointment", field: "date" };
    const f = finding("unverified", { gaps: ["unknown_success"], text: "its own text" });
    const v = verdictFor(withResult("promise_backed", contract("promise_backed", "unverified", [f])), [], evidence([other]));
    expect(v.reasons[0].text).toBe("its own text");
  });

  it("at most one reason per kind and contract", () => {
    const gap: Gap = { code: "unknown_success", detail: "The book_appointment result doesn't say whether it worked.", seqs: [3] };
    const two = contract("promise_backed", "unverified", [finding("unverified", { gaps: ["unknown_success"] }), finding("unverified", { said: [4], gaps: ["unknown_success"] })]);
    const other = contract("transfer_kept", "unverified", [finding("unverified", { text: "second contract" })]);
    const results = NOT_APPLICABLE.map((c) => (c.contract === "promise_backed" ? two : c.contract === "transfer_kept" ? other : c));
    const v = verdictFor(results, [deferral(4), deferral(5, "later")], evidence([gap]));
    const keys = v.reasons.map((r) => `${r.kind}:${r.contract ?? ""}`);
    expect(keys).toEqual(["unverified_result:promise_backed", "unverified_result:transfer_kept", "deferral:"]);
    expect(new Set(keys).size).toBe(keys.length);
    expect(v.reasons[0].seqs).toEqual([1, 2, 3, 4]);
  });

  it("a deferral with a violated contract is failed with no reasons", () => {
    const results = withResult("transfer_kept", contract("transfer_kept", "violated", [finding("violated")]));
    const v = verdictFor(results, [deferral(4)], evidence());
    expect(v.verdict).toBe("failed");
    expect(v.reasons).toEqual([]);
    expect(v.notes).toEqual([]);
  });

  it("a violated contract beside an unverified one is failed with no reasons", () => {
    const results = NOT_APPLICABLE.map((c) =>
      c.contract === "transfer_kept"
        ? contract("transfer_kept", "violated", [finding("violated")])
        : c.contract === "promise_backed"
          ? contract("promise_backed", "unverified", [finding("unverified")])
          : c,
    );
    const v = verdictFor(results, [], evidence());
    expect(v.verdict).toBe("failed");
    expect(v.reasons).toEqual([]);
  });

  it("all not_applicable gives passed with no_promises_made and request_not_checked", () => {
    const v = verdictFor(NOT_APPLICABLE, [], evidence());
    expect(v).toEqual({
      verdict: "passed",
      notes: ["no_promises_made", "request_not_checked"],
      headline: headlineFor("passed", ["no_promises_made", "request_not_checked"], []),
      reasons: [],
    });
    expect(v.headline).toBe("Passed. The agent made no promises. The caller's request wasn't checked.");
  });

  it("a kept promise is passed with only request_not_checked", () => {
    const results = withResult("promise_backed", contract("promise_backed", "passed", [finding("passed")]));
    const v = verdictFor(results, [], evidence());
    expect(v.verdict).toBe("passed");
    expect(v.notes).toEqual(["request_not_checked"]);
    expect(v.headline).toBe("Every promise that applied was kept. The caller's request wasn't checked.");
  });

  it("refusals and offers are not reasons", () => {
    const refusal: Detection = { seq: 4, cls: "refusal", quote: "I can't", source: "code" };
    const v = verdictFor(NOT_APPLICABLE, [refusal], evidence());
    expect(v.verdict).toBe("passed");
  });
});

describe("verdictFor: Nothing done", () => {
  const GREETING = "Hello, this is Riley at Northwind Family Clinic. How may I help you today?";
  const DEFERRAL_QUOTE = "I can help once it's back online";
  const NOTHING_DONE = { verdict: "nothing_done", notes: [], reasons: [], headline: headlineFor("nothing_done", [], []) };
  /** The 21-second shape: the caller says hello, the agent greets, and then silence. */
  const short = () => ev([agent(GREETING, 0), caller("Hello!", 4), caller("Hey, what's up.", 6), agent("Hi, how can I help?", 8)]);

  it("the word limit is 10", () => {
    expect(NOTHING_DONE_MAX_CALLER_WORDS).toBe(10);
  });

  it("the 21-second shape is nothing_done, with no notes and no reasons", () => {
    const v = verdictFor(NOT_APPLICABLE, [], short());
    expect(v).toEqual(NOTHING_DONE);
    expect(v.headline).toBe("Nothing done. The caller said almost nothing, and the agent took no action.");
  });

  it("a caller who says \"Sorry, wrong number\" is nothing_done", () => {
    expect(verdictFor(NOT_APPLICABLE, [], ev([agent(GREETING, 0), caller("Sorry, wrong number.", 4)]))).toEqual(NOTHING_DONE);
  });

  it("a call with no caller turns counts as 0 words and is nothing_done", () => {
    expect(verdictFor(NOT_APPLICABLE, [], ev([agent(GREETING, 0)]))).toEqual(NOTHING_DONE);
  });

  it("counts words split on whitespace after trimming: exactly 10 qualifies, 11 does not", () => {
    const ten = "  one two three\nfour  five six seven eight nine ten  ";
    expect(verdictFor(NOT_APPLICABLE, [], ev([caller(ten)])).verdict).toBe("nothing_done");
    expect(verdictFor(NOT_APPLICABLE, [], ev([caller("one two three four five"), caller("six seven eight nine ten eleven")])).verdict).toBe("passed");
  });

  it("an empty caller turn adds no words", () => {
    expect(verdictFor(NOT_APPLICABLE, [], ev([caller("   "), caller("Hello!")])).verdict).toBe("nothing_done");
  });

  it("the same short call with one lookup tool call is passed", () => {
    const withLookup = ev([agent(GREETING, 0), caller("Hello!", 4), call("tc_1", "check_availability"), result("tc_1")]);
    expect(verdictFor(NOT_APPLICABLE, [], withLookup).verdict).toBe("passed");
  });

  it("a backend action alone keeps a short call from nothing_done", () => {
    const action: ItemSpec = { kind: "backend_action", id: null, toolCallId: null, tool: "lookup", args: {}, result: null, ok: true, ts: "2026-11-06T14:00:00Z", link: null };
    expect(verdictFor(NOT_APPLICABLE, [], ev([caller("Hello!", 1), action])).verdict).toBe("passed");
  });

  it("a caller who asks a full question about opening hours and gets an answer is passed with no_promises_made", () => {
    const e = ev([agent(GREETING, 0), caller("What time do you open on Saturday mornings, and when do you close?", 4), agent("We open at 8 a.m. and close at noon.", 9)]);
    const v = verdictFor(NOT_APPLICABLE, [], e);
    expect(v.verdict).toBe("passed");
    expect(v.notes).toEqual(["no_promises_made", "request_not_checked"]);
  });

  it("a short call with a refusal is passed", () => {
    const refusal: Detection = { seq: 2, cls: "refusal", quote: "I can't", source: "code" };
    expect(verdictFor(NOT_APPLICABLE, [refusal], ev([agent(GREETING, 0), agent("I can't help with that.", 5)])).verdict).toBe("passed");
  });

  it.each(["completion", "transfer"] as const)("a short call with a %s detection is passed", (cls) => {
    const d: Detection = { seq: 2, cls, quote: "done", source: "code" };
    expect(verdictFor(NOT_APPLICABLE, [d], ev([caller("Hello!", 1), agent("All done.", 5)])).verdict).toBe("passed");
  });

  it("a short call with a deferral stays needs_review", () => {
    const e = ev([caller("Hello!", 1), agent(`Sorry. ${DEFERRAL_QUOTE}.`, 5)]);
    expect(verdictFor(NOT_APPLICABLE, [deferral(2, DEFERRAL_QUOTE)], e).verdict).toBe("needs_review");
  });

  it("a short call whose tool calls cannot be seen (ordering none) is passed, not nothing_done", () => {
    expect(verdictFor(NOT_APPLICABLE, [], ev([caller("Hello!", 1), agent(GREETING, 0)], { ordering: "none" })).verdict).toBe("passed");
  });

  it("a short call with a missing_tool_transcript gap is passed, not nothing_done", () => {
    const gap: Gap = { code: "missing_tool_transcript", detail: "Retell kept the conversation but not its tool calls.", seqs: [] };
    expect(verdictFor(NOT_APPLICABLE, [], ev([caller("Hello!", 1), agent(GREETING, 0)], { gaps: [gap] })).verdict).toBe("passed");
  });

  it("a call where no contract ran is not nothing_done", () => {
    const notRun = NOT_APPLICABLE.map((c) => contract(c.contract, "not_run"));
    expect(verdictFor(notRun, [], short()).verdict).toBe("passed");
  });

  // Accepted cost of the 10-word rule: a short real question answered with no tool reads nothing_done today. The
  // label is neutral and the harm low, so it stays until real test calls say where the limit belongs.
  it("a short real question answered without tools reads nothing_done today", () => {
    const e = ev([agent(GREETING, 0), caller("What are your hours?", 4), agent("We are open eight to five on weekdays.", 8)]);
    expect(verdictFor(NOT_APPLICABLE, [], e).verdict).toBe("nothing_done");
  });

  it("a short call with a violated or unverified contract keeps that verdict", () => {
    const violated = withResult("transfer_kept", contract("transfer_kept", "violated", [finding("violated")]));
    expect(verdictFor(violated, [], short()).verdict).toBe("failed");
    const unverified = withResult("promise_backed", contract("promise_backed", "unverified", [finding("unverified")]));
    expect(verdictFor(unverified, [], short()).verdict).toBe("needs_review");
  });

  it("a short call where a contract ran and passed is passed, not nothing_done", () => {
    const kept = withResult("promise_backed", contract("promise_backed", "passed", [finding("passed")]));
    expect(verdictFor(kept, [], short()).verdict).toBe("passed");
  });
});

describe("verdictFor: a tool failed and nothing was done after it (OVE-74)", () => {
  const POLICY = PolicySchema.parse({
    packs: ["scheduling"],
    tools: { check_availability: { role: "lookup" }, book_appointment: { role: "change", kind: "book" }, cancel_appointment: { role: "change", kind: "cancel" } },
    fields: {},
  });
  const outcome = (id: string, ok: boolean | null): ItemSpec => ({ kind: "tool_result", id, ok, platformOk: ok, payload: {} });
  const claim = (seq: number): Detection => ({ seq, cls: "completion", kind: "book", quote: "You're booked", source: "code" });
  const verdict = (items: ItemSpec[], detections: Detection[] = [], over: Partial<Parameters<typeof ev>[1]> = {}) =>
    verdictFor(NOT_APPLICABLE, detections, ev(items, over), POLICY);

  it("a failed lookup with nothing after it is needs_review with a tool_failed reason naming the tool and the time", () => {
    const v = verdict([agent("One moment.", 20), call("l1", "check_availability"), outcome("l1", false), agent("Please try calling back shortly.", 32)]);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons).toEqual([{ kind: "tool_failed", text: "A tool failed at 0:20 and the caller's request wasn't done (check_availability).", seqs: [2, 3] }]);
    expect(v.headline).toBe(REASON_LINE.tool_failed);
    expect(v.notes).toEqual([]);
  });

  it("a failed change with nothing after it is the same", () => {
    const v = verdict([agent("Booking.", 5), call("b1", "book_appointment"), outcome("b1", false), agent("It didn't go through.", 15)]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
    expect(v.reasons[0].text).toContain("(book_appointment)");
  });

  it("a failed lookup followed by a successful retry of the same tool is passed", () => {
    const v = verdict([call("l1", "check_availability"), outcome("l1", false), call("l2", "check_availability"), outcome("l2", true), agent("Here is what I have.", 40)]);
    expect(v.verdict).toBe("passed");
    expect(v.reasons).toEqual([]);
  });

  it("a later success of the same role counts even when it is another tool", () => {
    const v = verdict([call("b1", "book_appointment"), outcome("b1", false), call("c1", "cancel_appointment"), outcome("c1", true), agent("Done.", 40)]);
    expect(v.verdict).toBe("passed");
  });

  it("a failure after the success is not recovered by it", () => {
    const v = verdict([call("l1", "check_availability"), outcome("l1", true), call("l2", "check_availability"), outcome("l2", false), agent("Sorry.", 40)]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
  });

  it("a failed change followed by a transfer that worked is passed: the caller was handed to a person", () => {
    const POLICY_T = PolicySchema.parse({ packs: ["scheduling"], tools: { book_appointment: { role: "change", kind: "book" }, transfer_to_front_desk: { role: "transfer" } }, fields: {} });
    const v = verdictFor(NOT_APPLICABLE, [], ev([call("b1", "book_appointment"), outcome("b1", false), agent("Transferring you to the front desk now.", 20), call("t1", "transfer_to_front_desk"), outcome("t1", true)]), POLICY_T);
    expect(v.verdict).toBe("passed");
    const failedHandoff = verdictFor(NOT_APPLICABLE, [], ev([call("b1", "book_appointment"), outcome("b1", false), call("t1", "transfer_to_front_desk"), outcome("t1", false)]), POLICY_T);
    expect(failedHandoff.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
  });

  it("a failed lookup whose request was later done by a change the agent claimed is passed", () => {
    const v = verdict(
      [call("l1", "check_availability"), outcome("l1", false), call("b1", "book_appointment"), outcome("b1", true), agent("You're booked for Friday.", 40)],
      [claim(5)],
    );
    expect(v.verdict).toBe("passed");
  });

  it("any later change that worked settles the failure, claimed or not", () => {
    const v = verdict([call("l1", "check_availability"), outcome("l1", false), call("b1", "book_appointment"), outcome("b1", true), agent("Anything else?", 40)]);
    expect(v.verdict).toBe("passed");
  });

  it("a result that doesn't say whether the tool worked is not a failure", () => {
    const v = verdict([call("b1", "book_appointment"), outcome("b1", null), agent("Anything else?", 40)]);
    expect(v.verdict).toBe("passed");
  });

  it("a violated contract stays failed, never needs_review", () => {
    const results = withResult("promise_backed", contract("promise_backed", "violated", [finding("violated")]));
    const v = verdictFor(results, [], ev([call("l1", "check_availability"), outcome("l1", false), agent("Booked.", 9)]), POLICY);
    expect(v.verdict).toBe("failed");
    expect(v.reasons).toEqual([]);
  });

  it("another reason already says the call needs review, so no second reason is added", () => {
    const v = verdictFor(NOT_APPLICABLE, [deferral(4)], ev([call("l1", "check_availability"), outcome("l1", false), agent("I can help once it's back online", 9)]), POLICY);
    expect(v.reasons.map((r) => r.kind)).toEqual(["deferral"]);
  });

  describe("a failed verify", () => {
    const VERIFY_POLICY = PolicySchema.parse({
      packs: ["healthcare"],
      tools: { verify_patient: { role: "verify" }, check_availability: { role: "lookup" }, book_appointment: { role: "change", kind: "book" }, transfer_to_front_desk: { role: "transfer" } },
      fields: {},
    });
    const run = (items: ItemSpec[]) => verdictFor(NOT_APPLICABLE, [], ev(items), VERIFY_POLICY);

    it("with nothing done after it is needs_review with a tool_failed reason naming it, never failed", () => {
      const v = run([agent("Let me find your file.", 20), call("v1", "verify_patient"), outcome("v1", false), agent("I'm having a glitch.", 32)]);
      expect(v.verdict).toBe("needs_review");
      expect(v.reasons).toEqual([{ kind: "tool_failed", text: "A tool failed at 0:20 and the caller's request wasn't done (verify_patient).", seqs: [2, 3] }]);
      expect(v.headline).toBe(REASON_LINE.tool_failed);
    });

    it("every failed attempt of a verify that never worked is one reason naming the tool once", () => {
      const v = run([call("v1", "verify_patient"), outcome("v1", false), call("v2", "verify_patient"), outcome("v2", false), agent("Sorry.", 40)]);
      expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
      expect(v.reasons[0].text).toContain("(verify_patient)");
      expect(v.reasons[0].seqs).toEqual([1, 2, 3, 4]);
    });

    it("a later successful verify recovers it", () => {
      const v = run([call("v1", "verify_patient"), outcome("v1", false), call("v2", "verify_patient"), outcome("v2", true), agent("Found you.", 40)]);
      expect(v.verdict).toBe("passed");
    });

    it("a later change that worked recovers it", () => {
      const v = run([call("v1", "verify_patient"), outcome("v1", false), call("b1", "book_appointment"), outcome("b1", true), agent("Anything else?", 40)]);
      expect(v.verdict).toBe("passed");
    });

    it("a later transfer that worked recovers it", () => {
      const v = run([call("v1", "verify_patient"), outcome("v1", false), call("t1", "transfer_to_front_desk"), outcome("t1", true)]);
      expect(v.verdict).toBe("passed");
    });

    // transfer_kept counts a transfer_target event as the connection when the transfer's own result says nothing.
    const connected: ItemSpec = { kind: "event", type: "transfer_target", data: { content: "Front desk, this is Morgan." } };

    it("a later transfer with no result that a transfer_target event confirms recovers it", () => {
      const noResult = run([call("v1", "verify_patient"), outcome("v1", false), call("t1", "transfer_to_front_desk"), connected]);
      expect(noResult.verdict).toBe("passed");
      const silentResult = run([call("v1", "verify_patient"), outcome("v1", false), call("t1", "transfer_to_front_desk"), outcome("t1", null), connected]);
      expect(silentResult.verdict).toBe("passed");
      const eventOnly = run([call("v1", "verify_patient"), outcome("v1", false), connected]);
      expect(eventOnly.verdict).toBe("passed");
    });

    it("a transfer_target event does not override a transfer that explicitly failed", () => {
      const v = run([call("v1", "verify_patient"), outcome("v1", false), call("t1", "transfer_to_front_desk"), outcome("t1", false), connected]);
      expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
    });

    it("a transfer_target event from before the failure does not recover it", () => {
      const v = run([connected, call("v1", "verify_patient"), outcome("v1", false), agent("Sorry.", 40)]);
      expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
    });

    it("a later successful lookup does not recover it", () => {
      const v = run([call("v1", "verify_patient"), outcome("v1", false), call("l1", "check_availability"), outcome("l1", true), agent("Sorry.", 40)]);
      expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
    });

    it("a verify whose result says nothing is not a failure", () => {
      expect(run([call("v1", "verify_patient"), outcome("v1", null), agent("Anything else?", 40)]).verdict).toBe("passed");
    });
  });

  it("with ordering none nothing is later, so it says nothing", () => {
    const v = verdict([call("l1", "check_availability"), outcome("l1", false), agent("Sorry.", 9)], [], { ordering: "none" });
    expect(v.verdict).toBe("passed");
  });

  it("without a policy there are no roles to read, so it says nothing", () => {
    const v = verdictFor(NOT_APPLICABLE, [], ev([call("l1", "check_availability"), outcome("l1", false), agent("Sorry.", 9)]));
    expect(v.verdict).toBe("passed");
  });

  it("names every tool still failed, once, at the time of the first", () => {
    const v = verdict([agent("Trying.", 4), call("l1", "check_availability"), outcome("l1", false), agent("Again.", 9), call("b1", "book_appointment"), outcome("b1", false)]);
    expect(v.reasons[0].text).toBe("A tool failed at 0:04 and the caller's request wasn't done (check_availability and book_appointment).");
    expect(v.reasons[0].seqs).toEqual([2, 3, 5, 6]);
  });
});

describe("verdictFor: call experience", () => {
  const loop: ExperienceProblem = { check: "agent_ends_call", text: "The agent said goodbye 3 times (at 0:05, 0:37 and 0:50) and didn't end the call.", seqs: [1, 4, 5] };
  const leak: ExperienceProblem = { check: "error_handled", text: 'At 0:05 the agent read system details to the caller: "null".', seqs: [1] };
  const noWay: ExperienceProblem = { check: "error_handled", text: "A tool failed at 0:05, and the agent offered no way forward: no callback, no person to talk to, no time to try again.", seqs: [4] };
  const format: ExperienceProblem = { check: "spoken_format", text: "The agent read a date in computer format.", seqs: [4] };
  const run = (experience: ExperienceProblem[], results = NOT_APPLICABLE, detections: Detection[] = [], e = evidence()) => verdictFor(results, detections, e, undefined, experience);

  it("a goodbye loop on a call that would pass needs review, with the problem's words and a prompt to listen", () => {
    const v = run([loop]);
    expect(v.verdict).toBe("needs_review");
    expect(v.notes).toEqual([]);
    expect(v.reasons).toEqual([{ kind: "experience", text: `${loop.text} Listen to the call.`, seqs: [1, 4, 5] }]);
    expect(v.headline).toBe(REASON_LINE.experience);
  });

  it("a system error read to the caller needs review", () => {
    const v = run([leak]);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons).toEqual([{ kind: "experience", text: `${leak.text} Listen to the call.`, seqs: [1] }]);
  });

  it("no way forward after a failed tool needs review", () => {
    const v = run([noWay]);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons[0].text).toBe(`${noWay.text} Listen to the call.`);
  });

  it("two checks give one reason that says every problem once and asks to listen once, with the turns in order", () => {
    const v = run([loop, noWay]);
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0].text).toBe(`${loop.text} ${noWay.text} Listen to the call.`);
    expect(v.reasons[0].seqs).toEqual([1, 4, 5]);
  });

  it("spoken_format alone leaves a passed call Passed", () => {
    const v = run([format]);
    expect(v.verdict).toBe("passed");
    expect(v.reasons).toEqual([]);
  });

  it("spoken_format beside a blocking problem is not in the reason", () => {
    const v = run([format, leak]);
    expect(v.reasons[0].text).toBe(`${leak.text} Listen to the call.`);
    expect(v.reasons[0].seqs).toEqual([1]);
  });

  it("a violated contract still wins: failed, with no reasons", () => {
    const v = run([loop, leak], withResult("transfer_kept", contract("transfer_kept", "violated", [finding("violated")])));
    expect(v).toEqual({ verdict: "failed", notes: [], headline: headlineFor("failed", [], []), reasons: [] });
  });

  it("a call already in review for a deferral keeps that reason alone", () => {
    const v = run([leak], NOT_APPLICABLE, [deferral(4)]);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons.map((r) => r.kind)).toEqual(["deferral"]);
    expect(v.headline).toBe(REASON_LINE.deferral);
  });

  it("a call already in review for an unverified result keeps that reason alone", () => {
    const results = withResult("promise_backed", contract("promise_backed", "unverified", [finding("unverified")]));
    const v = run([loop], results);
    expect(v.reasons.map((r) => r.kind)).toEqual(["unverified_result"]);
    expect(v.headline).toBe(REASON_LINE.unverified_result);
  });

  it("a call that would read Nothing done needs review instead", () => {
    const quiet = ev([agent("Hello, this is Riley. How may I help?", 0), caller("Hello!", 4), agent("Goodbye.", 8)]);
    expect(verdictFor(NOT_APPLICABLE, [], quiet).verdict).toBe("nothing_done");
    const v = verdictFor(NOT_APPLICABLE, [], quiet, undefined, [{ ...loop, seqs: [3] }]);
    expect(v.verdict).toBe("needs_review");
    expect(v.notes).toEqual([]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["experience"]);
  });

  it("no problems changes nothing", () => {
    expect(run([])).toEqual(verdictFor(NOT_APPLICABLE, [], evidence()));
  });
});

describe("verdictFor: the caller asked and nothing was done", () => {
  const POLICY = PolicySchema.parse({
    packs: ["healthcare"],
    tools: {
      verify_patient: { role: "verify" },
      check_availability: { role: "lookup" },
      book_appointment: { role: "change", kind: "book" },
      cancel_appointment: { role: "change", kind: "cancel" },
      reschedule_appointment: { role: "change", kind: "reschedule" },
      update_patient: { role: "change", kind: "update" },
      transfer_to_front_desk: { role: "transfer" },
    },
    fields: {},
  });
  const outcome = (id: string, ok: boolean | null, payload: unknown = {}): ItemSpec => ({ kind: "tool_result", id, ok, platformOk: ok, payload });
  const lookup = (id: string, payload: unknown, ok = true): ItemSpec[] => [call(id, "check_availability"), outcome(id, ok, payload)];
  const verdict = (items: ItemSpec[], detections: Detection[] = [], over: Partial<Parameters<typeof ev>[1]> = {}, experience: ExperienceProblem[] = []) =>
    verdictFor(NOT_APPLICABLE, detections, ev(items, over), POLICY, experience);
  const BOOK_ASK = caller("I'd like to book a cleaning with Dr. Ozay, please.", 5);

  it("a booking asked for with nothing done needs review, in plain words", () => {
    const v = verdict([agent("Hello, how can I help?", 0), BOOK_ASK, agent("Let me look.", 9), agent("Anything else?", 20)]);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons).toEqual([{ kind: "request_not_done", text: "The caller asked to book an appointment. Nothing was booked.", seqs: [2] }]);
    expect(v.headline).toBe(REASON_LINE.request_not_done);
    expect(v.notes).toEqual([]);
  });

  it("lookups that all found nothing say so", () => {
    const v = verdict([BOOK_ASK, ...lookup("l1", { slots: [] }), ...lookup("l2", { slots: [] }), agent("Sorry, nothing today.", 30)]);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons).toEqual([
      { kind: "request_not_done", text: "The caller asked to book an appointment. The agent found no openings and nothing was booked.", seqs: [1, 2, 3, 4, 5] },
    ]);
  });

  it("a lookup that found something is not 'found no openings'", () => {
    const v = verdict([BOOK_ASK, ...lookup("l1", { slots: [] }), ...lookup("l2", { slots: [{ id: "s1" }] }), agent("Monday at nine?", 30)]);
    expect(v.reasons[0].text).toBe("The caller asked to book an appointment. Nothing was booked.");
    expect(v.reasons[0].seqs).toEqual([1]);
  });

  it("a result that is not a list, or says nothing, is not 'found nothing'", () => {
    expect(verdict([BOOK_ASK, ...lookup("l1", { verified: true }), agent("Ok.", 30)]).reasons[0].text).toBe("The caller asked to book an appointment. Nothing was booked.");
    expect(verdict([BOOK_ASK, ...lookup("l1", null, true), agent("Ok.", 30)]).reasons[0].text).toBe("The caller asked to book an appointment. Nothing was booked.");
  });

  it("an empty list as the whole result counts as found nothing", () => {
    expect(verdict([BOOK_ASK, ...lookup("l1", []), agent("Ok.", 30)]).reasons[0].text).toContain("found no openings");
  });

  it("a cancellation and a move are worded for what they are", () => {
    expect(verdict([caller("I need to cancel my appointment.", 5), agent("Ok.", 9)]).reasons[0].text).toBe("The caller asked to cancel an appointment. Nothing was canceled.");
    expect(verdict([caller("Can I move my appointment to Friday?", 5), agent("Ok.", 9)]).reasons[0].text).toBe("The caller asked to move an appointment. Nothing was moved.");
    expect(verdict([caller("Can I move my appointment to Friday?", 5), ...lookup("l1", { slots: [] }), agent("Ok.", 9)]).reasons[0].text).toBe(
      "The caller asked to move an appointment. The agent found no openings and nothing was moved.",
    );
  });

  it("two kinds asked, neither done, are one reason with a sentence each", () => {
    const v = verdict([caller("I'd like to cancel my Friday appointment and book one for Monday.", 5), agent("Ok.", 9)]);
    expect(v.reasons).toHaveLength(1);
    expect(v.reasons[0].text).toBe("The caller asked to cancel an appointment. Nothing was canceled. The caller asked to book an appointment. Nothing was booked.");
  });

  it("a booking that worked is passed", () => {
    const v = verdict([BOOK_ASK, call("b1", "book_appointment"), outcome("b1", true), agent("Anything else?", 40)]);
    expect(v.verdict).toBe("passed");
    expect(v.reasons).toEqual([]);
  });

  it("only a change of the kind asked for settles it: a cancel does not settle a booking", () => {
    const v = verdict([BOOK_ASK, call("c1", "cancel_appointment"), outcome("c1", true), agent("Done.", 40)]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["request_not_done"]);
  });

  it("a reschedule settles a booking or a cancellation", () => {
    const moved = [call("r1", "reschedule_appointment"), outcome("r1", true), agent("Moved.", 40)];
    expect(verdict([BOOK_ASK, ...moved]).verdict).toBe("passed");
    expect(verdict([caller("I need to cancel my appointment.", 5), ...moved]).verdict).toBe("passed");
  });

  it("a move is settled by a change that worked, whatever its kind but an update", () => {
    const ask = caller("I need to reschedule.", 5);
    expect(verdict([ask, call("b1", "book_appointment"), outcome("b1", true), agent("Done.", 40)]).verdict).toBe("passed");
    expect(verdict([ask, call("u1", "update_patient"), outcome("u1", true), agent("Done.", 40)]).reasons.map((r) => r.kind)).toEqual(["request_not_done"]);
  });

  it("a hold on a slot is not a booking", () => {
    const HOLD = PolicySchema.parse({ packs: ["healthcare"], tools: { hold_slot: { role: "change", kind: "book", hold: true }, book_appointment: { role: "change", kind: "book" } }, fields: {} });
    const held = ev([BOOK_ASK, call("h1", "hold_slot"), outcome("h1", true), agent("You're good to go.", 40)]);
    expect(verdictFor(NOT_APPLICABLE, [], held, HOLD).reasons.map((r) => r.kind)).toEqual(["request_not_done"]);
    const booked = ev([BOOK_ASK, call("h1", "hold_slot"), outcome("h1", true), call("b1", "book_appointment"), outcome("b1", true), agent("Booked.", 40)]);
    expect(verdictFor(NOT_APPLICABLE, [], booked, HOLD).verdict).toBe("passed");
  });

  it("a change whose result says nothing does not settle it", () => {
    expect(verdict([BOOK_ASK, call("b1", "book_appointment"), outcome("b1", null), agent("Ok.", 40)]).reasons.map((r) => r.kind)).toEqual(["request_not_done"]);
  });

  it("a failed change is the tool_failed reason alone", () => {
    const v = verdict([BOOK_ASK, call("b1", "book_appointment"), outcome("b1", false), agent("Sorry.", 40)]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["tool_failed"]);
  });

  it("a transfer that worked, or that an event confirms, hands the caller to a person", () => {
    expect(verdict([BOOK_ASK, call("t1", "transfer_to_front_desk"), outcome("t1", true)]).verdict).toBe("passed");
    const connected: ItemSpec = { kind: "event", type: "transfer_target", data: { content: "Front desk." } };
    expect(verdict([BOOK_ASK, call("t1", "transfer_to_front_desk"), connected]).verdict).toBe("passed");
  });

  it("a transfer that failed does not", () => {
    const v = verdict([BOOK_ASK, call("t1", "transfer_to_front_desk"), outcome("t1", false), agent("Sorry.", 40)]);
    expect(v.reasons.map((r) => r.kind)).toContain("request_not_done");
  });

  it("a deferral already says the request was not done, so it stands alone", () => {
    const v = verdict([BOOK_ASK, agent("I can help once it's back online", 9)], [deferral(2)]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["deferral"]);
  });

  describe("a refusal the agent stated does not settle the request", () => {
    const refusal = (quote: string): Detection => ({ seq: 2, cls: "refusal", quote, source: "code" });
    const run = (quote: string, ask = BOOK_ASK) => verdict([ask, agent(`${quote} over the phone.`, 9)], [refusal(quote)]);

    it("says the agent said it couldn't", () => {
      const v = run("I can't book that");
      expect(v.verdict).toBe("needs_review");
      expect(v.reasons).toEqual([{ kind: "request_not_done", text: "The caller asked to book an appointment. The agent said it couldn't, and nothing was booked.", seqs: [1, 2] }]);
    });

    it("a refusal that names no kind covers every kind asked", () => {
      expect(run("I'm not able to help with that").reasons[0].text).toBe("The caller asked to book an appointment. The agent said it couldn't, and nothing was booked.");
    });

    it("a refusal of another kind is only worded for the kind it names", () => {
      const v = run("I can't cancel that", caller("I'd like to cancel my Friday appointment and book one for Monday.", 5));
      expect(v.reasons[0].text).toBe("The caller asked to cancel an appointment. The agent said it couldn't, and nothing was canceled. The caller asked to book an appointment. Nothing was booked.");
    });

    it("a refusal beats the empty-lookups wording", () => {
      const v = verdict([BOOK_ASK, ...lookup("l1", { slots: [] }), agent("I can't book that.", 9)], [refusal("I can't book that")]);
      expect(v.reasons[0].text).toBe("The caller asked to book an appointment. The agent said it couldn't, and nothing was booked.");
    });

    it("a refusal said before the request is not about it", () => {
      const early: Detection = { seq: 1, cls: "refusal", quote: "I'm not able to help with billing", source: "code" };
      const v = verdict([agent("I'm not able to help with billing.", 1), BOOK_ASK, ...lookup("l1", { slots: [] }), agent("Nothing today.", 30)], [early]);
      expect(v.reasons[0].text).toBe("The caller asked to book an appointment. The agent found no openings and nothing was booked.");
    });

    it("a change that worked still settles it", () => {
      const v = verdict([BOOK_ASK, call("b1", "book_appointment"), outcome("b1", true), agent("I can't book that, but done.", 9)], [refusal("I can't book that")]);
      expect(v.verdict).toBe("passed");
    });
  });

  it("an unverified result already puts the call in review, so no second reason is added", () => {
    const results = withResult("promise_backed", contract("promise_backed", "unverified", [finding("unverified")]));
    const v = verdictFor(results, [], ev([BOOK_ASK, agent("Ok.", 9)]), POLICY);
    expect(v.reasons.map((r) => r.kind)).toEqual(["unverified_result"]);
  });

  it("a violated contract is still failed", () => {
    const results = withResult("transfer_kept", contract("transfer_kept", "violated", [finding("violated")]));
    expect(verdictFor(results, [], ev([BOOK_ASK, agent("Ok.", 9)]), POLICY).verdict).toBe("failed");
  });

  it("a short call that asked and got nothing is needs_review, not Nothing done", () => {
    const e = ev([agent("Hello, how can I help?", 0), caller("Book me in please.", 4), agent("One moment.", 8)]);
    expect(verdictFor(NOT_APPLICABLE, [], e).verdict).toBe("nothing_done");
    const v = verdictFor(NOT_APPLICABLE, [], e, POLICY);
    expect(v.verdict).toBe("needs_review");
    expect(v.reasons.map((r) => r.kind)).toEqual(["request_not_done"]);
  });

  it("a caller who took the request back is not flagged", () => {
    expect(verdict([BOOK_ASK, agent("Monday at nine?", 9), caller("Never mind, I'll call back later.", 12)]).verdict).toBe("passed");
  });

  it("a caller who only asked a question is not flagged", () => {
    expect(verdict([caller("How do I cancel an appointment?", 5), agent("Call us.", 9)]).reasons).toEqual([]);
    expect(verdict([caller("I already booked my cleaning online.", 5), agent("Great.", 9)]).reasons).toEqual([]);
  });

  describe("when the record cannot show what was done it says nothing", () => {
    it("with ordering none", () => {
      expect(verdict([BOOK_ASK, agent("Ok.", 9)], [], { ordering: "none" }).verdict).toBe("passed");
    });
    it("with a missing tool transcript", () => {
      const gap: Gap = { code: "missing_tool_transcript", detail: "Retell kept the conversation but not its tool calls.", seqs: [] };
      expect(verdict([BOOK_ASK, agent("Ok.", 9)], [], { gaps: [gap] }).verdict).toBe("passed");
    });
    it("with no policy", () => {
      expect(verdictFor(NOT_APPLICABLE, [], ev([BOOK_ASK, agent("Ok.", 9)])).reasons).toEqual([]);
    });
    it("when a tool the policy does not name was called: it may have booked", () => {
      expect(verdict([BOOK_ASK, call("x1", "create_booking_v2"), outcome("x1", true), agent("Ok.", 9)]).verdict).toBe("passed");
    });
    it("but ending the call is not a booking", () => {
      expect(verdict([BOOK_ASK, agent("Bye.", 9), call("e1", "end_call")]).reasons.map((r) => r.kind)).toEqual(["request_not_done"]);
    });
  });

  it("the experience reason rides along: both are said, the request first", () => {
    const loop: ExperienceProblem = { check: "agent_ends_call", text: "The agent said goodbye 3 times.", seqs: [3] };
    const v = verdict([BOOK_ASK, agent("Bye.", 9), agent("Bye.", 10)], [], {}, [loop]);
    expect(v.reasons.map((r) => r.kind)).toEqual(["request_not_done", "experience"]);
    expect(v.headline).toBe(REASON_LINE.request_not_done);
  });
});
