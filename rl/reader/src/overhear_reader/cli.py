"""Commands. Free ones read and write local files only. Spend commands (marked SPEND) reserve in the ledger first, run under
`caffeinate`, hold one of two job slots and refuse past the hard cap. None of them runs unless it is typed.

Free:    build, verify-splits, panel-check, panel-merge, plan, build-arms, baselines, report, reveal, tau2-eval, reconcile, check, haiku-estimate, dry-run
SPEND:   smoke, probe, teacher-label, train, sample, baseline-prompted  (Looper, hard cap $30)
         haiku-run --go                                              (Claude API, hard cap $5, off by default)
"""

from __future__ import annotations

import argparse
import asyncio
import json
import shutil
import sys
import time
from pathlib import Path

from . import budget
from .baselines import REPO_ROOT
from .budget import ROOT
from .datasets import (
    ALL_ARMS,
    INPUT_VARIANT,
    eligible,
    label_stats,
    labels_for,
    reading_of,
    sft_rows,
    teacher_consensus,
    write_arm,
)
from .workspace import paths, read_jsonl, write_jsonl

MANIFEST_DIR = REPO_ROOT / "rl" / "reader" / "data"


def _root(args) -> Path:
    return Path(args.root).expanduser() if getattr(args, "root", None) else ROOT


def _eligible_train(root: Path) -> list[dict]:
    return [it for it in read_jsonl(paths(root)["splits"] / "train.jsonl") if eligible(it)]


def _teacher_rows(root: Path) -> dict:
    out = {}
    for slug in budget.TEACHERS:
        f = paths(root)["teachers"] / f"{slug}.jsonl"
        if f.exists():
            out[slug] = {r["id"]: r["reading"] for r in read_jsonl(f)}
    return out


# ------------------------------------------------------------------------------------------------ free commands


def cmd_build(args) -> int:
    from . import baselines, workspace
    from .corpus import DEFAULT_ARCHIVE, load_all, opening_index

    root, archive = _root(args), Path(args.archive).expanduser() if args.archive else DEFAULT_ARCHIVE
    print("computing the other readers' stances for the gold pool (engine speech detector, current parser) ...", flush=True)
    pools = load_all(archive, sources=("first_primary",), openings=opening_index())
    pool = pools["first_primary"]
    ts = baselines.engine_speech(pool) if not args.no_engine else [None] * len(pool)
    cur = baselines.regex_parser(pool)
    signals = {it["id"]: {"ts": (t.stance if t else None), "current": c.stance} for it, t, c in zip(pool, ts, cur)}
    locked = [MANIFEST_DIR / "splits.manifest.json", MANIFEST_DIR / "gold.manifest.json"]
    existing = [f for f in locked if f.exists()]
    if existing and not args.relock:
        # a routine build must never replace the committed locks with whatever the archive says today: build aside, compare, keep the locks
        scratch = root / "_build_check"
        shutil.rmtree(scratch, ignore_errors=True)
        summary = workspace.build_all(scratch, archive, REPO_ROOT, signals)
        new = {"splits.manifest.json": summary["splits"], "gold.manifest.json": {"gold": summary["gold"], "ood": summary["ood"]}}
        changed = [f.name for f in existing if json.loads(f.read_text()) != json.loads(json.dumps(new[f.name], default=str))]
        if changed:
            shutil.rmtree(scratch, ignore_errors=True)
            print(f"STOPPED: the archive now builds different sets than the committed locks ({', '.join(changed)}). Nothing was replaced. "
                  "If the change is deliberate, rerun with --relock and commit the new manifests as a deviation.")
            return 1
        if (root / "data").exists():
            shutil.rmtree(scratch, ignore_errors=True)
            print("the build matches the committed locks; the existing files under the work folder were kept")
            return 0
        shutil.move(str(scratch / "data"), str(root / "data"))
        shutil.rmtree(scratch, ignore_errors=True)
        print(f"the build matches the committed locks; files written under {root / 'data'}")
        return 0
    summary = workspace.build_all(root, archive, REPO_ROOT, signals)
    MANIFEST_DIR.mkdir(parents=True, exist_ok=True)
    (MANIFEST_DIR / "splits.manifest.json").write_text(json.dumps(summary["splits"], indent=2, sort_keys=True) + "\n")
    (MANIFEST_DIR / "gold.manifest.json").write_text(json.dumps({"gold": summary["gold"], "ood": summary["ood"]}, indent=2, sort_keys=True, default=str) + "\n")
    print(json.dumps({k: v for k, v in summary["splits"]["splits"].items()}, indent=1)[:1500])
    print(f"gold: {summary['gold']['n']} calls, packet in {paths(root)['gold'] / 'packet'}; manifests written to {MANIFEST_DIR}")
    return 0


