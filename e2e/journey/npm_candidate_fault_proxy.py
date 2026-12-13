"""Run-owned npm metadata/tarball proxy with scoped fault injection for Journey."""
from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
from typing import Iterator
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urlsplit
from urllib.request import Request, urlopen


class NpmCandidateFaultProxy:
    """Forward npm requests transparently, faulting only one exact package on demand."""

    def __init__(self, upstream: str):
        parsed = urlsplit(upstream)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.path not in {"", "/"}:
            raise ValueError("npm proxy upstream must be an HTTP(S) registry origin")
        self.upstream = upstream.rstrip("/")
        self.mode = "pass"
        self.package = ""
        self.version = ""
        self.hits: list[tuple[str, str]] = []
        self.tarball_paths: set[str] = set()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, _format: str, *_args: object) -> None:
                return

            def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
                path = urlsplit(self.path).path
                decoded_path = unquote(path)
                if owner.mode == "missing" and owner._metadata_for(decoded_path, owner.package):
                    owner.hits.append((owner.mode, "metadata"))
                    self._respond(404, b'{"error":"Not Found"}\n', "application/json")
                    return
                try:
                    request = Request(owner.upstream + self.path,
                                      headers={"Accept": self.headers.get("Accept", "*/*")})
                    with urlopen(request, timeout=90) as response:
                        body = response.read()
                        status = response.status
                        content_type = response.headers.get("Content-Type", "application/octet-stream")
                        headers = dict(response.headers.items())
                except HTTPError as error:
                    body, status = error.read(), error.code
                    content_type = error.headers.get("Content-Type", "application/json")
                    headers = dict(error.headers.items())
                except (OSError, URLError):
                    self._respond(502, b'{"error":"upstream unavailable"}\n', "application/json")
                    return

                if "json" in content_type.lower() and status == 200:
                    try:
                        payload = json.loads(body)
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        payload = None
                    if isinstance(payload, dict):
                        versions = payload.get("versions")
                        if isinstance(versions, dict):
                            for version, manifest in versions.items():
                                if not isinstance(manifest, dict) or not isinstance(manifest.get("dist"), dict):
                                    continue
                                tarball = manifest["dist"].get("tarball")
                                if not isinstance(tarball, str):
                                    continue
                                tarball_parts = urlsplit(tarball)
                                tarball_path = tarball_parts.path
                                if manifest.get("name") == owner.package and version == owner.version:
                                    owner.tarball_paths.add(unquote(tarball_path))
                                suffix = f"?{tarball_parts.query}" if tarball_parts.query else ""
                                manifest["dist"]["tarball"] = owner.base_url + tarball_path + suffix
                        body = (json.dumps(payload, separators=(",", ":")) + "\n").encode()

                if owner.mode == "altered" and unquote(path) in owner.tarball_paths:
                    if not body:
                        body = b"x"
                    else:
                        body = bytes([body[0] ^ 1]) + body[1:]
                    owner.hits.append((owner.mode, "tarball"))
                    headers.pop("ETag", None)
                    headers.pop("Content-MD5", None)
                self._respond(status, body, content_type, headers)

            def _respond(self, status: int, body: bytes, content_type: str,
                         headers: dict[str, str] | None = None) -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                for key, value in (headers or {}).items():
                    if key.lower() in {"content-type", "content-length", "connection", "transfer-encoding",
                                       "etag", "content-md5"}:
                        continue
                    if key.lower() in {"cache-control", "last-modified", "npm-notice", "vary"}:
                        self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)
                self.close_connection = True

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"
        self._thread = threading.Thread(target=self.server.serve_forever, name="journey-npm-fault-proxy", daemon=True)

    @staticmethod
    def _metadata_for(path: str, package: str) -> bool:
        normalized = path.strip("/").replace("%2f", "/").replace("%2F", "/")
        return normalized == package or normalized == package.replace("/", "%2f")

    def set_fault(self, mode: str, package: str, version: str) -> None:
        if mode not in {"pass", "missing", "altered"}:
            raise ValueError(f"unsupported npm proxy fault: {mode}")
        self.mode, self.package, self.version = mode, package, version
        self.hits.clear()

    def start(self) -> "NpmCandidateFaultProxy":
        self._thread.start()
        return self

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        if self._thread.is_alive():
            self._thread.join(timeout=5)
        if self._thread.is_alive():
            raise RuntimeError("run-owned npm fault proxy did not stop")

    def __enter__(self) -> "NpmCandidateFaultProxy":
        return self.start()

    def __exit__(self, *_args: object) -> None:
        self.close()
