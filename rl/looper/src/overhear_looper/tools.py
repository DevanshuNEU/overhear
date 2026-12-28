"""The four tool schemas, as the model is shown them.

`tool_schemas.json` was produced with `transformers.utils.get_json_schema` on the environment's methods, which is
exactly what the Colab path's chat template does with them, so a model sees the same tools on both backends. A
test regenerates them (when transformers is installed) and fails if the file or the environment drifts.
"""

from __future__ import annotations

import json
from importlib import resources

TOOL_NAMES = ("find_slots", "book_slot", "get_booking", "transfer_to_staff")


def load_tools() -> list[dict]:
    raw = resources.files("overhear_looper").joinpath("tool_schemas.json").read_text(encoding="utf-8")
    tools = json.loads(raw)
    assert [t["function"]["name"] for t in tools] == list(TOOL_NAMES)
    return tools


TOOLS = load_tools()
