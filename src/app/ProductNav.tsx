// The one shell at the top of the local screens: the call list, a call's report and the test call. The name goes
// home, and two links say where the person is. On the list the right side is the connection and Disconnect (passed
// in); everywhere else it is only a quiet note that Retell is connected.
import Link from "next/link";
import { PAGE_NAME } from "@/report/labels";
import { LIST_WORDS } from "./callListWords";
import { FILES_WORDS } from "./filesWords";
import { REPO_URL, SAMPLE_WORDS } from "./sampleListWords";

export const NAV_WORDS = {
  label: "Main",
  calls: "Calls",
  testCall: "Test call",
  files: "Files",
  callbacks: "Call-backs",
  settings: "Settings",
} as const;

/** Where the calls come from: a Retell key, session report files, or both. "none" is neither yet: Calls and Test call have nothing to show, so they are not offered. With both, Calls is the key's and Files is the files'. */
export type NavView = "retell" | "files" | "both" | "none";

type Props = {
  /** Which link is the page the person is on. None on a call's report. */
  current?: "calls" | "test-call" | "files" | "callbacks" | "settings";
  /** A page inside the Calls section (a call report): Calls shows as current, but is not the page itself. */
  section?: "calls";
  /** The right side. Without it, a quiet note that says what is connected. Null: nothing. */
  right?: React.ReactNode;
  /** Room below the shell, set by the screen. */
  className?: string;
  /** A hosted copy: no Test call, and on the right a note and the link to run Overhear on your own calls. */
  hosted?: boolean;
  /** The hosted home page: its section links scroll within the page. Anywhere else they go to the home page's sections. */
  home?: boolean;
  /** Local mode only. With files open and no key, Calls links to /files; with both, a third item Files does. Default: the key alone. */
  view?: NavView;
};

// Outlined, not filled: on the hosted copy the first thing a visitor does is call the demo agent (the band under the headline).
const SECONDARY_LINK =
  "inline-flex min-h-11 items-center justify-center rounded-md border border-report-line-strong bg-report-surface px-4 text-sm font-semibold hover:bg-report-calm-mark focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";
const LINK = `inline-flex min-h-11 whitespace-nowrap items-center rounded-md px-2 text-sm font-medium ${FOCUS}`;

/** The GitHub mark. Lucide has no brand icons, so it is drawn here; it takes its colour from the text around it. */
function GitHubMark() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-6" fill="currentColor">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 2-.27c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

/** Two short bars of unequal length, stacked: what was said over what was done. The top bar takes the ink colour, the bottom one the accent. */
export function WordmarkMark() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-4" fill="none">
      <rect x="1" y="3" width="14" height="4" rx="1" className="fill-report-ink" />
      <rect x="1" y="9" width="9" height="4" rx="1" className="fill-report-accent" />
    </svg>
  );
}

export function ProductNav({ current, section, right, className = "mb-10 sm:mb-14", hosted = false, home = false, view = "retell" }: Props) {
  const anchor = (id: string) => `${home ? "" : "/"}#${id}`;
  const item = (id: "calls" | "test-call" | "files" | "callbacks" | "settings", href: string, label: string) => {
    const page = current === id;
    const here = page || (id === "calls" && section === "calls");
    return (
      <Link href={href} aria-current={page ? "page" : here ? "true" : undefined} className={`${LINK} ${here ? "text-report-accent" : "text-report-ink-2 hover:text-report-ink"}`}>
        {label}
      </Link>
    );
  };
  return (
    <header className={`-mt-3 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1">
        <div className="flex flex-wrap items-center gap-x-4">
          <Link href="/" className={`inline-flex min-h-11 items-center gap-2 rounded-md font-display text-[18px] font-semibold tracking-[-0.01em] text-report-ink ${FOCUS}`}>
            <WordmarkMark />
            {PAGE_NAME}
          </Link>
          {/* A hosted copy has one page, and the name already goes to it: no second link to the same place. */}
          <nav aria-label={NAV_WORDS.label} hidden={hosted} className="flex flex-wrap items-center gap-x-1">
            {hosted || view === "none" ? null : item("calls", view === "files" ? "/files" : "/", NAV_WORDS.calls)}
            {!hosted && view === "both" ? item("files", "/files", NAV_WORDS.files) : null}
            {hosted || view === "files" || view === "none" ? null : item("test-call", "/test-call", NAV_WORDS.testCall)}
            {hosted ? null : item("callbacks", "/callbacks", NAV_WORDS.callbacks)}
            {hosted ? null : item("settings", "/settings", NAV_WORDS.settings)}
          </nav>
        </div>
        {hosted ? (
          <div className="flex items-center gap-x-1 sm:gap-x-2">
            <nav aria-label={SAMPLE_WORDS.navLabel} className="flex items-center gap-x-1">
              <a href={anchor("samples")} className={`${LINK} max-sm:hidden text-report-ink-2 hover:text-report-ink`}>
                {SAMPLE_WORDS.navSamples}
              </a>
              <a href={anchor("call")} className={`${LINK} max-sm:hidden text-report-ink-2 hover:text-report-ink`}>
                {SAMPLE_WORDS.navCall}
              </a>
              {item("callbacks", "/callbacks", NAV_WORDS.callbacks)}
            </nav>
            <a
              href={REPO_URL}
              aria-label={SAMPLE_WORDS.codeLabel}
              title={SAMPLE_WORDS.codeLabel}
              className={`inline-flex size-11 items-center justify-center rounded-md text-report-ink-2 hover:text-report-ink ${FOCUS}`}
            >
              <GitHubMark />
            </a>
            <a href={anchor("run")} className={SECONDARY_LINK}>
              {SAMPLE_WORDS.runIt}
            </a>
          </div>
        ) : (
          (right === undefined ? <p className="text-[13px] text-report-muted">{view === "files" ? FILES_WORDS.navNote : view === "none" ? LIST_WORDS.notConnected : LIST_WORDS.connected}</p> : right)
        )}
      </div>
    </header>
  );
}
