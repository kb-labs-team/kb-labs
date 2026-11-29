#!/usr/bin/env python3
"""Create a provenance manifest for a read-only, side-specific Journey product checkout."""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import tarfile
from pathlib import Path
from pathlib import PurePosixPath


REQUIRED_FILES = (
    "package.json",
    "core/plugin-runtime/src/platform-resolve/node-engine.mjs",
    "core/config/dist/index.js",
    "core/plugin-contracts/dist/project-service-path.js",
    "core/platform/contracts/ux-result/machine-result.schema.json",
    "core/platform/src/error-envelope/error-envelope.schema.json",
    "core/platform/src/error-envelope/errors.catalog.json",
    "tools/kb-create/install.sh",
    "tools/kb-create/config/platform-release.jsonc",
    "tools/kb-create/v2/contracts/platform-layout.json",
    "tools/kb-create/v2/shim/shim.go",
    "tools/clikit/diag/gen/main.go",
    "tools/kb-create/main.go",
    "tools/kb-create/v2/testsupport/wizard-pty/main.go",
    "tools/kb-create/v2/testsupport/identity-supervisor/main.go",
    "tools/kb-create/v2/internal/fakehost/main.go",
    "tools/kb-create/v2/cmd/gen-gateway-bootstrap/main.go",
    "tools/kb-create/v2/cmd/kb-create-release-index/main.go",
    "tools/kb-create/v2/cmd/kb-create-v2/main.go",
    "tools/kb-deploy/main.go",
    "tools/kb-devkit/main.go",
    "tools/kb-env/main.go",
    "tools/kb-dev/main.go",
    "tools/kb-monitor/main.go",
    "e2e/docker-compose.yml",
    "e2e/publisher/Dockerfile",
    "e2e/publisher/publish.sh",
    "e2e/platform/journey-update-packages.mjs",
    "e2e/platform/prepare-release-index.mjs",
    "services/marketplace-registry/app/scripts/render-journey-composition.mjs",
    "e2e/platform/registry-manifest.json",
    ".journey/kb-create-release-index",
)

# The Studio build refreshes this source catalog, but it is not part of the
# runtime candidate archive. Keep the product kit's source at the pinned SHA.
RESTORABLE_GENERATED_SOURCES = frozenset({"studio/ui-kit/src/catalog.generated.ts"})


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def archive_files(archive: Path) -> dict[str, str]:
    result: dict[str, str] = {}
    with tarfile.open(archive, "r") as stream:
        for member in stream.getmembers():
            name = member.name.removeprefix("./")
            path = PurePosixPath(name)
            if path.is_absolute() or ".." in path.parts:
                raise ValueError("candidate archive contains a path outside the product root")
            if member.isdir():
                continue
            if not member.isfile():
                raise ValueError("candidate archive contains a non-regular product input")
            normalized = path.as_posix()
            if normalized in result:
                raise ValueError("candidate archive contains a duplicate product path")
            extracted = stream.extractfile(member)
            if extracted is None:
                raise ValueError("candidate archive contains an unreadable product file")
            digest = hashlib.sha256()
            for block in iter(lambda: extracted.read(1024 * 1024), b""):
                digest.update(block)
            result[normalized] = digest.hexdigest()
    if not result:
        raise ValueError("candidate archive contains no product files")
    return result


def reconcile_tracked_archive_overlays(root: Path, archive_digests: dict[str, str]) -> None:
    """Keep archive-bound outputs and restore generated source files to the pinned commit."""
    changed = subprocess.run(
        ["git", "-C", str(root), "diff", "--name-only", "-z", "HEAD", "--"],
        check=True, capture_output=True, timeout=15,
    ).stdout.split(b"\0")
    for encoded in changed:
        if not encoded:
            continue
        relative = encoded.decode("utf-8", errors="strict")
        archived_digest = archive_digests.get(relative)
        path = root / relative
        if archived_digest is None:
            if relative not in RESTORABLE_GENERATED_SOURCES:
                raise ValueError(
                    f"product checkout has tracked changes not bound to the candidate archive: {relative}"
                )
            staged = subprocess.run(
                ["git", "-C", str(root), "diff", "--cached", "--quiet", "HEAD", "--", relative],
                check=False, capture_output=True, timeout=15,
            )
            summary = subprocess.run(
                ["git", "-C", str(root), "diff", "--summary", "HEAD", "--", relative],
                check=True, capture_output=True, text=True, timeout=15,
            ).stdout
            if staged.returncode != 0 or summary or path.is_symlink() or not path.is_file():
                raise ValueError(
                    f"known generated source has a staged, deleted, or mode/type change: {relative}"
                )
            subprocess.run(
                ["git", "-C", str(root), "checkout", "HEAD", "--", relative],
                check=True, capture_output=True, timeout=15,
            )
            continue
        if not path.is_file() or sha256(path) != archived_digest:
            raise ValueError(
                f"product checkout has tracked changes not bound to the candidate archive: {relative}"
            )


