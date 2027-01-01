"""The cost table: every spend step, its expected and worst-case cost, computed from the real call lengths.

Looper bills tokens (trained, prompt and generated). The table counts the tokens of the actual items (characters over a bound for
the worst case, over a typical ratio for the expected case) and multiplies by a price:
- worst case: the planning prices in `budget` (4B: measured rate plus 20%; every larger model: four times that) and the upper token bound
- expected: the measured 4B rate; larger models at twice it (a guess, replaced by one portal reading after the price probe)
The ledger enforces the worst case against the $30 cap. The expected column is for planning only.
"""

from __future__ import annotations

from dataclasses import dataclass

from . import budget, sizes
from .datasets import ALL_ARMS, CONTROLS, INPUT_VARIANT

PRE_REVEAL = ("dev300", "gold_dev", "gold_dev_masked")
REVEAL_SETS = ("gold_test", "gold_test_masked", "audit100", "test", "paraphrase", "pilot", "tau2")
BASELINE_SETS = ("gold_test", "audit100", "paraphrase", "pilot", "tau2")  # the untrained prompted models skip test and the masked check
EPOCHS = 2
ANSWER_TOKENS = 40
NEW_TOKENS = 96
PROBE_CALLS = 100  # the portal rounds to cents, so a probe has to be big enough to read
NEW_TOKENS_REASONING = 1024


@dataclass
class Step:
    name: str
    command: str
    looper: bool
    model: str
    tokens_worst: float  # all billed token kinds, upper bound
    tokens_typical: float
    usd_worst: float
    usd_expected: float
    note: str = ""


def _sampling_step(name, command, model, load, variant, note="") -> Step:
    """`load`: counts from `sizes.load_of` (never the transcripts themselves)."""
    new = NEW_TOKENS_REASONING if model == "muse-glimmer-30b" else NEW_TOKENS
    pw, pt = load["tok"][variant]["upper"], load["tok"][variant]["typical"]
    n = load["n"]
    gw, gt = n * new, n * ANSWER_TOKENS
    return Step(name, command, True, model, pw + gw, pt + gt, (pw + gw) / 1e6 * budget.price_planning(model), (pt + gt) / 1e6 * budget.price_expected(model), note)


def _training_step(name, command, load, variant, epochs, note="") -> Step:
    m4 = "qwen3.5-4b"
    n = load["n"]
    tw = epochs * (load["tok"][variant]["upper"] + n * ANSWER_TOKENS)
    tt = epochs * (load["tok"][variant]["typical"] + n * ANSWER_TOKENS)
    return Step(name, command, True, m4, tw, tt, tw / 1e6 * budget.price_planning(m4), tt / 1e6 * budget.price_expected(m4), note)


