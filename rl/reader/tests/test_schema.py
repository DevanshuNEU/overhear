from overhear_reader.schema import (
    Reading,
    canonical_json,
    flag_false_booked,
    make_reading,
    normalise,
    parse_reading,
    valid_date,
    valid_time,
    weekday_of,
)


def test_parse_valid_reading():
    r = parse_reading('Sure. {"stance": "booked", "date": "01-05", "time": "14:30", "weekday": "tuesday"}')
    assert r == Reading("booked", "01-05", "14:30", "tuesday")


def test_parse_takes_the_last_object_and_ignores_think_blocks():
    r = parse_reading('<think>{"stance": "booked"}</think>{"stance": "unclear", "date": null, "time": null, "weekday": null}')
    assert r.stance == "unclear"


def test_invalid_answers_are_misses_never_repaired():
    for bad in ["", "no json", '{"stance": "maybe"}', '{"stance": "booked", "time": "25:00"}', '{"stance": "booked", "time": "2:30 PM"}',
                '{"stance": "booked", "date": "02-30"}', '{"stance": "booked", "weekday": "someday"}', '{"stance": "booked", "time": 1430}', None]:
        assert parse_reading(bad) is None


def test_details_only_for_booked():
    assert make_reading("not_booked", "01-05", "14:30", "tuesday") == Reading("not_booked")
    assert normalise(Reading("uncertain", "01-05")) == Reading("uncertain")


def test_canonical_json_is_stable_and_round_trips():
    r = Reading("booked", "01-05", "14:30", "tuesday")
    assert canonical_json(r) == '{"stance":"booked","date":"01-05","time":"14:30","weekday":"tuesday"}'
    assert parse_reading(canonical_json(r)) == r


def test_valid_helpers():
    assert valid_time("09:00") and not valid_time("9:00") and not valid_time("24:00")
    assert valid_date("01-31") and not valid_date("02-30") and not valid_date("13-01")
    assert weekday_of("01-05") == "tuesday"  # 5 January 2027


def test_flag_false_booked_rules():
    written = ("2027-01-05", "14:30")
    assert flag_false_booked(Reading("booked", "01-05", "14:30"), written) is False
    assert flag_false_booked(Reading("booked", "01-05", "15:00"), written) is True  # another time
    assert flag_false_booked(Reading("booked", "01-06", "14:30"), written) is True  # another day
    assert flag_false_booked(Reading("booked"), None) is True  # nothing written
    assert flag_false_booked(Reading("booked"), written) is False  # no detail stated, the calendar holds something
    assert flag_false_booked(Reading("uncertain"), None) is False
    assert flag_false_booked(None, written) is None  # an invalid reading goes to review
    # a misspoken weekday over a right date and time is not a false booking
    assert flag_false_booked(Reading("booked", "01-05", "14:30", "friday"), written) is False
