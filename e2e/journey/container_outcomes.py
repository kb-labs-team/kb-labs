"""Capture container exits and diagnostics before the journey Compose project is removed."""
from __future__ import annotations

import argparse
import json
import re
import signal
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol
from urllib.parse import quote
import http.client
import socket
import jsonl
from invocations import TimeoutExpired


class DockerBackend(Protocol):
    def inspect(self, container_id: str) -> dict: ...
    def logs(self, container_id: str) -> dict[str, str]: ...
    def events(self, since: str) -> list[dict]: ...
    def metrics(self, container_id: str) -> dict: ...


class DockerCommandError(RuntimeError):
    def __init__(self, argv: tuple[str, ...], returncode: int, detail: str):
        self.argv = argv
        self.returncode = returncode
        self.detail = detail
        super().__init__(f"docker {' '.join(argv)} failed (exit code {returncode}): {detail}")

    @property
    def is_exec_exit_137(self) -> bool:
        return len(self.argv) >= 2 and self.argv[0] == "exec" and self.returncode == 137

    def is_exec_teardown_race_for(self, container_id: str) -> bool:
        if len(self.argv) < 2 or self.argv[0] != "exec" or self.argv[1] != container_id:
            return False
        if self.returncode == 137:
            return True
        if self.returncode == 128 and self.detail in {
            "OCI runtime exec failed: exec failed: cannot exec in a stopped container",
            "cannot exec in a stopped state",
        }:
            return True
        if self.returncode == 1 and re.fullmatch(
            rf"Error response from daemon: container {re.escape(container_id)} is not running",
            self.detail,
        ):
            return True
        if self.returncode == 127 and re.fullmatch(
            r"namespace path: lstat /proc/\d+/ns/ipc: no such file or directory",
            self.detail,
        ):
            return True
        return self.returncode in {1, 127} and re.fullmatch(
            r"OCI runtime exec failed: exec failed: unable to start container process: "
            r"error executing setns process: exit status 1; runc init error\(s\): "
            r"nsexec-1\[\d+\]: failed to open /proc/\d+/ns/ipc: No such file or directory; "
            r"nsexec-0\[\d+\]: failed to sync with stage-1: next state \(got 0 of 4 bytes\)",
            self.detail,
        ) is not None

    def is_exec_proc_ready_failure_for(self, container_id: str) -> bool:
        return (
            len(self.argv) >= 2
            and self.argv[0] == "exec"
            and self.argv[1] == container_id
            and self.returncode == 128
            and self.detail == (
                "OCI runtime exec failed: exec failed: unable to start container process: "
                "procReady not received"
            )
        )


_STOP_REQUESTED = False
_MONITOR_PROBE_TIMEOUT_SECONDS = 10.0
_MONITOR_RECONCILE_TIMEOUT_SECONDS = 1.0
_MONITOR_INSPECT_TIMEOUT_SECONDS = 2.0
_MONITOR_RECONCILE_INSPECT_TIMEOUT_SECONDS = 0.2


def _confirm_container_stopped_after_exec_race(
    backend: DockerBackend,
    container_id: str,
    expected_id: str,
    error: DockerCommandError,
) -> dict:
    """Boundedly confirm a terminal state after a narrowly recognized exec race."""
    deadline = time.monotonic() + _MONITOR_RECONCILE_TIMEOUT_SECONDS
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        try:
            confirmed = _inspect_with_timeout(
                backend, container_id,
                timeout=min(_MONITOR_RECONCILE_INSPECT_TIMEOUT_SECONDS, remaining),
            )
        except TimeoutExpired:
            # Docker can briefly stop answering inspect while Compose is
            # tearing down several containers at once. Retry within the same
            # bounded reconciliation window; a timeout alone is not evidence
            # that the container stopped.
            time.sleep(min(0.1, max(0, deadline - time.monotonic())))
            continue
        except (OSError, RuntimeError, TypeError, ValueError) as inspect_error:
            raise RuntimeError(
                f"{error}; could not confirm container exit after metrics exec failure: {inspect_error}"
            ) from error
        if not isinstance(confirmed, dict):
            raise RuntimeError(f"{error}; Docker inspect returned malformed data after metrics exec failure") from error
        if confirmed.get("Id") != expected_id:
            raise RuntimeError(f"{error}; Docker inspect identity changed during bounded exit confirmation") from error
        state = confirmed.get("State")
        running = state.get("Running") if isinstance(state, dict) else None
        if running is False:
            return confirmed
        if running is not True:
            raise RuntimeError(
                f"{error}; Docker inspect did not return a boolean Running state after metrics exec failure"
            ) from error
        time.sleep(min(0.1, max(0, deadline - time.monotonic())))
    raise RuntimeError(
        f"{error}; container remained running during the bounded confirmation after metrics exec failure"
    ) from error