def cmd_verify_splits(args) -> int:
    from .corpus import DEFAULT_ARCHIVE, load_all, opening_index
    from .splits import build_for_study, verify

    root, archive = _root(args), Path(args.archive).expanduser() if args.archive else DEFAULT_ARCHIVE
    committed = json.loads((MANIFEST_DIR / "splits.manifest.json").read_text())
    pools = load_all(archive, openings=opening_index())
    gold_items = [r["item"] for r in read_jsonl(paths(root)["gold"] / "gold_items.jsonl")]
    problems = verify(committed, build_for_study(pools, gold_items))
    from .workspace import verify_locked_sets

    problems += verify_locked_sets(root, json.loads((MANIFEST_DIR / "gold.manifest.json").read_text()))
    print("\n".join(problems) if problems else "splits, gold rows and out-of-distribution sets match the committed manifests")
    return 1 if problems else 0


def cmd_panel_check(args) -> int:
    from .panel import check_file

    ids = None
    if args.ids:
        ids = {l.strip() for l in Path(args.ids).read_text().splitlines() if l.strip()}
    rows, errors = check_file(Path(args.file), ids)
    if errors:
        print("\n".join(errors))
        return 1
    print(f"ok: {len(rows)} rows")
    return 0


def cmd_panel_merge(args) -> int:
    from .panel import PanelError, merge, write_merged

    gold_dir = Path(args.packet).expanduser()
    try:
        result = merge(gold_dir, Path(args.labels).expanduser(), allow_partial=args.allow_partial)
    except PanelError as exc:
        print(exc)
        return 1
    write_merged(result, gold_dir / "merged")
    print((gold_dir / "merged" / "panel_report.md").read_text())
    return 0


def cmd_plan(args) -> int:
    from . import haiku, plan, sizes

    root = _root(args)
    budget.load_prices(root)
    train = _eligible_train(root)
    stored = sizes.read(root)  # counts only: the sealed sets' transcripts are not opened
    sets = {name: stored[name] for name in plan.PRE_REVEAL + plan.REVEAL_SETS if name in stored}
    result = plan.compute_plan(sets, train_items=train)
    est = haiku.estimate_stats({k: stored[k]["haiku"] for k in sizes.HAIKU_SETS if k in stored}, args.price_in, args.price_out)
    text = plan.table_md(result, est)
    print(text)
    if args.write:
        Path(args.write).write_text(text)
    return 0 if result["fits_cap"] else 2


def cmd_build_arms(args) -> int:
    root = _root(args)
    train = _eligible_train(root)
    teachers = _teacher_rows(root)
    consensus = teacher_consensus(teachers) if len(teachers) == len(budget.TEACHERS) else None
    scorer = {it["id"]: reading_of(it["scorer"]) for it in train}
    stats = []
    for arm in ALL_ARMS:
        if arm in ("teacher", "mix") and consensus is None:
            print(f"skipping {arm}: the teachers' labels are not all there yet ({sorted(teachers)})")
            continue
        labels = labels_for(arm, train, consensus)
        write_arm(root, arm, sft_rows(arm, train, labels))
        stats.append(label_stats(arm, labels, scorer))
    print(json.dumps(stats, indent=1))
    return 0


def cmd_baselines(args) -> int:
    from .reports import CodeBaselines
    from .workspace import load_set, set_group

    root = _root(args)
    code = CodeBaselines(root)
    for s in [x for g in args.sets.split(",") for x in set_group(g)]:
        items = load_set(root, s)
        for name in args.which.split(","):
            readings = code.predict(name, items)
            write_jsonl(paths(root)["results"] / name / f"{s}.jsonl", [{"id": it["id"], "raw": "", "reading": r.asdict() if r else None} for it, r in zip(items, readings)])
            print(f"{name} on {s}: {len(items)} calls")
    return 0