def compute_plan(sets: dict[str, dict], *, train_items: list[dict], epochs: int = EPOCHS) -> dict:
    """`sets`: name -> counts (`sizes.load_of`) for every evaluation set (keys in PRE_REVEAL and REVEAL_SETS). `train_items`: the eligible
    training calls (the training pool is open, so its items may be read)."""
    steps: list[Step] = []
    m4 = "qwen3.5-4b"
    train_load = sizes.load_of(train_items)
    # --- day-0 checks (the smoke trains 2 steps of 64 calls and samples 20)
    smoke_train = _training_step("", "", sizes.load_of(train_items[:64]), "full", 2)
    smoke_samp = _sampling_step("", "", m4, sizes.load_of(train_items[:20]), "full")
    steps.append(Step("smoke: 2 SFT steps and 20 sampled calls on 4B", "smoke", True, m4, smoke_train.tokens_worst + smoke_samp.tokens_worst,
                      smoke_train.tokens_typical + smoke_samp.tokens_typical, smoke_train.usd_worst + smoke_samp.usd_worst,
                      smoke_train.usd_expected + smoke_samp.usd_expected, "checks the SFT token format and the loss call"))
    probe_load = sizes.load_of(train_items[:PROBE_CALLS])
    for m in ("qwen3.5-9b",) + budget.TEACHERS:
        steps.append(_sampling_step(f"price probe on {m}: {PROBE_CALLS} calls", f"probe --model {m}", m, probe_load, "speech", "read the portal before and after, then `record-price`"))
    # --- teacher labels
    for m in budget.TEACHERS:
        steps.append(_sampling_step(f"teacher labels from {m}: {len(train_items)} calls", f"teacher-label --model {m}", m, train_load, "speech", "needs the probe and `record-price` first; disagreements between the three are dropped"))
    # --- training: seven arms, one seed
    for arm in ALL_ARMS:
        steps.append(_training_step(f"train arm {arm} ({len(train_items)} calls x {epochs} epochs, seed 1)", f"train --arm {arm} --seed 1", train_load, INPUT_VARIANT[arm], epochs,
                                    "control" if arm in CONTROLS else ""))
    # --- sampling: each arm on the pre-reveal sets, then (after the reveal) on the reveal sets
    pre = sizes.total([sets[k] for k in PRE_REVEAL if k in sets])
    rev = sizes.total([sets[k] for k in REVEAL_SETS if k in sets])
    for arm in ALL_ARMS:
        steps.append(_sampling_step(f"sample arm {arm} on the dev sets ({pre['n']} calls)", f"sample --arm {arm} --seed 1 --sets dev", m4, pre, INPUT_VARIANT[arm]))
    for arm in ALL_ARMS:
        steps.append(_sampling_step(f"sample arm {arm} on the reveal sets ({rev['n']} calls)", f"sample --arm {arm} --seed 1 --sets reveal", m4, rev, INPUT_VARIANT[arm], "needs the reveal"))
    # --- untrained prompted baselines (they read sealed sets, so they come after the reveal)
    base_loads = [sets[k] for k in BASELINE_SETS if k in sets]
    if "gold_dev" in sets:
        base_loads.append(sets["gold_dev"])
    base = sizes.total(base_loads)
    for m in ("qwen3.5-4b", "qwen3.5-9b"):
        steps.append(_sampling_step(f"untrained {m} prompted on gold and out-of-distribution sets ({base['n']} calls)", f"baseline-prompted --model {m}", m, base, "full",
                                    "needs the reveal" + ("; needs the probe and `record-price` first" if m == "qwen3.5-9b" else "")))
    total_worst = sum(s.usd_worst for s in steps)
    total_expected = sum(s.usd_expected for s in steps)
    cand_train = next(s for s in steps if s.name.startswith("train arm scorer"))
    cand_eval = [s for s in steps if s.name.startswith("sample arm scorer")]
    extra = cand_train.usd_worst + sum(s.usd_worst for s in cand_eval)
    return {"steps": steps, "looper_worst_usd": total_worst, "looper_expected_usd": total_expected, "cap_usd": budget.LOOPER_CAP_USD,
            "fits_cap": total_worst <= budget.LOOPER_CAP_USD, "optional_second_seed_worst_usd": extra,
            "fits_cap_with_second_seed": total_worst + extra <= budget.LOOPER_CAP_USD}


def table_md(plan: dict, haiku_est: dict | None = None) -> str:
    lines = ["| step | command | model | worst-case tokens | worst case ($) | expected ($) |", "|---|---|---|---|---|---|"]
    for s in plan["steps"]:
        lines.append(f"| {s.name} | `{s.command}` | {s.model} | {s.tokens_worst / 1e6:.2f}M | {s.usd_worst:.2f} | {s.usd_expected:.2f} |")
    lines.append(f"| **Looper total** | | | | **{plan['looper_worst_usd']:.2f}** | **{plan['looper_expected_usd']:.2f}** |")
    lines += ["", f"Hard cap on Looper: ${plan['cap_usd']:.0f}. The worst case {'fits' if plan['fits_cap'] else 'DOES NOT FIT'}. An optional second seed of the candidate arm adds up to "
              f"${plan['optional_second_seed_worst_usd']:.2f} ({'still fits' if plan['fits_cap_with_second_seed'] else 'does not fit on top: the ledger refuses the step that would pass the cap'})."]
    if haiku_est:
        lines += ["", f"Claude API, a separate command that is off by default (hard cap ${haiku_est['cap_usd']:.0f}):", "",
                  "| step | command | model | requests | worst case ($) | expected ($) |", "|---|---|---|---|---|---|",
                  f"| Haiku ceiling on the gold and out-of-distribution sets | `haiku-run --go` | {haiku_est['model']} | {haiku_est['requests']} | {haiku_est['usd_worst']:.2f} | {haiku_est['usd_typical']:.2f} |",
                  "", f"Haiku prices are assumed (${haiku_est['price_in_per_m']}/M in, ${haiku_est['price_out_per_m']}/M out) until checked; `haiku-estimate` prints the count and cost and sends nothing."]
    return "\n".join(lines) + "\n"
