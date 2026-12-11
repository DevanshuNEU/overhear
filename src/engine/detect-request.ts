// The request detector: reads what the caller asked for, one caller turn at a time. Pure, no model.
//
// It finds a caller's ask to book, cancel or reschedule an appointment, the caller-side twin of detect-speech.ts. It
// is built the same way: precision over recall. A phrasing that is a question about how things work ("How do I
// cancel?"), a negation ("I don't want to book"), a condition ("if I wanted to reschedule"), a past event ("I already
// booked") or an unsure caller ("I'm not sure I want to book") is not a request. A turn the detector does not read
// as a request is simply not one, so the worst case is a call that reads as before, never a false review.
//
// A turn can be cut in two by the agent talking over the caller, so "like to book a cleaning" with the "I'd" in an
// earlier turn is read as a request too.
import type { Evidence } from "@/report/schema";
import { splitSentences } from "./detect-speech";

export type RequestKind = "book" | "cancel" | "reschedule";

/** One request found in a sentence. appointment is the kind of visit, said for a booking only. */
export interface SentenceRequest {
  kind: RequestKind;
  quote: string;
  appointment?: string;
}

/** One request found in a caller turn of the call, with the turn it was said in. */
export interface CallerRequest extends SentenceRequest {
  seq: number;
}

// ---------- What is asked ----------

const APPT_NOUN = "(?:appointment|appt|visit|cleaning|check-?\\s?up|exam|consultation|consult|filling|crown|x-?rays?|slot|time|spot)";
// "my appointment", "it", "the cleaning": the thing a move or change is about.
const MOVE_OBJECT = `(?:it|that|this|that one|(?:my|our|the|his|her|their)(?: [\\w'-]+){0,3}? ${APPT_NOUN})`;

const ACTIONS: { kind: RequestKind; re: string }[] = [
  { kind: "book", re: "(?:book|schedule|reserve)\\b" },
  { kind: "book", re: `(?:make|get|set up|arrange|have)(?: [\\w'-]+){0,3}? ${APPT_NOUN}\\b` },
  { kind: "cancel", re: "cancel\\b" },
  { kind: "reschedule", re: "(?:re-?schedule|rebook)\\b" },
  { kind: "reschedule", re: `(?:move|change|push|switch|shift|bump|postpone) ${MOVE_OBJECT}\\b` },
];

const FILLER = "(?:(?:yes|yeah|yep|yup|ok|okay|sure|and|so|well|um|uh|hi|hello|hey|great|perfect|alright|all right|then|now|please|just|also)\\b[,.]?\\s*)";
const GO_AHEAD = "(?:go ahead and |just |also |maybe |please )*";

// What comes before the verb. Each lead ends right where the verb starts.
const LEADS = [
  // "I'd like to", "I wanted to", "I need to", "we want to", "I wanna"
  `\\b(?:i|we)(?:'d| would| really| just| also| still| do| did)* (?:like|love|want(?:ed)?|need(?:ed)?|wish|hope(?:d)?|wanna)(?: (?:you |us )?to)? ${GO_AHEAD}`,
  // "I'm calling to", "I was hoping to", "I'm looking to", "we're here to"
  `\\b(?:i|we)(?:'m|'re| am| are| was| were)? (?:just |also |really )*(?:calling|hoping|looking|trying|wanting|here) to ${GO_AHEAD}`,
  // "Can I", "Could you", "Can I please"
  `\\b(?:can|could|may|would|will|might) (?:i|we|you)(?: (?:please|maybe|possibly|just|also|still|go ahead and))* `,
  // "Yes, please book that one", "Book me for the 14th", "Go ahead and book it": the sentence opens with the verb
  `^\\s*${FILLER}*${GO_AHEAD}`,
  // "please book ..." anywhere in the sentence
  `\\bplease ${GO_AHEAD}`,
  // The first half of "I'd like to book ..." when the agent cut in: "like to book a cleaning"
  `^\\s*(?:(?:and|so|um|uh)\\s+)*like to ${GO_AHEAD}`,
];

// "I need an appointment", "I'd like a cleaning": the thing is named and the verb is left out.
const NAMED_THING = `\\b(?:i|we)(?:'d| would| really| just)* (?:like|want|need|wanna)(?: to (?:get|have|make|book))? (?:an?|another) (?:[\\w'-]+ ){0,2}?(?:appointment|appt|cleaning|check-?\\s?up|exam|consultation)\\b`;

