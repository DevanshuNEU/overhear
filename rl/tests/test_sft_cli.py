"""The Move 1 command line: the guards that keep a spend command from starting (free to test, nothing here reaches a network), the order of the steps,
the stop rule, and that the key never reaches the screen."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("looper_sdk")

sys.path[:0] = [str(Path(__file__).resolve().parent)]

from sft_support import NamedSamplers  # noqa: E402
from test_sft_pipeline import FMT, _eval, _train_all  # noqa: E402

from overhear_looper import auth  # noqa: E402
from overhear_looper import client as looper_client  # noqa: E402
from overhear_looper import sft_budget as B  # noqa: E402
from overhear_looper import sft_cli as cli  # noqa: E402
from overhear_looper import sft_sets  # noqa: E402
from overhear_rl.rollout import policy_trusting  # noqa: E402
from overhear_rl.scenarios import load_split  # noqa: E402


@pytest.fixture
def no_network(monkeypatch):
    """Any attempt to open a Looper session fails the test."""
    def boom(cfg):
        raise AssertionError("a Looper session was opened")

    monkeypatch.setattr(looper_client, "open_service", boom)
    monkeypatch.setattr(auth, "load_api_key", lambda *a, **k: (_ for _ in ()).throw(AssertionError("the key was read")))


@pytest.fixture(autouse=True)
def fake_formatter(monkeypatch):
    """The commands that build datums ask for the model's formatter; CI has no cookbook or tokenizer, so they get the byte formatter."""
    monkeypatch.setattr(looper_client, "build_formatter", lambda model_id, thinking: FMT)


def run(capsys, *argv):
    rc = cli.main(list(argv))
    return rc, capsys.readouterr().out


def test_plan_is_free_and_prints_the_cap_and_every_command(no_network, capsys, tmp_path):
    rc, out = run(capsys, "plan", "--root", str(tmp_path))
    assert rc == 0 and "$20" in out
    for step in ("smoke", "paraphrase", "train", "eval", "e5"):
        assert step in out


@pytest.mark.parametrize("argv", [["smoke"], ["paraphrase"], ["train", "--seed", "1"], ["eval", "--split", "dev"], ["e5"]])
def test_every_spend_command_needs_the_committed_prereg_and_sends_nothing(no_network, capsys, tmp_path, monkeypatch, argv):
    monkeypatch.setattr(cli, "prereg_path", lambda: tmp_path / "missing.md")
    rc, out = run(capsys, *argv, "--root", str(tmp_path / "root"), "--prereg-sha", "abc123")
    assert rc == 2 and "STOPPED: nothing was sent" in out and "pre-registration must be committed" in out


def _git_repo(tmp_path: Path, text: str = "# pre-registration\n") -> Path:
    repo = tmp_path / "repo"
    (repo / "rl").mkdir(parents=True)
    (repo / cli.PREREG).write_text(text)
    for cmd in (["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"]):
        subprocess.run(["git", "-C", str(repo), *cmd], check=True, capture_output=True)
    return repo


def test_refusal_wants_the_exact_sha_of_a_committed_file(tmp_path, monkeypatch):
    repo = _git_repo(tmp_path)
    monkeypatch.setattr(cli, "repo_root", lambda: repo)
    monkeypatch.setattr(cli, "code_digest", lambda: "abc")
    sha = cli.prereg_sha()
    assert len(sha) == 12 and cli.refuse_problems(sha) == []
    assert any("--prereg-sha must be" in p for p in cli.refuse_problems("deadbeef0000"))
    assert any("--prereg-sha must be" in p for p in cli.refuse_problems(None))
    (repo / cli.PREREG).write_text("# edited after the fact\n")
    assert any("uncommitted" in p for p in cli.refuse_problems(cli.prereg_sha()))  # a changed file is not the registered one
    monkeypatch.setattr(cli, "code_digest", lambda: "abc+dirty")
    assert any("uncommitted changes" in p for p in cli.refuse_problems(cli.prereg_sha()))


