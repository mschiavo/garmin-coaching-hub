"""Verify the assembled frontend, personal login and the dashboard RPC contract."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request


def settings(path):
    return dict(line.split("=", 1) for line in path.read_text().splitlines() if "=" in line)


def main():
    root = Path(sys.argv[1])
    env = settings(root / ".env")
    owner = settings(root / "bootstrap.env")
    endpoint = env["VITE_SUPABASE_URL"]
    anon = env["VITE_SUPABASE_PUBLISHABLE_KEY"]

    def request(path, body=None, jwt=None):
        headers = {"apikey": anon, "Content-Type": "application/json"}
        if jwt:
            headers["Authorization"] = "Bearer " + jwt
        url = urllib.request.Request(endpoint + path, headers=headers,
                                    data=json.dumps(body).encode() if body is not None else None)
        with urllib.request.urlopen(url, timeout=15) as result:
            return result.read()

    assert b"<div id=" in request("/")
    try:
        request("/rest/v1/rpc/dashboard_data", {})
    except urllib.error.HTTPError as error:
        assert error.code in (401, 403)
    else:
        raise RuntimeError("Archive exposed to anonymous requests")
    token = json.loads(request("/auth/v1/token?grant_type=password", {
        "email": owner["GCH_OWNER_EMAIL"], "password": owner["GCH_OWNER_PASSWORD"],
    }))["access_token"]
    for rpc in ("dashboard_data", "dashboard_metadata_v2", "planning_list_cycles_v1"):
        assert json.loads(request("/rest/v1/rpc/" + rpc, {}, token)) is not None
    print("Frontend, login, anonymous denial, archive V2 and Planning RPC verified")
    if len(sys.argv) > 2:
        deadline = time.monotonic() + int(sys.argv[2])

        def traffic():
            calls = 0
            while time.monotonic() < deadline:
                for rpc in ("dashboard_metadata_v2", "planning_list_cycles_v1"):
                    request("/rest/v1/rpc/" + rpc, {}, token)
                    calls += 1
                time.sleep(0.10)
            return calls

        with ThreadPoolExecutor(max_workers=2) as pool:
            print(f"Authenticated RPC load: {sum(pool.map(lambda _: traffic(), range(2)))} calls")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        status = f" HTTP {exc.code}" if isinstance(exc, urllib.error.HTTPError) else ""
        print(f"Smoke check failed ({type(exc).__name__}){status}", file=sys.stderr)
        sys.exit(1)