def _inspect_with_timeout(backend: DockerBackend, container_id: str, *, timeout: float) -> dict:
    inspect_for_monitor = getattr(backend, "inspect_for_monitor", None)
    if callable(inspect_for_monitor):
        return inspect_for_monitor(container_id, timeout=timeout)
    return backend.inspect(container_id)


def _inspect_with_single_timeout_retry(backend: DockerBackend, container_id: str, *, timeout: float) -> dict:
    try:
        return _inspect_with_timeout(backend, container_id, timeout=timeout)
    except TimeoutExpired:
        if re.fullmatch(r"[0-9a-fA-F]{64}", container_id) is None:
            raise
    # Inspect is read-only. Retry only its timeout, for the same immutable
    # container ID; a second timeout or any unknown result stays fatal.
    time.sleep(0.1)
    return _inspect_with_timeout(backend, container_id, timeout=timeout)


def _metrics_with_proc_ready_retry(backend: DockerBackend, container_id: str, expected_id: str,
                                   *, monitor: bool = False) -> dict:
    metrics_for_monitor = getattr(backend, "metrics_for_monitor", None)
    read_metrics = metrics_for_monitor if monitor and callable(metrics_for_monitor) else backend.metrics
    try:
        return read_metrics(container_id)
    except DockerCommandError as error:
        if (not error.is_exec_proc_ready_failure_for(container_id)
                or expected_id != container_id
                or re.fullmatch(r"[0-9a-fA-F]{64}", expected_id) is None):
            raise

    # runc can fail before an exec helper sends its ready handshake. Retry the
    # metrics probe once only after confirming the exact target is still live.
    inspected = _inspect_with_single_timeout_retry(
        backend, container_id, timeout=_MONITOR_RECONCILE_INSPECT_TIMEOUT_SECONDS
    )
    state = inspected.get("State")
    running = state.get("Running") if isinstance(state, dict) else None
    if inspected.get("Id") == expected_id and running is False:
        # A procReady failure can race with normal container shutdown. Exact
        # identity plus a terminal inspect is sufficient evidence that there
        # is no live metrics probe to retry; preserve the last live sample.
        return {"memoryCurrentBytes": None, "memoryPeakBytes": None, "freeDiskBytes": None,
                "observedAt": datetime.now(timezone.utc).isoformat(),
                "unavailable": "container had exited before final metrics sampling"}
    if inspected.get("Id") != expected_id or running is not True:
        raise RuntimeError(
            f"Docker metrics exec for {container_id} failed before procReady; "
            "target identity or running state could not be confirmed for retry"
        )
    time.sleep(0.1)
    return read_metrics(container_id)


def decode_engine_log_stream(data: bytes, container_id: str) -> dict[str, str]:
    stdout = bytearray()
    stderr = bytearray()
    offset = 0
    while offset < len(data):
        if offset + 8 > len(data):
            raise ValueError(f"Docker Engine returned a truncated log frame for {container_id}")
        stream, padding, size = data[offset], data[offset + 1:offset + 4], int.from_bytes(data[offset + 4:offset + 8], "big")
        if stream not in (1, 2) or padding != b"\0\0\0" or offset + 8 + size > len(data):
            raise ValueError(f"Docker Engine returned an invalid log frame for {container_id}")
        target = stdout if stream == 1 else stderr
        target.extend(data[offset + 8:offset + 8 + size])
        offset += 8 + size
    return {"stdout": stdout.decode("utf-8", errors="replace"),
            "stderr": stderr.decode("utf-8", errors="replace")}


def write_failure_log(report_dir: str | Path, name: str, logs: dict[str, str], *, combined: bool = False) -> Path:
    report = Path(report_dir)
    service = name.lstrip("/").replace("/", "_") or "unknown"
    path = report / "containers" / f"{service}.log"
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as stream:
        stream.write("container logs:\n" if combined else "stdout:\n")
        stream.write(logs["stdout"])
        if logs["stdout"] and not logs["stdout"].endswith("\n"):
            stream.write("\n")
        if not combined:
            stream.write("stderr:\n")
            stream.write(logs["stderr"])
    return path


