// How the call sounded to the caller. It never changes the verdict: a problem here is a sentence the engine wrote and a
// link to the first agent turn it rests on, in plain ink with no status colour. With problems the section is open and
// lists them. With none it is one collapsed row that says what was checked. Only the checks that ran are named. No
// check ran, nothing shows.
import { useId } from "react";
import type { CallReport } from "@/report/schema";
import { SHOW_IN_CALL, experienceChecked, experienceLine, experienceLineFor } from "@/report/labels";
import { FoldRow } from "./FoldRow";

const LINK =
  "mt-0.5 block w-fit rounded py-1 text-[13px] text-report-accent underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-report-accent";

function Problem({ text, first }: { text: string; first: number }) {
  const id = useId();
  return (
    <li className="max-w-[62ch] break-words text-sm leading-snug text-report-ink">
      <span id={id}>{text}</span>
      {Number.isFinite(first) ? (
        <a href={`#item-${first}`} aria-describedby={id} className={LINK}>
          {SHOW_IN_CALL}
        </a>
      ) : null}
    </li>
  );
}

export function ExperienceSection({ report }: { report: CallReport }) {
  const headingId = useId();
  const { ran, problems } = report.experience;
  if (ran.length === 0) return null;
  if (problems.length === 0) return <FoldRow title={experienceLine(0)} detail={experienceChecked(ran)} />;
  return (
    <section aria-labelledby={headingId} className="border-t border-report-line pt-6">
      <h2 id={headingId} className="text-base font-semibold text-report-ink">
        {experienceLineFor(problems.length, report.verdict, report.notes)}
      </h2>
      <ul className="mt-3 space-y-3">
        {problems.map((p, i) => (
          <Problem key={i} text={p.text} first={Math.min(...p.seqs)} />
        ))}
      </ul>
      <p className="mt-3 max-w-[62ch] text-[13px] leading-snug text-report-muted">{experienceChecked(ran)}</p>
    </section>
  );
}
