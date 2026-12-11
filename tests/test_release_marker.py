import importlib.util
from pathlib import Path
import unittest

MODULE_PATH = Path(__file__).resolve().parents[1] / "deploy/self-hosted/release-marker.py"
SPEC = importlib.util.spec_from_file_location("release_marker", MODULE_PATH)
release_marker = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(release_marker)


class ReleaseMarkerRecoveryTests(unittest.TestCase):
    def decide(self, **overrides):
        values = dict(marker=True, lock_owned=True, active_job=False, age_seconds=3600,
                      baseline="verified", rollback="missing", report="unknown")
        values.update(overrides)
        return release_marker.classify(**values)

    def test_old_marker_is_recoverable_only_after_verified_baseline(self):
        self.assertEqual(self.decide(), "stale_marker")
        self.assertEqual(self.decide(baseline="unknown"), "state_uncertain")

    def test_recent_or_live_marker_is_not_cleared(self):
        self.assertEqual(self.decide(age_seconds=30), "marker_too_recent")
        self.assertEqual(self.decide(active_job=True), "operation_active")

    def test_partial_release_requires_snapshot_rollback(self):
        self.assertEqual(self.decide(baseline="unknown", rollback="valid", report="incomplete"),
                         "rollback_required")

    def test_failed_rollback_never_becomes_stale(self):
        self.assertEqual(self.decide(baseline="verified", rollback="valid", report="rollback_failed"),
                         "rollback_required")
        self.assertEqual(self.decide(baseline="verified", rollback="invalid", report="rollback_failed"),
                         "state_uncertain")

    def test_concurrent_release_or_job_holds_recovery(self):
        self.assertEqual(self.decide(lock_owned=False), "operation_active")
        self.assertEqual(self.decide(active_job=True), "operation_active")

    def test_already_completed_release_is_not_replayed(self):
        self.assertEqual(self.decide(baseline="candidate", report="completed"), "already_completed")
        self.assertEqual(self.decide(baseline="verified", report="completed"), "state_uncertain")

    def test_absent_marker_needs_no_recovery(self):
        self.assertEqual(self.decide(marker=False), "no_marker")


if __name__ == "__main__":
    unittest.main()