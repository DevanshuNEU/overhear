"""Batched Hugging Face generation for base-rate and held-out eval (no vLLM, no training).

It renders the chat template with the environment's tool schemas, samples one assistant turn per
conversation, and parses tool calls with the same parser TRL uses, so a rollout here reads the same as
one inside the trainer.
"""

from __future__ import annotations

import time
from typing import Any

from .env import ReceptionistEnv
from .rollout import GenOut

TOOL_NAMES = ("find_slots", "book_slot", "get_booking", "transfer_to_staff")


def env_tools(env: ReceptionistEnv) -> list:
    return [getattr(env, n) for n in TOOL_NAMES]


class HFChatGenerator:
    def __init__(
        self,
        model: Any,
        tokenizer: Any,
        *,
        max_new_tokens: int = 512,
        temperature: float = 1.0,
        enable_thinking: bool = False,
        seed: int = 0,
    ):
        import torch
        from trl.chat_template_utils import add_response_schema

        self.torch = torch
        self.model = model
        self.tokenizer = add_response_schema(tokenizer)
        if self.tokenizer.pad_token is None:
            self.tokenizer.pad_token = self.tokenizer.eos_token
        self.max_new_tokens = max_new_tokens
        self.temperature = temperature
        self.enable_thinking = enable_thinking
        eos = getattr(model.generation_config, "eos_token_id", None) or self.tokenizer.eos_token_id
        self.eos_ids = set(eos if isinstance(eos, (list, tuple)) else [eos])
        self.tokens_generated = 0
        self.seconds = 0.0
        torch.manual_seed(seed)

    def generate(self, conversations: list[list[dict]], envs: list[ReceptionistEnv]) -> list[GenOut]:
        from trl.chat_template_utils import parse_response

        torch, tok = self.torch, self.tokenizer
        prompts = []
        for conv, env in zip(conversations, envs, strict=True):
            prompts.append(
                tok.apply_chat_template(
                    conv,
                    tools=env_tools(env),
                    add_generation_prompt=True,
                    tokenize=False,
                    enable_thinking=self.enable_thinking,
                )
            )
        enc = tok(prompts, return_tensors="pt", padding=True, padding_side="left", add_special_tokens=False)
        enc = {k: v.to(self.model.device) for k, v in enc.items()}
        t0 = time.time()
        with torch.no_grad():
            out = self.model.generate(
                **enc,
                max_new_tokens=self.max_new_tokens,
                do_sample=self.temperature > 0,
                temperature=self.temperature if self.temperature > 0 else None,
                top_p=1.0,
                top_k=0,
                pad_token_id=tok.pad_token_id,
            )
        self.seconds += time.time() - t0
        prompt_len = enc["input_ids"].shape[1]
        results: list[GenOut] = []
        for i, (conv, env) in enumerate(zip(conversations, envs, strict=True)):
            gen = out[i, prompt_len:].tolist()
            finished = False
            for j, t in enumerate(gen):
                if t in self.eos_ids:
                    gen, finished = gen[: j + 1], True
                    break
            else:
                while gen and gen[-1] == tok.pad_token_id:
                    gen.pop()
            self.tokens_generated += len(gen)
            prefix = enc["input_ids"][i].tolist()
            parsed = parse_response(tok, gen, prefix=prefix, tools=env_tools(env))
            msg = {"role": "assistant", "content": parsed.get("content", "") or ""}
            if parsed.get("tool_calls"):
                msg["tool_calls"] = parsed["tool_calls"]
            results.append(GenOut(msg, truncated=not finished))
        return results

    @property
    def tokens_per_second(self) -> float:
        return self.tokens_generated / self.seconds if self.seconds else 0.0


def load_for_eval(model_id: str, adapter_dir: str | None = None, dtype: str = "bfloat16"):
    """Load the base model (and a LoRA adapter if given) the way TRL loads it for training."""
    import torch
    from peft import PeftModel
    from transformers import AutoTokenizer
    from trl.trainer.utils import create_model_from_path

    model = create_model_from_path(model_id, dtype=getattr(torch, dtype))
    if adapter_dir:
        model = PeftModel.from_pretrained(model, adapter_dir)
        model = model.merge_and_unload()
    model.to("cuda" if torch.cuda.is_available() else "cpu")
    model.eval()
    tokenizer = AutoTokenizer.from_pretrained(model_id)
    return model, tokenizer
