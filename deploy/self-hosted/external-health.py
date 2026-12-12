"""Fail-closed inventory and health checks for shared NAS containers."""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path


ID_RE = re.compile(r"^[0-9a-f]{12,64}$")
RELEVANT = {
    "scout": re.compile(r"scout", re.IGNORECASE),
    "homeassistant": re.compile(r"homeassistant|home-assistant|home_assistant", re.IGNORECASE),
}


class SnapshotError(ValueError):
    pass


def parse_snapshot(text: str) -> list[tuple[str, str, str, str, str]]:
    rows = []
    for number, line in enumerate(text.splitlines(), 1):
        if not line:
            raise SnapshotError(f"snapshot_empty_record line={number}")
        fields = line.split("|")
        if len(fields) != 5:
            raise SnapshotError(f"snapshot_field_count_invalid line={number}")
        container_id, name, status, health, oom = fields
        name = name.lstrip("/")
        if not ID_RE.fullmatch(container_id):
            raise SnapshotError(f"snapshot_container_id_invalid line={number}")
        if not name or any(ch.isspace() for ch in name):
            raise SnapshotError(f"snapshot_container_name_invalid line={number}")
        if status not in {"created", "restarting", "running", "removing", "paused", "exited", "dead"}:
            raise SnapshotError(f"snapshot_container_status_invalid name={name}")
        if health not in {"none", "starting", "healthy", "unhealthy"}:
            raise SnapshotError(f"snapshot_health_status_invalid name={name}")
        if oom not in {"true", "false"}:
            raise SnapshotError(f"snapshot_oom_status_invalid name={name}")
        if any(pattern.search(name) for pattern in RELEVANT.values()):
            rows.append((container_id, name, status, health, oom))
    return sorted(rows, key=lambda row: (row[1].lower(), row[0]))


def validate_snapshot(text: str) -> tuple[bool, str]:
    try:
        rows = parse_snapshot(text)
    except SnapshotError as exc:
        return False, f"external_health_error={exc}"
    if not rows:
        return False, "external_health_error=matching_containers_not_found"
    counts = {role: 0 for role in RELEVANT}
    for _container_id, name, status, health, oom in rows:
        role = next((key for key, pattern in RELEVANT.items() if pattern.search(name)), None)
        if role:
            counts[role] += 1
        if status != "running":
            return False, f"external_health_error=container_not_running name={name} status={status}"
        if health not in {"healthy", "none"}:
            return False, f"external_health_error=container_health_not_acceptable name={name} health={health}"
        if oom != "false":
            return False, f"external_health_error=container_oom_killed name={name} oom={oom}"
    missing = [role for role, count in counts.items() if count == 0]
    if missing:
        return False, "external_health_error=required_role_missing roles=" + ",".join(missing)
    return True, f"external_health=verified scout_count={counts['scout']} homeassistant_count={counts['homeassistant']}"


def compare_ids(before: str, after: str) -> tuple[bool, str]:
    try:
        old = parse_snapshot(before)
        new = parse_snapshot(after)
    except SnapshotError as exc:
        return False, f"external_identity_error={exc}"
    old_ids = {(name.lower(), container_id) for container_id, name, *_ in old}
    new_ids = {(name.lower(), container_id) for container_id, name, *_ in new}
    if old_ids != new_ids:
        return False, "external_identity_error=container_ids_changed"
    if not old_ids:
        return False, "external_identity_error=matching_containers_not_found"
    return True, f"external_container_identity=unchanged count={len(old_ids)}"


def docker_container_state(docker: str, container_id: str, run=subprocess.run) -> str:
    if not ID_RE.fullmatch(container_id):
        raise SnapshotError("docker_container_id_invalid")
    inspected = run(
        [docker, "inspect", "--format", "{{json .State}}", container_id],
        text=True, capture_output=True, check=False,
    )
    if inspected.returncode:
        raise SnapshotError("docker_container_inspect_failed")
    lines = inspected.stdout.splitlines()
    if len(lines) != 1 or not lines[0]:
        raise SnapshotError("docker_inspect_output_incomplete")
    try:
        state = json.loads(lines[0])
    except (json.JSONDecodeError, TypeError):
        raise SnapshotError("docker_inspect_state_invalid") from None
    status = state.get("Status")
    health_state = state.get("Health")
    health = health_state.get("Status") if isinstance(health_state, dict) else "none"
    running_value = state.get("Running")
    oom_value = state.get("OOMKilled")
    if (not isinstance(status, str) or not isinstance(health, str)
            or type(running_value) is not bool or type(oom_value) is not bool):
        raise SnapshotError("docker_inspect_state_incomplete")
    return f"{str(running_value).lower()} {str(oom_value).lower()} {health}"


