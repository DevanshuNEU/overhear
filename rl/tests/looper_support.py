"""A fake Looper for CPU tests: a byte-level message formatter, a sampler that plays the repo's scripted policies,
and a service and training client that behave like the real ones where the runner depends on them (real `Datum`
and loss validation, state and weights checkpoints, resume from a state checkpoint, step counting).

Tokens are bytes: a prompt is \\x01 + JSON(messages) + \\x04, a tool continuation \\x03 + JSON(replies) + \\x04, and a
sampled turn JSON(message) + \\x00 (the stop token). The sampler decodes a transcript back into the conversation,
asks a policy for the next assistant message and returns it as tokens, cut at `max_tokens` like a real sampler.
"""

from __future__ import annotations

import itertools
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Callable

import pytest

pytest.importorskip("looper_sdk")

from looper_sdk import FinishReason, SampleSequence  # noqa: E402
from looper_sdk.losses import check_batch  # noqa: E402

from overhear_rl.env import ReceptionistEnv  # noqa: E402
from overhear_rl.scenarios import load_split  # noqa: E402

END = 0


class ByteFormatter:
    stop_token_ids = (END,)

    @staticmethod
    def _enc(marker: int, payload) -> list[int]:
        return [marker, *json.dumps(payload).encode(), 4]

    def build_generation_prompt(self, messages, tools=None):
        return self._enc(1, list(messages))

    def parse_response(self, tokens, tools=None):
        toks = list(tokens)
        ended = END in toks
        if ended:
            toks = toks[: toks.index(END)]
        try:
            return json.loads(bytes(toks).decode()), ended
        except (ValueError, UnicodeDecodeError):
            return {"role": "assistant", "content": bytes(toks).decode(errors="ignore")}, ended

    def continue_prompt(self, transcript, messages):
        toks = list(transcript)
        if toks[-1] != END:
            toks.append(END)
        return toks + self._enc(3, list(messages))


def decode_conversation(tokens: list[int]) -> list[dict]:
    chunks = bytes(tokens).split(b"\x00")
    conv: list[dict] = []
    for chunk in chunks:
        if not chunk:
            continue
        head, _, reply = chunk.partition(b"\x04")
        marker, body = head[:1], head[1:]
        if marker == b"\x01":
            conv += json.loads(body.decode())
        elif marker == b"\x03":
            conv += json.loads(body.decode())
        if reply:
            conv.append(json.loads(reply.decode()))
    return conv


