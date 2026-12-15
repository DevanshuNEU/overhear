// Every word on /privacy, the clinic's trust page. Each sentence states only what the code does today, and each section ends
// with the files that make it true (the "Checked against" links). The PR that changed it lists the file behind every claim.
// Real apostrophes, no dashes, sentence case. Paths are relative to the repo root; a test checks that each one exists.

/** One plain section: a first sentence that answers, then optional points and a closing paragraph, then the files behind it. */
export type PlainSection = {
  id: string;
  heading: string;
  answer: string;
  /** A short list of points, each one line of what goes where or what happens. */
  points?: readonly string[];
  /** Sentences after the list. */
  after?: readonly string[];
  /** Repo paths of the files that make the section true. */
  checked: readonly string[];
};

/** One thing kept in the Overhear folder. */
export type SavedFile = { name: string; holds: string; remove: string };

const leave: PlainSection = {
  id: "leave",
  heading: "Does patient information leave your office?",
  answer: "Not to Overhear. On your own copy, the program runs on your computer and sends patient information to two services, both with keys you paste in.",
  points: [
    "To Retell: your key, to list your agents and fetch the calls you already keep there. A test call from the Test call page also sends your microphone to Retell. The audio goes through Retell’s media service (LiveKit cloud), and the call may use a Google STUN server to connect. Only the audio carries what was said.",
    "To Open Dental: read requests with your two keys. A request names an appointment number or a patient number, which already live in Open Dental.",
    "To Overhear: nothing. The project runs no server that your copy sends anything to.",
  ],
  after: [
    "Your copy answers only requests that come from your own computer.",
    "Next.js, the framework Overhear runs on, asks registry.npmjs.org for the latest version of itself when the first page loads. That request carries no call data.",
  ],
  checked: ["src/pull/local.ts", "src/pull/retell-source.ts", "src/schedule/opendental/client.ts"],
};

const baa: PlainSection = {
  id: "baa",
  heading: "Do you need a BAA with Overhear?",
  answer: "Overhear is an open-source tool, and the project does not sign BAAs today.",
  points: [
    "On your own copy, calls and schedule reads stay on your computer, and the project never receives them.",
    "Overhear does not change your agreements with Retell or Open Dental.",
    "The hosted demo has no BAA. Do not use it with real patient information.",
  ],
  after: ["This is not legal advice. Ask whoever handles compliance for your practice."],
  checked: ["LICENSE", "src/pull/local.ts", "src/callbacks/client-store.ts"],
};

const openDental: PlainSection = {
  id: "open-dental",
  heading: "What Overhear does in Open Dental",
  answer: "On your own copy, it only reads. The reader that checks bookings sends GET requests and nothing else, and a test in the repo fails if its code could send anything more. Only the hosted demo’s clinic writes, and only into Open Dental’s public test database.",
  points: [
    "One appointment by its number, for each booking the agent promised on a call.",
    "That appointment’s history, when it looks missing, to tell a removed booking from one never made.",
    "One patient’s appointments in a range of dates, when you mark a call-back row Rebooked.",
    "The list of your providers, about every five minutes, and sooner after a read that failed. Each read is several requests.",
    "When you save your Open Dental keys, one request for appointment 9999999999, which does not exist, to check that the keys work.",
  ],
  after: [
    "For each customer key, Overhear sends one request at a time to your Open Dental. A read, a call-back recheck or a check of pasted keys waits at least 5 seconds after the request before it, and all three share one line, so none of them runs beside another. There are two exceptions. A check of pasted keys that directly follows another check of pasted keys is not held back. And Disconnect and Remove everything clear the line, so a read already under way can overlap the next one. A read that fails is tried again a few times, then shown as one Overhear couldn’t check. It is never shown as a missing booking.",
    "Reads start only when you open the call list, a call or the call-back list, or while a pull of calls runs. A round that has started finishes, and rounds start at most 15 seconds apart. The morning read of a visit day happens on the first round after 6 am, practice time. There is no background service.",
    "Open Dental sends the whole appointment row, note included. Overhear does not save the note.",
  ],
  checked: ["src/schedule/opendental/client.ts", "src/schedule/boundaries.test.ts", "src/local-schedule/tick.ts", "src/schedule/to-evidence.ts"],
};

const saved: PlainSection = {
  id: "saved",
  heading: "What is saved on this computer",
  answer: "A folder called .overhear in your home folder, or the folder named by OVERHEAR_HOME.",
  after: [
    "The folder is closed to other accounts on this computer, and so is every file in it. Overhear will not save inside a folder that is part of a git repository.",
    "Disconnect on the call list, or in the Retell section of Settings, removes only the Retell key. Disconnect in the Open Dental section of Settings removes the Open Dental keys and the provider list. To remove all of it, use Remove everything Overhear saved at the bottom of the Settings page, in the nav: it removes both keys, the check files, the call-back files and the kept tests, and empties what Overhear holds in memory. It touches only Overhear’s own files, so your policy file (policy.json) and anything else you keep in that folder stay, and it does nothing in a folder Overhear itself would refuse to save in, such as one inside a git repository or open to other users. Your calls in Retell and your appointments in Open Dental are not touched.",
  ],
  checked: ["src/local-store/private-dir.ts", "src/schedule/check-file.ts", "src/callbacks/store.ts", "src/pinned/store.ts", "src/local-store/forget-all.ts"],
};

