"""Static invariants for the additive V4.1 RPC migration."""
from pathlib import Path
import ast
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "supabase/migrations/0037_v41_planning_rpc.sql"
V42_MIGRATION = ROOT / "supabase/migrations/0038_v42_coach_persistence.sql"


class PlanningRPCCatalog(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sql = MIGRATION.read_text(encoding="utf-8")

    def test_expected_public_rpc_set_is_security_definer_with_empty_search_path(self):
        expected = {
            "planning_list_cycles_v1", "planning_get_cycle_v1", "planning_create_cycle_v1",
            "planning_update_cycle_v1", "planning_cancel_cycle_v1", "planning_list_sessions_v1",
            "planning_get_session_v1", "planning_create_session_v1", "planning_update_session_v1",
            "planning_reschedule_session_v1", "planning_set_session_status_v1",
        }
        actual = set(re.findall(r"(?mi)^CREATE FUNCTION public\.(planning_[a-z_]+_v1)\(", self.sql))
        self.assertEqual(actual, expected)
        for name in expected:
            definition = re.search(rf"(?mis)^CREATE FUNCTION public\.{name}\(.*?\nEND \$\$;", self.sql)
            self.assertIsNotNone(definition, name)
            self.assertRegex(definition.group(0), r"LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''")
            self.assertIn(f"REVOKE ALL ON FUNCTION public.{name}", self.sql)
            self.assertIn(f"GRANT EXECUTE ON FUNCTION public.{name}", self.sql)

    def test_server_allowlist_and_private_helpers_are_not_publicly_callable(self):
        auth = re.search(r"(?mis)^CREATE FUNCTION planning_private\.require_allowed_user\(\).*?\nEND \$\$;", self.sql)
        self.assertIsNotNone(auth)
        body = auth.group(0)
        self.assertIn("auth.uid()", body)
        self.assertIn("dashboard_private.allowed_users", body)
        self.assertIn("ERRCODE = '42501'", body)
        for helper in ("require_allowed_user", "bump_api_revision", "cycle_json", "session_json", "encode_cursor"):
            self.assertIn(f"REVOKE ALL ON FUNCTION planning_private.{helper}", self.sql)

    def test_mutations_are_versioned_logged_and_direct_table_access_stays_revoked(self):
        self.assertIn("CREATE TABLE planning_private.api_state", self.sql)
        self.assertIn("ENABLE ROW LEVEL SECURITY", self.sql)
        self.assertIn("FORCE ROW LEVEL SECURITY", self.sql)
        self.assertIn("UPDATE planning_private.api_state SET revision = revision + 1", self.sql)
        self.assertIn("INSERT INTO planning_private.plan_change_events", self.sql)
        self.assertIn("NOTIFY pgrst, 'reload schema'", self.sql)
        self.assertIn("REVOKE ALL ON TABLE planning_private.api_state FROM PUBLIC, anon, authenticated", self.sql)
        self.assertNotRegex(self.sql, r"(?i)GRANT\s+[^;]+\s+ON\s+(TABLE|ALL TABLES)\s+planning_private")
        self.assertNotRegex(self.sql, r"(?i)GRANT\s+[^;]+\s+TO\s+(PUBLIC|anon|authenticated)[^;]*\b(ALL|TABLES)\b")

    def test_v42_link_and_decision_rpcs_are_allowlisted_revisioned_and_append_only(self):
        sql = V42_MIGRATION.read_text(encoding="utf-8")
        expected = {
            "planning_list_activity_links_v1", "planning_link_activity_v1", "planning_unlink_activity_v1",
            "planning_record_coach_decision_v1", "planning_list_coach_decisions_v1",
        }
        actual = set(re.findall(r"(?mi)^CREATE FUNCTION public\.(planning_[a-z_]+_v1)\(", sql))
        self.assertEqual(actual, expected)
        for name in expected:
            self.assertIn(f"REVOKE ALL ON FUNCTION public.{name}", sql)
            self.assertIn(f"GRANT EXECUTE ON FUNCTION public.{name}", sql)
            definition = re.search(rf"(?mis)^CREATE FUNCTION public\.{name}\(.*?\nEND \$\$;", sql)
            self.assertIsNotNone(definition, name)
            self.assertRegex(definition.group(0), r"LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''")
            self.assertIn("planning_private.require_allowed_user()", definition.group(0))
        self.assertIn("CREATE TABLE planning_private.coach_decisions", sql)
        self.assertIn("UNIQUE (actor_id, proposal_id)", sql)
        self.assertIn("BEFORE TRUNCATE ON planning_private.coach_decisions", sql)
        self.assertIn("FOR EACH STATEMENT EXECUTE FUNCTION planning_private.reject_coach_decision_mutation()", sql)
        self.assertIn("p_expected_revision", sql)
        self.assertIn("ERRCODE = '40001'", sql)
        self.assertIn("p_confirm IS DISTINCT FROM true", sql)
        self.assertIn("p_activity_id::bigint", sql)
        self.assertNotRegex(sql, r"(?i)GRANT\s+[^;]+\s+ON\s+(TABLE|ALL TABLES)\s+planning_private")

    def test_concurrent_decision_retry_is_idempotent_and_audits_exact_changes(self):
        sql = V42_MIGRATION.read_text(encoding="utf-8")
        lock = sql.index("SELECT revision INTO api_revision FROM planning_private.api_state WHERE singleton FOR UPDATE")
        retry_lookup = sql.index("SELECT * INTO existing FROM planning_private.coach_decisions", lock)
        stale_check = sql.index("IF api_revision::text <> p_expected_api_revision", lock)
        self.assertLess(lock, retry_lookup)
        self.assertLess(retry_lookup, stale_check)
        for column in ("session_type_before", "session_type_after", "session_title_before", "session_title_after"):
            self.assertIn(column, sql)
        self.assertIn("existing.session_title_after IS DISTINCT FROM p_change->>'title'", sql)

    def test_v42_sql_test_uses_admin_role_only_for_private_and_archive_inspection(self):
        source = (ROOT / "tests/sql/v41_planning_contract.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        method = next(node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)
                      and node.name == "test_v42_manual_links_and_append_only_idempotent_decisions")
        calls = []
        for node in ast.walk(method):
            if not isinstance(node, ast.Call):
                continue
            if isinstance(node.func, ast.Attribute) and node.func.attr in ("admin_as", "login_as"):
                calls.append((node.lineno, node.func.attr, None))
            elif isinstance(node.func, ast.Attribute) and node.func.attr == "execute" and node.args:
                query = node.args[0]
                if isinstance(query, ast.Constant) and isinstance(query.value, str):
                    calls.append((node.lineno, "sql", query.value.lower()))
        role = "admin"
        for line, kind, query in sorted(calls):
            if kind == "admin_as":
                role = "admin"
            elif kind == "login_as":
                role = "authenticated"
            elif query and re.search(r"\b(planning_private|coaching)\.", query):
                self.assertEqual(role, "admin", f"direct private/archive SQL at line {line} must use admin role")
        self.assertIn("def admin_as(conn)", source)

    def test_anonymous_rpc_diagnostic_is_sanitized_and_rejects_success(self):
        source = (ROOT / "tools/local_supabase_planning_e2e.py").read_text(encoding="utf-8")
        classifier = (ROOT / "tools/planning_anon_rpc.py").read_text(encoding="utf-8")
        self.assertIn("anonymous_rpc_result(anonymous)", source)
        self.assertIn("status={anonymous_status} error_code={anonymous_code} private_data_returned=", source)
        self.assertNotIn("anonymous.text()", source)
        self.assertNotIn("anonymous.content", source)
        self.assertNotIn("Authorization", source[source.index("anonymous_rpc_result(anonymous)"):
                                                     source.index("allowed_token = _login")])
        self.assertIn("status in (401, 403) and error_code == \"42501\"", classifier)
        self.assertIn("status == 404 and error_code == \"PGRST202\"", classifier)
        self.assertIn("denied and not private_data_returned", classifier)


if __name__ == "__main__":
    unittest.main(verbosity=2)
