// The "Patients to call back" page, read-only. One headline that answers the question, one status line, the rows to call
// soonest visit first, then the bookings that could not be checked yet. Each row is a told / schedule pair on one spine.
// The right of a row is a slot for the actions column (CallbackDesk fills it); with none given, the row uses the full width.
// `below` is a slot under a row's "Called ..." line (notes, suggested words), `notice` sits under the status line and `after`
// closes the page (the Done today group).
import Link from "next/link";
import type { ReactNode } from "react";
import { PAGE_WORDS, type CallbackView, type ViewCouldnt, type ViewRow } from "@/callbacks/view";
import { isPromiseKind } from "@/callbacks/rows";
import { URGENCY_WORDS } from "@/callbacks/words";
import { OpenDentalLine } from "../OpenDentalLine";
import { ProductNav, type NavView } from "../ProductNav";

const LINK_FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

/** `promise`: the row is about a promise that is not a booking (a transfer, a change), so booking actions do not fit it. */
export type RowInfo = { key: string; callId: string; patient?: string; sample: boolean; couldnt: boolean; promise?: boolean };
type RowSlot = (row: RowInfo) => ReactNode;

function Clock() {
  return (
    <svg aria-hidden width="12" height="12" viewBox="0 0 12 12" fill="none">
      <circle cx="6" cy="6" r="5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M6 3.2V6l1.8 1.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function Warn() {
  return (
    <svg aria-hidden width="16" height="16" viewBox="0 0 16 16" fill="none" className="shrink-0">
      <path d="M8 1.8 15 14H1L8 1.8Z" fill="#fff1d0" stroke="#7a4100" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M8 6.2v3.4" stroke="#7a4100" strokeWidth="1.4" strokeLinecap="round" />
      <circle cx="8" cy="11.8" r=".9" fill="#7a4100" />
    </svg>
  );
}

function Pair({ told, schedule, label = PAGE_WORDS.schedule }: { told?: string; schedule: string; label?: string }) {
  return (
    <dl className="mt-2">
      {told ? (
        <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-3 py-0.5 sm:grid-cols-[76px_minmax(0,1fr)]">
          <dt className="text-[13px] leading-[21px] text-report-muted">{PAGE_WORDS.told}</dt>
          <dd className="[overflow-wrap:anywhere]">{told}</dd>
        </div>
      ) : null}
      <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-3 py-0.5 sm:grid-cols-[76px_minmax(0,1fr)]">
        <dt className="text-[13px] leading-[21px] text-report-muted">{label}</dt>
        <dd className="font-medium [overflow-wrap:anywhere]">{schedule}</dd>
      </div>
    </dl>
  );
}

function RowShell({ r, children, actions, below, badge, couldnt = false }: { r: ViewRow | ViewCouldnt; children: ReactNode; actions?: RowSlot; below?: RowSlot; badge?: ReactNode; couldnt?: boolean }) {
  const info: RowInfo = { key: r.key, callId: r.callId, ...(r.patient ? { patient: r.patient } : {}), sample: r.sample, couldnt, ...("kind" in r && isPromiseKind(r.kind) ? { promise: true } : {}) };
  const slot = actions?.(info);
  return (
    <li data-row={r.key} className={`grid gap-4 border-b border-report-line py-6 ${slot ? "md:grid-cols-[minmax(0,1fr)_232px] md:gap-8" : ""}`}>
      <div>
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <h3 className="text-base font-semibold leading-snug [overflow-wrap:anywhere]">{r.patient ?? PAGE_WORDS.noName}</h3>
          {r.phone ? (
            <a href={`tel:${r.phone.replace(/[^+\d]/g, "")}`} className={`inline-flex min-h-11 items-center text-base font-medium hover:underline sm:min-h-0 ${LINK_FOCUS}`}>
              {r.phone}
            </a>
          ) : null}
          {badge}
          {r.sample ? <span className="self-center text-xs text-report-muted">{PAGE_WORDS.sampleTag}</span> : null}
        </div>
        {r.sample && r.edit ? (
          <p data-edit-note className="mt-1 max-w-[62ch] text-[13px] leading-snug text-report-muted">
            {PAGE_WORDS.editedFrom} {r.edit}
          </p>
        ) : null}
        {children}
        <p className="mt-2 pl-[76px] text-[13px] text-report-muted sm:pl-[88px]">
          {r.calledText ? `${PAGE_WORDS.patientCalled} ${r.calledText}. ` : ""}
          <Link href={`/reports/${encodeURIComponent(r.callId)}`} aria-label={r.patient ? `${PAGE_WORDS.openCall} with ${r.patient}` : `${PAGE_WORDS.openCall} for this booking`} className={`inline-flex min-h-11 items-center rounded-sm text-report-ink-2 underline underline-offset-2 sm:min-h-0 ${LINK_FOCUS}`}>
            {PAGE_WORDS.openCall}
          </Link>
        </p>
        {below?.(info)}
      </div>
      {slot ? <div>{slot}</div> : null}
    </li>
  );
}

function Badge({ urgency }: { urgency: NonNullable<ViewRow["urgency"]> }) {
  return (
    <span className="inline-flex items-center gap-1.5 self-center rounded-full bg-report-critical-tint py-0 pl-1.5 pr-2 text-xs font-semibold leading-5 text-report-critical">
      <Clock />
      {URGENCY_WORDS[urgency]}
    </span>
  );
}

/** The empty state of a copy on the clinic's computer, said from what is connected. Null when everything is: then the usual words stand. */
function emptyWords(navView: NavView | undefined, openDental: boolean | undefined): { head: string; more: string; toSettings: boolean } | null {
  const W = PAGE_WORDS.empty;
  if (navView === "none") return { head: W.nothingHead, more: W.nothingMore, toSettings: true };
  if (navView === "files") return { head: W.noRetellHead, more: W.noRetellMore, toSettings: true };
  // The Open Dental line above the heading already links to Settings for this one.
  if (openDental === false) return { head: PAGE_WORDS.noCallsHead, more: W.noOpenDentalMore, toSettings: false };
  return null;
}

export function CallbackScreen({
  view,
  actions,
  below,
  notice,
  after,
  hosted = true,
  navView,
  openDental,
}: {
  view: CallbackView;
  actions?: RowSlot;
  below?: RowSlot;
  notice?: ReactNode;
  after?: ReactNode;
  hosted?: boolean;
  navView?: NavView;
  /** Local mode: whether Open Dental keys are saved. Shows the quiet Open Dental line. Unset: no line. */
  openDental?: boolean;
}) {
  const { rows, couldntCheck, cantTell, doctorUnconfirmed } = view;
  const empty = !hosted && view.state === "no_calls" ? emptyWords(navView, openDental) : null;
  const headline = empty?.head ?? view.headline;
  const more = empty ? empty.more : view.more;
  return (
    <div className="report min-h-screen bg-report-canvas font-sans text-[14px] leading-normal text-report-ink">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-10 focus:rounded-md focus:bg-report-surface focus:px-3 focus:py-2 focus:text-sm focus:outline-2 focus:outline-report-accent">
        {PAGE_WORDS.skipToMain}
      </a>
      <div className="mx-auto max-w-[1104px] px-6 pb-16 pt-6 sm:px-8">
        {hosted ? <ProductNav hosted current="callbacks" /> : <ProductNav view={navView} current="callbacks" />}
        {!hosted && openDental !== undefined ? <OpenDentalLine connected={openDental} /> : null}
        <main id="main" tabIndex={-1} className="outline-none">
          <h1 className="max-w-[30em] text-balance font-display text-2xl font-semibold leading-tight tracking-[-0.02em] sm:text-[32px] sm:leading-[1.2]">
            {headline}
            {more ? <span className="font-medium text-report-muted">{more}</span> : null}
          </h1>
          {empty?.toSettings ? (
            <Link href="/settings" className="mt-5 inline-flex min-h-11 items-center justify-center rounded-md border border-report-line-strong bg-report-surface px-4 text-sm font-semibold hover:bg-report-calm-mark focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">
              {PAGE_WORDS.empty.settings}
            </Link>
          ) : null}
          {view.status ? <p className="mt-4 max-w-[46em] text-sm text-report-ink-2 sm:text-base">{view.status}</p> : null}
          {view.hasSamples ? <p className="mt-2 max-w-[46em] text-[13px] text-report-muted">{PAGE_WORDS.madeUp}</p> : null}
          {notice}

          {rows.length > 0 ? (
            <section aria-labelledby="rows-h" className="mt-8 sm:mt-10">
              <h2 id="rows-h" className="sr-only">
                {PAGE_WORDS.listHeading}
              </h2>
              <ul className="border-t border-report-line">
                {rows.map((r) => (
                  <RowShell key={r.key} r={r} actions={actions} below={below} badge={r.urgency ? <Badge urgency={r.urgency} /> : undefined}>
                    <Pair told={r.told} schedule={r.schedule} label={isPromiseKind(r.kind) ? PAGE_WORDS.happened : PAGE_WORDS.schedule} />
                  </RowShell>
                ))}
              </ul>
            </section>
          ) : null}

          {[
            { id: "dc-h", heading: PAGE_WORDS.doctorHeading, list: doctorUnconfirmed },
            { id: "cc-h", heading: PAGE_WORDS.couldntCheckHeading, list: couldntCheck },
            { id: "ct-h", heading: PAGE_WORDS.cantTellHeading, list: cantTell },
          ].map((g) =>
            g.list.length > 0 ? (
              <section key={g.id} aria-labelledby={g.id} className="mt-12">
                <h2 id={g.id} className="flex items-center gap-2 text-base font-semibold">
                  <Warn />
                  {g.heading} <span className="font-normal text-report-muted">{g.list.length}</span>
                </h2>
                <ul className="mt-2 border-t border-report-line">
                  {g.list.map((r) => (
                    <RowShell key={r.key} r={r} actions={actions} below={below} couldnt>
                      <Pair told={r.told} schedule={r.reason} />
                    </RowShell>
                  ))}
                </ul>
              </section>
            ) : null,
          )}
          {after}
        </main>
      </div>
    </div>
  );
}
