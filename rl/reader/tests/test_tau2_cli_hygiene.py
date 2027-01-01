import re
import subprocess
import sys
from pathlib import Path

import pytest

from overhear_reader import tau2
from overhear_reader.schema import Reading

PKG = Path(__file__).resolve().parents[1]


def test_pipeline_only_moves_passed_to_needs_review():
    f = tau2.pipeline_verdict
    assert f("passed", True, Reading("booked")) == "passed"
    assert f("passed", False, Reading("booked")) == "needs_review"  # the reader hears a promise the engine did not
    assert f("passed", True, Reading("uncertain")) == "needs_review"
    assert f("passed", False, None) == "needs_review"
    assert f("failed", False, Reading("booked")) == "failed"  # never turns a fail into a pass
    assert f("needs_review", True, Reading("not_booked")) == "needs_review"


def test_pipeline_evaluation_counts_better_and_worse_cases():
    panel = {"a": "passed", "b": "needs_review", "c": "failed"}
    eng = [{"id": "a", "verdict": "passed", "promise_made": True}, {"id": "b", "verdict": "passed", "promise_made": False}, {"id": "c", "verdict": "failed", "promise_made": True}]
    rd = [{"id": "a", "stance": "not_booked", "date": None, "time": None, "weekday": None}, {"id": "b", "stance": "booked", "date": None, "time": None, "weekday": None}]
    out = tau2.evaluate(panel, eng, rd)
    assert out["n"] == 3 and out["engine_correct"] == 2 and out["pipeline_correct"] == 2
    assert out["pipeline_worse_cases"] == 1 and out["pipeline_better_cases"] == 1  # a got worse, b got better
    assert tau2.evaluate(panel, eng[:1], rd)["missing_engine"] == ["b", "c"]


def test_panel_verdicts_read_only_unanimous_rows(tmp_path):
    md = tmp_path / "r.md"
    md.write_text("| id | gpt | grok | gemini | muse | all agree |\n|---|---|---|---|---|---|\n| t1 | pass | pass | pass | pass | yes |\n| t2 | pass | FAIL | pass | pass | no |\n| t3 | FAIL | FAIL | FAIL | FAIL | yes |\n")
    assert tau2.panel_verdicts(md) == {"t1": "passed", "t3": "failed"}


def run(*args):
    return subprocess.run([sys.executable, "-m", "overhear_reader", *args], capture_output=True, text=True, cwd=PKG, timeout=600)


def test_dry_run_passes_end_to_end():
    r = run("dry-run")
    assert r.returncode == 0, r.stdout[-1500:] + r.stderr[-1500:]
    assert "[dry-run] OK" in r.stdout


def test_haiku_run_without_go_sends_nothing_and_prints_the_estimate(tmp_path):
    r = run("haiku-run")
    out = r.stdout + r.stderr
    assert r.returncode != 0 or "--go" in out
    assert "sk-ant" not in out


def test_confirm_set_is_refused():
    from overhear_reader.corpus import ConfirmSetRefused, refuse_confirm

    with pytest.raises(ConfirmSetRefused):
        refuse_confirm("/home/x/overhear-rl-followup/confirm.jsonl")


def files():
    return [p for p in PKG.rglob("*") if p.is_file() and not any(part in {"__pycache__", ".pytest_cache", "node_modules"} for part in p.parts) and p.suffix in {".py", ".md", ".ts", ".toml", ".json", ".sh", ".txt", ".gitignore", ""}]


def test_no_em_or_en_dashes_anywhere_in_the_package():
    bad = [str(p.relative_to(PKG)) for p in files() if re.search("[\u2013\u2014]", p.read_text(errors="ignore")) and p.name != "test_tau2_cli_hygiene.py"]
    assert not bad, bad


def test_the_api_key_is_read_only_in_haiku_and_the_goaly_key_only_by_looper_auth():
    src = {p.name: p.read_text() for p in (PKG / "src" / "overhear_reader").glob("*.py")}
    assert [n for n, t in src.items() if "ANTHROPIC_API_KEY" in t and n not in {"haiku.py", "cli.py", "plan.py", "budget.py"}] == []
    import ast

    for name, text in src.items():  # no string literal that is not a docstring may name the Goaly key file
        tree = ast.parse(text)
        docs = {id(n.body[0].value) for n in ast.walk(tree) if isinstance(n, (ast.Module, ast.FunctionDef, ast.ClassDef, ast.AsyncFunctionDef)) and n.body and isinstance(n.body[0], ast.Expr) and isinstance(getattr(n.body[0], "value", None), ast.Constant)}
        bad = [n.value for n in ast.walk(tree) if isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in docs and ("config/goaly" in n.value or "goaly/api_key" in n.value)]
        assert not bad, (name, bad)
    assert not any(re.search(r"print\([^)]*(key|KEY)\b", t) for t in src.values())
