// A counter that goes up each time "Remove everything Overhear saved" runs (src/local-store/forget-all.ts). Work that began
// before a removal (the schedule tick) remembers the number it started under and saves nothing once the number has moved,
// so a read that was in flight cannot write a check back into a copy that has just been emptied. Kept on globalThis so a
// dev reload does not reset it.
const SLOT = Symbol.for("overhear.removalEpoch");

const holder = (): { n: number } => {
  const g = globalThis as unknown as Record<symbol, { n: number } | undefined>;
  return (g[SLOT] ??= { n: 0 });
};

/** The current number. Read it when work starts. */
export const removalEpoch = (): number => holder().n;

/** Called once at the start of a removal. */
export function startRemoval(): number {
  return ++holder().n;
}
