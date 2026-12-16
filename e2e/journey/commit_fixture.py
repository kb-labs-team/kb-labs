"""Version identity for the default npm Commit project fixture."""
from __future__ import annotations

import json
import re
import tarfile
from pathlib import Path


def commit_fixture_source_version(workspace: Path) -> str:
    manifest_path = workspace / "plugins/commit/package.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    name = manifest.get("name")
    version = manifest.get("version")
    if name != "@kb-labs/commit" or not isinstance(version, str) or not version:
        raise RuntimeError(f"Commit fixture source manifest is missing package identity or version: {manifest_path}")
    return version


def candidate_commit_fixture_version(packages_directory: Path, *, expected_version: str | None = None) -> str:
    """Return the version from the Commit tarball packaged into the verified candidate."""
    packages_directory = Path(packages_directory)
    tarballs = ([packages_directory / f"kb-labs-commit-{expected_version}.tgz"]
                if expected_version is not None else sorted(packages_directory.glob("kb-labs-commit-*.tgz")))
    tarballs = [path for path in tarballs if path.is_file()]
    if len(tarballs) != 1:
        raise RuntimeError(
            f"candidate Commit package metadata requires exactly one packed Commit tarball in "
            f"{packages_directory}; found {len(tarballs)}")
    tarball = tarballs[0]
    try:
        with tarfile.open(tarball, "r:gz") as archive:
            member = archive.getmember("package/package.json")
            if not member.isfile():
                raise RuntimeError("candidate Commit package manifest is not a regular file")
            manifest_stream = archive.extractfile(member)
            if manifest_stream is None:
                raise RuntimeError("candidate Commit package manifest is unreadable")
            with manifest_stream:
                manifest = json.load(manifest_stream)
    except (OSError, tarfile.TarError, json.JSONDecodeError, KeyError) as error:
        raise RuntimeError(f"candidate Commit package metadata is unreadable: {tarball}") from error
    name = manifest.get("name") if isinstance(manifest, dict) else None
    version = manifest.get("version") if isinstance(manifest, dict) else None
    if name != "@kb-labs/commit" or not isinstance(version, str) or not re.fullmatch(
            r"[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", version):
        raise RuntimeError(f"candidate Commit package identity or version is invalid: {tarball}")
    if tarball.name != f"kb-labs-commit-{version}.tgz":
        raise RuntimeError("candidate Commit package filename disagrees with its packed manifest version")
    return version
