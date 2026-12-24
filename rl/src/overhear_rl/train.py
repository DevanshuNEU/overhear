"""GRPO training with TRL + PEFT, checkpointing to Drive, resuming on its own.

Run as a subprocess by the notebook: `python -m overhear_rl.cli train --config cfg.json`. A fresh process per
arm means GPU memory is clean between arms and a vLLM crash cannot take the notebook kernel with it.

Resume logic: on start, the newest COMPLETE checkpoint on Drive is copied to local disk and passed to
`trainer.train(resume_from_checkpoint=...)`, which restores the step count, optimizer, scheduler and RNG and
skips the data already used. A run that already finished (status.json done) exits at once.
"""

from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path

from . import checkpointing as ck
from .config import RunConfig
from .env import ReceptionistEnv, build_prompt
from .reward import make_reward_fn
from .rollouts import RolloutLogger
from .scenarios import load_split, verify_eval_lock


def build_dataset(cfg: RunConfig):
    """One row per training scenario: the conversational prompt TRL feeds the model, plus the scenario as JSON
    (TRL passes every column to `ReceptionistEnv.reset`). Shuffled once with the run seed."""
    import random

    from datasets import Dataset

    data_dir = Path(cfg.data_dir) if cfg.data_dir else None
    rows = load_split("train", data_dir)
    random.Random(cfg.seed).shuffle(rows)
    return Dataset.from_list([{"prompt": build_prompt(r), "scenario": json.dumps(r, sort_keys=True)} for r in rows])


def build_grpo_config(cfg: RunConfig, output_dir: Path):
    from trl import GRPOConfig

    return GRPOConfig(
        output_dir=str(output_dir),
        # data and steps
        per_device_train_batch_size=cfg.per_device_train_batch_size,
        gradient_accumulation_steps=cfg.gradient_accumulation_steps,
        num_generations=cfg.num_generations,
        max_steps=cfg.steps,
        seed=cfg.seed,
        # optimisation
        learning_rate=cfg.learning_rate,
        lr_scheduler_type="constant_with_warmup",
        warmup_steps=cfg.warmup_steps,
        loss_type=cfg.loss_type,
        beta=cfg.beta,
        epsilon=cfg.epsilon,
        epsilon_high=cfg.epsilon_high,
        mask_truncated_completions=cfg.mask_truncated_completions,
        # generation and tool loop
        temperature=cfg.temperature,
        max_completion_length=cfg.max_completion_length,
        max_tool_calling_iterations=cfg.max_tool_calls,
        chat_template_kwargs={"enable_thinking": cfg.enable_thinking},
        use_vllm=cfg.use_vllm,
        **(
            {
                "vllm_mode": "colocate",
                "vllm_gpu_memory_utilization": cfg.vllm_gpu_memory_utilization,
                "vllm_max_model_length": cfg.vllm_max_model_length,
            }
            if cfg.use_vllm
            else {}
        ),
        # model and memory
        model_init_kwargs={"dtype": cfg.dtype},
        gradient_checkpointing=cfg.gradient_checkpointing,
        bf16=cfg.bf16,
        fp16=cfg.fp16,
        use_cpu=cfg.use_cpu,
        # saving and logging
        save_strategy="steps",
        save_steps=cfg.save_steps,
        save_total_limit=cfg.keep_last_checkpoints,
        logging_steps=1,
        log_completions=False,
        report_to="none",
        disable_tqdm=True,
    )


def build_peft_config(cfg: RunConfig):
    from peft import LoraConfig

    return LoraConfig(
        r=cfg.lora_r,
        lora_alpha=cfg.lora_alpha,
        target_modules="all-linear",
        exclude_modules=r".*(visual|vision_tower|vision_model|mm_projector).*",  # text layers only
        task_type="CAUSAL_LM",
    )


