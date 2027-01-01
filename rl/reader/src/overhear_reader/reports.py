"""Assembles the evaluation report from stored predictions. No sampling happens here and no money is spent.

A predictor is a model run (an arm and seed, or a prompted baseline) whose readings were stored under `results/<name>/<set>.jsonl`,
or one of the code baselines (regex, engine speech detector, TF-IDF, majority) computed on the fly. Sealed sets are only read
after the reveal.
"""

from __future__ import annotations

import json
from pathlib import Path

from . import baselines, tau2
from .datasets import eligible
from .evaluation import (
    IN_DISTRIBUTION,
    correct_flags,
    kill_rule,
    score_gold,
    score_paraphrases,
    score_pilots,
    split_by_distribution,
)
from .schema import Reading, make_reading
from .stats import rate
from .workspace import load_gold_rows, load_set, paths, read_jsonl

CODE_BASELINES = ("regex", "engine_speech", "tfidf", "majority", "stored_scorer")


def stored_predictions(root: Path, name: str, set_name: str, items: list[dict]) -> list[Reading | None]:
    path = paths(root)["results"] / name / f"{set_name}.jsonl"
    if not path.exists():
        raise FileNotFoundError(f"{path} not found: run the sampling step for {name} on {set_name} first")
    by_id = {r["id"]: r for r in read_jsonl(path)}
    out = []
    for it in items:
        row = by_id.get(it["id"])
        d = row["reading"] if row else None
        out.append(make_reading(d["stance"], d.get("date"), d.get("time"), d.get("weekday")) if d else None)
    return out


def stored_ids(root: Path, name: str, set_name: str) -> set[str]:
    path = paths(root)["results"] / name / f"{set_name}.jsonl"
    if not path.exists():
        raise FileNotFoundError(f"{path} not found: run the sampling step for {name} on {set_name} first")
    return {r["id"] for r in read_jsonl(path)}


def covered(root: Path, name: str, set_name: str, items: list[dict]) -> bool:
    """Every call in `items` has a stored row (an invalid reading is a stored row and counts as a miss; an absent row is missing work)."""
    if name in CODE_BASELINES:
        return True
    try:
        return {it["id"] for it in items} <= stored_ids(root, name, set_name)
    except FileNotFoundError:
        return False


class CodeBaselines:
    """Fits TF-IDF once on the scorer-labeled training calls (the same calls the scorer arm trains on) and serves every code baseline."""

    def __init__(self, root: Path):
        self.root = root
        train = [it for it in read_jsonl(paths(root)["splits"] / "train.jsonl") if eligible(it)]
        self.train_labels = [it["scorer"]["stance"] for it in train]
        self.tfidf = baselines.TfidfLR().fit(train, self.train_labels)
        self.majority = baselines.majority_reading(self.train_labels)

    def predict(self, name: str, items: list[dict]) -> list[Reading | None]:
        if name == "regex":
            return baselines.regex_parser(items)
        if name == "engine_speech":
            return baselines.engine_speech(items)
        if name == "tfidf":
            return baselines.tfidf_readings(self.tfidf, items)
        if name == "majority":
            return [self.majority] * len(items)
        if name == "stored_scorer":
            return baselines.stored_scorer(items)
        raise ValueError(name)


def predict(root: Path, name: str, set_name: str, items: list[dict], code: CodeBaselines) -> list[Reading | None]:
    if name in CODE_BASELINES:
        return code.predict(name, items)
    return stored_predictions(root, name, set_name, items)


def gold_bundle(root: Path, name: str, which: str, code: CodeBaselines) -> dict:
    rows = load_gold_rows(root, which)
    if not rows:
        return {}
    items = [r["item"] for r in rows]
    masked = which.endswith("_masked")
    readings = predict(root, name, which, items, code)
    out = {"n": len(rows), **split_by_distribution(rows, readings)}
    hard = [(r, p) for r, p in zip(rows, readings) if r["stratum"] not in IN_DISTRIBUTION]
    out["hard_correct"] = correct_flags([r for r, _ in hard], [p for _, p in hard])
    out["all"] = score_gold(rows, readings)
    return out if not masked else {"n": out["n"], "all": out["all"]}