def cmd_report(args) -> int:
    from .reports import build_report, report_md

    root = _root(args)
    engine_rows = read_jsonl(Path(args.engine_rows)) if args.engine_rows else None
    controls = {"shuffled": args.shuffled, "masked_set": "gold_test_masked" if args.masked else None}
    rep = build_report(root, args.predictors.split(","), args.candidate, controls=controls, engine_rows=engine_rows)
    out = Path(args.out).expanduser() if args.out else root / "report"
    out.mkdir(parents=True, exist_ok=True)
    (out / "report.json").write_text(json.dumps(rep, indent=2, default=str))
    (out / "report.md").write_text(report_md(rep))
    print((out / "report.md").read_text())
    return 0


def cmd_reveal(args) -> int:
    """Opens the sealed sets, once. Needs the candidate arm chosen from the dev sets, written down now."""
    root = _root(args)
    marker = paths(root)["reveal"]
    if marker.exists():
        print("already revealed")
        return 0
    needed = [paths(root)["runs"] / f"{a}-s1" / "status.json" for a in ("scorer", "teacher", "mix", "flip10", "flip20", "text", "shuffled")]
    missing = [str(p) for p in needed if not p.exists() or not json.loads(p.read_text()).get("done")]
    if missing:
        print("STOPPED: these runs are not finished, so the reveal would open the test sets before every arm is trained:\n  " + "\n  ".join(missing))
        return 1
    if not args.candidate or not args.reason:
        print("STOPPED: pass --candidate <arm> (chosen on the dev sets) and --reason <why now>")
        return 1
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.write_text(json.dumps({"at": time.strftime("%Y-%m-%d %H:%M:%S"), "candidate": args.candidate, "reason": args.reason}) + "\n")
    print(f"revealed. Candidate fixed as {args.candidate}.")
    return 0


def cmd_tau2_test_set(args) -> int:
    """The tau2 conversations of the engine's test split reach the reader only after the engine's own reveal: this builds that set
    from the cases the engine's reveal output covers, and refuses before the reader's reveal."""
    from . import tau2
    from .workspace import require_open

    root = _root(args)
    require_open(root, "tau2_test")
    rows = read_jsonl(Path(args.engine_rows))
    if not rows:
        raise SystemExit("STOPPED: the engine rows file is empty. The tau2 test conversations stay closed until the engine's reveal has produced verdicts.")
    items = tau2.test_items(REPO_ROOT, tau2.panel_verdicts(Path(args.panel_report)), {r["id"] for r in rows})
    write_jsonl(paths(root)["ood"] / "tau2_test.jsonl", items)
    print(f"tau2_test: {len(items)} conversations added (only those the engine's reveal covers).")
    return 0


def cmd_tau2_eval(args) -> int:
    from . import tau2

    panel = tau2.panel_verdicts(Path(args.panel_report))
    out = tau2.evaluate(panel, read_jsonl(Path(args.engine_rows)), read_jsonl(Path(args.reader_rows)))
    print(json.dumps({k: v for k, v in out.items() if k != "cases"}, indent=1))
    return 0


def cmd_reconcile(args) -> int:
    ledger = budget.open_ledger(_root(args))
    adj = ledger.reconcile(args.portal_usd, budget.reconcile_price(ledger), note=args.note or "")
    print(json.dumps(adj, indent=1))
    return 0


def cmd_haiku_estimate(args) -> int:
    from . import haiku, sizes

    stored = sizes.read(_root(args))  # counts only: no transcript of a sealed set is opened
    est = haiku.estimate_stats({k: stored[k]["haiku"] for k in sizes.HAIKU_SETS if k in stored}, args.price_in, args.price_out)
    print(haiku.estimate_text(est))
    return 0


def _haiku_sets(root: Path) -> dict[str, list[dict]]:
    """The transcripts, for the real run only: it checks the seal first."""
    from .workspace import load_set

    return {k: load_set(root, k) for k in ("gold_dev", "gold_test", "paraphrase", "pilot", "tau2", "audit100")}


# ------------------------------------------------------------------------------------------------ SPEND commands


def _spend(args, work, check=None):
    """Common frame for a Looper step: the tree check, `check(root)` (every refusal comes before anything is reserved or sent, so
    `--dry` meets the same refusals), caffeinate, ledger, one of two slots, a session, the formatter."""
    from . import guard

    guard.check_tree()
    root = _root(args)
    budget.load_prices(root)
    if check:
        check(root)
    budget.reexec_under_caffeinate(sys.argv[1:])
    from overhear_looper.client import build_formatter, open_service
    from overhear_looper.config import LooperConfig

    from .looper_jobs import ReaderConfig

    ledger = budget.open_ledger(root)
    cfg = ReaderConfig(model_slug=getattr(args, "model", None) or "qwen3.5-4b")
    if getattr(args, "dry", False):
        print("dry: nothing sent")
        return 0

    async def go():
        async with open_service(LooperConfig(stage="check", project="overhear-rl")) as service:
            formatter = build_formatter(cfg.model_id, False)
            return await work(cfg, service, formatter, ledger, root)

    with budget.job_slot(root):
        asyncio.run(go())
    return 0


