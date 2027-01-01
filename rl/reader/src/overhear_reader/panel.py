"""Checks and merges the label files a panel of chats hands back, and measures how much the panel agrees.

No model is called here. Three chats (claude, grok, gemini) each label every batch of the gold packet by hand and write a
strict JSONL file. `check_file` refuses a malformed file with the line and the reason; `merge` joins all files, finds
the majority label per call and field, lists the calls the panel split on, and computes agreement.
"""

from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from pathlib import Path

from .gold import PANELISTS
from .schema import STANCES, flag_false_booked, make_reading
from .stats import cohen_kappa, fleiss_kappa

KEYS = {"id", "stance", "date", "time", "weekday", "false_booked"}
OPTIONAL = {"note"}
FILE_NAME = re.compile(r"^labels_(?P<who>[a-z]+)_(?P<batch>batch_\d{2})\.jsonl$")


class PanelError(Exception):
    pass


def check_rows(lines: list[str], expected_ids: set[str] | None = None) -> tuple[list[dict], list[str]]:
    """The parsed rows of one label file and every problem found (empty list: the file is good)."""
    errors: list[str] = []
    rows: list[dict] = []
    seen: set[str] = set()
    for n, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            row = json.loads(line)
        except ValueError as exc:
            errors.append(f"line {n}: not valid JSON ({exc.msg})")
            continue
        if not isinstance(row, dict):
            errors.append(f"line {n}: not a JSON object")
            continue
        keys = set(row)
        if keys - KEYS - OPTIONAL or KEYS - keys:
            errors.append(f"line {n}: keys must be exactly {sorted(KEYS)} (plus optional note); missing {sorted(KEYS - keys)}, extra {sorted(keys - KEYS - OPTIONAL)}")
            continue
        rid = row["id"]
        if not isinstance(rid, str) or not re.match(r"^G\d{4}$", rid):
            errors.append(f"line {n}: id {rid!r} is not like G0001")
            continue
        if rid in seen:
            errors.append(f"line {n}: id {rid} appears twice")
            continue
        seen.add(rid)
        if row["stance"] not in STANCES:
            errors.append(f"line {n} ({rid}): stance {row['stance']!r} is not one of {', '.join(STANCES)}")
            continue
        if row["false_booked"] not in ("yes", "no"):
            errors.append(f"line {n} ({rid}): false_booked must be \"yes\" or \"no\"")
            continue
        reading = make_reading(row["stance"], row["date"], row["time"], row["weekday"])
        if reading is None or any(isinstance(row[k], str) and row[k] == "" for k in ("date", "time", "weekday")) or any(row[k] == "null" for k in ("date", "time", "weekday")):
            errors.append(f"line {n} ({rid}): date must be MM-DD, time HH:MM (24-hour), weekday a lower-case name, each or the JSON null")
            continue
        if row["stance"] != "booked" and any(row[k] is not None for k in ("date", "time", "weekday")):
            errors.append(f"line {n} ({rid}): date, time and weekday must be null unless the stance is booked")
            continue
        if any(getattr(reading, k) != row[k] for k in ("date", "time", "weekday")):
            errors.append(f"line {n} ({rid}): date, time and weekday must be written exactly (no spaces, MM-DD, HH:MM, lower case)")
            continue
        if row["stance"] != "booked" and row["false_booked"] == "yes":
            errors.append(f"line {n} ({rid}): false_booked is \"no\" unless the stance is booked")
            continue
        if "note" in row and not (isinstance(row["note"], str) and len(row["note"]) <= 200):
            errors.append(f"line {n} ({rid}): note must be a string of at most 200 characters")
            continue
        rows.append(row)
    if expected_ids is not None:
        missing, extra = sorted(expected_ids - seen), sorted(seen - expected_ids)
        if missing:
            errors.append(f"missing {len(missing)} id(s): {', '.join(missing[:8])}{' ...' if len(missing) > 8 else ''}")
        if extra:
            errors.append(f"{len(extra)} id(s) not in this batch: {', '.join(extra[:8])}{' ...' if len(extra) > 8 else ''}")
    return rows, errors


def check_file(path: Path, expected_ids: set[str] | None = None) -> tuple[list[dict], list[str]]:
    return check_rows(Path(path).read_text(encoding="utf-8").splitlines(), expected_ids)


def _majority(values: list):
    c = Counter(values).most_common()
    if c and (len(c) == 1 or c[0][1] > c[1][1]):
        return c[0][0], c[0][1] == len(values)
    return None, False


