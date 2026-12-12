#!/usr/bin/env python3
"""Run one native fixture command in an owned session and tear it down safely."""
from __future__ import annotations

import os
from pathlib import Path
import signal
import sys
import time

from invocations import CommandTimeout, run_harness_command, start_background_command


def group_members(group_id: int) -> set[int] | None:
    result = run_harness_command(["ps", "-axo", "pid=,pgid=,sess="], timeout=5)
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
        with marker.open("a", encoding="utf-8") as stream:
            stream.write(reason + "\n")


def wait_owned_process(process, timeout: float) -> int:
    """Wait for the leader and output drain, escalating only while leader is live."""
    try:
        return process.wait(timeout=timeout)
    except CommandTimeout:
        if process.poll() is not None:
            raise RuntimeError("owned command leader exited but output did not drain")
        process.signal_owned_group(signal.SIGKILL)
        try:
            return process.wait(timeout=timeout)
        except CommandTimeout as error:
            if process.poll() is not None:
                raise RuntimeError("owned command leader exited but output did not drain after SIGKILL") from error
            raise RuntimeError("owned command leader did not exit after SIGKILL") from error


_PENDING_SIGNAL: int | None = None


def _handle_signal(signum, _frame) -> None:
    global _PENDING_SIGNAL
    _PENDING_SIGNAL = signum


def run(command: list[str]) -> int:
    global _PENDING_SIGNAL
    if not command:
        raise ValueError("a command is required after --")
    managed_signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    prior_mask = signal.pthread_sigmask(signal.SIG_BLOCK, managed_signals)
    prior = {sig: signal.signal(sig, _handle_signal) for sig in managed_signals}
    _PENDING_SIGNAL = None
    signal.pthread_sigmask(signal.SIG_SETMASK, prior_mask)
    process = None
    teardown_confirmed = False
    try:
        if _PENDING_SIGNAL is not None:
            return 128 + _PENDING_SIGNAL
        process = start_background_command(
            command, start_new_session=True,
            on_output_line=lambda line: print(line, end="", flush=True),
        )
        while process.poll() is None and _PENDING_SIGNAL is None:
            time.sleep(0.1)
        interrupted = _PENDING_SIGNAL
        if interrupted is not None and process.poll() is None:
            process.signal_owned_group(interrupted)
            wait_owned_process(process, 10)
        try:
            result = process.wait()
        except CommandTimeout as error:
            members = group_members(process.pid)
            preserve_native_root(f"owned command process group {process.pid} could not drain: {members!r}")
            raise RuntimeError(
                f"owned command leader exited but its output stream did not drain; group {process.pid}: {members!r}"
            ) from error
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
        interrupted = _PENDING_SIGNAL
        return 128 + interrupted if interrupted is not None else result
    except (CommandTimeout, OSError, RuntimeError) as error:
        preserve_native_root(f"native command wait or teardown failed: {error}")
        raise
    finally:
        active_error = sys.exc_info()[0] is not None
        try:
            if process is None:
                teardown_confirmed = True
            else:
                try:
                    if process.poll() is None:
                        process.stop(timeout=5)
                    remaining = group_members(process.pid)
                    if remaining != set():
                        error = RuntimeError(
                            f"native command final teardown left unverified members: {remaining!r}"
                        )
                        preserve_native_root(str(error))
                        if not active_error:
                            raise error
                    else:
                        teardown_confirmed = True
                except (CommandTimeout, OSError, RuntimeError) as error:
                    preserve_native_root(str(error))
                    if not active_error:
                        raise
        finally:
            if teardown_confirmed:
                blocked_mask = signal.pthread_sigmask(signal.SIG_BLOCK, managed_signals)
                try:
                    for sig, previous in prior.items():
                        signal.signal(sig, previous)
                finally:
                    signal.pthread_sigmask(signal.SIG_SETMASK, blocked_mask)


if __name__ == "__main__":
    try:
        argv = sys.argv[1:]
        if argv[:1] == ["--"]:
            argv = argv[1:]
        raise SystemExit(run(argv))
    except (OSError, RuntimeError, ValueError, CommandTimeout) as error:
        print(f"Native command cleanup failed closed: {error}", file=sys.stderr)
        raise SystemExit(2)
