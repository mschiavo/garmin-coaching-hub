"""Resolve the dashboard URL from Docker's published web-container binding."""
import ipaddress
import json
import sys


def endpoint(raw):
    ports = json.loads(raw)
    bindings = ports.get("8080/tcp")
    if not isinstance(bindings, list) or len(bindings) != 1:
        raise ValueError("expected exactly one published 8080/tcp binding")
    binding = bindings[0]
    host = binding.get("HostIp", "")
    port = int(binding.get("HostPort", "0"))
    ip = ipaddress.ip_address(host)
    if ip.is_unspecified or not 1 <= port <= 65535:
        raise ValueError("published address is not directly reachable")
    rendered = f"[{ip}]:{port}" if ip.version == 6 else f"{ip}:{port}"
    return f"http://{rendered}/"


if __name__ == "__main__":
    try:
        print(endpoint(sys.stdin.read()))
    except Exception as error:
        print(f"dashboard binding invalid: {type(error).__name__}", file=sys.stderr)
        sys.exit(1)