def cmd_check(args) -> int:
    from . import guard

    guard.check_tree()
    from overhear_looper.client import open_service
    from overhear_looper.config import LooperConfig

    async def go():
        async with open_service(LooperConfig(stage="check", project="overhear-rl")) as service:
            print(f"connected, {len(await service.list_checkpoints())} checkpoints. No credits spent.")

    asyncio.run(go())
    return 0


def cmd_probe(args) -> int:
    from .looper_jobs import sample_readings

    calls = max(20, min(int(args.calls), 200))

    async def work(cfg, service, formatter, ledger, root):
        items = _eligible_train(root)[:calls]
        return await sample_readings(cfg, service, formatter, ledger, sampler_name=f"base:{cfg.model_id}", items=items, variant="speech",
                                     out_path=paths(root)["results"] / "probe" / f"{cfg.model_slug}.jsonl", label=f"probe/{cfg.model_slug}/probe")

    return _spend(args, work)


def cmd_record_price(args) -> int:
    """Free. Writes the portal-measured price of a model from its probe, so planning and the ledger stop using the 4x guess."""
    root = _root(args)
    ledger = budget.open_ledger(root)
    row = budget.record_price(root, ledger, args.model, args.portal_usd, args.note or "")
    print(f"{args.model}: ${row['usd_per_m']:.3f} per million tokens ({row['tokens']:,} probe tokens, portal ${row['portal_usd']:.3f}). "
          f"Planned at ${budget.price_planning(args.model):.3f}.")
    return 0


def cmd_teacher_label(args) -> int:
    from .looper_jobs import sample_readings

    if args.model not in budget.TEACHERS:
        raise SystemExit(f"--model must be one of {budget.TEACHERS}")

    async def work(cfg, service, formatter, ledger, root):
        return await sample_readings(cfg, service, formatter, ledger, sampler_name=f"base:{cfg.model_id}", items=_eligible_train(root), variant="speech",
                                     out_path=paths(root)["teachers"] / f"{cfg.model_slug}.jsonl", label=f"teacher/{cfg.model_slug}/labels")

    return _spend(args, work, check=lambda root: budget.require_price(root, args.model))


def cmd_smoke(args) -> int:
    from .looper_jobs import sample_readings, train_sft

    async def work(cfg, service, formatter, ledger, root):
        train = _eligible_train(root)[:64]
        rows = sft_rows("scorer", train, labels_for("scorer", train))
        await train_sft(cfg, service, formatter, ledger, arm="smoke", seed=0, rows=rows, root=root, max_steps=2)
        return await sample_readings(cfg, service, formatter, ledger, sampler_name=f"base:{cfg.model_id}", items=train[:20], variant="full",
                                     out_path=paths(root)["results"] / "smoke" / "sample.jsonl", label="sample/qwen3.5-4b/smoke")

    return _spend(args, work)


def cmd_train(args) -> int:
    from .looper_jobs import train_sft

    if args.arm not in ALL_ARMS:
        raise SystemExit(f"--arm must be one of {ALL_ARMS}")

    async def work(cfg, service, formatter, ledger, root):
        f = paths(root)["arms"] / f"{args.arm}.jsonl"
        if not f.exists():
            raise SystemExit(f"{f} not found: run build-arms first")
        return await train_sft(cfg, service, formatter, ledger, arm=args.arm, seed=args.seed, rows=read_jsonl(f), root=root)

    def check(root):
        f = paths(root)["arms"] / f"{args.arm}.jsonl"
        if not f.exists():
            raise SystemExit(f"{f} not found: run build-arms first")

    return _spend(args, work, check=check)


def _sampler_for(root: Path, arm: str, seed: int) -> str:
    from .looper_jobs import read_status

    st = read_status(paths(root)["runs"] / f"{arm}-s{seed}")
    if not (st.get("done") and st.get("weights_checkpoint")):
        raise SystemExit(f"{arm}-s{seed} has no trained adapter: run `train --arm {arm} --seed {seed}` first")
    return st["weights_checkpoint"]["name"]


