from __future__ import annotations

import json
from pathlib import Path
import tempfile
import unittest

from package_manager_shims import is_corepack_pnpm_shim


class PackageManagerShimTests(unittest.TestCase):
    def test_corepack_enable_pnpm_and_corepack_entrypoints_share_package_owner(self):
        with tempfile.TemporaryDirectory(prefix="corepack-shims-") as temporary:
            root = Path(temporary) / "node_modules" / "corepack"
            dist = root / "dist"
            dist.mkdir(parents=True)
            (root / "package.json").write_text(json.dumps({"name": "corepack"}), encoding="utf-8")
            pnpm = dist / "pnpm.js"
            corepack = dist / "corepack.js"
            pnpm.write_text("// corepack pnpm entry")
            corepack.write_text("// corepack command entry")
            self.assertTrue(is_corepack_pnpm_shim(pnpm, corepack))

    def test_standalone_pnpm_or_unowned_corepack_does_not_pass(self):
        with tempfile.TemporaryDirectory(prefix="corepack-shims-") as temporary:
            root = Path(temporary)
            corepack_root = root / "node_modules" / "corepack"
            (corepack_root / "dist").mkdir(parents=True)
            (corepack_root / "package.json").write_text(json.dumps({"name": "corepack"}), encoding="utf-8")
            (corepack_root / "dist/corepack.js").write_text("// corepack")
            standalone = root / "standalone" / "pnpm.cjs"
            standalone.parent.mkdir()
            standalone.write_text("// pnpm")
            self.assertFalse(is_corepack_pnpm_shim(standalone, corepack_root / "dist/corepack.js"))
            self.assertFalse(is_corepack_pnpm_shim(corepack_root / "dist/pnpm.js", standalone))


if __name__ == "__main__":
    unittest.main()
