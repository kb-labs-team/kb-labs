#!/usr/bin/env python3
"""Create and verify the candidate identity carried by the prepare-job artifact.

This manifest records builder output identity; it is workflow artifact metadata,
not a cryptographic signature or independent attestation.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any


SCHEMA = "kb.journey-candidate-provenance/v1"
MANIFEST_RELATIVE = Path(".journey/release/journey-candidate/candidate-provenance.json")
INDEX_RELATIVE = Path(".journey/release/journey-candidate/release-index.json")
_SHA = re.compile(r"^[0-9a-f]{40}$")
_DIGEST = re.compile(r"^[0-9a-f]{64}$")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def inventory(root: Path) -> list[dict[str, str]]:
    selected = [*root.glob(".journey/release/journey-candidate/**/*"),
                *root.glob("e2e/packages/*.tgz")]
    workspace_archive = root / ".journey/workspace-dist.tar"
    if workspace_archive.is_file():
        selected.append(workspace_archive)
    root = root.resolve()
    files = sorted(
        {path.resolve() for path in selected if path.is_file()},
        key=lambda path: path.relative_to(root).as_posix(),
    )
    if not files:
        raise ValueError("candidate artifact inventory is empty")
    rows = []
    for path in files:
        try:
            relative = path.relative_to(root).as_posix()
        except ValueError as error:
            raise ValueError(f"candidate artifact escapes workspace: {path}") from error
        if relative == MANIFEST_RELATIVE.as_posix():
            continue
        rows.append({"path": relative, "sha256": sha256_file(path)})
    return rows


def inventory_digest(rows: list[dict[str, str]]) -> str:
    encoded = json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(encoded).hexdigest()


def create_manifest(root: Path, source_commit: str, source_tree: str) -> dict[str, Any]:
    if not _SHA.fullmatch(source_commit) or not _SHA.fullmatch(source_tree):
        raise ValueError("source commit and tree must be full lowercase Git SHA-1 values")
    index_path = root / INDEX_RELATIVE
    index_bytes = index_path.read_bytes()
    index = json.loads(index_bytes)
    release_digest = index.get("digest") if isinstance(index, dict) else None
    if not isinstance(release_digest, str) or not _DIGEST.fullmatch(release_digest):
        raise ValueError("sealed candidate release index has no valid catalog digest")
    rows = inventory(root)
    return {
        "schema": SCHEMA,
        "sourceCommit": source_commit,
        "sourceTree": source_tree,
        "releaseIndexSha256": hashlib.sha256(index_bytes).hexdigest(),
        "releaseDigest": release_digest,
        "inventory": rows,
        "inventorySha256": inventory_digest(rows),
    }


def verify_manifest(root: Path, *, expected_commit: str, expected_tree: str) -> dict[str, Any]:
    manifest_path = root / MANIFEST_RELATIVE
    value = json.loads(manifest_path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or value.get("schema") != SCHEMA:
        raise ValueError("candidate provenance manifest has an unsupported schema")
    if value.get("sourceCommit") != expected_commit or value.get("sourceTree") != expected_tree:
        raise ValueError("candidate provenance source does not match expected commit and tree")
    if not _SHA.fullmatch(expected_commit) or not _SHA.fullmatch(expected_tree):
        raise ValueError("expected source commit and tree must be full Git identities")
    rows = value.get("inventory")
    if not isinstance(rows, list) or not rows:
        raise ValueError("candidate provenance inventory is missing")
    normalized = []
    for row in rows:
        if (not isinstance(row, dict) or not isinstance(row.get("path"), str)
                or not isinstance(row.get("sha256"), str) or not _DIGEST.fullmatch(row["sha256"])):
            raise ValueError("candidate provenance inventory entry is malformed")
        relative = Path(row["path"])
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("candidate provenance inventory path is unsafe")
        path = (root / relative).resolve()
        if not path.is_relative_to(root.resolve()) or not path.is_file():
            raise ValueError(f"candidate artifact is missing or outside its root: {row['path']}")
        if sha256_file(path) != row["sha256"]:
            raise ValueError(f"candidate artifact digest mismatch: {row['path']}")
        normalized.append({"path": relative.as_posix(), "sha256": row["sha256"]})
    normalized.sort(key=lambda item: item["path"])
    actual_inventory = inventory(root)
    if (len({item["path"] for item in normalized}) != len(normalized)
            or normalized != rows or normalized != actual_inventory
            or value.get("inventorySha256") != inventory_digest(normalized)):
        raise ValueError("candidate provenance inventory digest or ordering is invalid")
    index_bytes = (root / INDEX_RELATIVE).read_bytes()
    index = json.loads(index_bytes)
    if hashlib.sha256(index_bytes).hexdigest() != value.get("releaseIndexSha256"):
        raise ValueError("candidate release index byte digest does not match builder manifest")
    if not isinstance(index, dict) or index.get("digest") != value.get("releaseDigest"):
        raise ValueError("candidate sealed release digest does not match builder manifest")
    return value


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("create")
    create.add_argument("--root", type=Path, required=True)
    create.add_argument("--source-commit", required=True)
    create.add_argument("--source-tree", required=True)
    verify = sub.add_parser("verify")
    verify.add_argument("--root", type=Path, required=True)
    verify.add_argument("--expected-commit", required=True)
    verify.add_argument("--expected-tree", required=True)
    args = parser.parse_args(argv)
    try:
        root = args.root.resolve()
        if args.command == "create":
            value = create_manifest(root, args.source_commit, args.source_tree)
            path = root / MANIFEST_RELATIVE
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        else:
            value = verify_manifest(root, expected_commit=args.expected_commit, expected_tree=args.expected_tree)
        print(json.dumps({key: value[key] for key in (
            "sourceCommit", "sourceTree", "releaseIndexSha256", "releaseDigest", "inventorySha256")},
            sort_keys=True))
        return 0
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as error:
        print(f"Candidate provenance verification failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
