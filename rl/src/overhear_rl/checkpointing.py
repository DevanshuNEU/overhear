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


def copy_checkpoint(src: Path, dest_dir: Path, keep_last: int = 1) -> Path:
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
    removed = False
    for p in done[: max(0, len(done) - keep_last)]:
        shutil.rmtree(p, ignore_errors=True)
        removed = True
    for p in directory.glob(".tmp-checkpoint-*"):
        shutil.rmtree(p, ignore_errors=True)
        removed = True
    if removed:
        purge_trash(directory)


def clear_checkpoints(directory: Path) -> None:
    """Delete every checkpoint of a finished run (the final adapter is kept elsewhere)."""
    for p in list_checkpoints(directory, complete_only=False):
        shutil.rmtree(p, ignore_errors=True)
    for p in directory.glob(".tmp-checkpoint-*"):
        shutil.rmtree(p, ignore_errors=True)
    purge_trash(directory)


# --------------------------------------------------------------------------- Drive space

# Files removed from a mounted Drive go to the Drive Trash, which still counts against the quota. Where the
# Colab mount puts it is not documented; these are the folders it is known to use. Best effort, never fatal.
_TRASH_NAMES = (".Trash-0", ".Trash-1000", ".Trash")


def _mount_root(path: Path) -> Path | None:
    for parent in [path, *path.parents]:
        if parent.name == "drive" and parent.parent.name == "content":
            return parent
    return None


def purge_trash(path: Path) -> int:
    """Permanently delete what we just removed, if the Drive mount keeps a Trash folder we can reach."""
    root = _mount_root(Path(path).resolve())
    if root is None:
        return 0
    purged = 0
    for base in (root, root / "MyDrive"):
        for name in _TRASH_NAMES:
            trash = base / name
            if trash.is_dir():
                for item in trash.iterdir():
                    try:
                        shutil.rmtree(item) if item.is_dir() else item.unlink()
                        purged += 1
                    except OSError:
                        pass
    return purged


def drive_free_gib(path: Path) -> float | None:
    p = Path(path)
    while not p.exists() and p != p.parent:
        p = p.parent
    try:
        return shutil.disk_usage(p).free / 2**30
    except OSError:
        return None


MIN_FREE_GIB = 4.0  # one run's checkpoint pair, the final adapter, logs and rollouts
WARN_FREE_GIB = 10.0


def check_drive_space(drive_root: Path, need_gib: float = MIN_FREE_GIB) -> tuple[str, str]:
    """("ok" | "warn" | "stop" | "unknown", message) for the free space where the run writes."""
    free = drive_free_gib(drive_root)
    trash = ("Empty the Drive Trash (drive.google.com > Trash > Empty trash): deleted checkpoints sit there and "
             "still count against your space.")
    if free is None:
        return "unknown", "Could not read the free Drive space. If a run stops with 'No space left', empty the Drive Trash and rerun."
    if free < need_gib:
        return "stop", (f"Only {free:.1f} GB free in Drive; this stage needs about {need_gib:.0f} GB. {trash} "
                        "Then run this cell again.")
    if free < WARN_FREE_GIB:
        return "warn", f"{free:.1f} GB free in Drive. That is enough to start, but a long run may fill it. {trash}"
    return "ok", f"{free:.1f} GB free in Drive."


# --------------------------------------------------------------------------- resume safety

# Settings that must not change between the attempts of one run: a resumed run would silently mix them.
RESUME_KEYS = (
    "model_id", "dtype", "profile", "lora_r", "lora_alpha", "learning_rate", "warmup_steps", "per_device_train_batch_size",
    "gradient_accumulation_steps", "num_generations", "epsilon", "epsilon_high", "beta", "loss_type",
    "max_tool_calls", "max_completion_length", "temperature", "enable_thinking", "seed", "train_arm",
)


def resume_key(cfg) -> dict:
    return {k: getattr(cfg, k) for k in RESUME_KEYS}


def resume_problem(status: dict, cfg) -> str | None:
    """Why this run must not continue under `cfg`, or None. Applies to a run that has progress or is done."""
    if not (status.get("global_step") or status.get("done")):
        return None
    old_commit, new_commit = status.get("code_commit") or "", cfg.code_commit or ""
    if old_commit and new_commit and old_commit != new_commit:
        return (f"this arm was started with code commit {old_commit[:10]} but the notebook now has {new_commit[:10]}. "
                "Arms must run on one commit or the comparison is not clean. Use the notebook version you started with, "
                "or start over with a new DRIVE_FOLDER name.")
    old_key = status.get("resume_key")
    if old_key:
        diff = [f"{k}: {old_key[k]!r} -> {getattr(cfg, k)!r}" for k in RESUME_KEYS if k in old_key and old_key[k] != getattr(cfg, k)]
        if diff:
            return "its settings changed since it started (" + "; ".join(diff) + "). Set them back, or start over with a new DRIVE_FOLDER name."
    return None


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
