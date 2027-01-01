"""Refuses to run a Looper step from the wrong tree or the wrong environment.

The old shared Looper environment (`~/.cache/overhear-looper/venv`, no checkout id in its name) belongs to other workers and may import
another checkout's parser, scorer and ledger. The per-checkout ones that `rl/looper/run.sh` builds (`venv-<id>`) are fine. A spend step
must import `overhear_reader`, `overhear_rl` and `overhear_looper` from the same checkout, and must not run in the old shared one.
`rl/reader/run.sh` builds an environment per checkout and runs these checks before it starts.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

SHARED_ENV = re.compile(r"\.cache/overhear-looper/venv(/|$)")  # not venv-<id>


class WrongTree(SystemExit):
    pass


def locations() -> dict[str, Path]:
    import overhear_looper
    import overhear_rl

    import overhear_reader

    return {m.__name__: Path(m.__file__).resolve() for m in (overhear_reader, overhear_rl, overhear_looper)}


def checkout_of(path: Path) -> Path | None:
    """The folder that holds `rl/` for a module file inside a checkout (rl/src/..., rl/looper/src/..., rl/reader/src/...)."""
    for parent in path.parents:
        if parent.name == "rl" and (parent / "reader").exists():
            return parent.parent
    return None


def check_tree(prefix: str | None = None, locs: dict[str, Path] | None = None) -> Path:
    """Returns the checkout root, or raises WrongTree."""
    prefix = str(prefix if prefix is not None else sys.prefix)
    if SHARED_ENV.search(prefix.replace("\\", "/")):
        raise WrongTree(f"STOPPED: this Python lives in the old shared Looper environment ({prefix}), which other workers use and which may point at another "
                        "checkout. Run the study through rl/reader/run.sh, which builds one per checkout.")
    locs = locs or locations()
    roots = {name: checkout_of(path) for name, path in locs.items()}
    if any(r is None for r in roots.values()) or len(set(roots.values())) != 1:
        lines = "\n".join(f"  {n}: {locs[n]}" for n in locs)
        raise WrongTree("STOPPED: the reader, the environment and the Looper runner are not all imported from one Overhear checkout:\n" + lines +
                        "\nRun the study through rl/reader/run.sh, which installs this checkout into its own environment.")
    return next(iter(roots.values()))  # type: ignore[return-value]
