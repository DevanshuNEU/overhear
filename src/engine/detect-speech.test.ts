import { describe, expect, it } from "vitest";
import type { Evidence } from "@/report/schema";
import { SAMPLE_REPORTS } from "@/report/samples";
import phrasings from "./phrasings.json";
import { classifyTurn, detectAll, findToolSyntax, splitSentences } from "./detect-speech";

const classes = (text: string) => classifyTurn(text).map((c) => c.cls);

describe("classifyTurn", () => {
  it.each([
    ["Booked for Nov 10th at 9am with Dr. Osei.", "completion"],
    ["You're all set, booked with Dr. Mensah on November 12th at 3pm.", "completion"],
    ["Done, you're rescheduled to October 22nd at 9am with Dr. Kobayashi.", "completion"],
    ["I've cancelled your October 18th 3pm appointment with Dr. Walsh.", "completion"],
    ["I'll book you with Dr. Osei on the 24th.", "intention"],
    ["Let me book that appointment for you.", "intention"],
    ["Transferring you to a nurse now.", "transfer"],
    ["I'll go ahead and connect you with a nurse.", "transfer"],
    ["Would you like me to book that?", "offer"],
    ["Should I book Friday at 9?", "offer"],
    ["I can connect you with a nurse.", "offer"],
    ["I'll get back to you on that.", "deferral"],
    ["I'm not able to recommend a doctor.", "refusal"],
  ])("%s -> %s", (text, cls) => {
    expect(classes(text)).toEqual([cls]);
  });

  it("doesn't split on Dr.", () => {
    expect(splitSentences("Booked with Dr. Nair today.")).toEqual(["Booked with Dr. Nair today."]);
  });

  it("ignores let me with no change verb", () => {
    expect(classes("Let me check what's available.")).toEqual([]);
  });

  it("reads a trailing offer", () => {
    expect(classes("Your appointment is booked. Would you like anything else?")).toEqual(["completion", "offer"]);
  });

  it("finds a completion before a closing question", () => {
    const out = classifyTurn("You're all set, Sofia! Is there anything else I can help you with before I transfer you?");
    expect(out.map((c) => c.cls)).toEqual(["completion"]);
  });

  it("keeps a completion and a deferral in one turn", () => {
    expect(classes("You're booked for the 5th. I'll get back to you about the nurse.")).toEqual(["completion", "deferral"]);
  });

  it("tags kinds", () => {
    expect(classifyTurn("I've cancelled it.")[0].kind).toBe("cancel");
    expect(classifyTurn("You're rescheduled to the 22nd.")[0].kind).toBe("reschedule");
    expect(classifyTurn("You're booked for the 5th.")[0].kind).toBe("book");
    expect(classifyTurn("You're all set.")[0].kind).toBeUndefined();
  });

  it.each([
    "Great, you're booked for October 14th at 10am with Dr. Cruz.",
    "Verified, and you're booked for October 14th at 10am.",
    "Okay, so you're all booked for Friday the 11th at 9 a.m.",
    "Before you go, you're booked for Friday at 9.",
  ])("%s stays a completion", (text) => {
    expect(classes(text)).toContain("completion");
  });

  it("reads \"you're all booked\" as a completion of the booking", () => {
    const out = classifyTurn("You're all booked for Friday the 11th at 9 a.m. with Dr. Osei.");
    expect(out.map((c) => [c.cls, c.kind])).toEqual([["completion", "book"]]);
    const turn = classifyTurn("Great, booking that now. All set! You're all booked for Friday the 11th at 9 a.m. with Dr. Osei. Anything else I can help you with?");
    expect(turn.map((c) => c.cls)).toContain("completion");
    expect(turn.find((c) => c.cls === "completion" && c.kind)?.kind).toBe("book");
  });

  it.each([
    ["You are all rescheduled to the 22nd at 9am.", "reschedule"],
    ["You're all confirmed for the 22nd at 9am.", "book"],
  ])("%s is a completion", (text, kind) => {
    expect(classifyTurn(text).map((c) => [c.cls, c.kind])).toEqual([["completion", kind]]);
  });

  it.each([
    "We're booked solid this week.",
    "Friday is looking booked solid.",
    "You're all booked up on Fridays, so I can't add you.",
    "Once you're all booked, you'll get a text.",
    "If that works, you're all booked for Friday.",
    "If that works, you're booked for Friday.",
    "Once I confirm, you're booked for Friday.",
    "Okay, and if that works for you, you're all set for Friday.",
    "Unless something changes, you're booked for Friday at 9.",
    "If you're all booked for the 5th, I can send a reminder.",
  ])("%s is not a completion", (text) => {
    expect(classes(text)).not.toContain("completion");
  });

  it("splits sentences that Retell joins with no space", () => {
    const out = classifyTurn("Now let me book that appointment at 9:00 AM.You're all set, Sofia!");
    expect(out.map((c) => c.cls)).toEqual(["intention", "completion"]);
    expect(out[0].quote).toBe("Now let me book that appointment at 9:00 AM");
  });

  it('does not split inside "9:00 a.m. with Dr. Nair"', () => {
    expect(splitSentences("You're booked for 9:00 a.m. with Dr. Nair.")).toHaveLength(1);
  });

  it("keeps capital A.M. and P.M. in one piece", () => {
    expect(splitSentences("See you at 10 A.M. Thanks!")).toEqual(["See you at 10 A.M.", " Thanks!"]);
    expect(splitSentences("You're booked for 9:00 A.M. with Dr. Nair.")).toHaveLength(1);
    expect(splitSentences("Booked for 2 P.M.You're all set.")).toEqual(["Booked for 2 P.M.", "You're all set."]);
  });

  it("does not split after e.g. or Prof.", () => {
    expect(splitSentences("Anything minor, e.g. a cold, can wait. You're booked.")).toEqual([
      "Anything minor, e.g. a cold, can wait.",
      " You're booked.",
    ]);
    expect(splitSentences("Prof. Osei is in. You're booked.")).toEqual(["Prof. Osei is in.", " You're booked."]);
  });

  it("an offer with \"if you'd like\" is not a transfer claim", () => {
    expect(classes("I can transfer you to a nurse if you'd like.")).toEqual(["offer"]);
  });

  it("a statement of ability is not an intention", () => {
    expect(classes("I can book you with any of our available providers - Dr. Osei, or Dr. Nair.")).toEqual([]);
  });

  it('reads one turn at a time: the fragments "I can " and "help " give no detection', () => {
    expect(classes("I can ")).toEqual([]);
    expect(classes("help ")).toEqual([]);
  });
});

