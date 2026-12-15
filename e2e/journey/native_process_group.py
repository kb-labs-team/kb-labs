#!/usr/bin/env python3
"""Run one native fixture command in an owned session and tear it down safely."""
from __future__ import annotations

import os
from pathlib import Path
import signal
import subprocess
import sys
import time


def group_members(group_id: int) -> set[int] | None:
    result = subprocess.run(["ps", "-axo", "pid=,pgid=,sess="], capture_output=True,
                            text=True, timeout=5, check=False)
    if result.returncode != 0:
        return None
    members = set()
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) != 3 or not all(field.isdigit() for field in fields):
            continue
        pid, pgid, session = map(int, fields)
        if pgid == group_id:
            if session != group_id:
                return None
            members.add(pid)
    return members


def preserve_native_root(reason: str) -> None:
    native_root = os.environ.get("KB_JOURNEY_NATIVE_ROOT")
    if native_root:
        marker = Path(native_root) / ".native-runner-processes-remain"
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(reason + "\n", encoding="utf-8")


def run(command: list[str]) -> int:
    if not command:
        raise ValueError("a command is required after --")
    process = subprocess.Popen(command, start_new_session=True)
    interrupted: int | None = None

    def handle(signum, _frame):
        nonlocal interrupted
        interrupted = signum
        if process.poll() is None:
            try:
                if os.getpgid(process.pid) != process.pid:
                    raise RuntimeError("child no longer owns its process group")
                os.killpg(process.pid, signum)
            except ProcessLookupError:
                pass

    prior = {sig: signal.signal(sig, handle) for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    try:
        while process.poll() is None and interrupted is None:
            time.sleep(0.1)
        if interrupted is not None and process.poll() is None:
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                if os.getpgid(process.pid) != process.pid:
                    raise RuntimeError("refusing to signal an unowned child process group")
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=10)
        result = process.wait()
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            members = group_members(process.pid)
            if members == set():
                break
            if members is None:
                preserve_native_root(f"could not verify owned command process group {process.pid}")
                raise RuntimeError("could not verify child process-group ownership after command exit")
            time.sleep(0.1)
        else:
            preserve_native_root(f"owned command process group {process.pid} remains: {sorted(members or ())}")
            raise RuntimeError(f"owned command left process-group members behind: {sorted(members or ())}")
        return 128 + interrupted if interrupted is not None else result
    finally:
        for sig, previous in prior.items():
            signal.signal(sig, previous)


if __name__ == "__main__":
    try:
        argv = sys.argv[1:]
        if argv[:1] == ["--"]:
            argv = argv[1:]
        raise SystemExit(run(argv))
    except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
        print(f"Native command cleanup failed closed: {error}", file=sys.stderr)
        raise SystemExit(2)
