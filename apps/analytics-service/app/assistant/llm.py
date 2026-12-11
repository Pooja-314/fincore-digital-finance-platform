"""LLM providers: a deterministic mock for tests and demos, and any OpenAI-compatible API."""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from typing import Protocol

from app.assistant.knowledge import Chunk, tokenize

SYSTEM_PROMPT = (
    "You are the FinCore documentation assistant. Answer only from the numbered sources. "
    "Cite every claim with its source number in square brackets, for example [1]. "
    "If the sources do not contain the answer, say so. You cannot move money, change "
    "accounts or take any action; never claim that you did."
)


class LLMProviderError(Exception):
    """The language model could not produce an answer."""


class LLMProvider(Protocol):
    name: str

    def generate(self, question: str, sources: list[Chunk]) -> str: ...


class MockLLMProvider:
    """Extractive and deterministic: the best-matching sentence from each source, cited."""

    name = "mock"

    def generate(self, question: str, sources: list[Chunk]) -> str:
        terms = set(tokenize(question))
        sentences: list[str] = []
        for number, chunk in enumerate(sources[:3], start=1):
            # Rejoin wrapped markdown lines, but keep list items and table rows separate.
            text = re.sub(r"\n(?!\s*(?:[-*+|]|\d+\.))", " ", re.sub(r"[`*#>]", "", chunk.text))
            candidates = [s.strip(" -|\n") for s in re.split(r"(?<=[.!?])\s+|\n", text)]
            candidates = [s for s in candidates if len(s) > 20] or [text.strip()[:200]]
            best = max(candidates, key=lambda s: (len(terms & set(tokenize(s))), -candidates.index(s)))
            sentences.append(f"{best.rstrip('.:;,')}. [{number}]")
        return " ".join(sentences)


class OpenAICompatibleProvider:
    """Chat Completions over HTTP. Works with OpenAI, Ollama, LM Studio and similar servers."""

    name = "openai"

    def __init__(self, base_url: str, model: str, api_key: str = "", timeout: float = 30.0) -> None:
        self.base_url, self.model, self.api_key, self.timeout = base_url.rstrip("/"), model, api_key, timeout

    def generate(self, question: str, sources: list[Chunk]) -> str:
        context = "\n\n".join(
            f"[{n}] {c.source} - {c.heading}\n{c.text}" for n, c in enumerate(sources, start=1)
        )
        body = json.dumps(
            {
                "model": self.model,
                "temperature": 0,
                "messages": [
                    {"role": "system", "content": SYSTEM_PROMPT},
                    {"role": "user", "content": f"Sources:\n{context}\n\nQuestion: {question}"},
                ],
            }
        ).encode()
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        request = urllib.request.Request(f"{self.base_url}/chat/completions", body, headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:  # noqa: S310
                payload = json.loads(response.read())
            content = payload["choices"][0]["message"]["content"]
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, KeyError, IndexError, TypeError) as exc:
            raise LLMProviderError("language model request failed") from exc
        if not isinstance(content, str) or not content.strip():
            raise LLMProviderError("language model returned an empty answer")
        return content.strip()


def provider_from_env() -> LLMProvider:
    kind = os.environ.get("ASSISTANT_LLM_PROVIDER", "mock").lower()
    if kind == "mock":
        return MockLLMProvider()
    if kind == "openai":
        base_url = os.environ.get("ASSISTANT_LLM_BASE_URL", "")
        model = os.environ.get("ASSISTANT_LLM_MODEL", "")
        if not base_url or not model:
            raise LLMProviderError("ASSISTANT_LLM_BASE_URL and ASSISTANT_LLM_MODEL are required")
        return OpenAICompatibleProvider(
            base_url, model, os.environ.get("ASSISTANT_LLM_API_KEY", ""),
            float(os.environ.get("ASSISTANT_LLM_TIMEOUT_SECONDS", "30")),
        )
    raise LLMProviderError(f"unknown ASSISTANT_LLM_PROVIDER: {kind}")
