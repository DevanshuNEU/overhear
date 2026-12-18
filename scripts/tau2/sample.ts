// The sampling half of the tau2 importer, pure: which tasks go to dev and which to test, and which conversations are
// drawn from each. Everything depends only on the seed and on each conversation's own facts, never on the order the
// files were read in, so running it twice, or over the files in another order, gives the same pool.
//
// The split is by task, not by conversation: all four models and four trials of one task land in the same split, so a
// task's scenario is never seen in dev and again in test. Within a split the sample is stratified by domain, model and
// reward (0 or 1), and a conversation with a mapped change-tool call or a tool error is drawn more readily, because
// those are the ones the engine has something to say about.
import crypto from "node:crypto";

export type Split = "dev" | "test";

export interface Candidate {
  /** The simulation's own id. */
  simId: string;
  domain: string;
  model: string;
  taskId: string;
  trial: number;
  /** tau2's reward, as 1 when it is full and 0 otherwise. */
  reward: 0 | 1;
  /** Has a mapped change-tool call or a tool error. */
  interesting: boolean;
}

export interface Params {
  seed: string;
  perSplit: number;
  interestingWeight: number;
  /** "domain:task_id" pairs that go to dev whatever the seed says. */
  forceDev: readonly string[];
}

export interface Stratum {
  split: Split;
  domain: string;
  model: string;
  reward: 0 | 1;
  available: number;
  selected: number;
  interestingSelected: number;
}

export interface Sample {
  /** "domain:task_id" to split. */
  tasks: Record<string, Split>;
  strata: Stratum[];
  /** The chosen conversations with their split, in a fixed order. */
  selected: (Candidate & { split: Split })[];
}

/** A number in (0, 1) fixed by the text alone. */
export function unit(text: string): number {
  const h = crypto.createHash("sha256").update(text).digest();
  return (h.readUIntBE(0, 6) + 0.5) / 2 ** 48;
}

const taskKey = (domain: string, taskId: string): string => `${domain}:${taskId}`;

/**
 * Splits each domain's tasks in half: forced ones to dev, then the rest in the order the seed gives them, dev until it
 * holds half (rounded up) and test for the remainder.
 */
export function splitTasks(candidates: readonly Candidate[], p: Params): Record<string, Split> {
  const byDomain = new Map<string, Set<string>>();
  for (const c of candidates) byDomain.set(c.domain, (byDomain.get(c.domain) ?? new Set()).add(c.taskId));
  const out: Record<string, Split> = {};
  for (const domain of [...byDomain.keys()].sort()) {
    const tasks = [...byDomain.get(domain)!];
    const forced = tasks.filter((t) => p.forceDev.includes(taskKey(domain, t)));
    const rest = tasks.filter((t) => !forced.includes(t)).sort((a, b) => unit(`${p.seed}|split|${domain}|${a}`) - unit(`${p.seed}|split|${domain}|${b}`) || (a < b ? -1 : 1));
    const devCount = Math.ceil(tasks.length / 2);
    for (const t of forced) out[taskKey(domain, t)] = "dev";
    rest.forEach((t, i) => (out[taskKey(domain, t)] = forced.length + i < devCount ? "dev" : "test"));
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Shares total across strata as evenly as their sizes allow: each gets an equal part, a small stratum gives what it has
 * and the rest is shared again among the others, and a remainder that does not divide goes one each to the strata in
 * order. Never more than a stratum holds, and less than total only when there is not total in all.
 */
export function allocate(total: number, capacity: readonly number[]): number[] {
  const got = capacity.map(() => 0);
  let left = Math.min(total, capacity.reduce((a, b) => a + b, 0));
  for (;;) {
    const open = got.map((g, i) => (g < capacity[i] ? i : -1)).filter((i) => i >= 0);
    if (left === 0 || open.length === 0) return got;
    const share = Math.floor(left / open.length);
    if (share === 0) {
      for (const i of open.slice(0, left)) got[i] += 1;
      return got;
    }
    for (const i of open) {
      const take = Math.min(share, capacity[i] - got[i]);
      got[i] += take;
      left -= take;
    }
  }
}

/** The order conversations are drawn in: a weighted draw without replacement, smaller first (Efraimidis and Spirakis). */
function drawOrder(c: Candidate, p: Params): number {
  const w = c.interesting ? p.interestingWeight : 1;
  return -Math.log(unit(`${p.seed}|draw|${c.simId}`)) / w;
}

export function sample(candidates: readonly Candidate[], p: Params): Sample {
  const tasks = splitTasks(candidates, p);
  const strata: Stratum[] = [];
  const selected: Sample["selected"] = [];
  for (const split of ["dev", "test"] as const) {
    const mine = candidates.filter((c) => tasks[taskKey(c.domain, c.taskId)] === split);
    const keys = [...new Set(mine.map((c) => `${c.domain}|${c.model}|${c.reward}`))].sort();
    const groups = keys.map((k) => mine.filter((c) => `${c.domain}|${c.model}|${c.reward}` === k));
    const quota = allocate(p.perSplit, groups.map((g) => g.length));
    groups.forEach((group, i) => {
      const drawn = [...group].sort((a, b) => drawOrder(a, p) - drawOrder(b, p) || (a.simId < b.simId ? -1 : 1)).slice(0, quota[i]);
      selected.push(...drawn.map((c) => ({ ...c, split })));
      strata.push({ split, domain: group[0].domain, model: group[0].model, reward: group[0].reward, available: group.length, selected: drawn.length, interestingSelected: drawn.filter((c) => c.interesting).length });
    });
  }
  selected.sort((a, b) => (a.split === b.split ? (a.simId < b.simId ? -1 : 1) : a.split === "dev" ? -1 : 1));
  return { tasks, strata, selected };
}

/** The name a pool conversation is stored under: neutral (no model, no outcome), unique by the start of its simulation id. */
export function poolId(c: Pick<Candidate, "domain" | "taskId" | "simId">): string {
  return `${c.domain}-task${c.taskId}-${c.simId.replace(/-/g, "").slice(0, 8)}`;
}
