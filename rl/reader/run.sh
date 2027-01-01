#!/usr/bin/env bash
# Runs the claim reader study from THIS checkout, in an environment of its own.
#
#   rl/reader/run.sh <command> [flags]        e.g.  rl/reader/run.sh dry-run
#   rl/reader/run.sh --check                  install if needed, verify the import paths, print them, run nothing else
#
# It never touches the old shared Looper environment (~/.cache/overhear-looper/venv, no id in the name): other workers used that one and
# it may import another checkout's parser, scorer and ledger. Like rl/looper/run.sh it keeps one environment per checkout,
# ~/overhear-reader/venv-<id of this checkout> (override with OVERHEAR_READER_VENV), because an editable install points at the checkout
# that built it. An environment that already runs another checkout's code is never reinstalled or retargeted. Before anything starts it
# installs this checkout's rl/, rl/looper and rl/reader into the environment, then refuses to go on unless overhear_reader,
# overhear_rl and overhear_looper all import from this tree.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ROOT="${OVERHEAR_READER_ROOT:-$HOME/overhear-reader}"
CHECKOUT_ID="$(printf '%s' "$REPO/rl" | shasum | cut -c1-10)"
VENV="${OVERHEAR_READER_VENV:-$ROOT/venv-$CHECKOUT_ID}"

fail() { echo "STOPPED: $*" >&2; exit 1; }

[ -f "$HERE/scripts/speech_baseline.ts" ] && [ -d "$REPO/rl/looper" ] || fail "$REPO does not look like an Overhear checkout"
is_shared() { case "$1" in */.cache/overhear-looper/venv|*/.cache/overhear-looper/venv/*) return 0 ;; *) return 1 ;; esac; }
if is_shared "$VENV"; then
  fail "$VENV is the old shared Looper environment. Choose another OVERHEAR_READER_VENV."
fi
if [ -n "${VIRTUAL_ENV:-}" ] && is_shared "$VIRTUAL_ENV"; then
  fail "the old shared Looper environment is active ($VIRTUAL_ENV). Deactivate it; this script uses its own."
fi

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
  PY="$(pick_python)" || fail "Python 3.12 or newer is required"
  mkdir -p "$(dirname "$VENV")"
  "$PY" -m venv "$VENV"
fi

# An environment that already runs another checkout's code is not ours to retarget. Check all three packages before anything is installed:
# one imported from another tree, or registered but no longer importable (a stale editable install), stops the script with nothing changed.
while IFS='|' read -r name path registered expected; do
  if [ -n "$path" ] && [ "$path" != "$expected" ]; then
    fail "$VENV runs $name from '$path', not from this checkout ($expected). Nothing was changed. Use a fresh OVERHEAR_READER_VENV."
  fi
  if [ -z "$path" ] && [ "$registered" = "1" ]; then
    fail "$VENV has $name installed but it does not import (its editable install points at a folder that is gone). Nothing was changed. Use a fresh OVERHEAR_READER_VENV."
  fi
done < <("$VENV/bin/python" -I -B - "$REPO" "$HERE" <<'PY'
import importlib, importlib.metadata as md, os, sys

repo, here = sys.argv[1], sys.argv[2]
for mod, dist, expected in (
    ("overhear_reader", "overhear-reader", os.path.join(here, "src", "overhear_reader")),
    ("overhear_rl", "overhear-rl", os.path.join(repo, "rl", "src", "overhear_rl")),
    ("overhear_looper", "overhear-rl-looper", os.path.join(repo, "rl", "looper", "src", "overhear_looper")),
):
    try:
        path = os.path.realpath(os.path.dirname(importlib.import_module(mod).__file__))
    except Exception:
        path = ""
    try:
        md.distribution(dist)
        registered = "1"
    except md.PackageNotFoundError:
        registered = "0"
    print(f"{mod}|{path}|{registered}|{os.path.realpath(expected)}")
PY
)

# Editable installs of this checkout: the study runs the code that is in this tree.
"$VENV/bin/python" -m pip install -q -e "$REPO/rl" -e "$REPO/rl/looper" -e "$REPO/rl/reader" >&2

export OVERHEAR_REPO_ROOT="$REPO"
"$VENV/bin/python" -I -B - "$REPO" <<'PY' || exit 1
import sys
from pathlib import Path

from overhear_reader import guard

repo = Path(sys.argv[1]).resolve()
try:
    root = guard.check_tree()
except SystemExit as exc:
    print(exc, file=sys.stderr)
    sys.exit(1)
if root.resolve() != repo:
    print(f"STOPPED: the modules import from {root}, not from this checkout {repo}.", file=sys.stderr)
    sys.exit(1)
for name, path in guard.locations().items():
    print(f"  {name}: {path}", file=sys.stderr)
PY

if [ "${1:-}" = "--check" ]; then
  echo "ok: this checkout is what runs ($REPO), in $VENV" >&2
  exit 0
fi
exec "$VENV/bin/python" -m overhear_reader "$@"
