// npm run od:record -- [--apt 85,86] [--range yyyy-MM-dd[:yyyy-MM-dd]]
//
// Records Open Dental fixtures from OUR OWN rows on the public test database, into src/schedule/opendental/fixtures/.
// A row is ours only when its Note starts with "overhear-demo:". Every other row (the database is shared with other
// developers) is dropped before anything is written. Free text other than our tag is blanked.
// It sends GET requests only, through the reader's client, with the published test key (no stored key is read).
// Rerunning it writes the same file names, and leaves a file alone when only the server clock in it changed.
//
// Exit 0: something was recorded. Exit 1: nothing could be recorded. Exit 2: bad arguments.
import fs from "node:fs";
import path from "node:path";
import { createOpenDentalReader } from "@/schedule/opendental/client";
import { recordFixtures, sameButClock, type RecordRequest } from "@/schedule/opendental/record";

// The key Open Dental publishes for its test database (https://www.opendental.com/site/apisetup.html).
const TEST_KEYS = { developerKey: "NFF6i0KrXrxDkZHt", customerKey: "VzkmZEaUWOjnQX2z" };
const FIXTURES = path.join(__dirname, "..", "src", "schedule", "opendental", "fixtures");
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function parse(argv: string[]): RecordRequest | null {
  const request: RecordRequest = {};
  for (let i = 0; i < argv.length; i += 2) {
    const value = argv[i + 1];
    if (value === undefined) return null;
    if (argv[i] === "--apt") {
      const nums = value.split(",");
      if (!nums.every((n) => /^[1-9]\d{0,9}$/.test(n))) return null;
      request.aptNums = nums;
    } else if (argv[i] === "--range") {
      const [start, end = start] = value.split(":");
      if (!DATE.test(start) || !DATE.test(end) || end < start) return null;
      request.range = { start, end };
    } else return null;
  }
  return request.aptNums || request.range ? request : null;
}

async function main(argv: string[]): Promise<number> {
  const request = parse(argv);
  if (request === null) {
    process.stderr.write("Usage: npm run od:record -- [--apt 85,86] [--range yyyy-MM-dd[:yyyy-MM-dd]]\n");
    return 2;
  }
  const { files, notes } = await recordFixtures(createOpenDentalReader({ keys: TEST_KEYS }), request);
  for (const note of notes) process.stdout.write(`${note}\n`);
  fs.mkdirSync(FIXTURES, { recursive: true });
  for (const file of files) {
    const target = path.join(FIXTURES, `${file.name}.json`);
    if (fs.existsSync(target) && sameButClock(JSON.parse(fs.readFileSync(target, "utf8")), file.json)) {
      process.stdout.write(`unchanged ${file.name}.json\n`);
      continue;
    }
    fs.writeFileSync(target, JSON.stringify(file.json));
    process.stdout.write(`wrote ${file.name}.json\n`);
  }
  return files.length > 0 ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  () => {
    process.stderr.write("od:record failed unexpectedly.\n");
    process.exit(1);
  },
);
