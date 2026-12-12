import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).parent))
from candidate_provenance import create_manifest, verify_manifest, MANIFEST_RELATIVE, INDEX_RELATIVE


class CandidateProvenanceTests(unittest.TestCase):
    def candidate(self, root: Path):
        (root / INDEX_RELATIVE).parent.mkdir(parents=True, exist_ok=True)
        (root / INDEX_RELATIVE).write_text(json.dumps({"digest": "a" * 64}), encoding="utf-8")
        (root / "e2e/packages").mkdir(parents=True)
        (root / "e2e/packages/candidate.tgz").write_bytes(b"package")
        (root / "tools/kb-devkit").mkdir(parents=True)
        (root / "tools/kb-devkit/kb-devkit").write_bytes(b"devkit")
        # These versions sort differently as Path components and as strings:
        # the hyphen sorts before '/' in the slash-normalized inventory.
        for version in ("2.120.3", "2.120.3-canary.1"):
            binary = root / ".journey/release/journey-candidate/binaries" / version / "kb-create-linux-amd64"
            binary.parent.mkdir(parents=True, exist_ok=True)
            binary.write_bytes(version.encode())

    def test_manifest_binds_full_source_identity_index_and_inventory(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.candidate(root)
            value = create_manifest(root, "b" * 40, "c" * 40)
            (root / MANIFEST_RELATIVE).parent.mkdir(parents=True, exist_ok=True)
            (root / MANIFEST_RELATIVE).write_text(json.dumps(value), encoding="utf-8")
            verified = verify_manifest(root, expected_commit="b" * 40, expected_tree="c" * 40)
            self.assertEqual(verified["releaseDigest"], "a" * 64)
            self.assertTrue(verified["inventorySha256"])
            paths = [item["path"] for item in verified["inventory"]]
            self.assertEqual(paths, sorted(paths))

    def test_manifest_rejects_wrong_checkout_and_mutated_candidate(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.candidate(root)
            value = create_manifest(root, "b" * 40, "c" * 40)
            path = root / MANIFEST_RELATIVE
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "commit and tree"):
                verify_manifest(root, expected_commit="d" * 40, expected_tree="c" * 40)
            (root / "e2e/packages/candidate.tgz").write_bytes(b"modified")
            with self.assertRaisesRegex(ValueError, "digest mismatch"):
                verify_manifest(root, expected_commit="b" * 40, expected_tree="c" * 40)

    def test_manifest_rejects_unlisted_candidate_artifacts(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.candidate(root)
            value = create_manifest(root, "b" * 40, "c" * 40)
            path = root / MANIFEST_RELATIVE
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(value), encoding="utf-8")
            (root / ".journey/release/journey-candidate/extra.bin").write_bytes(b"outside inventory")
            with self.assertRaisesRegex(ValueError, "inventory digest or ordering"):
                verify_manifest(root, expected_commit="b" * 40, expected_tree="c" * 40)

    def test_manifest_binds_workspace_archive_before_it_is_extracted(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.candidate(root)
            archive = root / ".journey/workspace-dist.tar"
            archive.parent.mkdir(parents=True, exist_ok=True)
            archive.write_bytes(b"producer workspace outputs")
            value = create_manifest(root, "b" * 40, "c" * 40)
            paths = {item["path"] for item in value["inventory"]}
            self.assertIn(".journey/workspace-dist.tar", paths)
            manifest_path = root / MANIFEST_RELATIVE
            manifest_path.parent.mkdir(parents=True, exist_ok=True)
            manifest_path.write_text(json.dumps(value), encoding="utf-8")

            archive.write_bytes(b"substituted archive")
            with self.assertRaisesRegex(ValueError, "workspace-dist.tar"):
                verify_manifest(root, expected_commit="b" * 40, expected_tree="c" * 40)

    def test_native_devkit_build_does_not_mutate_the_release_candidate_inventory(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            self.candidate(root)
            value = create_manifest(root, "b" * 40, "c" * 40)
            manifest_path = root / MANIFEST_RELATIVE
            manifest_path.parent.mkdir(parents=True, exist_ok=True)
            manifest_path.write_text(json.dumps(value), encoding="utf-8")

            devkit = root / "tools/kb-devkit/kb-devkit"
            devkit.write_bytes(b"Darwin-specific workspace runner build")

            verified = verify_manifest(root, expected_commit="b" * 40, expected_tree="c" * 40)
            self.assertNotIn("tools/kb-devkit/kb-devkit", {item["path"] for item in verified["inventory"]})


if __name__ == "__main__":
    unittest.main()
