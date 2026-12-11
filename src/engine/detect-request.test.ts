// @vitest-environment node
import { describe, expect, it } from "vitest";
import { callerRequests, classifyRequests, isWithdrawal, refusalsFor, refusedKinds, refuses } from "./detect-request";
import phrasings from "./request-phrasings.json";
import { ev, type ItemSpec } from "./testing/build";

const kinds = (text: string) => classifyRequests(text).map((r) => r.kind);

describe("classifyRequests: every labeled phrasing", () => {
  it("has a label for each phrasing", () => {
    expect(phrasings.length).toBeGreaterThan(60);
  });
  it.each(phrasings.map((p) => [p.source, p.text, p.requests] as const))("%s: %s", (_source, text, requests) => {
    expect(kinds(text)).toEqual(requests);
  });
});

describe("classifyRequests", () => {
  it("quotes the whole sentence, trimmed, without its closing mark", () => {
    expect(classifyRequests("Hi there. I'd like to book a cleaning with Dr. Ozay, please. Thanks!")).toEqual([
      { kind: "book", quote: "I'd like to book a cleaning with Dr. Ozay, please", appointment: "cleaning" },
    ]);
  });

  it("reads a curly apostrophe like a straight one", () => {
    expect(kinds("I’d like to book a cleaning.")).toEqual(["book"]);
    expect(kinds("I don’t want to book.")).toEqual([]);
  });

  it("names the kind of visit when the sentence says it", () => {
    expect(classifyRequests("I'd like to book a teeth cleaning.")[0].appointment).toBe("cleaning");
    expect(classifyRequests("Can I schedule a check-up?")[0].appointment).toBe("checkup");
    expect(classifyRequests("I need to set up an x-ray.")[0].appointment).toBe("x-ray");
    expect(classifyRequests("I'd like to book an appointment.")[0].appointment).toBeUndefined();
    expect(classifyRequests("Yes, please book that one.")[0].appointment).toBeUndefined();
  });

  it("takes the visit from the booking phrase, not from a visit the caller ruled out", () => {
    expect(classifyRequests("I'd like to book an exam, not a cleaning.")[0].appointment).toBe("exam");
    expect(classifyRequests("I'd like to book an exam instead of a cleaning.")[0].appointment).toBe("exam");
  });

  it("leaves the visit out when two are named and it is unclear which is meant", () => {
    expect(classifyRequests("I'd like to book a cleaning and an exam.")[0].appointment).toBeUndefined();
  });

  it("reports each kind once per sentence", () => {
    expect(kinds("I want to book, I need to book, please book it.")).toEqual(["book"]);
  });

  it("is silent on text that is not a request", () => {
    expect(classifyRequests("")).toEqual([]);
    expect(classifyRequests("   ")).toEqual([]);
  });
});

describe("isWithdrawal", () => {
  it.each(["Never mind.", "Actually, forget it.", "I changed my mind.", "I'll call back later.", "I'll think about it.", "I don't want to do that anymore, I don't need it."])("%s", (t) => {
    expect(isWithdrawal(t)).toBe(true);
  });
  it.each(["No, I don't need anything else.", "No, I don't want anything else.", "No, that's all. Thank you. Bye.", "Yes, please book that one.", "I'd like to book a cleaning."])("not: %s", (t) => {
    expect(isWithdrawal(t)).toBe(false);
  });
});

describe("refusedKinds and refuses", () => {
  it("reads the kinds a refusal names", () => {
    expect(refusedKinds("I can't book that")).toEqual(["book"]);
    expect(refusedKinds("I'm unable to schedule you")).toEqual(["book"]);
    expect(refusedKinds("I can't cancel that")).toEqual(["cancel"]);
    expect(refusedKinds("I can't reschedule it")).toEqual(["reschedule"]);
    expect(refusedKinds("I'm not able to move your appointment")).toEqual(["reschedule"]);
    expect(refusedKinds("I'm not able to help with that")).toEqual([]);
  });
  it("a refusal that names no kind covers every kind", () => {
    expect(refuses(["I'm not able to help with that"], "cancel")).toBe(true);
    expect(refuses(["I can't book that"], "book")).toBe(true);
    expect(refuses(["I can't book that"], "cancel")).toBe(false);
    expect(refuses([], "book")).toBe(false);
  });
});

