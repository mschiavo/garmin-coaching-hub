"""Sanitized diagnostics for idempotent Planning decision RPC retries."""
from __future__ import annotations


_SAFE_SQLSTATES = frozenset({"22023", "23503", "23505", "40001", "42501", "55000"})


def _facts(response) -> dict[str, object]:
    status = getattr(response, "status_code", None)
    status = status if type(status) is int and 100 <= status <= 599 else "invalid"
    try:
        body = response.json()
    except (ValueError, TypeError):
        body = None
    if not isinstance(body, dict):
        body = {}
    raw_code = body.get("code")
    sqlstate = raw_code if isinstance(raw_code, str) and raw_code in _SAFE_SQLSTATES else (
        "other" if isinstance(raw_code, str) else "none"
    )
    decision_id = body.get("decision_id")
    decision_id_present = status == 200 and isinstance(decision_id, str) and bool(decision_id)
    return {
        "status": status,
        "sqlstate": sqlstate,
        "decision_id": decision_id if decision_id_present else None,
        "decision_id_present": decision_id_present,
        "idempotent": status == 200 and body.get("idempotent") is True,
        "idempotent_false": status == 200 and body.get("idempotent") is False,
    }


def decision_replay_result(first, second, retry) -> tuple[bool, str]:
    """Return pass/fail and safe scalar diagnostics; never return IDs or response bodies."""
    a, b, repeated = _facts(first), _facts(second), _facts(retry)
    ids_equal = bool(a["decision_id_present"] and b["decision_id_present"]
                     and a["decision_id"] == b["decision_id"])
    retry_matches = bool(a["decision_id_present"] and repeated["decision_id_present"]
                         and a["decision_id"] == repeated["decision_id"])
    concurrent_flags_valid = (
        (a["idempotent"] and b["idempotent_false"])
        or (b["idempotent"] and a["idempotent_false"])
    )
    passed = (
        a["status"] == b["status"] == repeated["status"] == 200
        and ids_equal and retry_matches and concurrent_flags_valid
        and repeated["idempotent"]
    )
    diagnostic = (
        f"category=coach_decision_replay status_a={a['status']} sqlstate_a={a['sqlstate']} "
        f"decision_id_a_present={str(a['decision_id_present']).lower()} "
        f"idempotent_a={str(a['idempotent']).lower()} "
        f"status_b={b['status']} sqlstate_b={b['sqlstate']} "
        f"decision_id_b_present={str(b['decision_id_present']).lower()} "
        f"idempotent_b={str(b['idempotent']).lower()} ids_equal={str(ids_equal).lower()} "
        f"retry_status={repeated['status']} retry_sqlstate={repeated['sqlstate']} "
        f"retry_decision_id_present={str(repeated['decision_id_present']).lower()} "
        f"retry_matches={str(retry_matches).lower()} "
        f"retry_idempotent={str(repeated['idempotent']).lower()} result={'pass' if passed else 'fail'}"
    )
    return passed, diagnostic
