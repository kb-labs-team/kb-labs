#!/usr/bin/env python3
"""Record and verify an exact local Verdaccio package set for Journey reuse."""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import tarfile
import tempfile
from urllib.parse import quote, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


SCHEMA = "kb.journey.registry-proof/v1"
# These are the only unscoped first-party packages packed from pack-extras.json.
LOCAL_FIXTURE_PACKAGES = {"journey-npm-only-fixture", "fixture-compat"}


class _RejectRedirect(HTTPRedirectHandler):
    def redirect_request(self, request, response, code, message, headers, new_url):
        raise RuntimeError(f"registry redirected a proof request to {new_url}")


_NO_REDIRECT = build_opener(_RejectRedirect())


def _read_local(tarballs: list[Path]) -> tuple[list[dict], dict[str, list[str]]]:
    packages = []
    versions: dict[str, list[str]] = {}
    identities = set()
    for path in tarballs:
        data = path.read_bytes()
        with tarfile.open(path, "r:gz") as archive:
            manifest = json.load(archive.extractfile("package/package.json"))
        name, version = manifest.get("name"), manifest.get("version")
        if (not isinstance(name, str)
                or not (name.startswith("@kb-labs/") or name in LOCAL_FIXTURE_PACKAGES)
                or not isinstance(version, str)):
            raise RuntimeError(f"candidate tarball has an invalid package identity: {path.name}")
        identity = (name, version)
        if identity in identities:
            raise RuntimeError(f"candidate package set contains duplicate identity {name}@{version}")
        identities.add(identity)
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
        packages.append({"name": name, "version": version, "filename": path.name,
                         "integrity": integrity, "sha256": hashlib.sha256(data).hexdigest()})
        versions.setdefault(name, []).append(version)
    packages.sort(key=lambda item: (item["name"], item["version"], item["filename"]))
    for values in versions.values():
        values.sort()
    if not packages:
        raise RuntimeError("candidate package set is empty")
    return packages, versions


def _request_bytes(url: str, *, accept: str | None = None) -> bytes:
    headers = {"Accept": accept} if accept else {}
    request = Request(url, headers=headers)
    with _NO_REDIRECT.open(request, timeout=30) as response:
        if response.status != 200:
            raise RuntimeError(f"registry returned HTTP {response.status} for {url}")
        return response.read()


def _registry_state(registry: str, packages: list[dict], expected_versions: dict[str, list[str]]) -> dict:
    origin = urlsplit(registry)
    if origin.scheme not in {"http", "https"} or not origin.netloc or origin.username or origin.password:
        raise RuntimeError("registry URL must be an absolute HTTP(S) URL without credentials")
    state = {}
    by_name: dict[str, list[dict]] = {}
    for package in packages:
        by_name.setdefault(package["name"], []).append(package)

    for name in sorted(by_name):
        metadata_url = f"{registry.rstrip('/')}/{quote(name, safe='@')}"
        metadata = json.loads(_request_bytes(
            metadata_url, accept="application/vnd.npm.install-v1+json"))
        if metadata.get("name") != name:
            raise RuntimeError(f"registry package identity mismatch for {name}")
        actual_versions = sorted(metadata.get("versions", {}).keys())
        if actual_versions != expected_versions[name]:
            raise RuntimeError(
                f"registry version set mismatch for {name}: expected={expected_versions[name]}, "
                f"actual={actual_versions}")
        state[name] = {"versions": actual_versions,
                       "distTags": dict(sorted(metadata.get("dist-tags", {}).items()))}

        for package in by_name[name]:
            dist = metadata["versions"][package["version"]].get("dist", {})
            if dist.get("integrity") != package["integrity"]:
                raise RuntimeError(f"registry integrity mismatch for {name}@{package['version']}")
            tarball_url = dist.get("tarball")
            parsed = urlsplit(tarball_url or "")
            if (parsed.scheme != origin.scheme or parsed.netloc != origin.netloc
                    or parsed.username or parsed.password):
                raise RuntimeError(f"registry tarball URL escaped the configured registry for {name}@{package['version']}")
            served = _request_bytes(tarball_url)
            served_integrity = "sha512-" + base64.b64encode(hashlib.sha512(served).digest()).decode("ascii")
            served_sha256 = hashlib.sha256(served).hexdigest()
            if served_integrity != package["integrity"] or served_sha256 != package["sha256"]:
                raise RuntimeError(f"served registry tarball bytes mismatch for {name}@{package['version']}")
    return state


def record(registry: str, proof_path: Path, tarballs: list[Path]) -> None:
    packages, versions = _read_local(tarballs)
    state = _registry_state(registry, packages, versions)
    proof = {"schema": SCHEMA, "registry": registry.rstrip("/"),
             "packages": packages, "registryState": state}
    proof_path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix=".registry-proof-", dir=proof_path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(proof, output, sort_keys=True, separators=(",", ":"))
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o600)
        os.replace(temporary, proof_path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def verify(registry: str, proof_path: Path, tarballs: list[Path]) -> None:
    try:
        proof = json.loads(proof_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError("no valid successful-publish receipt exists for the local registry") from error
    if proof.get("schema") != SCHEMA or proof.get("registry") != registry.rstrip("/"):
        raise RuntimeError("local registry proof is stale or belongs to a different registry")
    packages, versions = _read_local(tarballs)
    if packages != proof.get("packages"):
        raise RuntimeError("candidate package set differs from the last successful registry publish")
    state = _registry_state(registry, packages, versions)
    if state != proof.get("registryState"):
        raise RuntimeError("local registry version sets or dist-tags changed since the successful publish")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("record", "verify"))
    parser.add_argument("--registry", required=True)
    parser.add_argument("--proof", required=True, type=Path)
    parser.add_argument("--tarball-list", required=True, type=Path)
    args = parser.parse_args()
    tarballs = [Path(line) for line in args.tarball_list.read_text(encoding="utf-8").splitlines() if line]
    if args.action == "record":
        record(args.registry, args.proof, tarballs)
        print(f"Recorded and verified {len(tarballs)} candidate tarball(s).")
    else:
        verify(args.registry, args.proof, tarballs)
        print(f"Verified {len(tarballs)} candidate tarball(s) against the local registry.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (RuntimeError, OSError, json.JSONDecodeError, tarfile.TarError, KeyError) as error:
        raise SystemExit(f"registry reuse verification failed: {error}")
