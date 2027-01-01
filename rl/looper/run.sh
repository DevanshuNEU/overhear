#!/usr/bin/env bash
# Run one stage of the Looper experiment from this repository:
#
#   rl/looper/run.sh smoke
#   rl/looper/run.sh ladder plan        (the size ladder, Move 3: see rl/LADDER_PREREGISTRATION.md)
#
# STAGE is one of: check smoke base_rate pilot train eval. Options go after it (see rl/looper/HOW_TO_RUN.md).
# First use builds a virtual environment (Python 3.12 or newer) and installs the pinned Looper SDK. Results land in
# ~/overhear-rl-looper, with one results zip per stage. The API key is read by the Python code from
# $LOOPER_API_KEY or ~/.config/goaly/api_key; this script never reads, prints or sets it.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RL="$(cd "$HERE/.." && pwd)"

if [ "$#" -lt 1 ]; then
  echo "usage: rl/looper/run.sh STAGE [options]   (STAGE: check smoke base_rate pilot train eval)" >&2
  exit 2
fi

# One virtual environment per checkout. An editable install points at the checkout that built it, so a venv shared by several checkouts runs
# the wrong code (and a reinstall from one checkout would silently retarget it for the others). Set OVERHEAR_LOOPER_VENV to choose a folder.
CHECKOUT_ID="$(printf '%s' "$RL" | shasum | cut -c1-10)"
VENV="${OVERHEAR_LOOPER_VENV:-$HOME/.cache/overhear-looper/venv-$CHECKOUT_ID}"

pick_python() {
  for candidate in python3.12 python3.13 python3.14 python3; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' 2>/dev/null; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

if [ ! -x "$VENV/bin/python" ]; then
  PY="$(pick_python)" || { echo "Python 3.12 or newer is required (the Looper SDK needs it). Install it, for example: brew install python@3.12" >&2; exit 1; }
  echo "Creating $VENV with $PY"
  "$PY" -m venv "$VENV"
fi

EXPECTED="$(cd "$HERE/src/overhear_looper" && pwd -P)"
installed_path() {
  "$VENV/bin/python" -I -c 'import overhear_looper, os; print(os.path.realpath(os.path.dirname(overhear_looper.__file__)))' 2>/dev/null || true
}
refuse_other_checkout() {
  echo "STOPPED: the Python environment $VENV runs the Looper code from '$1', not from this checkout ($EXPECTED)." >&2
  echo "Nothing was started and the environment was not changed. Use a fresh folder: OVERHEAR_LOOPER_VENV=<new folder> rl/looper/run.sh ..." >&2
  exit 1
}

# An environment that already runs another checkout's code is never reinstalled or retargeted from here. That includes one whose editable install
# points at a checkout that no longer exists: the package is registered but will not import, so it is not ours to repair.
BEFORE="$(installed_path)"
if [ -n "$BEFORE" ] && [ "$BEFORE" != "$EXPECTED" ]; then
  refuse_other_checkout "$BEFORE"
fi
if [ -z "$BEFORE" ] && "$VENV/bin/python" -I -c 'import importlib.metadata as m, sys; m.distribution("overhear-rl-looper")' 2>/dev/null; then
  echo "STOPPED: the Python environment $VENV has overhear-rl-looper installed but it does not import (its editable install points at a folder that is gone)." >&2
  echo "Nothing was started and the environment was not changed. Use a fresh folder: OVERHEAR_LOOPER_VENV=<new folder> rl/looper/run.sh ..." >&2
  exit 1
fi

STAMP="$VENV/.overhear-installed"
WANT="$(cat "$HERE/pyproject.toml" "$RL/pyproject.toml" | shasum | cut -d' ' -f1)"
if [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$WANT" ]; then
  echo "Installing the Looper SDK and this repository's packages (first use takes a few minutes)"
  "$VENV/bin/python" -m pip install --quiet --disable-pip-version-check -e "$RL" -e "$HERE"
  echo "$WANT" > "$STAMP"
fi

AFTER="$(installed_path)"
if [ "$AFTER" != "$EXPECTED" ]; then
  refuse_other_checkout "${AFTER:-nowhere}"
fi

# Run THIS checkout's code whatever the environment's editable installs point at (the environment is per checkout now; this is a second guard).
export PYTHONPATH="$RL/src:$HERE/src${PYTHONPATH:+:$PYTHONPATH}"

# `ladder` (the size ladder, Move 3) and `demo-test` (rl/followup/DEMO_PROMPT_TEST.md) are their own subcommands, not stages: passed through without `run`.
# Only `ladder probe --spend` and `ladder run --spend` sample; the rest of the ladder is free.
SUB=run
if [ "$1" = "ladder" ] || [ "$1" = "demo-test" ]; then SUB=""; fi

# Keep the Mac awake for the whole run: Looper ends a session it has not heard from for 60 seconds.
if command -v caffeinate >/dev/null 2>&1; then
  exec caffeinate -i "$VENV/bin/python" -m overhear_looper $SUB "$@"
fi
exec "$VENV/bin/python" -m overhear_looper $SUB "$@"
