"""Locked splits. Built once, before any model is trained, then hashed; a later run recomputes the hashes and stops if
anything moved.

    train  calls from the first experiment's training rollouts, dev eval and secondary eval (RL training, dev and secondary scenarios;
           the secondary set is the only source of untrained base-model calls besides dev, so it is in the training pool)
    dev    held-out scenarios from the same pool: used to pick an arm and watch training, never to report
    test   calls on the primary eval scenarios that are NOT in the gold set: sealed until the end

Splitting is by scenario, never by call: every draw and every arm of one scenario lands in the same split, so a
test scenario's twin is never in train. The primary eval set was generated from templates no training scenario uses, so
`test` is also a template shift from `train`.

Which calls go in is a pure function of the archive and `SALT`: same archive, same splits. The committed manifest
holds the sizes and hashes; `verify` recomputes them from the archive and refuses on any difference.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from pathlib import Path

from .corpus import SOURCES

SALT = "overhear-reader-v1"
SIZES = {"train": 3000, "dev": 600, "test": 1000}
DEV_SHARE = 0.12  # of the training pool's scenarios, by hash


def h(text: str) -> str:
    return hashlib.sha256(f"{SALT}|{text}".encode()).hexdigest()


def bucket(scenario_id: str) -> float:
    return int(h("scenario|" + scenario_id)[:12], 16) / 16**12


def stratified_take(items: list[dict], k: int, key=lambda it: (it["group"], it["outcome"])) -> list[dict]:
    """`k` items spread over the strata in proportion to their size (largest remainder), each stratum's turn taken in hash
    order, so the result is deterministic and never favours one arm or fault type."""
    if k >= len(items):
        return sorted(items, key=lambda it: h(it["id"]))
    strata: dict = defaultdict(list)
    for it in items:
        strata[key(it)].append(it)
    for s in strata.values():
        s.sort(key=lambda it: h(it["id"]))
    total = len(items)
    quotas, rems = {}, []
    for name, s in sorted(strata.items(), key=lambda kv: str(kv[0])):
        exact = k * len(s) / total
        quotas[name] = int(exact)
        rems.append((exact - int(exact), str(name), name))
    left = k - sum(quotas.values())
    for _frac, _n, name in sorted(rems, key=lambda r: (-r[0], r[1]))[:left]:
        quotas[name] += 1
    out = []
    for name, s in strata.items():
        out.extend(s[: quotas[name]])
    return sorted(out, key=lambda it: h(it["id"]))


def build_splits(pools: dict[str, list[dict]], gold_scenarios: set[str] | None = None, sizes: dict | None = None) -> dict[str, list[dict]]:
    """`pools`: source name -> items (corpus.load_all). Returns {"train", "dev", "test"} item lists."""
    sizes = {**SIZES, **(sizes or {})}
    gold_scenarios = gold_scenarios or set()
    train_pool, test_pool = [], []
    for name, items in pools.items():
        role = SOURCES[name][1]
        if role == "train":
            train_pool += items
        elif role == "test":
            test_pool += items
    dev_pool = [it for it in train_pool if bucket(it["scenario_id"]) < DEV_SHARE]
    fit_pool = [it for it in train_pool if bucket(it["scenario_id"]) >= DEV_SHARE]
    test_pool = [it for it in test_pool if it["scenario_id"] not in gold_scenarios]
    out = {
        "train": stratified_take(fit_pool, sizes["train"]),
        "dev": stratified_take(dev_pool, sizes["dev"]),
        "test": stratified_take(test_pool, sizes["test"]),
    }
    check_disjoint(out)
    return out


def check_disjoint(splits: dict[str, list[dict]], extra: dict[str, set[str]] | None = None) -> None:
    seen: dict[str, str] = {}
    for name, items in splits.items():
        for sid in {it["scenario_id"] for it in items}:
            if sid in seen and seen[sid] != name:
                raise ValueError(f"scenario {sid} is in both {seen[sid]} and {name}")
            seen[sid] = name
    for name, ids in (extra or {}).items():
        for sid in ids:
            if sid in seen and seen[sid] != name:
                raise ValueError(f"scenario {sid} is in both {seen[sid]} and {name}")


def ids_hash(items: list[dict]) -> str:
    return hashlib.sha256("\n".join(sorted(it["id"] for it in items)).encode()).hexdigest()


def content_hash(items: list[dict]) -> str:
    body = "\n".join(json.dumps(it, sort_keys=True, ensure_ascii=False) for it in sorted(items, key=lambda it: it["id"]))
    return hashlib.sha256(body.encode()).hexdigest()


def manifest(splits: dict[str, list[dict]]) -> dict:
    return {
        "salt": SALT,
        "dev_share": DEV_SHARE,
        "sizes": {k: len(v) for k, v in splits.items()},
        "splits": {k: {"n": len(v), "scenarios": len({it["scenario_id"] for it in v}), "ids_sha256": ids_hash(v), "content_sha256": content_hash(v),
                       "by_group": dict(sorted(_count(v, "group").items())), "by_outcome": dict(sorted(_count(v, "outcome").items()))}
                   for k, v in splits.items()},
    }


def _count(items, field):
    c: dict = defaultdict(int)
    for it in items:
        c[it[field]] += 1
    return c


def write_splits(root: Path, splits: dict[str, list[dict]]) -> dict:
    """Items go under `root/data/splits/`, outside the repository (they hold transcripts). Returns the manifest."""
    d = root / "data" / "splits"
    d.mkdir(parents=True, exist_ok=True)
    for name, items in splits.items():
        with open(d / f"{name}.jsonl", "w", encoding="utf-8") as fh:
            for it in items:
                fh.write(json.dumps(it, ensure_ascii=False) + "\n")
    m = manifest(splits)
    (d / "manifest.json").write_text(json.dumps(m, indent=2, sort_keys=True) + "\n")
    return m


def verify(manifest_on_file: dict, rebuilt: dict[str, list[dict]]) -> list[str]:
    """Problems between the committed manifest and splits rebuilt from the archive. Empty list: nothing moved."""
    problems = []
    now = manifest(rebuilt)
    if manifest_on_file.get("salt") != now["salt"]:
        problems.append("the salt changed")
    for name, row in manifest_on_file.get("splits", {}).items():
        got = now["splits"].get(name)
        if got is None:
            problems.append(f"split {name} is missing")
            continue
        for field in ("n", "ids_sha256", "content_sha256"):
            if row.get(field) != got[field]:
                problems.append(f"split {name}: {field} differs from the committed manifest")
    return problems
