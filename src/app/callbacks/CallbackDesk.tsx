"use client";
// The "Patients to call back" list with its row actions. Server renders the full list; this keeps what the front desk did as a
// list of events (src/callbacks/desk.ts), stored by mode (src/callbacks/client-store.ts): sessionStorage on the hosted copy,
// the local API on a copy on the clinic's computer. Indigo is only on "I'll call" and on "You're calling". Native buttons, and
// the tab order follows the reading order of the row.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { deskStorageFor, type DeskStorage, type DeskStorageMode } from "@/callbacks/client-store";
import { deskRow, deskState, type DeskEvent, type DeskEventType } from "@/callbacks/desk";
import { clockWords, DESK_WORDS } from "@/callbacks/desk-words";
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
          <textarea id={answer} defaultValue={DESK_WORDS.words.answerText(patient)} className={`${area} ${FOCUS}`} />
        </div>
        <div>
          <label htmlFor={voicemail} className="mb-1 block text-[13px] text-report-muted">
            {DESK_WORDS.words.voicemail}
          </label>
          <textarea id={voicemail} defaultValue={DESK_WORDS.words.voicemailText} className={`${area} ${FOCUS}`} />
        </div>
      </div>
    </details>
  );
}

function DoneText({ c }: { c: ClosedRow }) {
  const text =
    c.how === "false_alarm"
      ? DESK_WORDS.done.falseAlarm
      : `${DESK_WORDS.done.rebooked} ${c.row.sample ? DESK_WORDS.done.sampleNoRecheck : DESK_WORDS.done.checking}`;
  return (
    <>
      <strong className="font-semibold">{c.row.patient ?? PAGE_WORDS.noName}.</strong> {text}
      {c.vendorAtMs !== undefined ? ` ${DESK_WORDS.done.sentToVendor}` : ""}
    </>
  );
}

function DoneToday({ closed, open, onToggle }: { closed: ClosedRow[]; open: boolean; onToggle: (open: boolean) => void }) {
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
              <DoneText c={c} />
            </span>
            <span className="whitespace-nowrap text-[13px] text-report-muted">{clockWords(c.atMs)}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export function CallbackDesk({ view, mode, storage, hosted = true, navView }: { view: CallbackView; mode: DeskStorageMode; storage?: DeskStorage; hosted?: boolean; navView?: NavView }) {
  const store = useMemo(() => storage ?? deskStorageFor(mode), [storage, mode]);
  const [events, setEvents] = useState<DeskEvent[]>([]);
  const [copied, setCopied] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const focusNext = useRef<{ key: string } | { done: true } | null>(null);
  const uid = useId();

  const keys = useMemo(() => [...view.rows, ...view.couldntCheck].map((r) => r.key), [view]);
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
  const shown = useMemo(() => applyDesk(view, state), [view, state]);

  // After an action, put the focus where the person's next move is: the first control of the row, or the Done today group.
  useLayoutEffect(() => {
    const next = focusNext.current;
    if (!next) return;
    focusNext.current = null;
    const el = "done" in next ? document.getElementById("done-today") : [...document.querySelectorAll<HTMLElement>("[data-row]")].find((li) => li.dataset.row === next.key)?.querySelector<HTMLElement>("[data-first]");
    el?.focus();
  });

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

  const sendToVendor = useCallback(
    async (row: RowInfo) => {
      const link = new URL(`/reports/${encodeURIComponent(row.callId)}`, window.location.origin).href;
      try {
        await navigator.clipboard.writeText(link);
      } catch {
        setProblem(DESK_WORDS.copyFailed);
        return;
      }
      if (deskRow(state, row.key).vendorAtMs === undefined) record(row, "sent_to_vendor");
      setCopied(row.key);
      setSaid(DESK_WORDS.linkCopied);
    },
    [record, state],
  );

  const actions = (row: RowInfo): ReactNode => {
    const d = deskRow(state, row.key);
    const who = row.patient ?? "this booking";
    const vendor = (
      <button type="button" className={QUIET} aria-label={`${DESK_WORDS.vendor} for ${who}`} onClick={() => void sendToVendor(row)} {...(row.couldnt ? { "data-first": "" } : {})}>
        {DESK_WORDS.vendor}
      </button>
    );
    const copiedNote = copied === row.key ? <p className="m-0 text-[13px] text-report-muted">{DESK_WORDS.linkCopied}</p> : null;
    if (row.couldnt) {
      return (
        <div className="flex flex-col items-start gap-1">
          {vendor}
          {copiedNote}
        </div>
      );
    }
    const falseAlarm = (
      <button type="button" className={QUIET} aria-label={`${DESK_WORDS.alreadyOn}: ${who}`} onClick={() => record(row, "false_alarm", true)}>
        {DESK_WORDS.alreadyOn}
      </button>
    );
    const links = "mt-1 flex flex-row flex-wrap gap-x-6 md:flex-col md:items-start md:gap-x-0";
    if (d.status === "claimed") {
      return (
        <div className="flex flex-col items-stretch gap-2">
          <p className="m-0 text-sm font-semibold text-report-accent">{DESK_WORDS.youCalling}</p>
          <button type="button" data-first="" className={OUTCOME} onClick={() => record(row, "rebooked", true)}>
            {DESK_WORDS.rebooked}
          </button>
          <button type="button" className={OUTCOME} onClick={() => record(row, "left_message")}>
            {DESK_WORDS.leftMessage}
          </button>
          <button type="button" className={OUTCOME} onClick={() => record(row, "couldnt_reach")}>
            {DESK_WORDS.couldntReach}
          </button>
          <div className={links}>
            <button type="button" className={QUIET} onClick={() => record(row, "handed_back")}>
              {DESK_WORDS.handBack}
            </button>
            {falseAlarm}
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
    if (d.vendorAtMs !== undefined) notes.push(DESK_WORDS.notes.sentToVendor(clockWords(d.vendorAtMs)));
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
      after={<DoneToday closed={shown.closed} open={doneOpen} onToggle={setDoneOpen} />}
    />
  );
}
