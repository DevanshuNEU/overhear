// Shared source of truth for the demo test personas. Both the data setup
// (ensureDemoData) and the "Try it yourself" card render from this list, so a
// persona shown on the page is always one the caller can actually verify as.
// All synthetic. The first one shown leads the call sheet; the rest are there so a visitor can call as someone like
// them. Names are short and spelled the way they sound, so speech-to-text writes them down right, and every birth
// date is different, so two close names never share one. Patients from older lists stay in the database (setup only
// adds), so a page someone opened before still works.
export interface Persona {
  name: string;
  dob: string; // YYYY-MM-DD
}

export const DEMO_PERSONAS: Persona[] = [
  { name: "Devanshu Chicholikar", dob: "1994-07-14" },
  { name: "Maya Shah", dob: "1992-05-14" }, // India
  { name: "Arjun Mehta", dob: "1987-10-02" }, // India
  { name: "Diego Hernandez", dob: "1989-03-21" }, // Mexico
  { name: "Lucia Ramirez", dob: "1995-07-08" }, // Mexico
  { name: "Kofi Mensah", dob: "1984-12-03" }, // Ghana
  { name: "Zara Okafor", dob: "1993-02-26" }, // Nigeria
  { name: "Luca Rossi", dob: "1990-09-12" }, // Italy
  { name: "Lena Fischer", dob: "1986-06-19" }, // Germany
  { name: "Emily Carter", dob: "1997-01-30" }, // United States
  { name: "Oliver Hughes", dob: "1982-11-11" }, // United Kingdom
];