describe("callerRequests", () => {
  const caller = (text: string): ItemSpec => ({ kind: "turn", role: "caller", text, startSec: null, interrupted: null });
  const agent = (text: string): ItemSpec => ({ kind: "turn", role: "agent", text, startSec: null, interrupted: null });

  it("reads only the caller's turns and keeps each request's turn", () => {
    const e = ev([agent("Would you like me to book that?"), caller("I'd like to book a cleaning."), agent("Sure."), caller("Please cancel my Friday visit.")]);
    expect(callerRequests(e)).toEqual([
      { seq: 2, kind: "book", quote: "I'd like to book a cleaning", appointment: "cleaning" },
      { seq: 4, kind: "cancel", quote: "Please cancel my Friday visit" },
    ]);
  });

  it("reads a request that lands in the second half of an interrupted turn", () => {
    const e = ev([caller("Hi, I'd "), agent("can I help you today?"), caller("like to book a cleaning with Dr. Ozay, please. ")]);
    expect(callerRequests(e).map((r) => [r.seq, r.kind])).toEqual([[3, "book"]]);
  });

  it("drops every request that the caller withdrew afterward", () => {
    const e = ev([caller("I'd like to book a cleaning."), agent("Sure, Monday at nine?"), caller("Never mind, I'll call back later.")]);
    expect(callerRequests(e)).toEqual([]);
  });

  it("keeps a request made again after a withdrawal", () => {
    const e = ev([caller("I'd like to book a cleaning."), caller("Never mind."), caller("Actually, please book that one.")]);
    expect(callerRequests(e).map((r) => r.seq)).toEqual([3]);
  });

  it("reads a request and a withdrawal in one turn in the order they were said", () => {
    expect(callerRequests(ev([caller("I'd like to book a cleaning. Never mind, I'll call back later.")]))).toEqual([]);
    expect(callerRequests(ev([caller("Never mind. Actually, please book that one.")])).map((r) => r.kind)).toEqual(["book"]);
  });

  it("reads a request and a withdrawal in one sentence in the order they were said, in both orders", () => {
    expect(callerRequests(ev([caller("I'd like to book a cleaning, never mind.")]))).toEqual([]);
    expect(callerRequests(ev([caller("I'd like to book a cleaning; forget it.")]))).toEqual([]);
    expect(callerRequests(ev([caller("Never mind, I'd like to book a cleaning.")])).map((r) => r.kind)).toEqual(["book"]);
    // No punctuation between them.
    expect(callerRequests(ev([caller("I'd like to book a cleaning but never mind")]))).toEqual([]);
    expect(callerRequests(ev([caller("I'd like to book a cleaning and I'll call back later")]))).toEqual([]);
    expect(callerRequests(ev([caller("I'd like to book a cleaning but never mind I'd like to cancel my Friday visit")])).map((r) => r.kind)).toEqual(["cancel"]);
    expect(callerRequests(ev([caller("I'd like to book a cleaning, never mind, please book that one.")])).map((r) => r.kind)).toEqual(["book"]);
  });

  it("a withdrawal in one turn does not hide the request that follows it in the next", () => {
    const e = ev([caller("I'd like to book a cleaning."), caller("Never mind I'd like to cancel my Friday visit.")]);
    expect(callerRequests(e).map((r) => [r.seq, r.kind])).toEqual([[2, "cancel"]]);
  });

  it("side by side withdrawals act together and the kind they name can follow", () => {
    const e = ev([caller("I'd like to book a cleaning."), caller("I'd also like to cancel my Friday visit."), caller("Never mind, forget that cancellation.")]);
    expect(callerRequests(e).map((r) => r.kind)).toEqual(["book"]);
  });

  it("a withdrawal that names a kind takes back only that kind", () => {
    const e = ev([caller("I'd like to book a cleaning."), caller("I'd also like to cancel my Friday visit."), caller("Never mind, forget that cancellation.")]);
    expect(callerRequests(e).map((r) => r.kind)).toEqual(["book"]);
  });

  it("a withdrawal that names no kind takes back every request", () => {
    const e = ev([caller("I'd like to book a cleaning."), caller("I'd also like to cancel my Friday visit."), caller("Forget it.")]);
    expect(callerRequests(e)).toEqual([]);
  });

  it("an agent turn that says never mind withdraws nothing", () => {
    const e = ev([caller("I'd like to book a cleaning."), agent("Never mind that, let me check.")]);
    expect(callerRequests(e)).toHaveLength(1);
  });
});

describe("refusalsFor", () => {
  const asked = [{ seq: 4, kind: "book" as const, quote: "I'd like to book" }];
  const refusal = (seq: number, quote: string) => ({ seq, quote });
  it("counts a refusal said after the request, scoped to the kind", () => {
    expect(refusalsFor(asked, [refusal(6, "I can't book that")], "book")).toHaveLength(1);
    expect(refusalsFor(asked, [refusal(6, "I can't cancel that")], "book")).toHaveLength(0);
    expect(refusalsFor(asked, [refusal(6, "I'm not able to help with that")], "book")).toHaveLength(1);
  });
  it("ignores a refusal said before the request", () => {
    expect(refusalsFor(asked, [refusal(2, "I'm not able to help with billing")], "book")).toEqual([]);
  });
});
