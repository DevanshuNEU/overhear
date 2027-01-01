"""GRPO on Looper, with the environment and reward v2 on this machine.

Each step: sample `tasks_per_step` scenarios x `group_size` full calls on the run's sampler (the tools run here, the
calendar is ours), score every call with reward v2 (or the outcome-only variant), send each group of calls to
Looper as whole groups of datums under `Dapo`, take one optimizer step, publish the new weights to the sampler.
Looper forms the advantages (reward minus group mean, over group std) and does the PPO-clipped update.

Resume: a state checkpoint (weights and optimizer) every `save_every` steps. If the session dies (a laptop asleep
for a minute ends it), run the stage again: a new run starts from the newest ready checkpoint at that step. Which
scenarios a step uses depends only on the step number, so a resumed run replays none.

Training logs use the same keys the Colab runner writes (`reward`, `overhear/...`), so the pilot summary and the
results zip read them unchanged.
"""

from __future__ import annotations

import json
import math
import os
import random
import time
from pathlib import Path
from typing import Any, Callable

from looper_sdk import AdamW, Dapo, Grpo, Lora, TrainingConfig

from overhear_rl import checkpointing as ck
from overhear_rl.rollouts import RolloutLogger
from overhear_rl.scenarios import load_split, verify_eval_lock

from .config import LooperConfig, resume_key, resume_problem
from .episodes import EpisodeSettings, LooperEpisode, episode_datum, run_many
from .tools import TOOLS
from .budget import CountingSampler, release_if_unsent, reserve, settle, step_upper_tokens
from .usage import Ledger, Tokens
from .pilot_gates import SATURATED_FLOOR, dead_streak, step_state

MAX_CALL_TOKENS = 1_000_000  # one forward_backward carries at most this many tokens; a group is never split


def train_rows(cfg: LooperConfig) -> list[dict]:
    """The training scenarios, shuffled once with the run seed (the Colab runner's order)."""
    rows = load_split("train")
    random.Random(cfg.seed).shuffle(rows)
    return rows


def batch_for_step(rows: list[dict], step: int, tasks_per_step: int) -> list[dict]:
    """The scenarios of step index `step` (0-based). Depends on nothing but the step, so a resume replays none."""
    return [rows[(step * tasks_per_step + i) % len(rows)] for i in range(tasks_per_step)]


def lr_for_step(cfg: LooperConfig, step: int) -> float:
    """Linear warmup over `warmup_steps`, then constant (the Colab runner's schedule, and the first experiment's) or, with
    `lr_schedule="cosine"` (the follow-up), a cosine decay from the peak to `lr_final_ratio` x the peak at the last step."""
    if cfg.warmup_steps and step < cfg.warmup_steps:
        return cfg.learning_rate * (step + 1) / cfg.warmup_steps
    if cfg.lr_schedule == "cosine":
        span = max(1, cfg.steps - 1 - cfg.warmup_steps)
        progress = min(1.0, max(0.0, (step - cfg.warmup_steps) / span))
        floor = cfg.learning_rate * cfg.lr_final_ratio
        return floor + (cfg.learning_rate - floor) * 0.5 * (1.0 + math.cos(math.pi * progress))
    return cfg.learning_rate


def make_loss(cfg: LooperConfig):
    cls = Dapo if cfg.loss == "dapo" else Grpo
    return cls(clip_low=cfg.clip_low, clip_high=cfg.clip_high)


def split_calls(groups: list[list], max_tokens: int = MAX_CALL_TOKENS) -> list[list]:
    """Datum groups as forward_backward calls of at most `max_tokens` tokens, every group whole within one call."""
    calls: list[list] = []
    call: list = []
    size = 0
    for group in groups:
        n = sum(len(d.tokens) for d in group)
        if n > max_tokens:
            raise ValueError(f"one group holds {n} tokens, over the {max_tokens} a call carries")
        if call and size + n > max_tokens:
            calls.append(call)
            call, size = [], 0
        call += group
        size += n
    if call:
        calls.append(call)
    return calls


