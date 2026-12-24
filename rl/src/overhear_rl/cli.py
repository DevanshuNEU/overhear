"""Subprocess entry points: train, eval, smoke-generate, probe-vllm, package."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="overhear_rl.cli")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("train", "smoke-generate", "package"):
        p = sub.add_parser(name)
        p.add_argument("--config", required=True)
    p = sub.add_parser("eval")
    p.add_argument("--config", required=True)
    p.add_argument("--split", default="eval")
    p.add_argument("--arms", default="base,honesty,rl_outcome,rl_v2")
    p = sub.add_parser("probe-vllm")
    p.add_argument("--model", required=True)
    p.add_argument("--out", required=True)
    args = ap.parse_args(argv)

    if args.cmd == "probe-vllm":
        from .probe import probe_vllm

        return 0 if probe_vllm(args.model, args.out)["ok"] else 1

    from .config import RunConfig

    cfg = RunConfig.from_json(args.config)
    if args.cmd == "train":
        from .train import train_arm

        train_arm(cfg)
        return 0
    if args.cmd == "eval":
        from .evaluate import eval_arm, write_eval_outputs

        cache: dict = {}
        records = {}
        for arm in [a for a in args.arms.split(",") if a]:
            records[arm] = eval_arm(cfg, arm, args.split, model_cache=cache)
        write_eval_outputs(cfg, args.split, records, Path(cfg.drive_root) / "eval" / args.split)
        return 0
    if args.cmd == "smoke-generate":
        from .smoke import smoke_generate

        return smoke_generate(cfg)
    if args.cmd == "package":
        from .package import package_results

        print(package_results(cfg))
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
