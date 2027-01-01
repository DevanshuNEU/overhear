import asyncio
import json

import pytest
from conftest import item, say
from overhear_looper.usage import Tokens

from overhear_reader import budget, haiku
from overhear_reader.fakes import FakeFormatter, FakeService
from overhear_reader.looper_jobs import (
    ReaderConfig,
    read_done,
    read_status,
    sample_readings,
    train_sft,
)
from overhear_reader.schema import Reading, canonical_json

# ------------------------------------------------------------------ Looper ledger


def test_cap_is_never_above_thirty_whatever_is_passed(tmp_path):
    led = budget.open_ledger(tmp_path)
    huge = Tokens(train_tokens=int(250e6))  # $37.50 at the 4B planning price
    with pytest.raises(budget.BudgetStop):
        budget.reserve(led, "train/qwen3.5-4b/x", huge, "a huge step", cap_usd=1000.0)
    assert budget.spent_usd(led) == 0.0


def test_a_larger_model_is_charged_four_times(tmp_path):
    assert budget.price_planning("qwen3.8-27b") == 4 * budget.price_planning("qwen3.5-4b")
    led = budget.open_ledger(tmp_path)
    with pytest.raises(budget.BudgetStop):  # 60M tokens: $9 on 4B, $36 on a 27B
        budget.reserve(led, "teacher/qwen3.8-27b/x", Tokens(prompt_tokens=int(60e6)), "labels")
    budget.reserve(led, "train/qwen3.5-4b/x", Tokens(train_tokens=int(60e6)), "train")


def test_a_third_open_step_is_refused(tmp_path):
    led = budget.open_ledger(tmp_path)
    budget.reserve(led, "train/qwen3.5-4b/a", Tokens(train_tokens=1000), "a")
    budget.reserve(led, "train/qwen3.5-4b/b", Tokens(train_tokens=1000), "b")
    with pytest.raises(budget.BudgetStop, match="already open"):
        budget.reserve(led, "train/qwen3.5-4b/c", Tokens(train_tokens=1000), "c")


def test_job_slots_allow_two_and_refuse_a_third(tmp_path):
    with budget.job_slot(tmp_path), budget.job_slot(tmp_path):
        with pytest.raises(budget.BudgetStop, match="already running"):
            with budget.job_slot(tmp_path):
                pass
    with budget.job_slot(tmp_path):  # a slot is free again after the others exit
        pass


# ------------------------------------------------------------------ Looper jobs on fakes


def oracle(messages):
    return canonical_json(Reading("booked", None, "14:30"))


def toy_rows(n):
    return [{"messages": [{"role": "system", "content": "g"}, {"role": "user", "content": f"call {i}"}, {"role": "assistant", "content": canonical_json(Reading("booked", None, "14:30"))}]} for i in range(n)]


def small_cfg():
    return ReaderConfig(batch_size=4, epochs=2, save_every=2, chunk=5, max_seq_len=60_000)


def test_train_finishes_saves_weights_and_settles_every_reservation(tmp_path):
    svc, fmt, led = FakeService(oracle), FakeFormatter(), budget.open_ledger(tmp_path)
    st = asyncio.run(train_sft(small_cfg(), svc, fmt, led, arm="scorer", seed=1, rows=toy_rows(12), root=tmp_path, log=lambda s: None))
    assert st["done"] and st["weights_checkpoint"]["name"] == "overhear-reader-scorer-s1"
    assert not led.reservations and budget.spent_usd(led) > 0
    assert svc.training_configs[0].model == "Qwen/Qwen3.5-4B"


def test_train_resumes_from_the_saved_state_after_a_drop(tmp_path):
    svc, fmt, led = FakeService(oracle), FakeFormatter(), budget.open_ledger(tmp_path)
    svc.fail_at = 4
    with pytest.raises(RuntimeError):
        asyncio.run(train_sft(small_cfg(), svc, fmt, led, arm="scorer", seed=1, rows=toy_rows(12), root=tmp_path, log=lambda s: None))
    st = read_status(tmp_path / "runs" / "scorer-s1")
    assert st["state_checkpoint"]["step"] == 2 and not st.get("done")
    # the step that was in flight stays counted until reconcile; clear it as the operator would
    led.reservations.clear() if hasattr(led, "reservations") else None
    svc.fail_at = None
    led2 = budget.open_ledger(tmp_path)
    for rid in list(led2.reservations):
        led2.settle(rid, Tokens())
    st = asyncio.run(train_sft(small_cfg(), svc, fmt, led2, arm="scorer", seed=1, rows=toy_rows(12), root=tmp_path, log=lambda s: None))
    assert st["done"] and svc.training_configs[-1].init_checkpoint_id is not None


def test_train_refuses_when_the_cap_would_be_passed(tmp_path):
    svc, fmt, led = FakeService(oracle), FakeFormatter(), budget.open_ledger(tmp_path)
    with pytest.raises(budget.BudgetStop):
        asyncio.run(train_sft(small_cfg(), svc, fmt, led, arm="scorer", seed=1, rows=toy_rows(12), root=tmp_path, cap_usd=0.0000001, log=lambda s: None))
    assert not svc.all_calls  # nothing was sent


