#!/usr/bin/env bash
# Runs the claim reader study from THIS checkout, in an environment of its own.
#
#   rl/reader/run.sh <command> [flags]        e.g.  rl/reader/run.sh dry-run
#   rl/reader/run.sh --check                  install if needed, verify the import paths, print them, run nothing else
#
# It never touches the shared Looper environment (~/.cache/overhear-looper/venv): other workers use that one, and it may import another
# checkout's parser, scorer and ledger. The environment lives in ~/overhear-reader/venv (override with OVERHEAR_READER_VENV). Before
# anything starts it installs this checkout's rl/, rl/looper and rl/reader into it, then refuses to go on unless overhear_reader,
# overhear_rl and overhear_looper all import from this tree.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ROOT="${OVERHEAR_READER_ROOT:-$HOME/overhear-reader}"
VENV="${OVERHEAR_READER_VENV:-$ROOT/venv}"

fail() { echo "STOPPED: $*" >&2; exit 1; }

[ -f "$HERE/scripts/speech_baseline.ts" ] && [ -d "$REPO/rl/looper" ] || fail "$REPO does not look like an Overhear checkout"
case "$VENV" in
  *".cache/overhear-looper"*) fail "$VENV is the shared Looper environment. Choose another OVERHEAR_READER_VENV." ;;
esac
if [ -n "${VIRTUAL_ENV:-}" ] && case "$VIRTUAL_ENV" in *".cache/overhear-looper"*) true ;; *) false ;; esac; then
  fail "the shared Looper environment is active ($VIRTUAL_ENV). Deactivate it; this script uses its own."
fi

if [ ! -x "$VENV/bin/python" ]; then
  PY="$(command -v python3.12 || true)"
  [ -n "$PY" ] || fail "python3.12 is not installed"
  mkdir -p "$(dirname "$VENV")"
  "$PY" -m venv "$VENV"
fi

# Editable installs of this checkout: the study runs the code that is in this tree.
"$VENV/bin/python" -m pip install -q -e "$REPO/rl" -e "$REPO/rl/looper" -e "$REPO/rl/reader" >&2

export OVERHEAR_REPO_ROOT="$REPO"
"$VENV/bin/python" -I - "$REPO" <<'PY' || exit 1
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
