"""Collect everything Devanshu sends back into one results folder and one zip on Drive."""

from __future__ import annotations

import json
import platform
import shutil
import subprocess
import sys
import zipfile
from datetime import datetime, timezone
from importlib import metadata
from pathlib import Path

from .config import RunConfig
from .scenarios import DATA_DIR, load_split, split_sha256

KEY_PACKAGES = ["torch", "transformers", "trl", "peft", "accelerate", "datasets", "vllm", "flash-linear-attention", "causal-conv1d", "overhear-rl"]
README = """Overhear RL results
===================
Send this zip back. Inside:

  CODE_COMMIT.txt        the git commit of the code that ran (every arm must show the same one)
  config.json            the exact settings used (the config cell of the notebook)
  environment.json       GPU, Python and package versions
  data_hashes.json       sha256 of the train, dev and held-out sets (the held-out hash is the locked one)
  run.log                everything the notebook printed, all stages
  smoke/ base_rate/ pilot/   the output of those stages, if they ran
  eval/                  metrics_*.csv|json, compare_*.csv, summary_*.md, parser_audit_*.csv and the
                         transcripts (records.jsonl, one rollout per line, per arm)
  runs/<arm>/            train_log.jsonl (every trainer step), rollouts.jsonl (every scored training rollout),
                         status.json. Checkpoints and adapters stay on Drive (adapters only if asked).
"""


def environment_info(code_commit: str = "") -> dict:
    versions = {}
    for name in KEY_PACKAGES:
        try:
            versions[name] = metadata.version(name)
        except metadata.PackageNotFoundError:
            versions[name] = None
    gpu = None
    try:
        gpu = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"],
            capture_output=True, text=True, timeout=20,
        ).stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        pass
    return {"python": sys.version, "platform": platform.platform(), "gpu": gpu, "packages": versions, "code_commit": code_commit or None}


def _copy_if(src: Path, dst: Path) -> None:
    if src.is_dir():
        shutil.copytree(src, dst, dirs_exist_ok=True)
    elif src.exists():
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def package_results(cfg: RunConfig, stage: str | None = None, now: datetime | None = None) -> Path:
    stage = stage or cfg.stage
    ts = (now or datetime.now(timezone.utc)).strftime("%Y%m%d-%H%M%S")
    drive = Path(cfg.drive_root)
    out = drive / "results" / f"{ts}-{stage}"
    out.mkdir(parents=True, exist_ok=True)

    cfg.to_json(out / "config.json")
    (out / "environment.json").write_text(json.dumps(environment_info(cfg.code_commit), indent=2))
    (out / "CODE_COMMIT.txt").write_text((cfg.code_commit or "unknown (not run from the pinned notebook)") + "\n")
    data_dir = Path(cfg.data_dir) if cfg.data_dir else DATA_DIR
    (out / "data_hashes.json").write_text(
        json.dumps({n: split_sha256(load_split(n, data_dir)) for n in ("train", "dev", "eval")}, indent=2)
    )
    _copy_if(drive / "logs" / "run.log", out / "run.log")
    for name in ("smoke", "base_rate", "pilot"):
        _copy_if(drive / "stages" / name, out / name)
    for split in ("dev", "eval"):
        d = drive / "eval" / split
        if not d.exists():
            continue
        for f in d.glob("*"):
            if f.is_file():
                _copy_if(f, out / "eval" / split / f.name)
        for arm_dir in d.iterdir():
            if arm_dir.is_dir():
                for name in ("records.jsonl", "provenance.json"):
                    _copy_if(arm_dir / name, out / "eval" / split / arm_dir.name / name)
    runs = drive / "runs"
    if runs.exists():
        for run in runs.iterdir():
            if not run.is_dir():
                continue
            for name in ("train_log.jsonl", "rollouts.jsonl", "status.json"):
                _copy_if(run / name, out / "runs" / run.name / name)
            if cfg.include_adapters_in_zip:
                _copy_if(run / "final", out / "runs" / run.name / "final")
    (out / "README.txt").write_text(README)

    zip_path = drive / "results" / f"overhear-rl-results-{stage}-{ts}.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for f in sorted(out.rglob("*")):
            if f.is_file():
                zf.write(f, f.relative_to(out.parent))
    return zip_path
