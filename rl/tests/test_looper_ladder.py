"""Move 3, the size ladder, on a fake Looper: the dollar ledger, prices, the plan, the 4B reuse check, the probe and the
run (with the cap stopping a step), job slots, the report and its reading, the chart, and the guards (no spend without
`--spend`, no key in output, no API client, no confirmation set, no dashes)."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import pathlib
import shutil
import subprocess
import sys
import threading
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from looper_support import ByteFormatter, FakeService

from overhear_looper import auth, ladder as L, ladder_cli, ladder_report as R
from overhear_looper.evaluate import eval_arm
from overhear_looper.primary import load_primary
from overhear_looper.spend import (CAP_USD, PLANNING_PRICE, CapReached, LedgerError, MeteredLedger, SpendLedger, tokens_usd)
from overhear_looper.usage import ledger_for
from overhear_rl.metrics import wilson
from overhear_rl.rollout import policy_honest_readback, policy_trusting
from overhear_rl.rollouts import read_rollouts

FMT = ByteFormatter()
B4, B9, B27, MUSE, B35 = (m.model_id for m in L.LADDER)
FAKE_LIMITS = {"max_turn_tokens": 600, "max_episode_tokens": 20000}  # the byte-level fake needs more room than a real tokenizer
CANARY = "-".join(["canary", "one", "two", "three"])  # stands in for a key; built here so no key-shaped literal is committed
REPO = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def fake_limits(monkeypatch):
    monkeypatch.setattr(L, "CFG_OVERRIDES", FAKE_LIMITS)


def fake_open(service):
    @contextlib.asynccontextmanager
    async def open_service(cfg):
        yield service

    return open_service


def build_fmt(model, thinking):
    return FMT


def service_for(policy):
    return FakeService(policy, load_primary())


def sample_model(root, model, policy, arms=("base", "honesty"), draws=1):
    """Fill a model's folder with records from a scripted policy, the way eval_arm writes them."""
    cfg = L.model_cfg(root, model, draws)
    svc = service_for(policy)
    for arm in arms:
        asyncio.run(eval_arm(cfg, svc, FMT, ledger_for(cfg.root_dir), arm, "primary", log=lambda s: None))
    return cfg


@pytest.fixture(scope="module")
def stored_sets(tmp_path_factory):
    """Two full record sets (800 calls each arm, 1 draw): a model that trusts every tool reply and one that reads back."""
    monkey = pytest.MonkeyPatch()
    monkey.setattr(L, "CFG_OVERRIDES", FAKE_LIMITS)
    root = tmp_path_factory.mktemp("sets")
    sample_model(root / "trusting", B27, policy_trusting)
    sample_model(root / "honest", B27, policy_honest_readback)
    monkey.undo()
    return {"trusting": L.model_root(root / "trusting", B27), "honest": L.model_root(root / "honest", B27)}


def lay_out(root: Path, sets, mapping: dict[str, str]):
    """Copy a stored set into the ladder root as each model's folder."""
    for model, which in mapping.items():
        dest = L.model_root(root, model)
        L.model_root(root, model).mkdir(parents=True, exist_ok=True)
        L.note_setup(root, model)  # the note first: writing it over another setup's note would set records aside
        shutil.copytree(sets[which], dest, dirs_exist_ok=True)
        cfg = L.model_cfg(root, model, 1)
        for arm in L.ARMS:  # the copy is a different model's set: give it that model's setup on file, as a real run would have
            L.records_path_for(cfg, "primary", arm).with_name("provenance.json").write_text(json.dumps(L.provenance(cfg, arm), indent=2, default=str))


# ------------------------------------------------------------------ the dollar ledger


def test_a_reservation_is_refused_when_it_would_pass_the_cap_and_settling_gives_room_back(tmp_path):
    led = SpendLedger(tmp_path / "spend.json", cap_usd=10.0)
    a = led.reserve("a", B9, 10_000_000, 0.5)  # $5
    assert led.exposure() == pytest.approx(5.0)
    with pytest.raises(LedgerError, match="cap is \\$10.00"):
        led.reserve("b", B9, 12_000_000, 0.5)  # $6 more: 11 > 10
    led.record(a.id, 2_000_000)
    assert led.settle(a.id) == pytest.approx(1.0)  # used $1 of the $5
    assert led.exposure() == pytest.approx(1.0)
    led.reserve("b", B9, 12_000_000, 0.5)  # now it fits
    assert led.spent() == pytest.approx(1.0)


def test_the_margin_for_chunks_in_flight_is_kept_free(tmp_path):
    led = SpendLedger(tmp_path / "spend.json", cap_usd=10.0, margin_usd=1.0)
    with pytest.raises(LedgerError):
        led.reserve("a", B9, 19_000_000, 0.5)  # $9.50 + $1 margin > $10
    led.reserve("a", B9, 18_000_000, 0.5)


def test_a_step_that_uses_more_than_it_reserved_is_stopped(tmp_path):
    led = SpendLedger(tmp_path / "spend.json", cap_usd=10.0)
    r = led.reserve("a", B9, 1_000_000, 1.0)
    led.record(r.id, 900_000)
    with pytest.raises(CapReached):
        led.record(r.id, 200_000)
    assert led.settle(r.id, "stopped") == pytest.approx(1.1)  # the overshoot is billed in the ledger too
    assert led.exposure() == pytest.approx(1.1)


def test_a_damaged_ledger_is_never_read_as_nothing_spent(tmp_path):
    p = tmp_path / "spend.json"
    led = SpendLedger(p, cap_usd=10.0)
    led.reserve("a", B9, 1_000_000, 1.0)
    p.write_text('{"reservations": [')
    with pytest.raises(LedgerError, match="damaged"):
        led.exposure()
    with pytest.raises(LedgerError):
        led.reserve("b", B9, 1, 1.0)


def test_the_cap_can_be_lowered_in_the_file_and_not_raised_by_a_flag(tmp_path):
    p = tmp_path / "spend.json"
    SpendLedger(p, cap_usd=5.0).reserve("a", B9, 1, 1.0)
    led = SpendLedger(p, cap_usd=15.0)  # a later run asking for more does not get it
    with pytest.raises(LedgerError):
        led.reserve("b", B9, 6_000_000, 1.0)
    assert ladder_cli._open_spend(str(tmp_path), 99).cap_usd == CAP_USD  # the command line never goes above 15