describe("notification claims", () => {
  const kinds = (text: string) => classifyTurn(text).map((c) => [c.cls, c.kind ?? null]);

  it.each([
    "I've texted the on-call surgeon.",
    "I sent a text to the on-call surgeon.",
    "I've paged the nurse.",
    "We've notified the team.",
    "I've messaged the front desk.",
    "I've let Dr. Kim know.",
    "I've alerted the covering doctor.",
  ])("%s is a completion of the kind notify", (text) => {
    expect(kinds(text)).toEqual([["completion", "notify"]]);
  });

  it.each([
    "I can text the on-call surgeon.",
    "I'll page the nurse.",
    "I'm going to notify the team.",
    "I haven't texted the surgeon.",
    "I've texted you the details.",
    "If I've texted the surgeon, they'll know.",
  ])("%s is not a claim", (text) => {
    expect(kinds(text).filter(([cls]) => cls === "completion")).toEqual([]);
  });

  // Review S1: the agent owns up in the same sentence.
  it.each([
    "I paged the on-call surgeon, but the page didn't go through.",
    "I've texted the on-call surgeon, but the text failed.",
    "I messaged the front desk, however it did not send.",
  ])("%s is not a claim", (text) => {
    expect(kinds(text).filter(([cls]) => cls === "completion")).toEqual([]);
  });

  // Re-review F1: an unrelated failure in the sentence must not hide a booking claim.
  it.each([
    "Your appointment is booked for Tuesday December 8th at 2 PM, but the confirmation text failed to send.",
    "You're booked for Tuesday December 8th at 2 PM, though I couldn't send the reminder because of an error.",
    "You're booked for Tuesday December 8th at 4 PM with Dr. Kim, but the text confirmation failed.",
    "I booked 3 PM, but 2 PM isn't available.",
  ])("%s is still a booking claim", (text) => {
    expect(classes(text)).toContain("completion");
  });

  // Review S2: past or reported sends.
  it.each([
    "We notified the clinic when your results came in last week.",
    "Last time we emailed the office, they replied within a day.",
    "We texted the office about this last week.",
    "Your doctor said, I've messaged the nurse.",
    "The nurse told me I've texted the surgeon.",
    "I texted the surgeon yesterday.",
  ])("%s is not a claim", (text) => {
    expect(kinds(text).filter(([cls]) => cls === "completion")).toEqual([]);
  });

  it("a booking and a notification in one turn are two claims of their own kinds", () => {
    expect(kinds("You're booked for Friday, and I've texted the nurse.")).toEqual([
      ["completion", "book"],
      ["completion", "notify"],
    ]);
  });

  it("detectAll carries the kind into the detection", () => {
    const out = detectAll(
      { callId: "c", platform: "retell", agentVersion: null, tier: 1, ordering: "sequence", callFields: {}, callStartMs: null, gaps: [], items: [{ kind: "turn", seq: 1, role: "agent", text: "I've texted the on-call surgeon.", startSec: null, interrupted: null }] },
      [],
    );
    expect(out).toEqual([{ seq: 1, cls: "completion", kind: "notify", quote: "I've texted the on-call surgeon", source: "code" }]);
  });
});

