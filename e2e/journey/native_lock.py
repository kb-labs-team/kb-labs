#!/usr/bin/env python3
"""Serialize native Journey runs for one workspace without stale PID locks."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import signal
import sys
import time


def acquire(root: Path, lock_dir: Path, ready_file: Path, parent_pid: int) -> int:
    # Gateway port 4000 is host-wide, so locking only one checkout would allow
    # two simultaneous native lanes to collide while protecting unrelated files.
    del root
    lock_dir.mkdir(parents=True, exist_ok=True)
    lock_path = lock_dir / "kb-journey-native.lock"
    lock_file = lock_path.open("a+")
    try:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError as error:
        lock_file.close()
        raise RuntimeError(f"another native Journey already owns host lock {lock_path}") from error

    ready_file.parent.mkdir(parents=True, exist_ok=True)
    ready_file.write_text(json.dumps({"pid": os.getpid(), "parentPid": parent_pid}) + "\n", encoding="utf-8")
    stopping = False

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True

    previous = {sig: signal.signal(sig, stop) for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)}
    try:
        while not stopping and os.getppid() == parent_pid:
            time.sleep(0.25)
        return 0
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        ready_file.unlink(missing_ok=True)
        lock_file.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--lock-dir", type=Path, required=True)
    parser.add_argument("--ready-file", type=Path, required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    args = parser.parse_args(argv)
    return acquire(args.root, args.lock_dir, args.ready_file, args.parent_pid)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Native Journey lock refused: {error}", file=sys.stderr)
        raise SystemExit(2)
