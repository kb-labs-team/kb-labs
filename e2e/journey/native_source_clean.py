#!/usr/bin/env python3
"""Reject dirty release inputs before producing or running a native candidate."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

from invocations import CommandTimeout, run_harness_command


_GENERATED_TRACKED = {"tools/kb-devkit/kb-devkit"}


def _generated_untracked(path: str) -> bool:
    return (path.startswith((".journey/", "node_modules/"))
            or path == "tools/kb-devkit/kb-devkit"
            or (Path(path).parent.as_posix() == "e2e/packages" and Path(path).suffix == ".tgz"))


def _git_paths(root: Path, args: list[str]) -> list[str]:
    result = run_harness_command(["git", "-C", str(root), *args])
    if result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {result.stderr.strip()}")
    return [path for path in result.stdout.split("\0") if path]


def _declared_package_bins(root: Path) -> set[str]:
    """Resolve tracked package.json bin targets whose executable bit pnpm may set."""
    targets = set()
    for manifest_path in _git_paths(root, ["ls-files", "-z", "--", "package.json", "**/package.json"]):
        path = root / manifest_path
        try:
            manifest = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        bins = manifest.get("bin") if isinstance(manifest, dict) else None
        values = [bins] if isinstance(bins, str) else list(bins.values()) if isinstance(bins, dict) else []
        for value in values:
            if not isinstance(value, str):
                continue
            target = (path.parent / value).resolve()
            try:
                targets.add(target.relative_to(root).as_posix())
            except ValueError:
                continue
    return targets


def _same_tracked_content(root: Path, relative: str) -> bool:
    try:
        committed = run_harness_command(["git", "-C", str(root), "show", f"HEAD:{relative}"])
        return committed.returncode == 0 and (root / relative).read_bytes() == committed.stdout.encode()
    except (OSError, CommandTimeout):
        return False


def relevant_dirty_paths(root: Path) -> list[str]:
    root = root.resolve()
    declared_bins = _declared_package_bins(root)
    tracked = [path for path in _git_paths(root, ["diff", "--name-only", "-z", "HEAD", "--"])
               if path not in _GENERATED_TRACKED
               and not (path in declared_bins and _same_tracked_content(root, path))]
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