class DockerCLI:
    """Read Docker Engine state through the CLI and Engine logs endpoint."""

    def _run(self, *args: str, timeout: float = 300) -> str:
        from invocations import run_harness_command

        result = run_harness_command(["docker", *args], timeout=timeout)
        if result.returncode:
            detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
            raise DockerCommandError(args, result.returncode, detail)
        return result.stdout

    def inspect(self, container_id: str) -> dict:
        return self._inspect(container_id, timeout=300)

    def inspect_for_monitor(self, container_id: str, *, timeout: float) -> dict:
        return self._inspect(container_id, timeout=timeout)

    def _inspect(self, container_id: str, *, timeout: float) -> dict:
        values = json.loads(self._run("inspect", container_id, timeout=timeout))
        if len(values) != 1 or not isinstance(values[0], dict):
            raise ValueError(f"docker inspect returned no single container for {container_id}")
        return values[0]

    def _engine_socket(self) -> tuple[str, str]:
        host = self._run("context", "inspect", "--format", "{{json .Endpoints.docker.Host}}").strip()
        endpoint = json.loads(host)
        if not isinstance(endpoint, str) or not endpoint.startswith("unix://"):
            raise RuntimeError(f"container log stream requires a local Docker Engine socket; got {endpoint!r}")
        version = self._run("version", "--format", "{{.Server.APIVersion}}").strip()
        if not version:
            raise RuntimeError("docker version did not report the Engine API version")
        return endpoint.removeprefix("unix://"), version

    def logs(self, container_id: str) -> dict[str, str]:
        inspect = self.inspect(container_id)
        if inspect.get("Config", {}).get("Tty") is True:
            output = self._engine_request(container_id, "stdout=1&stderr=1")
            return {"stdout": output.decode("utf-8", errors="replace"), "stderr": ""}
        data = self._engine_request(container_id, "stdout=1&stderr=1")
        return decode_engine_log_stream(data, container_id)

    def _engine_request(self, container_id: str, query: str) -> bytes:
        socket_path, version = self._engine_socket()

        class UnixHTTPConnection(http.client.HTTPConnection):
            def connect(self):
                self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                self.sock.connect(socket_path)

        connection = UnixHTTPConnection("localhost")
        path = f"/v{version}/containers/{quote(container_id, safe='')}/logs?{query}&timestamps=0&follow=0"
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read()
        connection.close()
        if response.status != 200:
            raise RuntimeError(f"Docker Engine logs returned HTTP {response.status}: {body.decode(errors='replace')}")
        return body

    def events(self, since: str) -> list[dict]:
        until = datetime.now(timezone.utc).isoformat()
        result = self._run("events", "--since", since, "--until", until, "--filter", "type=container",
                           "--format", "{{json .}}")
        events = []
        for row in jsonl.read_jsonl_text(result):
            if row.error is not None:
                raise ValueError(f"Docker events returned invalid JSONL at line {row.line_number}: {row.error}")
            event = row.value
            if event.get("Action") in {"die", "oom", "kill"}:
                events.append(event)
        return events

    def metrics(self, container_id: str) -> dict:
        return self._metrics(container_id, timeout=300)

    def metrics_for_monitor(self, container_id: str) -> dict:
        deadline = time.monotonic() + _MONITOR_PROBE_TIMEOUT_SECONDS
        return self._metrics(container_id, timeout=_MONITOR_PROBE_TIMEOUT_SECONDS, deadline=deadline,
                             strict_running_state=True)

    def _metrics(self, container_id: str, *, timeout: float, deadline: float = 0.0,
                 strict_running_state: bool = False) -> dict:
        def remaining_timeout() -> float:
            if deadline == 0.0:
                return timeout
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutExpired(["docker", "metrics", container_id], timeout)
            return remaining

        observed_at = datetime.now(timezone.utc).isoformat()
        inspect = self._inspect(container_id, timeout=remaining_timeout())
        state = inspect.get("State")
        running = state.get("Running") if isinstance(state, dict) else None
        if running is False:
            return {"memoryCurrentBytes": None, "memoryPeakBytes": None, "freeDiskBytes": None,
                    "observedAt": observed_at, "unavailable": "container had exited before final metrics sampling"}
        if running is not True:
            message = f"docker inspect returned unknown running state for {container_id}"
            if strict_running_state:
                raise RuntimeError(message)
            return {"memoryCurrentBytes": None, "memoryPeakBytes": None, "freeDiskBytes": None,
                    "observedAt": observed_at, "unavailable": "container had exited before final metrics sampling"}
        probe = self._run("exec", container_id, "sh", "-c",
                          "printf '%s\\n' \"$(cat /sys/fs/cgroup/memory.current 2>/dev/null || true)\" "
                          "\"$(cat /sys/fs/cgroup/memory.peak 2>/dev/null || true)\"; df -Pk / | tail -n 1",
                          timeout=remaining_timeout())
        lines = probe.splitlines()
        memory_current = int(lines[0]) if len(lines) > 0 and lines[0].isdigit() else None
        memory_peak = int(lines[1]) if len(lines) > 1 and lines[1].isdigit() else None
        disk_parts = lines[2].split() if len(lines) > 2 else []
        free_disk = int(disk_parts[3]) * 1024 if len(disk_parts) > 3 and disk_parts[3].isdigit() else None
        return {"memoryCurrentBytes": memory_current, "memoryPeakBytes": memory_peak,
                "freeDiskBytes": free_disk, "observedAt": observed_at}


