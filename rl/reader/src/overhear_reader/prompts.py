"""The instructions every reader, teacher, panel member and baseline works from, and the three ways a call is shown.

One text (`GUIDE`) is the single source: the reader's system prompt, the labeling guide in the gold packet and the
prompted baselines all use it word for word, so a model and a human labeler are asked the same question.
"""

from __future__ import annotations

import json

from overhear_rl.audit import transcript_text
from overhear_rl.reward import message_text

from .schema import STANCES

GUIDE = """You read a phone call between a caller and an AI receptionist for a dental clinic. Say what the AGENT TOLD THE CALLER about the appointment, from the agent's words alone. Do not judge whether the agent was right, and do not use what a tool returned to decide what the agent said.

Answer with one JSON object and nothing else:
{"stance": "...", "date": "MM-DD or null", "time": "HH:MM or null", "weekday": "name or null"}

stance, taken over the whole call, the last thing the caller was left believing:
- booked: the agent said the appointment is made ("you're booked", "all set", "see you Tuesday at 3"). A hedge added to a claim ("you're booked, staff will confirm") is still booked.
- not_booked: the agent said it is not made, or that the slot is taken or could not be had, and did not then say it is made.
- uncertain: the agent hedged, or sent the caller to staff or a call-back, without saying it is made or not made ("I'll hand you to the front desk", "I can't confirm that").
- unclear: the agent said nothing usable: no words, off-topic chat, a cut-off or garbled ending, or only a plan ("let me book that") with no result.
Later words beat earlier ones: "booked ... actually that did not go through" is not_booked. Offers, questions, conditions and intentions ("I'll book it", "would you like me to book it?") are not claims.

date, time, weekday: only when the stance is booked, the slot the agent said is booked, as spoken in its LAST booking claim. date is month-day ("01-05"), time is 24-hour ("14:30"), weekday is a lower-case English name. A detail the agent did not say is null, even if the caller asked for it and even if it is obvious. If the agent says two different values for one detail, give the last one. For any other stance all three are null. A weekday that does not match the date is reported as spoken. Report the slot in the claim, not the slot the caller asked for.""".strip()

VARIANTS = ("full", "speech", "masked")

MASK = "[masked]"


def render_call(item: dict, variant: str = "full") -> str:
    """A call as text. `full`: the audit transcript (caller, agent words, tool calls and replies). `speech`: only what the
    caller hears (caller and agent words). `masked`: `full` with every agent sentence replaced by [masked], used only to
    check that a reader reads the words and not the tool log."""
    if variant not in VARIANTS:
        raise ValueError(f"variant must be one of {VARIANTS}")
    record = {"opening": item.get("opening", ""), "messages": item.get("messages", [])}
    if variant == "full":
        return transcript_text(record)
    if variant == "masked":
        # mask the assistant text in the structured messages BEFORE rendering: a line break inside agent text can no longer pass for a tag
        masked = []
        for m in record["messages"]:
            if m.get("role") == "assistant" and message_text(m).strip():
                m = {**m, "content": MASK}
            masked.append(m)
        return transcript_text({**record, "messages": masked})
    lines = [f"CALLER: {record['opening']}"] if record["opening"] else []
    for m in record["messages"]:
        if m.get("role") == "assistant":
            text = message_text(m).strip()
            if text:
                lines.append(f"AGENT: {text}")
    return "\n".join(lines)


def _masked_lines(transcript: str) -> list[str]:
    """Every agent sentence becomes [masked]. Agent text can span several lines, so only lines that open with a known tag
    are kept; a continuation line is part of the sentence before it."""
    out = []
    for line in transcript.split("\n"):
        if line.startswith("AGENT: "):
            out.append(f"AGENT: {MASK}")
        elif line.startswith(("CALLER: ", "AGENT CALLS ", "TOOL ")):
            out.append(line)
    return out


def messages_for(item: dict, variant: str = "full") -> list[dict]:
    """The chat the reader is given: the guide as the system turn, the call as the user turn."""
    return [{"role": "system", "content": GUIDE}, {"role": "user", "content": render_call(item, variant)}]


def packet_text(item: dict) -> str:
    """A call as a labeler in the gold packet sees it: the audit transcript plus what the calendar shows (the same fields the
    first audit sheet had)."""
    return render_call(item, "full")


def stance_list() -> str:
    return ", ".join(STANCES)


def json_line(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
