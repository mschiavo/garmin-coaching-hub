#!/bin/sh
# Read-only diagnosis of a stopped Garmin Compose project. No raw logs leave root.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run through sudo}
home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
test -n "$home" && test -d "$home/.gch-v43-deploy"
report=$home/.gch-v43-deploy/database-diagnostic.txt
python3 - "$report" <<'PY'
import json
import re
import subprocess
import sys

report = sys.argv[1]


def command(*args):
    result = subprocess.run(args, capture_output=True, text=True, errors="replace")
    return result.returncode, result.stdout, result.stderr


def safe_line(value):
    value = re.sub(r"(?i)\b(?:postgres(?:ql)?|https?)://\S+", "[redacted-url]", value)
    value = re.sub(r"\bGCDC_\S+", "[redacted-key]", value)
    value = re.sub(r"\b[A-Za-z0-9_./+=-]{32,}\b", "[redacted-value]", value)
    if re.search(r"(?i)password|secret|token|jwt|credential|api.key|bearer", value):
        return "[sensitive diagnostic line suppressed]"
    return value[:240]


lines = []
code, stdout, stderr = command("docker", "compose", "--project-directory",
                                "/volume1/docker/garmin-coaching-hub/stack", "config", "--quiet")
lines.append(f"compose_config_exit={code}")
code, stdout, stderr = command("docker", "image", "inspect", "garmin-v43-db:latest",
                                "--format", "{{.Architecture}}")
lines.append(f"db_image_arch={stdout.strip() if code == 0 else 'missing'}")
code, stdout, stderr = command("docker", "ps", "-aq", "--filter",
                                "label=com.docker.compose.project=garmin-v43")
ids = stdout.split() if code == 0 else []
lines.append(f"garmin_container_count={len(ids)}")
for container in ids:
    code, stdout, stderr = command("docker", "inspect", "--format",
                                    "{{json .State}}|{{.Name}}", container)
    if code:
        lines.append("container_inspect_failed")
        continue
    state_text, name = stdout.strip().split("|", 1)
    state = json.loads(state_text)
    health = state.get("Health") or {}
    lines.append("container=" + name.lstrip("/") +
                 f" state={state['Status']} exit={state['ExitCode']}" +
                 f" oom={state['OOMKilled']} health={health.get('Status', 'none')}")
    if state.get("Error"):
        lines.append("docker_error=" + safe_line(state["Error"]))
    code, stdout, stderr = command("docker", "logs", "--tail", "140", container)
    raw = (stdout + "\n" + stderr).splitlines()
    matches = [safe_line(line) for line in raw if re.search(
        r"(?i)error|fatal|fail|denied|invalid|could not|cannot|no space|initdb|ready to accept|shutting down", line
    )]
    lines.append(f"diagnostic_log_lines={len(matches)}")
    lines.extend(matches[-18:])
code, stdout, stderr = command("docker", "volume", "ls", "--filter",
                                "label=com.docker.compose.project=garmin-v43", "--format", "{{.Name}}")
lines.append("project_volumes=" + ",".join(stdout.splitlines()) if code == 0
             else "project_volumes=unavailable")
with open(report, "w", encoding="utf-8") as output:
    output.write("\n".join(lines) + "\n")
PY
chown "$operator:$(id -gn "$operator")" "$report"
printf '%s\n' 'Read-only Docker diagnostic saved in the private SSH home'