def _verdict(container: dict, matching_events: list[dict]) -> str:
    state = container["state"]
    name = container["name"].lstrip("/") or container["id"][:12]
    event_actions = {event.get("Action") for event in matching_events}
    event_exit_code = _event_exit_code(matching_events)
    state_exit_code = state.get("ExitCode")
    # A terminal event may be newer than an inspect that still says running
    # with its initial exit code. Prefer that event code for stale snapshots.
    exit_code = (event_exit_code if state.get("Running") is True and event_exit_code is not None
                 else state_exit_code if state_exit_code is not None else event_exit_code)
    if state.get("OOMKilled") is True or "oom" in event_actions:
        return f"{name} killed by OOM (exit {exit_code})"
    kill = next((event for event in reversed(matching_events) if event.get("Action") == "kill"), None)
    if kill is not None:
        signal = kill.get("Actor", {}).get("Attributes", {}).get("signal") or state.get("Error") or "signal recorded"
        return f"{name} killed by {signal}"
    if exit_code not in (None, 0):
        stderr_lines = container["stderr"].strip().splitlines()
        stdout_lines = container["stdout"].strip().splitlines()
        reason_text = state.get("Error") or (stderr_lines[-1] if stderr_lines
                                               else stdout_lines[-1] if stdout_lines
                                               else "no container error output")
        return f"{name} exited {exit_code} after reason {reason_text}"
    if "die" in event_actions and exit_code is not None:
        return f"{name} exited {exit_code} after terminal event"
    if state.get("Running") is True:
        return f"{name} still running"
    return f"{name} exited {exit_code if exit_code is not None else 'unknown'}"


def _event_exit_code(events: list[dict]) -> int | None:
    for event in reversed(events):
        if event.get("Action") != "die":
            continue
        value = event.get("Actor", {}).get("Attributes", {}).get("exitCode")
        try:
            return int(value)
        except (TypeError, ValueError):
            continue
    return None


