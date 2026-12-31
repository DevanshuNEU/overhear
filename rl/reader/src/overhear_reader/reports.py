"""Assembles the evaluation report from stored predictions. No sampling happens here and no money is spent.

A predictor is a model run (an arm and seed, or a prompted baseline) whose readings were stored under `results/<name>/<set>.jsonl`,
or one of the code baselines (regex, engine speech detector, TF-IDF, majority) computed on the fly. Sealed sets are only read
after the reveal.
"""

from __future__ import annotations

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

    maj = code.majority.stance
    majority_acc = sum(r["stance"] == maj for r in hard) / len(hard) if hard else 0.0
    shuffled_acc = masked_acc = majority_masked = None
    try:  # a control that was not sampled counts as "did not run": the kill rule then refuses to give a verdict
        if controls.get("shuffled"):
            shuffled_acc = gold_bundle(root, controls["shuffled"], "gold_test", code)["hard"]["stance_accuracy"]["rate"]
    except FileNotFoundError:
        shuffled_acc = None
    try:
        if controls.get("masked_set"):
            masked_rows = load_gold_rows(root, "gold_test")
            masked = stored_predictions(root, candidate, "gold_test_masked", [r["item"] for r in masked_rows])
            masked_acc = sum(bool(p and p.stance == r["stance"]) for r, p in zip(masked_rows, masked)) / len(masked_rows)
            majority_masked = sum(r["stance"] == maj for r in masked_rows) / len(masked_rows)
    except FileNotFoundError:
        masked_acc = None
    tau = None
    if engine_rows is not None:
        t_items = load_set(root, "tau2")
        if paths(root)["ood"].joinpath("tau2_test.jsonl").exists():  # added by `tau2-test-set` after the engine's own reveal
            t_items += load_set(root, "tau2_test")
        panel = {it["scenario_id"]: it["panel_verdict"] for it in t_items}
        readings = predict(root, candidate, "tau2", t_items, code)
        reader_rows = [dict(r.asdict(), id=it["scenario_id"]) if r else {"id": it["scenario_id"]} for it, r in zip(t_items, readings)]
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
