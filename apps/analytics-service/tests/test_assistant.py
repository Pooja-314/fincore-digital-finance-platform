"""FinCore AI Assistant: retrieval, citations, tool authorization and failure handling."""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.assistant.knowledge import Chunk, KnowledgeIndex, default_docs_dir, load_chunks
from app.assistant.llm import LLMProviderError, MockLLMProvider, OpenAICompatibleProvider
from app.assistant.service import NO_ANSWER, answer_question
from app.assistant.tools import BackendTransferStatusTool
from app.main import AssistantDeps, app, get_assistant_deps

TOKEN = "test-internal-token"
TRANSFER_ID = "123e4567-e89b-42d3-a456-426614174000"


@pytest.fixture(autouse=True)
def configure(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    monkeypatch.setenv("INTERNAL_SERVICE_TOKEN", TOKEN)
    monkeypatch.setenv("ASSISTANT_LLM_PROVIDER", "mock")
    yield
    app.dependency_overrides.clear()


client = TestClient(app, headers={"X-Internal-Service-Token": TOKEN})


class Recorder(BaseHTTPRequestHandler):
    """Local stand-in server. Each test sets `responses` and reads `requests`."""

    responses: dict[str, tuple[int, object]] = {}
    requests: list[dict[str, object]] = []

    def _reply(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length).decode() if length else ""
        Recorder.requests.append(
            {"method": self.command, "path": self.path, "headers": dict(self.headers), "body": body}
        )
        status, payload = Recorder.responses.get(self.path, (404, {"error": "not found"}))
        data = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = _reply

    def log_message(self, *args: object) -> None:
        pass


@pytest.fixture
def server() -> Iterator[str]:
    Recorder.responses, Recorder.requests = {}, []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), Recorder)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{httpd.server_address[1]}"
    httpd.shutdown()
    httpd.server_close()


def write_docs(root: Path) -> Path:
    docs = root / "docs"
    for folder, name, text in [
        ("architecture", "ledger.md", "# Ledger\n\n## Double entry\n\nEvery journal balances debits and credits.\n"),
        ("security", "auth.md", "# Auth\n\n## Lockout\n\nAccounts lock after repeated failed logins.\n"
         "DATABASE_URL=postgresql://demo:replace_with_password@localhost/db\n"),
        ("project-status", "handoff.md", "# Handoff\n\nDouble entry secret handoff notes.\n"),
    ]:
        (docs / folder).mkdir(parents=True, exist_ok=True)
        (docs / folder / name).write_text(text, encoding="utf-8")
    return docs


# Retrieval -------------------------------------------------------------------------------


def test_retrieval_ranks_matching_section_and_skips_unindexed_and_secret_content(tmp_path: Path) -> None:
    chunks = load_chunks(write_docs(tmp_path))
    assert {c.source for c in chunks} == {"docs/architecture/ledger.md", "docs/security/auth.md"}
    assert not any("postgresql://" in c.text or "replace_with" in c.text for c in chunks)
    top = KnowledgeIndex(chunks).search("how does double entry work")
    assert top[0].heading == "Double entry"
    assert KnowledgeIndex(chunks).search("zebra giraffe") == []


def test_repository_docs_answer_a_real_fincore_question() -> None:
    index = KnowledgeIndex(load_chunks(default_docs_dir()))
    sources = {c.source for c in index.search("transfer idempotency key")}
    assert "docs/architecture/transfers-and-analytics.md" in sources


# Citations ---------------------------------------------------------------------------------

SOURCES = [Chunk("docs/a.md", "A", "Alpha text."), Chunk("docs/b.md", "B", "Beta text.")]


class FixedProvider:
    name = "fixed"

    def __init__(self, text: str) -> None:
        self.text = text

    def generate(self, question: str, sources: list[Chunk]) -> str:
        return self.text


class StubIndex(KnowledgeIndex):
    def __init__(self, results: list[Chunk]) -> None:
        self.results = results

    def search(self, query: str, limit: int = 4) -> list[Chunk]:
        return self.results


def test_citations_map_to_retrieved_sources_and_invented_ones_are_removed() -> None:
    result = answer_question("q", None, StubIndex(SOURCES), FixedProvider("Beta [2]. Fake [7]."), None)  # type: ignore[arg-type]
    assert result.answer == "Beta [2]. Fake ."
    assert [(c["id"], c["source"]) for c in result.citations] == [(2, "docs/b.md")]


def test_uncited_answer_is_not_presented_as_documentation() -> None:
    result = answer_question("q", None, StubIndex(SOURCES), FixedProvider("Trust me."), None)  # type: ignore[arg-type]
    assert result.answer == NO_ANSWER and result.citations == []


def test_no_retrieval_hits_skips_the_model() -> None:
    class Exploding(FixedProvider):
        def generate(self, question: str, sources: list[Chunk]) -> str:
            raise AssertionError("model must not be called without sources")

    result = answer_question("q", None, StubIndex([]), Exploding(""), None)  # type: ignore[arg-type]
    assert result.answer == NO_ANSWER


def test_mock_provider_is_deterministic_and_cites_each_source() -> None:
    first = MockLLMProvider().generate("alpha beta", SOURCES)
    assert first == MockLLMProvider().generate("alpha beta", SOURCES)
    assert "[1]" in first and "[2]" in first


def test_chat_endpoint_returns_cited_answer_from_repository_docs() -> None:
    response = client.post("/api/v1/assistant/chat", json={"question": "How are transfers kept idempotent?"})
    assert response.status_code == 200
    body = response.json()
    assert body["provider"] == "mock" and body["tool_calls"] == []
    assert body["citations"] and all(c["source"].startswith("docs/") for c in body["citations"])
    assert all(f"[{c['id']}]" in body["answer"] for c in body["citations"])


