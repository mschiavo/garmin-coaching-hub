import importlib.util
import json
from pathlib import Path
import unittest


MODULE = Path(__file__).with_name("dashboard-endpoint.py")
SPEC = importlib.util.spec_from_file_location("dashboard_endpoint", MODULE)
ENDPOINT = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ENDPOINT)


class DashboardEndpointTests(unittest.TestCase):
    def test_specific_lan_ip_and_host_port(self):
        mapping = {"8080/tcp": [{"HostIp": "192.168.0.27", "HostPort": "8782"}]}
        self.assertEqual(ENDPOINT.endpoint(json.dumps(mapping)), "http://192.168.0.27:8782/")

    def test_unreachable_wildcard_is_rejected(self):
        mapping = {"8080/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8782"}]}
        with self.assertRaises(ValueError):
            ENDPOINT.endpoint(json.dumps(mapping))

    def test_missing_published_port_is_rejected(self):
        with self.assertRaises(ValueError):
            ENDPOINT.endpoint("{}")


if __name__ == "__main__":
    unittest.main()
