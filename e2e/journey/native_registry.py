#!/usr/bin/env python3
"""Own a loopback Verdaccio process and report its OS-assigned listener port."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import re
import signal
import sys
import time
import urllib.error
import urllib.request

from invocations import CommandTimeout, run_harness_command, start_background_command


_PENDING_SIGNAL: int | None = None


def _handle_registry_signal(signum, _frame) -> None:
    global _PENDING_SIGNAL
    _PENDING_SIGNAL = signum


def descendants(root_pid: int, process_table: str) -> set[int]:
    parents: dict[int, int] = {}
    for line in process_table.splitlines():
        fields = line.split()
        if len(fields) != 2:
            continue
        try:
            pid, parent = (int(value) for value in fields)
        except ValueError:
            continue
        parents[pid] = parent
    found = {root_pid}
    while True:
        children = {pid for pid, parent in parents.items() if parent in found}
        updated = found | children
        if updated == found:
            return found
        found = updated


def owned_loopback_port(lsof_output: str, owned_pids: set[int]) -> int | None:
    current_pid: int | None = None
    current_name = ""
    listeners: set[tuple[int, int]] = set()
    for line in lsof_output.splitlines():
        if line.startswith("p") and line[1:].isdigit():
            current_pid = int(line[1:])
            current_name = ""
        elif line.startswith("n"):
            current_name = line[1:]
        elif line == "TST=LISTEN":
            if current_pid not in owned_pids:
                raise ValueError("listener process is outside the native registry owner process tree")
            match = re.match(r"^127\.0\.0\.1:(\d+)$", current_name)
            if not match:
                raise ValueError("native package registry listener is not bound to loopback")
            listeners.add((current_pid, int(match.group(1))))
    if len(listeners) > 1:
        raise ValueError("native package registry owner opened multiple listening ports")
    return next(iter(listeners))[1] if listeners else None


def process_listener_port(root_pid: int) -> int | None:
    process_table = run_harness_command(["ps", "-axo", "pid=,ppid="], timeout=5)
    if process_table.returncode != 0:
        raise RuntimeError("could not inspect the native registry process tree")
    pids = descendants(root_pid, process_table.stdout)
    query = run_harness_command(
        ["lsof", "-nP", "-a", "-p", ",".join(str(pid) for pid in sorted(pids)),
         "-iTCP", "-sTCP:LISTEN", "-FpnT"], timeout=5)
    if query.returncode not in {0, 1}:
        raise RuntimeError("could not inspect the native registry listener")
    return owned_loopback_port(query.stdout, pids)


def _signal_owned_child(child, signum: int) -> None:
    child.signal_owned_group(signum)


def _stop_owned_child(child, *, timeout: float) -> None:
    if child.poll() is None:
        _signal_owned_child(child, signal.SIGTERM)
    try:
        child.wait(timeout=timeout)
    except CommandTimeout as error:
        if child.poll() is None:
            _signal_owned_child(child, signal.SIGKILL)
            child.wait(timeout=timeout)
        else:
            raise RuntimeError("native registry leader exited before its output stream drained") from error


def _process_group_members(group_id: int) -> set[int]:
    result = run_harness_command(["ps", "-axo", "pid=,pgid="], timeout=5)
    if result.returncode != 0:
        raise RuntimeError("could not verify native registry process-group ownership")
    members = set()
    for line in result.stdout.splitlines():
        fields = line.split()
        if len(fields) != 2 or not all(field.isdigit() for field in fields):
            continue
        pid, process_group = (int(field) for field in fields)
        if process_group == group_id:
            try:
                session = os.getsid(pid)
            except ProcessLookupError:
                continue
            except OSError as error:
                raise RuntimeError("could not verify native registry process session") from error
            if session != group_id:
                raise RuntimeError("native registry process group contains a process outside its owned session")
            members.add(pid)
    return members


def serve(config: Path, log: Path, pid_file: Path, port_file: Path, command: list[str],
          *, startup_timeout: float = 90.0, shutdown_timeout: float = 5.0) -> int:
    global _PENDING_SIGNAL
    if not command:
        raise ValueError("native registry command is required")
    if not config.is_file():
        raise ValueError(f"native registry config is missing: {config}")
    log.parent.mkdir(parents=True, exist_ok=True)
    pid_file.parent.mkdir(parents=True, exist_ok=True)
    port_file.parent.mkdir(parents=True, exist_ok=True)
    pid_file.unlink(missing_ok=True)
    port_file.unlink(missing_ok=True)
    managed_signals = (signal.SIGTERM, signal.SIGINT, signal.SIGHUP)
    prior_mask = signal.pthread_sigmask(signal.SIG_BLOCK, managed_signals)
    previous_handlers = {sig: signal.signal(sig, _handle_registry_signal) for sig in managed_signals}
    _PENDING_SIGNAL = None
    signal.pthread_sigmask(signal.SIG_SETMASK, prior_mask)
    child = None
    teardown_confirmed = False
    try:
        if _PENDING_SIGNAL is not None:
            return 128 + _PENDING_SIGNAL
        child = start_background_command(command, output_path=log, start_new_session=True,
                                         retain_output=False)
        pid_file.write_text(f"{child.pid}\n", encoding="ascii")
        deadline = time.monotonic() + startup_timeout
        port: int | None = None
        while child.poll() is None and _PENDING_SIGNAL is None:
            port = process_listener_port(child.pid)
            if port is not None:
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/-/ping", timeout=1) as response:
                        if response.status == 200:
                            port_file.write_text(f"{port}\n", encoding="ascii")
                            break
                except (OSError, urllib.error.URLError):
                    pass
            if time.monotonic() >= deadline:
                _signal_owned_child(child, signal.SIGTERM)
                try:
                    child.wait(timeout=shutdown_timeout)
                except CommandTimeout:
                    if child.poll() is not None:
                        raise RuntimeError("native registry leader exited before its output stream drained")
                    _signal_owned_child(child, signal.SIGKILL)
                    child.wait()
                return 1
            time.sleep(0.1)

        if port is None or child.poll() is not None or _PENDING_SIGNAL is not None:
            if _PENDING_SIGNAL is not None:
                return 128 + _PENDING_SIGNAL
            if child.returncode is None:
                return 1
            return 128 + abs(child.returncode) if child.returncode < 0 else child.returncode

        while child.poll() is None and _PENDING_SIGNAL is None:
            time.sleep(0.1)
        if _PENDING_SIGNAL is not None:
            return 128 + _PENDING_SIGNAL
        if child.returncode is not None and child.returncode < 0:
            return 128 + abs(child.returncode)
        return child.returncode or 0
    finally:
        try:
            if child is None:
                teardown_confirmed = True
            else:
                _stop_owned_child(child, timeout=shutdown_timeout)
                remaining = _process_group_members(child.pid)
                if remaining:
                    raise RuntimeError(
                        f"native registry child exited but its process group still has members: {sorted(remaining)}"
                    )
                pid_file.unlink(missing_ok=True)
                if child.returncode != 0:
                    port_file.unlink(missing_ok=True)
                teardown_confirmed = True
        finally:
            if teardown_confirmed:
                blocked_mask = signal.pthread_sigmask(signal.SIG_BLOCK, managed_signals)
                try:
                    for sig, handler in previous_handlers.items():
                        signal.signal(sig, handler)
                finally:
                    signal.pthread_sigmask(signal.SIG_SETMASK, blocked_mask)


def main(argv: list[str] | None = None) -> int:
    args_list = list(sys.argv[1:] if argv is None else argv)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--log", type=Path, required=True)
    parser.add_argument("--pid-file", type=Path, required=True)
    parser.add_argument("--port-file", type=Path, required=True)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(args_list)
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    return serve(args.config, args.log, args.pid_file, args.port_file, command)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, ValueError) as error:
        print(f"Native registry owner failed closed: {error}", file=sys.stderr)
        raise SystemExit(2)
