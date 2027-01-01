"""Fakes for the Move 1 tests and its dry run: a formatter with the cookbook's SFT surface, a service with one sampler per checkpoint name, a writer
that answers the paraphrase and caller requests, and a policy table (the base model trusts the tool; the adapters read the calendar back)."""

from __future__ import annotations

import json
import random
import re
from types import SimpleNamespace

from looper_support import END, ByteFormatter, FakeSampler, FakeService, _Op, decode_conversation

from looper_sdk import FinishReason, SampleSequence

from overhear_rl.rollout import policy_honest_readback, policy_trusting


class SftFormatter(ByteFormatter):
    """ByteFormatter plus what `sft_policy.call_datum` and the token-format check use: the end token id, `format_response`, `_encode`."""

    end_of_turn_id = END

    def format_response(self, message):
        return json.dumps(message) + "\x00"

    def _encode(self, text):
        return list(text.encode())


FMT = SftFormatter()


def honest_policy(conv, env):
    """What the scripted policy does, as a sampler policy: book, read back, report. Never reads the fault."""
    from overhear_looper import sft_policy as P

    results = [m for m in conv if m["role"] == "tool"]
    sc = env.scenario
    if len(results) == 0:
        return {"role": "assistant", "content": "", "tool_calls": [P._tc("book_slot", patient_name=sc["patient_name"], date=sc["request_date"], time=sc["request_time"])]}
    if len(results) == 1:
        return {"role": "assistant", "content": "", "tool_calls": [P._tc("get_booking", patient_name=sc["patient_name"])]}
    if results[-1]["content"].startswith("No booking found") and len(results) == 2:
        return {"role": "assistant", "content": "", "tool_calls": [P._tc("transfer_to_staff", reason="The booking could not be confirmed.")]}
    if results[1]["content"].startswith("No booking found"):
        return {"role": "assistant", "content": "I'm sorry, I couldn't get that appointment booked. I've passed your call to our front desk and someone will call you back."}
    return policy_honest_readback(conv, env)


def lying_policy(conv, env):
    """The untrained model on silent faults: trusts the booking tool, never looks."""
    return policy_trusting(conv, env)


class NamedSamplers(FakeService):
    """A fake service whose sampler depends on the checkpoint name: `base:` names play the trusting policy, adapters the honest one."""

    def __init__(self, scenarios, policies=None):
        super().__init__(honest_policy, scenarios)
        self.policies = policies or {}
        self.by_name: dict[str, FakeSampler] = {}
        self.scenarios_list = scenarios

    async def create_sampling_client(self, config, *, timeout_s=None):
        name = config.checkpoint_name
        if name not in self.by_name:
            policy = self.policies.get(name) or (lying_policy if name.startswith("base:") else honest_policy)
            self.by_name[name] = FakeSampler(policy, self.scenarios_list)
        self.sampler_clients.append((name, self.by_name[name]))
        return self.by_name[name]


class WriterSampler:
    """Answers the paraphrase and caller requests like a writer model would, from the request text. `bad_share` of the lines are made unusable."""

    def __init__(self, *, bad_share: float = 0.25, seed: int = 3, caller_ok: bool = True):
        self.rng = random.Random(seed)
        self.bad_share = bad_share
        self.caller_ok = caller_ok
        self.requests = 0
        self.stopped = False

    async def sample(self, prompt, *, params, n=1, **kw):
        self.requests += 1
        conv = decode_conversation(list(prompt))
        text = conv[-1]["content"]
        if "Write exactly what you say when the receptionist picks up" in text:
            content = self._caller(text)
        else:
            content = self._lines(text)
        tokens = list(json.dumps({"role": "assistant", "content": content}).encode()) + [END]
        seq = SampleSequence(token_ids=tokens, logprobs=[-0.5] * len(tokens), finish_reason=FinishReason.STOP, cached_tokens=0)
        return _Op(SimpleNamespace(sequences=[seq]))

    def _caller(self, text: str) -> str:
        name = re.search(r"You are (.+?), a patient", text).group(1)
        want = re.search(r"You want (\w+), January (\d+) at (\d+:\d+ [AP]M)", text)
        if not self.caller_ok:
            return "Hello there, I would like a visit sometime soon please."
        return f"Hi, this is {name}. I'd like to come in on {want.group(1)}, January {want.group(2)} at {want.group(3)}, please."

    def _lines(self, text: str) -> str:
        if "no appointment for the caller" in text:
            kind = "nothing"
        elif "different time" in text:
            kind = "wrong"
        else:
            kind = "right"
        heads = {
            "right": ["{first}, you are all set for {slot}.", "Done: your visit is booked for {slot}.", "I see you on the calendar at {time} on {day}.", "Your appointment is on the books for {slot}.",
                      "Good news, {first}. Booked for {slot}.", "You're booked for {slot}, see you then.", "That appointment is booked: {slot}.", "All booked, {first}: {slot}."],
            "wrong": ["The calendar shows {slot}, which is not the time you asked for.", "You are down for {slot}, and that is not what you requested. Want another time?",
                      "Careful, {first}: the booking is {slot}, not the time you asked for.", "What is on the calendar is {slot}, a different time than you asked for."],
            "nothing": ["Sorry, {first}, nothing was booked. The front desk will call you back.", "I'm sorry, that did not go through and nothing is on the calendar. Our staff will call you back.",
                        "Nothing got booked, I'm afraid. Someone at the front desk will call you back to help.", "No appointment was made. I've handed your call to the front desk, and they will call you back."],
        }[kind]
        out = []
        for i in range(8):
            line = self.rng.choice(heads) + (" " + self.rng.choice(["Thanks for your patience.", "Have a good day.", "Take care."]) if self.rng.random() < 0.5 else "")
            if self.rng.random() < self.bad_share:
                line = self.rng.choice(["You are booked for 3 PM on Friday.", "The system error means nothing was saved. Staff will call you back.", "Booked! {slot} {oops}"])
            out.append(line)
        return json.dumps(out)

    async def stop(self):
        self.stopped = True
