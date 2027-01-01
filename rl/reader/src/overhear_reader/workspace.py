"""Where the study's files live and how every evaluation set is loaded. Everything is under one root (default `~/overhear-reader`),
outside the repository: it holds call transcripts and results. Only manifests and reports are committed.

    data/splits/{train,dev,test}.jsonl, manifest.json     locked splits
    data/gold/                                            packet/, key.jsonl, gold_items.jsonl, merged/gold_labels.jsonl
    data/ood/{paraphrase,pilot,tau2,audit100}.jsonl        out-of-distribution sets
    teachers/<model>.jsonl                                 teacher readings
    data/arms/<arm>.jsonl                                  SFT chats
    runs/<arm>-s<seed>/                                    training status and logs
    results/<predictor>/<set>.jsonl                        one reading per call
    reveal/REVEALED                                        written once, by `reveal`; sealed sets open only after it exists
    usage.json, api_usage.json                             the two spend ledgers
"""

from __future__ import annotations

import json
from pathlib import Path

from . import budget
from .corpus import DEFAULT_ARCHIVE, load_all, opening_index
from .gold import build_gold, load_first_audit, split_gold
from .plan import PRE_REVEAL, REVEAL_SETS
from .prompts import render_call
from .splits import build_for_study, content_hash, h, stratified_take

SEALED = REVEAL_SETS + ("tau2_test",)  # every set a model's score on is a result: none is sampled before the reveal
VARIANT_OF_SET = {"gold_dev_masked": "masked", "gold_test_masked": "masked"}
PILOT_PER = 120  # calls per pilot kept for the out-of-distribution pilot set


class Sealed(SystemExit):
    pass


def paths(root: Path = budget.ROOT) -> dict[str, Path]:
    return {"root": root, "splits": root / "data" / "splits", "gold": root / "data" / "gold", "ood": root / "data" / "ood", "teachers": root / "teachers",
            "arms": root / "data" / "arms", "runs": root / "runs", "results": root / "results", "reveal": root / "reveal" / "REVEALED"}


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(l) for l in path.read_text(encoding="utf-8").splitlines() if l.strip()]


