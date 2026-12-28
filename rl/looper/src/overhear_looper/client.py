"""Connecting to Looper, and the model's message formatter. The only module that opens a network connection."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any, AsyncIterator

from .auth import load_api_key
from .config import LooperConfig


def build_formatter(model_id: str, enable_thinking: bool) -> Any:
    """The cookbook's hand-written Qwen3.5 message format over the model's own tokenizer (vocabulary only)."""
    from looper_cookbook.message_formatters.models import message_formatter
    from transformers import AutoTokenizer

    return message_formatter(model_id, AutoTokenizer.from_pretrained(model_id), enable_thinking=enable_thinking)


@asynccontextmanager
async def open_service(cfg: LooperConfig) -> AsyncIterator[Any]:
    """A Looper session. It must stay open while a run trains: Looper ends a session it has not heard from for 60 seconds."""
    from looper_sdk import ServiceClient

    config = ServiceClient.Config(project=cfg.project, api_key=load_api_key(), display_name=f"overhear-{cfg.stage}")
    async with await config.build() as service:
        yield service


def tokenizer_revision(model_id: str) -> str | None:
    """The Hugging Face commit of the model repo whose tokenizer is used, for the results record. Best effort."""
    try:
        from huggingface_hub import HfApi

        return HfApi().model_info(model_id).sha
    except Exception:  # noqa: BLE001
        return None
