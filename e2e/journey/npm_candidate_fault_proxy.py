"""Run-owned npm metadata/tarball proxy with scoped fault injection for Journey."""
from __future__ import annotations

import json
import base64
import hashlib
from copy import deepcopy
from http.server import BaseHTTPRequestHandler
from http.client import HTTPConnection, HTTPSConnection
from managed_proxy import ManagedProxyServer
from pathlib import Path
import tarfile
import io
import threading
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlsplit


class NpmCandidateFaultProxy:
    """Forward npm requests transparently, faulting only one exact package on demand."""

    def __init__(self, upstream: str, *, packages_dir: Path | None = None):
        parsed = urlsplit(upstream)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.path not in {"", "/"}:
            raise ValueError("npm proxy upstream must be an HTTP(S) registry origin")
        self.upstream = upstream.rstrip("/")
        self.mode = "pass"
        self.package = ""
        self.version = ""
        self.hits: list[tuple[str, str]] = []
        self.tarball_paths: set[str] = set()
        self.local_packages: dict[str, dict[str, tuple[dict, bytes, str]]] = {}
        self.local_tarballs: dict[str, tuple[str, str, bytes]] = {}
        if packages_dir is not None:
            self._load_local_packages(Path(packages_dir))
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
                local_tarball = owner.local_tarballs.get(decoded_path)
                if local_tarball is not None:
                    package_name, version, body = local_tarball
                    if owner.mode == "altered" and package_name == owner.package and version == owner.version:
                        body = owner._alter(body)
                        owner.hits.append((owner.mode, "tarball"))
                    self._respond(200, body, "application/octet-stream")
                    return
                local_package = owner._package_for_metadata(decoded_path)
                upstream = urlsplit(owner.upstream)
                connection_type = HTTPSConnection if upstream.scheme == "https" else HTTPConnection
                connection = connection_type(upstream.hostname, upstream.port, timeout=5)
                upstream_socket = None
                try:
                    upstream_socket = owner.server.connect_upstream(connection)
                    connection.request("GET", self.path, headers={"Accept": self.headers.get("Accept", "*/*")})
                    response = connection.getresponse()
                    body, status = response.read(), response.status
                    content_type = response.headers.get("Content-Type", "application/octet-stream")
                    headers = dict(response.headers.items())
                    if status == 404 and local_package is not None:
                        body, status, content_type, headers = b'{"versions":{}}', 200, "application/json", {}
                except OSError:
                    if local_package is None:
                        self._respond(502, b'{"error":"upstream unavailable"}\n', "application/json")
                        return
                    body, status, content_type, headers = b'{"versions":{}}', 200, "application/json", {}
                finally:
                    if upstream_socket is not None:
                        owner.server.release_upstream(upstream_socket)
                    connection.close()

                if "json" in content_type.lower() and status == 200:
                    try:
                        payload = json.loads(body)
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        payload = None
                    if isinstance(payload, dict):
                        versions = payload.get("versions")
                        if not isinstance(versions, dict):
                            versions = {}
                            payload["versions"] = versions
                        if local_package is not None:
                            package_name, package_versions = local_package
                            payload["name"] = package_name
                            for version, (manifest, _archive, tarball_path) in package_versions.items():
                                local_manifest = deepcopy(manifest)
                                digest = hashlib.sha512(_archive).digest()
                                local_manifest["dist"] = {
                                    "tarball": owner.base_url + tarball_path,
                                    "integrity": "sha512-" + base64.b64encode(digest).decode("ascii"),
                                    "shasum": hashlib.sha1(_archive).hexdigest(),
                                }
                                versions[version] = local_manifest
                                owner.tarball_paths.add(unquote(tarball_path))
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
                    body = owner._alter(body)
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

        self.server = ManagedProxyServer(("127.0.0.1", 0), Handler)
        self.base_url = f"http://127.0.0.1:{self.server.server_port}"
        self._thread = threading.Thread(target=self.server.serve_forever, name="journey-npm-fault-proxy", daemon=True)

    @staticmethod
    def _metadata_for(path: str, package: str) -> bool:
        normalized = path.strip("/").replace("%2f", "/").replace("%2F", "/")
        return normalized == package or normalized == package.replace("/", "%2f")

    def _load_local_packages(self, packages_dir: Path) -> None:
        if not packages_dir.is_dir():
            raise ValueError("npm proxy local package source must be a directory")
        for archive_path in sorted(packages_dir.glob("*.tgz")):
            with tarfile.open(archive_path, "r:gz") as archive:
                package_entry = archive.extractfile("package/package.json")
                if package_entry is None:
                    continue
                manifest = json.load(package_entry)
            package_name, version = manifest.get("name"), manifest.get("version")
            if not isinstance(package_name, str) or not isinstance(version, str):
                continue
            data = archive_path.read_bytes()
            route = "/__journey_candidate__/" + quote(package_name, safe="") + "/" + quote(archive_path.name)
            self.local_packages.setdefault(package_name, {})[version] = (manifest, data, route)
            self.local_tarballs[unquote(route)] = (package_name, version, data)
            unscoped = package_name.rsplit("/", 1)[-1]
            npm_tarball_route = f"/{package_name}/-/{unscoped}-{version}.tgz"
            self.local_tarballs[npm_tarball_route] = (package_name, version, data)

    def _package_for_metadata(self, path: str) -> tuple[str, dict[str, tuple[dict, bytes, str]]] | None:
        normalized = path.strip("/")
        return next(((name, versions) for name, versions in self.local_packages.items()
                     if normalized == name or normalized == name.replace("/", "%2f")), None)

    @staticmethod
    def _alter(body: bytes) -> bytes:
        return (bytes([body[0] ^ 1]) + body[1:]) if body else b"x"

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
        self.server.close_connections()
        self.server.server_close()
        if self._thread.is_alive():
            self._thread.join(timeout=5)
        if self._thread.is_alive():
            raise RuntimeError("run-owned npm fault proxy did not stop")

    def __enter__(self) -> "NpmCandidateFaultProxy":
        return self.start()

    def __exit__(self, *_args: object) -> None:
        self.close()
