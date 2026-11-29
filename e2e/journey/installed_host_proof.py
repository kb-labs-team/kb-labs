"""Verify the installed kb launcher chain used by Studio's real CLI calls."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _shell_quote(value: str) -> str:
    return "'" + value.replace("'", "'\\''") + "'"


def inspect_installed_kb(bin_dir: Path, platform_root: Path, platform_current: Path,
                         active_root: Path, version_roots: Path, default_home: Path) -> dict:
    bin_dir = Path(bin_dir)
    platform_root = Path(platform_root).resolve(strict=True)
    platform_current = Path(platform_current).absolute()
    active_root = Path(active_root).resolve(strict=True)
    version_roots = Path(version_roots).resolve(strict=True)
    version_roots.relative_to(platform_root)
    active_root.relative_to(version_roots)
    link = bin_dir / "kb"
    if not link.is_symlink():
        raise ValueError("installed kb command is not the product-managed symlink")
    shim_path = link.resolve(strict=True)
    expected_shim = (platform_current / ".kb/v2/bin/kb").resolve(strict=True)
    if shim_path != expected_shim:
        raise ValueError("installed kb command does not resolve to this platform's managed shim")
    shim_path.relative_to(active_root)
    shim = shim_path.read_bytes()
    expected_entry = platform_current / "node_modules/@kb-labs/cli-bin/dist/bin.js"
    expected_script = (
        "#!/bin/sh\n"
        "# kb-create managed shim\n"
        f'if [ -z "${{KB_HOME:-}}" ]; then KB_HOME={_shell_quote(str(Path(default_home).absolute()))}; export KB_HOME; fi\n'
        f'if [ -z "${{KB_PLATFORM_ROOT:-}}" ]; then KB_PLATFORM_ROOT={_shell_quote(str(platform_current))}; export KB_PLATFORM_ROOT; fi\n'
        f'exec node {_shell_quote(str(expected_entry))} "$@"\n'
    ).encode("utf-8")
    if shim != expected_script:
        raise ValueError("installed kb managed shim does not invoke the active platform CLI")
    entry = expected_entry.resolve(strict=True)
    entry.relative_to(active_root)
    package_path = platform_current / "node_modules/@kb-labs/cli-bin/package.json"
    package_resolved = package_path.resolve(strict=True)
    package_resolved.relative_to(active_root)
    package = json.loads(package_resolved.read_text(encoding="utf-8"))
    if package.get("name") != "@kb-labs/cli-bin" or not isinstance(package.get("version"), str):
        raise ValueError("active platform CLI package identity is invalid")
    return {
        "installedKbShimSha256": _sha256(shim),
        "installedKbLinkSha256": _sha256(link.readlink().as_posix().encode("utf-8")),
        "installedKbEntrySha256": _sha256(entry.read_bytes()),
        "installedKbEntryPath": "node_modules/@kb-labs/cli-bin/dist/bin.js",
        "installedKbPackageVersion": package["version"],
    }
