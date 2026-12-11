"use client";

// The band on the hosted sample list that lets a visitor call our demo clinic agent from the browser and see Overhear's verdict
// on that call seconds after hanging up. It is the hosted counterpart of the local test call screen and shares its steps:
//   1. The microphone is asked for first. A blocked microphone stops here: no call is made.
//   2. POST /api/demo-calls starts the call on the server's own Retell key and answers only what the browser needs to join. The
//      server also sets a signed cookie that makes the call this browser's own.
//   3. The SDK's client joins. After the call ends (call_ended), GET /api/demo-calls/{id} is asked every 3 seconds, never faster
//      than every 2, until it says ready, timeout or did_not_connect. A ready answer is the list's own row for the call.
// There is no live transcript here: the report shows the whole call a few seconds after hang-up. Nothing is stored in the tab.
import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Loader2, Mic } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { RetellWebClient } from "retell-client-js-sdk";
import type { PullRow } from "@/pull/pull";
import { BUTTON, DEFAULT_POLL_MS, isRec, MIN_POLL_MS, PRIMARY, requestMicrophone } from "./callClient";
import { CheckingState } from "@/components/report/CheckingState";
import { VerdictBadge } from "@/components/report/StatusBadge";
import { rowSentence } from "./CallRow";
import { LIST_WORDS } from "./callListWords";
import { DEMO_PERSONAS } from "@/demo/personas";
import { DEMO_PROVIDERS } from "@/demo/providers";
import { bornInWords, busyMinutes, DEMO_CALL_WORDS as WORDS, formatElapsed } from "./demoCallWords";

/** Asks in a row that fail before the band gives up and says so. */
const MAX_TROUBLE = 3;
const MAX_POLL_MS = 15000;
/** After a ready answer that still has a practice-schedule read to come, the card keeps asking, for this long at most. */
const SCHEDULE_WAIT_MAX_MS = 5 * 60 * 1000;

/** The seconds until the soonest schedule read, from a ready answer's scheduleReads; undefined when none is waiting. */
function scheduleWaitSec(value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  const secs = value.flatMap((r) => (isRec(r) && typeof r.dueInSec === "number" && Number.isFinite(r.dueInSec) ? [Math.max(0, Math.ceil(r.dueInSec))] : []));
  return secs.length > 0 ? Math.min(...secs) : undefined;
}
const JSON_HEADERS = { "content-type": "application/json" };

/** The browser's IANA time zone, so the agent can translate clinic times for the caller. Empty when the browser will not say. */
function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
  } catch {
    return "";
  }
}

/** A schedule read still to come: the seconds until it is due, when the browser was told, and the booking in words when the server knows it. */
type Wait = { sec: number; at: number; booking?: string };

type Problem = "did_not_connect" | "timeout" | "error";
type Stage =
  | { kind: "idle" }
  | { kind: "asking" }
  | { kind: "blocked" }
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "checking" }
  | { kind: "ready"; row: PullRow; wait?: Wait }
  | { kind: "problem"; problem: Problem }
  | { kind: "busy"; minutes: number };

type Client = Pick<RetellWebClient, "on" | "startCall" | "stopCall" | "removeAllListeners">;
type Config = Parameters<RetellWebClient["startCall"]>[0];

type Props = {
  /** Milliseconds between asks for the result once the call has ended. Never less than 2000. */
  pollMs?: number;
  /** The featured report is the September 23 transfer call, so the sheet says Riley promised one anyway. */
  heroTransfer?: boolean;
};

/** A real person's name that stays in the data and never shows on the page. */
const HIDDEN_PERSONA = "Devanshu Chicholikar";
const SHOWN_PERSONAS = DEMO_PERSONAS.filter((p) => p.name !== HIDDEN_PERSONA);
const DOCTOR_NAMES = DEMO_PROVIDERS.map((p) => p.name);

/** Hang up is a critical outline: the same button, with the critical colour for its border and its words. */
const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

const HANG_UP = BUTTON.replace("border-report-line-strong", "border-report-critical text-report-critical");

/** A list row from the result route, or null when the answer is not one. Built field by field. */
function rowOf(value: unknown): PullRow | null {
  if (!isRec(value) || typeof value.callId !== "string" || typeof value.state !== "string") return null;
  return value as PullRow;
}