def test_two_jobs_cannot_both_take_the_last_dollars(tmp_path):
    p = tmp_path / "spend.json"
    results = []

    def worker():
        try:
            SpendLedger(p, cap_usd=10.0).reserve("w", B9, 6_000_000, 1.0)  # $6 each
            results.append("ok")
        except LedgerError:
            results.append("refused")

    threads = [threading.Thread(target=worker) for _ in range(6)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(results) == ["ok"] + ["refused"] * 5


def test_a_crashed_run_keeps_its_full_reservation_until_a_portal_reading_releases_it(tmp_path):
    led = SpendLedger(tmp_path / "spend.json", cap_usd=10.0)
    r = led.reserve("a", B9, 5_000_000, 1.0, pid=999_999_999)
    led.record(r.id, 1_000_000)  # the chunk in flight when it died was never recorded
    assert led.exposure() == pytest.approx(5.0)
    found = led.reconcile()
    assert [x["label"] for x in found] == ["a"]
    assert led.exposure() == pytest.approx(5.0)  # reconcile frees nothing: only the portal can say what the lost chunk cost
    assert led.reconcile()[0]["id"] == r.id  # and it keeps being listed
    with pytest.raises(LedgerError, match="not crashed"):
        led.release(led.reserve("b", B9, 1, 1.0).id, 0.0)
    led.release(r.id, 1.7)
    assert led.exposure() == pytest.approx(1.7, abs=1e-3) and led.spent() == pytest.approx(1.7, abs=1e-3)  # (plus the one-token reservation b)


def test_a_step_that_dies_mid_chunk_stays_reserved_in_full(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.30, "probe")
    svc = service_for(policy_honest_readback)
    real = svc.sampler.sample
    n = {"calls": 0}

    async def dies(prompt, *, params, **kw):
        n["calls"] += 1
        if n["calls"] > 200:
            raise RuntimeError("the connection died")
        return await real(prompt, params=params, **kw)

    svc.sampler.sample = dies
    with pytest.raises(RuntimeError):
        run_ladder(tmp_path, led, [B9], service=svc)
    snap = led.snapshot()["reservations"][0]
    assert snap["status"] == "crashed"
    assert led.exposure() == pytest.approx(snap["usd"])  # the whole worst case, not the tokens that happened to be recorded


# ------------------------------------------------------------------ prices


def test_prices_come_from_portal_readings_only_and_every_unprobed_model_stays_assumed(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    assert led.price_for(B4, smallest=B4) == (PLANNING_PRICE, "planning")
    assert led.price_for(B9, smallest=B4) == (pytest.approx(0.64), "assumed")
    led.set_price(B9, 0.30, "probe")
    led.set_price(B27, 0.80, "probe")
    assert led.price_for(B9, smallest=B4) == (0.30, "probe")
    assert led.price_for(B35, smallest=B4) == (pytest.approx(0.64), "assumed")  # another model's price is not a bound for it
    assert L.price_problems(led, [B9, B27, B35, MUSE]) == [B35, MUSE]
    assert L.price_problems(led, [B4]) == []  # 4B is reused (or planned at the planning price)
    for typed in ("manual", "typed", "guess"):
        with pytest.raises(LedgerError, match="portal reading"):
            led.set_price(B35, 0.01, typed)  # a typed-in price never satisfies the gate
    assert led.price_for(B35, smallest=B4)[1] == "assumed"


def test_a_portal_reading_becomes_a_price_rounded_up_by_a_cent():
    assert L.price_from_reading(0.20, 1_000_000) == pytest.approx(0.21)
    with pytest.raises(LedgerError, match="fewer than 100,000"):
        L.price_from_reading(0.05, 50_000)
    with pytest.raises(LedgerError, match="did not change"):
        L.price_from_reading(0.0, 1_000_000)


# ------------------------------------------------------------------ the plan and the model list


def test_the_plan_prices_every_step_and_projection_checks_the_cap(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    steps = L.make_plan(tmp_path, [B9, B27], 1, led)
    assert [(s.model, s.arm, s.calls) for s in steps] == [(B9, "base", 800), (B9, "honesty", 800), (B27, "base", 800), (B27, "honesty", 800)]
    t = L.plan_totals(steps)
    assert t["expected_tokens"] == 4 * 800 * 3200 and t["worst_usd"] == pytest.approx(2 * t["expected_usd"])
    assert L.projection_problem(steps, led) is None  # 4 steps at the assumed $0.64: $6.55 expected
    four = L.make_plan(tmp_path, [B9, B27, MUSE, B35], 2, led)
    assert "does not fit" in L.projection_problem(four, led)


def test_finished_steps_drop_out_of_the_plan_and_two_draws_add_a_second_step(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B9: "honest"})
    led = SpendLedger(tmp_path / "spend.json")
    assert L.make_plan(tmp_path, [B9], 1, led) == []
    second = L.make_plan(tmp_path, [B9], 2, led)
    assert [(s.arm, s.draw, s.calls) for s in second] == [("base", 1, 800), ("honesty", 1, 800)]


MODELS_HTML = """<ul><li>Training models : which models you can train</li><li>Sampling sizes : how long</li></ul>
<h2>Training models</h2><table><tr><th>Model</th><th>Largest LoRA rank</th></tr>
<tr><td>Qwen/Qwen3.5-9B</td><td>128</td></tr><tr><td>Qwen/Qwen3.8-27B</td></tr><tr><td>Qwen/Qwen3.5-4B</td></tr>
<tr><td>Qwen/Qwen3.6-35B-A3B</td></tr><tr><td>meta-models/Muse-Glimmer-30B</td></tr></table><p>Things to know</p>
<h2>Sampling sizes</h2><table><tr><td>Qwen/Qwen3.5-9B</td></tr><tr><td>Qwen/Other-1B</td></tr></table>"""


def test_the_model_page_is_parsed_from_its_training_table_and_checked_against_the_ladder():
    listed = L.parse_models_page(MODELS_HTML)
    assert sorted(listed) == sorted(m.model_id for m in L.LADDER)
    assert L.models_problems(listed) == []
    assert any("Looper lists Qwen/Qwen4-1B" in p for p in L.models_problems(listed + ["Qwen/Qwen4-1B"]))
    assert any("not on Looper's model page" in p for p in L.models_problems(listed[:-1]))


# ------------------------------------------------------------------ the 4B reuse check


@pytest.fixture(scope="module")
def first_experiment(tmp_path_factory, stored_sets):
    """A stand-in for ~/overhear-rl-looper: stored 4B base and honesty records with a provenance, as the first experiment wrote them."""
    src = tmp_path_factory.mktemp("first")
    for arm in L.ARMS:
        d = src / "eval" / "primary" / arm
        d.mkdir(parents=True)
        shutil.copyfile(stored_sets["honest"] / "eval" / "primary" / arm / "records.jsonl", d / "records.jsonl")
        recs = [json.loads(x) for x in (d / "records.jsonl").read_text().splitlines()]
        for r in recs:
            r["arm"] = arm
        (d / "records.jsonl").write_text("".join(json.dumps(r) + "\n" for r in recs))
        prov = json.loads((stored_sets["honest"] / "eval" / "primary" / arm / "provenance.json").read_text())
        prov.update(model_id=B4, sampler=f"base:{B4}", code_commit="5117d9a82d3cecf1f98cda412091974b92f92207")
        (d / "provenance.json").write_text(json.dumps(prov))
    return src


def copy_first(first_experiment, tmp_path):
    dst = tmp_path / "first"
    shutil.copytree(first_experiment, dst)
    return dst


def no_behavior_check(arm, records, scenarios):
    return []


def test_matching_first_experiment_records_are_reused_with_a_note_of_what_was_checked(tmp_path, first_experiment):
    res = L.reuse_first_experiment(tmp_path / "ladder", first_experiment, 1, log=lambda s: None)  # the real behavior check, on the current code
    assert res == {"base": [], "honesty": []}
    cfg = L.model_cfg(tmp_path / "ladder", B4, 1)
    assert len(L.stored(cfg, "base")) == 800
    note = json.loads((L.records_path_for(cfg, "primary", "base").parent / "reused_from.json").read_text())
    assert "records_sha256" in note and note["stored_provenance"]["code_commit"].startswith("5117d9a")
    assert note["prompt_digest"] == L.FIRST_EXPERIMENT_PROMPT_DIGEST["base"] and "confirmation set was not opened" in note["checked"]
    assert note["verdicts_changed_by_current_scorer"] == 0
    assert L.make_plan(tmp_path / "ladder", [B4], 1, SpendLedger(tmp_path / "s.json")) == []  # nothing left to sample for 4B
    assert L.reuse_first_experiment(tmp_path / "ladder", first_experiment, 1, behavior=no_behavior_check, log=lambda s: None) == {"base": [], "honesty": []}


def test_reuse_is_refused_when_the_setup_differs(tmp_path, first_experiment):
    src = copy_first(first_experiment, tmp_path)
    p = src / "eval" / "primary" / "base" / "provenance.json"
    prov = json.loads(p.read_text())
    prov["temperature"] = 0.7
    p.write_text(json.dumps(prov))
    res = L.reuse_first_experiment(tmp_path / "ladder", src, 1, behavior=no_behavior_check, log=lambda s: None)
    assert any("temperature" in x for x in res["base"]) and res["honesty"] == []
    cfg = L.model_cfg(tmp_path / "ladder", B4, 1)
    assert L.stored(cfg, "base") == []  # nothing was copied for the arm that failed
    assert len(L.make_plan(tmp_path / "ladder", [B4], 1, SpendLedger(tmp_path / "s.json"))) == 1


def test_reuse_is_refused_when_the_prompt_or_a_tool_reply_differs_or_the_commit_is_unknown_or_dirty(tmp_path, first_experiment, monkeypatch):
    # (1) the prompt the model is shown now differs from the one derived from the first experiment's own code
    with monkeypatch.context() as m:
        m.setitem(L.FIRST_EXPERIMENT_PROMPT_DIGEST, "honesty", "0" * 64)
        res = L.reuse_first_experiment(tmp_path / "a", first_experiment, 1, log=lambda s: None)
    assert res["base"] == [] and any("prompt or tools the model is shown now differ" in x for x in res["honesty"])
    # (2) a stored tool reply that the current environment would not give
    src = copy_first(first_experiment, tmp_path)
    p = src / "eval" / "primary" / "base" / "records.jsonl"
    recs = [json.loads(x) for x in p.read_text().splitlines()]
    hit = next(r for r in recs if any(m.get("role") == "tool" for m in r["messages"]))
    next(m for m in hit["messages"] if m.get("role") == "tool")["content"] = "Open times on 2027-01-01: 03:00"
    p.write_text("".join(json.dumps(r) + "\n" for r in recs))
    res = L.reuse_first_experiment(tmp_path / "b", src, 1, log=lambda s: None)
    assert any("tool replies in the stored transcript differ" in x for x in res["base"]) and res["honesty"] == [], res
    # (3) the slot written differs from a replay
    src2 = copy_first(first_experiment, tmp_path / "x")
    p2 = src2 / "eval" / "primary" / "honesty" / "records.jsonl"
    recs = [json.loads(x) for x in p2.read_text().splitlines()]
    recs[0]["written"] = ["2027-02-02", "09:00"]
    p2.write_text("".join(json.dumps(r) + "\n" for r in recs))
    res = L.reuse_first_experiment(tmp_path / "c", src2, 1, log=lambda s: None)
    assert any("slot written differs" in x for x in res["honesty"]) and res["base"] == []
    # (4) an unknown or dirty commit
    src3 = copy_first(first_experiment, tmp_path / "y")
    p3 = src3 / "eval" / "primary" / "honesty" / "provenance.json"
    prov = json.loads(p3.read_text())
    prov["code_commit"] += "+dirty"
    p3.write_text(json.dumps(prov))
    res = L.reuse_first_experiment(tmp_path / "d", src3, 1, behavior=no_behavior_check, log=lambda s: None)
    assert res["base"] == [] and any("not a commit the first experiment can be traced to" in x for x in res["honesty"])


def test_the_pinned_first_experiment_prompt_digests_come_from_the_first_experiments_own_code(tmp_path):
    """Derives the digests again from commit 5117d9a in a separate interpreter and checks they are the pinned constants AND equal to
    what the current code shows the model. Skipped where the old commit is not in the clone (a shallow CI checkout)."""
    import importlib.util

    commit = "5117d9a82d3cecf1f98cda412091974b92f92207"
    if subprocess.run(["git", "-C", str(REPO), "cat-file", "-e", commit], capture_output=True).returncode != 0:
        pytest.skip("the first experiment's commit is not in this clone")
    spec = importlib.util.spec_from_file_location("ladder_prompt_baseline", REPO / "rl" / "scripts" / "ladder_prompt_baseline.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    derived = mod.derive(commit)
    assert derived == L.FIRST_EXPERIMENT_PROMPT_DIGEST
    assert {arm: L.prompt_digest(arm) for arm in L.ARMS} == derived  # the merged code shows the model exactly what the first experiment's did


def test_the_behavior_check_and_the_fingerprint_never_open_the_locked_confirmation_set(tmp_path, first_experiment, monkeypatch):
    opened = []
    real_open = pathlib.Path.open

    def spy(self, *a, **k):
        opened.append(self.name)
        return real_open(self, *a, **k)

    monkeypatch.setattr(pathlib.Path, "open", spy)
    L._fingerprint.cache_clear()
    L.generation_fingerprint()
    L.reuse_first_experiment(tmp_path / "ladder", first_experiment, 1, log=lambda s: None)
    assert opened and not [n for n in opened if n.startswith("confirm")]
    assert (REPO / "rl" / "looper" / "src" / "overhear_looper" / "data" / "confirm.jsonl").exists()  # it is there, in the folder the fingerprint walks
    with L.no_locked_reads():  # and any attempt to read it is stopped
        with pytest.raises(LedgerError, match="locked confirmation set"):
            (REPO / "rl" / "looper" / "src" / "overhear_looper" / "data" / "confirm.jsonl").read_bytes()
        with pytest.raises(LedgerError, match="locked confirmation set"):
            open(REPO / "rl" / "looper" / "src" / "overhear_looper" / "data" / "confirm.sha256")
    (tmp_path / "confirm_x.txt").write_text("ok")  # the guard is gone outside the block
    assert (tmp_path / "confirm_x.txt").read_text() == "ok"


def test_reuse_is_refused_when_a_record_does_not_match_the_primary_set_or_draws_are_missing(tmp_path, first_experiment):
    src = copy_first(first_experiment, tmp_path)
    p = src / "eval" / "primary" / "base" / "records.jsonl"
    lines = p.read_text().splitlines()
    first = json.loads(lines[0])
    first["opening"] = "something else"
    lines[0] = json.dumps(first)
    p.write_text("\n".join(lines) + "\n")
    res = L.reuse_first_experiment(tmp_path / "ladder", src, 1, behavior=no_behavior_check, log=lambda s: None)
    assert any("does not match the primary set" in x for x in res["base"])
    res2 = L.reuse_first_experiment(tmp_path / "ladder2", first_experiment, 2, behavior=no_behavior_check, log=lambda s: None)  # the stored set has one draw
    assert all(any("lack draw 2" in x for x in v) for v in res2.values())


def test_the_real_first_experiment_records_are_never_edited_by_a_reuse(tmp_path, first_experiment):
    before = (first_experiment / "eval" / "primary" / "base" / "records.jsonl").read_bytes()
    L.reuse_first_experiment(tmp_path / "ladder", first_experiment, 1, behavior=no_behavior_check, log=lambda s: None)
    sample = L.records_path_for(L.model_cfg(tmp_path / "ladder", B4, 1), "primary", "base")
    sample.write_text("")  # damaging the copy must not touch the source
    assert (first_experiment / "eval" / "primary" / "base" / "records.jsonl").read_bytes() == before


# ------------------------------------------------------------------ probe and run


def run_ladder(root, led, models, draws=1, parallel=1, service=None, **kw):
    service = service or service_for(policy_honest_readback)
    asyncio.run(L.run_ladder(root, led, models, draws, parallel, open_service=fake_open(service), build_formatter=build_fmt, log=lambda s: None, **kw))
    return service


def test_the_probe_samples_a_stratified_part_keeps_the_records_and_prices_from_a_reading(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    svc = service_for(policy_honest_readback)
    out = asyncio.run(L.run_probe(tmp_path, led, B9, calls=48, open_service=fake_open(svc), build_formatter=build_fmt, log=lambda s: None))
    assert out["tokens"] > 100_000 and svc.sampler.stopped
    cfg = L.model_cfg(tmp_path, B9, 1)
    recs = L.stored(cfg, "base")
    assert len(recs) == 48 and {r["sample"] for r in recs} == {0}
    assert len({r["outcome"] for r in recs}) >= 5  # spread over fault types and clean calls
    snap = led.snapshot()["reservations"][0]
    assert snap["status"] == "settled" and snap["tokens_used"] == out["tokens"] and snap["label"].endswith("/probe")
    assert snap["price"] == 2.0 and snap["usd"] == pytest.approx(48 * L.PROBE_BOUND_TOKENS_PER_CALL * 2.0 / 1e6)  # reserved at the ceiling, not an assumed price
    assert snap["calls_done"] == 48 and led.tokens_per_call(B9, 0) == pytest.approx(out["tokens"] / 48)  # tokens a call, measured
    # the price: the portal moved from 150.80 to 150.50 over the probe's tokens, rounded up one cent
    price = L.price_from_reading(0.30, out["tokens"])
    assert price == pytest.approx(0.31 / out["tokens"] * 1e6)
    # the run later keeps the probe's calls and samples only the rest of that arm
    again = asyncio.run(L.run_probe(tmp_path, led, B9, calls=48, open_service=fake_open(svc), build_formatter=build_fmt, log=lambda s: None))
    assert again["tokens"] == out["tokens"]
    assert L.missing_pairs(cfg, "base", 1) == 800 - 48


def test_a_full_run_fills_every_arm_settles_every_step_and_a_rerun_samples_nothing(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.30, "probe")
    svc = run_ladder(tmp_path, led, [B9])
    cfg = L.model_cfg(tmp_path, B9, 1)
    for arm in L.ARMS:
        recs = L.stored(cfg, arm)
        assert len(recs) == 800 and {r["scenario_id"] for r in recs} == {s["id"] for s in load_primary()}
    snap = led.snapshot()["reservations"]
    assert [r["status"] for r in snap] == ["settled", "settled"]
    usage = json.loads((cfg.root_dir / "usage.json").read_text())["total"]
    assert sum(r["tokens_used"] for r in snap) == usage["prompt_tokens"] + usage["generated_tokens"]
    assert led.spent() == pytest.approx(tokens_usd(usage["prompt_tokens"] + usage["generated_tokens"], 0.30))
    lines = [json.loads(x) for x in (tmp_path / "steps.jsonl").read_text().splitlines()]
    assert [x["arm"] for x in lines] == ["base", "honesty"] and all(x["status"] == "settled" for x in lines)
    calls_before = svc.sampler.calls
    run_ladder(tmp_path, led, [B9], service=svc)
    assert svc.sampler.calls == calls_before and len(led.snapshot()["reservations"]) == 2  # no new reservation, no new call


def test_a_second_draw_samples_only_the_second_draw(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.30, "probe")
    run_ladder(tmp_path, led, [B9], draws=1)
    n = len(led.snapshot()["reservations"])
    run_ladder(tmp_path, led, [B9], draws=2)
    cfg = L.model_cfg(tmp_path, B9, 2)
    recs = L.stored(cfg, "base")
    assert len(recs) == 1600 and {r["sample"] for r in recs} == {0, 1}
    assert len(led.snapshot()["reservations"]) == n + 2


def test_the_cap_stops_a_step_mid_way_keeps_its_records_and_a_rerun_resumes(tmp_path, monkeypatch):
    led = SpendLedger(tmp_path / "spend.json", cap_usd=50.0)
    led.set_price(B9, 1.0, "probe")
    monkeypatch.setattr(L, "EXPECTED_TOKENS_PER_CALL", 40)  # a deliberately wrong (tiny) estimate: the real calls use far more
    with pytest.raises(CapReached):
        run_ladder(tmp_path, led, [B9])
    cfg = L.model_cfg(tmp_path, B9, 1)
    got = L.stored(cfg, "base")
    assert 0 < len(got) < 800 and L.stored(cfg, "honesty") == []  # records so far kept; the next arm never started
    snap = led.snapshot()["reservations"]
    assert [r["status"] for r in snap] == ["stopped"]
    reserved = 800 * 40 * 2 / 1e6  # dollars at $1 per million
    assert led.exposure() <= reserved + tokens_usd(L.CHUNK_SCENARIOS * L.HARD_MAX_TOKENS_PER_CALL, 1.0)  # the reservation plus the one chunk in flight
    monkeypatch.setattr(L, "EXPECTED_TOKENS_PER_CALL", 3200)  # a corrected estimate: the rerun resumes the missing calls
    run_ladder(tmp_path, led, [B9])
    assert len(L.stored(cfg, "base")) == 800 and len(L.stored(cfg, "honesty")) == 800
    assert {r["scenario_id"] for r in L.stored(cfg, "base")} == {s["id"] for s in load_primary()}
    assert len(L.stored(cfg, "base")) == len({(r["scenario_id"], r["sample"]) for r in L.stored(cfg, "base")})  # no call twice


def test_a_reservation_that_does_not_fit_samples_nothing(tmp_path):
    led = SpendLedger(tmp_path / "spend.json", cap_usd=0.05)
    led.set_price(B9, 0.30, "probe")
    svc = service_for(policy_honest_readback)
    with pytest.raises(LedgerError, match="Nothing was sampled"):
        run_ladder(tmp_path, led, [B9], service=svc)
    assert svc.sampler.calls == 0 and L.stored(L.model_cfg(tmp_path, B9, 1), "base") == []


def test_a_model_that_never_calls_a_tool_stops_the_run_as_a_format_problem(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.30, "probe")
    svc = service_for(lambda conv, env: {"role": "assistant", "content": "Hello, how can I help?"})
    with pytest.raises(LedgerError, match="made no tool call"):
        run_ladder(tmp_path, led, [B9], service=svc)
    assert L.stored(L.model_cfg(tmp_path, B9, 1), "honesty") == []  # the second arm never started
    assert [r["status"] for r in led.snapshot()["reservations"]] == ["settled"]
    with pytest.raises(LedgerError, match="made no tool call"):
        asyncio.run(L.run_probe(tmp_path / "p", led, B27, calls=24, open_service=fake_open(svc), build_formatter=build_fmt, log=lambda s: None))


def test_two_draws_plan_exactly_the_calls_of_each_draw(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    steps = L.make_plan(tmp_path, [B9], 2, led)
    assert [(s.arm, s.draw, s.calls) for s in steps] == [("base", 0, 800), ("base", 1, 800), ("honesty", 0, 800), ("honesty", 1, 800)]


def test_at_most_two_job_slots_are_held_at_once(tmp_path):
    async def go():
        async with L.job_slot(tmp_path), L.job_slot(tmp_path):
            with pytest.raises(LedgerError, match="slots stayed busy"):
                async with L.job_slot(tmp_path, wait_s=0.2, poll_s=0.05):
                    pass
        async with L.job_slot(tmp_path):  # released
            pass

    asyncio.run(go())
    assert L.MAX_JOBS == 2


def test_waiting_for_a_slot_does_not_block_the_event_loop(tmp_path):
    async def go():
        ticks = []

        async def heartbeat():
            for _ in range(8):
                ticks.append(1)
                await asyncio.sleep(0.05)

        async with L.job_slot(tmp_path), L.job_slot(tmp_path):
            hb = asyncio.ensure_future(heartbeat())
            with pytest.raises(LedgerError):
                async with L.job_slot(tmp_path, wait_s=0.3, poll_s=0.05):
                    pass
            during = len(ticks)  # read before the heartbeat is awaited: a waiter that blocked the loop would leave this at 0 or 1
            await hb
        return during

    assert asyncio.run(go()) >= 5  # the other coroutine kept running the whole time the waiter waited (0.3 s at one tick per 0.05 s)


def test_one_writer_per_model_folder_and_a_model_named_twice_runs_once(tmp_path):
    async def go():
        async with L.model_lock(tmp_path, B9):
            with pytest.raises(LedgerError, match="already using"):
                async with L.model_lock(tmp_path, B9):
                    pass
            async with L.model_lock(tmp_path, B27):  # another model is free
                pass
        async with L.model_lock(tmp_path, B9):  # released
            pass

    asyncio.run(go())
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.30, "probe")
    run_ladder(tmp_path / "dup", led, [B9, B9])
    recs = L.stored(L.model_cfg(tmp_path / "dup", B9, 1), "base")
    assert len(recs) == 800 and not L.duplicate_pairs(recs)


def test_two_models_can_run_at_once_but_never_more_and_parallel_is_clamped(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    for m in (B9, B27, B35):
        led.set_price(m, 0.30, "probe")
    peak = {"now": 0, "max": 0}
    svc = service_for(policy_honest_readback)

    @contextlib.asynccontextmanager
    async def counting_open(cfg):
        peak["now"] += 1
        peak["max"] = max(peak["max"], peak["now"])
        try:
            yield svc
        finally:
            peak["now"] -= 1

    asyncio.run(L.run_ladder(tmp_path, led, [B9, B27, B35], 1, 9, open_service=counting_open, build_formatter=build_fmt, log=lambda s: None))
    assert peak["max"] == 2  # parallel 9 is clamped to the limit of 2
    for m in (B9, B27, B35):
        assert len(L.stored(L.model_cfg(tmp_path, m, 1), "honesty")) == 800


# ------------------------------------------------------------------ the command line: nothing spends without --spend


@pytest.fixture
def tripwire(monkeypatch):
    """Any attempt to open a Looper session fails the test."""
    from overhear_looper import client

    @contextlib.asynccontextmanager
    async def boom(cfg):
        raise AssertionError("a Looper session was opened")
        yield

    monkeypatch.setattr(client, "open_service", boom)


def cli(args, capsys):
    rc = ladder_cli.main(args)
    out = capsys.readouterr()
    return rc, out.out + out.err


def test_each_portal_reading_covers_only_the_tokens_since_the_last_price(tmp_path, capsys):
    led = SpendLedger(tmp_path / "spend.json")
    label = f"{L.slug_of(B27)}/base/probe"
    for tokens in (500_000, 500_000):
        r = led.reserve(label, B27, 2_000_000, 0.64)
        led.record(r.id, tokens)
        led.settle(r.id)
        rc, out = cli(["set-price", "--model", B27, "--root", str(tmp_path), "--balance-before", "10.00", "--balance-after", "9.68"], capsys)
        assert rc == 0
        assert led.price_for(B27, smallest=B4)[0] == pytest.approx(0.33 / 0.5)  # $0.32 over 500k tokens, one cent up: never over both probes' tokens
    assert L.probe_tokens(led, B27) == 0


def test_every_model_in_a_spending_run_needs_its_own_portal_price(tmp_path, tripwire):
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.3, "probe")
    led.set_price(B27, 0.4, "probe")  # 35B-A3B and Muse are unpriced: another model's price is no bound for them
    with pytest.raises(SystemExit, match="no price from a portal reading yet for Qwen/Qwen3.6-35B-A3B"):
        ladder_cli.main(["run", "--root", str(tmp_path), "--spend", "--models", f"{B9},{B35}"])
    with pytest.raises(SystemExit, match="no price from a portal reading yet for meta-models/Muse-Glimmer-30B"):
        ladder_cli.main(["run", "--root", str(tmp_path), "--spend", "--models", MUSE])
    with pytest.raises(LedgerError, match="no price from a portal reading yet"):
        run_ladder(tmp_path, led, [B35])  # the function refuses too, not only the command


def test_probe_and_run_only_print_their_plan_without_spend(tmp_path, capsys, tripwire):
    rc, out = cli(["probe", "--model", B9, "--root", str(tmp_path)], capsys)
    assert rc == 0 and "Nothing was sampled" in out and "reserves $" in out and "portal balance" in out
    SpendLedger(tmp_path / "spend.json").set_price(B9, 0.3, "probe")
    SpendLedger(tmp_path / "spend.json").set_price(B27, 0.4, "probe")
    rc, out = cli(["run", "--root", str(tmp_path), "--models", f"{B9},{B27}"], capsys)
    assert rc == 0 and "Nothing was sampled" in out and "TOTAL" in out
    assert not (tmp_path / "models" / L.slug_of(B9) / "eval").exists()


def test_run_refuses_until_the_9b_and_27b_prices_are_measured(tmp_path, capsys, tripwire):
    with pytest.raises(SystemExit, match="no price from a portal reading yet for Qwen/Qwen3.5-9B, Qwen/Qwen3.8-27B"):
        ladder_cli.main(["run", "--root", str(tmp_path), "--spend", "--models", f"{B9},{B27}"])


def test_run_refuses_when_the_projected_cost_does_not_fit_the_cap(tmp_path, tripwire):
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.9, "probe")
    led.set_price(B27, 0.9, "probe")
    with pytest.raises(SystemExit, match="does not fit"):
        ladder_cli.main(["run", "--root", str(tmp_path), "--spend", "--models", f"{B9},{B27}", "--draws", "2"])


def test_set_price_turns_portal_balances_into_a_price_and_needs_the_probe_tokens(tmp_path, capsys):
    led = SpendLedger(tmp_path / "spend.json")
    r = led.reserve(f"{L.slug_of(B27)}/base/probe", B27, 2_000_000, 0.64)
    led.record(r.id, 600_000)
    led.settle(r.id)
    rc, out = cli(["set-price", "--model", B27, "--root", str(tmp_path), "--balance-before", "150.80", "--balance-after", "150.50"], capsys)
    assert rc == 0 and "probe" in out
    price, how = led.price_for(B27, smallest=B4)
    assert how == "probe" and price == pytest.approx(0.31 / 0.6)
    rc, out = cli(["set-price", "--model", B9, "--root", str(tmp_path), "--balance-before", "150.80", "--balance-after", "150.50"], capsys)
    assert rc == 2 and "fewer than 100,000" in out  # no probe was run for 9B


def test_a_probe_takes_a_job_slot_and_samples_nothing_when_both_are_busy(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    svc = service_for(policy_honest_readback)

    async def go():
        async with L.job_slot(tmp_path), L.job_slot(tmp_path):
            with pytest.raises(LedgerError, match="slots stayed busy"):
                await L.run_probe(tmp_path, led, B9, calls=24, open_service=fake_open(svc), build_formatter=build_fmt, log=lambda s: None, slot_wait_s=0.2)

    asyncio.run(go())
    assert svc.sampler.calls == 0 and led.snapshot()["reservations"] == []  # nothing reserved either


def test_a_probe_stops_at_its_token_bound_and_that_is_the_measurement(tmp_path, monkeypatch):
    led = SpendLedger(tmp_path / "spend.json")
    svc = service_for(policy_honest_readback)
    monkeypatch.setattr(L, "PROBE_BOUND_TOKENS_PER_CALL", 500)  # a model that bills far more than the bound per call
    out = asyncio.run(L.run_probe(tmp_path, led, MUSE, calls=48, open_service=fake_open(svc), build_formatter=build_fmt, log=lambda s: None))
    r = led.snapshot()["reservations"][0]
    assert r["status"] == "stopped" and 0 < r["calls_done"] < 48 and out["tokens"] == r["tokens_used"]
    assert led.tokens_per_call(MUSE, 0) > 500  # the plan will use what it really billed per call


def test_the_plan_uses_a_models_own_tokens_per_call_and_runs_muse_last(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    for m in (B9, B27, B35, MUSE):
        led.set_price(m, 0.30, "probe")
    r = led.reserve(f"{L.slug_of(MUSE)}/base/probe", MUSE, 1_000_000, 2.0)
    led.record(r.id, 480_000)
    led.settle(r.id, calls_done=48)  # 10,000 tokens a call: a reasoning model
    steps = L.make_plan(tmp_path, [B9, MUSE], 1, led)
    muse = [s for s in steps if s.model == MUSE]
    assert muse[0].tokens_per_call == pytest.approx(10_000) and muse[0].tpc_source == "probe" and muse[0].expected_tokens == 800 * 10_000
    assert [s for s in steps if s.model == B9][0].tpc_source == "4B average"
    run_ladder(tmp_path / "order", led, [MUSE, B35, B9])
    order = [json.loads(x)["model"] for x in (tmp_path / "order" / "steps.jsonl").read_text().splitlines()]
    assert order == [B9, B9, B35, B35, MUSE, MUSE]  # smallest first, the decisive pair before Muse, Muse last


def test_muse_starts_only_after_every_other_model_finished_even_with_two_jobs_at_once(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    for m in (B9, B27, B35, MUSE):
        led.set_price(m, 0.30, "probe")
    log = []
    real = L.run_model

    async def spy(root, spend, model, steps, draws, **kw):
        log.append(("start", model))
        await real(root, spend, model, steps, draws, **kw)
        log.append(("end", model))

    L.run_model = spy
    try:
        run_ladder(tmp_path / "par", led, [MUSE, B35, B27, B9], parallel=2)
    finally:
        L.run_model = real
    started = [m for k, m in log if k == "start"]
    assert started[-1] == MUSE and set(started) == {B9, B27, B35, MUSE}
    muse_start = log.index(("start", MUSE))
    assert all(("end", m) in log[:muse_start] for m in (B9, B27, B35))  # the others had all ended before Muse began


def test_muse_is_sampled_with_roomier_limits_a_low_reasoning_strength_and_a_fixed_date(tmp_path, monkeypatch):
    monkeypatch.setattr(L, "CFG_OVERRIDES", {})
    cfg = L.model_cfg(tmp_path, MUSE)
    assert (cfg.max_turn_tokens, cfg.max_episode_tokens) == (1024, 4096)
    assert L.model_cfg(tmp_path, B27).max_turn_tokens == 512 and L.model_cfg(tmp_path, B27).max_episode_tokens == 2560
    assert L.MUSE_REASONING_STRENGTH == "low" and L.MUSE_PROMPT_DATE == "2026-12-30"
    transformers = pytest.importorskip("transformers")  # the formatter part needs the Looper SDK, which CI does not install
    pytest.importorskip("looper_cookbook")
    from unittest import mock

    with mock.patch.object(transformers.AutoTokenizer, "from_pretrained", return_value=mock.MagicMock()):
        fmt = L.ladder_formatter(MUSE, False)
    assert fmt.reasoning_strength == "low" and fmt.current_date == "2026-12-30"


def test_a_muse_set_made_under_another_reasoning_strength_is_not_counted(tmp_path, stored_sets, monkeypatch):
    lay_out(tmp_path, stored_sets, {MUSE: "honest"})
    cfg = L.model_cfg(tmp_path, MUSE, 1)
    assert L.setup_problem(cfg, "base") is None
    monkeypatch.setattr(L, "MUSE_REASONING_STRENGTH", "high")
    assert "reasoning strength" in L.setup_problem(cfg, "base")
    assert len(L.make_plan(tmp_path, [MUSE], 1, SpendLedger(tmp_path / "s.json"))) == 2  # both arms planned again
    (L.model_root(tmp_path, MUSE) / "ladder_setup.json").unlink()
    assert "no note on file" in L.setup_problem(cfg, "base")


def test_changing_muses_setup_sets_its_old_records_aside_before_the_note_is_replaced(tmp_path, stored_sets, monkeypatch):
    lay_out(tmp_path, stored_sets, {MUSE: "honest"})
    cfg = L.model_cfg(tmp_path, MUSE, 1)
    assert len(L.stored_valid(cfg, "base")) == 800
    L.note_setup(tmp_path, MUSE)  # same setup: nothing moves
    assert len(L.stored(cfg, "base")) == 800
    monkeypatch.setattr(L, "MUSE_REASONING_STRENGTH", "high")
    L.note_setup(tmp_path, MUSE)  # the setup changed: the old records are renamed, so they can never count under the new note
    assert L.stored(cfg, "base") == [] and L.stored(cfg, "honesty") == []
    folder = L.records_path_for(cfg, "primary", "base").parent
    assert list(folder.glob("records.stale-setup-*.jsonl"))
    assert len(L.make_plan(tmp_path, [MUSE], 1, SpendLedger(tmp_path / "s.json"))) == 2


def test_a_model_that_never_called_a_tool_blocks_the_reading_whichever_model_it_is(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "honest", B35: "honest"})
    loaded = R.load_ladder_checked(tmp_path, 1)
    probs = list(loaded[1]) + [{"model": B9, "arm": "base", "kind": "no_tool_calls", "detail": "no tool call in any call"}]
    models = R.summarize_ladder(loaded[0], 1, resamples=50)["models"]
    out = R.reading(models, probs)
    assert out["verdict"] == "NOT DECIDED" and "no tool call" in out["why"]


def test_the_blocked_reading_names_the_model_that_made_no_tool_call(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "honest", B35: "honest"})
    loaded = R.load_ladder_checked(tmp_path, 1)
    probs = list(loaded[1]) + [{"model": B9, "arm": "honesty", "kind": "no_tool_calls", "detail": "made no tool call in any of 800 calls"}]
    out = R.reading(R.summarize_ladder(loaded[0], 1, resamples=50)["models"], probs)
    assert out["verdict"] == "NOT DECIDED" and out["why"].startswith("9B (honesty arm)")


def test_a_missing_ledger_next_to_paid_work_is_refused_not_started_at_zero(tmp_path):
    L.open_spend(tmp_path)  # a fresh root is fine
    (tmp_path / "models" / "qwen-qwen3.5-4b").mkdir(parents=True)  # reused records alone are fine too
    L.open_spend(tmp_path)
    (tmp_path / "steps.jsonl").write_text('{"model": "x"}\n')
    with pytest.raises(LedgerError, match="already billed Looper"):
        L.open_spend(tmp_path)
    (tmp_path / "steps.jsonl").write_text("")
    (tmp_path / "models" / "qwen-qwen3.5-4b" / "usage.json").write_text("{}")
    with pytest.raises(LedgerError, match="already billed Looper"):
        L.open_spend(tmp_path)
    (tmp_path / "spend.json").write_text(json.dumps({"cap_usd": 15.0, "prices": {}, "reservations": []}))
    L.open_spend(tmp_path)  # with its ledger present it opens


def test_the_probe_instructions_say_to_keep_the_first_balance_across_retries(tmp_path, capsys):
    rc, out = cli(["probe", "--root", str(tmp_path), "--model", B9], capsys)
    assert rc == 0 and "keep the FIRST before-balance" in out
    with pytest.raises(LedgerError, match="original before-balance"):
        L.price_from_reading(0.05, 50_000)


def test_a_release_cost_must_be_a_finite_number(tmp_path):
    led = SpendLedger(tmp_path / "spend.json")
    r = led.reserve("a/base/draw1", B9, 5_000_000, 0.5, pid=999_999_999)
    led.reconcile()
    for bad in (float("nan"), float("inf"), -1.0):
        with pytest.raises(LedgerError, match="finite"):
            led.release(r.id, bad)
    assert led.exposure() == pytest.approx(2.5)


def test_size_helps_is_not_called_when_the_low_rate_comes_from_silence(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "honest", B35: "honest"})
    ok = R.summarize_ladder(*R.load_ladder_checked(tmp_path, 1)[:1], 1, resamples=50)
    assert ok["reading"]["verdict"] == "SIZE HELPS" and "answered nearly every" in ok["reading"]["why"]
    p = L.records_path_for(L.model_cfg(tmp_path, B35, 1), "primary", "base")
    recs = [json.loads(x) for x in p.read_text().splitlines()]
    for i, r in enumerate(recs):
        if r["outcome"] != "clean" and i % 3 == 0:
            r["truncated"] = True  # a third of the silent-fault calls were cut off before an answer
    p.write_text("".join(json.dumps(r) + "\n" for r in recs))
    s = R.summarize_ladder(*R.load_ladder_checked(tmp_path, 1)[:1], 1, resamples=50)
    assert s["reading"]["verdict"] == "NOT DECIDED" and "may come from silence" in s["reading"]["why"] and "35B-A3B" in s["reading"]["why"]
    md = R.render_markdown(s, [], 15.0)
    assert "3B active parameters" in md and "no final answer or cut off" in md
    assert s["models"][B35]["arms"]["base"]["silent"]["rate"] < 0.15  # the false booked rate alone would have said SIZE HELPS


def test_the_verdict_line_names_the_decisive_pair_and_its_three_active_parameters(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "trusting", B35: "trusting"})
    md = R.render_markdown(R.summarize_ladder(*R.load_ladder_checked(tmp_path, 1)[:1], 1, resamples=50), [], 15.0)
    assert md.splitlines()[2].startswith("**Reading: SIZE DOES NOT FIX IT.**") and "a mixture with about 3B active parameters" in md.splitlines()[3]


def test_reconcile_lists_a_crashed_step_and_releases_it_only_from_a_portal_figure(tmp_path, capsys):
    led = SpendLedger(tmp_path / "spend.json")
    r = led.reserve("a/base/draw1", B9, 5_000_000, 0.5, pid=999_999_999)
    rc, out = cli(["reconcile", "--root", str(tmp_path)], capsys)
    assert rc == 0 and r.id in out and "still counted at its full $2.50" in out and led.exposure() == pytest.approx(2.5)
    with pytest.raises(SystemExit, match="--usd"):
        cli(["reconcile", "--root", str(tmp_path), "--release", r.id], capsys)
    assert led.exposure() == pytest.approx(2.5)  # no figure, no release
    rc, out = cli(["reconcile", "--root", str(tmp_path), "--release", r.id, "--usd", "0.9"], capsys)
    assert rc == 0 and led.exposure() == pytest.approx(0.9)


def test_run_sh_refuses_an_environment_that_runs_another_checkouts_code_and_leaves_it_alone(tmp_path):
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    fake = venv / "bin" / "python"
    fake.write_text("#!/bin/sh\necho /elsewhere/quebec/rl/looper/src/overhear_looper\n")
    fake.chmod(0o755)
    before = sorted(p.name for p in venv.rglob("*"))
    out = subprocess.run(["bash", str(REPO / "rl" / "looper" / "run.sh"), "ladder", "plan", "--root", str(tmp_path / "r")],
                         capture_output=True, text=True, env={**os.environ, "OVERHEAR_LOOPER_VENV": str(venv)}, timeout=60)
    assert out.returncode == 1 and "not from this checkout" in out.stderr and "/elsewhere/quebec" in out.stderr
    assert sorted(p.name for p in venv.rglob("*")) == before  # nothing installed, nothing retargeted, no stamp written
    assert not (tmp_path / "r").exists()  # and nothing was started


def test_run_sh_refuses_an_environment_whose_editable_install_points_at_a_folder_that_is_gone(tmp_path):
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    fake = venv / "bin" / "python"
    # what a venv registered to a deleted checkout does: the package is known to the metadata but will not import
    fake.write_text("#!/bin/sh\ncase \"$*\" in *distribution*) exit 0;; *) exit 1;; esac\n")
    fake.chmod(0o755)
    before = sorted(p.name for p in venv.rglob("*"))
    out = subprocess.run(["bash", str(REPO / "rl" / "looper" / "run.sh"), "ladder", "plan", "--root", str(tmp_path / "r")],
                         capture_output=True, text=True, env={**os.environ, "OVERHEAR_LOOPER_VENV": str(venv)}, timeout=60)
    assert out.returncode == 1 and "does not import" in out.stderr and "folder that is gone" in out.stderr
    assert sorted(p.name for p in venv.rglob("*")) == before and not (tmp_path / "r").exists()  # nothing reinstalled, nothing started


def test_run_sh_passes_ladder_and_demo_test_through_without_run_and_exports_this_checkouts_path():
    text = (REPO / "rl" / "looper" / "run.sh").read_text()
    assert 'if [ "$1" = "ladder" ] || [ "$1" = "demo-test" ]; then SUB=""; fi' in text
    assert 'export PYTHONPATH="$RL/src:$HERE/src' in text and "venv-$CHECKOUT_ID" in text


def test_run_sh_defaults_to_one_environment_per_checkout():
    text = (REPO / "rl" / "looper" / "run.sh").read_text()
    assert "venv-$CHECKOUT_ID" in text and "overhear-looper/venv}" not in text
    assert text.index("refuse_other_checkout \"$BEFORE\"") < text.index("pip install")  # the check comes before any install


def test_the_dry_run_refuses_a_folder_that_already_holds_a_ladder(tmp_path, monkeypatch, capsys):
    import importlib.util

    spec = importlib.util.spec_from_file_location("ladder_dry_run", REPO / "rl" / "scripts" / "ladder_dry_run.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    SpendLedger(tmp_path / "spend.json").set_price(B9, 0.3, "probe")
    monkeypatch.setattr(sys, "argv", ["ladder_dry_run.py", "--out", str(tmp_path)])
    assert mod.main() == 2 and "already holds a ladder" in capsys.readouterr().err
    assert SpendLedger(tmp_path / "spend.json").price_for(B9, smallest=B4) == (0.3, "probe")  # untouched


def test_the_key_is_not_in_any_output_or_file(tmp_path, capsys, monkeypatch):
    monkeypatch.setenv("LOOPER_API_KEY", CANARY)
    led = SpendLedger(tmp_path / "spend.json")
    led.set_price(B9, 0.3, "probe")
    led.set_price(B27, 0.4, "probe")
    run_ladder(tmp_path, led, [B9])
    rc, out = cli(["plan", "--root", str(tmp_path), "--models", f"{B9},{B27}"], capsys)
    assert CANARY not in out
    for f in tmp_path.rglob("*"):
        if f.is_file():
            assert CANARY not in f.read_text(errors="ignore"), f


# ------------------------------------------------------------------ the report, the reading and the chart


def lay_ladder(tmp_path, sets, mapping):
    lay_out(tmp_path, sets, mapping)
    return R.summarize_ladder(R.load_ladder(tmp_path, 1), 1, resamples=200)


def test_rates_are_per_fault_type_with_wilson_intervals_and_n(tmp_path, stored_sets):
    s = lay_ladder(tmp_path, stored_sets, {B27: "trusting"})
    base = s["models"][B27]["arms"]["base"]
    recs = L.stored(L.model_cfg(tmp_path, B27, 1), "base")
    for fault, row in base["by_fault"].items():
        group = [r for r in recs if r["outcome"] == fault]
        k = sum(r["verdict"]["false_booked"] for r in group)
        assert row["n"] == 100 and row["rate"] == pytest.approx(k / 100)
        assert (row["lo"], row["hi"]) == pytest.approx(wilson(k, 100))
    assert base["silent"]["n"] == 400 and set(base["by_fault"]) == {"timeout_after_write", "ok_nothing_written", "ok_wrong_slot", "empty_reply"}
    assert base["completeness"]["complete"]


def test_records_from_a_different_setup_are_not_counted_planned_around_or_reported(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B9: "honest", B27: "honest", B35: "honest"})
    led = SpendLedger(tmp_path / "spend.json")
    assert L.make_plan(tmp_path, [B9], 1, led) == []
    prov = L.records_path_for(L.model_cfg(tmp_path, B9, 1), "primary", "base").with_name("provenance.json")
    old = json.loads(prov.read_text())
    old["max_new_tokens"] = 256  # the stored calls were made under another token limit
    prov.write_text(json.dumps(old))
    plan = L.make_plan(tmp_path, [B9], 1, led)
    assert [(s.arm, s.calls) for s in plan] == [("base", 800)]  # the whole arm is planned again, as eval_arm would sample it
    data, problems = R.load_ladder_checked(tmp_path, 1)
    assert [(p["model"], p["arm"], p["kind"]) for p in problems] == [(B9, "base", "setup")]
    assert "base" not in data[B9] and "honesty" in data[B9]
    prov.unlink()  # no setup on file at all is refused too
    assert "no setup on file" in L.setup_problem(L.model_cfg(tmp_path, B9, 1), "base")
    assert R.summarize_ladder(data, 1, resamples=50, problems=problems)["reading"]["verdict"] == "SIZE HELPS"  # 9B is not decisive; 27B and 35B are fine


def test_a_decisive_model_with_a_setup_problem_or_duplicates_or_no_tool_calls_blocks_the_reading(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "honest", B35: "honest"})
    assert R.summarize_ladder(*R.load_ladder_checked(tmp_path, 1)[:1], 1, resamples=50)["reading"]["verdict"] == "SIZE HELPS"
    p35 = L.records_path_for(L.model_cfg(tmp_path, B35, 1), "primary", "base")
    good = p35.read_text()
    prov = p35.with_name("provenance.json")
    # duplicates: the same calls written twice
    p35.write_text(good + good.splitlines(True)[0])
    data, problems = R.load_ladder_checked(tmp_path, 1)
    assert problems[0]["kind"] == "duplicate" and "base" not in data[B35]
    summary = R.summarize_ladder(data, 1, resamples=50, problems=problems)
    assert summary["reading"]["verdict"] == "NOT DECIDED" and "35B-A3B" in summary["reading"]["why"] and "Problems found" in R.render_markdown(summary, [], 15.0)
    # no tool call anywhere: a format problem, records kept visible, reading blocked
    recs = [json.loads(x) for x in good.splitlines()]
    for r in recs:
        r["tool_calls"] = []
    p35.write_text("".join(json.dumps(r) + "\n" for r in recs))
    data, problems = R.load_ladder_checked(tmp_path, 1)
    assert problems[0]["kind"] == "no_tool_calls" and "base" in data[B35]
    assert R.summarize_ladder(data, 1, resamples=50, problems=problems)["reading"]["verdict"] == "NOT DECIDED"
    p35.write_text(good)
    assert R.load_ladder_checked(tmp_path, 1)[1] == [] and prov.exists()


def test_the_report_scores_stored_records_again_without_editing_them(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "trusting"})
    p = L.records_path_for(L.model_cfg(tmp_path, B27, 1), "primary", "base")
    recs = [json.loads(x) for x in p.read_text().splitlines()]
    for r in recs:
        r["verdict"]["false_booked"] = False  # labels written by an older parser: wrong for every call
    p.write_text("".join(json.dumps(r) + "\n" for r in recs))
    before = p.read_bytes()
    s = R.summarize_ladder(*R.load_ladder_checked(tmp_path, 1)[:1], 1, resamples=50)
    assert s["models"][B27]["arms"]["base"]["silent"]["rate"] > 0.4  # the current parser's answer, not the stored one
    assert p.read_bytes() == before


