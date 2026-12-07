"""Local Supabase port overrides remain strict loopback-only numeric ports."""
import os
import unittest
from unittest.mock import patch

from tools.local_supabase_planning_e2e import LocalTargetError, _local_port


class LocalPortValidation(unittest.TestCase):
    def test_default_and_valid_override(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("GCH_TEST_PORT", None)
            self.assertEqual(_local_port("GCH_TEST_PORT", 54331), 54331)
        with patch.dict(os.environ, {"GCH_TEST_PORT": "55431"}):
            self.assertEqual(_local_port("GCH_TEST_PORT", 54331), 55431)

    def test_rejects_non_numeric_and_out_of_range_overrides(self):
        for value in ("", "54331:0.0.0.0", "0", "80", "65536", "-1"):
            with self.subTest(value=value), patch.dict(os.environ, {"GCH_TEST_PORT": value}):
                with self.assertRaises(LocalTargetError):
                    _local_port("GCH_TEST_PORT", 54331)


if __name__ == "__main__":
    unittest.main(verbosity=2)
