import importlib.util
from pathlib import Path
import unittest


MODULE = Path(__file__).with_name("container-health.py")
SPEC = importlib.util.spec_from_file_location("container_health", MODULE)
HEALTH = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HEALTH)


class ContainerHealthTests(unittest.TestCase):
    def test_running_healthy_is_accepted(self):
        self.assertEqual(HEALTH.classify("web", "true", "false", "healthy", "0")[0], 0)

    def test_running_without_healthcheck_is_accepted(self):
        self.assertEqual(HEALTH.classify("ha", "true", "false", "none", "0")[0], 0)

    def test_starting_is_transient_and_reported(self):
        code, message = HEALTH.classify("auth", "true", "false", "starting", "0")
        self.assertEqual(code, 2)
        self.assertIn("reason=health-starting", message)

    def test_exited_zero_is_not_a_running_service(self):
        self.assertEqual(HEALTH.classify("db", "false", "false", "none", "0")[0], 1)

    def test_exited_nonzero_is_rejected(self):
        code, message = HEALTH.classify("rest", "false", "false", "none", "1")
        self.assertEqual(code, 1)
        self.assertIn("reason=exited-nonzero", message)

    def test_unhealthy_is_rejected(self):
        code, message = HEALTH.classify("gateway", "true", "false", "unhealthy", "0")
        self.assertEqual(code, 1)
        self.assertIn("reason=unhealthy-or-unknown-health", message)

    def test_oom_is_rejected_even_if_running(self):
        code, message = HEALTH.classify("db", "true", "true", "healthy", "0")
        self.assertEqual(code, 1)
        self.assertIn("reason=oom-killed", message)


if __name__ == "__main__":
    unittest.main()
