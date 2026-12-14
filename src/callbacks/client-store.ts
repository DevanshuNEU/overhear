// Where the page keeps what the front desk did, by mode. Browser side.
// - "session" (the hosted copy): the browser's sessionStorage, one entry per row. What the front desk marks is not sent to the
//   server. The one exception is the schedule recheck after a demo row is marked Rebooked (recheck-client.ts): it posts the row's
//   key and a time to /api/demo-calls/<call>/recheck, and the server keeps the row key and the answer in memory
//   (recheck-run.ts). The host has no BAA, so the demo is for made-up patients only.
// - "local" (a copy on the clinic's own computer): the local API, which writes a 0600 file per row under OVERHEAR_HOME.
// Stored data from an older version or a damaged one is ignored, never an error.
import { EVENT_CAP, parseStoredEvents, type DeskEvent, type DeskEventType, type StoredEvent } from "./desk";

export type DeskStorageMode = "session" | "local";

export type DeskStorage = {
  /** Every stored event for these rows, tagged with its row. */
  load(keys: readonly string[]): Promise<DeskEvent[]>;
  /** Keeps one more event; false when it could not be kept. */
  append(key: string, event: StoredEvent): Promise<boolean>;
};

const PREFIX = "overhear:callbacks:";

function tag(key: string, events: StoredEvent[]): DeskEvent[] {
  return events.map((e) => ({ type: e.type as DeskEventType, key, atMs: e.atMs, ...(e.visit ? { visit: e.visit } : {}) }));
}

/** The storage for the hosted copy. `storage` is injectable for tests; without one, the window's sessionStorage. */
export function sessionDeskStorage(storage?: Storage): DeskStorage {
  const store = (): Storage | null => {
    try {
      return storage ?? window.sessionStorage;
    } catch {
      return null;
    }
  };
  const read = (s: Storage, key: string): StoredEvent[] => {
    try {
      const text = s.getItem(PREFIX + key);
      return text === null ? [] : parseStoredEvents(JSON.parse(text));
    } catch {
      return [];
    }
  };
  return {
    async load(keys) {
      const s = store();
      return s ? keys.flatMap((key) => tag(key, read(s, key))) : [];
    },
    async append(key, event) {
      const s = store();
      if (!s) return false;
      const events = read(s, key);
      if (events.length >= EVENT_CAP) return false;
      try {
        s.setItem(PREFIX + key, JSON.stringify([...events, event]));
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** The storage for a copy on this computer: the local API, one request per row. */
export function localDeskStorage(fetcher: typeof fetch = (...args) => fetch(...args)): DeskStorage {
  const url = (key: string) => `/api/callbacks/${encodeURIComponent(key)}`;
  return {
    async load(keys) {
      const lists = await Promise.all(
        keys.map(async (key) => {
          try {
            const res = await fetcher(url(key), { cache: "no-store" });
            if (!res.ok) return [];
            const body = (await res.json()) as { events?: unknown };
            return tag(key, parseStoredEvents(body.events));
          } catch {
            return [];
          }
        }),
      );
      return lists.flat();
    },
    async append(key, event) {
      try {
        const res = await fetcher(url(key), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event) });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

export const deskStorageFor = (mode: DeskStorageMode): DeskStorage => (mode === "local" ? localDeskStorage() : sessionDeskStorage());
