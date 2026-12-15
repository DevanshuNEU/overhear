// One rule for every clock time on a screen: it carries its zone, in short ("1:33 PM PT"). Two zones are in play, the clinic's
// (the schedule, the call-back list, a report) and this computer's (Settings, the front desk's clock), and a time with no label
// could be either. Pure, and safe to run on the server and in the browser: the zone is always given or read once from Intl.

/** The short name of a zone at an instant: "PT", "ET", "UTC", or the offset ("GMT+5:30") where a zone has no short name. */
export function zoneLabel(ms: number, timeZone?: string): string {
  const part = (style: "shortGeneric" | "short"): string | undefined => {
    try {
      return new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: style }).formatToParts(ms).find((p) => p.type === "timeZoneName")?.value;
    } catch {
      return undefined;
    }
  };
  if (timeZone === "UTC" || timeZone === "Etc/UTC") return "UTC";
  const generic = part("shortGeneric");
  if (generic !== undefined && /^[A-Z]{2,4}$/.test(generic)) return generic;
  return part("short") ?? "UTC";
}

/** A time already written out, with its zone after it: "1:33 PM" becomes "1:33 PM PT". */
export function withZone(text: string, ms: number, timeZone?: string): string {
  return `${text} ${zoneLabel(ms, timeZone)}`;
}

/** The zone this computer runs in, as an IANA name. Undefined when the runtime cannot say. */
export function machineZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}