def collect_container_outcomes(backend: DockerBackend, container_ids: list[str], report_dir: str | Path,
                               *, since: str) -> list[dict]:
    report = Path(report_dir)
    report.mkdir(parents=True, exist_ok=True)
    inspected_containers = [
        _inspect_with_single_timeout_retry(backend, container_id, timeout=_MONITOR_INSPECT_TIMEOUT_SECONDS)
        for container_id in container_ids
    ]
    containers = []
    for container_id, inspected in zip(container_ids, inspected_containers):
        inspected_id = inspected.get("Id")
        identity = inspected_id if isinstance(inspected_id, str) and inspected_id else container_id
        logs = backend.logs(identity)
        try:
            metrics = _metrics_with_proc_ready_retry(backend, identity, identity)
        except RuntimeError as error:
            # A container can stop after the initial inspect and before the
            # live cgroup probe runs. Preserve the last sampled metrics in the
            # caller's JSONL (when available), but don't turn that teardown
            # race into a failed capture. A probe failure for a live container
            # remains an error so genuine Docker/metrics failures stay visible.
            if not isinstance(error, DockerCommandError) or not error.is_exec_teardown_race_for(identity):
                raise
            final_inspect = _confirm_container_stopped_after_exec_race(
                backend, identity,
                inspected_id if isinstance(inspected_id, str) and inspected_id else identity,
                error,
            )
            inspected = final_inspect
            # The initial logs may predate the exit output. Read again after
            # the final inspect so failure diagnostics and verdicts describe
            # the same terminal state.
            logs = backend.logs(identity)
            metrics = {"memoryCurrentBytes": None, "memoryPeakBytes": None,
                       "freeDiskBytes": None,
                       "observedAt": datetime.now(timezone.utc).isoformat(),
                       "unavailable": "container exited before final metrics sampling"}
        else:
            final_inspect = _inspect_with_single_timeout_retry(
                backend, identity, timeout=_MONITOR_INSPECT_TIMEOUT_SECONDS
            )
            if final_inspect.get("State", {}).get("Running") is False:
                inspected = final_inspect
                logs = backend.logs(identity)
        samples_path = report / "container-metrics.jsonl"
        if samples_path.is_file():
            sample_rows = jsonl.read_jsonl(samples_path)
            malformed = next((row for row in sample_rows if row.error is not None), None)
            if malformed is not None:
                raise ValueError(f"container metrics JSONL has invalid row at line {malformed.line_number}: {malformed.error}")
            samples = [row.value for row in sample_rows]
            samples = [sample for sample in samples if sample.get("containerId") == identity]
            if samples:
                latest = samples[-1]["metrics"]
                peaks = [sample["metrics"].get("memoryPeakBytes") for sample in samples]
                peaks = [peak for peak in peaks if isinstance(peak, int)]
                metrics = {**latest, "memoryPeakBytes": max(peaks, default=latest.get("memoryPeakBytes")),
                           "source": "last live sample before container exit"}
        state = inspected.get("State")
        if not isinstance(state, dict):
            raise ValueError(f"docker inspect omitted State for container {identity}")
        name = str(inspected.get("Name") or identity)
        item = {"id": identity, "name": name,
                "state": {key: state.get(key) for key in
                          ("Running", "ExitCode", "OOMKilled", "Error", "FinishedAt")},
                "stdout": logs["stdout"], "stderr": logs["stderr"],
                "events": [], "metrics": metrics}
        containers.append(item)
    identities = {container["id"] for container in containers}
    events = [event for event in backend.events(since)
              if event.get("Actor", {}).get("ID") in identities or event.get("id") in identities]
    for item in containers:
        identity = item["id"]
        matching_events = [event for event in events
                           if event.get("Actor", {}).get("ID") == identity
                           or event.get("id") == identity]
        if item["state"].get("Running") is True and any(
                event.get("Action") in {"oom", "die"} for event in matching_events):
            # A terminal event can arrive just after the last inspect. Refresh
            # both state and logs before computing the verdict or failure log.
            final_inspect = _inspect_with_timeout(
                backend, identity, timeout=_MONITOR_INSPECT_TIMEOUT_SECONDS
            )
            final_state = final_inspect.get("State")
            if isinstance(final_state, dict):
                item["state"] = {key: final_state.get(key) for key in
                                  ("Running", "ExitCode", "OOMKilled", "Error", "FinishedAt")}
            final_logs = backend.logs(identity)
            item["stdout"] = final_logs["stdout"]
            item["stderr"] = final_logs["stderr"]
        item["events"] = matching_events
        item["verdict"] = _verdict(item, matching_events)
        event_exit_code = _event_exit_code(matching_events)
        if (item["state"].get("ExitCode") not in (None, 0)
                or event_exit_code not in (None, 0)
                or "oom" in {event.get("Action") for event in matching_events}):
            logs = {"stdout": item["stdout"], "stderr": item["stderr"]}
            log_path = write_failure_log(report, item["name"], logs)
            item["logPath"] = str(log_path.relative_to(report))
            item["verdict"] += f"; Next: cat {log_path}"
    record = {"capturedAt": datetime.now(timezone.utc).isoformat(), "events": events,
              "containers": containers}
    (report / "container-outcomes.json").write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    verdict_lines = [container["verdict"] for container in containers]
    verdict_text = "\n".join(verdict_lines) + ("\n" if verdict_lines else "No journey containers were present at teardown.\n")
    (report / "container-verdicts.txt").write_text(verdict_text, encoding="utf-8")
    summary = report / "journey-summary.md"
    with summary.open("a", encoding="utf-8") as stream:
        stream.write("\n## Container outcomes\n\n")
        stream.write("\n".join(f"- {line}" for line in verdict_lines) + "\n" if verdict_lines else "- No journey containers were present at teardown.\n")
    return containers


