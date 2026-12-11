"""Safe helpers for identifying a Compose job image and startup failures."""

from __future__ import annotations

import json
import re
import sys


def writer_image(config: dict, service_name: str) -> str:
    service = config.get("services", {}).get(service_name)
    if not isinstance(service, dict):
        return ""
    image = service.get("image")
    if image:
        return str(image)
    project = config.get("name")
    if not project:
        return ""
    return f"{project}-{service_name}"


def startup_category(stderr: str) -> str:
    value = stderr.lower()
    if "unknown flag" in value or "unknown shorthand flag" in value or "unknown option" in value:
        return "compose_option_unsupported"
    if any(token in value for token in ("no such image", "image not found", "pull access denied")):
        return "writer_image_missing"
    if "no such service" in value or re.search(r"service .+ not found", value):
        return "compose_service_missing"
    if any(token in value for token in (
        "cannot locate specified dockerfile", "failed to read dockerfile",
        "unable to prepare context", "build context", "failed to solve",
    )):
        return "writer_build_context_invalid"
    if any(token in value for token in (
        "required variable", "variable is not set", "environment variable",
    )):
        return "compose_variable_missing"
    if "cannot connect to the docker daemon" in value or "permission denied" in value:
        return "docker_daemon_unavailable"
    if "invalid mount config" in value or "mounts denied" in value:
        return "writer_mount_invalid"
    if "network" in value and any(token in value for token in ("not found", "does not exist", "failed to create")):
        return "compose_network_unavailable"
    if any(token in value for token in ("no space left", "not enough memory", "out of memory")):
        return "host_resource_exhausted"
    if "build" in value and any(token in value for token in ("required", "not supported", "failed")):
        return "writer_build_unavailable"
    return "compose_startup_unclassified"


def main() -> int:
    if len(sys.argv) != 3 or sys.argv[1] not in {"image", "classify"}:
        print("usage: compose-job.py image SERVICE | classify -", file=sys.stderr)
        return 2
    if sys.argv[1] == "image":
        try:
            config = json.load(sys.stdin)
        except (json.JSONDecodeError, OSError):
            return 1
        print(writer_image(config, sys.argv[2]))
        return 0
    print(startup_category(sys.stdin.read()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
