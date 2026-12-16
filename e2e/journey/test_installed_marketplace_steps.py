"""Focused coverage for the installed Marketplace Journey fixture boundaries."""
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

from installed_marketplace_steps import _s375_select_candidate_packages


class InstalledMarketplaceFixtureTests(unittest.TestCase):
    def test_selects_workspace_versions_when_candidate_packages_are_outside_checkout(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            workspace = root / "checkout"
            source = root / "private" / "candidate-packages"
            source.mkdir(parents=True)
            for name in ("mind", "agents", "review", "commit", "release", "quality", "steward"):
                package = "@kb-labs/" + name
                manifest = {"name": package, "version": "1.2.3"}
                directory = workspace / "plugins" / name
                directory.mkdir(parents=True)
                (directory / "package.json").write_text(json.dumps(manifest))
                data = json.dumps(manifest).encode()
                with tarfile.open(source / f"kb-labs-{name}-1.2.3.tgz", "w:gz") as archive:
                    info = tarfile.TarInfo("package/package.json")
                    info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
            selected = _s375_select_candidate_packages({}, source, root / "selected", workspace=workspace)
            self.assertEqual(len(list(selected.glob("*.tgz"))), 7)