def docker_snapshot(docker: str, run=subprocess.run) -> str:
    listed = run([docker, "ps", "-a", "--no-trunc", "--format", "{{.ID}}|{{.Names}}"], text=True,
                            capture_output=True, check=False)
    if listed.returncode:
        raise SnapshotError("docker_container_list_failed")
    listed_rows = listed.stdout.splitlines()
    if any(not item for item in listed_rows):
        raise SnapshotError("docker_container_list_incomplete")
    records = []
    template = "{{.Id}}|{{json .State}}"
    for listed_row in listed_rows:
        parts = listed_row.split("|")
        if len(parts) != 2:
            raise SnapshotError("docker_container_list_format_invalid")
        container_id, name = parts
        name = name.lstrip("/")
        if not ID_RE.fullmatch(container_id):
            raise SnapshotError("docker_container_id_invalid")
        if not name or any(ch.isspace() for ch in name):
            raise SnapshotError("docker_container_name_invalid")
        if not any(pattern.search(name) for pattern in RELEVANT.values()):
            continue
        inspected = run([docker, "inspect", "--format", template, container_id],
                                   text=True, capture_output=True, check=False)
        if inspected.returncode:
            raise SnapshotError(f"docker_container_inspect_failed name={name}")
        lines = inspected.stdout.splitlines()
        if len(lines) != 1 or not lines[0]:
            raise SnapshotError(f"docker_inspect_output_incomplete name={name}")
        fields = lines[0].split("|", 1)
        if len(fields) != 2:
            raise SnapshotError(f"docker_inspect_format_invalid name={name}")
        inspected_id, state_json = fields
        if inspected_id != container_id:
            raise SnapshotError(f"docker_inspect_identity_changed name={name}")
        try:
            state = json.loads(state_json)
        except (json.JSONDecodeError, TypeError):
            raise SnapshotError(f"docker_inspect_state_invalid name={name}") from None
        status = state.get("Status")
        health_state = state.get("Health")
        health = health_state.get("Status") if isinstance(health_state, dict) else "none"
        running_value = state.get("Running")
        oom_value = state.get("OOMKilled")
        if (not isinstance(status, str) or not isinstance(health, str)
                or type(running_value) is not bool or type(oom_value) is not bool):
            raise SnapshotError(f"docker_inspect_state_incomplete name={name}")
        records.extend(parse_snapshot("|".join((inspected_id, name, status, health, str(oom_value).lower()))))
    unique = {(row[0], row[1]): row for row in records}
    return "".join("|".join(row) + "\n" for row in sorted(unique.values(), key=lambda row: (row[1].lower(), row[0])))


def main(argv: list[str]) -> int:
    if len(argv) == 4 and argv[1] == "inspect-state":
        try:
            print(docker_container_state(argv[2], argv[3]))
            return 0
        except SnapshotError as exc:
            print(f"external_health_error={exc}", file=sys.stderr)
            return 2
    if len(argv) == 3 and argv[1] == "snapshot":
        try:
            sys.stdout.write(docker_snapshot(argv[2]))
            return 0
        except SnapshotError as exc:
            print(f"external_health_error={exc}", file=sys.stderr)
            return 2
    if len(argv) == 3 and argv[1] == "validate":
        try:
            content = Path(argv[2]).read_text(encoding="utf-8")
        except OSError:
            print("external_health_error=snapshot_unreadable", file=sys.stderr)
            return 2
        ok, message = validate_snapshot(content)
        print(message, file=sys.stdout if ok else sys.stderr)
        return 0 if ok else 1
    if len(argv) == 4 and argv[1] == "compare":
        try:
            before = Path(argv[2]).read_text(encoding="utf-8")
            after = Path(argv[3]).read_text(encoding="utf-8")
        except OSError:
            print("external_identity_error=snapshot_unreadable", file=sys.stderr)
            return 2
        ok, message = compare_ids(before, after)
        print(message, file=sys.stdout if ok else sys.stderr)
        return 0 if ok else 1
    print("usage: external-health.py inspect-state DOCKER ID | snapshot DOCKER | validate SNAPSHOT | compare BEFORE AFTER", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
