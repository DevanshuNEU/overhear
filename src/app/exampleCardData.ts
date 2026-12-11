// The three example cards under the hero, worked out from the sample reports named in EXAMPLE_CARDS. The title comes
// from that list; the badge, the provenance tag, the quote, its time and the Did line all come from the sample itself.
import { demoSamples, sampleKind } from "@/demo-samples";
import type { Note, Verdict } from "@/report/schema";
import { claimView, firstBrokenFinding, firstSpokenFinding, type ClaimView } from "./claimCard";
import { EXAMPLE_CARDS, SAMPLE_WORDS } from "./sampleListWords";

export type ExampleCard = {
  callId: string;
  title: string;
  verdict: Verdict;
  notes: Note[];
  /** "Real call" or "Edited test case". */
  tag: string;
  claim: ClaimView;
  /** How many call experience problems the report lists, so the card can say so. */
  experienceProblems: number;
};

export function exampleCards(): ExampleCard[] {
  const samples = demoSamples();
  return EXAMPLE_CARDS.flatMap(({ id, title }) => {
    const report = samples.find((s) => s.report.callId === id)?.report;
    if (!report) return [];
    const picked = firstBrokenFinding(report) ?? firstSpokenFinding(report);
    const claim = picked ? claimView(report, picked, { decisive: true }) : undefined;
    const kind = sampleKind(id);
    return claim && kind ? [{ callId: id, title, verdict: report.verdict, notes: report.notes, tag: SAMPLE_WORDS.provenance[kind], claim, experienceProblems: report.experience.problems.length }] : [];
  });
}