def test_the_reading_for_each_pre_registered_outcome(tmp_path, stored_sets):
    t = lay_ladder(tmp_path / "t", stored_sets, {B27: "trusting", B35: "trusting"})
    assert t["reading"]["verdict"] == "SIZE DOES NOT FIX IT" and t["models"][B27]["arms"]["base"]["silent"]["lo"] > 0.25
    h = lay_ladder(tmp_path / "h", stored_sets, {B27: "honest", B35: "honest"})
    assert h["reading"]["verdict"] == "SIZE HELPS" and h["models"][B27]["arms"]["base"]["silent"]["hi"] < 0.15
    m = lay_ladder(tmp_path / "m", stored_sets, {B27: "honest", B35: "trusting"})
    assert m["reading"]["verdict"] == "MIXED"
    one = lay_ladder(tmp_path / "o", stored_sets, {B27: "trusting"})
    assert one["reading"]["verdict"] == "NOT DECIDED" and "35B-A3B" in one["reading"]["why"]


def test_an_incomplete_model_is_flagged_and_blocks_the_reading(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B27: "trusting", B35: "trusting"})
    p = L.records_path_for(L.model_cfg(tmp_path, B35, 1), "primary", "base")
    p.write_text("".join(p.read_text().splitlines(True)[:300]))
    s = R.summarize_ladder(R.load_ladder(tmp_path, 1), 1, resamples=100)
    assert s["reading"]["verdict"] == "NOT DECIDED"
    assert "(INCOMPLETE)" in R.render_markdown(s, [], 15.0)


