#!/usr/bin/env python3
"""Identify package-manager shims by their owning installed package."""
from __future__ import annotations

import json
from pathlib import Path
import sys


def _corepack_package_root(path: Path) -> Path | None:
    resolved = path.resolve()
    for parent in resolved.parents:
        manifest = parent / "package.json"
        try:
            value = json.loads(manifest.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        if isinstance(value, dict) and value.get("name") == "corepack":
            return parent.resolve()
    return None


def is_corepack_pnpm_shim(pnpm_path: str | Path | None, corepack_path: str | Path | None) -> bool:
    """Accept pnpm.js and corepack.js entrypoints owned by the same Corepack package."""
    if not pnpm_path or not corepack_path:
        return False
    pnpm = Path(pnpm_path).resolve()
    corepack = Path(corepack_path).resolve()
    if pnpm.name not in {"pnpm.js", "pnpm.cjs"}:
        return False
    pnpm_root = _corepack_package_root(pnpm)
    return pnpm_root is not None and pnpm_root == _corepack_package_root(corepack)


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) != 3 or args[0] != "verify-corepack":
        print("Usage: package_manager_shims.py verify-corepack <pnpm> <corepack>", file=sys.stderr)
        return 2
    return 0 if is_corepack_pnpm_shim(args[1], args[2]) else 1


if __name__ == "__main__":
    raise SystemExit(main())
