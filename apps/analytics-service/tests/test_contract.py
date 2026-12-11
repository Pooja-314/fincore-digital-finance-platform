"""Contract drift: openapi.yaml must list the operations FastAPI actually serves.

Operations are read by indentation so that no YAML dependency is needed. Response bodies
are not compared.
"""

import re
from pathlib import Path

from app.main import app

SPEC = Path(__file__).resolve().parents[1] / "openapi.yaml"


def documented_operations() -> set[str]:
    operations: set[str] = set()
    in_paths = False
    path = ""
    for line in SPEC.read_text(encoding="utf-8").splitlines():
        if re.match(r"^\S", line):
            in_paths = line == "paths:"
        if not in_paths:
            continue
        if path_match := re.match(r"^ {2}(/\S*):$", line):
            path = path_match[1]
        if method_match := re.match(r"^ {4}(get|post|patch|put|delete):$", line):
            operations.add(f"{method_match[1].upper()} {path}")
    return operations


def test_contract_lists_exactly_the_served_operations() -> None:
    served = {
        f"{method.upper()} {path}"
        for path, methods in app.openapi()["paths"].items()
        for method in methods
    }
    assert served
    assert documented_operations() == served
