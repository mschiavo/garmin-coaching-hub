#!/bin/sh
# Read-only NAS diagnostics. Never starts/stops containers or reads env files/data.
set -eu
umask 077
export PATH=/var/packages/ContainerManager/target/usr/bin:$PATH
operator=${SUDO_USER:?Run through an existing sudo session}
operator_home=$(awk -F: -v user="$operator" '$1==user {print $6}' /etc/passwd)
test -n "$operator_home" && test -d "$operator_home"
operator_group=$(id -gn "$operator")
stack=/volume1/docker/garmin-coaching-hub/stack
output=$operator_home/.gch-v43-deploy/diagnostic-final.txt
mkdir -p "$operator_home/.gch-v43-deploy"
chmod 0700 "$operator_home/.gch-v43-deploy"
report=$output

python3 - "$stack" "$report" <<'PY'
import json
import re
import subprocess
import sys

stack, output = sys.argv[1:]
lines = []


def run(*args):
    result = subprocess.run(args, capture_output=True, text=True, errors="replace")
    return result.returncode, result.stdout, result.stderr


def sanitize(value):
    value = re.sub(r"(?i)\b(?:postgres(?:ql)?|https?)://[^\s'\"]+", "[URL REDACTED]", value)
    value = re.sub(r"\bGCDC_[A-Za-z0-9_-]+", "[GARMIN KEY REDACTED]", value)
    value = re.sub(r"(?i)(password|passwd|secret|token|jwt|api[_ -]?key|authorization|bearer)(\s*[:=]\s*)[^\s,;]+",
                   r"\1\2[REDACTED]", value)
    if re.search(r"(?i)(SUPABASE_DATABASE_URL|GARMIN_PERSONAL_API_KEY|POSTGRES_PASSWORD|JWT_SECRET|SERVICE_ROLE_KEY)", value):
        return "[SENSITIVE LINE SUPPRESSED]"
    return value[:400]


def section(name, content):
    lines.append("## " + name)
    lines.extend(sanitize(line) for line in content.splitlines() if line.strip())


for path in (
    "/var/services/homes/slave/.gch-v43-deploy/report.txt",
    "/var/services/homes/slave/.gch-v43-deploy/resume-report.txt",
    "/var/services/homes/slave/.gch-v43-deploy/finish-report.txt",
    "/volume1/docker/garmin-coaching-hub/job-status.log",
    "/volume1/docker/garmin-coaching-hub/resource-sync.log",
):
    try:
        with open(path, encoding="utf-8", errors="replace") as stream:
            section("file " + path, "".join(stream.readlines()[-160:]))
    except FileNotFoundError:
        lines.append("file_missing=" + path)
    except PermissionError:
        lines.append("file_unreadable=" + path)

code, stdout, stderr = run("docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=garmin-v43")
ids = stdout.split() if code == 0 else []
lines.append(f"garmin_container_count={len(ids)}")
for container in ids:
    code, stdout, stderr = run("docker", "inspect", "--format",
                                "{{.Name}}|{{.Config.Image}}|{{.State.Status}}|{{.State.ExitCode}}|{{.State.Error}}|{{.State.OOMKilled}}|{{.State.StartedAt}}|{{.State.FinishedAt}}|{{.RestartCount}}",
                                container)
    if code == 0:
        section("container inspect", stdout)
    code, stdout, stderr = run("docker", "logs", "--timestamps", "--tail", "250", container)
    if code == 0:
        relevant = [line for line in (stdout + "\n" + stderr).splitlines()
                    if re.search(r"(?i)error|fatal|fail|denied|invalid|could not|cannot|tls|ssl|dns|timeout|refused|unauthorized|authentication", line)]
        section("container error log lines", "\n".join(relevant[-100:]))

code, stdout, stderr = run("docker", "events", "--since", "24h", "--until", "0s",
                            "--filter", "label=com.docker.compose.project=garmin-v43",
                            "--format", "{{json .}}")
if code != 0:
    code, stdout, stderr = run("docker", "events", "--since", "24h", "--until", "0s",
                                "--filter", "label=com.docker.compose.project=garmin-v43",
                                "--format", "{{.Time}} {{.Type}} {{.Action}} {{json .Actor.Attributes}}")
section("docker events", stdout + stderr if code == 0 else "events_query_unavailable")

code, stdout, stderr = run("docker", "volume", "ls", "--filter",
                            "label=com.docker.compose.project=garmin-v43",
                            "--format", "{{.Name}}|{{.Driver}}|{{.Labels}}")
section("project volumes metadata", stdout if code == 0 else "volume_query_failed")
for volume in stdout.splitlines() if code == 0 else []:
    name = volume.split("|", 1)[0]
    code, detail, error = run("docker", "volume", "inspect", "--format",
                               "{{.Name}}|{{.Driver}}|{{.Mountpoint}}|{{.Labels}}", name)
    if code == 0:
        section("volume inspect metadata", detail)

code, stdout, stderr = run("docker", "ps", "--format", "{{.Names}}|{{.Status}}|{{.Ports}}")
section("running containers health overview", stdout if code == 0 else "docker_ps_failed")
code, stdout, stderr = run("docker", "stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}")
section("container resource snapshot", stdout if code == 0 else "docker_stats_failed")
try:
    with open("/proc/meminfo", encoding="ascii") as stream:
        for line in stream:
            if line.startswith(("MemAvailable:", "SwapFree:")):
                lines.append(line.strip())
except OSError:
    pass

# Only show relevant installer code lines, not configuration values.
installer = "/var/services/homes/slave/.gch-v43-deploy/install.sh"
try:
    with open(installer, encoding="utf-8", errors="replace") as stream:
        selected = [(number, line.rstrip()) for number, line in enumerate(stream, 1)
                    if ">/dev/null" in line and any(word in line for word in
                    ("writer", "sync", "run-writer", "nas-jobs", "measure_job"))]
    section("installer discarded-writer-output lines", "\n".join(
        f"line {number}: {sanitize(line)}" for number, line in selected))
except OSError:
    lines.append("installer_source=unavailable")

with open(output, "w", encoding="utf-8") as stream:
    stream.write("\n".join(lines) + "\n")
PY
chmod 0600 "$output"
chown "$operator:$operator_group" "$output"
printf '%s\n' 'Read-only diagnostics saved in ~/.gch-v43-deploy/diagnostic-final.txt'
