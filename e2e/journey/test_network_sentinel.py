from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import socket
import os
import shutil
import subprocess
import threading
import unittest
from urllib.request import ProxyHandler, build_opener
from unittest.mock import patch

from network_sentinel import NetworkSentinelProxy


class NetworkSentinelTests(unittest.TestCase):
    def test_forwards_http_and_records_destination_without_request_details(self):
        class OriginHandler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *_args):
                return

        origin = ThreadingHTTPServer(("127.0.0.1", 0), OriginHandler)
        thread = threading.Thread(target=origin.serve_forever, daemon=True)
        thread.start()
        try:
            with NetworkSentinelProxy() as proxy:
                opener = build_opener(ProxyHandler({"http": proxy.url}))
                with patch.dict(os.environ, {"NO_PROXY": "", "no_proxy": ""}):
                    response = opener.open(f"http://127.0.0.1:{origin.server_port}/private/path?token=hidden")
                self.assertEqual(response.read(), b"ok")
                self.assertEqual(proxy.events, [("GET", "127.0.0.1", origin.server_port)])
                self.assertNotIn("private", repr(proxy.events))
                self.assertNotIn("hidden", repr(proxy.events))
        finally:
            origin.shutdown()
            origin.server_close()
            thread.join(timeout=5)

    def test_blocks_openai_connect_before_opening_upstream(self):
        with NetworkSentinelProxy() as proxy:
            with socket.create_connection(("127.0.0.1", proxy.server.server_port), timeout=3) as client:
                client.sendall(b"CONNECT api.openai.com:443 HTTP/1.1\r\nHost: api.openai.com:443\r\n\r\n")
                response = client.recv(4096)
            self.assertIn(b"502", response)
            self.assertEqual(proxy.events, [("CONNECT", "api.openai.com", 443)])

    def test_node24_fetch_uses_environment_proxy_for_local_and_openai_destinations(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Journey Node runtime is unavailable")
        version = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=5)
        try:
            major = int(version.stdout.strip().lstrip("v").split(".", 1)[0])
        except ValueError:
            self.skipTest("Journey Node runtime version is unavailable")
        if version.returncode != 0 or major < 24:
            self.skipTest("Node 24 env-proxy support is required")

        class OriginHandler(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802 - BaseHTTPRequestHandler API
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *_args):
                return

        origin = ThreadingHTTPServer(("127.0.0.1", 0), OriginHandler)
        thread = threading.Thread(target=origin.serve_forever, daemon=True)
        thread.start()
        try:
            with NetworkSentinelProxy() as proxy:
                env = dict(os.environ, NODE_USE_ENV_PROXY="1", HTTP_PROXY=proxy.url,
                           HTTPS_PROXY=proxy.url, http_proxy=proxy.url, https_proxy=proxy.url,
                           ALL_PROXY=proxy.url, all_proxy=proxy.url, NO_PROXY="", no_proxy="")
                local = subprocess.run(
                    [node, "-e", f"fetch('http://127.0.0.1:{origin.server_port}/').then(async r => {{"
                                 "if (!r.ok || await r.text() !== 'ok') process.exit(2);"
                                 "}).catch(() => process.exit(3))"],
                    env=env, capture_output=True, text=True, timeout=10)
                blocked = subprocess.run(
                    [node, "-e", "fetch('https://api.openai.com/v1/models').then(() => process.exit(4))"
                                 ".catch(() => process.exit(0))"],
                    env=env, capture_output=True, text=True, timeout=10)
                self.assertEqual(local.returncode, 0, local.stderr)
                self.assertEqual(blocked.returncode, 0, blocked.stderr)
                self.assertIn(("CONNECT", "127.0.0.1", origin.server_port), proxy.events)
                self.assertIn(("CONNECT", "api.openai.com", 443), proxy.events)
        finally:
            origin.shutdown()
            origin.server_close()
            thread.join(timeout=5)


if __name__ == "__main__":
    unittest.main()
