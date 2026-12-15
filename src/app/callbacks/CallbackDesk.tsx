"use client";
// The "Patients to call back" list with its row actions. Server renders the full list; this keeps what the front desk did as a
// list of events (src/callbacks/desk.ts), stored by mode (src/callbacks/client-store.ts): sessionStorage on the hosted copy,
// the local API on a copy on the clinic's computer. Indigo is only on "I'll call" and on "You're calling". Native buttons, and
// the tab order follows the reading order of the row.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { deskStorageFor, type DeskStorage, type DeskStorageMode } from "@/callbacks/client-store";
import { deskRow, deskState, type DeskEvent, type DeskEventType } from "@/callbacks/desk";
import { POLL_EVERY_MS, POLL_WINDOW_MS } from "@/callbacks/recheck";
import { recheckOverHttp, type RecheckFn } from "@/callbacks/recheck-client";
import { clockWords, DESK_WORDS } from "@/callbacks/desk-words";
import { isPromiseKind } from "@/callbacks/rows";
import { applyDesk, PAGE_WORDS, type CallbackView, type ClosedRow } from "@/callbacks/view";
import type { NavView } from "../ProductNav";
import { CallbackScreen, type RowInfo } from "./CallbackScreen";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";
const BUTTON = `inline-flex h-11 items-center justify-center rounded-md border px-4 text-sm font-semibold md:h-9 ${FOCUS}`;
const PRIMARY = `${BUTTON} border-report-accent bg-report-accent text-white hover:bg-[#3730a3]`;
const OUTCOME = `${BUTTON} justify-start border-report-line-strong bg-report-surface text-report-ink hover:bg-report-calm-mark`;
const QUIET = `inline-flex min-h-11 items-center rounded-sm text-left text-[13px] text-report-ink-2 underline decoration-report-line-strong underline-offset-[3px] hover:text-report-ink hover:decoration-report-ink md:min-h-7 ${FOCUS}`;
const SPINE = "pl-[76px] sm:pl-[88px]";

const firstName = (patient: string | undefined) => patient?.split(" ")[0];

