#!/usr/bin/env python3
"""Stop and verify only an installed host rooted inside native run state."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
from typing import Callable

from installed_fixture import layout_value


CommandRunner = Callable[..., subprocess.CompletedProcess[str]]


def _run_cleanup_command(*args, **kwargs):
    """Launch the native supervisor's root-scoped cleanup command."""
    return subprocess.run(*args, **kwargs)


def _payload(result: subprocess.CompletedProcess[str], operation: str) -> dict:
    if result.returncode != 0:
        raise RuntimeError(f"kb-create {operation} exited {result.returncode}: "
                           f"{' '.join((result.stdout + result.stderr).split())[-500:]}")
    try:
        envelope = json.loads(result.stdout)
    except (UnicodeError, json.JSONDecodeError) as error:
        raise RuntimeError(f"kb-create {operation} returned invalid JSON") from error
    if not isinstance(envelope, dict) or envelope.get("ok") is not True:
        raise RuntimeError(f"kb-create {operation} did not return a successful JSON envelope")
    data = envelope.get("data")
    if not isinstance(data, dict):
        raise RuntimeError(f"kb-create {operation} returned no data object")
    return data


def stop_owned_platform(platform_root: Path, launcher: Path, native_root: Path,
                        *, runner: CommandRunner = _run_cleanup_command) -> str | None:
    """Use kb-create's root-scoped stop and status contracts; never signal a PID directly."""
    platform_root = platform_root.resolve()
    native_root = native_root.resolve()
    try:
        platform_root.relative_to(native_root)
    except ValueError:
        return f"refusing to stop a platform root outside native run state: {platform_root}"
    pid_record = platform_root / layout_value("hostStateDirectory") / "host.pid"
    if not platform_root.exists():
        return None
    launcher = launcher.resolve()
    try:
        launcher.relative_to(native_root)
    except ValueError:
        return f"refusing to use a kb-create launcher outside native run state: {launcher}"
    if not launcher.is_file():
        if pid_record.exists():
            return f"host PID record exists but its owned kb-create launcher is missing: {launcher}"
        return None

    base = [str(launcher)]
    root_args = ["--platform-root", str(platform_root), "--json"]
    invoke = lambda operation: runner([*base, operation, *root_args], capture_output=True,
                                      text=True, timeout=60, check=False)
    try:
        _payload(invoke("stop"), "stop")
        status = _payload(invoke("status"), "status")
    except (OSError, subprocess.TimeoutExpired, RuntimeError) as error:
        return f"could not stop and verify the run-owned platform host: {error}"
    host = status.get("host")
    if (status.get("running") is not False or not isinstance(host, dict)
            or host.get("state") != "stopped" or pid_record.exists()):
        return "kb-create status did not confirm the run-owned Gateway is stopped and its host.pid record removed"
    return None


def owned_platform_roots(native_root: Path) -> list[tuple[Path, Path]]:
    """Find installed roots below this run, including nested S-348 profiles."""
    roots: list[tuple[Path, Path]] = []
    current_name = Path(layout_value("currentLink")).name
    seen: set[Path] = set()

    def owned_launcher(platform_root: Path) -> Path:
        candidate = platform_root.parent / ".local" / "bin" / "kb-create"
        ancestor = platform_root.parent
        while ancestor == native_root or native_root in ancestor.parents:
            shared_launcher = ancestor / ".local" / "bin" / "kb-create"
            if shared_launcher.is_file():
                return shared_launcher
            ancestor = ancestor.parent
        if platform_root == (native_root / "platform").resolve():
            return native_root / "kb-create"
        return candidate

    def add_root(platform_root: Path) -> None:
        platform_root = platform_root.resolve()
        if platform_root in seen:
            return
        receipt = platform_root / current_name / ".kb" / "v2" / "receipt.json"
        pid_record = platform_root / layout_value("hostStateDirectory") / "host.pid"
        if not receipt.is_file() and not pid_record.exists():
            return
        seen.add(platform_root)
        launcher = owned_launcher(platform_root)
        roots.append((platform_root, launcher))

    for current in sorted(native_root.rglob(current_name)):
        if current.is_symlink():
            add_root(current.parent)
    host_state = Path(layout_value("hostStateDirectory"))
    for pid_record in sorted(native_root.rglob("host.pid")):
        if len(pid_record.parents) > len(host_state.parts):
            platform_root = pid_record.parents[len(host_state.parts)]
            if pid_record.parent == platform_root / host_state:
                add_root(platform_root)
    return roots


def stop_all_owned_platforms(native_root: Path, *, runner: CommandRunner = _run_cleanup_command) -> list[str]:
    native_root = native_root.resolve()
    failures = []
    for platform_root, launcher in owned_platform_roots(native_root):
        failure = stop_owned_platform(platform_root, launcher, native_root, runner=runner)
        if failure:
            failures.append(failure)
    return failures


def main() -> int:
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--native-root", type=Path, required=True)
    args = parser.parse_args()
    failures = stop_all_owned_platforms(args.native_root)
    if failures:
        for failure in failures:
            print(f"Native host cleanup failed: {failure}", file=__import__("sys").stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