def cmd_sample(args) -> int:
    from .looper_jobs import sample_readings
    from .workspace import load_set, require_open, set_group, variant_for

    async def work(cfg, service, formatter, ledger, root):
        name = _sampler_for(root, args.arm, args.seed)
        for s in set_group(args.sets):
            if s.endswith("_masked") and INPUT_VARIANT[args.arm] != "full":
                continue
            require_open(root, s)
            items = load_set(root, s)
            await sample_readings(cfg, service, formatter, ledger, sampler_name=name, items=items, variant=variant_for(s, INPUT_VARIANT[args.arm]),
                                  out_path=paths(root)["results"] / f"{args.arm}-s{args.seed}" / f"{s}.jsonl", label=f"sample/{cfg.model_slug}/{args.arm}-s{args.seed}/{s}")

    def check(root):
        for s in set_group(args.sets):
            require_open(root, s)
        _sampler_for(root, args.arm, args.seed)

    return _spend(args, work, check=check)


def cmd_baseline_prompted(args) -> int:
    from .looper_jobs import sample_readings
    from .plan import BASELINE_SETS
    from .workspace import load_set, require_open

    async def work(cfg, service, formatter, ledger, root):
        for s in ("gold_dev",) + BASELINE_SETS:
            require_open(root, s)
            await sample_readings(cfg, service, formatter, ledger, sampler_name=f"base:{cfg.model_id}", items=load_set(root, s), variant="full",
                                  out_path=paths(root)["results"] / f"base-{cfg.model_slug}" / f"{s}.jsonl", label=f"sample/{cfg.model_slug}/base/{s}")

    def check(root):
        for s in ("gold_dev",) + BASELINE_SETS:
            require_open(root, s)
        budget.require_price(root, args.model)

    return _spend(args, work, check=check)


def cmd_haiku_run(args) -> int:
    from . import haiku
    from .workspace import require_open

    root = _root(args)
    for s in ("gold_test", "paraphrase", "pilot", "tau2", "audit100"):
        require_open(root, s)
    reqs = haiku.build_requests(_haiku_sets(root))
    est = haiku.estimate(reqs, args.price_in, args.price_out)
    print(haiku.estimate_text(est))
    if not args.go:
        print("\nNot sent. Add --go to send (hard cap $%.0f)." % budget.API_CAP_USD)
        return 0
    ledger = budget.ApiLedger(root / "api_usage.json")
    out = haiku.run(reqs, root / "results" / "haiku" / "all.jsonl", ledger, price_in=args.price_in, price_out=args.price_out)
    # split into per-set files for the report
    by_set: dict[str, list[dict]] = {}
    for row in read_jsonl(root / "results" / "haiku" / "all.jsonl"):
        by_set.setdefault(row["set"], []).append({"id": row["id"], "raw": row["raw"], "reading": row["reading"]})  # the stored set: a gold call is also an audit anchor
    for s, rows in by_set.items():
        write_jsonl(root / "results" / "haiku" / f"{s}.jsonl", rows)
    print(json.dumps(out, indent=1))
    return 0


def cmd_dry_run(args) -> int:
    from .dry_run import main as dry

    return dry(Path(args.out).expanduser() if args.out else None)


