// An in-memory Open Dental that also accepts writes, for the writer's tests. It wraps the read-only fake in
// src/schedule/opendental/fake.ts: reads go there, writes (POST and PUT) and the patient routes are answered here.
// Lives in src/clinic because src/schedule must stay GET only. Tests only. It never touches the network.
import { createFakeOpenDental } from "@/schedule/opendental/fake";
import { OPEN_DENTAL_BASE } from "@/schedule/opendental/client";
import { offsetMinutes } from "@/lib/clinic-time";

type Row = Record<string, unknown>;

/** A scripted answer for the next write (POST or PUT), used before the normal routes. */
export type WriteStep =
  | { status: number; body?: string }
  | "network" // fetch rejects before anything is applied
  | "hang" // never answers until aborted; nothing applied
  | { applyThen: "drop"; after?: () => void } // the write is applied, then the connection drops (the answer is lost)
  | { applyThen: "hang" } // the write is applied, then no answer ever comes
  | { applyThen: number }; // the write is applied, then the server answers with this status and no row

export type LoggedWrite = { method: string; path: string; body: Row; authorization: string | null };

const WALL_TZ = "America/Los_Angeles";

export function createWritableFakeOpenDental(options: { now?: () => number; developerKey?: string; customerKey?: string } = {}) {
  const now = options.now ?? Date.now;
  const base = createFakeOpenDental(options);
  const expectedAuth = options.developerKey === undefined ? null : `ODFHIR ${options.developerKey}/${options.customerKey ?? ""}`;
  const patients = new Map<number, Row>();
  const writes: LoggedWrite[] = [];
  const reads: string[] = [];
  const steps: WriteStep[] = [];
  let nextAptNum = 1000;
  let nextPatNum = 500;

  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });
  const pad = (n: number) => String(n).padStart(2, "0");

  /** "2027-03-14 06:00:00" (wall time) with the office zone's offset at that time, the way reads come back. */
  function withOffset(wall: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(wall);
    if (m === null) return wall;
    // The offset on that wall date, read at the same wall time taken as UTC and corrected once.
    const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    const off = offsetMinutes(new Date(guess + 8 * 3_600_000), WALL_TZ);
    const sign = off < 0 ? "-" : "+";
    return `${wall} ${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  }

  const stamp = () => withOffset(new Date(now() - 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " "));
  const rowsByNumber = new Map<number, Row>();
  const wallOf = (row: Row) => String(row.AptDateTime).slice(0, 19);

  function applyWrite(method: string, path: string, body: Row): Response {
    if (method === "POST" && path === "/patients") {
      if (typeof body.LName !== "string" || typeof body.FName !== "string" || typeof body.Birthdate !== "string") return json(400, "LName, FName and Birthdate are required.");
      const patNum = nextPatNum++;
      // As the real test database does: a Note sent with a new patient is silently dropped. ChartNumber is kept, in
      // full up to 20 characters.
      const { Note: dropped, ...kept } = body;
      void dropped;
      if (typeof kept.ChartNumber === "string" && kept.ChartNumber.length > 20) return json(400, "ChartNumber is too long.");
      const row = { PatNum: patNum, ...kept };
      patients.set(patNum, row);
      return json(201, row);
    }
    if (method === "POST" && path === "/appointments") {
      const wall = typeof body.AptDateTime === "string" ? body.AptDateTime : "";
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(wall)) return json(400, "AptDateTime format must be yyyy-MM-dd HH:mm:ss.");
      if (typeof body.PatNum !== "number" || !patients.has(body.PatNum)) return json(400, "PatNum does not exist.");
      const aptNum = nextAptNum++;
      const row: Row = {
        AptNum: aptNum, PatNum: body.PatNum, AptStatus: "Scheduled", Op: body.Op ?? 0, ProvNum: body.ProvNum ?? 0,
        Pattern: typeof body.Pattern === "string" ? body.Pattern : "/XX/", // the office's default is 20 minutes
        Note: body.Note ?? "", AptDateTime: withOffset(wall), DateTStamp: stamp(), SecDateTEntry: stamp(),
      };
      rowsByNumber.set(aptNum, row);
      base.upsert(row);
      return json(201, row);
    }
    const putPatient = /^\/patients\/(\d+)$/.exec(path);
    if (method === "PUT" && putPatient) {
      const row = patients.get(Number(putPatient[1]));
      if (!row) return json(404, "Patient not found.");
      const next = { ...row, ...body };
      patients.set(Number(putPatient[1]), next);
      return json(200, next);
    }
    const put = /^\/appointments\/(\d+)(\/Break)?$/.exec(path);
    if (method === "PUT" && put) {
      const aptNum = Number(put[1]);
      const row = rowsByNumber.get(aptNum);
      if (!row) return json(404, "Appointment not found.");
      if (put[2]) {
        if (body.sendToUnscheduledList === undefined) return json(400, "sendToUnscheduledList is required.");
        if (body.breakType !== undefined) return json(400, "breakType is not accepted in this office.");
        if (row.AptStatus !== "Scheduled") return json(400, "Only a Scheduled appointment can be broken.");
        const next = { ...row, AptStatus: "Broken", DateTStamp: stamp() };
        rowsByNumber.set(aptNum, next);
        base.upsert(next);
        return json(200, next);
      }
      const next: Row = { ...row, DateTStamp: stamp() };
      if (typeof body.AptDateTime === "string") {
        if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(body.AptDateTime)) return json(400, "AptDateTime format must be yyyy-MM-dd HH:mm:ss.");
        next.AptDateTime = withOffset(body.AptDateTime);
      }
      if (typeof body.Op === "number") next.Op = body.Op;
      if (typeof body.ProvNum === "number") next.ProvNum = body.ProvNum;
      rowsByNumber.set(aptNum, next);
      base.upsert(next);
      return json(200, next);
    }
    return json(404, "No such route.");
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.slice(new URL(OPEN_DENTAL_BASE).pathname.length);
    const headers = new Headers(init?.headers);
    if (method === "GET") {
      reads.push(path);
      const patient = /^\/patients\/(\d+)$/.exec(path);
      if (patient) {
        if (expectedAuth !== null && headers.get("authorization") !== expectedAuth) return json(401, "Unauthorized.");
        const row = patients.get(Number(patient[1]));
        return row ? json(200, row) : json(404, "Patient not found.");
      }
      return base.fetch(input, init);
    }
    let body: Row = {};
    try {
      body = init?.body ? (JSON.parse(String(init.body)) as Row) : {};
    } catch {
      return json(400, "Body is not JSON.");
    }
    writes.push({ method, path, body, authorization: headers.get("authorization") });
    const signal = init?.signal ?? undefined;
    const waitForAbort = () =>
      new Promise<never>((_, reject) => {
        const fail = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });
    if (expectedAuth !== null && headers.get("authorization") !== expectedAuth) return json(401, "Unauthorized.");
    const step = steps.shift();
    if (step === "network") throw new TypeError("fetch failed");
    if (step === "hang") return waitForAbort();
    if (step !== undefined && "applyThen" in step) {
      applyWrite(method, path, body);
      if (typeof step.applyThen === "string" && "after" in step) step.after?.();
      if (step.applyThen === "drop") throw new TypeError("fetch failed");
      if (step.applyThen === "hang") return waitForAbort();
      return new Response('"Server error."', { status: step.applyThen });
    }
    if (step !== undefined) return new Response(step.body ?? '"Scripted answer."', { status: step.status });
    return applyWrite(method, path, body);
  };

  return {
    fetch: fakeFetch,
    /** Every POST and PUT, in order, with its parsed body. */
    writes,
    /** Paths of every GET. */
    reads,
    /** Every request the read-only fake saw (reads only). */
    requests: base.requests,
    /** The next writes get these answers, in order. */
    scriptWrite(...next: WriteStep[]) {
      steps.push(...next);
    },
    /** Passed through: scripted answers for the next reads. */
    scriptRead: base.script,
    /** A row put there by someone else, as a stranger's booking. */
    addStranger(row: Row) {
      rowsByNumber.set(Number(row.AptNum), row);
      base.upsert(row);
    },
    /** The shared database being reset: every patient and appointment is gone. */
    reset() {
      for (const aptNum of rowsByNumber.keys()) base.remove(aptNum);
      rowsByNumber.clear();
      patients.clear();
    },
    /** Removes one patient, as a reset would. */
    removePatient: (patNum: number) => patients.delete(patNum),
    /** Puts a row in as someone else's, unlike ours (no overhear tag). */
    addPatient(row: Row) {
      patients.set(Number(row.PatNum), row);
    },
    patient: (patNum: number) => patients.get(patNum),
    appointment: (aptNum: number) => rowsByNumber.get(aptNum),
    wallOf,
    /** Changes a row as staff would, without a write from us. */
    setStatus(aptNum: number, status: string) {
      base.setStatus(aptNum, status);
      const row = rowsByNumber.get(aptNum);
      if (row) rowsByNumber.set(aptNum, { ...row, AptStatus: status });
    },
  };
}

export type WritableFakeOpenDental = ReturnType<typeof createWritableFakeOpenDental>;
