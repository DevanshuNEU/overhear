// A read-only client for Open Dental's API. It is the only code that READS from Open Dental, and the clinic writer (src/clinic/opendental-writer.ts, the only code that writes) reads through it too.
// - GET only. There is no code path that sends anything else.
// - The base URL is fixed. It is not an option, so a stray setting can never send the key to another host.
// - The key goes only in the `Authorization: ODFHIR <developerKey>/<customerKey>` header. It is never logged, never in a
//   URL and never in an error: results carry fixed text from map.ts, never a response body or a fetch error message.
// - One request at a time, at least `minGapMs` apart (default 5000), so a customer's server is never hammered.
// - A read that could not be made (400 with no complaint about our request, 429, 504, 5xx, network, timeout) is retried
//   with backoff, then reported as could_not_read. It is never reported as absent. Only a 404 saying
//   "Appointment not found." is absent. Our own bad request (a 400 naming a parameter) is not retried.
import { isLocalMode } from "@/pull/local";
import type { ScheduleReader } from "../reader";
import type { CouldNotReadReason, DayListing, HistoryRead, ProvidersRead, ScheduleRead } from "../types";
import { isOpenDentalKeyShaped, OpenDentalKeysError, type OpenDentalKeys } from "./keys";
import { classifyResponse, couldNotRead, mapAbsent, mapAppointment, mapHistory, mapProviders, OD_TIME_FORMAT, scheduleError } from "./map";

export const OPEN_DENTAL_BASE = "https://api.opendental.com/api/v1";

const TIMEOUT_MS = 15_000;
const MIN_GAP_MS = 5000;
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 5000;
const BACKOFF_CAP_MS = 60_000;
// Open Dental pages GET /appointments with `Offset`. Its API page (https://www.opendental.com/site/apiappointments.html)
// shows Offset only in example URLs (Offset=200, Offset=400) and does not state a page size or a maximum. 100 is what
// we saw and what we were told, so it is a ceiling here, not something we rely on to find the last page: a page longer
// than this makes the listing unreadable, and the list ends only at an empty page.
const PAGE_SIZE = 100;
const MAX_PAGES = 50;
/** One patient's window of days fits one page; a third is slack. */
const PATIENT_MAX_PAGES = 3;
/** The most providers a report's ScheduleProvidersSchema holds (src/report/schema.ts). */
const MAX_PROVIDERS = 500;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const realSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Lets one request through at a time, each starting at least `minGapMs` after the one before. */
export class RequestGate {
  private nextAt: number | null = null;
  /** True when the last request through this gate was a keys check (see `check` in `run`). */
  private lastWasCheck = false;
  /** True while only keys checks have used this gate. Such a gate is the first to go when too many are held (see gateFor). */
  checkOnly = false;
  private line: Promise<void> = Promise.resolve();

  constructor(
    private minGapMs: number,
    private readonly now: () => number,
    private readonly sleep: Sleep,
  ) {}

  /** Raises the gap to at least `ms`. Never lowers it: a gate shared by several readers keeps the widest spacing any of them asked for. */
  raiseGap(ms: number): void {
    if (ms > this.minGapMs) this.minGapMs = ms;
  }

