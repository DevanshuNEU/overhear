// What the front desk has done with each row of the "Patients to call back" list, as a pure reducer over events. A row is
// keyed by its row key from rows.ts (`<callId>:<contract>:<findingIndex>`). The events are the whole record: the status of
// a row is worked out from them, so two screens that hold the same events show the same list. No clock in here: every event
// carries its own time. Accounts do not exist yet, so an event holds no person.
import type { DeskView } from "./rows";

export const EVENT_TYPES = ["claimed", "handed_back", "left_message", "couldnt_reach", "rebooked", "false_alarm", "sent_to_vendor"] as const;
export type DeskEventType = (typeof EVENT_TYPES)[number];

/** The most events kept for one row. A longer list is refused when written and cut when read. */
export const EVENT_CAP = 50;

export type DeskEvent = { type: DeskEventType; key: string; atMs: number };
/** An event without its row, as stored per row. */
export type StoredEvent = { type: DeskEventType; atMs: number };

export type RowStatus = "open" | "claimed" | "left_message" | "couldnt_reach" | "rebooked_checking" | "false_alarm";

export type RowDesk = {
  status: RowStatus;
  /** The last outcome noted on a row that is still open: it stays on the row so the next person sees it. */
  outcome?: { type: "left_message" | "couldnt_reach"; atMs: number };
  claimedAtMs?: number;
  /** When the row was closed (rebooked or marked already on the schedule). */
  closedAtMs?: number;
  /** When the report link was sent to the vendor. */
  vendorAtMs?: number;
};

export type DeskState = Readonly<Record<string, RowDesk>>;

const OPEN: RowDesk = { status: "open" };

export const isEventType = (v: unknown): v is DeskEventType => typeof v === "string" && (EVENT_TYPES as readonly string[]).includes(v);
export const isClosedStatus = (s: RowStatus): boolean => s === "rebooked_checking" || s === "false_alarm";

/** The state of one row, open when nothing was done. */
export const deskRow = (state: DeskState, key: string): RowDesk => state[key] ?? OPEN;

/** The row without its claim time. */
function unclaimed(row: RowDesk): Omit<RowDesk, "claimedAtMs"> {
  const { claimedAtMs, ...rest } = row;
  void claimedAtMs;
  return rest;
}

function step(row: RowDesk, type: DeskEventType, atMs: number): RowDesk {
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
  }
}

/** One more event. An event of an unknown type, or one that makes no sense for the row's status, changes nothing. */
export function reduceDesk(state: DeskState, event: DeskEvent): DeskState {
  if (!isEventType(event.type) || typeof event.key !== "string" || !Number.isFinite(event.atMs)) return state;
  const before = deskRow(state, event.key);
  const after = step(before, event.type, event.atMs);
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
  const { type, atMs } = raw as Record<string, unknown>;
  if (!isEventType(type) || typeof atMs !== "number" || !Number.isSafeInteger(atMs) || atMs <= 0) return null;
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
