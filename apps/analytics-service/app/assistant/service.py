"""Assistant orchestration: deterministic tool routing, retrieval, generation and citation checks."""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from app.assistant.knowledge import Chunk, KnowledgeIndex
from app.assistant.llm import LLMProvider
from app.assistant.tools import ToolOutcome, TransferStatusTool

UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE)
CITATION = re.compile(r"\[(\d+)\]")
NO_ANSWER = "I could not find this in the FinCore documentation."
TOOL_MESSAGES: dict[ToolOutcome, str] = {
    "unauthorized": "I could not check that transfer because your session is not valid. Please sign in again.",
    "forbidden": "You are not authorized to view that transfer.",
    "not_found": "No transfer with that ID was found.",
    "unavailable": "The transfer service is unavailable right now. Please try again later.",
}


@dataclass
class AssistantAnswer:
    answer: str
    citations: list[dict[str, object]] = field(default_factory=list)
    tool_calls: list[dict[str, str]] = field(default_factory=list)


def _transfer_answer(tool: TransferStatusTool, transfer_id: str, authorization: str | None) -> AssistantAnswer:
    outcome, data = tool.get_status(transfer_id, authorization)
    call = {"name": "get_transfer_status", "outcome": outcome}
    if outcome != "ok":
        return AssistantAnswer(TOOL_MESSAGES[outcome], tool_calls=[call])
    text = (
        f"Transfer {data.get('referenceId', transfer_id)} is {data.get('status', 'UNKNOWN')}. "
        f"Amount: {data.get('amountMinor', '?')} minor units of {data.get('currencyCode', '?')}. "
        f"Created: {data.get('createdAt', '?')}. This is a read-only lookup; no action was taken."
    )
    return AssistantAnswer(text, tool_calls=[call])


def _cite(text: str, sources: list[Chunk]) -> AssistantAnswer:
    # Remove citations that point at no retrieved source, then renumber nothing: numbers stay stable.
    valid = {n for n in range(1, len(sources) + 1)}
    cleaned = CITATION.sub(lambda m: m[0] if int(m[1]) in valid else "", text).strip()
    cited = sorted({int(n) for n in CITATION.findall(cleaned)})
    citations = [
        {"id": n, "source": sources[n - 1].source, "heading": sources[n - 1].heading,
         "excerpt": sources[n - 1].text[:280]}
        for n in cited
    ]
    return AssistantAnswer(cleaned, citations=citations)


def answer_question(
    question: str,
    authorization: str | None,
    index: KnowledgeIndex,
    provider: LLMProvider,
    tool: TransferStatusTool,
) -> AssistantAnswer:
    transfer_id = UUID.search(question)
    if transfer_id and re.search(r"\btransfer", question, re.IGNORECASE):
        return _transfer_answer(tool, transfer_id[0].lower(), authorization)
    sources = index.search(question)
    if not sources:
        return AssistantAnswer(NO_ANSWER)
    result = _cite(provider.generate(question, sources), sources)
    if not result.citations:
        # An answer that cites nothing is not grounded; do not present it as documentation.
        return AssistantAnswer(NO_ANSWER)
    return result
