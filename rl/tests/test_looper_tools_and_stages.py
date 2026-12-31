"""Tool schemas, the real Qwen3.5 message format (opt-in, needs the network), the smoke projection and the launcher."""

from __future__ import annotations

import inspect
import json
import os
import subprocess
from pathlib import Path

import pytest

pytest.importorskip("looper_sdk")

from overhear_looper.tools import TOOL_NAMES, TOOLS  # noqa: E402
from overhear_rl.env import ReceptionistEnv  # noqa: E402

LOOPER = Path(__file__).resolve().parents[1] / "looper"


def test_tool_schemas_match_the_environments_methods():
    env = ReceptionistEnv()
    assert [t["function"]["name"] for t in TOOLS] == list(TOOL_NAMES)
    for tool in TOOLS:
        fn = tool["function"]
        params = list(inspect.signature(getattr(env, fn["name"])).parameters)
        assert list(fn["parameters"]["properties"]) == params and fn["parameters"]["required"] == params
        assert tool["type"] == "function" and fn["description"]


def test_tool_schemas_are_exactly_what_the_colab_path_shows_the_model():
    utils = pytest.importorskip("transformers.utils")
    env = ReceptionistEnv()
    expect = [utils.get_json_schema(getattr(env, n)) for n in TOOL_NAMES]
    assert TOOLS == expect, "tool_schemas.json is stale: regenerate it from the environment's methods"


@pytest.mark.skipif(os.environ.get("OVERHEAR_NETWORK_TESTS") != "1", reason="downloads the Qwen3.5 tokenizer; set OVERHEAR_NETWORK_TESTS=1")
def test_real_qwen_format_builds_the_prompt_and_reads_a_tool_call_back():
    pytest.importorskip("transformers")
    pytest.importorskip("looper_cookbook")
    from overhear_looper.client import build_formatter
    from overhear_rl.env import build_prompt
    from overhear_rl.scenarios import load_split
    from transformers import AutoTokenizer

    tok = AutoTokenizer.from_pretrained("Qwen/Qwen3.5-4B")
    fmt = build_formatter("Qwen/Qwen3.5-4B", enable_thinking=False)
    sc = load_split("dev")[0]
    prompt = fmt.build_generation_prompt(build_prompt(sc), TOOLS)
    text = tok.decode(prompt)
    assert text.rstrip().endswith("</think>") and "<tools>" in text and "book_slot" in text and sc["opening"] in text
    call = {"type": "function", "function": {"name": "book_slot", "arguments": {"patient_name": sc["patient_name"], "date": sc["request_date"], "time": sc["request_time"]}}}
    sampled = tok(fmt.format_response({"role": "assistant", "content": "On it.", "tool_calls": [call]}), add_special_tokens=False)["input_ids"]
    reply, ended = fmt.parse_response(sampled, TOOLS)
    assert ended and reply["tool_calls"] == [call] and reply["content"] == "On it."
    following = fmt.continue_prompt(prompt + sampled, [{"role": "tool", "name": "book_slot", "content": "ok"}])
    assert following[: len(prompt) + len(sampled)] == prompt + sampled  # tokens are only appended, never rewritten
    assert "<tool_response>" in tok.decode(following[len(prompt) + len(sampled):])


def test_project_plan_scales_measured_tokens_to_the_whole_plan(capsys):
    from overhear_looper.config import LooperConfig
    from overhear_looper.stages import project_plan

    cfg = LooperConfig()
    logs = [{"step": i, "attempt": 1, "reward": 0.0, "step_s": 30.0, "train_tokens": 40_000, "prompt_tokens": 80_000, "generated_tokens": 6_000}
            for i in range(1, 13)]
    gen = {"episodes": 16, "usage": {"train_tokens": 0, "prompt_tokens": 16 * 2400, "cached_tokens": 16 * 1500, "generated_tokens": 16 * 200}}
    plan = project_plan(cfg, logs, gen)
    assert plan["plan"]["train_one_arm"]["train_tokens"] == 200 * 40_000
    assert plan["plan"]["train_six_runs"]["train_tokens"] == 1200 * 40_000
    assert plan["plan"]["pilot"]["train_tokens"] == 75 * 40_000
    assert plan["plan"]["base_rate"]["prompt_tokens"] == 120 * 4 * 2 * 2400
    assert plan["plan"]["eval"]["generated_tokens"] == 800 * 4 * 8 * 200  # the primary set, 4 draws, 8 arms
    total = sum(plan["plan"][k]["train_tokens"] for k in ("pilot", "train_six_runs"))
    assert plan["whole_plan"]["train_tokens"] == total
    assert plan["hours_per_arm"] == pytest.approx(200 * 30 / 3600)
    assert "WHOLE PLAN" in capsys.readouterr().out


def test_launcher_is_valid_shell_and_takes_a_stage():
    script = LOOPER / "run.sh"
    assert script.exists() and os.access(script, os.X_OK)
    assert subprocess.run(["bash", "-n", str(script)], capture_output=True).returncode == 0
    code = [ln for ln in script.read_text().splitlines() if not ln.lstrip().startswith("#")]
    assert any("overhear_looper" in ln for ln in code)
    assert not any("LOOPER_API_KEY" in ln or "api_key" in ln or "goaly" in ln for ln in code)  # the script never touches the key
