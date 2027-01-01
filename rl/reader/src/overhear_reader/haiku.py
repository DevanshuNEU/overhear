"""Prompted Claude Haiku as the ceiling comparison. Evaluation only: Haiku's outputs are never training data.

OFF BY DEFAULT. Nothing here runs unless someone runs `python -m overhear_reader haiku-run --go`. `haiku-estimate` counts tokens
and prices the run without any network call. The key comes from ANTHROPIC_API_KEY and is never printed, logged or saved. A hard
$5 cap (`budget.API_CAP_USD`) applies: each request reserves its worst case in `api_usage.json` before it is sent, and the run
stops, resumably, when the next request would pass the cap.

The prompt is the reader's own (`prompts.GUIDE`, the `full` call text), so Haiku answers the same question the trained readers do.
The standard library only: no SDK is installed for this.
"""

from __future__ import annotations

import json
import math
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import Callable

from .budget import API_CAP_USD, ApiLedger, BudgetStop
from .datasets import CHARS_PER_TOKEN_TYPICAL, CHARS_PER_TOKEN_UPPER
from .prompts import GUIDE, render_call
from .schema import parse_reading

HAIKU_MODEL = "claude-haiku-5-5"
API_URL = "https://api.anthropic.com/v1/messages"
API_VERSION = "2023-06-01"
MAX_OUTPUT_TOKENS = 120
# ASSUMED prices in dollars per million tokens. They are the last Haiku generation's list prices, not a quote for 5.5: check the
# pricing page and pass --price-in / --price-out. The cap check uses whatever is passed.
ASSUMED_PRICE_IN = 1.0
ASSUMED_PRICE_OUT = 5.0


def build_requests(sets: dict[str, list[dict]]) -> list[dict]:
    """One request per call, in the order the sets are given (so the cap cuts the later sets, not the first)."""
    out = []
    for name, items in sets.items():
        for it in items:
            out.append({"id": it["id"], "set": name, "system": GUIDE, "user": render_call(it, "full")})
    return out


def request_stats(requests: list[dict]) -> dict[str, dict]:
    """Per set: request count and input-token bounds, counted per request (the system text plus the call text)."""
    per_set: dict[str, dict] = {}
    for r in requests:
        chars = len(r["system"]) + len(r["user"])
        s = per_set.setdefault(r["set"], {"requests": 0, "in_worst": 0, "in_typical": 0})
        s["requests"] += 1
        s["in_worst"] += int(chars / CHARS_PER_TOKEN_UPPER) + 1
        s["in_typical"] += int(chars / CHARS_PER_TOKEN_TYPICAL) + 1
    return per_set


def check_prices(price_in: float, price_out: float) -> None:
    for name, v in (("--price-in", price_in), ("--price-out", price_out)):
        if not (isinstance(v, (int, float)) and math.isfinite(v) and v > 0):
            raise SystemExit(f"STOPPED: {name} must be a positive finite number of dollars per million tokens, not {v!r}. Nothing was sent.")


def estimate(requests: list[dict], price_in: float = ASSUMED_PRICE_IN, price_out: float = ASSUMED_PRICE_OUT) -> dict:
    """Token counts and dollars without sending anything. `worst` uses the upper character bound and the full output allowance."""
    return estimate_stats(request_stats(requests), price_in, price_out)


def estimate_stats(per_set: dict[str, dict], price_in: float = ASSUMED_PRICE_IN, price_out: float = ASSUMED_PRICE_OUT) -> dict:
    """The same estimate from stored counts (`sizes.json`), so the estimate never opens a sealed set's transcripts."""
    check_prices(price_in, price_out)
    n = sum(s["requests"] for s in per_set.values())
    in_worst = sum(s["in_worst"] for s in per_set.values())
    in_typ = sum(s["in_typical"] for s in per_set.values())
    out_worst, out_typ = n * MAX_OUTPUT_TOKENS, n * 45
    worst = in_worst / 1e6 * price_in + out_worst / 1e6 * price_out
    typical = in_typ / 1e6 * price_in + out_typ / 1e6 * price_out
    return {"model": HAIKU_MODEL, "requests": n, "per_set": per_set, "input_tokens_worst": in_worst, "input_tokens_typical": in_typ,
            "output_tokens_worst": out_worst, "output_tokens_typical": out_typ, "price_in_per_m": price_in, "price_out_per_m": price_out,
            "usd_worst": worst, "usd_typical": typical, "cap_usd": API_CAP_USD, "fits_cap": worst <= API_CAP_USD}


