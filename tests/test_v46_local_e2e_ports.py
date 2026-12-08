"""Local Supabase port overrides remain strict loopback-only numeric ports."""
import os
import json
import unittest
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import tools.local_supabase_planning_e2e as planning_e2e
from tools.local_supabase_planning_e2e import LocalTargetError, _local_port, _rest_table_path, _supabase_cli_args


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

    def test_explicit_npm_cli_path_is_absolute_and_batch_safe(self):
        cli = str((Path(__file__).resolve().parents[1] / "supabase.cmd").resolve())
        with patch.dict(os.environ, {"SUPABASE_CLI": cli}):
            command = _supabase_cli_args("status", "--output", "env")
        if os.name == "nt":
            self.assertEqual(command[:3], [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c"])
            self.assertIn("status --output env", command[3])
        else:
            self.assertEqual(command, [cli, "status", "--output", "env"])
        with patch.dict(os.environ, {"SUPABASE_CLI": "relative/supabase"}):
            with self.assertRaises(LocalTargetError):
                _supabase_cli_args("status")


class LocalRestProbeRouting(unittest.TestCase):
    def test_private_schema_probe_uses_gateway_prefix_only_when_required(self):
        path="/plan_cycles?select=id"
        cases=(
            ({},"/rest/v1/plan_cycles?select=id"),
            ({"GCH_E2E_INTERNAL_DOCKER":"true"},"/plan_cycles?select=id"),
            ({"GCH_E2E_INTERNAL_DOCKER":"true","GCH_E2E_INTERNAL_GATEWAY":"true"},"/rest/v1/plan_cycles?select=id"),
        )
        for environment,expected in cases:
            with self.subTest(environment=environment), patch.dict(os.environ,environment,clear=False):
                for key in ("GCH_E2E_INTERNAL_DOCKER","GCH_E2E_INTERNAL_GATEWAY"):
                    if key not in environment:
                        os.environ.pop(key,None)
                self.assertEqual(_rest_table_path(path),expected)

    def test_rest_probe_rejects_non_path_input(self):
        for path in ("plan_cycles", "//host/path", "/bad\npath"):
            with self.subTest(path=path), self.assertRaises(LocalTargetError):
                _rest_table_path(path)


class VerifiedEmptyCoverageFixture(unittest.TestCase):
    def test_seed_records_attempt_then_uses_writer_attestation_helper(self):
        class NoActivityConnection:
            def execute(self, *_args):
                class Result:
                    @staticmethod
                    def fetchone():
                        return None
                return Result()

        reference=date(2026,12,8)
        expected=[reference-timedelta(days=10),reference-timedelta(days=9)]
        events=[]
        with patch.object(planning_e2e,"record_coverage",side_effect=lambda *a,**k: events.append(("record",a[1],a[2],k["count"]))), \
             patch.object(planning_e2e,"attest_coverage",side_effect=lambda *a: events.append(("attest",a[1],a[2],a[3],a[4]))):
            planning_e2e._seed_verified_empty_days(NoActivityConnection(),reference)
        self.assertEqual(events,[
            ("record",expected[0],"activities",0),("attest",expected[0],"activities","verified",0),
            ("record",expected[1],"activities",0),("attest",expected[1],"activities","verified",0),
        ])

    def test_refuses_to_mark_any_day_empty_when_activity_exists(self):
        class ActivityExistsConnection:
            def execute(self,*_args):
                class Result:
                    @staticmethod
                    def fetchone():
                        return (1,)
                return Result()
        with patch.object(planning_e2e,"record_coverage") as record:
            with self.assertRaises(LocalTargetError):
                planning_e2e._seed_verified_empty_days(ActivityExistsConnection(),date(2026,12,8))
        record.assert_not_called()


class NodeJsonEncodingRegression(unittest.TestCase):
    def test_plan_and_coach_subprocesses_round_trip_unicode_as_utf8(self):
        outputs=(
            json.dumps({"status":"ready","weeks":[{"workouts":[{"title":"Qualità strutturata"}]}]}),
            json.dumps({"proposals":[{"title":"Rivedere una seduta intensa"}]}),
        )
        inputs=(
            (planning_e2e._generate_synthetic_plan,({"name":"Synthetic"},{},date(2026,12,8)),"weeks"),
            (planning_e2e._assess_synthetic_execution,({"workouts":[]},),"proposals"),
        )
        for (function,args,key),stdout in zip(inputs,outputs):
            with self.subTest(helper=function.__name__), patch.object(
                planning_e2e.subprocess,"run",return_value=type("Result",(),{"returncode":0,"stdout":stdout})()
            ) as run:
                parsed=function(*args)
                self.assertEqual(parsed[key][0]["workouts"][0]["title"],"Qualità strutturata") if key=="weeks" else self.assertEqual(parsed[key][0]["title"],"Rivedere una seduta intensa")
                self.assertEqual(run.call_args.kwargs.get("encoding"),"utf-8")


if __name__ == "__main__":
    unittest.main(verbosity=2)
