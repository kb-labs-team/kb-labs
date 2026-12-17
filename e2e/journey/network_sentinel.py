"""Run-owned HTTP proxy that records request destinations and blocks OpenAI hosts."""
from __future__ import annotations

from http.client import HTTPConnection, HTTPSConnection
from http.server import BaseHTTPRequestHandler
from managed_proxy import ManagedProxyServer
import select
import socket
import threading
from urllib.parse import urlsplit, urlunsplit


class NetworkSentinelProxy:
    """Forward HTTP/CONNECT traffic while recording host-only evidence."""

    def __init__(self):
        self.events: list[tuple[str, int, str]] = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _format: str, *_args: object) -> None:
                return

            def do_CONNECT(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
                target = urlsplit("//" + self.path)
                host = (target.hostname or "").lower().rstrip(".")
                port = target.port or 443
                owner._record("CONNECT", host, port)
                if owner._is_openai_host(host):
                    self._respond(502, b"OpenAI requests are blocked by the Journey observer.\n")
                    return
                if not host:
                    self._respond(400, b"Invalid CONNECT target.\n")
                    return
                try:
                    upstream = socket.create_connection((host, port), timeout=30)
                except OSError:
                    self._respond(502, b"Upstream connection failed.\n")
                    return
                owner.server.track_upstream(upstream)
                self.send_response(200, "Connection Established")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                try:
                    self.connection.setblocking(False)
                    upstream.setblocking(False)
                    sockets = (self.connection, upstream)
                    while True:
                        readable, _, exceptional = select.select(sockets, (), sockets, 30)
                        if exceptional or not readable:
                            break
                        for source in readable:
                            destination = upstream if source is self.connection else self.connection
                            data = source.recv(65536)
                            if not data:
                                return
                            destination.sendall(data)
                except OSError:
                    pass
                finally:
                    owner.server.release_upstream(upstream)
                    upstream.close()

            def do_GET(self) -> None:  # noqa: N802
                self._forward_http()

            def do_HEAD(self) -> None:  # noqa: N802
                self._forward_http()

            def do_POST(self) -> None:  # noqa: N802
                self._forward_http()

            def do_PUT(self) -> None:  # noqa: N802
                self._forward_http()

            def do_PATCH(self) -> None:  # noqa: N802
                self._forward_http()

            def do_DELETE(self) -> None:  # noqa: N802
                self._forward_http()

            def do_OPTIONS(self) -> None:  # noqa: N802
                self._forward_http()

            def _forward_http(self) -> None:
                target = urlsplit(self.path)
                if target.scheme not in {"http", "https"} or not target.hostname:
                    self._respond(400, b"Proxy request must use an absolute HTTP URL.\n")
                    return
                host = target.hostname.lower().rstrip(".")
                port = target.port or (443 if target.scheme == "https" else 80)
                owner._record(self.command, host, port)
                if owner._is_openai_host(host):
                    self._respond(502, b"OpenAI requests are blocked by the Journey observer.\n")
                    return
                connection_type = HTTPSConnection if target.scheme == "https" else HTTPConnection
                connection = connection_type(host, port, timeout=5)
                upstream_socket = None
                body = self.rfile.read(int(self.headers.get("Content-Length", "0") or "0"))
                headers = {key: value for key, value in self.headers.items()
                           if key.lower() not in {"proxy-connection", "proxy-authorization", "connection",
                                                  "content-length", "host"}}
                try:
                    upstream_socket = owner.server.connect_upstream(connection)
                    connection.request(self.command,
                                       urlunsplit(("", "", target.path or "/", target.query, "")),
                                       body=body, headers=headers)
                    response = connection.getresponse()
                    data = response.read()
                    self.send_response(response.status, response.reason)
                    for key, value in response.getheaders():
                        if key.lower() not in {"connection", "content-length", "transfer-encoding",
                                               "proxy-authenticate", "proxy-authorization"}:
                            self.send_header(key, value)
                    self.send_header("Content-Length", str(len(data)))
                    self.send_header("Connection", "close")
                    self.end_headers()
                    self.wfile.write(data)
                    self.close_connection = True
                except OSError:
                    self._respond(502, b"Upstream request failed.\n")
                finally:
                    if upstream_socket is not None:
                        owner.server.release_upstream(upstream_socket)
                    connection.close()

            def _respond(self, status: int, body: bytes) -> None:
                self.send_response(status)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
                self.close_connection = True

        self.server = ManagedProxyServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self._thread = threading.Thread(target=self.server.serve_forever,
                                        name="journey-network-sentinel", daemon=True)

    @staticmethod
    def _is_openai_host(host: str) -> bool:
        return host == "openai.com" or host.endswith(".openai.com")

    def _record(self, method: str, host: str, port: int) -> None:
        # Host-only records deliberately exclude URL paths, headers, and bodies.
        self.events.append((method, host, port))

    def start(self) -> "NetworkSentinelProxy":
        self._thread.start()
        return self

    def close(self) -> None:
        self.server.shutdown()
        self.server.close_connections()
        self.server.server_close()
        if self._thread.is_alive():
            self._thread.join(timeout=5)
        if self._thread.is_alive():
            raise RuntimeError("run-owned network sentinel did not stop")

    def __enter__(self) -> "NetworkSentinelProxy":
        return self.start()

    def __exit__(self, *_args: object) -> None:
        self.close()