function Chevron() {
  return (
    <svg aria-hidden width="12" height="12" viewBox="0 0 12 12" fill="none" className="shrink-0 group-open:rotate-90">
      <path d="M4 2.5 7.5 6 4 9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** A text box that grows to fit what is in it, so no line is cut off on a narrow screen. */
function GrowingText({ id, defaultValue, className }: { id: string; defaultValue: string; className: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, []);
  useLayoutEffect(() => {
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [fit]);
  return <textarea ref={ref} id={id} rows={4} defaultValue={defaultValue} onInput={fit} className={className} />;
}

function SuggestedWords({ idBase, patient }: { idBase: string; patient: string | undefined }) {
  const answer = `${idBase}-answer`;
  const voicemail = `${idBase}-voicemail`;
  const area = "min-h-[84px] w-full resize-y rounded-md border border-report-line-strong bg-report-surface px-3 py-2 text-sm text-report-ink";
  return (
    <details className={`group mt-4 ${SPINE}`}>
      <summary className={`inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-sm text-[13px] text-report-ink-2 underline decoration-report-line-strong underline-offset-[3px] md:min-h-7 [&::-webkit-details-marker]:hidden ${FOCUS}`}>
        <Chevron />
        {DESK_WORDS.words.summary}
      </summary>
      <div className="mt-3 grid max-w-[40em] gap-4">
        <div>
          <label htmlFor={answer} className="mb-1 block text-[13px] text-report-muted">
            {DESK_WORDS.words.answer}
          </label>
          <GrowingText id={answer} defaultValue={DESK_WORDS.words.answerText(patient)} className={`${area} ${FOCUS}`} />
        </div>
        <div>
          <label htmlFor={voicemail} className="mb-1 block text-[13px] text-report-muted">
            {DESK_WORDS.words.voicemail}
          </label>
          <GrowingText id={voicemail} defaultValue={DESK_WORDS.words.voicemailText} className={`${area} ${FOCUS}`} />
        </div>
      </div>
    </details>
  );
}

/** Why a rebooked row stopped looking, when it did so without an answer: the schedule could not be read, the patient is not known, or Open Dental is not connected. */
type Stopped = "failed" | "cant" | "notConnected";

type DoneKit = {
  mode: DeskStorageMode;
  stopped: Readonly<Record<string, Stopped>>;
  onCheckAgain: (c: ClosedRow) => void;
  onReopen: (c: ClosedRow) => void;
};

function Checking() {
  return <span aria-hidden className="mr-1.5 inline-block size-1.5 rounded-full bg-report-accent align-middle motion-safe:animate-pulse" />;
}

/** What a rebooked row says about the schedule, by what Overhear can do on this copy. */
function rebookedText(c: ClosedRow, kit: DoneKit): { text: ReactNode; again: boolean; reopen: boolean; undo?: boolean } {
  if (c.how === "rebooked_found") return { text: DESK_WORDS.done.found(c.foundVisit ?? ""), again: false, reopen: false };
  // A rebooked row can always be taken back until its new visit is found: a mis-click must not be final.
  if (c.row.sample) return { text: DESK_WORDS.done.sampleNoRecheck, again: false, reopen: true, undo: true };
  if (c.how === "rebooked_missing") return { text: DESK_WORDS.done.notYet, again: true, reopen: true };
  const stopped = kit.stopped[c.row.key];
  if (stopped === "failed") return { text: DESK_WORDS.done.readFailed, again: true, reopen: true };
  if (stopped === "notConnected") return { text: DESK_WORDS.done.notConnected, again: false, reopen: true };
  if (stopped === "cant") return { text: DESK_WORDS.done.cantCheck, again: false, reopen: true };
  return {
    text: (
      <>
        <Checking />
        {DESK_WORDS.done.checking}
      </>
    ),
    again: false,
    reopen: true,
    undo: true,
  };
}

function DoneText({ c, kit }: { c: ClosedRow; kit: DoneKit }) {
  const who = c.row.patient ?? PAGE_WORDS.noName;
  const rebooked = c.how === "false_alarm" ? null : rebookedText(c, kit);
  return (
    <>
      <strong className="font-semibold">{who}.</strong> {rebooked ? <>{DESK_WORDS.done.rebooked} {rebooked.text}</> : isPromiseKind(c.row.kind) ? DESK_WORDS.done.handled : DESK_WORDS.done.falseAlarm}
      {c.vendorAtMs !== undefined ? ` ${kit.mode === "local" ? DESK_WORDS.local.doneSent : DESK_WORDS.done.sentToVendor}` : ""}
      {c.how === "false_alarm" ? (
        <span className="mt-1 flex flex-wrap gap-x-6">
          <button type="button" className={QUIET} aria-label={`${DESK_WORDS.undo}: ${c.row.patient ?? "this booking"}`} onClick={() => kit.onReopen(c)}>
            {DESK_WORDS.undo}
          </button>
        </span>
      ) : null}
      {rebooked && (rebooked.again || rebooked.reopen) ? (
        <span className="mt-1 flex flex-wrap gap-x-6">
          {rebooked.again ? (
            <button type="button" className={QUIET} aria-label={`${DESK_WORDS.checkAgain}: ${c.row.patient ?? "this booking"}`} onClick={() => kit.onCheckAgain(c)}>
              {DESK_WORDS.checkAgain}
            </button>
          ) : null}
          {rebooked.reopen ? (
            <button type="button" className={QUIET} aria-label={`${rebooked.undo ? DESK_WORDS.undo : DESK_WORDS.reopen}: ${c.row.patient ?? "this booking"}`} onClick={() => kit.onReopen(c)}>
              {rebooked.undo ? DESK_WORDS.undo : DESK_WORDS.reopen}
            </button>
          ) : null}
        </span>
      ) : null}
    </>
  );
}

function DoneToday({ closed, open, onToggle, kit }: { closed: ClosedRow[]; open: boolean; onToggle: (open: boolean) => void; kit: DoneKit }) {
  if (closed.length === 0) return null;
  return (
    <details className="group mt-12 border-t border-report-line" open={open} onToggle={(e) => onToggle(e.currentTarget.open)}>
      <summary id="done-today" className={`flex min-h-14 cursor-pointer list-none items-center gap-2 text-base font-semibold [&::-webkit-details-marker]:hidden ${FOCUS}`}>
        {DESK_WORDS.doneToday} <span className="font-normal text-report-muted">{closed.length}</span>
        <span className="ml-auto">
          <Chevron />
        </span>
      </summary>
      <ul>
        {closed.map((c) => (
          <li key={c.row.key} className="grid gap-1 border-t border-report-line py-3 md:grid-cols-[minmax(0,1fr)_auto] md:gap-6">
            <span className="[overflow-wrap:anywhere]">
              <DoneText c={c} kit={kit} />
            </span>
            <span className="whitespace-nowrap text-[13px] text-report-muted">{clockWords(c.atMs)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function CallbackDesk({ view, mode, storage, hosted = true, navView, openDental, recheck = recheckOverHttp }: { view: CallbackView; mode: DeskStorageMode; storage?: DeskStorage; hosted?: boolean; navView?: NavView; openDental?: boolean; recheck?: RecheckFn }) {
  const store = useMemo(() => storage ?? deskStorageFor(mode), [storage, mode]);
  const [events, setEvents] = useState<DeskEvent[]>([]);
  const [copied, setCopied] = useState<string | null>(null);
  /** The row waiting for its confirm, and which close it is: marked already on the schedule (or handled), or rebooked. */
  const [confirming, setConfirming] = useState<{ key: string; kind: "already" | "rebooked" } | null>(null);
  const [manualLink, setManualLink] = useState<{ key: string; link: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const focusNext = useRef<{ key: string } | { done: true } | null>(null);
  const uid = useId();

  const keys = useMemo(() => [...view.rows, ...view.doctorUnconfirmed, ...view.couldntCheck, ...view.cantTell].map((r) => r.key), [view]);
  useEffect(() => {
    let live = true;
    void store.load(keys).then((loaded) => {
      if (live) setEvents((now) => [...loaded, ...now]);
    });
    return () => {
      live = false;
    };
  }, [store, keys]);

  const state = useMemo(() => deskState(events), [events]);
  // A real row is looked up on the schedule, on the hosted copy and on a copy on this computer alike. A sample never is.
  const looksUp = useCallback((row: { sample: boolean }) => !row.sample, []);
  const shown = useMemo(() => applyDesk(view, state, looksUp), [view, state, looksUp]);
  const [stopped, setStopped] = useState<Record<string, Stopped>>({});
  const [attempt, setAttempt] = useState<Record<string, number>>({});

  // After an action, put the focus where the person's next move is: the first control of the row, or the Done today group.
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    const el = "done" in next ? document.getElementById("done-today") : [...document.querySelectorAll<HTMLElement>("[data-row]")].find((li) => li.dataset.row === next.key)?.querySelector<HTMLElement>("[data-first]");
    el?.focus();
  });

  /** Keeps one more event for a row, here and in the store. */
  const commit = useCallback(
    (key: string, type: DeskEventType, visit?: string) => {
      const atMs = Date.now();
      setEvents((now) => [...now, { type, key, atMs, ...(visit ? { visit } : {}) }]);
      void store.append(key, { type, atMs, ...(visit ? { visit } : {}) }).then((ok) => {
        if (!ok) setProblem(DESK_WORDS.saveFailed);
      });
    },
    [store],
  );

  const record = useCallback(
    (row: RowInfo, type: DeskEventType, closes = false) => {
      const atMs = Date.now();
      setEvents((now) => [...now, { type, key: row.key, atMs }]);
      setCopied(null);
      focusNext.current = closes ? { done: true } : { key: row.key };
      if (closes) setDoneOpen(true);
      const who = row.patient ?? "this booking";
      setSaid(type === "claimed" ? DESK_WORDS.announce.claimed(who) : type === "handed_back" ? DESK_WORDS.announce.handedBack(who) : closes ? DESK_WORDS.announce.closed(who) : "");
      void store.append(row.key, { type, atMs }).then((ok) => {
        if (!ok) setProblem(DESK_WORDS.saveFailed);
      });
    },
    [store],
  );

  // Looking for the new visit: one ask at once and then every POLL_EVERY_MS, for at most POLL_WINDOW_MS, for each rebooked row of
  // the visitor's own call. It stops on an answer of found, on the window's end, when the row changes and when the page goes.
  const latest = useRef({ recheck, commit, setSaid, mode });
  useEffect(() => {
    latest.current = { recheck, commit, setSaid, mode };
  }, [recheck, commit, mode]);
  const targets = useMemo(
    () =>
      shown.closed
        .filter((c) => c.how === "rebooked_checking" && looksUp(c.row) && stopped[c.row.key] === undefined)
        .map((c) => ({ id: `${c.row.key}#${attempt[c.row.key] ?? 0}#${c.atMs}`, key: c.row.key, callId: c.row.callId, patient: c.row.patient, rebookedAtMs: c.atMs })),
    [shown.closed, looksUp, stopped, attempt],
  );
  const pollers = useRef(new Map<string, { id: string; stop: () => void }>());
  useEffect(() => {
    const want = new Map(targets.map((t) => [t.key, t]));
    for (const [key, p] of pollers.current) {
      if (want.get(key)?.id !== p.id) {
        p.stop();
        pollers.current.delete(key);
      }
    }
    for (const t of want.values()) {
      if (pollers.current.has(t.key)) continue;
      const ctrl = new AbortController();
      const startedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      let lastFailed = false;
      const stop = () => {
        done = true;
        ctrl.abort();
        if (timer !== undefined) clearTimeout(timer);
      };
      const finish = (how: "found" | "missing" | "failed" | "cant" | "notConnected", visit?: string) => {
        stop();
        pollers.current.delete(t.key);
        if (how === "found" && visit) {
          latest.current.commit(t.key, "recheck_found", visit);
          latest.current.setSaid(DESK_WORDS.announce.found(t.patient ?? "This booking", visit));
        } else if (how === "missing") latest.current.commit(t.key, "recheck_missing");
        else if (how === "failed" || how === "cant" || how === "notConnected") setStopped((now) => ({ ...now, [t.key]: how }));
      };
      const tick = async () => {
        let answer;
        try {
          answer = await latest.current.recheck({ callId: t.callId, key: t.key, mode: latest.current.mode }, t.rebookedAtMs, ctrl.signal);
        } catch {
          answer = { status: "read_failed" } as const;
        }
        if (done) return;
        if (answer.status === "found") return finish("found", answer.visit);
        if (answer.status === "cant_check") return finish("cant");
        if (answer.status === "not_connected") return finish("notConnected");
        lastFailed = answer.status === "read_failed";
        if (Date.now() - startedAt + POLL_EVERY_MS > POLL_WINDOW_MS) return finish(lastFailed ? "failed" : "missing");
        timer = setTimeout(() => void tick(), POLL_EVERY_MS);
      };
      pollers.current.set(t.key, { id: t.id, stop });
      void tick();
    }
  }, [targets]);
  useEffect(() => {
    const running = pollers.current;
    return () => {
      for (const p of running.values()) p.stop();
      running.clear();
    };
  }, []);

  const checkAgain = useCallback(
    (c: ClosedRow) => {
      const key = c.row.key;
      setStopped((now) => {
        const { [key]: _gone, ...rest } = now;
        void _gone;
        return rest;
      });
      setAttempt((now) => ({ ...now, [key]: (now[key] ?? 0) + 1 }));
      if (c.how === "rebooked_missing") commit(key, "recheck_again");
      focusNext.current = { done: true };
    },
    [commit],
  );
  const reopen = useCallback(
    (c: ClosedRow) => {
      const key = c.row.key;
      setStopped((now) => {
        const { [key]: _gone, ...rest } = now;
        void _gone;
        return rest;
      });
      commit(key, "reopened");
      focusNext.current = { key };
      setSaid(DESK_WORDS.announce.reopened(c.row.patient ?? "This booking"));
    },
    [commit],
  );
  const kit: DoneKit = { mode, stopped, onCheckAgain: checkAgain, onReopen: reopen };

  const sendToVendor = useCallback(
    async (row: RowInfo) => {
      // A local copy answers only its own computer, so a link would never open for a vendor: copy the Retell call id instead.
      const link = mode === "local" ? row.callId : new URL(`/reports/${encodeURIComponent(row.callId)}`, window.location.origin).href;
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        setProblem(mode === "local" ? DESK_WORDS.local.copyFailed : DESK_WORDS.copyFailed);
        setManualLink({ key: row.key, link });
        return;
      }
      setProblem(null);
      setManualLink(null);
      if (deskRow(state, row.key).vendorAtMs === undefined) record(row, "sent_to_vendor");
      setCopied(row.key);
      setSaid(mode === "local" ? `${DESK_WORDS.local.copied}. ${DESK_WORDS.local.hint}` : DESK_WORDS.linkCopied);
    },
    [mode, record, state],
  );

  const actions = (row: RowInfo): ReactNode => {
    const d = deskRow(state, row.key);
    const who = row.patient ?? "this booking";
    const vendorLabel = mode === "local" ? DESK_WORDS.local.vendor : DESK_WORDS.vendor;
    const vendor = (
      <button type="button" className={QUIET} aria-label={`${vendorLabel} for ${who}`} onClick={() => void sendToVendor(row)} {...(row.couldnt ? { "data-first": "" } : {})}>
        {vendorLabel}
      </button>
    );
    const copiedNote = (
      <>
        {copied === row.key ? (
          <p className="m-0 text-[13px] text-report-muted">{mode === "local" ? `${DESK_WORDS.local.copied}. ${DESK_WORDS.local.hint}` : DESK_WORDS.linkCopied}</p>
        ) : null}
        {manualLink?.key === row.key ? (
          <div className="w-full">
            <label htmlFor={`${uid}-${row.key}-link`} className="mb-1 block text-[13px] text-report-muted">
              {mode === "local" ? DESK_WORDS.local.field : DESK_WORDS.linkField}
            </label>
            <input id={`${uid}-${row.key}-link`} type="text" readOnly value={manualLink.link} onFocus={(e) => e.currentTarget.select()} className={`h-11 w-full rounded-md border border-report-line-strong bg-report-surface px-2 text-[13px] text-report-ink md:h-9 ${FOCUS}`} />
          </div>
        ) : null}
      </>
    );
    if (row.couldnt) {
      return (
        <div className="flex flex-col items-start gap-1">
          {vendor}
          {copiedNote}
        </div>
      );
    }
    if (confirming?.key === row.key) {
      const rebooking = confirming.kind === "rebooked";
      const group = rebooking ? DESK_WORDS.rebooked : row.promise ? DESK_WORDS.handled : DESK_WORDS.alreadyOn;
      return (
        <div role="group" aria-label={group} className="flex flex-col items-stretch gap-2">
          <p className="m-0 text-sm text-report-ink">{rebooking ? DESK_WORDS.confirmRebooked : row.promise ? DESK_WORDS.confirmHandled : DESK_WORDS.confirmAlready}</p>
          <button
            type="button"
            data-first=""
            className={PRIMARY}
            onClick={() => {
              setConfirming(null);
              record(row, rebooking ? "rebooked" : "false_alarm", true);
            }}
          >
            {DESK_WORDS.confirm}
          </button>
          <button
            type="button"
            className={OUTCOME}
            onClick={() => {
              setConfirming(null);
              focusNext.current = { key: row.key };
            }}
          >
            {DESK_WORDS.cancel}
          </button>
        </div>
      );
    }
    const falseAlarm = (
      <button
        type="button"
        className={QUIET}
        aria-label={`${row.promise ? DESK_WORDS.handled : DESK_WORDS.alreadyOn}: ${who}`}
        onClick={() => {
          focusNext.current = { key: row.key };
          setConfirming({ key: row.key, kind: "already" });
        }}
      >
        {row.promise ? DESK_WORDS.handled : DESK_WORDS.alreadyOn}
      </button>
    );
    const links = "mt-1 flex flex-row flex-wrap gap-x-6 md:flex-col md:items-start md:gap-x-0";
    if (d.status === "claimed") {
      return (
        <div className="flex flex-col items-stretch gap-2">
          <p className="m-0 text-sm font-semibold text-report-accent">{DESK_WORDS.youCalling}</p>
          <button
            type="button"
            data-first=""
            className={OUTCOME}
            onClick={() => {
              focusNext.current = { key: row.key };
              setConfirming({ key: row.key, kind: row.promise ? "already" : "rebooked" });
            }}
          >
            {row.promise ? DESK_WORDS.handled : DESK_WORDS.rebooked}
          </button>
          <button type="button" className={OUTCOME} onClick={() => record(row, "left_message")}>
            {DESK_WORDS.leftMessage}
          </button>
          <button type="button" className={OUTCOME} onClick={() => record(row, "couldnt_reach")}>
            {DESK_WORDS.couldntReach}
          </button>
          <div className={links}>
            <button type="button" className={QUIET} aria-describedby={`${uid}-${row.key}-hand-back`} title={DESK_WORDS.handBackHint} onClick={() => record(row, "handed_back")}>
              {DESK_WORDS.handBack}
            </button>
            <span id={`${uid}-${row.key}-hand-back`} className="sr-only">
              {DESK_WORDS.handBackHint}
            </span>
            {row.promise ? null : falseAlarm}
            {vendor}
          </div>
          {copiedNote}
        </div>
      );
    }
    return (
      <div className="flex flex-col items-stretch gap-2">
        <button type="button" data-first="" className={PRIMARY} aria-label={`${d.outcome ? DESK_WORDS.callAgain : DESK_WORDS.call} ${who}`} onClick={() => record(row, "claimed")}>
          {d.outcome ? DESK_WORDS.callAgain : DESK_WORDS.call}
        </button>
        <div className={links}>
          {falseAlarm}
          {vendor}
        </div>
        {copiedNote}
      </div>
    );
  };

  const below = (row: RowInfo): ReactNode => {
    const d = deskRow(state, row.key);
    const notes: string[] = [];
    if (d.outcome?.type === "left_message") notes.push(DESK_WORDS.notes.leftMessage(clockWords(d.outcome.atMs)));
    if (d.outcome?.type === "couldnt_reach") notes.push(DESK_WORDS.notes.couldntReach(firstName(row.patient), clockWords(d.outcome.atMs)));
    if (d.vendorAtMs !== undefined) notes.push((mode === "local" ? DESK_WORDS.local.noteSent : DESK_WORDS.notes.sentToVendor)(clockWords(d.vendorAtMs)));
    return (
      <>
        {notes.length > 0 ? (
          <div className={`mt-3 text-report-ink-2 ${SPINE}`}>
            {notes.map((n) => (
              <p key={n} className="m-0">
                {n}
              </p>
            ))}
          </div>
        ) : null}
        {d.status === "claimed" ? <SuggestedWords idBase={`${uid}-${row.key}`} patient={row.patient} /> : null}
      </>
    );
  };

  return (
    <CallbackScreen
      view={shown}
      hosted={hosted}
      navView={navView}
      openDental={openDental}
      actions={actions}
      below={below}
      notice={
        <>
          <p role="status" className="sr-only">
            {said}
          </p>
          {problem ? (
            <p role="alert" className="mt-3 max-w-[46em] text-[13px] text-report-warning">
              {problem}
            </p>
          ) : null}
        </>
      }
      after={<DoneToday closed={shown.closed} open={doneOpen} onToggle={setDoneOpen} kit={kit} />}
    />
  );
}