def test_smoke_stops_early_without_final_weights(tmp_path):
    svc, fmt, led = FakeService(oracle), FakeFormatter(), budget.open_ledger(tmp_path)
    st = asyncio.run(train_sft(small_cfg(), svc, fmt, led, arm="scorer", seed=1, rows=toy_rows(12), root=tmp_path, max_steps=1, log=lambda s: None))
    assert st.get("smoke") and not st.get("done") and len(svc.all_calls) == 1


def test_sampling_writes_one_row_per_call_and_resumes(tmp_path):
    its = [item([say("You are booked at 2:30 PM.")], id=f"s{i}") for i in range(12)]
    svc, fmt, led = FakeService(oracle), FakeFormatter(), budget.open_ledger(tmp_path)
    out = tmp_path / "out.jsonl"
    kw = dict(sampler_name="base:Qwen/Qwen3.5-4B", variant="speech", out_path=out, label="probe/qwen3.5-4b/t", log=lambda s: None)
    r = asyncio.run(sample_readings(small_cfg(), svc, fmt, led, items=its, **kw))
    assert r["sampled"] == 12 and len(read_done(out)) == 12 and not led.reservations
    assert asyncio.run(sample_readings(small_cfg(), svc, fmt, led, items=its, **kw))["sampled"] == 0
    assert all(rq["params"].temperature == 0.0 for rq in svc.sampler.requests)


def test_sampling_cap_stops_before_any_request(tmp_path):
    its = [item([say("hi")], id=f"s{i}") for i in range(5)]
    svc, fmt, led = FakeService(oracle), FakeFormatter(), budget.open_ledger(tmp_path)
    with pytest.raises(budget.BudgetStop):
        asyncio.run(sample_readings(small_cfg(), svc, fmt, led, items=its, sampler_name="base:x", variant="speech", out_path=tmp_path / "o.jsonl", label="probe/qwen3.5-4b/t", cap_usd=1e-9, log=lambda s: None))
    assert not svc.sampler.requests


# ------------------------------------------------------------------ Haiku


def reqs(n=3):
    return haiku.build_requests({"gold": [item([say("You are booked at 2:30 PM.")], id=f"h{i}") for i in range(n)]})


def ok_post(key, body):
    return {"content": [{"type": "text", "text": canonical_json(Reading("booked", None, "14:30"))}], "usage": {"input_tokens": 1000, "output_tokens": 30}}


def test_estimate_sends_nothing_and_counts(monkeypatch):
    def boom(*a, **k):
        raise AssertionError("the estimate must not touch the network")

    monkeypatch.setattr(haiku, "post_message", boom)
    est = haiku.estimate(reqs(10))
    assert est["requests"] == 10 and est["usd_worst"] > est["usd_typical"] > 0 and est["model"] == "claude-haiku-5-5"
    assert "nothing sent" in haiku.estimate_text(est)


def test_run_settles_each_request_and_resumes(tmp_path):
    led, out = budget.ApiLedger(tmp_path / "api.json"), tmp_path / "h.jsonl"
    r = haiku.run(reqs(3), out, led, post=ok_post, log=lambda s: None)
    assert r["sent"] == 3 and not r["stopped"]
    rows = [json.loads(l) for l in out.read_text().splitlines()]
    assert rows[0]["reading"]["stance"] == "booked"
    again = haiku.run(reqs(3), out, led, post=ok_post, log=lambda s: None)
    assert again["sent"] == 0 and again["already_done"] == 3
    assert led.spent() == pytest.approx(3 * (1000 / 1e6 * haiku.ASSUMED_PRICE_IN + 30 / 1e6 * haiku.ASSUMED_PRICE_OUT))


def test_run_stops_at_the_five_dollar_cap(tmp_path):
    led = budget.ApiLedger(tmp_path / "api.json")
    with led._locked() as doc:
        doc["settled_usd"] = 4.9999
    r = haiku.run(reqs(3), tmp_path / "h.jsonl", led, post=ok_post, log=lambda s: None)
    assert r["sent"] == 0 and "API budget" in r["stopped"]
    assert led.reserve.__defaults__[0] == budget.API_CAP_USD == 5.0
    with pytest.raises(budget.BudgetStop):  # a caller cannot raise the cap
        led.reserve(0.01, cap_usd=50.0)


def test_a_failed_request_keeps_its_worst_case_counted(tmp_path):
    led = budget.ApiLedger(tmp_path / "api.json")

    def bad(key, body):
        raise RuntimeError("timeout")

    r = haiku.run(reqs(2), tmp_path / "h.jsonl", led, post=bad, log=lambda s: None)
    assert r["sent"] == 0 and "stays counted" in r["stopped"] and led.spent() > 0


def test_key_comes_from_the_environment_and_never_appears(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    with pytest.raises(SystemExit, match="ANTHROPIC_API_KEY"):
        haiku.run(reqs(1), tmp_path / "h.jsonl", budget.ApiLedger(tmp_path / "a.json"))
    secret = "-".join(["not", "a", "real", "key", "for", "the", "test"])  # built at runtime: no key-shaped literal in the repo
    monkeypatch.setenv("ANTHROPIC_API_KEY", secret)
    seen = {}

    def spy(key, body):
        seen["key"] = key
        raise RuntimeError(f"401 for {key}")

    log = []
    haiku.run(reqs(1), tmp_path / "h2.jsonl", budget.ApiLedger(tmp_path / "a2.json"), post=None if False else spy, log=log.append)
    cap = capsys.readouterr()
    assert secret not in cap.out + cap.err + "".join(log) + (tmp_path / "a2.json").read_text()
