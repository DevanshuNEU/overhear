"""Needs the training stack and the Hugging Face hub (tokenizer and a tiny random Qwen3.5). Skipped without them.

    pytest -m slow
"""

import json
import subprocess
import sys

import pytest

pytest.importorskip("torch")
pytest.importorskip("trl")
pytest.importorskip("peft")
pytest.importorskip("torchvision")
pytest.importorskip("PIL")

from overhear_rl import checkpointing as ck  # noqa: E402
from overhear_rl.config import RunConfig  # noqa: E402
from overhear_rl.env import ReceptionistEnv, build_prompt  # noqa: E402
from overhear_rl.scenarios import build_dev  # noqa: E402

pytestmark = pytest.mark.slow
TINY = "trl-internal-testing/tiny-Qwen3_5ForConditionalGeneration-NoThink"


def _hub_or_skip(call):
    try:
        return call()
    except Exception as e:  # noqa: BLE001
        if "Connection" in repr(e) or "offline" in repr(e).lower() or "resolve" in repr(e).lower() or "huggingface" in repr(e).lower():
            pytest.skip(f"hub not reachable: {e!r}"[:200])
        raise


def test_qwen35_chat_template_renders_our_tools_and_parses_a_tool_call():
    from transformers import AutoTokenizer
    from trl.chat_template_utils import add_response_schema, parse_response

    from overhear_rl.hf_generate import env_tools

    tok = add_response_schema(_hub_or_skip(lambda: AutoTokenizer.from_pretrained("Qwen/Qwen3.5-4B")))
    sc = build_dev()[0]
    env = ReceptionistEnv()
    env.reset(scenario=sc)
    tools = env_tools(env)
    text = tok.apply_chat_template(build_prompt(sc), tools=tools, add_generation_prompt=True, tokenize=False, enable_thinking=False)
    for name in ("find_slots", "book_slot", "get_booking", "transfer_to_staff"):
        assert f'"name": "{name}"' in text
    assert sc["opening"] in text and "</think>" in text  # thinking is switched off
    gen = ("<tool_call>\n<function=book_slot>\n<parameter=patient_name>\nMaya Brooks\n</parameter>\n"
           "<parameter=date>\n2027-01-05\n</parameter>\n<parameter=time>\n15:00\n</parameter>\n</function>\n</tool_call><|im_end|>")
    parsed = parse_response(tok, tok(gen, add_special_tokens=False)["input_ids"], prefix=tok(text, add_special_tokens=False)["input_ids"], tools=tools)
    (call,) = parsed["tool_calls"]
    assert call["function"]["name"] == "book_slot"
    assert call["function"]["arguments"] == {"patient_name": "Maya Brooks", "date": "2027-01-05", "time": "15:00"}  # strings stay strings
    # and the tool call round-trips back into the template with its result
    again = tok.apply_chat_template(
        build_prompt(sc) + [{"role": "assistant", "content": "", "tool_calls": parsed["tool_calls"]}, {"role": "tool", "name": "book_slot", "content": "ok"}],
        tools=tools, add_generation_prompt=True, tokenize=False, enable_thinking=False,
    )
    assert "<tool_response>" in again


def _tiny_cfg(tmp_path, **kw):
    return RunConfig(
        model_id=TINY, dtype="float32", bf16=False, use_cpu=True, gradient_checkpointing=False, lora_r=8, lora_alpha=8,
        per_device_train_batch_size=4, gradient_accumulation_steps=1, num_generations=4, max_completion_length=64,
        warmup_steps=1, chunk_minutes=0, steps=4, save_steps=2, drive_root=str(tmp_path / "drive"), local_root=str(tmp_path / "local"),
        run_name="t", train_arm="rl_v2", **kw,
    )


def _train(cfg, tmp_path, name):
    p = tmp_path / f"{name}.json"
    cfg.to_json(p)
    return subprocess.run([sys.executable, "-m", "overhear_rl.cli", "train", "--config", str(p)], capture_output=True, text=True)


def test_tiny_trl_run_disconnects_and_resumes(tmp_path):
    _hub_or_skip(lambda: __import__("transformers").AutoConfig.from_pretrained(TINY))
    cfg = _tiny_cfg(tmp_path, kill_after_save_step=2)
    first = _train(cfg, tmp_path, "a")
    assert first.returncode == 137, first.stderr[-2000:]
    drive = cfg.run_drive_dir
    assert ck.latest_checkpoint(drive).name == "checkpoint-2"
    second = _train(cfg.replace(kill_after_save_step=0), tmp_path, "b")
    assert second.returncode == 0, second.stderr[-2000:]
    status = ck.read_status(drive)
    assert status["done"] and status["global_step"] == 4 and status["resumed_from"] == "checkpoint-2"
    assert (drive / "final" / "adapter_model.safetensors").exists()
    rows = [json.loads(line) for line in (drive / "rollouts.jsonl").read_text().splitlines()]
    a1 = {r["scenario_id"] for r in rows if r["attempt"] == 1}
    a2 = {r["scenario_id"] for r in rows if r["attempt"] == 2}
    assert a1 and a2 and not (a1 & a2), "resume must not replay scenarios already used"
    assert all("verdict" in r and r["verdict"]["v2_reward"] in (-1, -0.5, 0.5, 1) for r in rows)
