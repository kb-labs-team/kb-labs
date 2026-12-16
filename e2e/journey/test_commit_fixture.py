import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parent))
from commit_fixture import (candidate_commit_fixture_version,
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

    def test_candidate_version_selects_base_among_generated_update_tarballs(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-candidate-version-") as temporary:
            packages = Path(temporary)
            for version in ("2.120.1", "2.120.2-cand.abc123"):
                package_json = json.dumps({"name": "@kb-labs/commit", "version": version}).encode()
                with tarfile.open(packages / f"kb-labs-commit-{version}.tgz", "w:gz") as archive:
                    info = tarfile.TarInfo("package/package.json")
                    info.size = len(package_json)
                    archive.addfile(info, io.BytesIO(package_json))
            self.assertEqual(candidate_commit_fixture_version(packages, expected_version="2.120.1"), "2.120.1")

    def test_candidate_version_requires_one_valid_commit_tarball(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-candidate-version-") as temporary:
            packages = Path(temporary)
            packages.mkdir(exist_ok=True)
            (packages / "kb-labs-commit-2.120.1.tgz").write_bytes(b"not a candidate package")

            with self.assertRaisesRegex(RuntimeError, "candidate Commit package"):
                candidate_commit_fixture_version(packages)

    def test_missing_commit_identity_is_rejected(self):
        with tempfile.TemporaryDirectory(prefix="kb-commit-source-version-") as temporary:
            workspace = Path(temporary)
            package = workspace / "plugins/commit"
            package.mkdir(parents=True)
            (package / "package.json").write_text('{"name":"other","version":"2.120.1"}', encoding="utf-8")

            with self.assertRaisesRegex(RuntimeError, "missing package identity or version"):
                commit_fixture_source_version(workspace)