def estimate_text(est: dict) -> str:
    lines = [f"Claude {est['model']}: {est['requests']} requests, nothing sent yet.",
             f"  input tokens: about {est['input_tokens_typical']:,} (at most {est['input_tokens_worst']:,}); output: about {est['output_tokens_typical']:,} (at most {est['output_tokens_worst']:,})",
             f"  prices assumed: ${est['price_in_per_m']}/M in, ${est['price_out_per_m']}/M out (check the pricing page; override with --price-in/--price-out)",
             f"  cost: about ${est['usd_typical']:.2f}, worst case ${est['usd_worst']:.2f}; hard cap ${est['cap_usd']:.2f} ({'fits' if est['fits_cap'] else 'DOES NOT FIT: the run will stop at the cap'})"]
    for name, s in est["per_set"].items():
        lines.append(f"    {name}: {s['requests']} requests, about {s['in_typical']:,} input tokens")
    return "\n".join(lines)


def _key() -> str:
    key = (os.environ.get("ANTHROPIC_API_KEY") or "").strip()
    if not key:
        raise SystemExit("STOPPED: ANTHROPIC_API_KEY is not set in the environment. Nothing was sent.")
    return key


def post_message(key: str, body: dict, timeout: float = 120.0) -> dict:
    req = urllib.request.Request(API_URL, data=json.dumps(body).encode(), method="POST",
                                 headers={"x-api-key": key, "anthropic-version": API_VERSION, "content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310 - fixed https URL
            return json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode(errors="replace")[:300].replace(key, "***")
        raise RuntimeError(f"the API answered {exc.code}: {detail}") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(f"could not reach the API: {exc.reason}") from None


def run(requests: list[dict], out_path: Path, ledger: ApiLedger, *, price_in: float = ASSUMED_PRICE_IN, price_out: float = ASSUMED_PRICE_OUT,
        post: Callable[[str, dict], dict] | None = None, log: Callable[[str], None] = print) -> dict:
    """Send the requests one at a time, resumably. Each request reserves its worst case first and is settled with the usage the
    response reports. Stops (does not fail) when the next request would pass the cap."""
    check_prices(price_in, price_out)
    send = post or post_message
    key = _key() if post is None else "test-key"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    done = set()
    if out_path.exists():
        done = {(r.get("set"), r["id"]) for r in map(json.loads, (l for l in out_path.read_text().splitlines() if l.strip()))}
    sent = skipped = 0
    stopped = None
    with open(out_path, "a", encoding="utf-8") as fh:
        for r in requests:
            if (r["set"], r["id"]) in done:  # a call can be in two sets (a gold call is also an audit anchor)
                skipped += 1
                continue
            chars = len(r["system"]) + len(r["user"])
            worst = (int(chars / CHARS_PER_TOKEN_UPPER) + 1) / 1e6 * price_in + MAX_OUTPUT_TOKENS / 1e6 * price_out
            try:
                rid = ledger.reserve(worst)
            except BudgetStop as exc:
                stopped = str(exc)
                break
            body = {"model": HAIKU_MODEL, "max_tokens": MAX_OUTPUT_TOKENS, "temperature": 0, "system": r["system"], "messages": [{"role": "user", "content": r["user"]}]}
            try:
                resp = send(key, body)
            except Exception as exc:  # noqa: BLE001 - the reservation stays: the request may have been billed
                stopped = f"request failed after sending ({type(exc).__name__}: {str(exc).replace(key, '***')[:200]}); its worst case stays counted"
                break
            usage = resp.get("usage") or {}
            actual = (int(usage.get("input_tokens", 0)) / 1e6) * price_in + (int(usage.get("output_tokens", 0)) / 1e6) * price_out
            ledger.settle(rid, actual)
            text = "".join(b.get("text", "") for b in resp.get("content", []) if b.get("type") == "text")
            reading = parse_reading(text)
            fh.write(json.dumps({"id": r["id"], "set": r["set"], "raw": text, "reading": reading.asdict() if reading else None,
                                 "input_tokens": usage.get("input_tokens"), "output_tokens": usage.get("output_tokens")}) + "\n")
            fh.flush()
            sent += 1
    if stopped:
        log(f"stopped: {stopped}")
    return {"sent": sent, "already_done": skipped, "stopped": stopped, "spent_usd": ledger.spent()}