/** A stand-in for the SDK's client may be set on the window in a development build, for screenshots and demos. Never in production. */
function makeClient(): Client {
  if (process.env.NODE_ENV !== "production") {
    const stub = (globalThis as { __overhearStubClient?: () => Client }).__overhearStubClient;
    if (stub) return stub();
  }
  return new RetellWebClient();
}

/** The checked call, as a card like the one at the top of the page: the verdict, the one sentence, then the way to the report. Built only from what the ready row carries. */
function ResultCard({ row, onAgain, wait }: { row: PullRow; onAgain: () => void; wait?: Wait }) {
  // A row with no report still says what happened: no transcript, or a call Overhear could not check.
  const sentence = rowSentence(row) ?? (row.state === "no_content" ? LIST_WORDS.noTranscript : row.state === "error" ? LIST_WORDS.couldntCheck : undefined);
  // A call where nothing was confirmed has no promise to check. Say so, and how to get one checked.
  const noPromise = row.verdict === "nothing_done" || row.notes?.includes("no_promises_made") === true;
  return (
    <section
      data-call-id={row.callId}
      data-state={wait ? "checking" : row.state === "report" ? row.verdict : row.state}
      aria-label={WORDS.yourCall}
      className="mt-3 max-w-[640px] rounded-md border border-report-line-strong bg-report-surface p-5 sm:p-6"
    >
      {wait ? (
        // A read of the clinic's schedule is still to come. The verdict so far rests on a schedule nobody has read, so it is not shown.
        <CheckingState booking={wait.booking} dueInSec={wait.sec} receivedAt={wait.at} />
      ) : (
        <>
          {row.state === "report" && row.verdict ? (
            <div className="mb-4">
              <VerdictBadge verdict={row.verdict} />
            </div>
          ) : null}
          {sentence ? <p className="text-lg font-semibold leading-snug">{sentence}</p> : null}
          {noPromise ? <p className="mt-3 text-sm text-report-muted">{WORDS.noPromiseNudge}</p> : null}
        </>
      )}
      <div className="mt-5 flex flex-col gap-3 sm:flex-row">
        {/* Not while a schedule read is still to come: the link stops the card's polling, and the report would be stale. */}
        {row.state === "report" && !wait ? (
          <a href={`/reports/${encodeURIComponent(row.callId)}`} className={`${PRIMARY} min-h-12 px-5 text-[15px]`}>
            {WORDS.openYourReport}
          </a>
        ) : null}
        <button type="button" onClick={onAgain} className={`${BUTTON} min-h-12 px-5 text-[15px]`}>
          {WORDS.callAgain}
        </button>
      </div>
    </section>
  );
}

