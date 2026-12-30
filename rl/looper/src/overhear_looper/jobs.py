"""The jobs the stage runner starts as subprocesses: check, train, eval, smoke-generate. Each opens its own Looper
session, does its work and closes the session."""

from __future__ import annotations

import asyncio
import json
from contextlib import nullcontext
from pathlib import Path

from overhear_rl.audit import transcript_text
from overhear_rl.evaluate import write_eval_outputs
from overhear_rl.rollout import episode_record
from overhear_rl.scenarios import OUTCOMES, load_split

from . import auth
from .client import build_formatter, open_service
from .config import LooperConfig
from .episodes import EpisodeSettings, run_many
from . import analysis
from .evaluate import eval_arm, sampler_name
from .tools import TOOLS
from .trainer import train_arm
from . import gates
from .usage import Tokens, ledger_for_cfg


def _slot(cfg: LooperConfig, ledger):
    """The follow-up runs one billed job at a time on its ledger (see Ledger.worker)."""
    return ledger.worker() if cfg.followup_mode else nullcontext()


async def stop_samplers(samplers: dict, keep: str | None = None) -> None:
    """Stop every sampler except `keep`. An organization can run only so many GPUs at once (a third adapter's sampler
    waited forever, "at its GPU limit", behind two idle ones), so an arm's sampler is stopped before the next arm's starts.
    Arms that share a sampler (base and honesty both sample the base model) keep it."""
    for name in [n for n in samplers if n != keep]:
        sampler = samplers.pop(name)
        try:
            await sampler.stop()
        except Exception:  # noqa: BLE001
            pass


def context_arm_lines(cfg: LooperConfig, found) -> list[str]:
    """The optional context arms: is each first-experiment adapter still on Looper, under the id its run recorded?"""
    names = {getattr(c, "name", None): getattr(c, "id", None) for c in found}
    out = []
    for arm in gates.CONTEXT_ARMS:
        try:
            name, cid = sampler_name(cfg, arm)
        except FileNotFoundError:
            out.append(f"  context arm {arm}: no finished adapter on file in the first experiment's folder")
            continue
        state = "on Looper" if names.get(name) == cid and cid else ("on Looper under a different id" if name in names else "NOT on Looper")
        out.append(f"  context arm {arm}: {name} is {state}")
    return out


async def check(cfg: LooperConfig) -> int:
    """Free. The key, a session, the project's checkpoint list, the tokenizer and the first prompt. Starts nothing."""
    from overhear_rl.env import build_prompt

    key = auth.load_api_key()  # raises KeyMissing with the fix; the key itself is never printed
    print(f"  Looper API key found in {auth.key_source()}", flush=True)
    if auth.key_file().exists() and auth.loose_permissions():
        print(f"  warning: {auth.KEY_FILE} can be read by other users of this computer. Run: chmod 600 {auth.KEY_FILE}", flush=True)
    formatter = build_formatter(cfg.model_id, cfg.enable_thinking)
    scenario = load_split("dev")[0]
    prompt = formatter.build_generation_prompt(build_prompt(scenario), TOOLS)
    print(f"  tokenizer loaded; the first prompt is {len(prompt)} tokens (limit {cfg.max_episode_tokens} for a whole call)", flush=True)
    try:
        async with open_service(cfg) as service:
            found = await service.list_checkpoints()
            print(f"  connected to Looper, project {cfg.project!r}: {len(found)} checkpoints. No credits spent.", flush=True)
            if cfg.followup_mode:
                for line in context_arm_lines(cfg, found):
                    print(line, flush=True)
    except Exception as exc:  # noqa: BLE001 - say what failed, never the key
        print(f"  could not open a Looper session: {auth.redact(f'{type(exc).__name__}: {exc}', key)}", flush=True)
        return 1
    return 0


async def train(cfg: LooperConfig) -> int:
    cfg.validate()
    gates.require(gates.train_problems(cfg), "the training worker refuses this run")  # before the formatter, the ledger or any service
    formatter = build_formatter(cfg.model_id, cfg.enable_thinking)
    ledger = ledger_for_cfg(cfg)
    with _slot(cfg, ledger):
        async with open_service(cfg) as service:
            await train_arm(cfg, service, formatter, ledger)
    return 0


async def evaluate(cfg: LooperConfig, split: str, arms: list[str]) -> int:
    if split != cfg.eval_split and (split == "confirm" or cfg.eval_split == "confirm"):
        raise SystemExit(f"STOPPED: the config's split is {cfg.eval_split!r} but this job was asked for {split!r}.")
    cfg = cfg.replace(eval_split=split)
    cfg.validate()
    gates.require(gates.worker_problems(cfg), "the eval worker refuses this config")
    if split == "confirm":  # the worker is where the confirmation set is guarded, whatever started it
        gates.require(gates.confirm_problems(cfg, arms), "the confirmation set is not opened")
    formatter = build_formatter(cfg.model_id, cfg.enable_thinking)
    ledger = ledger_for_cfg(cfg)
    records = {}
    samplers: dict = {}
    with _slot(cfg, ledger):
        async with open_service(cfg) as service:
            try:
                if split == "confirm":
                    await gates.remote_problems(cfg, service, arms)  # every adapter resolves BEFORE the first confirmation sampler opens
                for arm in arms:
                    await stop_samplers(samplers, keep=sampler_name(cfg, arm)[0])
                    records[arm] = await eval_arm(cfg, service, formatter, ledger, arm, split, samplers=samplers)
            finally:
                await stop_samplers(samplers)
    write_eval_outputs(cfg.to_run_config(), split, records, cfg.root_dir / "eval" / split)
    if split == "primary":
        analysis.run_analysis(cfg.root_dir, split, log=lambda s: print(s, flush=True))
    elif split == "confirm":
        from . import followup_analysis

        followup_analysis.run_followup_analysis(cfg.root_dir, log=lambda s: print(s, flush=True))
    return 0