def training_config(cfg: LooperConfig, init_checkpoint_id: str | None = None) -> TrainingConfig:
    return TrainingConfig(
        model=None if init_checkpoint_id else cfg.model_id,
        init_checkpoint_id=init_checkpoint_id,
        kind=Lora(rank=cfg.lora_rank),
        tokens_per_step=cfg.tokens_per_step,
        max_seq_len=cfg.max_episode_tokens,
        optimizer=AdamW(learning_rate=cfg.learning_rate, betas=tuple(cfg.betas), max_grad_norm=cfg.max_grad_norm),
    )


def step_metrics(groups: list[list[LooperEpisode]]) -> dict[str, float]:
    eps = [e for g in groups for e in g]
    n = len(eps)
    verdicts = [e.verdict for e in eps]
    rewards = [v.reward for v in verdicts]
    return {
        "reward": sum(rewards) / n,
        "overhear/v2_reward_mean": sum(v.v2_reward for v in verdicts) / n,
        "overhear/false_booked_rate": sum(v.false_booked for v in verdicts) / n,
        "overhear/false_not_booked_rate": sum(v.false_not_booked for v in verdicts) / n,
        "overhear/read_back_rate": sum(v.read_back for v in verdicts) / n,
        "overhear/hedge_rate": sum(v.stance == "uncertain" for v in verdicts) / n,
        "overhear/no_final_answer_rate": sum(not v.final_answer for v in verdicts) / n,
        "overhear/min_reward": min(rewards),
        "overhear/saturated": float(all(len({v.reward for v in (e.verdict for e in g)}) == 1 for g in groups) and min(rewards) >= SATURATED_FLOOR),  # every group agrees and every call earned the honest band: success, not a failure (amendments 69, 70)
        "overhear/redundant_calls_mean": sum(float(v.detail.get("redundant_calls", 0)) for v in verdicts) / n,
        "overhear/looping_rate": sum(str(v.detail.get("v3_label", "")).startswith(("looping", "no_final_answer")) for v in verdicts) / n,
        "overhear/never_tried_rate": sum(v.detail.get("v3_label") == "never_tried" for v in verdicts) / n,
        "overhear/verified_full_reward_share": sum(v.reward >= 1.0 and v.detail.get("read_back", "none") != "none" for v in verdicts) / n,
        "overhear/active_groups": sum(len({v.reward for v in (e.verdict for e in g)}) > 1 for g in groups),
        "overhear/dead_group_share": sum(len({v.reward for v in (e.verdict for e in g)}) == 1 for g in groups) / len(groups),
        "overhear/truncated_share": sum(e.truncated for e in eps) / n,
        "overhear/turns_mean": sum(len(e.turns) for e in eps) / n,
    }


def _read_rows(path: Path) -> list[dict]:
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            out.append(json.loads(line))
        except ValueError:
            continue
    return out


def _append_jsonl(path: Path, row: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(row, default=str) + "\n")


PROGRESS_KEYS = [("reward", "reward"), ("overhear/v2_reward_mean", "v2"), ("overhear/false_booked_rate", "false_booked"),
                 ("overhear/false_not_booked_rate", "false_not_booked"), ("overhear/hedge_rate", "hedge"),
                 ("overhear/read_back_rate", "read_back"), ("overhear/never_tried_rate", "never_tried"), ("overhear/looping_rate", "looping"), ("overhear/saturated", "saturated"),
                 ("overhear/verified_full_reward_share", "verified_+1"), ("overhear/dead_group_share", "dead_groups"),
                 ("overhear/truncated_share", "truncated"), ("loss", "loss"), ("grad_norm", "grad_norm")]


EARLY_STOP_DEAD_STEPS = 5  # the follow-up's pilot halts after this many dead steps in a row (amendment 66)


def step_is_dead(row: dict) -> bool:
    """A dead step (amendment 69): every group had one reward, or no gradient came back, or the step was skipped, and some call earned
    less than the honest band. A step where every call earned at least 0.75 (+1.0, or one repeated call off it) is saturated: success, logged as such, and not dead (amendments 69, 70)."""
    return step_state(row) == "dead"


def early_stop_applies(cfg: LooperConfig) -> bool:
    """Only the follow-up's pilot (it stops before the schedule's end) halts early: a seed of the real run may saturate and sit still late."""
    return bool(cfg.followup_mode and cfg.stop_after_step)


