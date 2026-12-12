"""Safe helpers for identifying a Compose job image and startup failures."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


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


def _read_anon_key(env_file: Path) -> str:
    values = []
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            if line.startswith("ANON_KEY="):
                value = line.split("=", 1)[1]
                if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
                    value = value[1:-1]
                values.append(value)
    except OSError:
        raise ValueError("anon_key_source_unavailable")
    if len(values) != 1 or not values[0]:
        raise ValueError("anon_key_missing_or_ambiguous")
    key = values[0]
    if len(key) > 4096 or not key.isascii() or any(ord(char) < 33 or ord(char) > 126 for char in key):
        raise ValueError("anon_key_format_invalid")
    return key


def _http_status(url: str, api_key: str = ""):
    headers = {"apikey": api_key} if api_key else {}
    request = Request(url, headers=headers, method="GET")
    try:
        with urlopen(request, timeout=8) as response:
            return response.status, ""
    except HTTPError as error:
        return error.code, ""
    except (URLError, OSError, TimeoutError):
        return None, "gateway_unreachable"


def auth_gateway_health(url: str, env_file: Path):
    try:
        parsed = urlsplit(url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return 1, "auth_gateway_health=failed reason=health_url_invalid"
        key = _read_anon_key(env_file)
    except (ValueError, TypeError):
        return 1, "auth_gateway_health=failed reason=anon_key_unavailable_or_invalid"

    anonymous_status, error = _http_status(url)
    if error:
        return 1, "auth_gateway_health=failed reason=" + error
    if anonymous_status != 401:
        return 1, "auth_gateway_health=failed reason=anonymous_request_not_rejected"

    invalid_status, error = _http_status(url, "gch-invalid-health-probe-key")
    if error:
        return 1, "auth_gateway_health=failed reason=" + error
    if invalid_status != 401:
        return 1, "auth_gateway_health=failed reason=invalid_apikey_not_rejected"

    authorized_status, error = _http_status(url, key)
    if error:
        return 1, "auth_gateway_health=failed reason=" + error
    if authorized_status != 200:
        return 1, "auth_gateway_health=failed reason=authorized_health_request_failed"
    return 0, "auth_gateway_health=passed anonymous=401 invalid_apikey=401 authorized=200"


def _failure(code, reason):
    return code, reason


def _validate_baseline_identity(config):
    services = config.get("services", {})
    required = {"db", "auth", "rest", "api-gw", "web", "writer"}
    if not required.issubset(services):
        return _failure(2, "required_service_missing")
    project = config.get("name")
    simulation = os.environ.get("GCH_RELEASE_SIMULATION") == "1"
    expected_project = os.environ.get("GCH_SIMULATION_PROJECT", "") if simulation else "garmin-v43"
    if not expected_project or project != expected_project:
        return _failure(3, "compose_project_mismatch")
    rest = services["rest"].get("image", "")
    if "postgrest" not in rest.lower() or "v16.6" not in rest:
        return _failure(4, "postgrest_image_mismatch")

    writer = services["writer"]
    if "jobs" not in writer.get("profiles", []):
        return _failure(5, "writer_jobs_profile_missing")
    volumes = writer.get("volumes") or []
    if any("server.key" in str(volume).lower() or "/tls" in str(volume).lower()
           for volume in volumes):
        return _failure(6, "writer_private_key_mount_forbidden")
    expected_web_host = os.environ.get("GCH_SIM_WEB_PUBLISHED_HOST", "192.168.0.27") if simulation else "192.168.0.27"
    expected_web_port = os.environ.get("GCH_SIM_WEB_PUBLISHED_PORT", "8782") if simulation else "8782"
    published = any(
        isinstance(port, dict) and str(port.get("target")) == "8080"
        and str(port.get("published")) == expected_web_port and port.get("host_ip") == expected_web_host
        for port in services["web"].get("ports", []) or []
    )
    if not published:
        return _failure(9, "dashboard_lan_port_binding_mismatch")
    return 0, (services, project, rest, writer)


def validate_release_baseline(config):
    """Check production identity without requiring the not-yet-installed CA mount."""
    code, value = _validate_baseline_identity(config)
    if code:
        return code, value
    return 0, "production_baseline_identity_valid"


def _service_environment_value(service, name, compose_dir):
    environment = service.get("environment") or {}
    value = environment.get(name) if isinstance(environment, dict) else None
    if value is not None:
        return str(value)
    for env_file in service.get("env_file", []) or []:
        env_path = env_file.get("path") if isinstance(env_file, dict) else env_file
        if not env_path:
            continue
        path = Path(env_path)
        if not path.is_absolute():
            path = compose_dir / path
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines:
            if line.startswith(name + "="):
                return line.split("=", 1)[1].strip().strip("\"'")
    return None


def validate_release_compose(config, compose_dir):
    """Validate the CA-enabled candidate and return only non-secret metadata."""
    code, value = _validate_baseline_identity(config)
    if code:
        return code, value
    services, project, rest, writer = value
    volumes = writer.get("volumes") or []
    ca_mounts = [volume for volume in volumes if isinstance(volume, dict)
                 and volume.get("type") == "volume"
                 and volume.get("source") == "db-ca"
                 and volume.get("target") == "/etc/gch-ca"
                 and volume.get("read_only")]
    if len(ca_mounts) != 1 or len(volumes) != 1:
        details = []
        for index, volume in enumerate(volumes):
            if not isinstance(volume, dict):
                details.append(f"mount_{index}=unparsed")
                continue
            target = str(volume.get("target", ""))
            if re.search(r"(?i)(password|secret|token|key|credential)", target):
                target = "[sensitive-target-suppressed]"
            else:
                target = re.sub(r"[^A-Za-z0-9_./-]", "?", target)
            mount_type = re.sub(r"[^A-Za-z0-9_.-]", "?", str(volume.get("type", "unknown")))
            details.append(
                f"mount_{index}=type:{mount_type}"
                f",target:{target or 'missing'}"
                f",read_only:{str(bool(volume.get('read_only'))).lower()}"
                f",db_ca_source:{str(volume.get('source') == 'db-ca').lower()}"
            )
        reason = (f"writer_volume_contract_failed volume_count={len(volumes)} "
                  f"db_ca_readonly_mount_count={len(ca_mounts)} " + " ".join(details))
        return _failure(7, reason.strip())
    ca_volume_spec = (config.get("volumes") or {}).get("db-ca") or {}
    expected_ca_volume = (
        os.environ.get("GCH_SIM_CA_VOLUME", "") if os.environ.get("GCH_RELEASE_SIMULATION") == "1"
        else "garmin-v43_db-ca-v45-consolidation"
    )
    if not expected_ca_volume or not ca_volume_spec.get("external") or ca_volume_spec.get("name") != expected_ca_volume:
        return _failure(10, "candidate_ca_volume_identity_mismatch")

    dsn = _service_environment_value(writer, "SUPABASE_DATABASE_URL", compose_dir) or ""
    if not dsn:
        return _failure(8, "writer_database_dsn_unavailable")
    try:
        parsed = urlsplit(dsn)
        host = parsed.hostname or ""
        query = parse_qs(parsed.query, keep_blank_values=True)
        modes = query.get("sslmode", [])
        ca_values = query.get("sslrootcert", [])
    except Exception:
        host, modes, ca_values = "", [], []
    if host != "db":
        return _failure(8, "writer_database_host_mismatch")
    if len(modes) > 1:
        return _failure(11, "writer_duplicate_sslmode_parameters")
    dsn_sslmode = modes[0] if modes else ""
    # connect_verified() rejects modes that allow an unverified connection,
    # then passes sslmode="verify-full" directly to psycopg.connect().
    # An absent mode (or libpq mode upgraded by that helper) therefore has an
    # effective verify-full contract, proven again by the runtime TLS probe.
    if dsn_sslmode in {"disable", "allow", "prefer"}:
        return _failure(11, "writer_sslmode_allows_unverified_transport")
    if dsn_sslmode not in {"", "verify-full", "require", "verify-ca"}:
        return _failure(11, "writer_sslmode_not_supported_by_verified_writer")
    if len(ca_values) > 1:
        return _failure(12, "writer_duplicate_ca_parameters")
    dsn_ca_path = ca_values[0] if ca_values else ""
    if dsn_ca_path and dsn_ca_path != "/etc/gch-ca/server.crt":
        return _failure(12, "writer_ca_path_mismatch")
    ca_path = dsn_ca_path or "/etc/gch-ca/server.crt"

    # Cron follows DSM's system clock, while civil Garmin dates follow the
    # writer's application timezone. The app defaults to Europe/Rome; reject
    # an explicit conflicting value and verify the IANA rules in its image.
    writer_timezone = _service_environment_value(writer, "GARMIN_TIMEZONE", compose_dir)
    writer_timezone = "Europe/Rome" if writer_timezone is None else writer_timezone
    if writer_timezone != "Europe/Rome":
        return _failure(13, "writer_application_timezone_mismatch")

    def image(name):
        return services[name].get("image") or f"{project}-{name}"

    return 0, {
        "WEB_IMAGE": image("web"),
        "WRITER_IMAGE": image("writer"),
        "REST_IMAGE": rest,
        "WEB_HOST": (os.environ.get("GCH_SIM_WEB_HOST", "") if os.environ.get("GCH_RELEASE_SIMULATION") == "1" else "192.168.0.27"),
        "WEB_PORT": (os.environ.get("GCH_SIM_WEB_PORT", "") if os.environ.get("GCH_RELEASE_SIMULATION") == "1" else "8782"),
        "WRITER_HOST": host,
        "WRITER_SSLMODE": "verify-full",
        "WRITER_TLS_ENFORCEMENT": "connect_verified",
        "WRITER_CA_PATH": ca_path,
        "WRITER_CA_VOLUME": ca_volume_spec["name"],
        "WRITER_CA_MOUNT": "readonly",
        "WRITER_PRIVATE_KEY_MOUNT": "no",
        "WRITER_TIMEZONE": writer_timezone,
    }


def release_contract_cli(compose_dir):
    try:
        config = json.load(sys.stdin)
    except (json.JSONDecodeError, OSError):
        print("compose_contract_error=invalid_rendered_json", file=sys.stderr)
        return 1
    code, result = validate_release_compose(config, compose_dir)
    if code:
        print(f"compose_contract_error={result}", file=sys.stderr)
        return code
    for key, value in result.items():
        print(f"{key}={value}")
    return 0


def main() -> int:
    if sys.argv[1:2] == ["auth-health"] and len(sys.argv) == 4:
        code, result = auth_gateway_health(sys.argv[2], Path(sys.argv[3]))
        print(result, file=sys.stderr if code else sys.stdout)
        return code
    if sys.argv[1:2] == ["contract"] and len(sys.argv) == 3:
        return release_contract_cli(Path(sys.argv[2]))
    if sys.argv[1:2] == ["baseline"] and len(sys.argv) == 2:
        try:
            config = json.load(sys.stdin)
        except (json.JSONDecodeError, OSError):
            print("compose_baseline_error=invalid_rendered_json", file=sys.stderr)
            return 1
        code, result = validate_release_baseline(config)
        if code:
            print(f"compose_baseline_error={result}", file=sys.stderr)
            return code
        print(f"compose_baseline={result}")
        return 0
    if len(sys.argv) != 3 or sys.argv[1] not in {"image", "classify"}:
        print("usage: compose-job.py image SERVICE | classify - | baseline | contract COMPOSE_DIR | auth-health URL ENV_FILE", file=sys.stderr)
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
