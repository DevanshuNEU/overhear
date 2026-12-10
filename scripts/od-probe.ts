// npm run od:probe -- <AptNum> [yyyy-MM-dd]
//
// A read-only probe of Open Dental's public test database. It reads one appointment by number and lists one day (the
// appointment's own day when no date is given), and prints only status codes, AptStatus, AptDateTime and serverDateTime.
// It sends GET requests only, uses the published test key (no stored key is read), and prints no note and no patient.
// The test database is shared with other developers, so rows may change or vanish at any time.
//
// Exit 0: both reads were made. Exit 1: a read could not be made. Exit 2: bad arguments.
import { createOpenDentalReader } from "@/schedule/opendental/client";

// The key Open Dental publishes for its test database (https://www.opendental.com/site/apisetup.html).
const TEST_KEYS = { developerKey: "NFF6i0KrXrxDkZHt", customerKey: "VzkmZEaUWOjnQX2z" };

async function main(argv: string[]): Promise<number> {
  const [aptNum, dateArg] = argv;
  if (!aptNum || !/^\d{1,10}$/.test(aptNum) || (dateArg !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(dateArg))) {
    process.stderr.write("Usage: npm run od:probe -- <AptNum> [yyyy-MM-dd]\n");
    return 2;
  }
  const reader = createOpenDentalReader({ keys: TEST_KEYS });
  let code = 0;

  const one = await reader.readById(aptNum);
  if (one.outcome === "found") {
    process.stdout.write(`by number ${aptNum}: found, AptStatus ${one.status}, AptDateTime ${startText(one.startLocal, one.startOffsetMinutes)}, serverDateTime ${one.serverTimeMs === null ? "none" : new Date(one.serverTimeMs).toISOString()}\n`);
  } else if (one.outcome === "absent") {
    process.stdout.write(`by number ${aptNum}: absent (404 Appointment not found)\n`);
  } else {
    process.stdout.write(`by number ${aptNum}: could not read (${one.reason})\n`);
    code = 1;
  }

  const day = dateArg ?? (one.outcome === "found" ? (one.startLocal?.slice(0, 10) ?? null) : null);
  if (day === null) {
    process.stdout.write("day list: skipped (no date given and the appointment was not found)\n");
    return code;
  }
  const list = await reader.listDay(day);
  if (list.outcome === "listed") {
    process.stdout.write(`day ${day}: ${list.reads.length} appointment(s)\n`);
    for (const r of list.reads) {
      if (r.outcome === "found") process.stdout.write(`  AptNum ${r.recordId}: AptStatus ${r.status}, AptDateTime ${startText(r.startLocal, r.startOffsetMinutes)}\n`);
      else process.stdout.write("  one row could not be read\n");
    }
  } else {
    process.stdout.write(`day ${day}: could not read (${list.reason})\n`);
    code = 1;
  }
  return code;
}

function startText(local: string | null, offsetMinutes: number | null): string {
  return local === null || offsetMinutes === null ? "empty" : `${local} ${offsetText(offsetMinutes)}`;
}

function offsetText(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  () => {
    process.stderr.write("od:probe failed unexpectedly.\n");
    process.exit(1);
  },
);