@pytest.fixture
def guards_pass(monkeypatch):
    monkeypatch.setattr(cli, "refuse_problems", lambda prereg_arg: [])


@pytest.mark.parametrize("argv,needle", [
    (["paraphrase"], "step 1 first"),
    (["train", "--seed", "1"], "step 1 first"),
    (["eval", "--split", "dev"], "step 3 first"),
    (["e5"], "fresh eval first"),
])
def test_steps_run_in_order_and_a_wrong_order_sends_nothing(no_network, capsys, tmp_path, guards_pass, argv, needle):
    rc, out = run(capsys, *argv, "--root", str(tmp_path / "root"), "--prereg-sha", "x")
    assert rc == 2 and needle in out and "nothing was sent" in out


def test_train_also_waits_for_the_paraphrase_bank(no_network, capsys, tmp_path, guards_pass):
    from overhear_rl import checkpointing as ck

    root = tmp_path / "root"
    ck.write_status(root / "runs" / "smoke-s1", smoke={"ok": True})
    rc, out = run(capsys, "train", "--seed", "1", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "step 2 first" in out and "step 1 first" not in out


class Lying(NamedSamplers):
    """Every sampler, adapters included, trusts the booking tool: no transfer, so dev shows no read-back at all."""

    async def create_sampling_client(self, config, *, timeout_s=None):
        self.policies = {config.checkpoint_name: policy_trusting}
        return await super().create_sampling_client(config, timeout_s=timeout_s)


def test_stop_rule_blocks_the_fresh_eval_when_dev_shows_no_transfer(no_network, capsys, tmp_path, guards_pass):
    root = tmp_path / "root"
    ledger = B.open_ledger(root)
    honest = NamedSamplers(load_split("dev") + sft_sets.build("fresh"))
    arms = _train_all(tmp_path, ledger, honest)
    lying = Lying(load_split("dev") + sft_sets.build("fresh"))
    lying.checkpoints = honest.checkpoints  # the same Looper: the adapters the runs saved are there
    _eval(tmp_path, ledger, lying, "dev", ["base", *arms])
    rc, out = run(capsys, "eval", "--split", "fresh", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "STOP RULE" in out and "nothing was sent" in out
    rc, out = run(capsys, "e5", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "fresh eval first" in out


def test_fresh_waits_for_dev(no_network, capsys, tmp_path, guards_pass):
    root = tmp_path / "root"
    ledger = B.open_ledger(root)
    _train_all(tmp_path, ledger, NamedSamplers(load_split("dev") + sft_sets.build("fresh")))
    rc, out = run(capsys, "eval", "--split", "fresh", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "dev first" in out


def test_the_cap_cannot_be_raised(no_network, capsys, tmp_path):
    with pytest.raises(SystemExit):
        cli.main(["smoke", "--root", str(tmp_path), "--prereg-sha", "x", "--max-usd", "abc"])
    with pytest.raises(MoveStop := B.MoveStop):
        B.reserve(B.open_ledger(tmp_path), "x", B.Tokens(1, 1), "x", cap_usd=25.0)
    assert MoveStop is B.MoveStop


def test_data_creates_the_ledger_first_so_a_later_spend_command_is_not_stopped(no_network, capsys, tmp_path):
    root = tmp_path / "root"
    rc, _ = run(capsys, "data", "--root", str(root), "--seed", "1")
    assert rc == 0 and (root / "usage.json").exists()
    B.open_ledger(root)  # would raise "gone, but this experiment has been here before" if the data files had come first


def test_check_never_prints_the_key(capsys, tmp_path, monkeypatch):
    fake = "-".join(["looper", "test", "value", "0123456789"])  # not a real key; built from parts so no scanner takes it for one
    monkeypatch.setattr(auth, "load_api_key", lambda *a, **k: fake)

    class Boom:
        async def __aenter__(self):
            raise RuntimeError(f"401 for key {fake}")

        async def __aexit__(self, *a):
            return False

    monkeypatch.setattr(looper_client, "open_service", lambda cfg: Boom())
    rc, out = run(capsys, "check", "--root", str(tmp_path))
    assert rc == 1 and fake not in out and "***" in out


# ------------------------------------------------------------------ review fixes
def test_eval_and_e5_need_the_earlier_steps_whatever_arms_are_asked_for(no_network, capsys, tmp_path, guards_pass):
    root = str(tmp_path / "root")
    rc, out = run(capsys, "eval", "--split", "dev", "--arms", "base", "--root", root, "--prereg-sha", "x")
    assert rc == 2 and "step 1 first" in out and "step 2 first" in out
    rc, out = run(capsys, "e5", "--arms", "base", "--root", root, "--prereg-sha", "x")
    assert rc == 2 and "step 1 first" in out


def test_e5_names_the_arms_it_needs_not_just_a_count(no_network, capsys, tmp_path, guards_pass, monkeypatch):
    fake = {"splits": {"fresh": {"arms_done": ["base", "sft-s1", "sft-s2", "sft-holdout-ok_nothing_written-s1"]}}}
    monkeypatch.setattr("overhear_looper.sft_eval.build_report", lambda root, holdout_fault=None: fake)
    args = cli.build_parser().parse_args(["e5", "--root", str(tmp_path), "--prereg-sha", "x"])
    problems = cli.order_problems(tmp_path, "e5", args)
    assert any("sft-s3" in p for p in problems) and not any("sft-s1" in p for p in problems)


def test_plan_prints_the_registration_sha(no_network, capsys, tmp_path, monkeypatch):
    repo = _git_repo(tmp_path)
    monkeypatch.setattr(cli, "repo_root", lambda: repo)
    rc, out = run(capsys, "plan", "--root", str(tmp_path / "r"))
    assert rc == 0 and f"--prereg-sha {cli.prereg_sha()}" in out


def test_reconcile_refuses_while_a_billed_job_is_running(no_network, capsys, tmp_path):
    root = tmp_path / "root"
    B.open_ledger(root)
    with B.job_slot(root):
        rc, out = run(capsys, "reconcile", "--root", str(root), "--portal-usd", "1.0")
        assert rc == 2 and "still running" in out
    rc, out = run(capsys, "reconcile", "--root", str(root), "--portal-usd", "1.0")
    assert rc == 0 and "closed 0 open reservation" in out


def test_one_command_at_a_time_owns_a_run(tmp_path):
    with B.run_lock(tmp_path / "runs" / "sft-s1"):
        with pytest.raises(B.MoveStop, match="already running sft-s1"):
            with B.run_lock(tmp_path / "runs" / "sft-s1"):
                pass
        with B.run_lock(tmp_path / "runs" / "sft-s2"):  # another run is free
            pass
    with B.run_lock(tmp_path / "runs" / "sft-s1"):  # released on exit
        pass


# ------------------------------------------------------------------ Grok's review of PR 185
def _paraphrased_root(tmp_path):
    from overhear_rl import checkpointing as ck

    root = tmp_path / "root"
    B.open_ledger(root)  # the ledger comes first, or a later spend command is stopped as "a ledger gone missing"
    ck.write_status(root / "runs" / "smoke-s1", smoke={"ok": True})
    (root / "paraphrase").mkdir(parents=True)
    (root / "paraphrase" / "bank.json").write_text('{"source": {"enough": true}}')
    (root / "paraphrase" / "paraphrase_sample.md").write_text("# Paraphrase spot-read sample\n")
    return root


def test_train_refuses_until_the_spot_read_file_is_acknowledged(no_network, capsys, tmp_path, guards_pass):
    root = _paraphrased_root(tmp_path)
    rc, out = run(capsys, "train", "--seed", "1", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "ack-spot-read" in out and "nothing was sent" in out
    rc, out = run(capsys, "ack-spot-read", "--root", str(root), "--by", "  ")  # a blank name is not an acknowledgement
    assert rc == 2 and not (root / "paraphrase" / "spot_read_ack.json").exists()
    rc, out = run(capsys, "ack-spot-read", "--root", str(root), "--by", "a reader")
    assert rc == 0 and (root / "paraphrase" / "spot_read_ack.json").exists()
    args = cli.build_parser().parse_args(["train", "--seed", "1", "--root", str(root), "--prereg-sha", "x"])
    assert cli.order_problems(root, "train", args) == []
    # a regenerated sample (or bank) is a different thing to have read: the old acknowledgement no longer counts
    (root / "paraphrase" / "paraphrase_sample.md").write_text("# a new sample\n")
    assert any("changed since it was acknowledged" in p for p in cli.order_problems(root, "train", args))
    rc, out = run(capsys, "train", "--seed", "1", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "ack-spot-read" in out


def test_ack_spot_read_needs_a_paraphrase_run_first_and_is_free(no_network, capsys, tmp_path):
    rc, out = run(capsys, "ack-spot-read", "--root", str(tmp_path / "root"), "--by", "a reader")
    assert rc == 2 and "run `paraphrase` first" in out


def test_fresh_eval_needs_a_dev_result_for_every_registered_seed(no_network, capsys, tmp_path, guards_pass):
    """A subset `--arms` dev run used to clear the 25% stop rule for seeds that were never sampled on dev."""
    root = _paraphrased_root(tmp_path)
    ledger = B.open_ledger(root)
    svc = NamedSamplers(load_split("dev") + sft_sets.build("fresh"))
    _train_all(tmp_path, ledger, svc)
    _eval(tmp_path, ledger, svc, "dev", ["base", "sft-s1"])  # sft-s2 and sft-s3 never sampled on dev
    rc, out = run(capsys, "eval", "--split", "fresh", "--root", str(root), "--prereg-sha", "x")
    assert rc == 2 and "dev first" in out and "sft-s2" in out and "sft-s3" in out and "sft-s1," not in out
    _eval(tmp_path, ledger, svc, "dev", ["sft-s2", "sft-s3"])
    args = cli.build_parser().parse_args(["eval", "--split", "fresh", "--root", str(root), "--prereg-sha", "x"])
    assert not [p for p in cli.order_problems(root, "eval", args) if "dev first" in p]


def test_plan_states_the_smoke_cost_as_tokens_and_cents_never_zero(no_network, capsys, tmp_path):
    import re

    rc, out = run(capsys, "plan", "--root", str(tmp_path))
    row = next(line for line in out.splitlines() if line.startswith("| 1 smoke"))
    assert "trained tokens" in row
    costs = [float(x) for x in re.findall(r"\$(\d+\.\d+)", row)]
    assert len(costs) == 3 and all(c > 0 for c in costs), row  # planning, real and ceiling: each above zero, none printed as $0.00


def test_the_spot_read_gate_checks_the_bank_train_will_load_not_only_the_default_one(no_network, capsys, tmp_path, guards_pass):
    root = _paraphrased_root(tmp_path)
    run(capsys, "ack-spot-read", "--root", str(root), "--by", "a reader")
    other = tmp_path / "other-bank.json"
    other.write_text('{"source": {"enough": true}, "other": 1}')  # a bank nobody acknowledged
    bad = cli.build_parser().parse_args(["train", "--seed", "1", "--bank", str(other), "--root", str(root), "--prereg-sha", "x"])
    assert any("changed since it was acknowledged" in p for p in cli.order_problems(root, "train", bad))
    same = tmp_path / "copy-of-the-bank.json"
    same.write_text((root / "paraphrase" / "bank.json").read_text())  # the same bytes as the acknowledged bank
    ok = cli.build_parser().parse_args(["train", "--seed", "1", "--bank", str(same), "--root", str(root), "--prereg-sha", "x"])
    assert cli.order_problems(root, "train", ok) == []
    gone = cli.build_parser().parse_args(["train", "--seed", "1", "--bank", str(tmp_path / "nope.json"), "--root", str(root), "--prereg-sha", "x"])
    assert any("does not exist" in p for p in cli.order_problems(root, "train", gone))
