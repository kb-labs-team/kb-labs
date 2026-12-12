"""Archive only build outputs belonging to workspace packages in an inventory."""
from __future__ import annotations

import sys
import tarfile
from pathlib import Path


def main() -> int:
    if len(sys.argv) != 4:
        print("usage: workspace_dist_archive.py <workspace-root> <package-inventory> <archive>", file=sys.stderr)
        return 2
    root = Path(sys.argv[1]).resolve()
    inventory = Path(sys.argv[2])
    archive = Path(sys.argv[3])
    try:
        package_dirs = [Path(line.strip()).resolve() for line in inventory.read_text(encoding="utf-8").splitlines()
                        if line.strip()]
        outputs: list[tuple[Path, str]] = []
        for package_dir in package_dirs:
            if package_dir == root:
                continue
            try:
                relative = package_dir.relative_to(root)
            except ValueError as error:
                raise ValueError(f"workspace package path is outside checkout: {package_dir}") from error
            dist = package_dir / "dist"
            if dist.is_dir():
                outputs.append((dist, (relative / "dist").as_posix()))
        if not outputs:
            raise ValueError("workspace package inventory contains no build output directories")
        archive.parent.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive, "w") as bundle:
            for output, name in outputs:
                bundle.add(output, arcname=name, recursive=True)
    except (OSError, ValueError, tarfile.TarError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
