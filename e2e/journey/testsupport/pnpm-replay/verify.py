"""Verify the exact downloaded candidate and export only validated identity fields."""
import json
from pathlib import Path
import re
import subprocess
import sys
from prepare import COMMIT, check_identity


def verify(root):
    root = Path(root).resolve()
    def git(*args):
        return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()
    check_identity(git("rev-parse", "HEAD"), COMMIT)
    tree = git("rev-parse", "HEAD^{tree}")
    if not re.fullmatch(r"[0-9a-f]{40}", tree):
        raise ValueError("invalid tree")
    identity = json.loads(subprocess.check_output([
        sys.executable, str(root / "e2e/journey/candidate_provenance.py"), "verify",
        "--root", str(root), "--expected-commit", COMMIT, "--expected-tree", tree
    ], text=True))
    check_identity(identity["sourceCommit"], COMMIT)
    check_identity(identity["sourceTree"], tree)
    fields = {"KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256": "releaseIndexSha256",
              "KB_JOURNEY_EXPECTED_RELEASE_DIGEST": "releaseDigest",
              "KB_JOURNEY_EXPECTED_INVENTORY_SHA256": "inventorySha256"}
    result = {"KB_JOURNEY_RELEASE_CANDIDATE_REQUIRED": "true",
              "KB_JOURNEY_EXPECTED_SOURCE_COMMIT": COMMIT, "KB_JOURNEY_EXPECTED_SOURCE_TREE": tree}
    for key, field in fields.items():
        value = identity[field]
        if not isinstance(value, str) or not re.fullmatch(r"[0-9a-f]{64}", value):
            raise ValueError("invalid candidate digest")
        result[key] = value
    return result


if __name__ == "__main__":
    for key, value in verify(sys.argv[1]).items():
        print(f"{key}={value}")