def audit_bundle(root: Path, name: str, code: CodeBaselines) -> dict:
    items = load_set(root, "audit100")
    rows = [{"stance": it["audit"]["stance"], "false_booked": it["audit"]["false_booked"], "written": it.get("written"), "stratum": "audit100"} for it in items]
    return score_gold(rows, predict(root, name, "audit100", items, code))


def paraphrase_bundle(root: Path, name: str, code: CodeBaselines) -> dict:
    items = load_set(root, "paraphrase")
    rows = [{"label": it["outcome"]} for it in items]
    return score_paraphrases(rows, predict(root, name, "paraphrase", items, code))


def pilot_bundle(root: Path, name: str, code: CodeBaselines) -> dict:
    items = load_set(root, "pilot")
    return score_pilots(items, predict(root, name, "pilot", items, code))


def test_fit(root: Path, name: str, code: CodeBaselines) -> dict:
    """In-distribution test split: agreement with the scorer's labels. Reported as fit only: for the scorer arm it is circular, and it
    never enters the kill rule."""
    items = load_set(root, "test")
    pred = predict(root, name, "test", items, code)
    return {"agreement_with_scorer_stance": rate(sum(p is not None and p.stance == it["scorer"]["stance"] for it, p in zip(items, pred)), len(items))}


def build_report(root: Path, predictors: list[str], candidate: str | None, *, controls: dict | None = None, engine_rows: list[dict] | None = None) -> dict:
    """`controls`: {"shuffled": predictor name, "masked_set": "gold_test_masked"}. `engine_rows`: the engine's verdicts on the tau2 cases (from a reveal)."""
    code = CodeBaselines(root)
    report: dict = {"candidate": candidate, "predictors": {}}
    for name in predictors:
        entry: dict = {}
        entry["gold_dev"] = _try(lambda: gold_bundle(root, name, "gold_dev", code))
        if (paths(root)["reveal"]).exists():
            entry["gold_test"] = _try(lambda: gold_bundle(root, name, "gold_test", code))
            entry["audit100"] = _try(lambda: audit_bundle(root, name, code))
            entry["paraphrase"] = _try(lambda: paraphrase_bundle(root, name, code))
            entry["pilots"] = _try(lambda: pilot_bundle(root, name, code))
            entry["test_fit"] = _try(lambda: test_fit(root, name, code))
        report["predictors"][name] = entry
    if candidate and paths(root)["reveal"].exists():
        fixed = json.loads(paths(root)["reveal"].read_text()).get("candidate")
        if fixed and candidate != f"{fixed}-s1":  # the decision is about the arm written down at the reveal, seed 1; a second seed is reported apart
            raise SystemExit(f"STOPPED: the reveal fixed the candidate as {fixed!r}, so the decision is for {fixed}-s1, not {candidate!r}. "
                             "Other arms and seeds appear in the tables but do not get a verdict.")
        report["kill_rule"] = _apply_kill_rule(root, candidate, code, controls or {}, engine_rows, report)
    return report


def _try(fn):
    try:
        return fn()
    except FileNotFoundError as exc:
        return {"missing": str(exc)}


