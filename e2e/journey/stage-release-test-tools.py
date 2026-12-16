#!/usr/bin/env python3
"""Bundle the release preparers for runners without workspace dependencies."""
import subprocess
from pathlib import Path
import sys

from journey_resources import _esbuild_binary


def stage_release_test_tools(root: Path, target: Path, esbuild: Path) -> None:
    target.mkdir(parents=True, exist_ok=True)
    sources = {
        "prepare-release-index.mjs": root / "e2e/platform/prepare-release-index.mjs",
        "prepare-index.mjs": root / "tools/kb-create/scripts/prepare-release-index.mjs",
    }
    for name, source in sources.items():
        subprocess.run([
            str(esbuild), str(source), "--bundle", "--platform=node", "--format=esm",
            '--banner:js=import { createRequire as __createRequire } from "node:module"; '
            'const require = __createRequire(import.meta.url);',
            f"--outfile={target / name}",
        ], cwd=root, check=True)


if __name__ == "__main__":
    stage_release_test_tools(Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve(), _esbuild_binary())