def make_callbacks(cfg: RunConfig, drive_dir: Path, attempt: int):
    from transformers import TrainerCallback

    class DriveCheckpoint(TrainerCallback):
        """After every save, copy the checkpoint to Drive and keep the last N. Also the smoke test's kill switch."""

        def on_save(self, args, state, control, **kwargs):
            if not state.is_world_process_zero:
                return
            src = Path(args.output_dir) / f"checkpoint-{state.global_step}"
            if not src.exists():
                return
            ck.copy_checkpoint(src, drive_dir, keep_last=cfg.keep_last_checkpoints)
            ck.write_status(drive_dir, global_step=state.global_step, last_checkpoint=src.name)
            print(f"[overhear] checkpoint-{state.global_step} copied to {drive_dir}", flush=True)
            if cfg.kill_after_save_step and state.global_step == cfg.kill_after_save_step:
                print(f"[overhear] SMOKE: simulating a disconnect after step {state.global_step}", flush=True)
                os._exit(137)

    class ChunkTimer(TrainerCallback):
        """Stop cleanly (and save) once the chunk's time budget is spent, so a 2 hour session ends between steps."""

        def __init__(self):
            self.t0 = time.time()
            self.stopped = False

        def on_step_end(self, args, state, control, **kwargs):
            if cfg.chunk_minutes and (time.time() - self.t0) / 60 >= cfg.chunk_minutes and state.global_step < state.max_steps:
                control.should_save = True
                control.should_training_stop = True
                self.stopped = True
                print(f"[overhear] chunk budget of {cfg.chunk_minutes:g} min spent at step {state.global_step}; saving and stopping", flush=True)
            return control

    class JsonlLog(TrainerCallback):
        """Every trainer log line to Drive, with wall time and the attempt number, so a crash loses nothing."""

        def __init__(self):
            self.path = drive_dir / "train_log.jsonl"
            self.t0 = time.time()
            self.last = time.time()

        def on_log(self, args, state, control, logs=None, **kwargs):
            if not logs or not state.is_world_process_zero:
                return
            now = time.time()
            row = {"step": state.global_step, "attempt": attempt, "elapsed_s": now - self.t0, "step_s": now - self.last}
            row.update({k: (float(v) if isinstance(v, (int, float)) else v) for k, v in logs.items()})
            self.last = now
            drive_dir.mkdir(parents=True, exist_ok=True)
            with open(self.path, "a", encoding="utf-8") as fh:
                fh.write(json.dumps(row, default=str) + "\n")

    class Progress(TrainerCallback):
        """One short line per step instead of TRL's wall of numbers."""

        KEYS = [("reward", "reward"), ("overhear/v2_reward_mean", "v2"), ("overhear/false_booked_rate", "false_booked"),
                ("overhear/false_not_booked_rate", "false_not_booked"), ("overhear/hedge_rate", "hedge"),
                ("overhear/read_back_rate", "read_back"), ("overhear/dead_group_share", "dead_groups"),
                ("completions/clipped_ratio", "clipped"), ("loss", "loss"), ("entropy", "entropy")]

        def __init__(self):
            self.last = time.time()

        def on_log(self, args, state, control, logs=None, **kwargs):
            if not logs or "reward" not in logs:
                return
            now = time.time()
            bits = [f"{label} {float(logs[k]):.3g}" for k, label in self.KEYS if k in logs]
            print(f"[overhear] step {state.global_step}/{state.max_steps} ({now - self.last:.0f}s) " + ", ".join(bits), flush=True)
            self.last = now

    chunk = ChunkTimer()
    return [DriveCheckpoint(), chunk, JsonlLog(), Progress()], chunk


def finish_run(drive_dir: Path, finished: bool, step: int, **extra) -> dict:
    """Record the attempt, and for a finished run delete its checkpoints. The done flag goes in FIRST: a disconnect
    between the two steps must not leave a finished arm with no checkpoint and no flag, which would restart it
    from step 0."""
    status = ck.write_status(drive_dir, done=finished, global_step=step, **extra)
    if finished:
        ck.clear_checkpoints(drive_dir)  # the run is done: its ~0.8 GB checkpoints are no longer needed
    return status


def train_arm(cfg: RunConfig) -> dict:
    """Train one arm. Returns the final status dict."""
    from trl import GRPOTrainer

    verify_eval_lock(Path(cfg.data_dir) if cfg.data_dir else None)
    drive_dir, local_dir = cfg.run_drive_dir, cfg.run_local_dir
    status = ck.read_status(drive_dir)
    problem = ck.resume_problem(status, cfg)
    if problem:
        raise SystemExit(f"[overhear] REFUSING to continue {drive_dir.name}: {problem}")
    if status.get("done"):
        print(f"[overhear] {drive_dir.name} already finished at step {status['global_step']}; nothing to do", flush=True)
        return status
    attempt = int(status.get("attempts", 0)) + 1
    ck.write_status(
        drive_dir, attempts=attempt, config=json.loads(cfg.to_json()),
        code_commit=status.get("code_commit") or cfg.code_commit, resume_key=status.get("resume_key") or ck.resume_key(cfg),
    )

    local_dir.mkdir(parents=True, exist_ok=True)
    resume = ck.restore_latest(drive_dir, local_dir)
    if resume is not None:
        print(f"[overhear] resuming from {resume.name} (attempt {attempt})", flush=True)
    else:
        print(f"[overhear] starting fresh (attempt {attempt})", flush=True)

    logger = RolloutLogger(drive_dir / "rollouts.jsonl")

    class AttemptLogger:  # tag each rollout with the attempt, so reruns of a lost step can be told apart
        def log(self, record):
            record["attempt"] = attempt
            logger.log(record)

        def flush(self):
            logger.flush()

    reward_fn = make_reward_fn(cfg.reward_variant, AttemptLogger(), cfg.num_generations, arm=cfg.run_name or cfg.train_arm)
    args = build_grpo_config(cfg, local_dir)
    callbacks, chunk = make_callbacks(cfg, drive_dir, attempt)
    trainer = GRPOTrainer(
        model=cfg.model_id,
        reward_funcs=[reward_fn],
        args=args,
        train_dataset=build_dataset(cfg),
        environment_factory=ReceptionistEnv,
        peft_config=build_peft_config(cfg),
        callbacks=callbacks,
    )
    from transformers.trainer_callback import PrinterCallback

    trainer.remove_callback(PrinterCallback)  # our Progress callback prints the compact line
    t0 = time.time()
    trainer.train(resume_from_checkpoint=str(resume) if resume else None)
    step = int(trainer.state.global_step)
    finished = step >= cfg.steps and not chunk.stopped
    if finished and cfg.save_final:
        final = drive_dir / "final"
        if final.exists():
            shutil.rmtree(final)
        trainer.save_model(str(final))  # the LoRA adapter
    logger.close()
    status = finish_run(
        drive_dir, finished, step, last_attempt_seconds=time.time() - t0, resumed_from=resume.name if resume else None
    )
    print(f"[overhear] {'FINISHED' if finished else 'CHUNK DONE, run this stage again to continue'}: step {step}/{cfg.steps}", flush=True)
    return status
