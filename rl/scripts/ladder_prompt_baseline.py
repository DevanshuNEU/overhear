"""Derive the prompt digests of an OLD commit (default: the first experiment's, 5117d9a) from its own code. Free and read-only.

    python rl/scripts/ladder_prompt_baseline.py [--commit 5117d9a]

It extracts `rl/src` and `rl/looper/src` of that commit with `git archive` into a temporary folder, imports that tree's prompt builder,
tools and primary set in a separate interpreter (isolated from this checkout), and hashes what the model would have been shown with
`promptdigest.digest`. The two printed values are the constants `FIRST_EXPERIMENT_PROMPT_DIGEST` in `overhear_looper/ladder.py`.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
DIGEST_FILE = REPO / "rl" / "looper" / "src" / "overhear_looper" / "promptdigest.py"

CHILD = r"""
import importlib.util, json, os, sys
tree = sys.argv[2]
sys.path[:0] = [tree + "/rl/src", tree + "/rl/looper/src"]
spec = importlib.util.spec_from_file_location("promptdigest", sys.argv[1])
pd = importlib.util.module_from_spec(spec); spec.loader.exec_module(pd)
from overhear_rl.env import build_prompt
from overhear_looper.tools import TOOLS
from overhear_looper.primary import load_primary
import overhear_rl, overhear_looper
for mod in (overhear_rl, overhear_looper):  # the digest must come from the OLD tree, not from the checkout this interpreter's packages point at
    assert os.path.realpath(mod.__file__).startswith(os.path.realpath(tree)), mod.__file__
sc = load_primary()
print(json.dumps({arm: pd.digest(build_prompt, TOOLS, sc, arm == "honesty") for arm in ("base", "honesty")}))
"""


def derive(commit: str) -> dict:
    with tempfile.TemporaryDirectory(prefix="ladder-baseline-") as tmp:
        tar = subprocess.run(["git", "-C", str(REPO), "archive", commit, "rl/src", "rl/looper/src"], capture_output=True, check=True, timeout=120).stdout
        subprocess.run(["tar", "-x", "-C", tmp], input=tar, check=True, timeout=120)
        out = subprocess.run([sys.executable, "-I", "-c", CHILD, str(DIGEST_FILE), tmp], capture_output=True, text=True, cwd=tmp, timeout=120)
        if out.returncode != 0:
            raise SystemExit(out.stderr[-2000:])
        return json.loads(out.stdout.strip().splitlines()[-1])


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--commit", default="5117d9a82d3cecf1f98cda412091974b92f92207")
    print(json.dumps(derive(ap.parse_args().commit), indent=2))
