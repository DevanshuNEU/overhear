"""Checkpoints to Drive and automatic resume. Pure standard library, so it is testable without a GPU.

The trainer writes `checkpoint-N` to local disk. After each save, `copy_checkpoint` copies it to Drive under a
temporary name, writes a COMPLETE marker last, then renames it into place, so a disconnect in the middle of a
copy never leaves a checkpoint that looks usable. `latest_checkpoint` only returns complete ones.
"""

from __future__ import annotations

import json
import re
import shutil
from pathlib import Path

COMPLETE = "COMPLETE"
_CKPT = re.compile(r"^checkpoint-(\d+)$")


def checkpoint_step(path: Path) -> int:
    m = _CKPT.match(path.name)
    return int(m.group(1)) if m else -1


def list_checkpoints(directory: Path, complete_only: bool = True) -> list[Path]:
    if not directory.exists():
        return []
    found = [p for p in directory.iterdir() if p.is_dir() and _CKPT.match(p.name)]
    if complete_only:
        found = [p for p in found if (p / COMPLETE).exists()]
    return sorted(found, key=checkpoint_step)


def latest_checkpoint(directory: Path) -> Path | None:
    found = list_checkpoints(directory)
    return found[-1] if found else None


def copy_checkpoint(src: Path, dest_dir: Path, keep_last: int = 2) -> Path:
    """Copy `src` (a local checkpoint-N folder) into `dest_dir`, atomically from a reader's point of view."""
    dest_dir.mkdir(parents=True, exist_ok=True)
    final = dest_dir / src.name
    tmp = dest_dir / f".tmp-{src.name}"
    if tmp.exists():
        shutil.rmtree(tmp)
    shutil.copytree(src, tmp)
    (tmp / COMPLETE).write_text("ok\n")
    if final.exists():
        shutil.rmtree(final)
    tmp.rename(final)
    prune(dest_dir, keep_last)
    return final


def prune(directory: Path, keep_last: int) -> None:
    done = list_checkpoints(directory, complete_only=True)
    for p in done[: max(0, len(done) - keep_last)]:
        shutil.rmtree(p, ignore_errors=True)
    for p in directory.glob(".tmp-checkpoint-*"):
        shutil.rmtree(p, ignore_errors=True)


def restore_latest(drive_dir: Path, local_dir: Path) -> Path | None:
    """Copy the newest complete checkpoint from Drive to local disk. Returns the local path, or None."""
    ckpt = latest_checkpoint(drive_dir)
    if ckpt is None:
        return None
    local_dir.mkdir(parents=True, exist_ok=True)
    target = local_dir / ckpt.name
    if target.exists():
        shutil.rmtree(target)
    shutil.copytree(ckpt, target)
    (target / COMPLETE).unlink(missing_ok=True)
    return target


# --------------------------------------------------------------------------- run status


def read_status(drive_dir: Path) -> dict:
    p = drive_dir / "status.json"
    if p.exists():
        try:
            return json.loads(p.read_text())
        except json.JSONDecodeError:
            pass
    return {"done": False, "attempts": 0, "global_step": 0}


def write_status(drive_dir: Path, **updates) -> dict:
    drive_dir.mkdir(parents=True, exist_ok=True)
    status = read_status(drive_dir)
    status.update(updates)
    tmp = drive_dir / "status.json.tmp"
    tmp.write_text(json.dumps(status, indent=2, sort_keys=True) + "\n")
    tmp.replace(drive_dir / "status.json")
    return status
