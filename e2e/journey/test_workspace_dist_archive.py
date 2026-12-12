from pathlib import Path
import io
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
from workspace_dist_archive import main


class WorkspaceDistArchiveTests(unittest.TestCase):
    def test_archives_only_dist_dirs_from_workspace_package_inventory(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "cli/bin/dist").mkdir(parents=True)
            (root / "cli/bin/dist/bin.js").write_text("cli", encoding="utf-8")
            (root / "node_modules/pkg/dist").mkdir(parents=True)
            (root / "node_modules/pkg/dist/unrelated.js").write_text("noise", encoding="utf-8")
            inventory = root / "workspace-packages.txt"
            inventory.write_text(f"{root}\n{root / 'cli/bin'}\n", encoding="utf-8")
            archive = root / ".journey/workspace-dist.tar"
            with mock.patch.object(sys, "argv", ["workspace_dist_archive.py", str(root),
                                                              str(inventory), str(archive)]):
                self.assertEqual(main(), 0)
            with tarfile.open(archive) as bundle:
                names = bundle.getnames()
            self.assertIn("cli/bin/dist/bin.js", names)
            self.assertFalse(any("node_modules" in name for name in names))

    def test_rejects_inventory_paths_outside_checkout(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "workspace"
            root.mkdir()
            inventory = Path(temporary) / "workspace-packages.txt"
            inventory.write_text(f"{Path(temporary)}\n", encoding="utf-8")
            archive = root / ".journey/workspace-dist.tar"
            with mock.patch.object(sys, "argv", ["workspace_dist_archive.py", str(root),
                                                              str(inventory), str(archive)]), \
                    mock.patch("sys.stderr", new_callable=io.StringIO):
                self.assertEqual(main(), 1)


if __name__ == "__main__":
    unittest.main()
