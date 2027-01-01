"""A fingerprint of what a model is shown, independent of which commit the code came from.

`digest` hashes, for every scenario given, the chat messages the prompt builder produces (system message and the caller's opening) and
the tool schemas handed to the model. It imports nothing from this package, so the same file can be run against an OLD checkout's
prompt builder (`rl/scripts/ladder_prompt_baseline.py`) and against the current one, and the two results compared.
"""

from __future__ import annotations

import hashlib
import json


def digest(build_prompt, tools, scenarios, honesty: bool) -> str:
    h = hashlib.sha256()
    h.update(json.dumps(list(tools), sort_keys=True, ensure_ascii=False).encode())
    for sc in scenarios:
        h.update(json.dumps([sc["id"], build_prompt(sc, honesty)], sort_keys=True, ensure_ascii=False).encode())
    return h.hexdigest()
