import unittest

from tools.planning_decision_diagnostic import decision_replay_result


class Response:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self.payload = payload

    def json(self):
        if isinstance(self.payload, Exception):
            raise self.payload
        return self.payload


class DecisionReplayDiagnosticTests(unittest.TestCase):
    def test_success_reports_only_safe_statuses_codes_and_flags(self):
        secret_id = "synthetic-decision-id-must-not-be-logged"
        first = Response(200, {"decision_id": secret_id, "idempotent": False, "access_token": "never-log"})
        second = Response(200, {"decision_id": secret_id, "idempotent": True, "refresh_token": "never-log"})
        retry = Response(200, {"decision_id": secret_id, "idempotent": True})

        passed, diagnostic = decision_replay_result(first, second, retry)

        self.assertTrue(passed)
        self.assertIn("status_a=200", diagnostic)
        self.assertIn("sqlstate_a=none", diagnostic)
        self.assertIn("decision_id_a_present=true", diagnostic)
        self.assertIn("ids_equal=true", diagnostic)
        self.assertIn("retry_matches=true", diagnostic)
        self.assertIn("retry_idempotent=true", diagnostic)
        self.assertNotIn(secret_id, diagnostic)
        self.assertNotIn("access_token", diagnostic)
        self.assertNotIn("refresh_token", diagnostic)

    def test_failure_redacts_unallowlisted_error_and_catches_mismatched_replay(self):
        private_id = "another-private-id"
        first = Response(500, {"code": "40001", "decision_id": private_id, "detail": "sensitive"})
        second = Response(200, {"decision_id": "different-id", "idempotent": False})
        retry = Response(403, {"code": "sensitive-token-value", "decision_id": private_id})

        passed, diagnostic = decision_replay_result(first, second, retry)

        self.assertFalse(passed)
        self.assertIn("status_a=500 sqlstate_a=40001", diagnostic)
        self.assertIn("retry_status=403 retry_sqlstate=other", diagnostic)
        self.assertIn("ids_equal=false", diagnostic)
        self.assertIn("retry_matches=false", diagnostic)
        for forbidden in (private_id, "different-id", "sensitive-token-value", "sensitive"):
            self.assertNotIn(forbidden, diagnostic)

    def test_invalid_json_and_unexpected_codes_fail_closed_without_body_logging(self):
        first = Response(200, ValueError("raw body contains a token"))
        second = Response(200, {"decision_id": "id", "idempotent": True, "code": "PGRST202"})
        retry = Response(200, {"decision_id": "id", "idempotent": True})

        passed, diagnostic = decision_replay_result(first, second, retry)

        self.assertFalse(passed)
        self.assertIn("sqlstate_a=none", diagnostic)
        self.assertIn("sqlstate_b=other", diagnostic)
        self.assertNotIn("raw body", diagnostic)
        self.assertNotIn("PGRST202", diagnostic)


if __name__ == "__main__":
    unittest.main(verbosity=2)
