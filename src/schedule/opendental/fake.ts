// An in-memory Open Dental for tests: a `fetch` that answers the way the public test database did when we probed it.
// It answers GET only, checks the auth header, and keeps a log of every request so a test can assert on them.
// Used by tests only. It never touches the network.
import { OD_TIME_FORMAT } from "./map";
import { OPEN_DENTAL_BASE } from "./client";

type Row = Record<string, unknown>;

/** One scripted answer, used before the normal routes. */
export type Step =
  | { status: number; body: string; headers?: Record<string, string> }
  | "network" // fetch rejects, as when the connection drops
  | "hang"; // never answers until the request is aborted

export type LoggedRequest = { method: string; url: string; authorization: string | null; atMs: number };

export const PAGE_SIZE = 100;

/** A fake clock for the client: `sleep` advances it, so tests never wait. */
export function fakeClock(start = 1_800_000_000_000) {
  let t = start;
  const sleeps: number[] = [];
  return {
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
    sleeps,
  };
}

/** A row like the ones Open Dental returned, with times in the -08:00 office zone. */
export function appointmentRow(aptNum: number, over: Row = {}): Row {
  return {
    AptNum: aptNum,
    PatNum: 34,
    AptStatus: "Scheduled",
    Op: 1,
    Note: "overhear-demo:fake",
    Pattern: "/XX/",
    ProvNum: 1,
    AptDateTime: "2026-12-19 10:20:00 -08:00",
    DateTStamp: "2026-12-09 21:41:45 -08:00",
    SecDateTEntry: "2026-12-09 21:41:45 -08:00",
    ...over,
  };
}

/** A provider row in the shape of GET /providers. SYNTHETIC values in the field names the test database uses (checked 2026-12-11). */
export function providerRow(provNum: number, over: Row = {}): Row {
  return { ProvNum: provNum, Abbr: `DOC${provNum}`, FName: "Test", LName: `Provider${provNum}`, IsHidden: "false", ...over };
}

const dayOf = (row: Row) => String(row.AptDateTime).slice(0, 10);

export function createFakeOpenDental(options: { now?: () => number; developerKey?: string; customerKey?: string } = {}) {
  const now = options.now ?? Date.now;
  const rows = new Map<number, Row | null>();
  const history = new Map<number, Row[]>();
  let providerList: Row[] = [];
  const requests: LoggedRequest[] = [];
  const script: Step[] = [];
  const state = { officeOffline: false, delayMs: 0 };
  const expectedAuth = options.developerKey === undefined ? null : `ODFHIR ${options.developerKey}/${options.customerKey ?? ""}`;

  const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status });

  /** Times lose their offset unless the request asked for DateTimeFormatString, as the real server does. */
  const render = (row: Row, withOffset: boolean, serverNow: number): Row => {
    const out: Row = { serverDateTime: stamp(serverNow), ...row };
    if (withOffset) return out;
    for (const [k, v] of Object.entries(out)) {
      if (typeof v === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}$/.test(v)) out[k] = v.slice(0, 19);
    }
    return out;
  };

  const stamp = (ms: number) => new Date(ms - 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ") + " -08:00";

  async function route(url: URL): Promise<Response> {
    if (state.officeOffline) return json(400, "The office server is not responding.");
    const withOffset = url.searchParams.get("DateTimeFormatString") === OD_TIME_FORMAT;
    const path = url.pathname.slice(new URL(OPEN_DENTAL_BASE).pathname.length);
    const serverNow = now();
    const byNumber = /^\/appointments\/(\d+)$/.exec(path);
    if (byNumber) {
      const row = rows.get(Number(byNumber[1]));
      return row ? json(200, render(row, withOffset, serverNow)) : json(404, "Appointment not found.");
    }
    if (path === "/appointments") {
      const start = url.searchParams.get("dateStart");
      const end = url.searchParams.get("dateEnd");
      for (const [name, value] of [["dateStart", start], ["dateEnd", end]] as const) {
        if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return json(400, `${name} format must be yyyy-MM-dd.`);
      }
      const offset = Number(url.searchParams.get("Offset") ?? "0");
      const patNum = url.searchParams.get("PatNum");
      const inRange = [...rows.values()].filter((r): r is Row => r !== null)
        .filter((r) => patNum === null || String(r.PatNum) === patNum)
        .filter((r) => dayOf(r) >= start! && dayOf(r) <= end!)
        .sort((a, b) => Number(a.AptNum) - Number(b.AptNum));
      return json(200, inRange.slice(offset, offset + PAGE_SIZE).map((r) => render(r, withOffset, serverNow)));
    }
    if (path === "/histappointments") {
      const aptNum = Number(url.searchParams.get("AptNum"));
      return json(200, history.get(aptNum) ?? []);
    }
    if (path === "/providers") {
      const offset = Number(url.searchParams.get("Offset") ?? "0");
      return json(200, providerList.slice(offset, offset + PAGE_SIZE));
    }
    return json(404, "No such route.");
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    requests.push({ method, url: url.href, authorization: headers.get("authorization"), atMs: now() });
    const signal = init?.signal ?? undefined;
    const waitForAbort = () =>
      new Promise<never>((_, reject) => {
        const fail = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        if (signal?.aborted) fail();
        else signal?.addEventListener("abort", fail, { once: true });
      });

    const step = script.shift();
    if (step === "hang") return waitForAbort();
    if (step === "network") throw new TypeError("fetch failed");
    if (state.delayMs > 0) {
      await Promise.race([new Promise((r) => setTimeout(r, state.delayMs)), waitForAbort()]);
    }
    if (step !== undefined) return new Response(step.body, { status: step.status, headers: step.headers });
    if (method !== "GET") return new Response('"Method not allowed."', { status: 405 });
    if (expectedAuth !== null && headers.get("authorization") !== expectedAuth) return json(401, "Unauthorized.");
    return route(url);
  };

  return {
    fetch: fakeFetch,
    requests,
    /** Adds or replaces an appointment, and records a history row for it. */
    upsert(row: Row) {
      const aptNum = Number(row.AptNum);
      const existed = rows.get(aptNum) != null;
      rows.set(aptNum, row);
      const list = history.get(aptNum) ?? [];
      list.push({ HistApptAction: existed ? "Changed" : "Created", ApptSource: "EConnector", ...row });
      history.set(aptNum, list);
    },
    /** Changes the status, as staff or a patient would, and moves the change stamp. */
    setStatus(aptNum: number, status: string) {
      const row = rows.get(aptNum);
      if (!row) throw new Error(`No appointment ${aptNum} in the fake.`);
      this.upsert({ ...row, AptStatus: status, DateTStamp: stamp(now()) });
    },
    /** Removes the row: the next read of it is a 404. History stays, as it does in Open Dental. */
    remove(aptNum: number) {
      rows.set(aptNum, null);
    },
    historyOf: (aptNum: number) => history.get(aptNum) ?? [],
    /** The practice's providers, as GET /providers answers (an empty list until set). */
    setProviders(rows: Row[]) {
      providerList = rows;
    },
    /** The next requests get these answers, in order, before any normal route. */
    script(...steps: Step[]) {
      script.push(...steps);
    },
    /** While true every read is a 400 that names no parameter: the office server is off. */
    setOfficeOffline(off: boolean) {
      state.officeOffline = off;
    },
    /** Every answer takes this long (real time). */
    setDelay(ms: number) {
      state.delayMs = ms;
    },
  };
}

export type FakeOpenDental = ReturnType<typeof createFakeOpenDental>;
