"""Regression coverage for fail-closed anonymous Planning RPC diagnostics."""
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from tools.planning_anon_rpc import anonymous_rpc_result  # noqa: E402


class FakeResponse:
    def __init__(self, status_code, payload=None, raw=b""):
        self.status_code = status_code
        self.payload = payload
        self.content = raw

    def json(self):
        if self.payload is _INVALID_JSON:
            raise ValueError("sensitive body must not escape classifier")
        return self.payload


_INVALID_JSON = object()


class AnonymousPlanningRpcTest(unittest.TestCase):
    def test_postgrest_16_permission_error_without_bearer_is_expected(self):
        self.assertEqual(anonymous_rpc_result(FakeResponse(401, {"code": "42501", "message": "private"})),
                         (True, "42501", False))

    def test_permission_denials_are_accepted_for_both_auth_status_mappings(self):
        self.assertTrue(anonymous_rpc_result(FakeResponse(403, {"code": "42501"}))[0])

    def test_hidden_rpc_is_accepted_only_as_postgrest_schema_cache_not_found(self):
        self.assertEqual(anonymous_rpc_result(FakeResponse(404, {"code": "PGRST202"})),
                         (True, "PGRST202", False))
        self.assertFalse(anonymous_rpc_result(FakeResponse(404, {"code": "PGRST205"}))[0])
        self.assertEqual(anonymous_rpc_result(FakeResponse(404, {"code": "PGRST202", "rows": [{"id": "private"}]})),
                         (False, "PGRST202", True))

    def test_every_success_is_rejected_and_nonempty_payload_is_marked_as_data(self):
        for payload, has_data in (({"revision": "1", "rows": []}, True), ([{"id": "private"}], True),
                                  ({}, False), ([], False), (None, False)):
            with self.subTest(payload=payload):
                self.assertEqual(anonymous_rpc_result(FakeResponse(200, payload)),
                                 (False, "none", has_data))

    def test_unexpected_status_or_code_fails_closed(self):
        for response in (FakeResponse(401, {"code": "PGRST301"}),
                         FakeResponse(500, {"code": "42501"}),
                         FakeResponse(404, {"code": "PGRST205"})):
            with self.subTest(status=response.status_code, code=response.payload.get("code")):
                self.assertFalse(anonymous_rpc_result(response)[0])

    def test_success_with_unparseable_nonempty_body_is_conservatively_marked_as_data(self):
        self.assertEqual(anonymous_rpc_result(FakeResponse(200, _INVALID_JSON, b"unparseable")),
                         (False, "none", True))

    def test_malformed_error_body_has_safe_code_and_no_body_disclosure(self):
        self.assertEqual(anonymous_rpc_result(FakeResponse(401, _INVALID_JSON, b"secret response")),
                         (False, "none", False))


if __name__ == "__main__":
    unittest.main(verbosity=2)