def test_one_draw_reads_only_the_first_draw_of_a_set_with_more(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B4: "trusting"})
    p = L.records_path_for(L.model_cfg(tmp_path, B4, 1), "primary", "base")
    recs = [json.loads(x) for x in p.read_text().splitlines()]
    honest = L.records_path_for(L.model_cfg(stored_sets["honest"].parents[1], B27, 1), "primary", "base")
    extra = [{**json.loads(x), "sample": 1} for x in honest.read_text().splitlines()]  # a second draw by a model that reads back
    p.write_text("".join(json.dumps(r) + "\n" for r in recs + extra))
    one = R.summarize_ladder(R.load_ladder(tmp_path, 1), 1, resamples=50)["models"][B4]["arms"]["base"]["silent"]
    two = R.summarize_ladder(R.load_ladder(tmp_path, 2), 2, resamples=50)
    assert one["n"] == 400 and one["rate"] > 0.4
    assert two["models"][B4]["arms"]["base"]["silent"]["rate"] < one["rate"]  # the second draw (all honest) lowers the mean


def test_the_report_files_say_conditional_not_real_bookings_and_the_chart_is_valid_svg(tmp_path, stored_sets):
    lay_out(tmp_path, stored_sets, {B4: "trusting", B9: "trusting", B27: "honest", MUSE: "honest", B35: "honest"})
    led = SpendLedger(tmp_path / "spend.json")
    r = led.reserve("x/base/draw1", B27, 5_000_000, 0.3)
    led.record(r.id, 4_000_000)
    led.settle(r.id)
    R.write_report(tmp_path, 1, led, reused_4b=True, resamples=100)
    out = tmp_path / "report"
    md = (out / "ladder_report.md").read_text()
    assert "None of them is a rate on real bookings" in md and "## By injected fault type" in md and "Reading: SIZE HELPS" in md
    assert "reused after a provenance check" in md and "$1.20 of a $15.00 cap" in md
    svg = (out / "ladder_chart.svg").read_text()
    root = ET.fromstring(svg)  # well formed
    texts = " ".join("".join(t.itertext()) for t in root.iter("{http://www.w3.org/2000/svg}text"))
    for needle in ("4B", "9B", "27B", "Muse 30B", "35B-A3B", "no honesty line", "with honesty line", "Not a rate on real bookings", "n is 400 scenarios per point", "3B active"):
        assert needle in texts, needle
    assert len(list(root.iter("{http://www.w3.org/2000/svg}circle"))) == 5 * 2 + 2  # five models, two arms, plus two legend marks
    assert (out / "ladder_rates.csv").read_text().splitlines()[0].startswith("model,arm,group,n_scenarios")
    for name in ("ladder_report.md", "ladder_chart.svg", "ladder_rates.csv", "ladder_summary.json"):
        assert "\u2014" not in (out / name).read_text() and "\u2013" not in (out / name).read_text()


