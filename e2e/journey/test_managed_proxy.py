"""Regression coverage for teardown while an upstream response body stalls."""
import http.client
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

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


if __name__ == "__main__":
    unittest.main()
