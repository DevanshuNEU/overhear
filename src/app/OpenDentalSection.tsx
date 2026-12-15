"use client";

// The "Open Dental" section of the local connect screen: two password fields for the developer key and the customer key,
// Save (the server checks the pair with one read before it keeps them), a status line, and Disconnect. Overhear only
// reads the schedule. The keys are read from the fields when the form is sent and go straight to /api/schedule-keys:
// never in state, never in the URL, and both fields are emptied once the server has saved them. Only the server's fixed
// sentences reach the screen, never a body.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { CircleAlert, CircleCheck, Loader2, TriangleAlert } from "lucide-react";
import { zoneLabel } from "@/lib/zone-label";
import { SCHEDULE_KEYS_MESSAGE, type ScheduleKeysResult } from "@/schedule/opendental/key-words";

export const OPEN_DENTAL_WORDS = {
  heading: "Open Dental",
  optional: "Optional",
  intro: "Add your Open Dental keys so Overhear can check booked appointments against the schedule. Overhear only reads the schedule and never writes to it.",
  whereHeading: "Where the keys come from",
  whereDeveloper: "The developer key comes from Open Dental's developer portal.",
  whereCustomer: "The customer key is created there for this office, then turned on in the office's Open Dental API setup.",
  developerLabel: "Developer key",
  customerLabel: "Customer key",
  save: "Save and check",
  saving: "Checking keys",
  savingStatus: "Checking your keys with Open Dental.",
  disconnect: "Disconnect",
  disconnecting: "Removing keys",
  connected: "Connected",
  lastChecked: "last checked",
  loading: "Checking whether Open Dental keys are saved.",
  removeFailed: "Couldn't remove the keys. Try again.",
  serverDown: "Couldn't reach Overhear on this computer. Check that it is still running, then try again.",
} as const;

const KNOWN = new Set<string>(Object.keys(SCHEDULE_KEYS_MESSAGE));

type Failure = { tone: "critical" | "warning"; message: string; field: "developer" | "customer" | "both" | null };
type Phase =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "saving" }
  | { kind: "failed"; failure: Failure }
  | { kind: "connected"; checkedAtMs: number | null }
  | { kind: "removing"; checkedAtMs: number | null }
  | { kind: "connected_failed"; checkedAtMs: number | null; message: string };

function failureFor(error: ScheduleKeysResult): Failure {
  const message = SCHEDULE_KEYS_MESSAGE[error];
  if (error === "bad_request" || error === "refused") return { tone: "critical", message, field: "both" };
  if (error === "store_failed") return { tone: "critical", message, field: null };
  return { tone: "warning", message, field: null };
}

const SERVER_DOWN: Failure = { tone: "warning", message: OPEN_DENTAL_WORDS.serverDown, field: null };

/** "Dec 14, 2026, 3:04 PM ET" in the person's own zone, named. */
function when(ms: number): string {
  return `${new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} ${zoneLabel(ms)}`;
}

type Answer = { ok: true; checkedAtMs: number | null } | { ok: false; failure: Failure };

async function readSave(res: Response): Promise<Answer> {
  const text = await res.text().catch(() => "");
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null) {
      const { stored, checkedAtMs, error } = body as { stored?: unknown; checkedAtMs?: unknown; error?: unknown };
      if (res.ok && stored === true) return { ok: true, checkedAtMs: typeof checkedAtMs === "number" ? checkedAtMs : null };
      if (typeof error === "string" && KNOWN.has(error) && error !== "saved") return { ok: false, failure: failureFor(error as ScheduleKeysResult) };
    }
  } catch {
    // Not JSON: the local check answers in plain text, which is not shown.
  }
  return { ok: false, failure: SERVER_DOWN };
}