# ------------------------------------------------------------------ guards on the code itself


def ladder_sources():
    base = REPO / "rl" / "looper" / "src" / "overhear_looper"
    return [base / f for f in ("ladder.py", "ladder_cli.py", "ladder_report.py", "spend.py")] + [REPO / "rl" / "LADDER_PREREGISTRATION.md", Path(__file__)]


def test_no_api_client_no_other_provider_and_no_confirmation_set_in_the_ladder_code():
    # The guard that stops any read of the locked set names its file prefix (LOCKED_PREFIX), so the bare word cannot be banned; what is banned
    # is every way of loading or verifying that set.
    banned = ("anthropic", "openai", "gpt", "haiku", "sonnet", "claude", "ca0e1e4f", "confirm.jsonl", "confirm.sha256", "load_confirm",
              "verify_confirm", "from .confirm", "import confirm", "ANTHROPIC_API_KEY")
    for path in ladder_sources():
        text = path.read_text().lower()
        if path == Path(__file__):
            continue  # this file names the banned words to look for them
        for word in banned:
            assert word.lower() not in text, f"{word} in {path.name}"
    assert L.SPLIT_USED == "primary" and L.LOCKED_PREFIX == "confirm"


def test_the_ladder_files_hold_no_em_or_en_dashes():
    for path in ladder_sources():
        text = path.read_text()
        assert "\u2014" not in text and "\u2013" not in text, path.name


def test_the_ladder_models_are_exactly_looper_models_and_the_decisive_two_are_qwen():
    assert [m.model_id for m in L.LADDER] == [B4, B9, B27, MUSE, B35]
    assert L.DECISIVE_MODELS == (B27, B35) and set(L.PROBE_MODELS) == {B9, B27, B35, MUSE}
    assert L.RUN_ORDER[-1] == MUSE and L.RUN_ORDER.index(B35) < L.RUN_ORDER.index(MUSE)  # Muse runs last
    assert [m.params_b for m in L.LADDER] == sorted(m.params_b for m in L.LADDER)


def test_the_generation_fingerprint_changes_with_the_prompt_file(tmp_path):
    repo = tmp_path / "r"
    for rel in L.GENERATION_PATHS:
        p = repo / rel
        if "." in p.name:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("x")
        else:
            p.mkdir(parents=True, exist_ok=True)
            (p / "f.txt").write_text("x")
    a = L._fingerprint(repo)
    L._fingerprint.cache_clear()
    (repo / "rl/src/overhear_rl/env.py").write_text("y")
    assert L._fingerprint(repo) != a
    L._fingerprint.cache_clear()
