from __future__ import annotations

from pathlib import Path
import subprocess
import tempfile
import unittest

from native_source_clean import relevant_dirty_paths


class NativeSourceCleanTests(unittest.TestCase):
    def test_candidate_producer_checks_clean_source_before_packaging(self):
        producer = (Path(__file__).parent / "prepare-candidate.sh").read_text(encoding="utf-8")
        self.assertIn("native_source_clean.py", producer)
        self.assertLess(producer.index("native_source_clean.py"), producer.index("prepare-candidate-packages.sh"))

    def repository(self, root: Path) -> None:
        subprocess.run(["git", "init", "-q", str(root)], check=True)
        subprocess.run(["git", "-C", str(root), "config", "user.email", "journey@example.test"], check=True)
        subprocess.run(["git", "-C", str(root), "config", "user.name", "Journey"], check=True)
        (root / "source.py").write_text("source\n")
        (root / "tools/kb-devkit").mkdir(parents=True)
        (root / "tools/kb-devkit/kb-devkit").write_text("checked-in tool\n")
        subprocess.run(["git", "-C", str(root), "add", "source.py", "tools/kb-devkit/kb-devkit"], check=True)
        subprocess.run(["git", "-C", str(root), "commit", "-qm", "base"], check=True)

    def test_dirty_tracked_and_untracked_source_inputs_are_rejected(self):
        with tempfile.TemporaryDirectory(prefix="native-source-clean-") as temporary:
            root = Path(temporary)
            self.repository(root)
            (root / "source.py").write_text("changed\n")
            (root / "e2e/journey/new_case.py").parent.mkdir(parents=True)
            (root / "e2e/journey/new_case.py").write_text("untracked source\n")
            self.assertEqual(relevant_dirty_paths(root), ["e2e/journey/new_case.py", "source.py"])

    def test_generated_candidate_and_devkit_outputs_are_not_source_edits(self):
        with tempfile.TemporaryDirectory(prefix="native-source-clean-") as temporary:
            root = Path(temporary)
            self.repository(root)
            (root / "tools/kb-devkit/kb-devkit").write_text("Darwin build output\n")
            (root / ".journey/release/index.json").parent.mkdir(parents=True)
            (root / ".journey/release/index.json").write_text("candidate\n")
            (root / "e2e/packages/candidate.tgz").parent.mkdir(parents=True)
            (root / "e2e/packages/candidate.tgz").write_text("packed candidate\n")
            self.assertEqual(relevant_dirty_paths(root), [])


if __name__ == "__main__":
    unittest.main()
