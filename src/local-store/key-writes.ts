// The two key writers (the Retell key, the Open Dental keys) run through one queue, so "Remove everything" can wait for a save
// that is in flight (src/local-store/forget-all.ts) and a save that began before a removal never lands after it.
// A route reads removalEpoch() when its request starts, then runs its write here, and checks mayWrite(epoch) inside the job.
// Kept on globalThis so a dev reload does not split the queue.
const SLOT = Symbol.for("overhear.keyWrites");

type Holder = { tail: Promise<unknown> };

const holder = (): Holder => {
  const g = globalThis as unknown as Record<symbol, Holder | undefined>;
  return (g[SLOT] ??= { tail: Promise.resolve() });
};

/** Runs `job` after the key writes queued before it. One failure does not stop the jobs behind it. */
export function serializeKeyWrite<T>(job: () => Promise<T>): Promise<T> {
  const h = holder();
  const run = h.tail.then(job, job);
  h.tail = run.catch(() => undefined);
  return run;
}

/** Resolves when the key writes queued so far have finished. */
export async function whenKeyWritesIdle(): Promise<void> {
  await holder().tail;
}