// Words before the lead, in the same clause, that make it not a request: a question about how things work, a
// negation, a condition, or a caller who is unsure.
const NOT_A_REQUEST = /\b(?:do|does|did|should|why|how|what|where|whether|if|unless|wonder)\b|n't\b|\bnot\b|\bnever\b|\bno longer\b|\bwithout\b/i;
// A clause ends at a comma, semicolon, colon, "but" or "then": "I'm not sure, but I'd like to book" is a request.
const CLAUSE_END = /[,;:]|\bbut\b|\bthen\b/gi;

const lastClause = (before: string): string => {
  let from = 0;
  for (const m of before.matchAll(CLAUSE_END)) from = (m.index ?? 0) + m[0].length;
  return before.slice(from);
};

interface Hit {
  kind: RequestKind;
  at: number;
}

function hitsIn(sentence: string): Hit[] {
  const hits: Hit[] = [];
  const ok = (at: number): boolean => !NOT_A_REQUEST.test(lastClause(sentence.slice(0, at)));
  for (const lead of LEADS) {
    for (const action of ACTIONS) {
      for (const m of sentence.matchAll(new RegExp(`${lead}(${action.re})`, "gi"))) {
        if (ok(m.index ?? 0)) hits.push({ kind: action.kind, at: m.index ?? 0 });
      }
    }
  }
  for (const m of sentence.matchAll(new RegExp(NAMED_THING, "gi"))) if (ok(m.index ?? 0)) hits.push({ kind: "book", at: m.index ?? 0 });
  // "cancel my Friday appointment and book one for Monday": a second ask chained on a first.
  if (hits.length > 0) {
    for (const action of ACTIONS) {
      for (const m of sentence.matchAll(new RegExp(`\\b(?:and|then) (?:also )?${GO_AHEAD}(${action.re})`, "gi"))) {
        if (ok(m.index ?? 0) && hits.some((h) => h.at < (m.index ?? 0))) hits.push({ kind: action.kind, at: m.index ?? 0 });
      }
    }
  }
  return hits;
}

// The kind of visit, said as the caller said it.
const VISITS: [RegExp, string][] = [
  [/\bcleaning\b/i, "cleaning"],
  [/\bcheck-?\s?up\b/i, "checkup"],
  [/\bexam\b/i, "exam"],
  [/\bfilling\b/i, "filling"],
  [/\bcrown\b/i, "crown"],
  [/\broot canal\b/i, "root canal"],
  [/\bconsult(?:ation)?\b/i, "consultation"],
  [/\bwhitening\b/i, "whitening"],
  [/\bx-?rays?\b/i, "x-ray"],
  [/\bfollow-?\s?up\b/i, "follow-up"],
];

/**
 * The kind of visit the booking phrase is about: a visit named from the phrase on, not one the caller ruled out ("not a
 * cleaning", "instead of a cleaning"). Left out when two different visits remain, since the sentence does not say which.
 */
