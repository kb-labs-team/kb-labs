import base64
import hashlib
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parent))
from commit_fixture import (candidate_commit_fixture_metadata, candidate_commit_fixture_version,
                             commit_fixture_source_version)

class CommitFixtureTests(unittest.TestCase):
    def test_baseline_version_comes_from_the_commit_fixture_package(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-source-version-") as temporary:
            workspace = Path(temporary)
            package = workspace / "plugins/commit"
            package.mkdir(parents=True)
            (package / "package.json").write_text(
                '{"name":"@kb-labs/commit","version":"2.120.1"}', encoding="utf-8")

            self.assertEqual(commit_fixture_source_version(workspace), "2.120.1")

    def test_candidate_version_comes_from_the_packed_candidate_package(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-candidate-version-") as temporary:
            packages = Path(temporary)
            package_json = json.dumps({"name": "@kb-labs/commit", "version": "2.120.7-cand.abc123"}).encode()
            tarball = packages / "kb-labs-commit-2.120.7-cand.abc123.tgz"
            with tarfile.open(tarball, "w:gz") as archive:
                info = tarfile.TarInfo("package/package.json")
                info.size = len(package_json)
                archive.addfile(info, io.BytesIO(package_json))

            self.assertEqual(candidate_commit_fixture_version(packages), "2.120.7-cand.abc123")

    def test_candidate_version_requires_one_valid_commit_tarball(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-candidate-version-") as temporary:
            packages = Path(temporary)
            packages.mkdir(exist_ok=True)
            (packages / "kb-labs-commit-2.120.1.tgz").write_bytes(b"not a candidate package")

            with self.assertRaisesRegex(RuntimeError, "candidate Commit package"):
                candidate_commit_fixture_version(packages)

    def test_candidate_metadata_reports_packed_identity_and_sri(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-candidate-") as temporary:
            packages = Path(temporary)
            manifest = packages / "package.json"
            manifest.write_text(json.dumps({"name": "@kb-labs/commit", "version": "2.120.1"}),
                                encoding="utf-8")
            tarball = packages / "kb-labs-commit-2.120.1.tgz"
            with tarfile.open(tarball, "w:gz") as archive:
                archive.add(manifest, arcname="package/package.json")
            integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode()

            self.assertEqual(candidate_commit_fixture_metadata(packages), {
                "package": "@kb-labs/commit", "version": "2.120.1", "integrity": integrity,
            })

    def test_missing_commit_identity_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-source-version-") as temporary:
            workspace = Path(temporary)
            package = workspace / "plugins/commit"
            package.mkdir(parents=True)
            (package / "package.json").write_text('{"name":"other","version":"2.120.1"}', encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "missing package identity or version"):
                commit_fixture_source_version(workspace)
