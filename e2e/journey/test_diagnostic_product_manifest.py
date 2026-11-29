from __future__ import annotations

import json
import hashlib
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from diagnostic_product_manifest import REQUIRED_FILES, create
from journey_resources import product_resource


class DiagnosticProductManifestTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="journey-product-kit-")
        self.root = Path(self.temporary.name) / "product"
        self.root.mkdir()
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(["git", "-C", str(self.root), "config", "user.email", "journey@example.invalid"], check=True)
        subprocess.run(["git", "-C", str(self.root), "config", "user.name", "Journey test"], check=True)
        for relative in REQUIRED_FILES:
            path = self.root / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f"fixture:{relative}\n", encoding="utf-8")
        generated_catalog = self.root / "studio/ui-kit/src/catalog.generated.ts"
        generated_catalog.parent.mkdir(parents=True, exist_ok=True)
        generated_catalog.write_text("committed catalog\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.root), "add", "-A"], check=True)
        subprocess.run(["git", "-C", str(self.root), "commit", "-qm", "fixture"], check=True)
        self.sha = subprocess.run(
            ["git", "-C", str(self.root), "rev-parse", "HEAD"],
            check=True, capture_output=True, text=True,
        ).stdout.strip()
        for directory in (self.root / ".journey/release/journey-candidate", self.root / "e2e/packages"):
            directory.mkdir(parents=True)
            (directory / "fixture.tgz").write_bytes(b"synthetic package")
        self.manifest = self.root / ".journey/diagnostic-product-manifest.json"
        self.archive = self.root / ".journey/diagnostic-batch/shared/build-candidate.tar"
        self.archive.parent.mkdir(parents=True)
        with tarfile.open(self.archive, "w") as stream:
            stream.add(self.root / ".journey/release/journey-candidate/fixture.tgz",
                       arcname=".journey/release/journey-candidate/fixture.tgz")
            stream.add(self.root / "e2e/packages/fixture.tgz", arcname="e2e/packages/fixture.tgz")
        self.batch_metadata = self.root / ".journey/diagnostic-batch/shared/batch-metadata.json"
        self.batch_metadata.parent.mkdir(parents=True, exist_ok=True)
        self.batch_metadata.write_text(json.dumps({
            "commit": self.sha,
            "result": "PASS",
            "candidateArchiveSha256": hashlib.sha256(self.archive.read_bytes()).hexdigest(),
        }), encoding="utf-8")
        create(self.root, self.sha, str(self.root), self.manifest, self.archive, self.batch_metadata)
        self.environ = patch.dict(os.environ, {
            "KB_JOURNEY_DIAGNOSTIC_PRODUCT_ROOT": str(self.root),
            "KB_JOURNEY_EXPECTED_PRODUCT_SHA": self.sha,
            "KB_JOURNEY_DIAGNOSTIC_PRODUCT_MANIFEST": str(self.manifest),
            "KB_JOURNEY_WORKSPACE_ROOT": str(self.root),
            "KB_JOURNEY_INSTALLER_PATH": str(self.root / "tools/kb-create/install.sh"),
            "KB_JOURNEY_RELEASE_INDEX_SEALER": str(self.root / ".journey/kb-create-release-index"),
            "KB_JOURNEY_DIAGNOSTIC_PRODUCT_ARCHIVE": str(self.archive),
        })
        self.environ.start()

    def tearDown(self) -> None:
        from journey_resources import DIAGNOSTIC_PRODUCT_FILES
        self.environ.stop()
        self.temporary.cleanup()
        if DIAGNOSTIC_PRODUCT_FILES is not None:
            import journey_resources
            journey_resources.DIAGNOSTIC_PRODUCT_FILES = None

    def test_product_resource_uses_pinned_root_and_digest(self) -> None:
        resolved = product_resource("tools", "kb-create", "install.sh")
        self.assertEqual(resolved, (self.root / "tools/kb-create/install.sh").resolve())

    def test_product_resource_rejects_digest_mismatch(self) -> None:
        target = self.root / ".journey/release/journey-candidate/fixture.tgz"
        target.write_bytes(b"changed after manifest")
        with self.assertRaisesRegex(ValueError, "archive|digest mismatch"):
            product_resource(".journey", "release", "journey-candidate", "fixture.tgz")

    def test_product_resource_rejects_symlink_escape(self) -> None:
        target = self.root / "tools/kb-create/escape"
        target.symlink_to(Path(__file__).resolve())
        with self.assertRaises((ValueError, OSError)):
            product_resource("tools", "kb-create", "escape")

    def test_manifest_rejects_product_archive_not_bound_to_exact_passing_build(self) -> None:
        metadata = json.loads(self.batch_metadata.read_text(encoding="utf-8"))
        metadata["commit"] = "0" * 40
        self.batch_metadata.write_text(json.dumps(metadata), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "exact-SHA producer record"):
            create(self.root, self.sha, str(self.root), self.manifest, self.archive, self.batch_metadata)

    def test_manifest_accepts_tracked_generated_file_only_when_archive_binds_its_bytes(self) -> None:
        generated = self.root / "tools/kb-create/install.sh"
        generated.write_text("generated candidate bytes\n", encoding="utf-8")
        with tarfile.open(self.archive, "w") as stream:
            stream.add(generated, arcname="tools/kb-create/install.sh")
        metadata = json.loads(self.batch_metadata.read_text(encoding="utf-8"))
        metadata["candidateArchiveSha256"] = hashlib.sha256(self.archive.read_bytes()).hexdigest()
        self.batch_metadata.write_text(json.dumps(metadata), encoding="utf-8")

        create(self.root, self.sha, str(self.root), self.manifest, self.archive, self.batch_metadata)
        from journey_resources import validate_diagnostic_product_workspace
        validate_diagnostic_product_workspace()
        self.assertEqual(json.loads(self.manifest.read_text())["files"]["tools/kb-create/install.sh"],
                         hashlib.sha256(generated.read_bytes()).hexdigest())

    def test_manifest_rejects_tracked_generated_file_not_in_candidate_archive(self) -> None:
        (self.root / "tools/kb-create/install.sh").write_text("unbound generated bytes\n", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "not bound to the candidate archive"):
            create(self.root, self.sha, str(self.root), self.manifest, self.archive, self.batch_metadata)

    def test_manifest_restores_only_known_generated_source_to_pinned_sha(self) -> None:
        generated_catalog = self.root / "studio/ui-kit/src/catalog.generated.ts"
        generated_catalog.write_text("refresh generated catalog\n", encoding="utf-8")
        archive_digest = hashlib.sha256(self.archive.read_bytes()).hexdigest()

        create(self.root, self.sha, str(self.root), self.manifest, self.archive, self.batch_metadata)
        self.assertEqual(generated_catalog.read_text(encoding="utf-8"), "committed catalog\n")
        self.assertEqual(hashlib.sha256(self.archive.read_bytes()).hexdigest(), archive_digest)

    def test_manifest_rejects_staged_change_to_known_generated_source(self) -> None:
        generated_catalog = self.root / "studio/ui-kit/src/catalog.generated.ts"
        generated_catalog.write_text("staged generated catalog\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(self.root), "add", str(generated_catalog)], check=True)
        with self.assertRaisesRegex(ValueError, "staged, deleted, or mode/type change"):
            create(self.root, self.sha, str(self.root), self.manifest, self.archive, self.batch_metadata)


if __name__ == "__main__":
    unittest.main()
