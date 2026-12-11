// Every word on /privacy. Each sentence states only what the code does today; the PR that added it lists the file
// behind each claim. Real apostrophes, no dashes, sentence case.

export const PRIVACY_WORDS = {
  title: "Privacy: what Overhear does with your data",
  headline: "What Overhear does with your data.",
  intro: "Short and plain. If something here stops being true, this page changes in the same update.",
  sections: [
    {
      heading: "The hosted demo",
      items: [
        "The demo clinic uses made-up patients. Its bookings go only into Open Dental’s public test database. Each booking is tagged as a demo booking, and the demo makes only a limited number each day.",
        "The demo never asks for a Retell key or for real patient details. Use the test patient shown beside the call button. If you say your own details on a call anyway, they are logged like the rest.",
        "Overhear keeps the result of your call in memory and shows it only to your browser. It is dropped once it is an hour old, the next time it is looked up, and a restart forgets it. Overhear does not write your call to disk or to a database.",
        "The demo clinic logs each request its phone assistant makes, including a name and date of birth a caller says. The schedule readings taken after your call are stored too. Both are deleted once they are 24 hours old, and the cleanup runs every hour.",
        "Retell records calls on the demo account. That recording belongs to Retell, not to Overhear.",
      ],
    },
    {
      heading: "On your own computer",
      items: [
        "Local mode runs on your computer and answers only to your computer.",
        "Your Retell key is saved in a file in the .overhear folder of your home directory. Only you can read the folder and the file. The key goes only to Retell.",
        "Overhear fetches your calls from Retell and checks them on your computer.",
      ],
    },
    {
      heading: "Everywhere",
      items: [
        "Overhear does not train AI models on calls. Its checks are plain code rules, and it does not use an AI model to read a call.",
        "Overhear sends your call data nowhere else, and its code has no analytics or tracking.",
        "To check a booking, Overhear reads the Open Dental schedule. Its reader sends read requests and nothing else. Only the demo clinic writes, and only into the test database.",
      ],
    },
  ],
  contactBefore: "Questions or a problem? ",
  contactLink: "Open an issue on GitHub",
  contactAfter: ".",
} as const;
