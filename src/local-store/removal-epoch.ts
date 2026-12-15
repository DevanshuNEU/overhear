// "Remove everything Overhear saved" (src/local-store/forget-all.ts) and the work that must not outlive it.
// - A counter goes up when a removal starts and again when it ends. Work that begins before a removal (the schedule tick, a pin
//   save, a call-back mark) remembers the number it started under and writes nothing once the number has moved.
// - A flag is up from the start of a removal to its end. While it is up, nothing new may start writing (a tick answers "busy").
// Kept on globalThis so a dev reload does not reset them.
const SLOT = Symbol.for("overhear.removalEpoch");

type Holder = { n: number; removing: number };

const holder = (): Holder => {
  const g = globalThis as unknown as Record<symbol, Holder | undefined>;
  return (g[SLOT] ??= { n: 0, removing: 0 });
};

/** The current number. Read it when work starts. */
export const removalEpoch = (): number => holder().n;

/** True while a removal is running. */
export const isRemoving = (): boolean => holder().removing > 0;

/** True when work that began under `epoch` may still write: no removal has started since, and none is running. */
export const mayWrite = (epoch: number): boolean => holder().n === epoch && holder().removing === 0;

/** Called once at the start of a removal. */
export function startRemoval(): number {
  const h = holder();
  h.removing += 1;
  return ++h.n;
}

/** Called once the files are gone, in a finally. The number moves again, so work that began during the removal stays shut out. */
export function finishRemoval(): number {
  const h = holder();
  h.removing = Math.max(0, h.removing - 1);
  return ++h.n;
}
