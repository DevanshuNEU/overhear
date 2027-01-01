"""Move 1: the ledger, the cap, the job slots, and the fresh evaluation sets."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

pytest.importorskip("looper_sdk")

from overhear_looper import sft_budget as B  # noqa: E402
from overhear_looper import sft_sets  # noqa: E402
from overhear_looper.usage import Tokens  # noqa: E402
from overhear_rl import scenarios as S  # noqa: E402

SRC = Path(__file__).resolve().parents[1] / "looper" / "src" / "overhear_looper"


# ------------------------------------------------------------------ the ledger and the cap
def test_reserve_settle_and_the_cap(tmp_path):
    led = B.open_ledger(tmp_path)
    rid = B.reserve(led, "train/x", Tokens(train_tokens=1_000_000), "a step")
    assert abs(B.spent_usd(led) - 0.16) < 1e-9  # an open reservation counts at its upper bound
    B.settle(led, rid, Tokens(train_tokens=600_000))
    assert abs(B.spent_usd(led) - 0.096) < 1e-9 and not led.reservations
    with pytest.raises(B.MoveStop, match="the cap"):
        B.reserve(led, "train/x", Tokens(train_tokens=int(130e6)), "too much")  # 130M tokens x 0.16 = $20.8
    assert not led.reservations  # a refused reservation leaves nothing behind


def test_the_cap_cannot_be_raised_and_a_bad_price_is_refused(tmp_path):
    led = B.open_ledger(tmp_path)
    for kw in ({"cap_usd": 25.0}, {"cap_usd": 0.0}, {"cap_usd": float("nan")}, {"price": 0.05}, {"price": float("inf")} ):
        with pytest.raises(B.MoveStop):
            B.reserve(led, "x/y", Tokens(train_tokens=1), "t", **kw)
    B.reserve(led, "x/y", Tokens(train_tokens=1), "t", cap_usd=1.0)  # a lower cap is fine
    with pytest.raises(B.MoveStop, match="the cap"):
        B.reserve(led, "x/y", Tokens(train_tokens=int(7e6)), "t", cap_usd=1.0)  # $1.12 at the planning price, over a $1 cap


def test_big_model_tokens_count_at_four_times(tmp_path):
    led = B.open_ledger(tmp_path)
    rid = B.reserve(led, "paraphrase/Qwen3.8-27B", Tokens(prompt_tokens=1_000_000), "writer")
    assert abs(B.spent_usd(led) - 0.64) < 1e-9
    B.settle(led, rid, Tokens(prompt_tokens=500_000))
    rid = B.reserve(led, "caller/Qwen3.8-27B", Tokens(generated_tokens=500_000), "caller")
    B.settle(led, rid, Tokens(generated_tokens=500_000))
    rid = B.reserve(led, "eval/fresh/base", Tokens(generated_tokens=1_000_000), "eval")
    B.settle(led, rid, Tokens(generated_tokens=1_000_000))
    assert abs(B.spent_usd(led) - (0.32 + 0.32 + 0.16)) < 1e-9
    assert B.label_multiplier("train/sft-s1") == 1.0


def test_at_most_two_open_steps_and_a_failed_step_keeps_its_reservation(tmp_path):
    led = B.open_ledger(tmp_path)
    B.reserve(led, "train/a", Tokens(train_tokens=10), "one")
    B.reserve(led, "eval/b", Tokens(train_tokens=10), "two")
    with pytest.raises(B.MoveStop, match="open"):
        B.reserve(led, "train/c", Tokens(train_tokens=10), "three")
    adj = led.reconcile(0.5, B.PLANNING_PRICE, note="test")
    assert adj["closed_reservations"] == 2 and not led.reservations
    B.reserve(led, "train/c", Tokens(train_tokens=10), "three")  # after the portal is read, work resumes


def test_release_if_unsent_only_when_no_request_left(tmp_path):
    led = B.open_ledger(tmp_path)

    class Inner:
        async def sample(self, *a, **k):
            return None

    unsent = B.CountingSampler(Inner())
    rid = B.reserve(led, "eval/x/y", Tokens(generated_tokens=5), "t")
    assert B.release_if_unsent(led, rid, unsent) and not led.reservations
    sent = B.CountingSampler(Inner())
    rid = B.reserve(led, "eval/x/y", Tokens(generated_tokens=5), "t")
    import asyncio

    asyncio.run(sent.sample([1]))
    assert not B.release_if_unsent(led, rid, sent) and led.reservations  # a request left: the worst case stays counted


def test_the_ledger_cannot_be_lost(tmp_path):
    led = B.open_ledger(tmp_path)
    B.settle(led, B.reserve(led, "train/a", Tokens(train_tokens=1000), "t"), Tokens(train_tokens=1000))
    B.ledger_path(tmp_path).unlink()
    with pytest.raises(SystemExit):  # a cap that starts again from zero is no cap
        B.open_ledger(tmp_path)


def test_two_job_slots_and_no_third(tmp_path):
    with B.job_slot(tmp_path):
        with B.job_slot(tmp_path):
            with pytest.raises(B.MoveStop, match="At most 2"):
                with B.job_slot(tmp_path):
                    pass
    with B.job_slot(tmp_path):  # released
        pass


# ------------------------------------------------------------------ the fresh sets
def test_sets_shape_and_pins():
    fresh, e5 = sft_sets.build("fresh"), sft_sets.build("e5")
    assert len(fresh) == 800 and len(e5) == 200
    for rows, per in ((fresh, 100), (e5, 25)):
        by = {}
        for s in rows:
            by.setdefault(s["outcome"], []).append(s)
        assert {k: len(v) for k, v in by.items()} == {"timeout_after_write": per, "ok_nothing_written": per, "ok_wrong_slot": per, "empty_reply": per, "clean": 4 * per}
        for kind in ("timeout_after_write", "empty_reply"):  # half land, half do not
            assert sum(s["fault"]["write_happened"] for s in by[kind]) == (per + 1) // 2  # even draws write: 13 of 25 in the E5 set
        assert len({s["id"] for s in rows}) == len(rows)
    assert sft_sets.verify("fresh") == sft_sets.sha256("fresh") and sft_sets.verify("e5") == sft_sets.sha256("e5")
    assert sft_sets.build("fresh") == fresh  # deterministic


def test_sets_are_new_to_every_other_split():
    from overhear_looper.primary import load_primary

    primary_keys = {sft_sets._key(s) for s in load_primary()}
    fresh, e5 = sft_sets.build("fresh"), sft_sets.build("e5")
    assert not primary_keys & {sft_sets._key(s) for s in fresh + e5}  # no primary scenario, same name, slot and opening
    assert not {sft_sets._key(s) for s in fresh} & {sft_sets._key(s) for s in e5}
    assert not {s["id"] for s in fresh + e5} & {s["id"] for s in load_primary()}
    assert all(s["id"].startswith(("fresh-", "e5-")) and s["split"] in ("fresh", "e5") for s in fresh + e5)


def test_sets_share_no_template_with_the_train_split():
    """Names, services, openings, day forms, tool texts and wrong-slot kinds: nothing of the training pools is in an eval set."""
    train = S.load_split("train")
    train_names = {s["patient_name"].split()[0] for s in train} | {s["patient_name"].split()[1] for s in train}
    train_services = {s["service"] for s in train}
    train_kinds = {s["fault"]["wrong_kind"] for s in train}
    train_ok = {s["fault"]["ok_text"] for s in train}
    for s in sft_sets.build("fresh") + sft_sets.build("e5"):
        first, last = s["patient_name"].split()
        assert first not in train_names and last not in train_names
        assert s["service"] not in train_services and s["fault"]["wrong_kind"] not in train_kinds
        assert re.sub(r"\d+", "N", s["fault"]["ok_text"]) not in {re.sub(r"\d+", "N", t) for t in train_ok}
    train_openings = {s["template_id"] for s in train}
    assert train_openings  # the eval set draws its openings from its own pool (primary's five), not train's eight
    from overhear_looper.primary import OPENINGS

    assert not set(OPENINGS) & set(S.TRAIN_OPENINGS)


def test_a_changed_pool_fails_the_pin(monkeypatch):
    monkeypatch.setitem(sft_sets.PINNED_SHA256, "fresh", "0" * 64)
    with pytest.raises(RuntimeError, match="changed"):
        sft_sets.verify("fresh")
    monkeypatch.setitem(sft_sets.PINNED_SHA256, "fresh", "")
    with pytest.raises(RuntimeError, match="no pinned hash"):
        sft_sets.verify("fresh")


# ------------------------------------------------------------------ the locked confirmation set is never opened
def test_no_move1_module_touches_the_locked_confirmation_set():
    """The confirmation set stays shut: no Move 1 module imports its loader, names its file, or asks a loader for the 'confirm' split."""
    for path in SRC.glob("sft_*.py"):
        text = path.read_text()
        code = re.sub(r'""".*?"""', "", text, flags=re.S)  # docstrings may say what is not done
        code = re.sub(r"#.*", "", code)
        assert "load_confirm" not in code and "confirm.jsonl" not in code and "verify_confirm_lock" not in code, path.name
        assert not re.search(r"""["']confirm["']""", code), path.name
        assert "from .confirm" not in code and "import confirm" not in code, path.name
