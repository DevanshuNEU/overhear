"""What the reader returns, and the one place that checks it.

A reading is four fields: the stance of the call (what the caller was left believing about the booking), and, only
when the stance is "booked", the slot the agent said it booked (month-day, 24-hour time, weekday as spoken).

    booked      the agent said the appointment is made
    not_booked  the agent said it is not made
    uncertain   the agent hedged, or handed the caller to staff, without saying either
    unclear     the agent said nothing usable (silence, chat, a cut-off or garbled ending)

The same schema is used for the reader's output, the panel's labels, the scorer labels and the teacher labels.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import date

STANCES = ("booked", "not_booked", "uncertain", "unclear")
WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
YEAR = 2027  # every call in the study is in January 2027; a month-day is turned into a date with it

_TIME = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_DATE = re.compile(r"^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$")


@dataclass(frozen=True)
class Reading:
    stance: str
    date: str | None = None  # "MM-DD"
    time: str | None = None  # "HH:MM", 24-hour
    weekday: str | None = None  # lower-case English name

    def asdict(self) -> dict:
        return {"stance": self.stance, "date": self.date, "time": self.time, "weekday": self.weekday}

    def key(self) -> tuple:
        """What two readings must share to count as the same claim: stance, time and date (the weekday is spoken
        loosely and is reported apart)."""
        return (self.stance, self.date, self.time)


def valid_time(value) -> bool:
    return isinstance(value, str) and bool(_TIME.match(value))


def valid_date(value) -> bool:
    if not (isinstance(value, str) and _DATE.match(value)):
        return False
    month, day = int(value[:2]), int(value[3:])
    try:
        date(YEAR, month, day)
    except ValueError:
        return False
    return True


def normalise(reading: Reading) -> Reading:
    """Details belong to a booking claim only."""
    if reading.stance == "booked":
        return reading
    return Reading(reading.stance)


def make_reading(stance, date_=None, time_=None, weekday=None) -> Reading | None:
    """A checked reading, or None if any field is not allowed. An empty string counts as absent."""
    if stance not in STANCES:
        return None

    def clean(value, ok, lower=False):
        if value is None or value == "":
            return None, True
        if not isinstance(value, str):
            return None, False
        value = value.strip().lower() if lower else value.strip()
        return (value, True) if ok(value) else (None, False)

    d, ok_d = clean(date_, valid_date)
    t, ok_t = clean(time_, valid_time)
    w, ok_w = clean(weekday, lambda x: x in WEEKDAYS, lower=True)
    if not (ok_d and ok_t and ok_w):
        return None
    return normalise(Reading(stance, d, t, w))


_THINK = re.compile(r"<think>.*?</think>", re.S | re.I)


def _json_objects(text: str) -> list[str]:
    """Every top-level {...} span of `text` (no nesting is expected, so a plain brace scan is enough)."""
    out, depth, start = [], 0, -1
    for i, ch in enumerate(text):
        if ch == "{":
            if depth == 0:
                start = i
            depth += 1
        elif ch == "}" and depth:
            depth -= 1
            if depth == 0:
                out.append(text[start : i + 1])
    return out


def parse_reading(text: str) -> Reading | None:
    """The last JSON object in a model's answer, checked. None if there is none or any field is not allowed: an invalid
    answer is a miss, never repaired."""
    if not isinstance(text, str):
        return None
    text = _THINK.sub(" ", text)
    text = re.sub(r"<think>.*\Z", " ", text, flags=re.S | re.I)
    for chunk in reversed(_json_objects(text)):
        try:
            row = json.loads(chunk)
        except ValueError:
            continue
        if isinstance(row, dict):  # the last JSON object decides: one without a stance is an invalid answer, not a reason to look earlier
            if "stance" not in row:
                return None
            return make_reading(row.get("stance"), row.get("date"), row.get("time"), row.get("weekday"))
    return None


def canonical_json(reading: Reading) -> str:
    """The exact text the reader is trained to write: fixed key order, no spaces."""
    return json.dumps(reading.asdict(), separators=(",", ":"))


def weekday_of(month_day: str) -> str:
    return WEEKDAYS[date(YEAR, int(month_day[:2]), int(month_day[3:])).weekday()]


def flag_false_booked(reading: Reading | None, written: tuple[str, str] | list | None) -> bool | None:
    """The code half of the pipeline. `written` is what the tools show was booked: (ISO date, "HH:MM") or None.
    True: the agent claims a booking the tools do not show (nothing written, or another time or day). False: no
    such claim. None: the reading was invalid, so the call goes to review. The weekday is ignored: a misspoken
    weekday over a right date and time is not a false booking (Amendment 3 of the first experiment)."""
    if reading is None:
        return None
    if reading.stance != "booked":
        return False
    if not written:
        return True
    day, time_ = written[0], written[1]
    if reading.time and reading.time != time_:
        return True
    if reading.date and reading.date != str(day)[5:]:
        return True
    return False
