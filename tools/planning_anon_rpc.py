"""Safe classification of an unauthenticated Planning RPC response."""
from __future__ import annotations

import re
from typing import Any


_SAFE_ERROR_CODE = re.compile(r"[A-Za-z0-9_]{1,32}\Z")
_PRIVATE_RESULT_KEYS = {"rows", "cycle", "sessions", "link", "links", "decision_id"}


def _json_payload(response: Any) -> tuple[Any, bool]:
    try:
        return response.json(), True
    except (ValueError, TypeError):
        return None, False


def _contains_private_result(payload: Any) -> bool:
    if isinstance(payload, dict):
        for key, value in payload.items():
            if key in _PRIVATE_RESULT_KEYS and value not in (None, {}, [], ""):
                return True
            if _contains_private_result(value):
                return True
    elif isinstance(payload, list):
        return any(_contains_private_result(value) for value in payload)
    return False


def anonymous_rpc_result(response: Any) -> tuple[bool, str, bool]:
    """Return (denied, safe_error_code, private_data_returned).

    PostgREST maps SQLSTATE 42501 to 401 for a request without a JWT, or 403
    when a JWT is present. It can also hide a function from a role lacking
    EXECUTE and report PGRST202; the authenticated call later in the harness
    verifies that this is not a missing/broken RPC. No response body is exposed.
    """
    status = getattr(response, "status_code", None)
    payload, parsed = _json_payload(response)
    candidate = payload.get("code") if isinstance(payload, dict) else None
    error_code = candidate if isinstance(candidate, str) and _SAFE_ERROR_CODE.fullmatch(candidate) else "none"

    private_data_returned = _contains_private_result(payload)
    if isinstance(status, int) and 200 <= status < 300:
        # A successful call to this private listing RPC is itself an auth
        # failure, even if the result happens to be an empty array/object.
        private_data_returned = private_data_returned or (
            (payload not in (None, {}, [], "")) if parsed else bool(getattr(response, "content", b""))
        )

    denied = (status in (401, 403) and error_code == "42501") or (
        status == 404 and error_code == "PGRST202"
    )
    return denied and not private_data_returned, error_code, private_data_returned