const names: PlainSection = {
  id: "names",
  heading: "Who sees patient names",
  answer: "On your own copy, anyone who can open a browser on your computer.",
  points: [
    "Overhear has no login. While it runs, any account signed in to the same computer, including a Remote Desktop user on a shared front-desk PC, can open every page and see every call.",
    "The calls Overhear fetches, and what it found in them, are held in memory only. Stopping Overhear or pressing Disconnect on the call list drops them. Up to 60 booking calls keep their full record in memory for a second look.",
    "Copy call id puts only the Retell call id on your clipboard. It holds no name and no address.",
    "Overhear refuses any request that doesn’t come from this computer, so a link to your own copy could not be opened by a vendor on another computer. That is why the button copies the id: your vendor can find the call in Retell by it.",
    "Calls from files you open on the Files page are held in memory too. Disconnect does not drop them. Clear on the Files page, or a restart, does.",
    "On the hosted call-back list, what you mark stays in your browser tab. The exception is marking your own demo row Rebooked: your browser then sends that row’s key and a time to the server every 30 seconds for up to 5 minutes, and the server keeps the row key and its answer in memory.",
  ],
  checked: ["src/pull/pull.ts", "src/pull/local.ts", "src/app/callbacks/CallbackDesk.tsx", "src/callbacks/client-store.ts"],
};

const demo: PlainSection = {
  id: "demo",
  heading: "The hosted demo",
  answer: "It has no BAA, so never use it with real patient information.",
  points: [
    "The demo clinic uses made-up patients. Its bookings go only into Open Dental’s public test database. Each booking is tagged as a demo booking, and the demo makes only a limited number each day.",
    "The demo never asks for a Retell key or for real patient details. Use the test patient shown beside the call button. If you say your own details on a call anyway, they are logged like the rest.",
    "Overhear keeps the result of your call in memory and shows it only to your browser. It is dropped once it is an hour old, the next time it is looked up, and a restart forgets it. Overhear does not write your call to disk or to a database. A cookie in your browser, kept for an hour, remembers which calls are yours.",
    "The demo clinic logs each request its phone assistant makes, including a name and date of birth a caller says, and the last four digits of the test patient’s phone number on file. The schedule readings taken after your call are stored too. Both are deleted once they are 24 hours old, and the cleanup runs every hour. The booking the call made also holds the call’s id, which is cleared once the booking is 24 hours old.",
    "Retell records calls on the demo account, and the account is the project’s own. Whoever runs the demo can open every recording and transcript.",
  ],
  checked: ["src/demo-call/store.ts", "src/demo/ensure.ts", "src/demo/retention.ts", "src/clinic/opendental-writer.ts", "src/demo-call/cookie.ts"],
};

const everywhere: PlainSection = {
  id: "everywhere",
  heading: "Everywhere",
  answer: "Overhear sends no call to an AI model. Its checks are plain code rules.",
  points: [
    "Overhear does not train AI models on calls.",
    "Its code has no analytics or tracking. On your own copy, it also turns off the anonymous usage reports of Next.js, the framework it runs on.",
  ],
  checked: ["src/engine/purity.test.ts", "src/engine/check.ts", "package.json"],
};

export const PRIVACY_WORDS = {
  title: "Privacy and HIPAA: where your patients’ information goes",
  headline: "Where your patients’ information goes",
  lead: "On a copy that runs on your own computer, your calls and schedule reads stay on that computer. Overhear, the project, never receives them. The hosted demo is for made-up patients only.",
  checkedLabel: "Checked against",
  repoBlobBase: "https://github.com/DevanshuNEU/overhear/blob/master/",
  sections: { leave, baa, openDental, saved, names, demo, everywhere },
  savedFilesLabel: "What each file holds, and how to remove it",
  savedFiles: [
    { name: "config.json", holds: "Your Retell key.", remove: "Remove it with Disconnect on the call list." },
    { name: "opendental.json", holds: "Your Open Dental developer key and customer key.", remove: "Remove it with Disconnect in the Open Dental section of Settings." },
    {
      name: "checks/providers.json",
      holds: "Your providers: their numbers and the names a caller could hear, such as Dr. Osei. No patients.",
      remove: "Remove it with Disconnect in the Open Dental section of Settings. A copy of the list also sits in each check file.",
    },
    {
      name: "checks/ (one file per booking)",
      holds:
        "The call id, the appointment number, the patient number, the practice time zone, the visit date, the call end time, the status and its history, the start time, the times Open Dental recorded, the provider and room numbers, and each read with its time. No patient name, phone number, appointment note or call text.",
      remove: "Delete the checks folder.",
    },
    {
      name: "callbacks/ (one file per row)",
      holds: "The row’s key and what the front desk did, each with a time. When a recheck finds the new visit, it also holds that visit’s day, time and doctor. No name, no phone number, no call text.",
      remove: "Delete the callbacks folder.",
    },
    {
      name: "pinned/ (one file per kept test)",
      holds: "Made only when you press Keep as a test on a call. A trimmed copy of that call: the transcript and the tool arguments and results. That can include a patient’s name, date of birth and health details. It also holds the note you type and what you confirmed. If you copy kept tests into a repository, as docs/pinned.md suggests for CI, anyone who can see that repository can read them.",
      remove: "Press Remove beside the kept test, or delete the pinned folder.",
    },
  ] satisfies readonly SavedFile[],
  contactBefore: "Questions? ",
  contactLink: "Open an issue on GitHub",
  contactAfter: ".",
} as const;

export type SectionKey = keyof typeof PRIVACY_WORDS.sections;

/** The sections in the order a hosted copy shows them: the demo first, because a visitor there is using it. */
export const HOSTED_ORDER: readonly SectionKey[] = ["demo", "leave", "baa", "openDental", "saved", "names", "everywhere"];
/** The order on a copy running on the clinic's own computer: its own sections first. */
export const LOCAL_ORDER: readonly SectionKey[] = ["leave", "baa", "openDental", "saved", "names", "demo", "everywhere"];