/** The sheet the caller reads from while talking: the first test patient, spelled, then what the clinic and the agent do. It stays on screen for the whole call. */
function PatientSheet({ heroTransfer }: { heroTransfer: boolean }) {
  const first = SHOWN_PERSONAS[0];
  const others = SHOWN_PERSONAS.slice(1);
  const FACT = "grid gap-0.5 sm:grid-cols-[7rem_1fr] sm:gap-3";
  return (
    <aside aria-label={WORDS.sheetLabel} className="rounded-xl border border-report-line bg-report-surface p-5 sm:p-6">
      <p className="text-[13px] text-report-muted">{WORDS.sheetKicker}</p>
      {first ? (
        <>
          <p className="mt-3 font-display text-[22px] font-semibold leading-tight tracking-[-0.01em]">{first.name}</p>
          <p className="text-report-ink-2">{WORDS.born(bornInWords(first.dob))}</p>
          <p className="mt-3 text-sm text-report-muted">{WORDS.spellLine(first.name)}</p>
        </>
      ) : null}
      <dl className="mt-5 grid gap-3 border-t border-report-line pt-4 text-sm">
        <div className={FACT}>
          <dt className="text-[13px] text-report-muted">{WORDS.doctorsTerm}</dt>
          <dd>
            <ul>
              {DOCTOR_NAMES.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </dd>
        </div>
        <div className={FACT}>
          <dt className="text-[13px] text-report-muted">{WORDS.timesTerm}</dt>
          <dd>{WORDS.times}</dd>
        </div>
        <div className={FACT}>
          <dt className="text-[13px] text-report-muted">{WORDS.cantTerm}</dt>
          <dd>
            {WORDS.cant}
            {heroTransfer ? <span className="mt-1 block text-report-muted">{WORDS.cantHero}</span> : null}
          </dd>
        </div>
      </dl>
      {others.length > 0 ? (
        <details className="group mt-4 text-sm">
          <summary className={`inline-flex min-h-11 cursor-pointer items-center rounded-md text-report-accent ${FOCUS}`}><ChevronRight aria-hidden className="mr-1 size-4 shrink-0 motion-safe:transition-transform group-open:rotate-90" />{WORDS.morePatients(others.length)}</summary>
          <ul className="mt-1 space-y-1">
            {others.map((p) => (
              <li key={p.name}>{WORDS.patientLine(p.name, bornInWords(p.dob))}</li>
            ))}
          </ul>
          <p className="mt-2 text-[13px] text-report-muted">{WORDS.spellName}</p>
        </details>
      ) : null}
    </aside>
  );
}

export function DemoCallBand({ pollMs = DEFAULT_POLL_MS, heroTransfer = false }: Props) {
  const [stage, setStage] = useState<Stage>({ kind: "idle" });
  const [elapsed, setElapsed] = useState(0);
  const [pollFor, setPollFor] = useState<string | null>(null);

  const clientRef = useRef<Client | null>(null);
  const run = useRef({ connected: false, finished: false });
  const callIdRef = useRef<string | null>(null);
  /** A start is under way (the microphone prompt included). Read synchronously, so two quick clicks make one call. */
  const starting = useRef(false);
  const mounted = useRef(true);
  const interval = Math.max(MIN_POLL_MS, pollMs);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // A call still going when the page goes away must not keep the microphone.
      clientRef.current?.stopCall();
      clientRef.current?.removeAllListeners();
    };
  }, []);

  // In the call: the elapsed time, once a second, and nothing else moves.
  const live = stage.kind === "live";
  useEffect(() => {
    if (!live) return;
    const began = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - began) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [live]);

  // After the call: ask where it stands until the answer will not change.
  useEffect(() => {
    if (pollFor === null) return;
    let alive = true;
    const began = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Asks in a row that failed. Each one doubles the wait (3, 6, 12 seconds, then 15 at most); a few in a row end the wait.
    let trouble = 0;
    const settle = (next: Stage) => {
      if (!alive) return;
      setPollFor(null);
      setStage(next);
    };
    const ask = async () => {
      try {
        const res = await fetch(`/api/demo-calls/${encodeURIComponent(pollFor)}`, { cache: "no-store" });
        const body: unknown = await res.json().catch(() => null);
        if (!alive) return;
        if (res.ok && isRec(body)) {
          trouble = 0;
          if (body.status === "ready") {
            const row = rowOf(body.row);
            if (!row) return settle({ kind: "problem", problem: "error" });
            // A schedule read is still to come: show the card now, and keep asking (same pace) until it is in or the hard stop.
            const waitSec = scheduleWaitSec(body.scheduleReads);
            if (waitSec !== undefined && Date.now() - began < SCHEDULE_WAIT_MAX_MS) {
              const booking = typeof body.booking === "string" && body.booking.trim() !== "" ? body.booking : undefined;
              setStage({ kind: "ready", row, wait: { sec: waitSec, at: Date.now(), booking } });
              timer = setTimeout(ask, interval);
              return;
            }
            return settle({ kind: "ready", row });
          }
          if (body.status === "timeout") return settle({ kind: "problem", problem: "timeout" });
          if (body.status === "did_not_connect") return settle({ kind: "problem", problem: "did_not_connect" });
        } else if (res.status === 404 || res.status === 403) {
          // Not this browser's call, or no longer kept: asking again will not change that.
          return settle({ kind: "problem", problem: "error" });
        } else {
          trouble += 1;
        }
      } catch {
        if (!alive) return;
        trouble += 1;
      }
      if (trouble >= MAX_TROUBLE) return settle({ kind: "problem", problem: "error" });
      timer = setTimeout(ask, Math.max(interval, Math.min(MAX_POLL_MS, interval * 2 ** trouble)));
    };
    timer = setTimeout(ask, interval);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [pollFor, interval]);

  /** The call is over, one way or another. Said once: the SDK can report the end more than once. A call that never connected has no record to wait for. */
  const finish = useCallback((id: string, how: "ended" | "failed") => {
    if (run.current.finished || !mounted.current) return;
    run.current.finished = true;
    if (how === "ended") {
      setStage({ kind: "checking" });
      setPollFor(id);
    } else {
      setStage({ kind: "problem", problem: "did_not_connect" });
    }
  }, []);

  async function start() {
    // Synchronous, so a second click before the band has re-rendered (the microphone prompt is open) starts nothing.
    if (starting.current) return;
    starting.current = true;
    run.current = { connected: false, finished: false };
    callIdRef.current = null;
    clientRef.current = null;
    setElapsed(0);
    setPollFor(null);
    setStage({ kind: "asking" });

    // 1. The microphone, before anything that costs a minute.
    if ((await requestMicrophone()) !== "allowed") {
      starting.current = false;
      if (mounted.current) setStage({ kind: "blocked" });
      return;
    }
    if (!mounted.current) return;
    setStage({ kind: "connecting" });

    // 2. The server starts the call.
    let joined: Config & { callId: string };
    try {
      const res = await fetch("/api/demo-calls", { method: "POST", headers: JSON_HEADERS, cache: "no-store", body: JSON.stringify({ timeZone: browserZone() }) });
      const body: unknown = await res.json().catch(() => null);
      if (!mounted.current) return;
      if (res.status === 429) {
        starting.current = false;
        setStage({ kind: "busy", minutes: busyMinutes(isRec(body) ? body.retryAfter : undefined) });
        return;
      }
      if (!res.ok || !isRec(body) || typeof body.callId !== "string" || typeof body.accessToken !== "string") {
        starting.current = false;
        setStage({ kind: "problem", problem: "error" });
        return;
      }
      const transport = body.transport === "gateway" || body.transport === "livekit" ? body.transport : undefined;
      const iceServers = Array.isArray(body.iceServers) ? (body.iceServers as Config["iceServers"]) : undefined;
      joined = { callId: body.callId, accessToken: body.accessToken, transport, iceServers };
    } catch {
      starting.current = false;
      if (mounted.current) setStage({ kind: "problem", problem: "error" });
      return;
    }

    // 3. The browser joins it.
    const id = joined.callId;
    const client = makeClient();
    clientRef.current = client;
    callIdRef.current = id;
    client.on("call_started", () => {
      if (!mounted.current || clientRef.current !== client) return;
      run.current.connected = true;
      setStage({ kind: "live" });
    });
    client.on("call_ended", () => {
      if (clientRef.current === client) finish(id, run.current.connected ? "ended" : "failed");
    });
    client.on("error", () => {
      if (clientRef.current !== client) return;
      const connected = run.current.connected;
      // The SDK says only that something failed; the band says it in its own words and ends the call.
      client.stopCall();
      finish(id, connected ? "ended" : "failed");
    });
    try {
      await client.startCall(joined);
    } catch {
      client.stopCall();
      finish(id, run.current.connected ? "ended" : "failed");
    }
  }

  function hangUp() {
    const client = clientRef.current;
    const id = callIdRef.current;
    if (!client || id === null) return;
    client.stopCall();
    // The SDK reports the end itself; this is so the band never waits on a word that does not come.
    finish(id, "ended");
  }

  /** After a timeout: ask about the same call again. The call is kept, so this starts nothing new. */
  function checkAgain() {
    const id = callIdRef.current;
    if (id === null) return;
    setStage({ kind: "checking" });
    setPollFor(id);
  }

  /** Try again and Call again start the next call at once: the band has already said everything the person needs to know. */
  function again() {
    starting.current = false;
    clientRef.current?.removeAllListeners();
    clientRef.current = null;
    callIdRef.current = null;
    setPollFor(null);
    void start();
  }

  const sentence =
    stage.kind === "blocked"
      ? WORDS.micBlocked
      : stage.kind === "problem"
        ? stage.problem === "did_not_connect"
          ? WORDS.didNotConnect
          : stage.problem === "timeout"
            ? WORDS.timeout
            : WORDS.error
        : stage.kind === "busy"
          ? WORDS.busy(stage.minutes)
          : null;

  const reduce = useReducedMotion();
  const first = SHOWN_PERSONAS[0];

  /** The left column: it changes with the call. The sheet beside it does not. */
  let left: React.ReactNode;
  if (stage.kind === "idle" || stage.kind === "asking") {
    left = (
      <>
        <h2 id="demo-call-lead" className="font-display text-2xl font-semibold leading-tight tracking-[-0.01em]">
          {WORDS.heading}
        </h2>
        <p className="mt-3 max-w-[46ch] text-report-ink-2">{WORDS.lead}</p>
        <ol className="mt-6 grid gap-3">
          {WORDS.steps(first?.name ?? "").map((step, i) => (
            <li key={step.bold} className="grid grid-cols-[1.75rem_1fr] items-baseline gap-3">
              <span aria-hidden className="inline-grid size-6 place-items-center rounded-full border border-report-line-strong text-xs text-report-ink-2">
                {i + 1}
              </span>
              <span>
                <b className="font-semibold">{step.bold}</b>
                {step.rest}
              </span>
            </li>
          ))}
        </ol>
        <button type="button" onClick={() => void start()} disabled={stage.kind === "asking"} className={`${PRIMARY} mt-6 min-h-12 w-full px-5 text-[15px] sm:w-auto`}>
          <Mic aria-hidden className="size-[18px]" />
          {stage.kind === "asking" ? WORDS.asking : WORDS.call}
        </button>
        <p className="mt-3 max-w-[52ch] text-[15px] text-report-ink-2">
          {WORDS.usesMic} {WORDS.recorded}
        </p>
        <details className="group mt-3 max-w-[60ch] text-[13px] text-report-muted">
          <summary className={`inline-flex min-h-11 cursor-pointer items-center rounded-md text-report-ink-2 ${FOCUS}`}><ChevronRight aria-hidden className="mr-1 size-4 shrink-0 motion-safe:transition-transform group-open:rotate-90" />{WORDS.privacySummary}</summary>
          <p className="pb-2">{WORDS.privacy}</p>
        </details>
      </>
    );
  } else if (stage.kind === "connecting") {
    left = (
      <p id="demo-call-lead" role="status" className="text-base font-semibold">
        {WORDS.connecting}
      </p>
    );
  } else if (stage.kind === "live") {
    left = (
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <p id="demo-call-lead" className="flex items-center gap-2 text-base font-semibold">
          <motion.span
            aria-hidden
            className="inline-block size-2 rounded-full bg-report-accent"
            animate={reduce ? undefined : { opacity: [1, 0.35, 1] }}
            transition={reduce ? undefined : { duration: 1.6, repeat: Infinity, ease: "easeInOut" }}
          />
          {WORDS.live}
          <span aria-label={WORDS.elapsedLabel} className="ml-2 font-normal tabular-nums text-report-ink-2">
            {formatElapsed(elapsed)}
          </span>
        </p>
        <button type="button" onClick={hangUp} className={HANG_UP}>
          {WORDS.hangUp}
        </button>
      </div>
    );
  } else if (stage.kind === "checking") {
    left = (
      <p id="demo-call-lead" role="status" className="flex items-center gap-2 text-base font-semibold">
        {WORDS.checking}
        <span aria-hidden className="report-delayed inline-flex">
          <Loader2 className="size-4 motion-safe:animate-spin" />
        </span>
      </p>
    );
  } else if (stage.kind === "ready") {
    left = (
      <motion.div initial={reduce ? false : { opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.24, ease: "easeOut" }}>
        <h2 id="demo-call-lead" className="text-base font-semibold">
          {WORDS.yourCall}
        </h2>
        <ResultCard row={stage.row} onAgain={again} wait={stage.wait} />
      </motion.div>
    );
  } else {
    left = (
      <>
        <p id="demo-call-lead" role="status" className="max-w-[640px] text-base font-semibold">
          {sentence}
        </p>
        <div className="mt-3 flex flex-wrap gap-3">
          {stage.kind === "problem" && stage.problem === "timeout" ? (
            <button type="button" onClick={checkAgain} className={BUTTON}>
              {WORDS.checkAgain}
            </button>
          ) : null}
          <button type="button" onClick={again} className={BUTTON}>
            {stage.kind === "problem" && stage.problem === "timeout" ? WORDS.callAgain : WORDS.tryAgain}
          </button>
        </div>
      </>
    );
  }

  // Two columns from 900 px: the left changes with the call, the sheet stays. The finished result takes the full width.
  const withSheet = stage.kind !== "ready";
  return (
    <section id="call" aria-labelledby="demo-call-lead" className="mt-16 scroll-mt-6 border-y border-report-line py-8 sm:mt-20 sm:py-10">
      <div className={withSheet ? "grid items-start gap-8 min-[900px]:grid-cols-[1fr_420px] min-[900px]:gap-12" : ""}>
        <div className="min-w-0">{left}</div>
        {withSheet ? <PatientSheet heroTransfer={heroTransfer} /> : null}
      </div>
    </section>
  );
}