  /**
   * Runs `task` when it is this caller's turn and holds the line until it finishes, so only one request is ever in
   * flight. Rejects without running `task` if `signal` aborts first; the line then moves on.
   */
  async run<T>(task: () => Promise<T>, signal?: AbortSignal, options: { check?: boolean } = {}): Promise<T> {
    const before = this.line;
    let release!: () => void;
    this.line = new Promise<void>((r) => (release = r));
    // Wait for our turn, but stop waiting the moment the caller aborts. The slot is still released in order, once the
    // callers ahead of us are done, so the line keeps moving.
    if (signal === undefined) {
      await before;
    } else {
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error("aborted"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([before, aborted]);
      } catch (err) {
        void before.then(release);
        throw err;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    }
    try {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      // A keys check waits out the spacing of every read before it, but not that of the check before it: pasting the keys again is not
      // a read of the schedule. It still goes through the same line, so it never runs beside another request.
      if (this.nextAt !== null && !(options.check === true && this.lastWasCheck)) {
        const wait = this.nextAt - this.now();
        if (wait > 0) await this.sleep(wait, signal);
      }
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      this.nextAt = this.now() + this.minGapMs;
      this.lastWasCheck = options.check === true;
      return await task();
    } finally {
      release();
    }
  }
}

let gates = new Map<string, RequestGate>();
/** Most key pairs holding a gate at once. The oldest is dropped past this, so pairs that were tried and refused cannot pile up. */
const MAX_GATES = 8;

/**
 * The gate for a customer key. Open Dental documents one request every 5 seconds per customer key, whatever asked for it.
 * - On the clinic's own copy (local mode) there is one gate per customer key whatever the name: the schedule reader, the recheck and the
 *   keys check all queue behind each other, so there is one request in flight and the spacing holds across them.
 * - On a hosted copy there is one gate per gate name and key pair, so the demo's clinic writer keeps its own spacing.
 * The first reader to use a gate fixes its clock and sleep; its gap only ever goes up (a later reader may widen it, none narrows it).
 */
function gateIdFor(keys: OpenDentalKeys, name: string): string {
  return isLocalMode() ? `local:${keys.customerKey}` : `${name}:${keys.developerKey}/${keys.customerKey}`;
}

function gateFor(keys: OpenDentalKeys, minGapMs: number, now: () => number, sleep: Sleep, name: string, check: boolean): RequestGate {
  const id = gateIdFor(keys, name);
  let gate = gates.get(id);
  if (gate === undefined) {
    gate = new RequestGate(minGapMs, now, sleep);
    gate.checkOnly = check;
    gates.set(id, gate);
    // Past the cap, gates that only a keys check has used go first (oldest first): pasting several wrong customer keys must not push out
    // the gate of the key in use, or two readers could hold a gate each for one customer key. Only when none is left does the oldest go.
    while (gates.size > MAX_GATES) {
      const victim = [...gates].find(([key, g]) => g.checkOnly && key !== id) ?? [...gates][0];
      gates = new Map([...gates].filter(([key]) => key !== victim[0]));
    }
  } else {
    gate.raiseGap(minGapMs);
    if (!check) gate.checkOnly = false;
  }
  return gate;
}

/**
 * Forgets the gates of one key pair: under one gate name, or under every name (Disconnect). In local mode the gate is shared by every
 * name, so forgetting it by a name does nothing (the pacing must outlast a one-off check) and forgetting it without a name drops it.
 */
export function forgetGatesFor(keys: OpenDentalKeys, name?: string): void {
  if (isLocalMode() && name !== undefined) return;
  const suffix = `:${keys.developerKey}/${keys.customerKey}`;
  const shared = `local:${keys.customerKey}`;
  gates = new Map([...gates].filter(([id]) => !(id === shared || (id.endsWith(suffix) && (name === undefined || id === `${name}${suffix}`)))));
}

/** Forgets every shared gate, and with them the keys they are named by. Used when everything Overhear saved is removed. */
export function forgetAllGates(): void {
  gates = new Map();
}

/** How many gates are held. For tests. */
export function gateCountForTests(): number {
  return gates.size;
}

/** Forgets every shared gate. For tests, which use fake clocks that must not leak between them. */
export function resetGatesForTests(): void {
  gates = new Map();
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const APT_NUM = /^[1-9]\d{0,9}$/;

/** What the fixture recorder may ask for: raw rows, before any mapping. Still GET only, through the same gate and retries. */
export type RawRequest = { kind: "appointment" | "history"; aptNum: string } | { kind: "range"; start: string; end: string };
export type RawRead = { outcome: "ok"; json: unknown } | { outcome: "absent" } | { outcome: "could_not_read"; reason: CouldNotReadReason };

/** The reader plus the raw reads the fixture recorder needs. */
export type OpenDentalReader = ScheduleReader & { readRaw(request: RawRequest, signal?: AbortSignal): Promise<RawRead> };

export type OpenDentalReaderOptions = {
  keys: OpenDentalKeys;
  /** The network. Tests pass a fake; the base URL stays fixed either way. */
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: Sleep;
  minGapMs?: number;
  /**
   * Which gate to share. Readers with the same name and key share one. The default is the one every monitoring reader
   * uses. The clinic writer's own reads use another, so its spacing never changes how a monitoring reader is paced.
   */
  gateName?: string;
  /**
   * This reader is the one-off check of a pasted pair of keys. In local mode it still queues behind every other request on the customer
   * key and waits out the spacing after them, and its own gap is at least the shared 5 s so a read after it waits too.
   */
  check?: boolean;
  timeoutMs?: number;
  maxAttempts?: number;
  backoffBaseMs?: number;
};

type Answer = { ok: true; status: number; text: string } | { ok: false; reason: CouldNotReadReason } | { ok: "absent" };

type Sent = { kind: "answer"; status: number; text: string; retryAfterMs: number | null } | { kind: "dropped"; timedOut: boolean };

export function createOpenDentalReader(options: OpenDentalReaderOptions): OpenDentalReader {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? realSleep;
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? MAX_ATTEMPTS);
  const backoffBase = options.backoffBaseMs ?? BACKOFF_BASE_MS;
  // A bad key is a setup mistake, so it is a thrown config error (the one place this module throws), never a read.
  if (!isOpenDentalKeyShaped(options.keys?.developerKey) || !isOpenDentalKeyShaped(options.keys?.customerKey)) {
    throw new OpenDentalKeysError("keys_invalid", "The Open Dental keys are not usable: each must be 1 to 256 printable characters with no spaces or slashes.", "Read them with readOpenDentalKeys, or copy the developer key and the customer key again.");
  }
  const gap = options.minGapMs ?? MIN_GAP_MS;
  const gate = gateFor(options.keys, options.check === true && isLocalMode() ? Math.max(gap, MIN_GAP_MS) : gap, now, sleep, options.gateName ?? "reader", options.check === true);
  // Held in this closure only. Not a property of the reader, so nothing that prints the reader can print the key.
  const authorization = `ODFHIR ${options.keys.developerKey}/${options.keys.customerKey}`;

  /** One GET, with the timeout. Never throws. */
  async function send(pathAndQuery: string, callerSignal?: AbortSignal): Promise<Sent> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      const res = await doFetch(`${OPEN_DENTAL_BASE}${pathAndQuery}`, {
        method: "GET",
        headers: { Authorization: authorization, Accept: "application/json" },
        redirect: "manual",
        signal,
      });
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      return { kind: "answer", status: res.status, text: await res.text(), retryAfterMs };
    } catch {
      // The error text is dropped on purpose: it could name the host or a header.
      return { kind: "dropped", timedOut: timeout.aborted };
    }
  }

  /** One GET with the gate, the timeout and the retries. Returns what the answer means, never throws. */
  async function get(pathAndQuery: string, callerSignal?: AbortSignal): Promise<Answer> {
    let last: CouldNotReadReason = "network";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let sent: Sent;
      try {
        sent = await gate.run(() => send(pathAndQuery, callerSignal), callerSignal, { check: options.check === true });
      } catch {
        return { ok: false, reason: "aborted" };
      }
      if (sent.kind === "dropped") {
        if (callerSignal?.aborted) return { ok: false, reason: "aborted" };
        last = sent.timedOut ? "timeout" : "network";
        if (attempt < maxAttempts) await backoff(attempt, null, callerSignal);
        continue;
      }
      const { status, text, retryAfterMs } = sent;
      const verdict = classifyResponse(status, text);
      if (verdict.kind === "ok") return { ok: true, status, text };
      if (verdict.kind === "absent") return { ok: "absent" };
      last = verdict.reason;
      if (!verdict.retry) return { ok: false, reason: verdict.reason };
      if (attempt < maxAttempts) await backoff(attempt, retryAfterMs, callerSignal);
    }
    return { ok: false, reason: last };
  }

  async function backoff(attempt: number, retryAfterMs: number | null, signal?: AbortSignal): Promise<void> {
    const own = Math.min(backoffBase * 2 ** (attempt - 1), BACKOFF_CAP_MS);
    const wait = Math.max(own, Math.min(retryAfterMs ?? 0, BACKOFF_CAP_MS));
    try {
      await sleep(wait, signal);
    } catch {
      // Aborted while waiting: the next gate.wait sees the abort and the read ends as aborted.
    }
  }

  const fmt = `DateTimeFormatString=${encodeURIComponent(OD_TIME_FORMAT)}`;

  /**
   * Every row of GET /appointments between two days, paged. With `patNum` only that patient's rows are asked for (the
   * documented PatNum filter, Open Dental 21.4), the list also ends at a page shorter than the one before it, and at most
   * `maxPages` pages are read. Never throws.
   */
  async function pageRows(start: string, end: string, signal?: AbortSignal, opts: { patNum?: string; maxPages?: number } = {}): Promise<{ ok: true; rows: unknown[] } | { ok: false; reason: CouldNotReadReason }> {
    const rows: unknown[] = [];
    let offset = 0;
    let previous = 0;
    const filter = opts.patNum === undefined ? "" : `PatNum=${opts.patNum}&`;
    for (let page = 0; page < (opts.maxPages ?? MAX_PAGES); page++) {
      const answer = await get(`/appointments?${filter}dateStart=${start}&dateEnd=${end}&Offset=${offset}&${fmt}`, signal);
      if (answer.ok === "absent") return { ok: false, reason: "unreadable_response" };
      if (!answer.ok) return { ok: false, reason: answer.reason };
      const json = parseJson(answer.text);
      // A page longer than PAGE_SIZE breaks our idea of how paging works, so the listing cannot be trusted.
      if (!Array.isArray(json) || json.length > PAGE_SIZE) return { ok: false, reason: "unreadable_response" };
      // The list ends at an empty page, not at a short one: Open Dental's docs do not state the page size (see
      // PAGE_SIZE), so a short page is not proof that nothing follows. Offset moves by the rows received.
      if (json.length === 0) return { ok: true, rows };
      for (const row of json) rows.push(row);
      offset += json.length;
      // A patient's own list: a page shorter than the last one is the end, so a short first answer costs one more ask, not many.
      if (opts.patNum !== undefined && page > 0 && json.length < previous) return { ok: true, rows };
      previous = json.length;
    }
    return { ok: false, reason: "too_many_pages" };
  }

  return {
    source: "opendental",

    async readById(ref, signal) {
      // No leading zeros: "085" is not the appointment "85" in any form Open Dental promises to read the same way.
      if (!/^[1-9]\d{0,9}$/.test(ref)) return couldNotRead("od_bad_request", null, now());
      const answer = await get(`/appointments/${ref}?${fmt}`, signal);
      const readAtMs = now();
      if (answer.ok === "absent") return mapAbsent(ref, readAtMs);
      if (!answer.ok) return couldNotRead(answer.reason, ref, readAtMs);
      const json = parseJson(answer.text);
      const read = mapAppointment(json, readAtMs);
      // An answer about a different appointment is not an answer to this one.
      if (read.outcome === "found" && read.recordId !== ref) return couldNotRead("unreadable_response", ref, readAtMs);
      return read.outcome === "could_not_read" && read.recordId === null ? { ...read, recordId: ref } : read;
    },

    async readHistory(ref, signal): Promise<HistoryRead> {
      if (!APT_NUM.test(ref)) return { status: "could_not_read", reason: "od_bad_request" };
      const answer = await get(`/histappointments?AptNum=${ref}&${fmt}`, signal);
      // A 404 here is not a documented answer for a history: it says nothing about whether the appointment was ever made.
      if (answer.ok === "absent") return { status: "could_not_read", reason: "unexpected_status" };
      if (!answer.ok) return { status: "could_not_read", reason: answer.reason };
      const json = parseJson(answer.text);
      return json === undefined ? { status: "could_not_read", reason: "unreadable_response" } : mapHistory(json);
    },

    async listDay(date, signal): Promise<DayListing> {
      if (!DATE.test(date)) return failed("od_bad_request", now());
      const paged = await pageRows(date, date, signal);
      if (!paged.ok) return failed(paged.reason, now());
      const readAtMs = now();
      return { outcome: "listed", reads: dedupe(paged.rows.map((r) => mapAppointment(r, readAtMs))), readAtMs };
    },

    async listRange(start, end, signal, patNum): Promise<DayListing> {
      if (!DATE.test(start) || !DATE.test(end) || start > end) return failed("od_bad_request", now());
      if (patNum !== undefined && !/^[1-9]\d{0,9}$/.test(patNum)) return failed("od_bad_request", now());
      const paged = await pageRows(start, end, signal, patNum === undefined ? {} : { patNum, maxPages: PATIENT_MAX_PAGES });
      if (!paged.ok) return failed(paged.reason, now());
      const readAtMs = now();
      return { outcome: "listed", reads: dedupe(paged.rows.map((r) => mapAppointment(r, readAtMs))), readAtMs };
    },

    async readProviders(signal): Promise<ProvidersRead> {
      const fail = (reason: CouldNotReadReason): ProvidersRead => ({ outcome: "could_not_read", reason, readAtMs: now() });
      const rows: unknown[] = [];
      const seen = new Set<unknown>();
      let offset = 0;
      for (let page = 0; page < MAX_PAGES; page++) {
        const answer = await get(`/providers?Offset=${offset}`, signal);
        if (answer.ok === "absent") return fail("unreadable_response");
        if (!answer.ok) return fail(answer.reason);
        const json = parseJson(answer.text);
        if (!Array.isArray(json) || json.length > PAGE_SIZE) return fail("unreadable_response");
        if (json.length === 0) break;
        // The test database answered a plain list with no paging (checked 2026-12-11), and its page does not say it pages. A server that ignores Offset answers the same rows again,
        // so a page with no provider number not seen before ends the list.
        const fresh = json.filter((r) => !(typeof r === "object" && r !== null && "ProvNum" in r && seen.has((r as { ProvNum: unknown }).ProvNum)));
        for (const r of json) if (typeof r === "object" && r !== null && "ProvNum" in r) seen.add((r as { ProvNum: unknown }).ProvNum);
        if (fresh.length === 0) break;
        for (const r of json) rows.push(r);
        offset += json.length;
        if (page === MAX_PAGES - 1) return fail("too_many_pages");
      }
      const providers = mapProviders(rows);
      // The report's schema holds at most MAX_PROVIDERS. A longer list is not cut short (a missing provider could turn two
      // doctors who share a surname into one) and not handed on to fail the report's validation: it is unreadable.
      if (providers === null || providers.length > MAX_PROVIDERS) return fail("unreadable_response");
      return { outcome: "read", providers, readAtMs: now() };
    },

    async readRaw(request, signal): Promise<RawRead> {
      if (request.kind === "range") {
        if (!DATE.test(request.start) || !DATE.test(request.end)) return { outcome: "could_not_read", reason: "od_bad_request" };
        const paged = await pageRows(request.start, request.end, signal);
        return paged.ok ? { outcome: "ok", json: paged.rows } : { outcome: "could_not_read", reason: paged.reason };
      }
      if (!APT_NUM.test(request.aptNum)) return { outcome: "could_not_read", reason: "od_bad_request" };
      const path = request.kind === "appointment" ? `/appointments/${request.aptNum}?${fmt}` : `/histappointments?AptNum=${request.aptNum}&${fmt}`;
      const answer = await get(path, signal);
      if (answer.ok === "absent") return { outcome: "absent" };
      if (!answer.ok) return { outcome: "could_not_read", reason: answer.reason };
      const json = parseJson(answer.text);
      return json === undefined ? { outcome: "could_not_read", reason: "unreadable_response" } : { outcome: "ok", json };
    },
  } satisfies OpenDentalReader;
}

/** One read per appointment number: paging while rows change can return the same row twice. The first one wins. */
function dedupe(reads: ScheduleRead[]): ScheduleRead[] {
  const seen = new Set<string>();
  return reads.filter((r) => {
    if (r.recordId === null) return true;
    if (seen.has(r.recordId)) return false;
    seen.add(r.recordId);
    return true;
  });
}

function failed(reason: CouldNotReadReason, readAtMs: number): DayListing {
  return { outcome: "could_not_read", reason, error: scheduleError(reason), readAtMs };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Retry-After in whole seconds, as milliseconds. Anything else is ignored. */
function parseRetryAfter(value: string | null): number | null {
  return value !== null && /^\d{1,5}$/.test(value.trim()) ? Number(value) * 1000 : null;
}