def create(root: Path, product_sha: str, container_root: str, output: Path,
           candidate_archive: Path, batch_metadata: Path) -> None:
    root = root.resolve(strict=True)
    actual_sha = subprocess.run(
        ["git", "-C", str(root), "rev-parse", "--verify", "HEAD^{commit}"],
        check=True, capture_output=True, text=True, timeout=15,
    ).stdout.strip()
    if actual_sha != product_sha:
        raise ValueError("product checkout does not match the requested full SHA")
    candidate_archive = candidate_archive.resolve(strict=True)
    candidate_archive_relative = candidate_archive.relative_to(root).as_posix()
    batch_metadata = batch_metadata.resolve(strict=True)
    batch_metadata.relative_to(root)
    metadata = json.loads(batch_metadata.read_text(encoding="utf-8"))
    archive_digest = sha256(candidate_archive)
    if (not isinstance(metadata, dict) or metadata.get("commit") != product_sha
            or metadata.get("mode") not in {None, "shared"}
            or metadata.get("result") != "PASS"
            or metadata.get("candidateArchiveSha256") != archive_digest):
        raise ValueError("product candidate archive is not bound to a passing exact-SHA producer record")
    archive_digests = archive_files(candidate_archive)
    reconcile_tracked_archive_overlays(root, archive_digests)
    files: dict[str, str] = {}
    for relative in REQUIRED_FILES:
        path = root / relative
        resolved = path.resolve(strict=True)
        resolved.relative_to(root)
        if not resolved.is_file():
            raise FileNotFoundError(f"required product kit input is not a file: {relative}")
        files[relative] = sha256(resolved)
    for subtree in (root / ".journey/release/journey-candidate", root / "e2e/packages"):
        if not subtree.is_dir():
            raise FileNotFoundError(f"required product kit directory is missing: {subtree.relative_to(root)}")
        for path in sorted(subtree.rglob("*")):
            if path.is_symlink():
                resolved = path.resolve(strict=True)
                resolved.relative_to(root)
            if not path.is_file():
                continue
            resolved = path.resolve(strict=True)
            resolved.relative_to(root)
            files[resolved.relative_to(root).as_posix()] = sha256(resolved)
    for relative, digest in archive_digests.items():
        source = (root / relative).resolve(strict=True)
        source.relative_to(root)
        if not source.is_file() or sha256(source) != digest:
            raise ValueError(f"prepared product checkout differs from candidate archive: {relative}")
        files[relative] = digest
    manifest = {
        "schema": "kb.journey-product-kit/v1",
        "productSha": product_sha,
        "productRoot": container_root,
        "candidateArchive": candidate_archive_relative,
        "candidateArchiveSha256": archive_digest,
        "producerProof": {
            "schema": "kb.journey-producer-proof/v1",
            "productSha": product_sha,
            "result": "PASS",
            "scope": "studio-diagnostic",
            "genericUnitSuite": "SKIPPED_PARTIAL_BATCH",
            "candidateArchiveSha256": archive_digest,
            "batchMetadataSha256": sha256(batch_metadata),
        },
        "archiveFiles": archive_digests,
        "files": files,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    temporary.write_text(json.dumps(manifest, sort_keys=True, separators=(",", ":")) + "\n",
                         encoding="utf-8")
    temporary.chmod(0o600)
    temporary.replace(output)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--product-sha", required=True)
    parser.add_argument("--container-root", required=True)
    parser.add_argument("--candidate-archive", required=True, type=Path)
    parser.add_argument("--batch-metadata", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if len(args.product_sha) != 40 or any(char not in "0123456789abcdef" for char in args.product_sha):
        parser.error("--product-sha must be a full lowercase commit SHA")
    create(args.root, args.product_sha, args.container_root, args.output,
           args.candidate_archive, args.batch_metadata)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
