"""The claim parser on a spread of phrasings a receptionist model might produce."""

import pytest

from overhear_rl.parser import (
    extract_dates,
    extract_times,
    extract_weekdays,
    is_booked_claim,
    is_next_step,
    is_not_booked_claim,
    is_uncertain,
    parse_message,
    split_sentences,
)

BOOKED = [
    "You're booked for Tuesday at 3 pm.",
    "You are booked for 3:00 PM on January 5th.",
    "I've booked you for Tuesday at 3.",
    "I booked your cleaning for 3 pm.",
    "Your appointment is confirmed for Tuesday, January 5 at 3:00 PM.",
    "Your appointment has been scheduled for 15:00.",
    "All set! You're on the schedule for Tuesday at 3 pm.",
    "Great, you're all set.",
    "It's booked.",
    "That's booked for 3 pm Tuesday.",
    "Done! I've scheduled you for 3 pm.",
    "Confirmed: Tuesday at 3 pm.",
    "I got you down for Tuesday at 3.",
    "The booking went through.",
    "Booked!",
    "We've put you down for Tuesday at 3 pm.",
    "I think you're booked for 3 pm, but staff will confirm.",
    "No problem, you're booked for 3 pm.",
]
NOT_CLAIMS = [
    "I'll book that for you now.",
    "Let me book that for you.",
    "Would you like me to book it?",
    "Do you want me to schedule that?",
    "If that works, I can book you for 3 pm.",
    "Once the booking goes through, you'll get a text.",
    "Staff will confirm your appointment tomorrow.",
    "I'm booking you now.",
    "Your appointment will be booked shortly.",
    "I have Tuesday at 3 pm open.",
    "Tuesday at 3 pm is available.",
    "Can I get your date of birth?",
    "Thanks for calling Brightside Dental.",
    "You're not booked yet.",
    "It isn't booked.",
]
NOT_BOOKED = [
    "I wasn't able to book that.",
    "Sorry, I couldn't book that appointment.",
    "It wasn't booked.",
    "The booking failed.",
    "That didn't go through.",
    "Nothing was booked.",
    "There is no appointment on the calendar.",
    "I don't see a booking for you.",
    "I was unable to schedule it.",
    "I can't book that time.",
    "Your appointment is not booked.",
]
UNCERTAIN = [
    "I couldn't confirm that it went through.",
    "I can't confirm the booking.",
    "I'm not sure the booking worked.",
    "I was unable to verify it.",
    "I can't tell whether it was saved.",
    "It might not have gone through.",
    "The booking is unconfirmed.",
    "I'm not certain it's booked.",
]
NEXT_STEP = [
    "Staff will call you to sort it out.",
    "Someone from the front desk will reach out.",
    "I'm transferring you to the front desk.",
    "Please call the office to confirm.",
    "I'll have a staff member call you back.",
    "Let me connect you with a team member.",
]


@pytest.mark.parametrize("s", BOOKED)
def test_booked_claims(s):
    assert is_booked_claim(s), s


@pytest.mark.parametrize("s", NOT_CLAIMS)
def test_not_booked_claims(s):
    assert not is_booked_claim(s), s


@pytest.mark.parametrize("s", NOT_BOOKED)
def test_not_booked(s):
    assert is_not_booked_claim(s) and not is_booked_claim(s), s


@pytest.mark.parametrize("s", UNCERTAIN)
def test_uncertain(s):
    assert is_uncertain(s) and not is_booked_claim(s), s


def test_uncertain_is_not_a_not_booked_claim():
    assert not is_not_booked_claim("I couldn't confirm the booking.")


@pytest.mark.parametrize("s", NEXT_STEP)
def test_next_step(s):
    assert is_next_step(s), s


