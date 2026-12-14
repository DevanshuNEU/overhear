// Every word the hosted home page says that is not a verdict or a result label (those come from
// src/report/labels.ts). Real apostrophes, no dashes.

/** The repository, for the GitHub link in the nav and the footer. */
export const REPO_URL = "https://github.com/DevanshuNEU/overhear";

/** The README section that says how to run Overhear on your own calls. One line to change. */
export const RUN_IT_URL = "https://github.com/DevanshuNEU/overhear#run-it-on-your-calls";

/** The four commands that start Overhear on your own calls, as the README gives them. The block shows them and the Copy button copies them. */
export const RUN_COMMANDS = ["git clone https://github.com/DevanshuNEU/overhear.git", "cd overhear", "npm ci", "npm run local"] as const;

/** The three example cards: which sample calls they show and the title each one gets. Everything else on a card (the quote, the time, the Did line, the badge, the tag) is read from the sample's own report. */
export const EXAMPLE_CARDS = [
  { id: "call_mut_spoken_time_one_hour_off", title: "Wrong time confirmed" },
  { id: "call_real_od_booked_on_schedule", title: "Booking found on the schedule" },
  { id: "call_sample_failed", title: "Transfer promised, none made" },
] as const;

/** The page that says what a policy file is. */
/** Where a reader sends a question or a problem: the repository's new-issue page. */
export const CONTACT_URL = "https://github.com/DevanshuNEU/overhear/issues/new";

export const POLICY_URL = "https://github.com/DevanshuNEU/overhear/blob/master/docs/policy.md";

export const SAMPLE_WORDS = {
  // The hero: the problem, then what Overhear does about it, then the way in.
  headline: "Check every appointment your AI assistant books.",
  sub: "For clinics whose AI phone assistant books appointments. Overhear checks that what it told the patient is on the Open Dental schedule, and lists the calls to follow up on.",
  heroNote: "Built for Retell. LiveKit support is in testing. Runs on your computer, so your calls stay there.",
  /** Said near every group of samples: whose calls these are. */
  madeUp: "The sample calls on this page are to a made-up clinic, with made-up patients.",
  seeReport: "See the full report",
  callDemo: "Call the demo agent",
  listLabel: "Sample calls",

  // The description under a link to a sample report.
  previewDescription: "A sample report from Overhear.",

  // The card beside the headline: one real broken promise.
  cardLabel: "A real call to our demo clinic assistant",
  cardLabelEdited: "A real call to our demo clinic assistant, edited so the booking fails",
  said: "Said",
  /** How the decisive Did line starts, by the kind of change the call made; "Saved" when the policy doesn't say. */
  committed: { book: "Booked", cancel: "Cancelled", reschedule: "Moved to", update: "Changed to", unknown: "Saved" },
  theTool: "The tool",
  /** What a compared field is called in a sentence, where its name in the report is not the word a person uses. */
  fieldWord: { provider: "doctor" } as Record<string, string>,
  did: "Did",

  // The three example cards.
  examplesHeading: "More sample calls.",
  examplesSub: "One is a real call edited so the time is wrong. One is a real call where the booking is on the Open Dental schedule. One is a real call where the assistant promised a nurse transfer and never made one. All are to a made-up clinic.",
  examplesLabel: "Example calls",
  provenance: { real: "Real call", edit: "Edited test case" },
  openReport: "Open the report",

  // "How it decides": three steps, then how the tools are found.
  decidesHeading: "How it works",
  decidesLabel: "How Overhear works",
  decidesSteps: [
    { bold: "Reads the call.", rest: " What the assistant said, and what it did in your systems, from Retell. LiveKit session reports are in testing." },
    { bold: "Finds what it promised.", rest: " Phrase rules, not an AI model, find what the assistant said it did: booked, cancelled, moved, transferred." },
    { bold: "Checks it against what happened.", rest: " For a booking on the demo, that is the schedule in Open Dental. When the call can’t show it either way, the result reads Couldn’t check." },
  ],
  decidesToolsBefore: "It works out what your assistant can do from the names it uses, or you can list them in a ",
  decidesPolicyLink: "setup file",
  decidesToolsAfter: ".",

  // The dashboard section: the count, then which calls are real and which are edits.
  dashboardHeading: (total: number) => `The dashboard, on ${total} sample ${total === 1 ? "call" : "calls"}.`,
  dashboardSub: (real: number, edited: number) =>
    `What you see on your own calls, with the ones that broke a promise first. The clinic is made up. ${real} ${real === 1 ? "is a real call" : "are real calls"} to our demo agent and ${edited} ${edited === 1 ? "is an edit" : "are edits"} of them.`,

  /** A quiet link under the dashboard heading to the call-back list. */
  callbackListLink: "See the morning call-back list",

  // After the length on each row of the list.
  kind: { real: "Real call", edit: "Edited test case" },

  // The nav.
  navLabel: "Sections",
  navSamples: "Sample calls",
  navCall: "Live call",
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

  // Run it on your own calls.
  runHeading: "Run it on your own calls.",
  runSub: "Use a Retell API key or LiveKit session reports. Overhear runs on your computer, so your key goes only to Retell and your calls never leave the machine.",
  runSteps: [
    { bold: "Start it", rest: " with the commands. You need Node 20.9 or newer." },
    { bold: "Paste your Retell API key,", rest: " or open your LiveKit session reports." },
    { bold: "Read your last 25 calls,", rest: " failed ones first, each with the proof." },
  ],
  fullSetup: "Full setup on GitHub",
  commandsLabel: "Commands to run Overhear",
  copy: "Copy",
  copied: "Copied",
  ciBefore: "In CI: ",
  ciCommand: "npm run check -- reports/",
  ciAfter: " exits 1 when any call broke a promise.",

  // The footer.
  footerLicense: "Open source under Apache 2.0.",
  github: "GitHub",
  skipToMain: "Skip to the main content",
  footerLabel: "About Overhear",
  footerPrivacy: "Privacy and HIPAA",
  footerHow: "How it works",
  footerContact: "Contact",

  // The page for an address that is not a page.
  notFound: "There’s no page here.",
  notFoundLink: "Go to the sample calls",
  notFoundLocalLink: "Go to your calls",
} as const;
