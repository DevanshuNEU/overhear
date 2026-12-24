"""Small probes run in their own process, so a crash cannot take the notebook down."""

from __future__ import annotations

import json
import sys
import time
import traceback


def probe_vllm(model_id: str, out_path: str, max_model_len: int = 4096, gpu_memory_utilization: float = 0.5) -> dict:
    """Can vLLM load the model and generate? (The plan's open risk: Qwen3.5 inside TRL's colocated vLLM.)

    Alone on the GPU with half the memory (12 GB on an L4), so the weights (about 8.5 GB) and a KV cache fit."""
    result: dict = {"ok": False, "model_id": model_id}
    t0 = time.time()
    try:
        import vllm
        from vllm import LLM, SamplingParams

        result["vllm_version"] = vllm.__version__
        llm = LLM(model=model_id, dtype="bfloat16", max_model_len=max_model_len,
                  gpu_memory_utilization=gpu_memory_utilization, enforce_eager=True)
        outs = llm.generate(["Say hello in five words."], SamplingParams(max_tokens=24, temperature=0.0))
        result["sample"] = outs[0].outputs[0].text
        result["ok"] = bool(outs[0].outputs[0].text.strip())
    except BaseException as e:  # noqa: BLE001 - the whole point is to report any failure
        result["error"] = f"{type(e).__name__}: {e}"
        result["traceback"] = traceback.format_exc()[-3000:]
    result["seconds"] = time.time() - t0
    with open(out_path, "w") as fh:
        json.dump(result, fh, indent=2)
    print(json.dumps({k: v for k, v in result.items() if k != "traceback"}, indent=2), flush=True)
    return result


if __name__ == "__main__":
    probe_vllm(sys.argv[1], sys.argv[2], gpu_memory_utilization=float(sys.argv[3]) if len(sys.argv) > 3 else 0.5)