function visitIn(sentence: string, from: number): string | undefined {
  const named = new Set<string>();
  for (const [re, label] of VISITS) {
    for (const m of sentence.matchAll(new RegExp(re.source, "gi"))) {
      const at = m.index ?? 0;
      if (at < from) continue;
      if (/\b(?:not|instead of|rather than)\s+(?:(?:an?|the|any)\s+)?(?:[\w'-]+\s+)?$/i.test(sentence.slice(from, at))) continue;
      named.add(label);
    }
  }
  return named.size === 1 ? [...named][0] : undefined;
}

/** The requests in one caller turn: each kind once per sentence, in the order the words appear. */
export function classifyRequests(text: string): SentenceRequest[] {
  const out: SentenceRequest[] = [];
  for (const raw of splitSentences(text.replace(/[’‘]/g, "'"))) {
    const quote = raw.trim().replace(/[.!?]$/, "").trimEnd();
    if (quote === "") continue;
    const seen = new Set<RequestKind>();
    for (const hit of hitsIn(quote).sort((a, b) => a.at - b.at)) {
      if (seen.has(hit.kind)) continue;
      seen.add(hit.kind);
      const appointment = hit.kind === "book" ? visitIn(quote, hit.at) : undefined;
      out.push({ kind: hit.kind, quote, ...(appointment ? { appointment } : {}) });
    }
  }
  return out;
}

// ---------- What the agent refused ----------

/** The kinds a refusal quote names ("I can't book that" is book). Empty when it names none ("I'm not able to help with that"). */
export function refusedKinds(quote: string): RequestKind[] {
  const kinds: RequestKind[] = [];
  if (/\b(?:book|schedule)\b/i.test(quote)) kinds.push("book");
  if (/\bcancel/i.test(quote)) kinds.push("cancel");
  if (/\b(?:re-?schedule|rebook|move|change|push)\b/i.test(quote)) kinds.push("reschedule");
  return kinds;
}

/** True when one of the refusal quotes covers the kind: it names the kind, or names none and so covers them all. */
export function refuses(quotes: string[], kind: RequestKind): boolean {
  return quotes.some((q) => {
    const named = refusedKinds(q);
    return named.length === 0 || named.includes(kind);
  });
}

/**
 * The refusals that are about a kind of request: said after the caller first asked for it, and naming the kind (or none).
 * A refusal said before the ask answered something else.
 */
export function refusalsFor<R extends { seq: number; quote: string }>(asked: { seq: number; kind: RequestKind }[], refusals: R[], kind: RequestKind): R[] {
  const first = Math.min(...asked.filter((r) => r.kind === kind).map((r) => r.seq));
  return refusals.filter((r) => r.seq > first && refuses([r.quote], kind));
}

// ---------- Taking it back ----------

const WITHDRAWN =
  /\b(?:never ?mind|forget (?:it|about it|that)|scratch that|changed my mind|(?:don't|do not|no longer) (?:want|need) (?:to (?:book|schedule|cancel|reschedule|do (?:that|this))|that|it|this)|i'll (?:just )?(?:call (?:back|again)|try (?:again|back)|think about it|do it (?:myself|online)|book (?:it )?(?:online|myself))|let me think|call back later)\b/i;

/** True when the caller takes a request back: "never mind", "I'll call back later", "I changed my mind". */
export function isWithdrawal(text: string): boolean {
  return WITHDRAWN.test(text.replace(/[’‘]/g, "'"));
}

/** The requests left after a withdrawal: only the named kinds are taken back, or all of them when it names none. */
const withdraw = (found: CallerRequest[], named: RequestKind[]): CallerRequest[] => (named.length === 0 ? [] : found.filter((r) => !named.includes(r.kind)));

/**
 * What the caller asked for in a call, in the order it was said, each with the caller turn it was said in. Only caller
 * turns are read, sentence by sentence, so a request and a withdrawal in one turn count in order. A request the caller
 * took back later ("never mind") is dropped. A withdrawal that names a kind ("forget that cancellation") takes back
 * only that kind; one that names none takes back everything said before it.
 */
export function callerRequests(ev: Evidence): CallerRequest[] {
  let found: CallerRequest[] = [];
  for (const it of ev.items) {
    if (it.kind !== "turn" || it.role !== "caller") continue;
    for (const sentence of splitSentences(it.text.replace(/[’‘]/g, "'"))) {
      if (!isWithdrawal(sentence)) {
        found = [...found, ...classifyRequests(sentence).map((r) => ({ seq: it.seq, ...r }))];
        continue;
      }
      // A sentence with a withdrawal is read piece by piece, with or without punctuation between, so a request before
      // it is taken back and one after it stands ("never mind I'd like to cancel"). The split has one capture group:
      // the odd pieces are the withdrawals, the even ones the words between them.
      const pieces = sentence.split(new RegExp(`(${WITHDRAWN.source})`, "i"));
      let i = 0;
      while (i < pieces.length) {
        if (i % 2 === 0) {
          found = [...found, ...classifyRequests(pieces[i]).map((r) => ({ seq: it.seq, ...r }))];
          i++;
          continue;
        }
        // Withdrawals side by side ("never mind, forget that cancellation") act together. The kind they name may follow
        // them, unless a new request does.
        const named = refusedKinds(pieces[i]);
        let j = i + 1;
        while (j < pieces.length && (j % 2 === 1 || !/[\p{L}\p{N}]/u.test(pieces[j]))) {
          if (j % 2 === 1) named.push(...refusedKinds(pieces[j]));
          j++;
        }
        const tail = pieces[j];
        if (tail !== undefined && classifyRequests(tail).length === 0) named.push(...refusedKinds(tail));
        found = withdraw(found, named);
        i = j;
      }
    }
  }
  return found;
}
