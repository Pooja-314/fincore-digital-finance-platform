"""Read-only tool: transfer status through the backend's existing, authorized transfers API."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Literal, Protocol

ToolOutcome = Literal["ok", "unauthorized", "forbidden", "not_found", "unavailable"]


class TransferStatusTool(Protocol):
    def get_status(self, transfer_id: str, authorization: str | None) -> tuple[ToolOutcome, dict[str, str]]: ...


class BackendTransferStatusTool:
    """Calls GET /api/v1/transfers/{id} with the end user's own bearer token.

    The backend decides access (role and ownership), so the assistant can never read a
    transfer the user could not read directly. Only GET is ever issued.
    """

    FIELDS = ("id", "referenceId", "status", "amountMinor", "currencyCode", "createdAt")

    def __init__(self, base_url: str, timeout: float = 5.0) -> None:
        self.base_url, self.timeout = base_url.rstrip("/"), timeout

    def get_status(self, transfer_id: str, authorization: str | None) -> tuple[ToolOutcome, dict[str, str]]:
        if not authorization or not self.base_url:
            return ("unauthorized" if not authorization else "unavailable"), {}
        request = urllib.request.Request(
            f"{self.base_url}/api/v1/transfers/{transfer_id}",
            headers={"Authorization": authorization, "Accept": "application/json"},
            method="GET",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:  # noqa: S310
                transfer = json.loads(response.read())["data"]["transfer"]
            return "ok", {k: str(transfer[k]) for k in self.FIELDS if k in transfer}
        except urllib.error.HTTPError as exc:
            mapping: dict[int, ToolOutcome] = {401: "unauthorized", 403: "forbidden", 404: "not_found"}
            return mapping.get(exc.code, "unavailable"), {}
        except (urllib.error.URLError, TimeoutError, OSError, ValueError, KeyError, TypeError):
            return "unavailable", {}


def transfer_tool_from_env() -> BackendTransferStatusTool:
    return BackendTransferStatusTool(os.environ.get("BACKEND_INTERNAL_URL", ""))
