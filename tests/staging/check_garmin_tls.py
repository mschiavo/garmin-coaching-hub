"""Exercise the installed Garmin client against a local TLS-only API stub."""
from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import ssl
import threading
from tempfile import TemporaryDirectory

import requests
from garmin_personal_api import GarminPersonalApiClient, PersonalApiAuthenticator


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        if self.path != "/personalapitoken-service/personal-api/personal-api-key/token" or self.headers.get("Authorization") != "ApiKey synthetic-key":
            self.send_error(401)
            return
        token = "eyJhbGciOiJub25lIn0.eyJleHAiOjQxMDAwMDAwMDB9.signature"
        self.send_response(200)
        self.end_headers()
        self.wfile.write(token.encode())

    def do_GET(self):
        if self.path != "/synthetic/activities" or self.headers.get("Authorization") != "Bearer eyJhbGciOiJub25lIn0.eyJleHAiOjQxMDAwMDAwMDB9.signature":
            self.send_error(401)
            return
        body = json.dumps([{"activityId": 990000000000000001, "distance": 3210}]).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def server(cert: Path, key: Path):
    httpd = HTTPServer(("127.0.0.1", 0), Stub)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    httpd.socket = context.wrap_socket(httpd.socket, server_side=True)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def expect_tls_rejection(base_url: str, ca: Path, expected: tuple[str, ...], label: str):
    os.environ["GARMIN_PERSONAL_API_BASE_URL"] = base_url
    os.environ["REQUESTS_CA_BUNDLE"] = str(ca)
    try:
        with GarminPersonalApiClient("synthetic-token") as client:
            client.get("/synthetic/activities")
    except requests.exceptions.SSLError as error:
        if not any(marker in str(error).lower() for marker in expected):
            raise SystemExit(f"Garmin TLS rejected for an unexpected reason: {label}") from None
        print(f"garmin_tls_{label}=rejected")
    else:
        raise SystemExit(f"Garmin TLS accepted an invalid peer: {label}")


with TemporaryDirectory(prefix="gch-garmin-tls-") as temporary:
    cache = Path(temporary) / "token.json"
    certs = Path("/certs")
    good = server(certs / "garmin.crt", certs / "garmin.key")
    base = f"https://localhost:{good.server_port}"
    os.environ["GARMIN_PERSONAL_API_BASE_URL"] = base
    os.environ["REQUESTS_CA_BUNDLE"] = str(certs / "ca.crt")
    with PersonalApiAuthenticator(bearer_token_cache_file=cache) as authenticator:
        token = authenticator.obtain_token("synthetic-key", force_refresh=True)
    if not token.access_token.endswith(".signature"):
        raise SystemExit("Synthetic Garmin authentication response was not accepted")
    with GarminPersonalApiClient(token.access_token) as client:
        result = client.get("/synthetic/activities")
    if result != [{"activityId": 990000000000000001, "distance": 3210}]:
        raise SystemExit("Garmin TLS stub response did not match")
    print("garmin_tls_valid_auth_and_activity_get=passed")
    good.shutdown()
    good.server_close()

    for label, cert, url, ca, markers in (
        ("untrusted_ca", "garmin.crt", "localhost", "wrong.crt", ("certificate verify failed",)),
        ("hostname_mismatch", "garmin.crt", "127.0.0.1", "ca.crt", ("ip address mismatch", "doesn't match", "not valid for")),
        ("expired_certificate", "garmin-expired.crt", "localhost", "ca.crt", ("certificate verify failed", "certificate has expired")),
    ):
        listening = server(certs / cert, certs / "garmin.key")
        expect_tls_rejection(
            f"https://{url}:{listening.server_port}",
            certs / ca,
            markers,
            label,
        )
        listening.shutdown()
        listening.server_close()

os.environ.pop("GARMIN_PERSONAL_API_BASE_URL", None)
os.environ.pop("REQUESTS_CA_BUNDLE", None)
