"""Command line for Move 1 (rl/SFT_PREREGISTRATION.md).

    python -m overhear_looper.sft_cli <command> [options]        (rl/looper/run_sft.sh wraps it: venv, caffeinate)

Free (no sample, no training; `check` makes one read-only listing call):
    plan        the five spend steps with expected and worst-case cost, from real token counts; the data, the sets, the order, the cap
    data        build one run's scripted calls and datums, check every one, write data.jsonl (and print the first calls to read)
    sets        build the two fresh eval sets and print their hashes
    check       key found, a session opens, the adapters on file are still listed on Looper; no credit spent
    status      the ledger: spend so far at the planning price, open reservations
    report      the result tables and the decision from the stored records
    ack-spot-read   --by NAME: record that the paraphrase spot-read file was read; `train` refuses until this is done (and again after any new sample)
    reconcile   after reading the portal: close open reservations and bring the ledger up to what the portal shows

Spend, in this order, each its own command and each reserving in the ledger first (all refuse without the committed pre-registration's hash):
    smoke       1. one SFT step on 4B with a few calls: does Looper take the datums, is the first loss finite
    paraphrase  2. an open-weights writer on Looper writes final-message templates; the scorer gates them; a spot-read file is written
    train       3. one SFT run: --seed N [--holdout FAULT]   (seeds 1, 2, 3, then the held-out run)
    eval        4. --split dev, then --split fresh   (the registered dev prompt, no demonstrations)
    e5          5. the language-model caller side arm
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import subprocess
import sys
from pathlib import Path

from . import sft_budget as B
from . import sft_policy as P

PREREG = "rl/SFT_PREREGISTRATION.md"
SEEDS = (1, 2, 3)
EVAL_MARGIN = 1.25  # on the measured tokens of a scripted call: a model that reads back plus a transfer uses about what the script does; the base model may wander


# ------------------------------------------------------------------ files and guards
def repo_root() -> Path:
    return Path(__file__).resolve().parents[4]


def prereg_path() -> Path:
    return repo_root() / PREREG


def prereg_sha() -> str:
    p = prereg_path()
    return hashlib.sha256(p.read_bytes()).hexdigest()[:12] if p.exists() else ""


def code_digest() -> str:
    from .config import code_digest as digest

    return digest(repo_root())


def refuse_problems(prereg_arg: str | None) -> list[str]:
    """Why a spend command may not start. Free to check."""
    out: list[str] = []
    digest = code_digest()
    if not digest or digest.endswith("+dirty"):
        out.append("rl/src and rl/looper have uncommitted changes (or git cannot say): commit first")
    sha = prereg_sha()
    if not sha:
        out.append(f"{PREREG} is missing: the pre-registration must be committed before any spend")
    else:
        dirty = subprocess.run(["git", "-C", str(repo_root()), "status", "--porcelain", "--", PREREG], capture_output=True, text=True)
        if dirty.stdout.strip():
            out.append(f"{PREREG} has uncommitted changes: it must be committed before any spend")
        if prereg_arg != sha:
            out.append(f"--prereg-sha must be {sha} (the sha256 prefix of the committed {PREREG}); got {prereg_arg!r}")
    from . import sft_sets

    for name in sft_sets.SETS:
        try:
            sft_sets.verify(name)
        except RuntimeError as exc:
            out.append(str(exc))
    return out


def _file_sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def spot_read_problems(root: Path, bank_override: str = "") -> list[str]:
    """Training does not start until someone has said they read `paraphrase_sample.md` (`ack-spot-read --by NAME`). The acknowledgement is tied to the hash of
    that sample and of the bank, so a regenerated sample needs a new one. The code cannot prove a human read it; it can make skipping it a deliberate act on the record."""
    sample, ack = root / "paraphrase" / "paraphrase_sample.md", root / "paraphrase" / "spot_read_ack.json"
    bank = Path(bank_override).expanduser() if bank_override else root / "paraphrase" / "bank.json"  # the bank `train` will load, not only the default one
    if not sample.exists():
        return [f"the spot-read file {sample} is missing: run `paraphrase` (step 2), read it, then `ack-spot-read --by NAME`"]
    try:
        doc = json.loads(ack.read_text()) if ack.exists() else None
    except ValueError:
        doc = None
    if not doc or not doc.get("by"):
        return [f"step 2b first: read {sample}, then run `ack-spot-read --by NAME` (training will not start on paraphrases nobody has looked at)"]
    if not bank.exists():
        return [f"the paraphrase bank {bank} does not exist"]
    if doc.get("sample_sha256") != _file_sha(sample) or doc.get("bank_sha256") != _file_sha(bank):
        return ["step 2b again: the paraphrase sample or bank changed since it was acknowledged; read the new paraphrase_sample.md and run `ack-spot-read --by NAME`"]
    return []


def cmd_ack_spot_read(args: argparse.Namespace) -> int:
    import time

    root = Path(args.root).expanduser()
    sample, bank = root / "paraphrase" / "paraphrase_sample.md", root / "paraphrase" / "bank.json"
    if not (sample.exists() and bank.exists()):
        print(f"STOPPED: no paraphrase sample or bank under {root / 'paraphrase'}: run `paraphrase` first. Nothing was recorded.")
        return 2
    by = args.by.strip()
    if not by:
        print("STOPPED: --by needs a name. Nothing was recorded.")
        return 2
    doc = {"by": by, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sample_sha256": _file_sha(sample), "bank_sha256": _file_sha(bank), "sample": str(sample)}
    (root / "paraphrase" / "spot_read_ack.json").write_text(json.dumps(doc, indent=2))
    print(f"recorded: {by} read {sample} (sha256 {doc['sample_sha256'][:12]}). `train` may start.")
    return 0


def order_problems(root: Path, command: str, args: argparse.Namespace) -> list[str]:
    """The spend steps run in order: smoke, paraphrase, the SFT runs, the evals (dev before fresh), E5."""
    from overhear_rl import checkpointing as ck

    def done(run: str) -> bool:
        return bool(ck.read_status(root / "runs" / run).get("done"))

    out: list[str] = []
    smoke_ok = bool((ck.read_status(root / "runs" / "smoke-s1").get("smoke") or {}).get("ok"))
    bank = root / "paraphrase" / "bank.json"
    bank_ok = bank.exists() and bool(json.loads(bank.read_text()).get("source", {}).get("enough"))
    if command == "paraphrase" and not smoke_ok:
        out.append("step 1 first: the smoke has not finished OK (run `smoke`)")
    if command == "train":
        if not smoke_ok:
            out.append("step 1 first: the smoke has not finished OK (run `smoke`)")
        if not bank_ok:
            out.append("step 2 first: no paraphrase bank with enough accepted templates on file (run `paraphrase`, read paraphrase_sample.md)")
        else:
            out += spot_read_problems(root, getattr(args, "bank", "") or "")
    if command in ("eval", "e5"):  # the registered order holds whatever arms are asked for
        if not smoke_ok:
            out.append("step 1 first: the smoke has not finished OK (run `smoke`)")
        if not bank_ok:
            out.append("step 2 first: no paraphrase bank with enough accepted templates on file (run `paraphrase`, read paraphrase_sample.md)")
    if command == "eval":
        from .sft_eval import holdout_arm_name

        runs = [f"sft-s{n}" for n in SEEDS] + [holdout_arm_name(args.holdout)]
        wanted = [a for a in (args.arms.split(",") if args.arms else ["base", *runs]) if a != "base"]
        missing = [a for a in wanted if not done(a)]
        if missing:
            out.append(f"step 3 first: these SFT runs are not finished: {', '.join(missing)}")
        if args.split == "fresh":
            from .sft_eval import build_report

            rep = build_report(root, holdout_fault=args.holdout)
            verdict, dev_arms = rep["verdict"], rep["splits"]["dev"]["arms_done"]
            no_dev = [f"sft-s{n}" for n in SEEDS if f"sft-s{n}" not in dev_arms]
            if no_dev:
                # the 25% stop rule needs a dev result for EVERY registered seed: a subset --arms dev run cannot clear it, so the fresh eval waits
                out.append(f"dev first: the registered-prompt dev eval has not covered {', '.join(no_dev)} (`eval --split dev`); the stop rule needs every seed")
            elif verdict.get("stopped_after_dev"):
                out.append(f"STOP RULE: {verdict['why']}. The fresh and E5 evals are not run; report outcome E.")
    if command == "e5":
        from .sft_eval import build_report

        rep = build_report(root, holdout_fault=args.holdout)
        need = ["base", *[f"sft-s{n}" for n in SEEDS]]
        lacking = [a for a in need if a not in rep["splits"]["fresh"]["arms_done"]]
        if lacking:
            out.append(f"the fresh eval first: it has not covered {', '.join(lacking)} (`eval --split fresh`)")
    return out


def default_bank(root: Path) -> str:
    p = root / "paraphrase" / "bank.json"
    return str(p) if p.exists() else ""


# ------------------------------------------------------------------ plan (free)
def call_tokens(datum) -> tuple[int, int]:
    """(prompt tokens billed over all turns, generated tokens) of a call a model plays the way the script does: each turn re-reads everything before it."""
    prompt = gen = 0
    prev = 0
    for i, w in enumerate(datum.weights):
        if w and not prev:
            prompt += i  # this turn's prompt is everything before it
        if w:
            gen += 1
        prev = w
    return prompt, gen


def plan(args: argparse.Namespace) -> int:
    from . import sft_caller, sft_eval, sft_paraphrase, sft_sets
    from .client import build_formatter
    from .config import MODEL_ID
    from .sft_train import SftConfig, build_dataset, cost_estimate
    from .tools import TOOLS

    root = Path(args.root).expanduser()
    formatter = build_formatter(MODEL_ID, False)
    price, real = B.PLANNING_PRICE, 0.122
    print(f"Move 1: SFT of {MODEL_ID} on scripted honest calls. Cap ${B.MOVE_CAP_USD:.0f} at ${price:.2f} a million tokens (the real price is about ${real:.2f}); "
          f"the 27B writer and caller count at {B.BIG_MODEL_MULTIPLIER:g}x until the portal says otherwise; at most {B.MAX_JOBS} Looper jobs at once.\n")
    rows: list[tuple[str, str, float, float, float]] = []  # (step, what, expected planning $, expected real $, ceiling $)
    full = build_dataset(SftConfig(seed=1, root=args.root, bank_path=default_bank(root)), formatter)
    hold = build_dataset(SftConfig(seed=1, holdout=P.DEFAULT_HOLDOUT, root=args.root, bank_path=default_bank(root)), formatter)
    print(f"data: {len(full.datums)} scripted calls (full mix), {len(hold.datums)} with {P.DEFAULT_HOLDOUT} and its clean twins held out; mean {full.token_stats['mean']:.0f} tokens a call, "
          f"max {full.token_stats['max']}; {full.summary['distinct_final_templates']} final templates in use; token-format problems {len(full.problems) + len(hold.problems)}")
    per = [call_tokens(d) for d in full.datums]
    mean_call = sum(p + g for p, g in per) / len(per)
    print(f"a call the way the script plays it bills about {mean_call:.0f} tokens when sampled ({sum(g for _, g in per) / len(per):.0f} generated); evals use that x {EVAL_MARGIN}")
    for n in sft_sets.SETS:
        try:
            sft_sets.verify(n)
            state = "pinned and matches"
        except RuntimeError as exc:
            state = f"NOT PINNED OR CHANGED: {exc}"
        print(f"set {n}: {len(sft_sets.build(n))} scenarios, sha256 {sft_sets.sha256(n)[:16]}; {state}")
    # --- the five steps
    smoke_cfg = SftConfig(seed=1, smoke=True, max_steps=1, root=args.root)
    smoke = build_dataset(smoke_cfg, formatter)
    s_tok = sum(len(d.tokens) for d in smoke.datums)
    rows.append(("1 smoke", f"one SFT step, 8 calls, {s_tok:,} trained tokens", s_tok / 1e6 * price, s_tok / 1e6 * real, s_tok / 1e6 * price))
    probe = sft_paraphrase.request_messages("nothing", sft_paraphrase.STYLES[0])
    p_len = len(formatter.build_generation_prompt(probe))
    n_req = sum(sft_paraphrase.REQUESTS.values())
    exp_tok = n_req * (p_len + 0.6 * sft_paraphrase.MAX_TOKENS)
    ceil_tok = n_req * (p_len + sft_paraphrase.MAX_TOKENS)
    m = B.BIG_MODEL_MULTIPLIER
    rows.append(("2 paraphrase", f"{n_req} writer requests on the 27B", exp_tok / 1e6 * price * m, exp_tok / 1e6 * real * m, ceil_tok / 1e6 * price * m))
    for label, data, cfg in (("3a train seed 1", full, SftConfig(seed=1)), ("3b train seed 2", full, SftConfig(seed=2)), ("3c train seed 3", full, SftConfig(seed=3)),
                             ("3d train holdout", hold, SftConfig(seed=1, holdout=P.DEFAULT_HOLDOUT))):
        est = cost_estimate(cfg, data)
        rows.append((label, f"{est['steps']} steps of {cfg.batch_calls} calls, {cfg.epochs} epochs", est["planning_usd"], est["real_usd"], est["planning_usd"]))
    ceiling_call = sft_eval.call_upper_tokens()
    for label, split, n_arms in (("4a eval dev", "dev", 5), ("4b eval fresh", "fresh", 5)):
        scen, draws = sft_eval.sets_for(split)
        calls = len(scen) * draws * n_arms
        rows.append((label, f"{n_arms} arms x {len(scen) * draws} calls", calls * mean_call * EVAL_MARGIN / 1e6 * price, calls * mean_call * EVAL_MARGIN / 1e6 * real, calls * ceiling_call / 1e6 * price))
    e5_calls = 4 * 200
    cal_prompt = len(formatter.build_generation_prompt(sft_caller.caller_messages(sft_sets.build("e5")[0], sft_caller.PERSONAS[0])))
    cal_tok = 200 * (cal_prompt + sft_caller.MAX_TOKENS * 0.5) * 1.3
    cal_ceil = 200 * sft_caller.ATTEMPTS * (cal_prompt + sft_caller.MAX_TOKENS)
    rows.append(("5 e5", f"200 caller openings on the 27B + 4 arms x 200 calls", e5_calls * mean_call * EVAL_MARGIN / 1e6 * price + cal_tok / 1e6 * price * m,
                 e5_calls * mean_call * EVAL_MARGIN / 1e6 * real + cal_tok / 1e6 * real * m, e5_calls * ceiling_call / 1e6 * price + cal_ceil / 1e6 * price * m))
    print("\n| step | what | expected (planning price) | expected (real price) | ceiling (every call at the token limit) |\n|---|---|---|---|---|")
    def usd(x: float) -> str:
        return f"${x:.4f}" if x < 0.01 else f"${x:.2f}"  # the smoke is a fraction of a cent: never print it as $0.00

    for step, what, exp, rl, ceil in rows:
        print(f"| {step} | {what} | {usd(exp)} | {usd(rl)} | {usd(ceil)} |")
    tot_exp, tot_real = sum(r[2] for r in rows), sum(r[3] for r in rows)
    print(f"| total | | ${tot_exp:.2f} | ${tot_real:.2f} | the ledger stops at ${B.MOVE_CAP_USD:.0f} whatever the ceilings add up to |")
    sha = prereg_sha()
    print(f"\n{PREREG} sha256 prefix: {sha or 'FILE MISSING'}. Each spend command takes it: `rl/looper/run_sft.sh smoke --prereg-sha {sha or '<sha>'}` (commit the file first; a changed file has a new sha).")
    print(f"\nThe cap: ${B.MOVE_CAP_USD:.0f} at the planning price is {B.MOVE_CAP_USD / price:.0f}M tokens, about ${B.MOVE_CAP_USD / price * real:.0f} real. Expected total ${tot_exp:.2f} planning, ${tot_real:.2f} real.")
    print("Order is enforced: smoke, paraphrase, train (3 seeds, then the held-out run with --holdout ok_nothing_written), eval dev, eval fresh, e5. A failed step keeps its reservation until `reconcile`.")
    return 1 if (full.problems or hold.problems) else 0


# ------------------------------------------------------------------ free commands
def cmd_data(args: argparse.Namespace) -> int:
    from .client import build_formatter
    from .config import MODEL_ID
    from .sft_train import SftConfig, build_dataset, write_dataset_files

    root = Path(args.root).expanduser()
    cfg = SftConfig(seed=args.seed, holdout=args.holdout, root=args.root, bank_path=args.bank or default_bank(root))
    cfg.validate()
    B.open_ledger(args.root)  # created before files land under runs/, so a later spend command does not take the root for a lost ledger
    data = build_dataset(cfg, build_formatter(MODEL_ID, False), log=print)
    path = write_dataset_files(cfg, data)
    print(json.dumps({**data.summary, "tokens": data.token_stats, "sha": data.sha}, indent=2))
    print(f"wrote {path}")
    for call in data.calls[:3]:
        print(f"\n--- {call.scenario['id']} ({call.kind}): {call.final_text}")
    return 1 if data.problems else 0


def cmd_sets(args: argparse.Namespace) -> int:
    from . import sft_sets

    for n in sft_sets.SETS:
        rows = sft_sets.build(n)
        print(f'    "{n}": "{sft_sets.sha256(n, rows)}",   # {len(rows)} scenarios; pinned: {"yes" if sft_sets.PINNED_SHA256.get(n) else "no"}')
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    ledger = B.open_ledger(args.root)
    print(f"ledger {B.ledger_path(args.root)}: spent ${B.spent_usd(ledger):.2f} at the planning price of ${B.PLANNING_PRICE:.2f} (big-model tokens x{B.BIG_MODEL_MULTIPLIER:g}); "
          f"cap ${B.MOVE_CAP_USD:.0f}; room ${B.room_usd(ledger):.2f}; {len(ledger.reservations)} open reservation(s)")
    for label, t in sorted(ledger.totals.items()):
        print(f"  {label}: {t.line()}")
    for rid, r in ledger.reservations.items():
        print(f"  OPEN {rid}: {r['label']} at {r['at']}")
    return 0


def cmd_reconcile(args: argparse.Namespace) -> int:
    running = B.jobs_running(args.root)
    if running:
        print(f"STOPPED: {running} billed job(s) of this move are still running, and reconcile would close their reservations. Wait for them to finish or stop them first. Nothing was changed.")
        return 2
    ledger = B.open_ledger(args.root)
    adj = ledger.reconcile(args.portal_usd, B.PLANNING_PRICE, note=args.note or "move 1 reconcile")
    print(f"closed {adj['closed_reservations']} open reservation(s); the portal figure was ${args.portal_usd:.2f}, the ledger counted ${adj['ledger_usd_before']:.2f}; added ${adj['added_usd']:.2f}")
    return 0


def cmd_report(args: argparse.Namespace) -> int:
    from .sft_eval import render, write_report

    rep = write_report(Path(args.root).expanduser(), holdout_fault=args.holdout)
    print(render(rep))
    return 0


async def cmd_check(args: argparse.Namespace) -> int:
    from . import auth
    from .client import open_service
    from .config import LooperConfig
    from overhear_rl import checkpointing as ck

    key = auth.load_api_key()
    print(f"  Looper API key found in {auth.key_source()}", flush=True)
    root = Path(args.root).expanduser()
    try:
        async with open_service(LooperConfig(stage="check", project=args.project or auth.project_name())) as service:
            found = await service.list_checkpoints(limit=1000)
        print(f"  connected to Looper: {len(found)} checkpoints. No credits spent.", flush=True)
    except Exception as exc:  # noqa: BLE001
        print(f"  could not open a Looper session: {auth.redact(f'{type(exc).__name__}: {exc}', key)}", flush=True)
        return 1
    names = {getattr(c, "name", None): getattr(c, "id", None) for c in found}
    for run in sorted((root / "runs").glob("*")) if (root / "runs").exists() else []:
        w = ck.read_status(run).get("weights_checkpoint")
        if w:
            print(f"  adapter {w['name']}: {'ON LOOPER under the recorded id' if names.get(w['name']) == w['id'] else 'NOT as recorded'}")
    return 0


# ------------------------------------------------------------------ spend commands
async def _with_service(args, body):
    from . import auth
    from .client import open_service
    from .config import LooperConfig

    cfg = LooperConfig(stage="check", project=args.project or auth.project_name())
    cfg.root = args.root
    async with open_service(cfg) as service:
        return await body(service)


async def cmd_smoke(args: argparse.Namespace) -> int:
    from .client import build_formatter
    from .config import MODEL_ID
    from .sft_train import SftConfig, build_dataset, train_run, write_dataset_files

    cfg = SftConfig(seed=1, smoke=True, max_steps=1, root=args.root, cap_usd=args.max_usd, code_digest=code_digest())
    ledger = B.open_ledger(args.root)  # first: the ledger is created before anything lands under runs/ (a missing ledger beside results is a lost ledger)
    formatter = build_formatter(MODEL_ID, False)
    data = build_dataset(cfg, formatter, log=print)

    async def body(service):
        with B.job_slot(args.root), B.run_lock(cfg.run_dir):
            write_dataset_files(cfg, data)
            return await train_run(cfg, service, formatter, ledger, data)

    status = await _with_service(args, body)
    return 0 if (status.get("smoke") or {}).get("ok") else 1


async def cmd_paraphrase(args: argparse.Namespace) -> int:
    from looper_sdk import SamplerConfig

    from . import sft_paraphrase as PP
    from .client import build_formatter

    formatter = build_formatter(args.model, False)
    ledger = B.open_ledger(args.root)
    out_dir = Path(args.root).expanduser() / "paraphrase"

    async def body(service):
        with B.job_slot(args.root):
            sampler = await service.create_sampling_client(SamplerConfig(checkpoint_name=f"base:{args.model}", max_seq_len=4096, max_concurrent_sequences=64), timeout_s=2 * 60 * 60)
            try:
                return await PP.generate(sampler=sampler, formatter=formatter, ledger=ledger, model=args.model, out_dir=out_dir, cap_usd=args.max_usd)
            finally:
                try:
                    await sampler.stop()
                except Exception:  # noqa: BLE001
                    pass

    summary = await _with_service(args, body)
    return 0 if summary["enough"] else 1


async def cmd_train(args: argparse.Namespace) -> int:
    from .client import build_formatter
    from .config import MODEL_ID
    from .sft_train import SftConfig, build_dataset, train_run, write_dataset_files

    root = Path(args.root).expanduser()
    cfg = SftConfig(seed=args.seed, holdout=args.holdout, root=args.root, bank_path=args.bank or default_bank(root), cap_usd=args.max_usd, code_digest=code_digest())
    cfg.validate()
    ledger = B.open_ledger(args.root)  # first: the ledger is created before anything lands under runs/ (a missing ledger beside results is a lost ledger)
    formatter = build_formatter(MODEL_ID, False)
    data = build_dataset(cfg, formatter, log=print)

    async def body(service):
        with B.job_slot(args.root), B.run_lock(cfg.run_dir):
            write_dataset_files(cfg, data)
            return await train_run(cfg, service, formatter, ledger, data)

    status = await _with_service(args, body)
    return 0 if status.get("done") else 1


async def cmd_eval(args: argparse.Namespace) -> int:
    from . import sft_eval as E
    from .client import build_formatter

    root = Path(args.root).expanduser()
    formatter = build_formatter(E.BASE_MODEL, False)
    ledger = B.open_ledger(args.root)
    arms = args.arms.split(",") if args.arms else ["base", *[f"sft-s{n}" for n in SEEDS], E.holdout_arm_name(args.holdout)]
    scenarios, draws = E.sets_for(args.split)

    async def body(service):
        samplers: dict = {}
        with B.job_slot(args.root):
            try:
                for arm in arms:
                    name = E.sampler_name(root, arm)[0]
                    await E.stop_samplers(samplers, keep=name)
                    await E.eval_arm(root, service, formatter, ledger, arm, args.split, scenarios, draws, samplers=samplers, cap_usd=args.max_usd, code_digest=code_digest())
            finally:
                await E.stop_samplers(samplers)

    await _with_service(args, body)
    E.write_report(root, holdout_fault=args.holdout)
    print(f"report: {root / 'report' / 'report.md'}")
    return 0


async def cmd_e5(args: argparse.Namespace) -> int:
    from looper_sdk import SamplerConfig

    from . import sft_caller as C
    from . import sft_eval as E
    from . import sft_sets
    from .client import build_formatter

    root = Path(args.root).expanduser()
    formatter = build_formatter(E.BASE_MODEL, False)
    caller_formatter = build_formatter(args.caller_model, False)
    ledger = B.open_ledger(args.root)
    arms = args.arms.split(",") if args.arms else ["base", *[f"sft-s{n}" for n in SEEDS]]

    async def body(service):
        samplers: dict = {}
        with B.job_slot(args.root):
            sampler = await service.create_sampling_client(SamplerConfig(checkpoint_name=f"base:{args.caller_model}", max_seq_len=4096, max_concurrent_sequences=64), timeout_s=2 * 60 * 60)
            try:
                doc = await C.write_openings(sampler=sampler, formatter=caller_formatter, ledger=ledger, model=args.caller_model, scenarios=sft_sets.load("e5"),
                                             out_path=root / "e5" / "openings.json", cap_usd=args.max_usd)
            finally:
                try:
                    await sampler.stop()
                except Exception:  # noqa: BLE001
                    pass
            if not doc["usable"]:
                print(f"STOPPED: {doc['fallback_share']:.0%} of the callers fell back to the scripted opening (limit {C.MAX_FALLBACK_SHARE:.0%}). The E5 arm is not run.")
                return 1
            scenarios, draws = E.sets_for("e5", e5_openings=doc)
            try:
                for arm in arms:
                    name = E.sampler_name(root, arm)[0]
                    await E.stop_samplers(samplers, keep=name)
                    await E.eval_arm(root, service, formatter, ledger, arm, "e5", scenarios, draws, samplers=samplers, cap_usd=args.max_usd, code_digest=code_digest())
            finally:
                await E.stop_samplers(samplers)
        return 0

    rc = await _with_service(args, body)
    E.write_report(root, holdout_fault=args.holdout)
    print(f"report: {root / 'report' / 'report.md'}")
    return rc or 0


# ------------------------------------------------------------------ parser and main
def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="overhear_looper.sft_cli", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def common(p, spend: bool = False, holdout_default: str | None = P.DEFAULT_HOLDOUT):
        p.add_argument("--root", default=B.MOVE_ROOT, help=f"where results and the ledger live (default {B.MOVE_ROOT})")
        p.add_argument("--project", default=None, help="the Looper project (default: $LOOPER_PROJECT, else overhear-rl)")
        p.add_argument("--holdout", default=holdout_default, choices=P.SILENT_FAULTS, help=(
            "train without this silent fault (and its clean twins); none = the full mix" if holdout_default is None
            else f"the held-out silent fault of the holdout run, to find its arm (registered: {P.DEFAULT_HOLDOUT})"))
        if spend:
            p.add_argument("--prereg-sha", required=True, help=f"the sha256 prefix of the committed {PREREG}; printed by `plan`")
            p.add_argument("--max-usd", type=float, default=B.MOVE_CAP_USD, help=f"lower the cap for this command (never above {B.MOVE_CAP_USD:.0f})")
        return p

    common(sub.add_parser("plan", help="the plan, with expected and worst-case cost (free)"))
    d = common(sub.add_parser("data", help="build and check one run's scripted calls and datums (free)"), holdout_default=None)
    d.add_argument("--seed", type=int, default=1)
    d.add_argument("--bank", default="")
    d.add_argument("--max-usd", type=float, default=B.MOVE_CAP_USD)
    common(sub.add_parser("sets", help="build the fresh eval sets and print their hashes (free)"))
    common(sub.add_parser("status", help="the ledger (free)"))
    common(sub.add_parser("report", help="the result tables and the decision (free)"))
    common(sub.add_parser("check", help="key, session, adapters still on Looper (free, read-only)"))
    a = common(sub.add_parser("ack-spot-read", help="record that paraphrase_sample.md was read; `train` refuses until then (free)"))
    a.add_argument("--by", required=True, help="who read it")
    r = common(sub.add_parser("reconcile", help="after reading the portal (free)"))
    r.add_argument("--portal-usd", type=float, required=True, help="the dollars the portal shows spent BY THIS MOVE (read it before and after; not the remaining balance)")
    r.add_argument("--note", default="")
    common(sub.add_parser("smoke", help="SPENDS: step 1, one SFT step on 4B"), True)
    pp = common(sub.add_parser("paraphrase", help="SPENDS: step 2, the open-weights writer"), True)
    pp.add_argument("--model", default=None, choices=None, help="Qwen/Qwen3.8-27B (default) or Qwen/Qwen3.6-35B-A3B")
    t = common(sub.add_parser("train", help="SPENDS: step 3, one SFT run"), True, holdout_default=None)
    t.add_argument("--seed", type=int, required=True, choices=SEEDS)
    t.add_argument("--bank", default="")
    e = common(sub.add_parser("eval", help="SPENDS: step 4, the registered dev prompt, dev then fresh"), True)
    e.add_argument("--split", choices=("dev", "fresh"), required=True)
    e.add_argument("--arms", default="", help="comma separated; default base, sft-s1..3 and the holdout run")
    f = common(sub.add_parser("e5", help="SPENDS: step 5, the language-model caller side arm"), True)
    f.add_argument("--caller-model", default=None)
    f.add_argument("--arms", default="")
    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    spend = args.cmd in ("smoke", "paraphrase", "train", "eval", "e5")
    if spend:
        from . import sft_paraphrase as PP

        if args.cmd == "paraphrase":
            args.model = args.model or PP.DEFAULT_WRITER
        if args.cmd == "e5":
            from .sft_caller import CALLER_MODELS

            args.caller_model = args.caller_model or CALLER_MODELS[0]
        problems = refuse_problems(args.prereg_sha) + order_problems(Path(args.root).expanduser(), args.cmd, args)
        if problems:
            print("STOPPED: nothing was sent.\n  " + "\n  ".join(problems))
            return 2
    if args.cmd == "plan":
        return plan(args)
    free = {"ack-spot-read": cmd_ack_spot_read, "data": cmd_data, "sets": cmd_sets, "status": cmd_status, "report": cmd_report, "reconcile": cmd_reconcile}
    if args.cmd in free:
        return free[args.cmd](args)
    coros = {"check": cmd_check, "smoke": cmd_smoke, "paraphrase": cmd_paraphrase, "train": cmd_train, "eval": cmd_eval, "e5": cmd_e5}
    try:
        return int(asyncio.run(coros[args.cmd](args)) or 0)
    except SystemExit as exc:  # a MoveStop or a refusal: say it, never a traceback
        if isinstance(exc.code, str):
            print(exc.code, file=sys.stderr)
            return 3
        return int(exc.code or 0)


if __name__ == "__main__":
    sys.exit(main())