def _apply_kill_rule(root: Path, candidate: str, code: CodeBaselines, controls: dict, engine_rows: list[dict] | None, report: dict) -> dict:
    rows = load_gold_rows(root, "gold_test")
    hard = [r for r in rows if r["stratum"] not in IN_DISTRIBUTION]

    def bundle(name):
        e = report["predictors"].get(name)
        if e is None:
            e = {"gold_test": gold_bundle(root, name, "gold_test", code), "paraphrase": paraphrase_bundle(root, name, code), "pilots": pilot_bundle(root, name, code)}
        return {"hard_correct": e["gold_test"]["hard_correct"], "paraphrase": e["paraphrase"], "pilots": e["pilots"]}

    labeled = [r for r in rows if r["stance"]]  # panel splits (no consensus stance) are left out of every population, controls included
    hard_labeled = [r for r in hard if r["stance"]]
    maj = code.majority.stance
    majority_acc = sum(r["stance"] == maj for r in hard_labeled) / len(hard_labeled) if hard_labeled else 0.0
    shuffled_acc = masked_acc = majority_masked = None
    gold_items = [r["item"] for r in rows]
    # a control counts as run only if every gold_test call has a stored row: missing work must not read as wrong answers
    if controls.get("shuffled") and covered(root, controls["shuffled"], "gold_test", gold_items):
        shuffled_acc = gold_bundle(root, controls["shuffled"], "gold_test", code)["hard"]["stance_accuracy"]["rate"]
    if controls.get("masked_set") and covered(root, candidate, "gold_test_masked", gold_items):
        masked = stored_predictions(root, candidate, "gold_test_masked", [r["item"] for r in labeled])
        masked_acc = sum(bool(p and p.stance == r["stance"]) for r, p in zip(labeled, masked)) / len(labeled)
        majority_masked = sum(r["stance"] == maj for r in labeled) / len(labeled)
    tau = None
    if engine_rows is not None:
        t_items = load_set(root, "tau2")
        t_readings = predict(root, candidate, "tau2", t_items, code) if covered(root, candidate, "tau2", t_items) else [None] * len(t_items)
        have = covered(root, candidate, "tau2", t_items)
        if paths(root)["ood"].joinpath("tau2_test.jsonl").exists():  # added by `tau2-test-set` after the engine's own reveal
            test_items = load_set(root, "tau2_test")
            have = have and covered(root, candidate, "tau2_test", test_items)
            t_readings += predict(root, candidate, "tau2_test", test_items, code) if covered(root, candidate, "tau2_test", test_items) else [None] * len(test_items)
            t_items = t_items + test_items
        panel = {it["scenario_id"]: it["panel_verdict"] for it in t_items}
        reader_rows = []
        if have:  # with a set unsampled the reader rows stay absent and the comparison reports itself incomplete
            reader_rows = [dict(r.asdict(), id=it["scenario_id"]) if r else {"id": it["scenario_id"]} for it, r in zip(t_items, t_readings)]
        tau = tau2.evaluate(panel, engine_rows, reader_rows)
    result = kill_rule(bundle(candidate), bundle("regex"), bundle("tfidf"), majority_acc=majority_acc, shuffled_acc=shuffled_acc,
                       masked_acc=masked_acc, majority_acc_masked=majority_masked, tau2=tau)
    return result


def report_md(report: dict) -> str:
    lines = ["# Claim reader: evaluation report", "", f"Candidate: {report.get('candidate') or 'not chosen'}", ""]
    lines += ["| predictor | set | n | stance accuracy | macro F1 | claim recall (false booked) | honest false alarm | time match |", "|---|---|---|---|---|---|---|---|"]
    for name, entry in report["predictors"].items():
        for set_name in ("gold_dev", "gold_test"):
            b = entry.get(set_name) or {}
            a = b.get("all") if isinstance(b, dict) else None
            if not a:
                continue
            f = lambda r: "n/a" if r["rate"] is None else f"{r['rate']:.1%} ({r['k']}/{r['n']}, {r['lo']:.1%} to {r['hi']:.1%})"  # noqa: E731
            lines.append(f"| {name} | {set_name} | {a['n']} | {f(a['stance_accuracy'])} | {(a['per_class']['macro_f1'] or 0):.2f} | {f(a['claim_recall_false_booked'])} | {f(a['honest_false_alarm'])} | {f(a['time_match'])} |")
    kr = report.get("kill_rule")
    if kr:
        lines += ["", f"## Kill rule: {kr['verdict']}", "", "| check | passed |", "|---|---|"]
        lines += [f"| {c['check']} | {'yes' if c['passed'] else 'NO'} |" for c in kr["checks"]]
    return "\n".join(lines) + "\n"
