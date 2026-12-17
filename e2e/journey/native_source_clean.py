#!/usr/bin/env python3
"""Reject dirty release inputs before producing or running a native candidate."""
from __future__ import annotations

import argparse
from pathlib import Path
import subprocess
import sys


_GENERATED_TRACKED = {"tools/kb-devkit/kb-devkit"}


def _generated_untracked(path: str) -> bool:
    return (path.startswith((".journey/", "node_modules/"))
            or path == "tools/kb-devkit/kb-devkit"
            or (Path(path).parent.as_posix() == "e2e/packages" and Path(path).suffix == ".tgz"))


def _git_paths(root: Path, args: list[str]) -> list[str]:
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True,
                            text=True, check=False)
    if result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {result.stderr.strip()}")
    return [path for path in result.stdout.split("\0") if path]


def relevant_dirty_paths(root: Path) -> list[str]:
    root = root.resolve()
    tracked = [path for path in _git_paths(root, ["diff", "--name-only", "-z", "HEAD", "--"])
               if path not in _GENERATED_TRACKED]
    untracked = [path for path in _git_paths(root, ["ls-files", "--others", "--exclude-standard", "-z"])
                 if not _generated_untracked(path)]
    return sorted(set([*tracked, *untracked]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    args = parser.parse_args(argv)
    try:
        dirty = relevant_dirty_paths(args.root)
        if dirty:
            print("Native release Journey refuses dirty source inputs:", file=sys.stderr)
            for path in dirty:
                print(f"  {path}", file=sys.stderr)
            return 2
        print("Native release Journey source inputs match the checked-out Git tree.")
        return 0
    except (OSError, RuntimeError) as error:
        print(f"Native source check failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
