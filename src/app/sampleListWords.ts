// Every word the hosted sample list says that is not a verdict or a result label (those come from
// src/report/labels.ts). Real apostrophes, no dashes.

/** Where "Run it on your calls" goes: the README section that says how to run Overhear on your own calls. One line to change. */
/** The repository, for the Code link in the nav. */
export const REPO_URL = "https://github.com/DevanshuNEU/overhear";

export const RUN_IT_URL = "https://github.com/DevanshuNEU/overhear#run-it-on-your-calls";

export const SAMPLE_WORDS = {
  // The headline: the problem first, then what Overhear does about it.
  headline: "Catch the promises your voice agent breaks.",
  headlineNext: "Overhear puts what the agent told each caller next to what its tools did. Code decides the verdict, not an AI model.",
  listLabel: "Sample calls",
  heroNote: "Works with Retell and LiveKit Agents. Runs on your computer, so your calls never leave it.",

  // The description under a link to a sample report.
  previewDescription: "A sample report from Overhear.",

  // The card under the headline: one real broken promise, then the way in.
  cardLabel: "A real call to our demo clinic agent",
  cardSeeReport: "See the full report",
  cardOrCall: "or call the demo agent yourself",

  // Above the list: the count, then which calls are real and which are edits.
  countHeading: (failed: number, total: number) => `${failed} of ${total} sample ${total === 1 ? "call" : "calls"} failed.`,
  sourceNote: (real: number, edited: number) =>
    `${real} ${real === 1 ? "is a real call" : "are real calls"} to our demo agent. ${edited} ${edited === 1 ? "is an edit" : "are edits"} of them, each changed to test a different outcome, from the test suite.`,

  // After the length on each row, and on each sample report.
  kind: { real: "Real call", edit: "Edit" },
  reportNote: "A sample report from Overhear. It checks what a voice agent told each caller against what its tools did.",
  editNote: "An edit of a real call, changed to test a different outcome, for the test suite.",

  // The shell's right side.
  runIt: "Run it on your calls",
  codeLabel: "Overhear on GitHub",

  // Under a filter with no matches, then the way out.
  noMatches: {
    failed: "No failed sample calls.",
    needs_review: "No sample calls that need review.",
    passed: "No passed sample calls.",
    nothing_done: "No sample calls with nothing done.",
  },
  showAll: "Show all sample calls",

  // Under the list.
  footer: "Overhear runs on your computer with your Retell or LiveKit calls. Your calls never leave it.",
} as const;
