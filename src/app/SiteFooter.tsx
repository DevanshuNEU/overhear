// The footer on every page: the name and licence, then Privacy, How it works, GitHub and Contact. It has no email
// address and no personal name: Contact is the repository's new-issue page. It sits in the root layout, on its own
// light surface, so each screen keeps its own shell above it.
import Link from "next/link";
import { isLocalMode } from "@/pull/local";
import { PAGE_NAME } from "@/report/labels";
import { WordmarkMark } from "./ProductNav";
import { CONTACT_URL, REPO_URL, SAMPLE_WORDS } from "./sampleListWords";

const LINK =
  "inline-flex min-h-11 items-center rounded-md px-1 text-report-ink-2 underline underline-offset-2 hover:text-report-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

export function SiteFooter() {
  // The home page of a local copy is the connect screen, which has no "How it works" section: the README has one.
  const how = isLocalMode() ? `${REPO_URL}#readme` : "/#how-it-works";
  return (
    <div className="report bg-report-canvas font-sans text-report-ink">
      <footer className="mx-auto flex max-w-[1224px] flex-col gap-x-6 gap-y-3 border-t border-report-line px-4 py-6 text-sm text-report-muted sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:px-6">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-2 font-display text-[16px] font-semibold text-report-ink">
            <WordmarkMark />
            {PAGE_NAME}
          </span>
          <p>{SAMPLE_WORDS.footerLicense}</p>
        </div>
        <nav aria-label={SAMPLE_WORDS.footerLabel} className="flex flex-wrap items-center gap-x-3">
          <Link href="/privacy" className={LINK}>
            {SAMPLE_WORDS.footerPrivacy}
          </Link>
          <a href={how} className={LINK}>
            {SAMPLE_WORDS.footerHow}
          </a>
          <a href={REPO_URL} className={LINK}>
            {SAMPLE_WORDS.github}
          </a>
          <a href={CONTACT_URL} className={LINK}>
            {SAMPLE_WORDS.footerContact}
          </a>
        </nav>
      </footer>
    </div>
  );
}