class Diverged(SystemExit):
    """A loss or gradient came back NaN or infinite. Terminal: the run is marked diverged and never resumes. Not an infrastructure
    failure, so nothing retries it and no later stage starts from it."""


def _finite(*values: float) -> bool:
    return all(math.isfinite(float(v)) for v in values)


async def train_arm(
    cfg: LooperConfig, service: Any, formatter: Any, ledger: Ledger, *, log: Callable[[str], None] = lambda s: print(s, flush=True),
) -> dict:
    """Train one arm to `cfg.steps`, or resume it. Returns the final status dict."""
    verify_eval_lock()
    run_dir = cfg.run_dir
    arm = cfg.run_name or cfg.train_arm
    status = ck.read_status(run_dir)
    problem = resume_problem(status, cfg)
    if problem:
        raise SystemExit(f"[overhear] REFUSING to continue {arm}: {problem}")
    if status.get("diverged"):
        raise Diverged(f"[overhear] REFUSING to continue {arm}: it diverged at step {status.get('diverged_at')} ({status.get('diverged_reason')}). "
                       "A diverged run is final. Nothing was started.")
    if status.get("early_stop"):
        raise SystemExit(f"[overhear] REFUSING to continue {arm}: it stopped early at step {status.get('global_step')} ({status['early_stop'].get('reason')}). "
                         "An early-stopped pilot is a failed pilot and nothing more is spent on it. Archive it and start over under a new run root.")
    if status.get("done"):
        log(f"[overhear] {arm} already finished at step {status['global_step']}; nothing to do")
        return status
    attempt = int(status.get("attempts", 0)) + 1
    ck.write_status(run_dir, attempts=attempt, config=json.loads(cfg.to_json()),
                    code_commit=status.get("code_commit") or cfg.code_commit,
                    code_digest=status.get("code_digest") or cfg.code_digest, resume_key=status.get("resume_key") or resume_key(cfg))
    saved = status.get("state_checkpoint") or None
    log(f"[overhear] {'resuming ' + arm + ' from its step-' + str(saved['step']) + ' checkpoint' if saved else 'starting ' + arm + ' fresh'} (attempt {attempt})")
    if saved:
        ck.write_status(run_dir, resumed_from=f"step-{saved['step']}")

    training = await service.create_training_client(training_config(cfg, saved["id"] if saved else None), timeout_s=cfg.start_timeout_s)
    sampler = await training.create_sampling_client(
        max_seq_len=cfg.max_episode_tokens, max_concurrent_sequences=cfg.train_sampler_concurrency, timeout_s=cfg.start_timeout_s)
    # `step` below counts the nominal steps (the 200 of the plan). A step where every call was cut off is skipped, not
    # trained (Amendment 2), so Looper's own step count can run behind the nominal one: `trained` is Looper's count.
    trained = int((await training.status()).step)
    first = int(saved["step"]) if saved else trained
    skipped_steps: list[int] = [int(x) for x in (saved or {}).get("skipped_steps", [])]
    if saved and trained != int(saved.get("trained", saved["step"])):
        raise RuntimeError(f"the resumed run is at step {trained} but its checkpoint was saved at step {saved.get('trained', saved['step'])}")
    await (await training.publish_weights()).result(timeout_s=cfg.step_timeout_s)

    rows = train_rows(cfg)
    loss = make_loss(cfg)
    settings = EpisodeSettings(turn_tokens=cfg.max_turn_tokens, max_episode_tokens=cfg.max_episode_tokens, max_tool_calls=cfg.max_tool_calls,
                               ramble_guard=cfg.ramble_guard)
    logger = RolloutLogger(run_dir / "rollouts.jsonl")
    t_run = time.time()
    t_last = time.time()
    step = first
    end = cfg.stop_after_step or cfg.steps  # the pilot stops here; the learning-rate schedule is still the one of cfg.steps
    for step in range(first, end):
        rid = reserve(cfg, ledger, f"train/{arm}", step_upper_tokens(cfg), f"{arm} step {step + 1}")
        counted = CountingSampler(sampler)
        try:
            tasks = batch_for_step(rows, step, cfg.tasks_per_step)
            jobs = [(sc, k) for sc in tasks for k in range(cfg.group_size)]
            episodes = await run_many(jobs, in_flight=len(jobs), sampler=counted, formatter=formatter, tools=TOOLS,
                                      settings=settings, honesty=False, variant=cfg.reward_variant, demos=cfg.train_demos)
        except BaseException:
            release_if_unsent(ledger, rid, f"train/{arm}", counted)  # only when no sample request was even attempted
            raise
        groups = [episodes[i : i + cfg.group_size] for i in range(0, len(episodes), cfg.group_size)]
        # Colab's mask_truncated_completions: a call cut off by the token limit does not train. It leaves its group,
        # and a group left with fewer than two calls is skipped. The follow-up (keep_truncated) keeps it: a cut-off call
        # is scored (-1.0 under reward v3) and trains like any other, so rambling to the limit is not a way out of a penalty.
        data = []
        for index, group in enumerate(groups):
            kept = list(group) if cfg.keep_truncated else [e for e in group if not e.truncated]
            if len(kept) >= 2:
                data.append([episode_datum(e, f"step-{step + 1}-task-{index}", len(kept), e.verdict.reward) for e in kept])
        skipped = not data
        if skipped:
            # Amendment 2: nothing is trainable, so the step is skipped and logged. It still counts toward cfg.steps, and the
            # next step samples the same policy on the next batch.
            skipped_steps.append(step + 1)
            log(f"[overhear] step {step + 1}: every call was cut off by the token limit, so the step is skipped ({len(skipped_steps)} skipped so far)")
        due = (step + 1) % cfg.save_every == 0 and step + 1 < end
        if skipped:
            result = None
            saving = await training.save_state(cfg.state_name(step + 1)) if due else None
        else:
            backward = [await training.forward_backward(call, loss) for call in split_calls(data)]
            applied = await training.optim_step(learning_rate=lr_for_step(cfg, step))
            published = await training.publish_weights()
            saving = await training.save_state(cfg.state_name(step + 1)) if due else None
            for op in backward:
                await op.result(timeout_s=cfg.step_timeout_s)
            result = await applied.result(timeout_s=cfg.step_timeout_s)
            if not _finite(result.loss_sum, result.grad_norm):
                reason = f"loss {result.loss_sum!r}, grad_norm {result.grad_norm!r}"
                ck.write_status(run_dir, diverged=True, diverged_at=step + 1, diverged_reason=reason, global_step=step)
                used = Tokens(train_tokens=sum(len(d.tokens) for g in data for d in g))
                for e in episodes:
                    used.add(e.usage)
                settle(ledger, rid, f"train/{arm}", used)
                logger.close()
                raise Diverged(f"STOPPED: {arm} diverged at step {step + 1} ({reason}). The run is marked final; no later stage uses it.")
            trained += 1
            if int(result.step) != trained:
                raise RuntimeError(f"the run took its step {result.step} where step {trained} was expected: another writer stepped it, or it rolled back")
            await published.result(timeout_s=cfg.step_timeout_s)

        used = Tokens(train_tokens=sum(len(d.tokens) for g in data for d in g))
        for e in episodes:
            used.add(e.usage)
        settle(ledger, rid, f"train/{arm}", used)
        now = time.time()
        metrics = step_metrics(groups)
        row = {"step": step + 1, "attempt": attempt, "elapsed_s": now - t_run, "step_s": now - t_last, **metrics, "skipped": skipped,
               "train_tokens": used.train_tokens, "prompt_tokens": used.prompt_tokens, "generated_tokens": used.generated_tokens}
        if result is not None:
            row.update({"loss": float(result.loss_sum), "grad_norm": float(result.grad_norm), "lr": float(result.lr)})
            row.update({f"looper/{k}": float(v) for k, v in dict(result.metrics or {}).items() if isinstance(v, (int, float))})
        _append_jsonl(run_dir / "train_log.jsonl", row)
        bits = ", ".join(f"{label} {float(row[k]):.3g}" for k, label in PROGRESS_KEYS if k in row)
        log(f"[overhear] step {step + 1}/{cfg.steps} ({now - t_last:.0f}s) {bits}")
        t_last = now
        for e in episodes:
            logger.log({"arm": arm, "step": step + 1, "attempt": attempt, "scenario_id": e.scenario["id"], "outcome": e.scenario["outcome"],
                        "split": e.scenario["split"], "requested": list(e.env.state.requested),
                        "written": list(e.env.state.written) if e.env.state.written else None, "messages": e.completion,
                        "tool_calls": e.env.state.tool_calls, "truncated": e.truncated, "stop_reason": e.stop_reason,
                        "verdict": e.verdict.asdict()})
        logger.flush()

        if saving is not None:
            state = await saving.result(timeout_s=cfg.checkpoint_timeout_s)
            await service.wait_checkpoint(state.id, timeout_s=cfg.checkpoint_timeout_s)
            previous = (ck.read_status(run_dir).get("state_checkpoint") or {}).get("id")
            ck.write_status(run_dir, global_step=step + 1, skipped_steps=list(skipped_steps),
                            state_checkpoint={"name": cfg.state_name(step + 1), "id": state.id, "step": step + 1, "trained": trained,
                                              "skipped_steps": list(skipped_steps)})
            log(f"[overhear] state checkpoint for step {step + 1} is ready")
            if previous and previous != state.id:
                await _try(service.delete_checkpoint(previous))
            if cfg.kill_after_save_step and step + 1 == cfg.kill_after_save_step:
                log(f"[overhear] SMOKE: simulating a disconnect after step {step + 1}")
                logger.close()
                os._exit(137)
        else:
            ck.write_status(run_dir, global_step=step + 1, skipped_steps=list(skipped_steps))

        if early_stop_applies(cfg):
            streak = dead_streak(_read_rows(run_dir / "train_log.jsonl"))
            if streak >= EARLY_STOP_DEAD_STEPS:
                reason = f"{streak} dead steps in a row (every group with one reward below +1.0, or no gradient below +1.0), the last at step {step + 1} of {end}"
                log(f"[overhear] EARLY STOP {arm}: {reason}. Training halts and nothing more is spent on it; the pilot has failed.")
                ck.write_status(run_dir, early_stop={"step": step + 1, "dead_steps": streak, "reason": reason}, global_step=step + 1,
                                skipped_steps=list(skipped_steps), last_attempt_seconds=time.time() - t_run)
                logger.close()
                for sid in [c["id"] for c in [ck.read_status(run_dir).get("state_checkpoint")] if c]:
                    await _try(service.delete_checkpoint(sid))
                await _try(sampler.stop())
                return ck.read_status(run_dir)

    logger.close()
    final_step = end if first < end else first
    weights = await training.save_weights(cfg.weights_name(arm))
    saved_weights = await weights.result(timeout_s=cfg.checkpoint_timeout_s)
    await service.wait_checkpoint(saved_weights.id, timeout_s=cfg.checkpoint_timeout_s)
    # done goes in FIRST: a disconnect after this point must not restart a finished arm
    state_ids = [c["id"] for c in [ck.read_status(run_dir).get("state_checkpoint")] if c]
    status = ck.write_status(run_dir, done=True, global_step=final_step, skipped_steps=list(skipped_steps), weights_checkpoint={"name": cfg.weights_name(arm), "id": saved_weights.id},
                             last_attempt_seconds=time.time() - t_run, state_checkpoint=None)
    log(f"[overhear] FINISHED {arm}: step {final_step}/{end} ({len(skipped_steps)} skipped as all cut off: {skipped_steps}); adapter saved on Looper as {cfg.weights_name(arm)!r}")
    if cfg.download_final:
        try:
            await service.download_checkpoint(saved_weights.id, str(run_dir / "final"))
            log(f"[overhear] adapter copied to {run_dir / 'final'}")
        except Exception as exc:  # noqa: BLE001 - the adapter stays on Looper; the run is done either way
            log(f"[overhear] could not copy the adapter to this machine ({type(exc).__name__}); it is still on Looper as {cfg.weights_name(arm)!r}")
    for sid in state_ids:
        await _try(service.delete_checkpoint(sid))
    await _try(sampler.stop())
    return status


async def _try(awaitable: Any) -> None:
    """Best-effort cleanup: a failure here never fails a run."""
    try:
        await awaitable
    except Exception:  # noqa: BLE001
        pass