# Transfer status tool and authorization ---------------------------------------------------


def transfer_payload() -> dict[str, object]:
    return {"data": {"transfer": {"id": TRANSFER_ID, "referenceId": "TRF-1", "status": "COMPLETED",
                                  "amountMinor": "2500", "currencyCode": "USD",
                                  "createdAt": "2026-12-01T00:00:00.000Z", "journalId": "j"}}}


def test_tool_forwards_user_token_with_get_and_returns_status(server: str) -> None:
    Recorder.responses = {f"/api/v1/transfers/{TRANSFER_ID}": (200, transfer_payload())}
    outcome, data = BackendTransferStatusTool(server).get_status(TRANSFER_ID, "Bearer user-token")
    assert outcome == "ok" and data["status"] == "COMPLETED" and "journalId" not in data
    assert Recorder.requests[0]["method"] == "GET"
    assert Recorder.requests[0]["headers"]["Authorization"] == "Bearer user-token"  # type: ignore[index]


@pytest.mark.parametrize(("status", "outcome"), [(401, "unauthorized"), (403, "forbidden"),
                                                 (404, "not_found"), (500, "unavailable")])
def test_tool_maps_backend_authorization_decisions(server: str, status: int, outcome: str) -> None:
    Recorder.responses = {f"/api/v1/transfers/{TRANSFER_ID}": (status, {"error": {}})}
    assert BackendTransferStatusTool(server).get_status(TRANSFER_ID, "Bearer x")[0] == outcome


def test_tool_without_user_token_makes_no_request(server: str) -> None:
    assert BackendTransferStatusTool(server).get_status(TRANSFER_ID, None) == ("unauthorized", {})
    assert Recorder.requests == []


def test_tool_reports_unreachable_backend() -> None:
    assert BackendTransferStatusTool("http://127.0.0.1:9", timeout=1).get_status(TRANSFER_ID, "Bearer x")[0] == "unavailable"


def test_chat_routes_transfer_question_to_tool_with_forwarded_token(server: str, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BACKEND_INTERNAL_URL", server)
    Recorder.responses = {f"/api/v1/transfers/{TRANSFER_ID}": (200, transfer_payload())}
    ok = client.post("/api/v1/assistant/chat", json={"question": f"What is the status of transfer {TRANSFER_ID}?"},
                     headers={"X-User-Authorization": "Bearer user-token"})
    assert ok.status_code == 200
    assert "TRF-1 is COMPLETED" in ok.json()["answer"]
    assert ok.json()["tool_calls"] == [{"name": "get_transfer_status", "outcome": "ok"}]

    Recorder.responses = {f"/api/v1/transfers/{TRANSFER_ID}": (403, {"error": {}})}
    denied = client.post("/api/v1/assistant/chat", json={"question": f"transfer {TRANSFER_ID}"},
                         headers={"X-User-Authorization": "Bearer other-user"})
    assert denied.json()["answer"] == "You are not authorized to view that transfer."
    assert "COMPLETED" not in denied.text


def test_chat_requires_internal_service_token() -> None:
    response = client.post("/api/v1/assistant/chat", json={"question": "hi"}, headers={"X-Internal-Service-Token": "wrong"})
    assert response.status_code == 401


def test_chat_rejects_empty_and_oversized_questions() -> None:
    assert client.post("/api/v1/assistant/chat", json={"question": ""}).status_code == 422
    assert client.post("/api/v1/assistant/chat", json={"question": "x" * 1001}).status_code == 422


# Providers and failure handling -----------------------------------------------------------


def test_openai_compatible_provider_sends_sources_and_parses_answer(server: str) -> None:
    Recorder.responses = {"/v1/chat/completions": (200, {"choices": [{"message": {"content": "Alpha [1]."}}]})}
    text = OpenAICompatibleProvider(f"{server}/v1", "test-model", api_key="k").generate("q", SOURCES)
    assert text == "Alpha [1]."
    sent = json.loads(Recorder.requests[0]["body"])  # type: ignore[arg-type]
    assert sent["model"] == "test-model" and "[1] docs/a.md" in sent["messages"][1]["content"]
    assert Recorder.requests[0]["headers"]["Authorization"] == "Bearer k"  # type: ignore[index]


@pytest.mark.parametrize("response", [(500, {}), (200, {"choices": []}), (200, {"choices": [{"message": {"content": ""}}]})])
def test_openai_compatible_provider_failures_raise(server: str, response: tuple[int, object]) -> None:
    Recorder.responses = {"/v1/chat/completions": response}
    with pytest.raises(LLMProviderError):
        OpenAICompatibleProvider(f"{server}/v1", "m").generate("q", SOURCES)


def test_chat_returns_502_when_model_fails() -> None:
    class Failing(FixedProvider):
        def generate(self, question: str, sources: list[Chunk]) -> str:
            raise LLMProviderError("down")

    real = get_assistant_deps()
    app.dependency_overrides[get_assistant_deps] = lambda: AssistantDeps(real.index, Failing(""), real.tool)
    response = client.post("/api/v1/assistant/chat", json={"question": "How are transfers kept idempotent?"})
    assert response.status_code == 502
    assert response.json() == {"detail": "Assistant language model is unavailable"}


@pytest.mark.parametrize("env", [{"ASSISTANT_LLM_PROVIDER": "openai"}, {"ASSISTANT_LLM_PROVIDER": "unknown"}])
def test_chat_returns_503_when_provider_is_misconfigured(monkeypatch: pytest.MonkeyPatch, env: dict[str, str]) -> None:
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delenv("ASSISTANT_LLM_BASE_URL", raising=False)
    assert client.post("/api/v1/assistant/chat", json={"question": "hi"}).status_code == 503