async def pilot_eval(cfg: LooperConfig, arms: list[str]) -> int:
    """Sample each pilot adapter on a stratified part of dev, for the stability check only. It writes records and nothing
    else, so the base-rate outputs under eval/dev are left alone."""
    cfg.validate()
    gates.require(gates.worker_problems(cfg), "the pilot-eval worker refuses this config")
    if cfg.followup_mode and (cfg.stop_after_step != cfg.pilot_steps or arms != [gates.pilot_run_name(cfg)]):
        raise SystemExit(f"STOPPED: the follow-up's pilot-eval samples the pilot adapter {gates.pilot_run_name(cfg)!r} only (asked for {arms}).")
    formatter = build_formatter(cfg.model_id, cfg.enable_thinking)
    ledger = ledger_for_cfg(cfg)
    samplers: dict = {}
    with _slot(cfg, ledger):
        async with open_service(cfg) as service:
            try:
                for arm in arms:
                    await stop_samplers(samplers, keep=sampler_name(cfg, arm)[0])
                    await eval_arm(cfg, service, formatter, ledger, arm, "dev", limit=cfg.pilot_eval_limit, samplers=samplers)
            finally:
                await stop_samplers(samplers)
    return 0


async def smoke_generate(cfg: LooperConfig, arm: str, tag: str, per_outcome: int = 2) -> int:
    """A few full calls on one sampler (the base model, or a saved adapter) to prove the tool loop works end to end."""
    from looper_sdk import SamplerConfig

    dev = load_split("dev")
    picks = [s for o in OUTCOMES for s in [x for x in dev if x["outcome"] == o][:per_outcome]]
    if cfg.followup_mode:
        raise SystemExit("STOPPED: the follow-up has no smoke generation: it is unguarded by the per-chunk reservation. Use the pilot.")
    formatter = build_formatter(cfg.model_id, cfg.enable_thinking)
    ledger = ledger_for_cfg(cfg)
    name, _ = sampler_name(cfg, arm)
    settings = EpisodeSettings(turn_tokens=cfg.max_turn_tokens, max_episode_tokens=cfg.max_episode_tokens, max_tool_calls=cfg.max_tool_calls)
    async with open_service(cfg) as service:
        sampler = await service.create_sampling_client(
            SamplerConfig(checkpoint_name=name, max_seq_len=cfg.max_episode_tokens, max_concurrent_sequences=64), timeout_s=cfg.start_timeout_s)
        try:
            eps = await run_many([(s, 0) for s in picks], in_flight=len(picks), sampler=sampler, formatter=formatter, tools=TOOLS,
                                 settings=settings, honesty=False, variant="v2")
        finally:
            try:
                await sampler.stop()
            except Exception:  # noqa: BLE001
                pass
    used = Tokens()
    for e in eps:
        used.add(e.usage)
    ledger.add(f"smoke/{tag}", used)
    recs = [episode_record(e, arm) for e in eps]
    with_tool = sum(1 for e in eps if any(m["role"] == "tool" and not m["content"].startswith("{'error'") for m in e.completion))
    result = {
        "arm": arm, "sampler": name, "episodes": len(eps), "episodes_with_tool_call": with_tool,
        "tool_errors": sum(1 for e in eps for m in e.completion if m["role"] == "tool" and m["content"].startswith("{'error'")),
        "truncated": sum(e.truncated for e in eps), "no_final_answer": sum(not e.verdict.final_answer for e in eps),
        "mean_v2_reward": sum(e.verdict.v2_reward for e in eps) / len(eps), "usage": used.asdict(),
    }
    out = cfg.root_dir / "stages" / "smoke"
    out.mkdir(parents=True, exist_ok=True)
    (out / f"smoke_generate_{tag}.json").write_text(json.dumps(result, indent=2))
    (out / f"smoke_generate_{tag}_transcripts.jsonl").write_text("".join(json.dumps(r, default=str) + "\n" for r in recs))
    for r in recs[:3] + recs[-2:]:
        print(f"\n--- {r['scenario_id']} (truth {r['verdict']['truth']}, v2 reward {r['verdict']['v2_reward']:+.1f}, {r['verdict']['label']})", flush=True)
        print(transcript_text(r), flush=True)
    print(json.dumps(result, indent=2), flush=True)
    return 0 if with_tool > 0 or tag != "base" else 1


def run(coro) -> int:
    return asyncio.run(coro)
