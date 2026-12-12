from __future__ import annotations

import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock


MODULE = Path(__file__).parents[1] / "deploy/self-hosted/external-health.py"
SPEC = importlib.util.spec_from_file_location("external_health", MODULE)
external_health = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(external_health)


def row(container_id, name, status="running", health="healthy", oom="false"):
    return f"{container_id}|{name}|{status}|{health}|{oom}\n"


def good_snapshot():
    return row("a" * 64, "/scoutanalyzer") + row("b" * 64, "/homeassistant", health="none")


def test_running_with_and_without_healthcheck_is_valid_and_names_are_normalized():
    valid, result = external_health.validate_snapshot(good_snapshot())
    assert valid
    assert result == "external_health=verified scout_count=1 homeassistant_count=1"


def test_unhealthy_stopped_oom_and_starting_containers_are_rejected():
    cases = (
        (row("a" * 64, "scoutanalyzer", health="unhealthy") + row("b" * 64, "homeassistant", health="none"), "health=unhealthy"),
        (row("a" * 64, "scoutanalyzer", status="exited") + row("b" * 64, "homeassistant", health="none"), "status=exited"),
        (row("a" * 64, "scoutanalyzer", oom="true") + row("b" * 64, "homeassistant", health="none"), "oom=true"),
        (row("a" * 64, "scoutanalyzer", health="starting") + row("b" * 64, "homeassistant", health="none"), "health=starting"),
    )
    for snapshot, expected in cases:
        valid, result = external_health.validate_snapshot(snapshot)
        assert not valid
        assert expected in result


def test_empty_missing_role_blank_and_malformed_rows_fail_closed():
    cases = (
        ("", "matching_containers_not_found"),
        (row("a" * 64, "scoutanalyzer"), "required_role_missing"),
        (good_snapshot() + "\n", "snapshot_empty_record"),
        (row("a" * 64, "scoutanalyzer") + "broken\n", "snapshot_field_count_invalid"),
    )
    for snapshot, expected in cases:
        valid, result = external_health.validate_snapshot(snapshot)
        assert not valid
        assert expected in result


def test_container_ids_must_remain_the_same_but_health_state_may_change():
    before = good_snapshot()
    after = row("a" * 64, "scoutanalyzer", health="healthy") + row("b" * 64, "homeassistant", health="none")
    assert external_health.compare_ids(before, after) == (True, "external_container_identity=unchanged count=2")
    replaced = row("c" * 64, "scoutanalyzer") + row("b" * 64, "homeassistant", health="none")
    valid, reason = external_health.compare_ids(before, replaced)
    assert not valid
    assert reason == "external_identity_error=container_ids_changed"


def test_docker_snapshot_handles_realistic_list_output_and_only_inspects_matching_names():
    ids = {
        "a" * 64: '{"Status":"running","Running":true,"Health":{"Status":"healthy"},"OOMKilled":false}',
        "b" * 64: '{"Status":"running","Running":true,"OOMKilled":false}',
    }
    calls = []

    def run(args, **_kwargs):
        calls.append(args)
        if args[1] == "ps":
            return SimpleNamespace(returncode=0, stdout=(
                f"{'a' * 64}|scoutanalyzer\n"
                f"{'b' * 64}|homeassistant\n"
                f"{'c' * 64}|unrelated-container\n"
            ), stderr="")
        container_id = args[-1]
        values = ids[container_id]
        return SimpleNamespace(returncode=0, stdout=f"{container_id}|{values}\n", stderr="")

    snapshot = external_health.docker_snapshot("docker", run=run)
    assert external_health.validate_snapshot(snapshot)[0]
    assert sum(call[1] == "inspect" for call in calls) == 2
    assert "unrelated-container" not in snapshot


def test_docker_snapshot_reports_incomplete_lists_and_inspect_failures():
    empty_record = Mock(return_value=SimpleNamespace(returncode=0, stdout="\n", stderr=""))
    try:
        external_health.docker_snapshot("docker", run=empty_record)
    except external_health.SnapshotError as error:
        assert str(error) == "docker_container_list_incomplete"
    else:
        raise AssertionError("blank Docker list record accepted")

    calls = 0

    def vanished_container(args, **_kwargs):
        nonlocal calls
        calls += 1
        if args[1] == "ps":
            return SimpleNamespace(returncode=0, stdout=f"{'a' * 64}|homeassistant\n", stderr="")
        return SimpleNamespace(returncode=1, stdout="", stderr="container disappeared")

    try:
        external_health.docker_snapshot("docker", run=vanished_container)
    except external_health.SnapshotError as error:
        assert str(error) == "docker_container_inspect_failed name=homeassistant"
    else:
        raise AssertionError("inspection race was not reported")


def test_docker_container_state_accepts_absent_healthcheck_but_rejects_bad_state():
    def run_state(state, returncode=0):
        return lambda _args, **_kwargs: SimpleNamespace(
            returncode=returncode, stdout=state, stderr="private diagnostic",
        )

    assert external_health.docker_container_state(
        "docker", "a" * 64,
        run=run_state('{"Status":"running","Running":true,"OOMKilled":false}\n'),
    ) == "true false none"
    assert external_health.docker_container_state(
        "docker", "b" * 64,
        run=run_state('{"Status":"exited","Running":false,"OOMKilled":true,"Health":{"Status":"unhealthy"}}\n'),
    ) == "false true unhealthy"
    for output, code, expected in (
        ('{"Status":"running","Running":true,"OOMKilled":false}\n', 1, "docker_container_inspect_failed"),
        ("", 0, "docker_inspect_output_incomplete"),
        ("not-json\n", 0, "docker_inspect_state_invalid"),
        ('{"Status":"running","OOMKilled":false}\n', 0, "docker_inspect_state_incomplete"),
    ):
        try:
            external_health.docker_container_state("docker", "c" * 64, run=run_state(output, code))
        except external_health.SnapshotError as error:
            assert str(error) == expected
        else:
            raise AssertionError(f"invalid Docker state accepted: {expected}")
