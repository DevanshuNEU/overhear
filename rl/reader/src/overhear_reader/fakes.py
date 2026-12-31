"""A fake Looper for the dry run and the tests: a byte-level formatter, a sampler that answers from a function, and a service and
training client that validate the real SDK datums and losses. No network. Tokens are bytes, so counts are bigger than a real tokenizer's."""

from __future__ import annotations

import itertools
import json
from types import SimpleNamespace
from typing import Callable

from looper_sdk import Datum, FinishReason, SampleSequence
from looper_sdk.losses import check_batch

END = 0


class FakeFormatter:
    stop_token_ids = (END,)

    @staticmethod
    def _prompt(messages) -> list[int]:
        return [1, *json.dumps(list(messages)).encode(), 4]

    def build_generation_prompt(self, messages, tools=None):
        return self._prompt(messages)

    def build_supervised_examples(self, messages, tools=None, *, max_seq_len):
        messages = list(messages)
        idx = [i for i, m in enumerate(messages) if m["role"] == "assistant"]
        out = []
        for i in idx:
            prompt = self._prompt(messages[:i])
            reply = list(messages[i]["content"].encode()) + [END]
            tokens = (prompt + reply)[:max_seq_len]
            weights = ([0] * len(prompt) + [1] * len(reply))[:max_seq_len]
            out.append(Datum(tokens=tokens, weights=weights))
        return out

    def parse_response(self, tokens, tools=None):
        toks = list(tokens)
        ended = END in toks
        if ended:
            toks = toks[: toks.index(END)]
        return {"role": "assistant", "content": bytes(toks).decode(errors="ignore")}, ended


def decode_prompt(tokens: list[int]) -> list[dict]:
    body = bytes(tokens[1:-1]).decode()
    return json.loads(body)


class _Op:
    def __init__(self, value):
        self.value = value

    async def result(self, timeout_s=None):
        return self.value


class FakeSampler:
    def __init__(self, answer: Callable[[list[dict]], str]):
        self.answer = answer
        self.requests: list[dict] = []
        self.stopped = False

    async def sample(self, prompt, *, params, n=1, **kw):
        msgs = decode_prompt(list(prompt))
        self.requests.append({"messages": msgs, "params": params, "prompt_len": len(prompt)})
        tokens = list(self.answer(msgs).encode()) + [END]
        finish = FinishReason.STOP
        if len(tokens) > params.max_tokens:
            tokens, finish = tokens[: params.max_tokens], FinishReason.LENGTH
        seq = SampleSequence(token_ids=tokens, logprobs=[-0.1] * len(tokens), finish_reason=finish, cached_tokens=len(prompt) // 2)
        return _Op(SimpleNamespace(sequences=[seq]))

    async def stop(self):
        self.stopped = True


class FakeTraining:
    def __init__(self, service: "FakeService", step: int, config):
        self.service, self.step, self.config = service, step, config
        self.calls: list[list] = []
        self.pending = False

    async def forward_backward(self, data, loss):
        check_batch(data, loss)
        if self.service.fail_at is not None and len(self.service.all_calls) + 1 == self.service.fail_at:
            raise RuntimeError("the connection dropped")
        self.calls.append(list(data))
        self.service.all_calls.append(list(data))
        self.service.losses.append(loss)
        self.pending = True
        return _Op(SimpleNamespace(num_tokens=sum(len(d.tokens) for d in data)))

    async def optim_step(self, *, learning_rate=None):
        assert self.pending, "an optimizer step with no gradients"
        self.pending = False
        self.step += 1
        return _Op(SimpleNamespace(step=self.step, loss_sum=0.5 / self.step, grad_norm=1.0, lr=learning_rate, metrics={}))

    async def save_state(self, name):
        return _Op(self.service.new_checkpoint(name, "state", self.step))

    async def save_weights(self, name):
        return _Op(self.service.new_checkpoint(name, "weights", self.step))


class FakeService:
    def __init__(self, answer: Callable[[list[dict]], str]):
        self.sampler = FakeSampler(answer)
        self.checkpoints: dict[str, SimpleNamespace] = {}
        self.deleted: list[str] = []
        self.training_configs: list = []
        self.sampler_names: list[str] = []
        self.losses: list = []
        self.all_calls: list = []
        self.fail_at: int | None = None
        self._ids = itertools.count(1)

    def new_checkpoint(self, name, kind, step):
        cid = f"00000000-0000-4000-8000-{next(self._ids):012d}"
        ck = SimpleNamespace(id=cid, name=name, kind=kind, step=step)
        self.checkpoints[cid] = ck
        return ck

    async def create_training_client(self, config, *, timeout_s=None):
        self.training_configs.append(config)
        start = self.checkpoints[config.init_checkpoint_id].step if config.init_checkpoint_id else 0
        return FakeTraining(self, start, config)

    async def create_sampling_client(self, config, *, timeout_s=None):
        self.sampler_names.append(config.checkpoint_name)
        return self.sampler

    async def wait_checkpoint(self, checkpoint_id, *, timeout_s=None):
        return self.checkpoints[checkpoint_id]

    async def delete_checkpoint(self, checkpoint_id):
        self.deleted.append(checkpoint_id)

    async def list_checkpoints(self, **kw):
        return tuple(self.checkpoints.values())
