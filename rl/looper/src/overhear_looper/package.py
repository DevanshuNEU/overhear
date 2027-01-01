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
from .usage import ledger_for_cfg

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
    ledger = ledger_for_cfg(cfg)
    return {
        "backend": "looper", "project": cfg.project, "model_id": cfg.model_id, "lora_rank": cfg.lora_rank,
        "tokenizer_repo_revision": tokenizer_sha, "python": sys.version, "platform": platform.platform(),
        "packages": versions, "runs": runs,
        "billed_tokens_by_label": {k: v.asdict() for k, v in sorted(ledger.totals.items())}, "billed_tokens_total": ledger.total().asdict(),
        "note": "Token counts are what this runner measured from Looper's responses. Dollar cost is not recorded: read the credit balance in the portal.",
    }


# The Colab package copies the dev and eval (secondary) splits. The primary eval set is what the decision rests on, so the
# Looper zip adds it: every run's records and provenance, and the summary files (not the blind-audit key, which stays out of
# anything that could reach an auditor).
PRIMARY_KEPT_BACK = ("blind_audit_key.csv", "blind_audit_key.new.csv")


def add_primary_records(zf: zipfile.ZipFile, prefix: str, root: Path, split: str = "primary") -> list[str]:
    """Add <root>/eval/<split> (primary, or the follow-up's confirm) to the zip under <prefix>/eval/<split>. Returns the names added."""
    base = root / "eval" / split
    if not base.is_dir():
        return []
    have = set(zf.namelist())
    added = []
    for f in sorted(base.iterdir()):
        if f.is_file() and f.name not in PRIMARY_KEPT_BACK:
            files = [(f, f.name)]
        elif f.is_dir():
            files = [(f / n, f"{f.name}/{n}") for n in ("records.jsonl", "provenance.json") if (f / n).is_file()]
        else:
            continue
        for src, rel in files:
            name = f"{prefix}/eval/{split}/{rel}"
            if name not in have:
                zf.write(src, name)
                added.append(name)
    return added


def package_results(cfg: LooperConfig, tokenizer_sha: str | None = None) -> Path:
    zip_path = colab_package_results(cfg.to_run_config(), stage=cfg.stage)
    with zipfile.ZipFile(zip_path, "a", zipfile.ZIP_DEFLATED) as zf:
        prefix = zf.namelist()[0].split("/")[0]
        add_primary_records(zf, prefix, cfg.root_dir)
        add_primary_records(zf, prefix, cfg.root_dir, "confirm")
        zf.writestr(f"{prefix}/looper.json", json.dumps(looper_info(cfg, tokenizer_sha), indent=2))
        usage = Path(cfg.ledger_path).expanduser() if cfg.ledger_path else cfg.root_dir / "usage.json"
        if usage.exists():
            zf.write(usage, f"{prefix}/usage.json")
    return zip_path
