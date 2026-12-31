import random
from pathlib import Path

import pytest

pytest.importorskip("looper_sdk")

REPO = Path(__file__).resolve().parents[3]


@pytest.fixture(scope="session")
def synth(tmp_path_factory):
    """A small synthetic archive (scripted agents on the repo's own scenarios) and a fake repo for tau2, built once."""
    from overhear_reader.dry_run import make_archive

    base = tmp_path_factory.mktemp("synth")
    repo = base / "repo"
    arch = make_archive(base, repo)
    return {"archive": arch, "repo": repo, "base": base}


@pytest.fixture(scope="session")
def pools(synth):
    from overhear_reader.corpus import load_all, opening_index

    return load_all(synth["archive"], openings=opening_index())


@pytest.fixture()
def rng():
    return random.Random(0)


def item(messages, opening="CALLER hello", **kw):
    base = {"id": kw.pop("id", "x|a|s|0"), "source": "t", "group": "base", "arm": "base", "scenario_id": kw.pop("scenario_id", "s"), "outcome": "clean", "opening": opening,
            "messages": messages, "requested": ["2027-01-05", "14:30"], "written": None, "truth": "", "scorer": {"stance": "unclear", "date": None, "time": None, "weekday": None}}
    base.update(kw)
    return base


def say(text):
    return {"role": "assistant", "content": text}


def tool(name, content):
    return {"role": "tool", "name": name, "content": content}


def call(name, **args):
    return {"role": "assistant", "content": "", "tool_calls": [{"type": "function", "function": {"name": name, "arguments": args}}]}
