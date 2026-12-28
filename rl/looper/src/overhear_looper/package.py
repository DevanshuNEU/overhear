"""The results zip: the Colab runner's own zip (same layout, same files), plus a `looper.json` that says what ran on
Looper. Neither file can hold the API key: nothing here ever reads it."""

from __future__ import annotations

import json
import platform
import sys
import zipfile
from importlib import metadata
from pathlib import Path

from overhear_rl import checkpointing as ck
from overhear_rl.package import package_results as colab_package_results

from .config import LooperConfig
from .usage import ledger_for

LOOPER_PACKAGES = ["goaly-looper", "goaly-looper-cookbook", "transformers", "huggingface-hub", "overhear-rl", "overhear-rl-looper"]


def looper_info(cfg: LooperConfig, tokenizer_sha: str | None = None) -> dict:
    versions = {}
    for name in LOOPER_PACKAGES:
        try:
            versions[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            versions[name] = None
    runs = {}
    runs_dir = cfg.root_dir / "runs"
    if runs_dir.exists():
        for run in sorted(p for p in runs_dir.iterdir() if p.is_dir()):
            status = ck.read_status(run)
            runs[run.name] = {"done": status.get("done"), "global_step": status.get("global_step"), "attempts": status.get("attempts"),
                              "weights_checkpoint": status.get("weights_checkpoint"), "resumed_from": status.get("resumed_from")}
    ledger = ledger_for(cfg.root_dir)
    return {
        "backend": "looper", "project": cfg.project, "model_id": cfg.model_id, "lora_rank": cfg.lora_rank,
        "tokenizer_repo_revision": tokenizer_sha, "python": sys.version, "platform": platform.platform(),
        "packages": versions, "runs": runs,
        "billed_tokens_by_label": {k: v.asdict() for k, v in sorted(ledger.totals.items())}, "billed_tokens_total": ledger.total().asdict(),
        "note": "Token counts are what this runner measured from Looper's responses. Dollar cost is not recorded: read the credit balance in the portal.",
    }


def package_results(cfg: LooperConfig, tokenizer_sha: str | None = None) -> Path:
    zip_path = colab_package_results(cfg.to_run_config(), stage=cfg.stage)
    with zipfile.ZipFile(zip_path, "a", zipfile.ZIP_DEFLATED) as zf:
        prefix = zf.namelist()[0].split("/")[0]
        zf.writestr(f"{prefix}/looper.json", json.dumps(looper_info(cfg, tokenizer_sha), indent=2))
        usage = cfg.root_dir / "usage.json"
        if usage.exists():
            zf.write(usage, f"{prefix}/usage.json")
    return zip_path