# ------------------------------------------------------------------------------------------------ parser


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="overhear_reader", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", help="the study's working folder (default ~/overhear-reader)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add(name, fn, **kw):
        p = sub.add_parser(name, **kw)
        p.set_defaults(fn=fn)
        return p

    p = add("build", cmd_build, help="build the gold set, packet, splits and out-of-distribution sets (free)")
    p.add_argument("--archive")
    p.add_argument("--no-engine", action="store_true", help="skip the engine speech detector signal (needs node)")
    p.add_argument("--relock", action="store_true", help="deliberately replace the committed manifests with this build (a deviation: commit and explain it)")
    p = add("verify-splits", cmd_verify_splits, help="recompute the splits and compare with the committed manifest (free)")
    p.add_argument("--archive")
    p = add("panel-check", cmd_panel_check, help="check one label file's format (free)")
    p.add_argument("file")
    p.add_argument("--ids")
    p = add("panel-merge", cmd_panel_merge, help="check and merge the label files, compute panel agreement (free)")
    p.add_argument("--packet", required=True, help="the gold folder (holds packet/ and key.jsonl)")
    p.add_argument("--labels", required=True, help="folder of returned label files")
    p.add_argument("--allow-partial", action="store_true")
    p = add("plan", cmd_plan, help="print the cost table of every spend step (free)")
    p.add_argument("--write")
    p.add_argument("--price-in", type=float, default=1.0)
    p.add_argument("--price-out", type=float, default=5.0)
    add("build-arms", cmd_build_arms, help="build the SFT chats for the arms (free)")
    p = add("baselines", cmd_baselines, help="run the code baselines (regex, engine_speech, tfidf, majority, stored_scorer) on sets (free)")
    p.add_argument("--which", default="regex,engine_speech,tfidf,majority")
    p.add_argument("--sets", default="dev")
    p = add("report", cmd_report, help="assemble the evaluation report (free)")
    p.add_argument("--predictors", required=True)
    p.add_argument("--candidate")
    p.add_argument("--shuffled", help="predictor name of the shuffled-label control")
    p.add_argument("--masked", action="store_true", help="include the masked-input check (needs gold_test_masked sampled)")
    p.add_argument("--engine-rows", help="engine verdicts on the tau2 cases, from a reveal")
    p.add_argument("--out")
    p = add("reveal", cmd_reveal, help="open the sealed sets, once, after every arm is trained and the candidate is chosen (free)")
    p.add_argument("--candidate")
    p.add_argument("--reason")
    p = add("record-price", cmd_record_price, help="write a model's portal-measured price from its probe (free)")
    p.add_argument("--model", required=True, choices=sorted(budget.MODELS))
    p.add_argument("--portal-usd", type=float, required=True, help="how far the portal's balance fell across the probe")
    p.add_argument("--note")
    p = add("tau2-test-set", cmd_tau2_test_set, help="add the tau2 test conversations, only from the engine's own reveal output (free)")
    p.add_argument("--panel-report", required=True)
    p.add_argument("--engine-rows", required=True, help="the engine's verdicts from its own --reveal-test run")
    p = add("tau2-eval", cmd_tau2_eval, help="pipeline against engine alone from files (free)")
    p.add_argument("--panel-report", required=True)
    p.add_argument("--engine-rows", required=True)
    p.add_argument("--reader-rows", required=True)
    p = add("reconcile", cmd_reconcile, help="close open reservations after reading the portal's cumulative spend (free)")
    p.add_argument("--portal-usd", type=float, required=True)
    p.add_argument("--note")
    p = add("haiku-estimate", cmd_haiku_estimate, help="count tokens and price the Haiku run; sends nothing (free)")
    p.add_argument("--price-in", type=float, default=1.0)
    p.add_argument("--price-out", type=float, default=5.0)
    p = add("dry-run", cmd_dry_run, help="the whole pipeline on a synthetic archive with a fake Looper; no network, no spend (free)")
    p.add_argument("--out")
    add("check", cmd_check, help="open a Looper session and list checkpoints (free, read-only)")

    p = add("smoke", cmd_smoke, help="SPEND (Looper): 2 SFT steps and 20 sampled calls on 4B")
    p.add_argument("--dry", action="store_true")
    p = add("probe", cmd_probe, help="SPEND (Looper): calls on one model to read its real price from the portal (then `record-price`)")
    p.add_argument("--model", required=True, choices=sorted(budget.MODELS))
    p.add_argument("--calls", type=int, default=100, help="20 to 200 calls (default 100: the portal rounds to cents)")
    p.add_argument("--dry", action="store_true")
    p = add("teacher-label", cmd_teacher_label, help="SPEND (Looper): one teacher reads every training call")
    p.add_argument("--model", required=True)
    p.add_argument("--dry", action="store_true")
    p = add("train", cmd_train, help="SPEND (Looper): SFT one arm")
    p.add_argument("--arm", required=True)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--dry", action="store_true")
    p = add("sample", cmd_sample, help="SPEND (Looper): a trained arm reads a set of calls (dev | reveal | a set name)")
    p.add_argument("--arm", required=True)
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--sets", required=True)
    p.add_argument("--dry", action="store_true")
    p = add("baseline-prompted", cmd_baseline_prompted, help="SPEND (Looper): an untrained model prompted with the guide")
    p.add_argument("--model", required=True, choices=("qwen3.5-4b", "qwen3.5-9b"))
    p.add_argument("--dry", action="store_true")
    p = add("haiku-run", cmd_haiku_run, help="SPEND (Claude API, off by default): prints the estimate; sends only with --go")
    p.add_argument("--go", action="store_true")
    p.add_argument("--price-in", type=float, default=1.0)
    p.add_argument("--price-out", type=float, default=5.0)
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return int(args.fn(args) or 0)
