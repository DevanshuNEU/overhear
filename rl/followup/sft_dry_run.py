"""A local dry run of Move 1 (rl/SFT_PREREGISTRATION.md) on a fake Looper: no key, no network, no credits.

    any python with `pip install -e rl -e rl/looper pytest`:
    python rl/followup/sft_dry_run.py [--keep]

It runs the real `sft_cli` spend commands in the registered order (smoke, paraphrase, train x3 and the holdout run, eval dev, eval fresh, E5) through the
real reservation, ledger, checkpoint and report code. Only three things are faked: the Looper service (one scripted sampler per checkpoint name: the
base model trusts the booking tool, the adapters read the calendar back), the two writer models, and the git guard (the working tree is not committed
here), and the paraphrase minimums are lowered for the fake writer. The calls per scenario are cut to 1 so it finishes in a few minutes. The numbers prove the plumbing and say nothing about a model.
"""

from __future__ import annotations

import argparse
import shutil
import sys
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path

RL = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(RL / "tests"), str(RL / "src"), str(RL / "looper" / "src")]

from sft_support import FMT, NamedSamplers, WriterSampler  # noqa: E402

from overhear_looper import client as looper_client  # noqa: E402
from overhear_looper import sft_budget as B  # noqa: E402
from overhear_looper import sft_caller as C  # noqa: E402
from overhear_looper import sft_cli  # noqa: E402
from overhear_looper import sft_eval as E  # noqa: E402
from overhear_looper import sft_paraphrase as PP  # noqa: E402
from overhear_looper import sft_policy as P  # noqa: E402
from overhear_looper import sft_sets  # noqa: E402
from overhear_rl.scenarios import load_split  # noqa: E402


class DryService(NamedSamplers):
    """Writer models get a writer; everything else gets the scripted sampler, rebuilt each time so it knows the caller openings written so far."""

    def __init__(self, root: Path):
        super().__init__(load_split("dev") + sft_sets.build("fresh") + sft_sets.build("e5"))
        self.root = root

    def _scenarios(self):
        out = load_split("dev") + sft_sets.build("fresh") + sft_sets.build("e5")
        openings = self.root / "e5" / "openings.json"
        if openings.exists():
            import json

            out += C.with_openings(sft_sets.build("e5"), json.loads(openings.read_text()))
        return out

    async def create_sampling_client(self, config, *, timeout_s=None):
        name = config.checkpoint_name
        if name in {f"base:{m}" for m in (*PP.WRITER_MODELS, *C.CALLER_MODELS)}:
            return WriterSampler()
        self.scenarios_list = self._scenarios()
        self.by_name.pop(name, None)
        return await super().create_sampling_client(config, timeout_s=timeout_s)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    args = ap.parse_args()
    tmp = Path(tempfile.mkdtemp(prefix="overhear-sft-dry-"))
    root = tmp / "move1"
    svc = DryService(root)

    @asynccontextmanager
    async def fake_open_service(cfg):
        yield svc

    looper_client.open_service = fake_open_service
    looper_client.build_formatter = lambda model_id, thinking: FMT
    sft_cli.refuse_problems = lambda prereg_arg: []  # the working tree is not committed in a dry run
    sft_cli.code_digest = lambda: "dry-run"
    P.REPS_PER_SCENARIO = 1
    PP.MIN_ACCEPTED = {"right": 10, "wrong": 2, "nothing": 3}  # the fake writer has a small stock of lines; the real minimums (30/20/30) are for a real writer

    def run(*argv: str) -> None:
        rc = sft_cli.main([*argv, "--root", str(root), "--prereg-sha", "dry"])
        assert rc == 0, f"`{' '.join(argv)}` returned {rc}"

    steps = [("smoke",), ("paraphrase",), *[("train", "--seed", str(n)) for n in sft_cli.SEEDS], ("train", "--seed", "1", "--holdout", P.DEFAULT_HOLDOUT),
             ("eval", "--split", "dev"), ("eval", "--split", "fresh"), ("e5",)]
    for step in steps:
        print(f"\n=== {' '.join(step)}")
        run(*step)
        if step == ("paraphrase",):  # the registered gate: training refuses until the spot-read file is acknowledged (first check that it does)
            assert sft_cli.main(["train", "--seed", "1", "--root", str(root), "--prereg-sha", "dry"]) == 2, "train must refuse before the spot-read acknowledgement"
            assert sft_cli.main(["ack-spot-read", "--root", str(root), "--by", "dry run"]) == 0
        ledger = B.open_ledger(str(root))
        assert not ledger.reservations, f"open reservations after {step}: {ledger.reservations}"
        assert B.spent_usd(ledger) <= B.MOVE_CAP_USD

    rep = E.build_report(root)
    print("\n" + E.render(rep))
    ledger = B.open_ledger(str(root))
    assert rep["verdict"]["outcome"] == "A", rep["verdict"]
    assert (root / "report" / "report.md").exists() and (root / "paraphrase" / "paraphrase_sample.md").exists()
    print(f"\nledger ${B.spent_usd(ledger):.3f} planning price (cap ${B.MOVE_CAP_USD:.0f}); no open reservations")
    print("\nDRY RUN OK: the whole move runs end to end with no Looper call and no key.")
    if args.keep:
        print(f"results kept in {tmp}")
    else:
        shutil.rmtree(tmp, ignore_errors=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
