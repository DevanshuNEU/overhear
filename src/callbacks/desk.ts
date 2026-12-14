// What the front desk has done with each row of the "Patients to call back" list, as a pure reducer over events. A row is
// keyed by its row key from rows.ts (`<callId>:<contract>:<findingIndex>`). The events are the whole record: the status of
// a row is worked out from them, so two screens that hold the same events show the same list. No clock in here: every event
// carries its own time. Accounts do not exist yet, so an event holds no person.
import type { DeskView } from "./rows";

export const EVENT_TYPES = ["claimed", "handed_back", "left_message", "couldnt_reach", "rebooked", "false_alarm", "sent_to_vendor", "recheck_found", "recheck_missing", "recheck_again", "reopened"] as const;
export type DeskEventType = (typeof EVENT_TYPES)[number];

/** The most events kept for one row. A longer list is refused when written and cut when read. */
export const EVENT_CAP = 50;

/** The visit a recheck found, in words ("Monday, December 14 at 9:00 AM with Dr. Nair"): names a time and a doctor, never a patient. */
const VISIT_WORDS = /^[\p{L}\p{N} ,.:'-]{1,100}$/u;
export const isVisitWords = (v: unknown): v is string => typeof v === "string" && VISIT_WORDS.test(v);

export type DeskEvent = { type: DeskEventType; key: string; atMs: number; /** Only on recheck_found. */ visit?: string };
/** An event without its row, as stored per row. */
export type StoredEvent = { type: DeskEventType; atMs: number; visit?: string };

export type RowStatus = "open" | "claimed" | "left_message" | "couldnt_reach" | "rebooked_checking" | "rebooked_missing" | "rebooked_found" | "false_alarm";

export type RowDesk = {
  status: RowStatus;
  /** The last outcome noted on a row that is still open: it stays on the row so the next person sees it. */
  outcome?: { type: "left_message" | "couldnt_reach"; atMs: number };
  claimedAtMs?: number;
  /** When the row was closed (rebooked or marked already on the schedule). A recheck counts only visits entered after it. */
  closedAtMs?: number;
  /** The visit the recheck found, in words. Present exactly when the status is rebooked_found. */
  foundVisit?: string;
  /** When the report link was sent to the vendor. */
  vendorAtMs?: number;
};

export type DeskState = Readonly<Record<string, RowDesk>>;

const OPEN: RowDesk = { status: "open" };

export const isEventType = (v: unknown): v is DeskEventType => typeof v === "string" && (EVENT_TYPES as readonly string[]).includes(v);
export const isClosedStatus = (s: RowStatus): boolean => s === "rebooked_checking" || s === "rebooked_missing" || s === "rebooked_found" || s === "false_alarm";
/** A rebooked row whose visit has not been found: Overhear is looking, or looked and did not see it. */
export const isWaitingStatus = (s: RowStatus): boolean => s === "rebooked_checking" || s === "rebooked_missing";

/** The state of one row, open when nothing was done. */
export const deskRow = (state: DeskState, key: string): RowDesk => state[key] ?? OPEN;

/** The row without its claim time. */
function unclaimed(row: RowDesk): Omit<RowDesk, "claimedAtMs"> {
  const { claimedAtMs, ...rest } = row;
  void claimedAtMs;
  return rest;
}

/** The row without its closing time and found visit: back where it stood before it was closed. */
function reopened(row: RowDesk): RowDesk {
  const { closedAtMs, foundVisit, ...rest } = row;
  void closedAtMs;
  void foundVisit;
  return { ...rest, status: "open" };
}

function step(row: RowDesk, type: DeskEventType, atMs: number, visit?: string): RowDesk {
  // A rebooked row that has not been found is still open to the recheck, and to being reopened.
  if (isWaitingStatus(row.status)) {
    switch (type) {
      case "recheck_found":
        return visit !== undefined ? { ...row, status: "rebooked_found", foundVisit: visit } : row;
      case "recheck_missing":
        return row.status === "rebooked_checking" ? { ...row, status: "rebooked_missing" } : row;
      case "recheck_again":
        return row.status === "rebooked_missing" ? { ...row, status: "rebooked_checking" } : row;
      case "reopened":
        return reopened(row);
      default:
        return row;
    }
  }
  // A row marked already on the schedule can be undone: it reopens.
  if (row.status === "false_alarm") return type === "reopened" ? reopened(row) : type === "sent_to_vendor" && row.vendorAtMs === undefined ? { ...row, vendorAtMs: atMs } : row;
  if (isClosedStatus(row.status)) return row;
  switch (type) {
    case "claimed":
      return row.status === "claimed" ? row : { ...row, status: "claimed", claimedAtMs: atMs };
    case "handed_back":
      return row.status === "claimed" ? { ...unclaimed(row), status: row.outcome?.type ?? "open" } : row;
    case "left_message":
    case "couldnt_reach":
      return row.status === "claimed" ? { ...unclaimed(row), status: type, outcome: { type, atMs } } : row;
    case "rebooked":
      return row.status === "claimed" ? { ...unclaimed(row), status: "rebooked_checking", closedAtMs: atMs } : row;
    case "false_alarm":
      return { ...unclaimed(row), status: "false_alarm", closedAtMs: atMs };
    case "sent_to_vendor":
      return row.vendorAtMs === undefined ? { ...row, vendorAtMs: atMs } : row;
    default:
      return row;
  }
}

/** One more event. An event of an unknown type, or one that makes no sense for the row's status, changes nothing. */
export function reduceDesk(state: DeskState, event: DeskEvent): DeskState {
  if (!isEventType(event.type) || typeof event.key !== "string" || !Number.isFinite(event.atMs)) return state;
  const before = deskRow(state, event.key);
  const after = step(before, event.type, event.atMs, isVisitWords(event.visit) ? event.visit : undefined);
  return after === before ? state : { ...state, [event.key]: after };
}

/** The state after every event, in order. */
export function deskState(events: readonly DeskEvent[]): DeskState {
  return events.reduce<DeskState>(reduceDesk, {});
}

/** The hook callbackList takes: a closed row leaves the list. */
export function deskView(state: DeskState): DeskView {
  return { isClosed: (key) => isClosedStatus(deskRow(state, key).status) };
}

/** One stored event from untrusted data, or null. */
export function parseStoredEvent(raw: unknown): StoredEvent | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { type, atMs, visit } = raw as Record<string, unknown>;
  if (!isEventType(type) || typeof atMs !== "number" || !Number.isSafeInteger(atMs) || atMs <= 0) return null;
  // The visit belongs to a found recheck and to nothing else; a found recheck without one is not an event.
  if (type === "recheck_found") return isVisitWords(visit) ? { type, atMs, visit } : null;
  return { type, atMs };
}

/** The events in a stored list. Corrupt or old items are dropped, and a list over the cap is cut. */
export function parseStoredEvents(raw: unknown): StoredEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: StoredEvent[] = [];
  for (const item of raw) {
    const event = parseStoredEvent(item);
    if (event) out.push(event);
    if (out.length === EVENT_CAP) break;
  }
  return out;
}
