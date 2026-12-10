// Shared source of truth for the demo clinic's doctors. The seed creates exactly these providers and the demo call band
// names them to the caller, so a doctor shown on the page is one the agent can actually book. ensureDemoData tops up
// slots for whichever providers the seed created. All synthetic.
//
// odProvNum and odOp map each doctor onto Open Dental's public test database, which has operatories 1 to 6 and the
// providers 1 DOC1, 2 HYG1, 3 DOC2, 4 HYG2. Op 1 belongs to dentist 1 and Op 2 to dentist 3. Op 3 is "Doctor Overflow".
// The demo has three doctors and the test database two dentists, so Dr. Torres gets the overflow operatory (under
// dentist 1), and no two demo doctors ever share an operatory. The writer still checks the operatory's day before every
// booking.
export interface DemoProvider {
  name: string;
  specialty: string;
  odProvNum: number;
  odOp: number;
}

export const DEMO_PROVIDERS: DemoProvider[] = [
  { name: "Dr. Amara Osei", specialty: "Family Medicine", odProvNum: 1, odOp: 1 },
  { name: "Dr. Priya Nair", specialty: "Pediatrics", odProvNum: 3, odOp: 2 },
  { name: "Dr. Miguel Torres", specialty: "Internal Medicine", odProvNum: 1, odOp: 3 },
];

/** The mapping for a demo doctor by name, for a database seeded before the mapping existed. */
export function demoOdMapping(name: string): { odProvNum: number; odOp: number } | undefined {
  const p = DEMO_PROVIDERS.find((d) => d.name === name);
  return p ? { odProvNum: p.odProvNum, odOp: p.odOp } : undefined;
}