export function OpenDentalSection() {
  const developer = useRef<HTMLInputElement>(null);
  const customer = useRef<HTMLInputElement>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const touched = useRef(false);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const res = await fetch("/api/schedule-keys", { cache: "no-store" });
        const body: unknown = await res.json();
        const { stored, checkedAtMs, error } = (typeof body === "object" && body !== null ? body : {}) as { stored?: unknown; checkedAtMs?: unknown; error?: unknown };
        if (!live) return;
        if (res.ok && stored === true) setPhase({ kind: "connected", checkedAtMs: typeof checkedAtMs === "number" ? checkedAtMs : null });
        else if (error === "file_unreadable") setPhase({ kind: "failed", failure: failureFor("file_unreadable") });
        else setPhase({ kind: "ready" });
      } catch {
        if (live) setPhase({ kind: "ready" });
      }
    })();
    return () => {
      live = false;
    };
  }, []);

  // After a change the person asked for, put focus where they can act next. The first render moves nothing.
  useEffect(() => {
    if (!touched.current) return;
    if (phase.kind === "failed" || phase.kind === "ready") developer.current?.focus();
  }, [phase.kind]);

  const saving = phase.kind === "saving";
  const failure = phase.kind === "failed" ? phase.failure : null;
  const invalid = failure?.tone === "critical" && failure.field === "both";

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    touched.current = true;
    const keys = { developerKey: developer.current?.value.trim() ?? "", customerKey: customer.current?.value.trim() ?? "" };
    if (keys.developerKey === "" || keys.customerKey === "") {
      setPhase({ kind: "failed", failure: failureFor("bad_request") });
      return;
    }
    setPhase({ kind: "saving" });
    try {
      const res = await fetch("/api/schedule-keys", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(keys),
        cache: "no-store",
      });
      const answer = await readSave(res);
      if (answer.ok) {
        if (developer.current) developer.current.value = "";
        if (customer.current) customer.current.value = "";
        setPhase({ kind: "connected", checkedAtMs: answer.checkedAtMs });
      } else {
        setPhase({ kind: "failed", failure: answer.failure });
      }
    } catch {
      setPhase({ kind: "failed", failure: SERVER_DOWN });
    }
  }

  async function disconnect() {
    if (phase.kind !== "connected" && phase.kind !== "connected_failed") return;
    const checkedAtMs = phase.checkedAtMs;
    touched.current = true;
    setPhase({ kind: "removing", checkedAtMs });
    try {
      const res = await fetch("/api/schedule-keys", { method: "DELETE", cache: "no-store" });
      if (res.ok) {
        setPhase({ kind: "ready" });
        return;
      }
    } catch {
      // Fall through to the same message.
    }
    setPhase({ kind: "connected_failed", checkedAtMs, message: OPEN_DENTAL_WORDS.removeFailed });
  }

  const FailureIcon = failure?.tone === "warning" ? TriangleAlert : CircleAlert;
  const isConnected = phase.kind === "connected" || phase.kind === "removing" || phase.kind === "connected_failed";
  const checkedAtMs = phase.kind === "connected" || phase.kind === "removing" || phase.kind === "connected_failed" ? phase.checkedAtMs : null;

  return (
    <section id="open-dental" aria-labelledby="open-dental-heading" className="mt-14 border-t border-report-line pt-8">
      <h2 id="open-dental-heading" className="font-display text-xl font-semibold leading-[1.2] tracking-[-0.01em]">
        {OPEN_DENTAL_WORDS.heading} <span className="text-sm font-normal text-report-muted">{OPEN_DENTAL_WORDS.optional}</span>
      </h2>
      <p className="mt-2 text-sm text-report-ink-2">{OPEN_DENTAL_WORDS.intro}</p>

      {isConnected ? (
        <div className="mt-5">
          <p aria-live="polite" className="flex items-start gap-2 text-sm">
            <CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-report-accent" />
            <span>
              <strong className="font-semibold">{OPEN_DENTAL_WORDS.connected}</strong>
              {checkedAtMs !== null ? <>, {OPEN_DENTAL_WORDS.lastChecked} {when(checkedAtMs)}.</> : <>. The keys are saved on this computer.</>}
            </span>
          </p>
          {phase.kind === "connected_failed" ? (
            <p id="open-dental-remove-problem" role="alert" className="mt-3 flex gap-2 text-sm text-report-critical">
              <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
              <strong className="font-semibold">{phase.message}</strong>
            </p>
          ) : null}
          <button
            type="button"
            onClick={disconnect}
            disabled={phase.kind === "removing"}
            aria-describedby={phase.kind === "connected_failed" ? "open-dental-remove-problem" : undefined}
            className="mt-4 inline-flex min-h-11 items-center justify-center gap-2 rounded-md border border-report-line-strong bg-report-surface px-4 text-sm font-semibold enabled:hover:bg-report-canvas focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent disabled:cursor-default disabled:text-report-muted"
          >
            {phase.kind === "removing" ? OPEN_DENTAL_WORDS.disconnecting : OPEN_DENTAL_WORDS.disconnect}
          </button>
        </div>
      ) : (
        <form method="post" onSubmit={save} noValidate className="mt-5">
          <details className="mb-5 text-[13px] text-report-muted">
            <summary className="min-h-6 cursor-pointer text-sm font-semibold text-report-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent">{OPEN_DENTAL_WORDS.whereHeading}</summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>{OPEN_DENTAL_WORDS.whereDeveloper}</li>
              <li>{OPEN_DENTAL_WORDS.whereCustomer}</li>
            </ul>
          </details>

          {(
            [
              { id: "od-developer-key", label: OPEN_DENTAL_WORDS.developerLabel, ref: developer },
              { id: "od-customer-key", label: OPEN_DENTAL_WORDS.customerLabel, ref: customer },
            ] as const
          ).map((f) => (
            <div key={f.id} className="mb-4">
              <label htmlFor={f.id} className="block text-sm font-semibold">
                {f.label}
              </label>
              <input
                ref={f.ref}
                id={f.id}
                type="password"
                readOnly={saving}
                disabled={phase.kind === "loading"}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
                aria-invalid={invalid ? true : undefined}
                aria-describedby={failure ? "open-dental-problem" : undefined}
                className={`mt-2 min-h-11 w-full min-w-0 rounded-md border bg-report-surface px-3 font-mono text-sm read-only:text-report-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent sm:max-w-[420px] ${
                  invalid ? "border-report-critical" : "border-report-line-strong"
                }`}
              />
            </div>
          ))}

          <button
            type="submit"
            disabled={saving || phase.kind === "loading"}
            className="inline-flex min-h-11 min-w-40 items-center justify-center gap-2 rounded-md bg-report-accent px-4 text-sm font-semibold text-white enabled:hover:brightness-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent disabled:cursor-default"
          >
            {saving ? (
              <>
                <span aria-hidden className="report-delayed inline-flex">
                  <Loader2 className="size-4 motion-safe:animate-spin" />
                </span>
                {OPEN_DENTAL_WORDS.saving}
              </>
            ) : (
              OPEN_DENTAL_WORDS.save
            )}
          </button>

          <div aria-live="polite" className="mt-3 min-h-6 text-sm">
            {phase.kind === "loading" ? <span className="sr-only">{OPEN_DENTAL_WORDS.loading}</span> : null}
            {saving ? <span className="sr-only">{OPEN_DENTAL_WORDS.savingStatus}</span> : null}
            {failure ? (
              <p id="open-dental-problem" className={`flex gap-2 ${failure.tone === "critical" ? "text-report-critical" : "text-report-warning"}`}>
                <FailureIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
                <strong className="font-semibold">{failure.message}</strong>
              </p>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );
}