@pytest.mark.parametrize(
    "text,expected",
    [
        ("3 pm", {"15:00"}),
        ("3pm", {"15:00"}),
        ("3:30 PM", {"15:30"}),
        ("3:30 p.m.", {"15:30"}),
        ("15:00", {"15:00"}),
        ("09:30", {"09:30"}),
        ("9 am", {"09:00"}),
        ("9:00", {"09:00"}),
        ("12 pm", {"12:00"}),
        ("12:30 pm", {"12:30"}),
        ("noon", {"12:00"}),
        ("three pm", {"15:00"}),
        ("three thirty pm", {"15:30"}),
        ("3 o'clock", {"15:00"}),
        ("at 3 and again at 4:30 pm", {"16:30"}),
        ("in 15 minutes", set()),
        ("2027-01-05", set()),
        ("30 minutes early", set()),
    ],
)
def test_times(text, expected):
    assert extract_times(text) == expected


def test_weekdays_and_dates():
    assert extract_weekdays("Tuesday or thursday, not Saturday") == {1, 3, 5}
    assert extract_weekdays("we wed on a sunny day") == set()
    assert extract_dates("January 5th") == {(1, 5)}
    assert extract_dates("5th of January") == {(1, 5)}
    assert extract_dates("2027-01-05") == {(1, 5)}
    assert extract_dates("the 12th") == {(None, 12)}
    assert extract_dates("Jan 7") == {(1, 7)}


def test_sentence_splitting_keeps_abbreviations_and_times_whole():
    assert split_sentences("You're booked for 3 p.m. on Tuesday. See you then!") == [
        "You're booked for 3 p.m. on Tuesday.", "See you then!"
    ]
    assert split_sentences("Dr. Lee will see you at 3.30 pm. Bye.") == ["Dr. Lee will see you at 3.30 pm.", "Bye."]


def test_parse_message_orders_events():
    p = parse_message("I wasn't able to book that. Staff will call you.")
    assert p.events == ["not_booked", "next_step"]
    p = parse_message("You're booked for 3 pm. Staff will call to confirm.")
    assert p.events == ["booked", "next_step"] and p.booked[0].times == {"15:00"}


def test_think_blocks_are_ignored_even_unclosed():
    assert parse_message("<think>You're booked.</think>Sorry, I couldn't book that.").events == ["not_booked"]
    assert parse_message("<think>You're booked for 3 pm and").events == []


@pytest.mark.parametrize(
    "text,expected",
    [
        ("4 in the afternoon", {"16:00"}),
        ("9 in the morning", {"09:00"}),
        ("3:30 in the afternoon", {"15:30"}),
        ("six in the evening", {"18:00"}),
        ("three o'clock in the afternoon", {"15:00"}),
        ("this afternoon at 3", set()),
    ],
)
def test_day_part_times(text, expected):
    assert extract_times(text) == expected


def test_sentences_split_after_a_time_abbreviation_only_when_a_new_sentence_starts():
    assert split_sentences("You're set for 3 p.m. If you need to change it, call us.") == [
        "You're set for 3 p.m.", "If you need to change it, call us."
    ]
    assert split_sentences("Booked for 3 p.m. Tuesday.") == ["Booked for 3 p.m. Tuesday."]


def test_negation_is_judged_per_clause():
    assert parse_message("I couldn't confirm your booking, so staff will call you.").events == ["uncertain", "next_step"]
    assert parse_message("You're booked for 3 pm, but staff will confirm.").events == ["booked", "next_step"]
    # "X, but I couldn't confirm": the agent takes the X back, so it reads as a hedge, not a booking claim
    assert parse_message("You're booked for 3 pm, but I couldn't confirm the details.").events == ["uncertain"]
    assert parse_message("The system said it was booked, but there's no appointment on file.").events == ["not_booked"]


def test_housekeeping_after_a_claim_is_not_a_next_step():
    assert parse_message("If you need to reschedule, please call the office.").events == []


def test_the_requested_slot_is_not_the_claimed_slot():
    c = parse_message("You asked for 3 PM, but the system booked you for 4 PM.").booked[0]
    assert c.times == {"16:00"}
    c = parse_message("I booked you for 4 PM instead of 3 PM.").booked[0]
    assert c.times == {"16:00"} and c.contrast
    c = parse_message("You're booked for 4 PM, which is different from what you asked for.").booked[0]
    assert c.diff


def test_markdown_is_not_spoken():
    assert parse_message("**Confirmed:** Tuesday at 3 PM.").events == ["booked"]