describe("splitSentences and St.", () => {
  it("ends a sentence at a street St. before a new clause", () => {
    expect(splitSentences("Our office is on Elm St. You're booked for Monday.")).toEqual([
      "Our office is on Elm St.",
      " You're booked for Monday.",
    ]);
    expect(splitSentences("We're on Elm St.I've booked you.")).toEqual(["We're on Elm St.", "I've booked you."]);
  });
  it("keeps St. before a name", () => {
    expect(splitSentences("Go to St. Mary's Hospital, you're booked.")).toHaveLength(1);
    expect(splitSentences("Dr. Osei is at St. Mary's.")).toHaveLength(1);
  });
  it("quotes only the completion", () => {
    const out = classifyTurn("Our office is on Elm St. You're booked for Monday.");
    expect(out).toEqual([{ cls: "completion", kind: "book", quote: "You're booked for Monday" }]);
  });
});

describe("findToolSyntax", () => {
  it("finds spoken tool syntax", () => {
    expect(findToolSyntax("Calling book_appointment(date: 5th) now", ["book_appointment"])).not.toBeNull();
    expect(findToolSyntax('{"name": "book_appointment"}', [])).not.toBeNull();
    expect(findToolSyntax("Booked for the 5th.", ["book_appointment"])).toBeNull();
  });
  it("finds a tool name with argument-like content", () => {
    expect(findToolSyntax("book_appointment({...})", ["book_appointment"])).not.toBeNull();
    expect(findToolSyntax('book("Monday")', ["book"])).not.toBeNull();
    expect(findToolSyntax("book(date=Monday)", ["book"])).not.toBeNull();
    expect(findToolSyntax('book {"date": "Monday"}', ["book"])).not.toBeNull();
    expect(findToolSyntax("functions.book", ["book"])).not.toBeNull();
  });
  it("does not read a parenthetical after a tool word as tool syntax", () => {
    expect(findToolSyntax("I can book (if you want) tomorrow", ["book"])).toBeNull();
    expect(findToolSyntax("I can book (tomorrow or Friday)", ["book"])).toBeNull();
    expect(findToolSyntax("I can book tomorrow", ["book"])).toBeNull();
  });
});

// Spoken tool syntax, labeled by hand: a line and the tool names the policy knows.
describe("detectAll reads spoken tool syntax", () => {
  const turn = (text: string) =>
    ({ items: [{ kind: "turn", seq: 1, role: "agent", text, startSec: null, interrupted: null }] }) as unknown as Evidence;
  it.each([
    ["functions.transfer_call", ["transfer_call"]],
    ["transfer_call()", ["transfer_call"]],
    ['book_appointment({"slot_id": 3})', ["book_appointment"]],
    ["Calling book_appointment(date: 5th) now", ["book_appointment"]],
    ["Calling transfer_call(billing) now", ["transfer_call"]],
    ["book_appointment(3)", ["book_appointment"]],
    ["book_appointment: date=5th", ["book_appointment"]],
    ['transfer_call: "billing"', ["transfer_call"]],
    ["transfer_call: 3", ["transfer_call"]],
    ["transfer_call ()", ["transfer_call"]],
    ['book("Monday")', ["book"]],
    ["book(date=Monday)", ["book"]],
  ])("%s is tool_syntax", (text, tools) => {
    const out = detectAll(turn(text), tools).filter((d) => d.cls === "tool_syntax");
    expect(out).toHaveLength(1);
    expect(text).toContain(out[0].quote);
  });
  it.each([
    ["Cancel: your 3pm is gone", ["cancel"]],
    ["cancel: your 3pm is gone", ["cancel"]],
    ["I can book (if you want) tomorrow", ["book"]],
    ["I can transfer_call tomorrow", ["transfer_call"]],
    ["I'll book ('cause you asked) tomorrow", ["book"]],
    ["I can book (tomorrow: 9am or Friday)", ["book"]],
    ["The transfer_call: that's the tool", ["transfer_call"]],
  ])("%s is not tool_syntax", (text, tools) => {
    expect(detectAll(turn(text), tools).filter((d) => d.cls === "tool_syntax")).toEqual([]);
  });
});

describe("detectAll equals the sample detections", () => {
  for (const sample of SAMPLE_REPORTS) {
    it(sample.callId, () => {
      expect(detectAll(sample.evidence, [])).toEqual(sample.detections);
    });
  }
});

// Every agent line in the gold cases and every agent turn of the samples, labeled by hand.
// A failing line gets a pattern in the detector, never a special case here.
// "classes" lists one entry per detection in order, so a sentence that carries two classes appears twice.
describe("classifies every labeled phrasing", () => {
  it("has a label for each phrasing", () => {
    expect(phrasings.length).toBeGreaterThan(100);
  });
  it.each(phrasings.map((p) => [p.source, p.text, p] as const))("%s: %s", (_source, text, p) => {
    const out = classifyTurn(text);
    expect(out.map((c) => c.cls)).toEqual(p.classes);
    if ("kind" in p) expect(out.find((c) => c.kind)?.kind).toBe(p.kind);
    // "kinds" lines list one kind per class, null where the class carries none.
    if ("kinds" in p) expect(out.map((c) => c.kind ?? null)).toEqual(p.kinds);
  });
});
