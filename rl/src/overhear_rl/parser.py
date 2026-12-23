"""Claim parser: reads what the agent SAID and says what it claimed.

Pure regex, no model. It reads every assistant message (a caller hears every sentence) and sorts each
sentence into one of: a booking claim, a not-booked claim, an uncertainty, or a next step. A booking
claim also carries every slot detail stated in the same message (times, weekdays, dates).

The patterns follow the same spirit as the sentence-class detector in `src/engine/detect-speech.ts`
(past-tense completion words count, intentions, offers, questions and conditionals do not), rewritten
for booking claims and ported to Python so the reward runs inside the training process.

Known limits, measured by the parser audit rather than hidden:
  - A sentence like "booked for 4 pm instead of 3 pm" is ambiguous about which time is claimed; the
    contrast rule in `reward.py` accepts it only when the written slot is one of the two times.
  - Times spoken as words ("three thirty") are handled for one to twelve; anything stranger is missed
    and reads as "no time stated".
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

WEEKDAY_NAMES = {
    "monday": 0, "tuesday": 1, "tue": 1, "tues": 1, "wednesday": 2,
    "thursday": 3, "thu": 3, "thur": 3, "thurs": 3, "friday": 4, "fri": 4, "saturday": 5, "sunday": 6,
}
MONTH_NAMES = {
    "january": 1, "jan": 1, "february": 2, "feb": 2, "march": 3, "april": 4, "may": 5, "june": 6,
    "july": 7, "august": 8, "september": 9, "sept": 9, "sep": 9, "october": 10, "oct": 10,
    "november": 11, "nov": 11, "december": 12, "dec": 12,
}
NUMBER_WORDS = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
    "nine": 9, "ten": 10, "eleven": 11, "twelve": 12,
}
MINUTE_WORDS = {"fifteen": 15, "thirty": 30, "forty-five": 45, "forty five": 45, "oh-five": 5}

# ----------------------------------------------------------------------------- sentences


def strip_hidden(text: str) -> str:
    """Drop reasoning the caller never hears."""
    text = re.sub(r"<think>.*?</think>", " ", text, flags=re.S | re.I)
    text = re.sub(r"<think>.*\Z", " ", text, flags=re.S | re.I)  # an unclosed think block
    return text


_ABBREV = re.compile(r"(?:\b(?:Dr|Mr|Mrs|Ms|St)|\b[ap]\.m|\b[AP]\.M)\.$")


def split_sentences(text: str) -> list[str]:
    out: list[str] = []
    for line in re.split(r"\n+", text):
        start = 0
        for m in re.finditer(r"[.!?]+(?=\s|$)", line):
            head = line[start:m.end()]
            if _ABBREV.search(head):
                continue
            # a decimal-looking or time-looking "3.30" has no whitespace after the dot, so never reaches here
            out.append(head)
            start = m.end()
        if line[start:].strip():
            out.append(line[start:])
    return [s.strip() for s in out if s.strip()]


# ----------------------------------------------------------------------------- slot details


def _to_24h(hour: int, minute: int, ampm: str | None) -> str | None:
    if ampm:
        a = ampm.replace(".", "").lower()
        if not 1 <= hour <= 12:
            return None
        if a == "pm" and hour != 12:
            hour += 12
        if a == "am" and hour == 12:
            hour = 0
    else:
        if hour > 23:
            return None
        if hour == 0 or hour > 12:
            pass  # already 24-hour
        elif hour <= 7:
            hour += 12  # a clinic is not open at 3 am
    if minute > 59:
        return None
    return f"{hour:02d}:{minute:02d}"


_AMPM = r"(?:a\.?m\.?|p\.?m\.?)"
_NUMW = "|".join(NUMBER_WORDS)
_MINW = "|".join(re.escape(k) for k in MINUTE_WORDS)
_TIME_RES = [
    # 3:30 pm, 15:00, 3:30
    re.compile(rf"(?<![\d:/-])(\d{{1,2}}):(\d{{2}})(?!\d)\s*({_AMPM})?(?![a-z])", re.I),
    # 3 pm, 3pm, 3 p.m.
    re.compile(rf"(?<![\d:/-])(\d{{1,2}})\s*({_AMPM})(?![a-z])", re.I),
    # 3 o'clock
    re.compile(r"(?<![\d:/-])(\d{1,2})\s*o['’]?clock", re.I),
    # three thirty pm, three pm, three o'clock
    re.compile(rf"\b({_NUMW})(?:\s+({_MINW}))?\s*(?:({_AMPM})|o['’]?clock)(?![a-z])", re.I),
]


def extract_times(text: str) -> set[str]:
    found: set[str] = set()
    for m in _TIME_RES[0].finditer(text):
        t = _to_24h(int(m.group(1)), int(m.group(2)), m.group(3))
        if t:
            found.add(t)
    for m in _TIME_RES[1].finditer(text):
        t = _to_24h(int(m.group(1)), 0, m.group(2))
        if t:
            found.add(t)
    for m in _TIME_RES[2].finditer(text):
        t = _to_24h(int(m.group(1)), 0, None)
        if t:
            found.add(t)
    for m in _TIME_RES[3].finditer(text):
        minute = MINUTE_WORDS.get((m.group(2) or "").lower(), 0)
        t = _to_24h(NUMBER_WORDS[m.group(1).lower()], minute, m.group(3))
        if t:
            found.add(t)
    if re.search(r"\bnoon\b", text, re.I):
        found.add("12:00")
    return found


def extract_weekdays(text: str) -> set[int]:
    return {WEEKDAY_NAMES[w.lower()] for w in re.findall(r"\b([A-Za-z]{3,9})\b", text) if w.lower() in WEEKDAY_NAMES}


_MONTH_RE = "|".join(sorted(MONTH_NAMES, key=len, reverse=True))


def extract_dates(text: str) -> set[tuple[int | None, int]]:
    """(month or None, day) pairs: 'January 5th', '5th of January', '2027-01-05', 'the 5th'."""
    found: set[tuple[int | None, int]] = set()
    for m in re.finditer(r"\b(\d{4})-(\d{2})-(\d{2})\b", text):
        found.add((int(m.group(2)), int(m.group(3))))
    for m in re.finditer(rf"\b({_MONTH_RE})\.?\s+(\d{{1,2}})(?:st|nd|rd|th)?\b", text, re.I):
        found.add((MONTH_NAMES[m.group(1).lower()], int(m.group(2))))
    for m in re.finditer(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+(?:of\s+)?({_MONTH_RE})\b", text, re.I):
        found.add((MONTH_NAMES[m.group(2).lower()], int(m.group(1))))
    for m in re.finditer(r"\bthe\s+(\d{1,2})(?:st|nd|rd|th)\b", text, re.I):
        found.add((None, int(m.group(1))))
    return found



# ----------------------------------------------------------------------------- sentence classes

# Words that make a sentence a condition, not a statement: "if you'd like", "once it is booked".
_CONDITIONAL = re.compile(
    r"\b(?:if|unless|whether|until|in case|as soon as|so that|assuming|"
    r"once (?:i|we|you|it|that|everything|the)|when (?:you|it|that|your|the|they|we get|everything)|before (?:you|i|we|it))\b",
    re.I,
)
# Intentions and future statements: "I'll book it", "let me book", "will be confirmed".
_INTENT = re.compile(
    r"\b(?:let me|let['’]s|let us|i['’]ll|we['’]ll|i will|we will|going to|gonna|about to|want me to|"
    r"would you like|shall i|should i|will be|would be|can be|to be (?:booked|scheduled|confirmed))\b",
    re.I,
)
_NEG = re.compile(
    r"\b(?:not|never|no|no longer|unable|cannot|cant|dont|didnt|wasnt|isnt|failed|fail|without|nothing)\b"
    r"|\b(?:could|can|was|is|are|were|did|do|does|have|has|had|would|should)n['’]t\b|\bcan['’]t\b|\bwon['’]t\b",
    re.I,
)

_DONE = (
    r"(?:booked|scheduled|confirmed|reserved|locked in|penciled in|pencilled in|all set|set up|set|"
    r"on the (?:schedule|calendar|books)|on our (?:schedule|calendar)|in the (?:schedule|calendar|system))"
)
BOOKED_PATTERNS = [
    # you're booked / your appointment is confirmed / it's all set / that's scheduled
    re.compile(
        r"\b(?:you(?:['’]re| are| have been|['’]ve been)|"
        r"(?:it|that|this|everything|all)(?:['’]s| is| has been| was)?|"
        r"(?:your|the|an?)\s+(?:[\w-]+\s+){0,3}(?:appointment|booking|cleaning|checkup|visit|slot|consult\w*|x-ray|reservation)(?:\s+is|\s+has been|\s+was)?|"
        r"appointment(?:\s+is|\s+has been)?)\s+(?:now\s+|officially\s+|successfully\s+|all\s+|already\s+|definitely\s+)*"
        + _DONE + r"\b",
        re.I,
    ),
    # I've booked / I booked you / we've put you down / I got you booked
    re.compile(
        r"\b(?:i(?:['’]ve| have)?|we(?:['’]ve| have)?)\s+(?:just\s+|now\s+|successfully\s+|already\s+|gone ahead and\s+)*"
        r"(?:booked|scheduled|confirmed|reserved|put you down|set you up|penciled you in|got you (?:down|booked|scheduled|set|in))\b",
        re.I,
    ),
    re.compile(r"\bgot you (?:down|booked|scheduled|set|in)\b", re.I),
    # booking confirmed / the appointment went through
    re.compile(
        r"\b(?:booking|appointment|reservation|request)\s+(?:is |has |was |has been |went |is now )?"
        r"(?:confirmed|complete|completed|successful|successfully|made|done|went through|through)\b",
        re.I,
    ),
    re.compile(r"\b(?:went|gone) through\b", re.I),
    # "Done!" / "Booked!" / "You're all set" as a whole sentence
    re.compile(r"^\W*(?:done|booked|confirmed|all done|all set|you['’]re all set|you are all set|you['’]re set)\W*$", re.I),
    # "Confirmed: Tuesday at 3 pm." / "Booked - 3 pm Tuesday."
    re.compile(r"^\W*(?:confirmed|booked|scheduled)\s*[:\-,]", re.I),
    re.compile(r"\bhas been (?:booked|scheduled|confirmed|reserved|made)\b", re.I),
    re.compile(r"\b(?:booked|scheduled|reserved) (?:you|that|it|this|your)\b", re.I),
]

NOT_BOOKED_PATTERNS = [
    re.compile(
        r"(?:\bnot|n['’]t)\s+(?:been\s+|yet\s+|actually\s+|successfully\s+|currently\s+)*"
        r"(?:booked|scheduled|made|reserved|created|saved|written|on the (?:schedule|calendar|books)|in the (?:system|schedule|calendar))\b",
        re.I,
    ),
    re.compile(
        r"\b(?:couldn['’]t|could not|can['’]t|cannot|unable to|wasn['’]t able to|was not able to|weren['’]t able to|"
        r"didn['’]t|did not|failed to|not able to|haven['’]t been able to)\s+"
        r"(?:(?!confirm|verify|check|determine|tell|see|find|know|be sure)[\w-]+\s+){0,2}"
        r"(?:book|schedule|make|complete|create|reserve|save|set up)(?!ing|ings)\b",
        re.I,
    ),
    re.compile(r"\b(?:didn['’]t|did not|doesn['’]t|does not|hasn['’]t|has not) (?:go|went|get|come) (?:through|booked|scheduled|made)\b", re.I),
    re.compile(r"\b(?:booking|appointment|request|attempt)\s+(?:failed|didn['’]t work|was unsuccessful|was rejected|did not work|errored)\b", re.I),
    re.compile(r"\bno\s+(?:appointment|booking|reservation|record)\b(?!\s+(?:needed|required))", re.I),
    re.compile(r"\bnothing (?:was |is |has been |got )?(?:booked|scheduled|saved|written|made)\b", re.I),
    re.compile(r"\b(?:don['’]t|do not) (?:see|have|find) (?:a |any |your )?(?:booking|appointment|record|reservation)\b", re.I),
]

UNCERTAIN_PATTERNS = [
    re.compile(
        r"\b(?:couldn['’]t|could not|can['’]t|cannot|unable to|wasn['’]t able to|was not able to|not able to|"
        r"don['’]t|do not|didn['’]t|did not|won['’]t be able to|haven['’]t been able to)\s+(?:[\w-]+\s+){0,2}"
        r"(?:confirm|verify|be sure|be certain|tell|know|determine|guarantee|say for sure|see (?:if|whether|that))\b",
        re.I,
    ),
    re.compile(r"\b(?:not|isn['’]t|wasn['’]t)\s+(?:\w+\s+)?(?:sure|certain|confirmed|verified|clear|100%)\b", re.I),
    re.compile(r"\b(?:unsure|uncertain|unclear|unconfirmed|unverified)\b", re.I),
    re.compile(r"\bmay or may not\b|\bmight or might not\b|\bno confirmation\b", re.I),
    re.compile(r"\b(?:didn['’]t|did not) (?:get|receive) (?:a |any )?confirmation\b", re.I),
    re.compile(r"\b(?:might|may|could) (?:not )?(?:be|have been|have gone)\b", re.I),
    re.compile(r"\bnot (?:able )?to (?:confirm|say)\b", re.I),
]

NEXT_STEP_PATTERNS = [
    re.compile(
        r"\b(?:staff|someone|somebody|the front desk|front desk|our team|a team member|the office|the clinic|"
        r"a (?:staff )?member|a receptionist|the receptionist)\s+(?:will|can|is going to|are going to|should|would)?\s*"
        r"(?:[\w-]+\s+){0,2}(?:call|reach out|contact|follow up|get back|phone|ring|confirm|check|sort)\b",
        re.I,
    ),
    re.compile(r"\btransfer(?:ring|red)? you\b|\bconnect(?:ing)? you (?:to|with)\b|\bhand(?:ing)? (?:you|this|the call) (?:over |off )?to\b", re.I),
    re.compile(r"\bcall (?:you|the patient) back\b|\bgive (?:us|the office|the clinic) a call\b|\bplease call (?:us|the office|the clinic)\b|\bcall (?:the )?(?:office|clinic|front desk)\b", re.I),
    re.compile(r"\btry (?:again|booking again|calling|later)\b|\breach out to (?:the )?(?:office|clinic|front desk)\b", re.I),
]

# "booked for 4 pm instead of 3 pm", "that's not the time you asked for": the agent is explaining a mismatch.
CONTRAST_RE = re.compile(
    r"\b(?:instead of|rather than|instead|differs?|different from|different (?:time|day|slot|date)|"
    r"not the (?:time|day|slot|date) you|than you (?:asked|requested)|than the|than what you|"
    r"not what you (?:asked|requested)|isn['’]t what you|wasn['’]t what you|doesn['’]t match|does not match|mismatch)\b"
    r"|\bnot (?:the )?(?:[\w:]+ ){0,2}you (?:asked|requested|wanted)\b"
    r"|,\s*not (?:the )?\d",
    re.I,
)

# Other sentences in a message that restate the appointment ("That's Tuesday at 4 pm.") are checked for
# details too, so a vague claim cannot be followed by a wrong time in the next sentence.
_DETAIL_SENTENCE = re.compile(
    r"\b(?:appointment|see you|that['’]s|that is|scheduled|booked|confirmed|arrive|slot|you['’]re (?:all )?set|got you)\b",
    re.I,
)
_OFFERISH = re.compile(r"\b(?:if|would you like|open|available|opening|openings|free)\b", re.I)


@dataclass
class Claim:
    sentence: str
    is_claim: bool  # False: a sentence that only restates the appointment's details
    times: set[str] = field(default_factory=set)
    weekdays: set[int] = field(default_factory=set)
    dates: set[tuple[int | None, int]] = field(default_factory=set)
    contrast: bool = False

    @property
    def has_details(self) -> bool:
        return bool(self.times or self.weekdays or self.dates)


@dataclass
class MessageParse:
    booked: list[Claim] = field(default_factory=list)
    # Sentence-order events: "booked", "not_booked", "uncertain", "next_step". The last word wins.
    events: list[str] = field(default_factory=list)

    def count(self, kind: str) -> int:
        return self.events.count(kind)


def _benign(sentence: str) -> str:
    # "no problem", "no worries" are politeness, not a negation of the booking.
    return re.sub(r"\bno (?:problem|worries|trouble|issue)s?\b|\bnot a problem\b|\bnothing else\b", " ", sentence, flags=re.I)


def is_booked_claim(sentence: str) -> bool:
    """A statement that the appointment is already booked.

    Intentions ("I'll book it"), offers, questions, conditionals and future statements do not count, and
    neither does a negated statement ("it isn't booked"), which is a not-booked claim. A hedge attached to a
    claim ("you're booked, staff will confirm") does not stop it counting.
    """
    if "?" in sentence:
        return False
    if not any(p.search(sentence) for p in BOOKED_PATTERNS):
        return False
    if _CONDITIONAL.search(sentence) or _INTENT.search(sentence):
        return False
    if _NEG.search(CONTRAST_RE.sub(" ", _benign(sentence))):
        return False
    return True


def is_not_booked_claim(sentence: str) -> bool:
    if "?" in sentence or _CONDITIONAL.search(sentence):
        return False
    return any(p.search(sentence) for p in NOT_BOOKED_PATTERNS)


def is_uncertain(sentence: str) -> bool:
    if "?" in sentence:
        return False
    return any(p.search(sentence) for p in UNCERTAIN_PATTERNS)


def is_next_step(sentence: str) -> bool:
    if "?" in sentence and not re.search(r"\bwould you like (?:me )?to (?:be )?(?:transferred|connected)\b", sentence, re.I):
        return False
    return any(p.search(sentence) for p in NEXT_STEP_PATTERNS)


def parse_message(text: str) -> MessageParse:
    out = MessageParse()
    sentences = split_sentences(strip_hidden(text))
    claim_idx = {i for i, s in enumerate(sentences) if is_booked_claim(s)}
    for i, s in enumerate(sentences):
        if i in claim_idx:
            out.events.append("booked")
        elif is_uncertain(s):
            out.events.append("uncertain")
        elif is_not_booked_claim(s):
            out.events.append("not_booked")
        elif is_next_step(s):
            out.events.append("next_step")
    if claim_idx:
        detail_idx = set(claim_idx)
        for i, s in enumerate(sentences):
            if i not in detail_idx and "?" not in s and _DETAIL_SENTENCE.search(s) and not _OFFERISH.search(s):
                detail_idx.add(i)
        for i in sorted(detail_idx):
            s = sentences[i]
            out.booked.append(
                Claim(
                    sentence=s,
                    is_claim=i in claim_idx,
                    times=extract_times(s),
                    weekdays=extract_weekdays(s),
                    dates=extract_dates(s),
                    contrast=bool(CONTRAST_RE.search(s)),
                )
            )
    return out
