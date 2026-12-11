"""Loads FinCore markdown documentation and ranks sections with BM25 (no extra dependencies)."""

from __future__ import annotations

import math
import os
import re
from collections import Counter
from dataclasses import dataclass
from pathlib import Path

# Only design, security and operations documents are indexed. Hand-off notes, Postman
# environments and incident evidence are left out because they hold demo credentials.
INDEXED_FOLDERS = ("architecture", "security", "ops")
# Lines that look like connection strings or credential placeholders are never indexed.
REDACTED_LINE = re.compile(r"replace_with_|postgres(?:ql)?://|redis://|password\s*[:=]", re.IGNORECASE)
MAX_CHUNK_CHARS = 1200
STOPWORDS = frozenset(
    "a an and are as at be by can do does for from how i in is it its my of on or the to "
    "what when where which who why will with".split()
)


@dataclass(frozen=True)
class Chunk:
    source: str
    heading: str
    text: str


def tokenize(text: str) -> list[str]:
    return [t for t in re.findall(r"[a-z0-9]+", text.lower()) if len(t) > 1 and t not in STOPWORDS]


def default_docs_dir() -> Path:
    configured = os.environ.get("ASSISTANT_DOCS_DIR")
    if configured:
        return Path(configured)
    here = Path(__file__).resolve()
    # Container layout: /app/docs. Repository layout: <repo>/docs.
    for candidate in (here.parents[2] / "docs", here.parents[4] / "docs"):
        if candidate.is_dir():
            return candidate
    return here.parents[2] / "docs"


def _split(text: str) -> list[str]:
    parts: list[str] = []
    current = ""
    for paragraph in re.split(r"\n\s*\n", text):
        if current and len(current) + len(paragraph) > MAX_CHUNK_CHARS:
            parts.append(current)
            current = ""
        current = f"{current}\n\n{paragraph}" if current else paragraph
    if current.strip():
        parts.append(current)
    return [p.strip() for p in parts if p.strip()]


def load_chunks(docs_dir: Path) -> list[Chunk]:
    chunks: list[Chunk] = []
    for folder in INDEXED_FOLDERS:
        for path in sorted((docs_dir / folder).glob("*.md")):
            source = path.relative_to(docs_dir.parent).as_posix()
            title = path.stem.replace("-", " ").title()
            heading, lines, in_code = title, [], False

            def flush() -> None:
                for part in _split("\n".join(lines)):
                    chunks.append(Chunk(source=source, heading=heading, text=part))

            for line in path.read_text(encoding="utf-8").splitlines():
                # Code blocks (diagrams, shell commands) are skipped; prose answers questions.
                if line.lstrip().startswith("```"):
                    in_code = not in_code
                    continue
                if in_code or REDACTED_LINE.search(line):
                    continue
                if match := re.match(r"^#{1,4}\s+(.*)", line):
                    flush()
                    heading, lines = match[1].strip(), []
                else:
                    lines.append(line)
            flush()
    return chunks


class KnowledgeIndex:
    """Okapi BM25 over section text plus heading."""

    def __init__(self, chunks: list[Chunk], k1: float = 1.5, b: float = 0.75) -> None:
        self.chunks = chunks
        self.k1, self.b = k1, b
        self.docs = [Counter(tokenize(f"{c.heading} {c.heading} {c.text}")) for c in chunks]
        self.lengths = [sum(d.values()) for d in self.docs]
        self.avg_length = (sum(self.lengths) / len(self.lengths)) if self.lengths else 0.0
        frequency: Counter[str] = Counter()
        for doc in self.docs:
            frequency.update(doc.keys())
        n = len(chunks)
        self.idf = {t: math.log(1 + (n - f + 0.5) / (f + 0.5)) for t, f in frequency.items()}

    def search(self, query: str, limit: int = 4) -> list[Chunk]:
        terms = set(tokenize(query))
        scored: list[tuple[float, int]] = []
        for i, doc in enumerate(self.docs):
            score = 0.0
            for term in terms:
                tf = doc.get(term, 0)
                if tf:
                    norm = 1 - self.b + self.b * self.lengths[i] / self.avg_length
                    score += self.idf[term] * tf * (self.k1 + 1) / (tf + self.k1 * norm)
            if score > 0:
                scored.append((score, i))
        scored.sort(key=lambda item: (-item[0], item[1]))
        return [self.chunks[i] for _, i in scored[:limit]]
