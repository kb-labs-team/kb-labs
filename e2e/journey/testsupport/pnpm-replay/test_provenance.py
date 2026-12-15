import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from prepare import COMMIT, check_identity, prepare
from verify import verify


class ProvenanceTests(unittest.TestCase):
    def test_identity_mismatch_fails_closed(self):
        with self.assertRaises(ValueError):
            check_identity("wrong", COMMIT)
        with patch("verify.subprocess.check_output", return_value="wrong"):
            with self.assertRaises(ValueError):
                verify("/unused")

    def test_identity_fields_are_checked_before_export(self):
        tree = "a" * 40
        identity = {"sourceCommit": COMMIT, "sourceTree": tree, "releaseIndexSha256": "b" * 64,
                    "releaseDigest": "c" * 64, "inventorySha256": "d" * 64}
        with patch("verify.subprocess.check_output", side_effect=[COMMIT, tree, json.dumps(identity)]):
            self.assertEqual(verify("/unused")["KB_JOURNEY_EXPECTED_SOURCE_COMMIT"], COMMIT)
        for key in ("sourceCommit", "sourceTree", "releaseIndexSha256", "releaseDigest", "inventorySha256"):
            bad = dict(identity, **{key: "/private/secret"})
            with patch("verify.subprocess.check_output", side_effect=[COMMIT, tree, json.dumps(bad)]):
                with self.assertRaises(ValueError):
                    verify("/unused")

    def test_prepare_rejects_candidate_local_probe(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with self.assertRaises(ValueError):
                prepare(root, root / "probe", root / "output")

    def test_prepare_rejects_unexpected_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            candidate, probe, output = (root / part for part in ("candidate", "probe", "output"))
            (candidate / "e2e").mkdir(parents=True)
            (candidate / "e2e/compose-owner.sh").write_text("unexpected")
            probe.mkdir()
            output.mkdir()
            with patch("prepare.subprocess.check_output", return_value=COMMIT):
                with self.assertRaises(ValueError):
                    prepare(candidate, probe, output)
            self.assertEqual((candidate / "e2e/compose-owner.sh").read_text(), "unexpected")


if __name__ == "__main__":
    unittest.main()