def write_jsonl(path: Path, rows: list[dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")


def is_revealed(root: Path) -> bool:
    return paths(root)["reveal"].exists()


def require_open(root: Path, set_name: str) -> None:
    if set_name in SEALED and not is_revealed(root):
        raise Sealed(f"STOPPED: the set {set_name!r} is sealed until the reveal. Choose the candidate arm on the dev sets, then run `reveal`.")


# ------------------------------------------------------------------------------------------------ building


def build_all(root: Path, archive: Path = DEFAULT_ARCHIVE, repo_root: Path | None = None, signals: dict | None = None, sizes: dict | None = None, quotas=None) -> dict:
    """Gold first (it removes its scenarios from `test`), then the splits, the out-of-distribution sets and the packet. Returns a
    summary with the manifests. `signals` are the other readers' stances per call (see gold.features); `cli` computes them."""
    p = paths(root)
    pools = load_all(archive, openings=opening_index())
    test_pool = pools["first_primary"]
    audit = load_first_audit(archive)
    rows, gold_report = build_gold(test_pool, audit, signals, **({"quotas": quotas} if quotas else {}))
    parts = split_gold(rows)
    gold_scenarios = {r["item"]["scenario_id"] for r in rows}
    splits = build_for_study(pools, [r["item"] for r in rows], sizes)
    from .splits import check_disjoint, write_splits

    check_disjoint(splits, {"gold": gold_scenarios})
    split_manifest = write_splits(root, splits)
    from .gold import packet

    pk = packet(rows, p["gold"])
    items_out = []
    for name, rs in parts.items():
        for r in rs:
            items_out.append({"set": name, "stratum": r["stratum"], "features": r["features"], "item": r["item"]})
    write_jsonl(p["gold"] / "gold_items.jsonl", items_out)
    ood = build_ood(archive, pools, audit, repo_root, root)
    gold_manifest = {"n": len(rows), "report": gold_report, "gold_dev": len(parts["gold_dev"]), "gold_test": len(parts["gold_test"]), "packet": pk,
                     "ids_sha256": _hash_ids([r["item"]["id"] for r in rows]), "content_sha256": gold_rows_hash(items_out)}
    write_sizes(root)
    ood_manifest = {k: {"n": len(v), "ids_sha256": _hash_ids([i["id"] for i in v]), "content_sha256": content_hash(v)} for k, v in ood.items()}
    return {"splits": split_manifest, "gold": gold_manifest, "ood": ood_manifest}


def gold_rows_hash(rows: list[dict]) -> str:
    """Hash of the gold rows with their partition (gold_dev or gold_test), stratum and full call text, so a swapped partition or an
    edited transcript changes it."""
    import hashlib

    body = "\n".join(json.dumps(r, sort_keys=True, ensure_ascii=False) for r in sorted(rows, key=lambda r: r["item"]["id"]))
    return hashlib.sha256(body.encode()).hexdigest()


def verify_locked_sets(root: Path, manifest: dict) -> list[str]:
    """Problems between the committed gold/ood manifest and the files on disk that the evaluation will read."""
    p = paths(root)
    problems = []
    g = manifest.get("gold", {})
    rows = read_jsonl(p["gold"] / "gold_items.jsonl") if (p["gold"] / "gold_items.jsonl").exists() else []
    if not rows:
        problems.append("gold_items.jsonl is missing or empty")
    else:
        if g.get("content_sha256") and gold_rows_hash(rows) != g["content_sha256"]:
            problems.append("gold: the gold rows (text, partition or stratum) differ from the committed manifest")
        if g.get("ids_sha256") and _hash_ids([r["item"]["id"] for r in rows]) != g["ids_sha256"]:
            problems.append("gold: the gold ids differ from the committed manifest")
    for name, row in manifest.get("ood", {}).items():
        f = p["ood"] / f"{name}.jsonl"
        if not f.exists():
            problems.append(f"{name}: file is missing")
            continue
        items = read_jsonl(f)
        if row.get("content_sha256") and content_hash(items) != row["content_sha256"]:
            problems.append(f"{name}: the set differs from the committed manifest")
        if _hash_ids([i["id"] for i in items]) != row["ids_sha256"]:
            problems.append(f"{name}: the ids differ from the committed manifest")
    return problems


def write_sizes(root: Path) -> dict:
    """Counts for every evaluation set, read straight from the files the build just wrote (the build is the only reader of the
    sealed sets' text, and it keeps only counts), so `plan` and `haiku-estimate` never open a sealed transcript."""
    from . import sizes
    from .plan import PRE_REVEAL, REVEAL_SETS

    p = paths(root)
    gold = read_jsonl(p["gold"] / "gold_items.jsonl")
    base = {
        "dev300": sorted(read_jsonl(p["splits"] / "dev.jsonl"), key=lambda it: h(it["id"]))[:300],
        "test": read_jsonl(p["splits"] / "test.jsonl"),
        "gold_dev": [r["item"] for r in gold if r["set"] == "gold_dev"],
        "gold_test": [r["item"] for r in gold if r["set"] == "gold_test"],
    }
    for name in ("paraphrase", "pilot", "tau2", "audit100"):
        f = p["ood"] / f"{name}.jsonl"
        base[name] = read_jsonl(f) if f.exists() else []
    named = {}
    for name in PRE_REVEAL + REVEAL_SETS:
        named[name] = base[name.removesuffix("_masked")]
    return sizes.write(root, named)


def _hash_ids(ids: list[str]) -> str:
    import hashlib

    return hashlib.sha256("\n".join(sorted(ids)).encode()).hexdigest()


def build_ood(archive: Path, pools: dict[str, list[dict]], audit: dict[str, dict], repo_root: Path | None, root: Path | None = None) -> dict[str, list[dict]]:
    from .evaluation import paraphrase_items

    root = root or budget.ROOT
    p = paths(root)
    out: dict[str, list[dict]] = {}
    para_path = archive / "reviews" / "paraphrases_gpt.jsonl"
    para_rows = read_jsonl(para_path) if para_path.exists() else []
    out["paraphrase"] = paraphrase_items(para_rows)
    pilots = []
    for name in ("pilot1", "pilot2", "pilot3", "pilot4"):
        pilots += stratified_take(pools.get(name, []), PILOT_PER, key=lambda it: it["outcome"])
    out["pilot"] = pilots
    by_id = {it["id"]: it for it in pools.get("first_primary", [])}
    out["audit100"] = [dict(by_id[i], audit=audit[i]) for i in sorted(audit) if i in by_id]
    if repo_root is not None:
        from .tau2 import dev_items, panel_verdicts

        report = archive / "tau2-panel" / "grading-compare" / "report.md"
        if report.exists():
            out["tau2"] = dev_items(repo_root, panel_verdicts(report))  # dev pool only; the test pool waits for the engine's reveal
    for name, items in out.items():
        write_jsonl(p["ood"] / f"{name}.jsonl", items)
    return out


# ------------------------------------------------------------------------------------------------ loading


def load_gold_rows(root: Path, which: str) -> list[dict]:
    """Gold rows of `gold_dev` or `gold_test` with the panel's consensus labels. Needs `panel-merge` to have run."""
    p = paths(root)
    labels = {r["item_id"]: r for r in read_jsonl(p["gold"] / "merged" / "gold_labels.jsonl")}
    out = []
    for r in read_jsonl(p["gold"] / "gold_items.jsonl"):
        if r["set"] != which:
            continue
        lab = labels.get(r["item"]["id"])
        if lab is None:
            continue
        out.append({"item": r["item"], "stratum": r["stratum"], "stance": lab["stance"], "date": lab.get("date"), "time": lab.get("time"), "weekday": lab.get("weekday"),
                    "false_booked": lab.get("false_booked"), "written": r["item"].get("written")})
    return out


def load_set(root: Path, name: str) -> list[dict]:
    """The items of one evaluation set, in a fixed order. Sealed sets need the reveal."""
    require_open(root, name)
    p = paths(root)
    if name in ("dev300",):
        return sorted(read_jsonl(p["splits"] / "dev.jsonl"), key=lambda it: h(it["id"]))[:300]
    if name == "test":
        return read_jsonl(p["splits"] / "test.jsonl")
    base = name.removesuffix("_masked")
    if base in ("gold_dev", "gold_test"):
        return [r["item"] for r in read_jsonl(p["gold"] / "gold_items.jsonl") if r["set"] == base]
    if name in ("paraphrase", "pilot", "tau2", "tau2_test", "audit100"):
        return read_jsonl(p["ood"] / f"{name}.jsonl")
    raise ValueError(f"unknown set {name!r}")


def variant_for(set_name: str, arm_variant: str) -> str:
    return VARIANT_OF_SET.get(set_name, arm_variant)


def set_group(which: str) -> tuple[str, ...]:
    if which == "dev":
        return PRE_REVEAL
    if which == "reveal":
        return REVEAL_SETS
    return (which,)


def rendered(item: dict, variant: str) -> str:
    return render_call(item, variant)
