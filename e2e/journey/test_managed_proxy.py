"""Regression coverage for teardown while an upstream response body stalls."""
import gzip
import http.client
import io
import json
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from network_sentinel import NetworkSentinelProxy
from npm_candidate_fault_proxy import NpmCandidateFaultProxy


class ManagedProxyTests(unittest.TestCase):
    def test_close_cancels_detached_response_socket(self):
        for kind in ("npm", "sentinel"):
            with self.subTest(kind=kind):
                sent = threading.Event()
                release = threading.Event()

                class Origin(BaseHTTPRequestHandler):
                    def log_message(self, *_args):
                        pass

                    def do_GET(self):
                        self.send_response(200)
                        self.send_header("Content-Length", "100")
                        self.send_header("Connection", "close")
                        self.end_headers()
                        self.wfile.flush()
                        sent.set()
                        release.wait(10)

                origin = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
                origin_thread = threading.Thread(target=origin.serve_forever, daemon=True)
                origin_thread.start()
                upstream = f"http://127.0.0.1:{origin.server_port}"
                proxy = (NpmCandidateFaultProxy(upstream) if kind == "npm" else NetworkSentinelProxy()).start()
                client = http.client.HTTPConnection("127.0.0.1", proxy.server.server_port, timeout=10)
                request = threading.Thread(target=lambda: client.request("GET", upstream + "/stall"), daemon=True)
                closer = threading.Thread(target=proxy.close, daemon=True)
                try:
                    request.start()
                    self.assertTrue(sent.wait(5), "origin did not send response headers")
                    closer.start()
                    closer.join(3)
                    self.assertFalse(closer.is_alive(), "proxy teardown waited for the stalled response body")
                finally:
                    release.set()
                    closer.join(5) if closer.ident is not None else proxy.close()
                    client.close()
                    request.join(5)
                    origin.shutdown()
                    origin.server_close()
                    origin_thread.join(5)

    def test_local_package_is_served_at_canonical_npm_tarball_route(self):
        class Origin(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                body = f"upstream:{self.path}".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        origin = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
        origin_thread = threading.Thread(target=origin.serve_forever, daemon=True)
        origin_thread.start()
        upstream = f"http://127.0.0.1:{origin.server_port}"
        with tempfile.TemporaryDirectory(prefix="journey-proxy-tarball-") as temp:
            packages_dir = Path(temp)
            tarball_path = packages_dir / "fixture-compat-plugin-1.0.0.tgz"
            manifest_bytes = (json.dumps({
                "name": "@kb-labs/fixture-compat-plugin",
                "version": "1.0.0",
            }) + "\n").encode("utf-8")
            buffer = io.BytesIO()
            with gzip.GzipFile(filename="", mode="wb", fileobj=buffer, mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode="w") as archive:
                    info = tarfile.TarInfo(name="package/package.json")
                    info.size = len(manifest_bytes)
                    archive.addfile(info, io.BytesIO(manifest_bytes))
            expected_bytes = buffer.getvalue()
            tarball_path.write_bytes(expected_bytes)

            with NpmCandidateFaultProxy(upstream, packages_dir=packages_dir) as proxy:
                client = http.client.HTTPConnection("127.0.0.1", proxy.server.server_port, timeout=5)
                try:
                    client.request("GET", "/@kb-labs/fixture-compat-plugin/-/fixture-compat-plugin-1.0.0.tgz")
                    response = client.getresponse()
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), expected_bytes)

                    client.request("GET", "/@kb-labs/unknown/-/unknown-9.9.9.tgz")
                    proxied = client.getresponse()
                    self.assertEqual(proxied.status, 200)
                    self.assertEqual(proxied.read(), b"upstream:/@kb-labs/unknown/-/unknown-9.9.9.tgz")
                finally:
                    client.close()
        origin.shutdown()
        origin.server_close()
        origin_thread.join(5)


if __name__ == "__main__":
    unittest.main()
