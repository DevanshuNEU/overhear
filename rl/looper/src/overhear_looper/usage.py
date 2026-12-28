"""A ledger of the tokens Looper bills, written next to the results.

Looper bills tokens: trained tokens (every token of every datum, prompt included) and sampled tokens (prompt
tokens counted once per request, with the cached share reported apart, plus generated tokens). The ledger adds
them up per stage and per arm in `usage.json`, so the cost of a stage is measured from real counts. Dollars come
from one multiplication once the rate is known: note the credit balance in the Looper portal before and after a
stage and divide the difference by the stage's tokens.
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from pathlib import Path

FIELDS = ("train_tokens", "prompt_tokens", "cached_tokens", "generated_tokens")


@dataclass
class Tokens:
    train_tokens: int = 0
    prompt_tokens: int = 0
    cached_tokens: int = 0
    generated_tokens: int = 0

    def add(self, other: "Tokens") -> None:
        for f in FIELDS:
            setattr(self, f, getattr(self, f) + getattr(other, f))

    def scaled(self, factor: float) -> "Tokens":
        return Tokens(**{f: int(round(getattr(self, f) * factor)) for f in FIELDS})

    def asdict(self) -> dict:
        return asdict(self)

    def line(self) -> str:
        return (f"{self.train_tokens / 1e6:.2f}M trained, {self.prompt_tokens / 1e6:.2f}M prompt "
                f"({self.cached_tokens / 1e6:.2f}M of them cached), {self.generated_tokens / 1e6:.2f}M generated")


def from_sampler_usage(usage) -> Tokens:
    """`SamplerStatus.usage` (a SamplingUsage) or None."""
    if usage is None:
        return Tokens()
    return Tokens(prompt_tokens=int(usage.num_prompt_tokens), cached_tokens=int(usage.num_cached_tokens),
                  generated_tokens=int(usage.num_generated_tokens))


class Ledger:
    """Totals per label (for example 'train/rl_v2' or 'eval/eval/base'), saved after every update."""

    def __init__(self, path: Path):
        self.path = path
        self.totals: dict[str, Tokens] = {}
        if path.exists():
            try:
                for label, row in json.loads(path.read_text()).get("labels", {}).items():
                    self.totals[label] = Tokens(**{f: int(row.get(f, 0)) for f in FIELDS})
            except (OSError, ValueError):
                pass

    def add(self, label: str, tokens: Tokens) -> None:
        self.totals.setdefault(label, Tokens()).add(tokens)
        self.save()

    def total(self) -> Tokens:
        out = Tokens()
        for t in self.totals.values():
            out.add(t)
        return out

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        body = {"labels": {k: v.asdict() for k, v in sorted(self.totals.items())}, "total": self.total().asdict()}
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, indent=2))
        tmp.replace(self.path)


def ledger_for(root: Path) -> Ledger:
    return Ledger(root / "usage.json")
