import json
import tempfile
import unittest
from pathlib import Path

from installed_host_proof import inspect_installed_kb


class InstalledHostProofTests(unittest.TestCase):
    def test_verifies_launcher_symlink_managed_script_and_active_node_entry(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            platform = root / "platform"
            platform.mkdir()
            platform = platform.resolve()
            active = platform / "versions/v1"
            active.mkdir(parents=True)
            platform_current = platform / "current"
            platform_current.symlink_to("versions/v1")
            home_bin = root / "home/.local/bin"
            shim = platform_current / ".kb/v2/bin/kb"
            entry = platform_current / "node_modules/@kb-labs/cli-bin/dist/bin.js"
            package = platform_current / "node_modules/@kb-labs/cli-bin/package.json"
            shim.parent.mkdir(parents=True)
            entry.parent.mkdir(parents=True)
            package.parent.mkdir(parents=True, exist_ok=True)
            home_bin.mkdir(parents=True)
            entry.write_text("process.exit(0)\n")
            package.write_text(json.dumps({"name": "@kb-labs/cli-bin", "version": "1.2.3"}))
            shim.write_text(
                "#!/bin/sh\n# kb-create managed shim\n"
                f'if [ -z "${{KB_HOME:-}}" ]; then KB_HOME=\'{platform / "state/home"}\'; export KB_HOME; fi\n'
                f'if [ -z "${{KB_PLATFORM_ROOT:-}}" ]; then KB_PLATFORM_ROOT=\'{platform_current}\'; export KB_PLATFORM_ROOT; fi\n'
                f'exec node \'{entry}\' "$@"\n'
            )
            shim.chmod(0o750)
            link = home_bin / "kb"
            link.symlink_to(shim)

            proof = inspect_installed_kb(home_bin, platform, platform_current, active,
                                         platform / "versions", platform / "state/home")

            self.assertEqual(proof["installedKbEntryPath"], "node_modules/@kb-labs/cli-bin/dist/bin.js")
            self.assertEqual(proof["installedKbPackageVersion"], "1.2.3")
            self.assertRegex(proof["installedKbShimSha256"], r"^[0-9a-f]{64}$")
            self.assertRegex(proof["installedKbLinkSha256"], r"^[0-9a-f]{64}$")
            self.assertRegex(proof["installedKbEntrySha256"], r"^[0-9a-f]{64}$")

    def test_rejects_shim_that_points_to_another_installed_cli(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            platform = root / "platform"
            platform.mkdir()
            platform = platform.resolve()
            active = platform / "versions/v1"
            active.mkdir(parents=True)
            platform_current = platform / "current"
            platform_current.symlink_to("versions/v1")
            home_bin = root / "home/.local/bin"
            shim = platform_current / ".kb/v2/bin/kb"
            shim.parent.mkdir(parents=True)
            home_bin.mkdir(parents=True)
            shim.write_text(
                "#!/bin/sh\n# kb-create managed shim\n"
                f'if [ -z "${{KB_HOME:-}}" ]; then KB_HOME=\'{platform / "state/home"}\'; export KB_HOME; fi\n'
                f'if [ -z "${{KB_PLATFORM_ROOT:-}}" ]; then KB_PLATFORM_ROOT=\'{platform_current}\'; export KB_PLATFORM_ROOT; fi\n'
                "echo side effect\n"
                f'exec node \'{platform_current / "node_modules/@kb-labs/cli-bin/dist/bin.js"}\' "$@"\n'
            )
            (home_bin / "kb").symlink_to(shim)

            with self.assertRaisesRegex(ValueError, "does not invoke the active platform CLI"):
                inspect_installed_kb(home_bin, platform, platform_current, active,
                                     platform / "versions", platform / "state/home")


if __name__ == "__main__":
    unittest.main()
