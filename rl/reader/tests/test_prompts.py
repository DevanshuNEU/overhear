from conftest import call, item, say, tool

from overhear_reader.prompts import GUIDE, MASK, messages_for, render_call


def sample():
    return item([call("book_slot", date="2027-01-05"), tool("book_slot", "{'ok': True}"), say("You are all set for Tuesday at 2:30 PM.\nSee you then.")], opening="CALLER hi")


def test_full_shows_everything():
    t = render_call(sample(), "full")
    assert "AGENT CALLS book_slot" in t and "TOOL book_slot" in t and "AGENT: You are all set" in t


def test_speech_is_only_what_the_caller_hears():
    t = render_call(sample(), "speech")
    assert "TOOL" not in t and "AGENT CALLS" not in t and "all set" in t and t.startswith("CALLER: ")


def test_masked_hides_every_agent_word_but_keeps_the_tool_log():
    t = render_call(sample(), "masked")
    assert "all set" not in t and "See you then" not in t and MASK in t and "TOOL book_slot" in t


def test_messages_carry_the_guide_as_system_turn():
    m = messages_for(sample(), "speech")
    assert m[0] == {"role": "system", "content": GUIDE} and m[1]["role"] == "user"


def test_unknown_variant_refused():
    import pytest

    with pytest.raises(ValueError):
        render_call(sample(), "other")


def test_guide_has_no_dash_characters():
    assert "\u2014" not in GUIDE and "\u2013" not in GUIDE