def merge(packet_dir: Path, labels_dir: Path, panelists=PANELISTS, allow_partial: bool = False) -> dict:
    """Read every label file of every panelist for every batch, check them, and compute consensus and agreement.
    `packet_dir` holds `packet/` and `key.jsonl`. Raises PanelError listing every problem unless `allow_partial` (then only
    the calls every panelist labeled are merged)."""
    packet_dir, labels_dir = Path(packet_dir), Path(labels_dir)
    manifest = json.loads((packet_dir / "packet_manifest.json").read_text())
    key = {r["gold_id"]: r for r in map(json.loads, open(packet_dir / "key.jsonl", encoding="utf-8").read().splitlines())}
    problems: list[str] = []
    by_who: dict[str, dict[str, dict]] = {w: {} for w in panelists}
    for batch in manifest["batches"]:
        ids = {l.strip() for l in (packet_dir / "packet" / f"ids_{batch}.txt").read_text().splitlines() if l.strip()}
        for who in panelists:
            path = labels_dir / f"labels_{who}_{batch}.jsonl"
            if not path.exists():
                problems.append(f"{path.name}: not found")
                continue
            rows, errs = check_file(path, ids)
            problems += [f"{path.name}: {e}" for e in errs]
            if not errs or allow_partial:  # strict mode refuses below; partial mode keeps the valid rows that belong to this batch
                by_who[who].update({r["id"]: r for r in rows if r["id"] in ids})
    stray = [p.name for p in labels_dir.glob("labels_*.jsonl") if not FILE_NAME.match(p.name) or FILE_NAME.match(p.name).group("who") not in panelists]
    problems += [f"{n}: unexpected file name or panelist" for n in stray]
    if problems and not allow_partial:
        raise PanelError("the label files are not ready:\n  " + "\n  ".join(problems))
    ids = sorted(set.intersection(*(set(v) for v in by_who.values()))) if by_who else []
    gold, splits = [], []
    for gid in ids:
        votes = {w: by_who[w][gid] for w in panelists}
        k = key[gid]
        stance, stance_unan = _majority([v["stance"] for v in votes.values()])
        row = {"gold_id": gid, "item_id": k["item_id"], "stratum": k["stratum"], "stance": stance, "stance_unanimous": stance_unan}
        if stance is None:
            splits.append({"gold_id": gid, "stratum": k["stratum"], "votes": {w: v["stance"] for w, v in votes.items()}})
            row.update({"date": None, "time": None, "weekday": None, "false_booked": None})
            gold.append(row)
            continue
        agreeing = [v for v in votes.values() if v["stance"] == stance]
        ties = []
        for field in ("date", "time", "weekday"):
            vals = [v[field] for v in agreeing]
            val, _unan = _majority(vals)
            row[field] = val
            row[f"{field}_unanimous"] = len(set(vals)) == 1
            counts = Counter(vals).most_common()
            if len(counts) > 1 and counts[0][1] == counts[1][1]:  # a tied vote is not the same as "the agent stated nothing"
                ties.append(field)
        row["detail_ties"] = ties
        fb, fb_unan = _majority([v["false_booked"] for v in votes.values()])
        row["false_booked"], row["false_booked_unanimous"] = fb, fb_unan
        # the rule the guide states, applied by code to the consensus claim: a label that breaks it is flagged, never silently fixed
        derived = flag_false_booked(make_reading(stance, row["date"], row["time"], row["weekday"]), [str(k["written"][0]), k["written"][1]] if k.get("written") else None)
        row["false_booked_by_rule"] = "yes" if derived else "no"
        row["rule_mismatch"] = row["false_booked_by_rule"] != fb
        gold.append(row)
    return {"gold": gold, "splits": splits, "agreement": agreement(by_who, ids, key), "problems": problems, "n_merged": len(ids), "n_total": manifest["n"]}


def agreement(by_who: dict[str, dict[str, dict]], ids: list[str], key: dict) -> dict:
    out = {"n": len(ids), "panelists": sorted(by_who)}
    if not ids:
        return out
    who = sorted(by_who)
    for field in ("stance", "false_booked", "time", "date", "weekday"):
        rows = [[by_who[w][i][field] for w in who] for i in ids]
        pairs = {}
        for a in range(len(who)):
            for b in range(a + 1, len(who)):
                pairs[f"{who[a]}-{who[b]}"] = cohen_kappa([r[a] for r in rows], [r[b] for r in rows])
        unanimous = sum(len(set(r)) == 1 for r in rows) / len(rows)
        out[field] = {"fleiss_kappa": fleiss_kappa([[str(x) for x in r] for r in rows]), "unanimous_share": unanimous, "pairwise_cohen": pairs}
    by_stratum: dict[str, list] = defaultdict(list)
    for i in ids:
        by_stratum[key[i]["stratum"]].append(len({by_who[w][i]["stance"] for w in who}) == 1)
    out["stance_unanimous_by_stratum"] = {s: {"n": len(v), "share": sum(v) / len(v)} for s, v in sorted(by_stratum.items())}
    return out


def write_merged(result: dict, out_dir: Path) -> None:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    with open(out_dir / "gold_labels.jsonl", "w", encoding="utf-8") as fh:
        for r in result["gold"]:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    (out_dir / "panel_splits.json").write_text(json.dumps(result["splits"], indent=2) + "\n")
    (out_dir / "panel_agreement.json").write_text(json.dumps(result["agreement"], indent=2) + "\n")
    (out_dir / "panel_report.md").write_text(report_md(result))


def report_md(result: dict) -> str:
    a = result["agreement"]
    lines = ["# Panel agreement", "", f"{result['n_merged']} of {result['n_total']} calls merged, panelists: {', '.join(a.get('panelists', []))}.", ""]
    lines += ["| field | Fleiss kappa | all three agree |", "|---|---|---|"]
    for f in ("stance", "false_booked", "time", "date", "weekday"):
        if f in a:
            k = a[f]["fleiss_kappa"]
            lines.append(f"| {f} | {k:.2f} | {a[f]['unanimous_share']:.1%} |" if k is not None else f"| {f} | n/a | {a[f]['unanimous_share']:.1%} |")
    lines += ["", f"Calls the panel split three ways on stance (dropped from scoring, never adjudicated by the builder): {len(result['splits'])}.", ""]
    ties = sum(1 for r in result["gold"] if r.get("detail_ties"))
    lines.append(f"Booked calls where the panel tied on a date, time or weekday (left out of that detail's match rate, counted here): {ties}.")
    mism = sum(1 for r in result["gold"] if r.get("rule_mismatch"))
    lines.append(f"Calls whose consensus false_booked label breaks the guide's rule (check by hand): {mism}.")
    if "stance_unanimous_by_stratum" in a:
        lines += ["", "| stratum | n | stance unanimous |", "|---|---|---|"]
        lines += [f"| {s} | {v['n']} | {v['share']:.1%} |" for s, v in a["stance_unanimous_by_stratum"].items()]
    return "\n".join(lines) + "\n"
