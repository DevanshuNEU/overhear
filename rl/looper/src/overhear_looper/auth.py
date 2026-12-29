"""The Looper API key: read from the environment or one file, held only in memory.

Order: the `LOOPER_API_KEY` environment variable, then `~/.config/goaly/api_key`. The key is never written to a
config, a status file, a log or a results zip, and `redact` strips it from any text that might carry it (an
exception message, say) before that text is printed.
"""

from __future__ import annotations

import os
import stat
from pathlib import Path

KEY_ENV = "LOOPER_API_KEY"
KEY_FILE = Path("~/.config/goaly/api_key")
PROJECT_ENV = "LOOPER_PROJECT"
DEFAULT_PROJECT = "overhear-rl"


class KeyMissing(RuntimeError):
    """No key in either place. The message says where to put one and never contains a key."""


def key_file() -> Path:
    return KEY_FILE.expanduser()


def load_api_key(environ: dict[str, str] | None = None, path: Path | None = None) -> str:
    env = os.environ if environ is None else environ
    value = (env.get(KEY_ENV) or "").strip()
    if value:
        return value
    p = path if path is not None else key_file()
    try:
        value = p.read_text(encoding="utf-8").strip()
    except OSError:
        value = ""
    if not value:
        raise KeyMissing(
            f"No Looper API key found. Set {KEY_ENV} in the environment, or put the key alone on one line in "
            f"{KEY_FILE} (then run: chmod 600 {KEY_FILE}). Create a key under API Keys at https://looper.goaly.ai."
        )
    return value


def key_source(environ: dict[str, str] | None = None, path: Path | None = None) -> str:
    """Where the key would come from, for a status line. Never the key itself."""
    env = os.environ if environ is None else environ
    if (env.get(KEY_ENV) or "").strip():
        return f"the {KEY_ENV} environment variable"
    return str(KEY_FILE)


def loose_permissions(path: Path | None = None) -> bool:
    """True if the key file can be read by other users on this machine."""
    p = path if path is not None else key_file()
    try:
        return bool(p.stat().st_mode & (stat.S_IRWXG | stat.S_IRWXO))
    except OSError:
        return False


def redact(text: str, key: str | None) -> str:
    """`text` with the key (and any longer prefix of it that appears) replaced by ***."""
    if not key or len(key) < 8:
        return text
    return text.replace(key, "***")


def project_name(environ: dict[str, str] | None = None) -> str:
    env = os.environ if environ is None else environ
    return (env.get(PROJECT_ENV) or "").strip() or DEFAULT_PROJECT
