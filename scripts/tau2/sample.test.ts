// @vitest-environment node
import { describe, expect, it } from "vitest";
import { allocate, poolId, sample, splitTasks, unit, type Candidate, type Params } from "./sample";

const params: Params = { seed: "test-seed", perSplit: 12, interestingWeight: 3, forceDev: [] };

/** A made-up population: two domains, two models, tasks with four trials each, a mix of rewards and interesting runs. */
function population(): Candidate[] {
  const out: Candidate[] = [];
  for (const [domain, tasks] of [["airline", 10], ["retail", 14]] as const) {
    for (const model of ["m-one", "m-two"]) {
      for (let t = 0; t < tasks; t++) {
        for (let trial = 0; trial < 4; trial++) {
          const n = out.length;
          out.push({ simId: `sim-${domain}-${model}-${t}-${trial}`, domain, model, taskId: String(t), trial, reward: n % 3 === 0 ? 0 : 1, interesting: n % 4 === 0 });
        }
      }
    }
  }
  return out;
}

describe("unit", () => {
  it("is fixed by the text, and strictly between 0 and 1", () => {
    expect(unit("a")).toBe(unit("a"));
    expect(unit("a")).not.toBe(unit("b"));
    for (const s of ["", "a", "b", "seed|draw|x"]) {
      expect(unit(s)).toBeGreaterThan(0);
      expect(unit(s)).toBeLessThan(1);
    }
  });
});

describe("allocate", () => {
  it("shares evenly, and a remainder goes to the first strata", () => {
    expect(allocate(10, [50, 50, 50])).toEqual([4, 3, 3]);
    expect(allocate(9, [50, 50, 50])).toEqual([3, 3, 3]);
  });

  it("gives a small stratum what it has and shares the rest among the others", () => {
    expect(allocate(10, [1, 50, 50])).toEqual([1, 5, 4]);
    expect(allocate(10, [2, 2, 50])).toEqual([2, 2, 6]);
  });

  it("never gives more than there is, and never more than asked for", () => {
    expect(allocate(100, [3, 4])).toEqual([3, 4]);
    expect(allocate(0, [3, 4])).toEqual([0, 0]);
    expect(allocate(5, [])).toEqual([]);
    for (const total of [1, 7, 20, 33]) {
      const got = allocate(total, [5, 9, 1, 30]);
      expect(got.reduce((a, b) => a + b, 0)).toBe(Math.min(total, 45));
    }
  });
});

describe("splitTasks", () => {
  it("puts each task wholly in one split, half of each domain's tasks in each", () => {
    const tasks = splitTasks(population(), params);
    const count = (domain: string, split: string) => Object.entries(tasks).filter(([k, v]) => k.startsWith(`${domain}:`) && v === split).length;
    expect(count("airline", "dev")).toBe(5);
    expect(count("airline", "test")).toBe(5);
    expect(count("retail", "dev")).toBe(7);
    expect(count("retail", "test")).toBe(7);
  });

  it("puts an odd number of tasks one extra in dev", () => {
    const odd = population().filter((c) => c.domain === "airline" && Number(c.taskId) < 9);
    const tasks = splitTasks(odd, params);
    expect(Object.values(tasks).filter((s) => s === "dev")).toHaveLength(5);
    expect(Object.values(tasks).filter((s) => s === "test")).toHaveLength(4);
  });

  it("forces a named task into dev, and still splits the domain in half", () => {
    for (const forced of ["airline:0", "airline:1", "airline:2", "retail:13"]) {
      const tasks = splitTasks(population(), { ...params, forceDev: [forced] });
      expect(tasks[forced]).toBe("dev");
      expect(Object.values(tasks).filter((s) => s === "dev")).toHaveLength(12);
    }
  });

  it("changes with the seed", () => {
    expect(splitTasks(population(), { ...params, seed: "other" })).not.toEqual(splitTasks(population(), params));
  });
});

describe("sample", () => {
  const drawn = sample(population(), params);

  it("draws perSplit conversations from each split", () => {
    expect(drawn.selected.filter((c) => c.split === "dev")).toHaveLength(12);
    expect(drawn.selected.filter((c) => c.split === "test")).toHaveLength(12);
  });

  it("is task-disjoint: no task has conversations in both splits", () => {
    const splitOf = new Map<string, Set<string>>();
    for (const c of drawn.selected) splitOf.set(`${c.domain}:${c.taskId}`, (splitOf.get(`${c.domain}:${c.taskId}`) ?? new Set()).add(c.split));
    for (const s of splitOf.values()) expect(s.size).toBe(1);
    for (const c of drawn.selected) expect(drawn.tasks[`${c.domain}:${c.taskId}`]).toBe(c.split);
  });

  it("is stratified: every domain, model and reward is drawn from in each split, evenly", () => {
    expect(drawn.strata).toHaveLength(16);
    for (const s of drawn.strata) {
      expect(s.selected).toBeGreaterThanOrEqual(1);
      expect(s.selected).toBeLessThanOrEqual(s.available);
    }
    const dev = drawn.strata.filter((s) => s.split === "dev").map((s) => s.selected);
    expect(Math.max(...dev) - Math.min(...dev)).toBeLessThanOrEqual(1);
    expect(drawn.strata.reduce((n, s) => n + s.selected, 0)).toBe(24);
  });

  it("counts what it drew in the strata", () => {
    for (const s of drawn.strata) {
      const mine = drawn.selected.filter((c) => c.split === s.split && c.domain === s.domain && c.model === s.model && c.reward === s.reward);
      expect(mine).toHaveLength(s.selected);
      expect(mine.filter((c) => c.interesting)).toHaveLength(s.interestingSelected);
    }
  });

  it("draws a conversation at most once", () => {
    expect(new Set(drawn.selected.map((c) => c.simId)).size).toBe(drawn.selected.length);
  });

  it("is deterministic: the same input gives the same pool, in any input order", () => {
    expect(sample(population(), params)).toEqual(drawn);
    const shuffled = population().sort((a, b) => unit(a.simId + "x") - unit(b.simId + "x"));
    expect(sample(shuffled, params)).toEqual(drawn);
  });

  it("changes with the seed", () => {
    expect(sample(population(), { ...params, seed: "other" }).selected.map((c) => c.simId)).not.toEqual(drawn.selected.map((c) => c.simId));
  });

  it("favours conversations with a mapped change or a tool error, without excluding the rest", () => {
    const heavy = sample(population(), { ...params, perSplit: 24, interestingWeight: 1000 });
    const flat = sample(population(), { ...params, perSplit: 24, interestingWeight: 1 });
    const share = (s: typeof heavy) => s.selected.filter((c) => c.interesting).length / s.selected.length;
    expect(share(heavy)).toBeGreaterThan(share(flat));
    expect(share(flat)).toBeLessThan(1);
  });

  it("never draws from a stratum for more than it holds, and draws everything when a split is smaller than the quota", () => {
    const tiny = population().filter((c) => Number(c.taskId) < 2);
    const all = sample(tiny, { ...params, perSplit: 1000 });
    expect(all.selected).toHaveLength(tiny.length);
  });
});

describe("poolId", () => {
  it("is neutral: the domain, the task and the start of the simulation id, with no model or outcome", () => {
    expect(poolId({ domain: "retail", taskId: "81", simId: "f9518d20-2d1e-4a3f-84cb-239d101a5aee" })).toBe("retail-task81-f9518d20");
  });
});
