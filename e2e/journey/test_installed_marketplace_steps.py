"""Focused coverage for the installed Marketplace Journey fixture boundaries."""
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from installed_marketplace_steps import (
    _s375_lock_matches_receipt,
    _s375_release_sealer,
    _s375_select_candidate_packages,
    assert_s375_marketplace_install_provenance,
)


class InstalledMarketplaceFixtureTests(unittest.TestCase):
    def test_release_sealer_is_owned_by_the_execution_lane(self):
        self.assertEqual(_s375_release_sealer({}), Path("/usr/local/bin/kb-create-release-index"))
        with self.assertRaisesRegex(RuntimeError, "native Journey"):
            _s375_release_sealer({"KB_JOURNEY_NATIVE_ROOT": "/tmp/native"})
        self.assertEqual(_s375_release_sealer({
            "KB_JOURNEY_NATIVE_ROOT": "/tmp/native", "KB_JOURNEY_RELEASE_INDEX_SEALER": "/tmp/native-tool",
        }), Path("/tmp/native-tool"))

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

    # case: S-375.2
    def test_provenance_and_lock_match_adapters_and_allow_requested_plugins(self):
        receipt = {
            "plan": {
                "request": {"marketplaceInstallSpecs": ["@kb-labs/commit@1.0.0"]},
                "marketplaceDefaults": [{
                    "id": "fs", "package": "@kb-labs/adapters-fs", "version": "1.0.0",
                    "sha256": "a" * 64, "integrity": "sha512-fs",
                    "source": {"kind": "npm", "url": "http://registry.test"},
                }],
            },
            "marketplaceInstalls": [
                {
                    "id": "fs", "package": "@kb-labs/adapters-fs", "version": "1.0.0",
                    "primaryKind": "adapter", "sha256": "a" * 64, "integrity": "sha512-fs",
                    "source": "npm", "sourceUrl": "http://registry.test",
                },
                {
                    "id": "@kb-labs/commit", "package": "@kb-labs/commit", "spec": "@kb-labs/commit@1.0.0",
                    "version": "1.0.0", "primaryKind": "plugin", "sha256": "b" * 64,
                    "integrity": "sha512-commit", "source": "npm", "sourceUrl": "http://registry.test",
                },
            ],
        }
        lock_bytes = json.dumps({
            "schema": "kb.marketplace/3",
            "adapters": {
                "fs": {
                    "package": "@kb-labs/adapters-fs", "version": "1.0.0",
                    "integrity": "sha512-fs", "artifactSha256": "a" * 64,
                    "marketplaceSource": "npm", "marketplaceSourceUrl": "http://registry.test",
                    "source": "marketplace", "enabled": True,
                },
            },
            "plugins": {"@kb-labs/commit": {"version": "1.0.0"}},
        }).encode()

        assert_s375_marketplace_install_provenance(receipt)
        adapters = _s375_lock_matches_receipt(lock_bytes, receipt)
        self.assertEqual(set(adapters), {"fs"})

        receipt["plan"]["request"]["marketplaceInstallSpecs"] = []
        with self.assertRaisesRegex(RuntimeError, "unexpected non-adapter"):
            assert_s375_marketplace_install_provenance(receipt)
        with self.assertRaisesRegex(RuntimeError, "unexpected non-adapter"):
            _s375_lock_matches_receipt(lock_bytes, receipt)