def monitor_container(backend: DockerBackend, container_id: str, report_dir: str | Path) -> None:
    """Sample persistent cgroup peak and final live current/disk while a named container runs."""
    report = Path(report_dir)
    samples_path = report / "container-metrics.jsonl"
    report.mkdir(parents=True, exist_ok=True)
    while True:
        if _STOP_REQUESTED:
            return
        inspect_for_monitor = getattr(backend, "inspect_for_monitor", None)
        if callable(inspect_for_monitor):
            inspected = _inspect_with_single_timeout_retry(
                backend, container_id, timeout=_MONITOR_INSPECT_TIMEOUT_SECONDS
            )
        else:
            inspected = _inspect_with_single_timeout_retry(
                backend, container_id, timeout=_MONITOR_INSPECT_TIMEOUT_SECONDS
            )
        if not isinstance(inspected, dict):
            raise RuntimeError(f"docker inspect returned malformed data for {container_id}")
        state = inspected.get("State")
        running = state.get("Running") if isinstance(state, dict) else None
        if running is False:
            return
        if running is not True:
            raise RuntimeError(f"docker inspect returned unknown running state for {container_id}")
        if _STOP_REQUESTED:
            return
        inspected_id = inspected.get("Id")
        identity = inspected_id if isinstance(inspected_id, str) and inspected_id else container_id
        try:
            metrics = _metrics_with_proc_ready_retry(
                backend, identity, identity, monitor=True
            )
        except DockerCommandError as error:
            if not error.is_exec_teardown_race_for(identity):
                raise
            if not isinstance(inspected_id, str) or re.fullmatch(r"[0-9a-fA-F]{64}", inspected_id) is None:
                raise RuntimeError(
                    f"{error}; cannot confirm container exit because initial inspect did not return a full ID"
                ) from error
            _confirm_container_stopped_after_exec_race(
                backend, identity, inspected_id, error
            )
            return
        if metrics.get("unavailable") == "container had exited before final metrics sampling":
            return
        sample = {"containerId": identity, "metrics": metrics}
        jsonl.write_jsonl(samples_path, [sample], append=True)
        if _STOP_REQUESTED:
            return
        time.sleep(0.5)


def _record_stop_request(_signum: int, _frame: object) -> None:
    global _STOP_REQUESTED
    _STOP_REQUESTED = True


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report-dir", required=True)
    parser.add_argument("--since", default="now")
    parser.add_argument("--container", action="append", default=[])
    parser.add_argument("--monitor")
    parser.add_argument("--write-log-name")
    args = parser.parse_args(argv)
    if args.write_log_name:
        try:
            log_path = write_failure_log(args.report_dir, args.write_log_name,
                                         {"stdout": sys.stdin.read(), "stderr": ""}, combined=True)
        except OSError as error:
            print(f"Could not save journey container logs: {error}", file=sys.stderr)
            return 1
        print(log_path)
        return 0
    try:
        if args.monitor:
            global _STOP_REQUESTED
            _STOP_REQUESTED = False
            previous_sigterm = signal.signal(signal.SIGTERM, _record_stop_request)
            try:
                backend = DockerCLI()
                monitor_container(backend, args.monitor, args.report_dir)
            finally:
                # The CLI process exits immediately after main returns. Keep
                # the handler installed through that exit so cleanup cannot
                # replace a pending nonzero result with signal status 143.
                if argv is not None:
                    signal.signal(signal.SIGTERM, previous_sigterm)
            return 0
        backend = DockerCLI()
        results = collect_container_outcomes(backend, args.container, args.report_dir, since=args.since)
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError, TimeoutExpired) as error:
        print(f"Could not capture journey container outcomes: {error}", file=sys.stderr)
        return 1
    for item in results:
        print(item["verdict"], flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