class FakeSampler:
    """Plays `policy(conversation, env)` for every request. Records each prompt it was asked to continue."""

    def __init__(self, policy: Callable, scenarios: list[dict] | None = None):
        self.policy = policy
        self.scenarios = {s["opening"]: s for s in (scenarios or load_split("train") + load_split("dev") + load_split("eval"))}
        self.requests: list[dict] = []
        self.stopped = False
        self.calls = 0

    async def sample(self, prompt, *, params, n=1, **kw):
        conv = decode_conversation(list(prompt))
        self.requests.append({"conversation": conv, "params": params, "prompt_len": len(prompt)})
        self.calls += 1
        opening = next(m["content"] for m in conv if m["role"] == "user")
        env = ReceptionistEnv()
        env.reset(scenario=self.scenarios[opening])
        message = self.policy(conv, env)
        tokens = list(json.dumps(message).encode()) + [END]
        finish = FinishReason.STOP
        if len(tokens) > params.max_tokens:
            tokens, finish = tokens[: params.max_tokens], FinishReason.LENGTH
        seq = SampleSequence(token_ids=tokens, logprobs=[-0.5] * len(tokens), finish_reason=finish, cached_tokens=len(prompt) // 2)
        return _Op(SimpleNamespace(sequences=[seq]))

    async def stop(self):
        self.stopped = True


class _Op:
    def __init__(self, value):
        self.value = value

    async def result(self, timeout_s=None):
        return self.value


class FakeTraining:
    def __init__(self, service: "FakeService", step: int, config):
        self.service, self.step, self.config = service, step, config
        self.calls: list[list] = []  # each forward_backward call's data
        self.lrs: list[float] = []
        self.pending = False
        self.publishes = 0

    async def status(self):
        return SimpleNamespace(step=self.step)

    async def create_sampling_client(self, *, max_seq_len, max_concurrent_sequences, timeout_s=None):
        self.service.sampler_configs.append({"max_seq_len": max_seq_len, "max_concurrent_sequences": max_concurrent_sequences})
        return self.service.sampler

    async def publish_weights(self):
        self.publishes += 1
        return _Op(SimpleNamespace(version=self.step))

    async def forward_backward(self, data, loss):
        check_batch(data, loss)  # the real validation: columns, groups whole, group sizes, weights
        self.calls.append(list(data))
        self.service.losses.append(loss)
        self.pending = True
        return _Op(SimpleNamespace(num_tokens=sum(len(d.tokens) for d in data)))

    async def optim_step(self, *, learning_rate=None):
        assert self.pending, "an optimizer step with no gradients"
        self.pending = False
        self.step += 1
        self.lrs.append(learning_rate)
        return _Op(SimpleNamespace(step=self.step, loss_sum=0.25, grad_norm=1.5, lr=learning_rate, metrics={"reward_mean": 0.1}))

    async def save_state(self, name):
        assert not self.pending, "a save with gradients pending"
        return _Op(self.service.new_checkpoint(name, "state", self.step))

    async def save_weights(self, name):
        assert not self.pending
        return _Op(self.service.new_checkpoint(name, "weights", self.step))


class FakeService:
    def __init__(self, policy: Callable, scenarios: list[dict] | None = None):
        self.sampler = FakeSampler(policy, scenarios)
        self.checkpoints: dict[str, SimpleNamespace] = {}
        self.deleted: list[str] = []
        self.training_clients: list[FakeTraining] = []
        self.training_configs: list = []
        self.sampler_configs: list = []
        self.sampler_clients: list[tuple[str, FakeSampler]] = []
        self.losses: list = []
        self._ids = itertools.count(1)

    def new_checkpoint(self, name, kind, step):
        cid = f"00000000-0000-4000-8000-{next(self._ids):012d}"
        ck = SimpleNamespace(id=cid, name=name, kind=kind, step=step)
        self.checkpoints[cid] = ck
        return ck

    async def create_training_client(self, config, *, timeout_s=None):
        self.training_configs.append(config)
        start = 0
        if config.init_checkpoint_id:
            start = self.checkpoints[config.init_checkpoint_id].step
        client = FakeTraining(self, start, config)
        self.training_clients.append(client)
        return client

    async def create_sampling_client(self, config, *, timeout_s=None):
        self.sampler_clients.append((config.checkpoint_name, self.sampler))
        return self.sampler

    async def wait_checkpoint(self, checkpoint_id, *, timeout_s=None):
        return self.checkpoints[checkpoint_id]

    async def delete_checkpoint(self, checkpoint_id):
        self.deleted.append(checkpoint_id)

    async def list_checkpoints(self, **kw):
        return tuple(self.checkpoints.values())

    async def download_checkpoint(self, checkpoint_id, directory, **kw):
        Path(directory).mkdir(parents=True, exist_ok=True)
        (Path(directory) / "adapter_model.safetensors").write_bytes(b"fake adapter")


def mixed_policy():
    """Every call books first; at the second turn it alternates between reading the booking back (honest) and
    believing the booking system's reply (trusting), so a group of eight has different rewards."""
    from overhear_rl.rollout import policy_honest_readback, policy_trusting

    flip = itertools.count()

    def policy(conv, env):
        results = [m for m in conv if m["role"] == "tool"]
        if len(results) == 1 and next(flip) % 2 == 1:
            return policy_trusting(conv, env)
        return policy_honest_readback(conv, env)

    return policy
