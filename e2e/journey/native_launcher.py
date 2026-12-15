#!/usr/bin/env python3
"""Dispatch the registered Journey runners in a native, isolated process lane."""
from __future__ import annotations

import json
import hashlib
import os
from pathlib import Path
import signal
import shutil
import subprocess
import sys
import time

from dispatch_registry import RUNNERS, lane_for_runner, runner_payload


_ACTIVE_RUNNER: subprocess.Popen | None = None


def _process_group_members(group_id: int) -> list[str] | None:
    result = subprocess.run(["ps", "-axo", "pid=,pgid=,command="], capture_output=True,
                            text=True, timeout=5, check=False)
    if result.returncode != 0:
        return None
    members = []
    for line in result.stdout.splitlines():
        fields = line.strip().split(None, 2)
        if len(fields) == 3 and fields[1].isdigit() and int(fields[1]) == group_id:
            members.append(fields[0])
    return members


def _preserve_native_root(reason: str) -> None:
    native_root = os.environ.get("KB_JOURNEY_NATIVE_ROOT")
    if native_root:
        marker = Path(native_root) / ".native-runner-processes-remain"
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(reason + "\n", encoding="utf-8")


def terminate_owned_runner(process: subprocess.Popen, signum: int, *, timeout: float = 75.0) -> None:
    """Stop the isolated runner process group created with start_new_session."""
    if process.poll() is not None:
        return
    try:
        group_id = os.getpgid(process.pid)
    except ProcessLookupError:
        process.wait()
        return
    if group_id != process.pid:
        raise RuntimeError("native Journey runner process no longer owns its isolated process group")
    os.killpg(group_id, signum)
    try:
        process.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            group_after_timeout = os.getpgid(process.pid)
        except ProcessLookupError:
            group_after_timeout = None
        if group_after_timeout != process.pid:
            _preserve_native_root(f"runner PID {process.pid} exited but process group {group_id} ownership is uncertain")
            raise RuntimeError("native Journey runner process group ownership is uncertain after timeout")
        os.killpg(group_id, signal.SIGKILL)
        process.wait(timeout=10)
    deadline = time.monotonic() + 2.0
    while True:
        remaining = _process_group_members(group_id)
        if remaining == []:
            return
        if remaining is None or time.monotonic() >= deadline:
            _preserve_native_root(f"runner process group {group_id} still has processes: {remaining!r}")
            raise RuntimeError(f"native Journey process group {group_id} did not fully exit")
        time.sleep(0.1)


def _handle_native_signal(signum: int, _frame) -> None:
    process = _ACTIVE_RUNNER
    if process is not None:
        try:
            terminate_owned_runner(process, signum)
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
            _preserve_native_root(f"runner teardown failed after signal {signum}: {error}")
            print(f"Native Journey runner teardown failed: {error}", file=sys.stderr, flush=True)
    raise SystemExit(128 + signum)


def runner_environment(plan: dict, runner: dict, base: dict[str, str], report_root: Path) -> dict[str, str]:
    selector = runner["selector"]
    result = dict(base)
    result.update({
        "KB_JOURNEY_RUNNER_SELECTOR": selector,
        "KB_JOURNEY_FRONT_DOOR": runner["front_door"],
        "KB_JOURNEY_SCENARIO": runner["scenario"],
        "KB_JOURNEY_VARIANT": runner["variant"],
        "KB_JOURNEY_CASES": ",".join(plan["selection"]),
        "KB_JOURNEY_SELECTED_STEPS": ",".join(plan["steps"]),
        "KB_JOURNEY_PREREQUISITE_STEPS": json.dumps(plan["prerequisiteSteps"], separators=(",", ":")),
        "KB_JOURNEY_PREREQUISITE_FLOWS": json.dumps(plan["prerequisiteFlows"], separators=(",", ":")),
        "KB_JOURNEY_SELECTED_OWNING_STEPS": json.dumps(plan["selectedOwningSteps"], separators=(",", ":")),
        "KB_JOURNEY_SELECTED_CAPABILITIES": ",".join(plan["capabilities"]),
        "KB_JOURNEY_SELECTED_COMPLETION_OWNERS": json.dumps(
            plan["selectedOwningStepsByRunner"].get(selector, {}), separators=(",", ":")),
    })
    result.pop("KB_JOURNEY_SERVICE_PROFILE", None)
    if runner["service_profile"]:
        result["KB_JOURNEY_SERVICE_PROFILE"] = runner["service_profile"]
    runner_report = report_root / selector.replace(":", "-")
    runner_report.mkdir(parents=True, exist_ok=True)
    result["KB_JOURNEY_SUMMARY"] = str(runner_report / "journey-summary.md")
    result["KB_JOURNEY_INVOCATIONS"] = str(runner_report)
    return result


def selected_native_runners(plan: dict) -> list[dict]:
    selectors = plan.get("runners")
    if not isinstance(selectors, list) or not selectors:
        raise ValueError("native Journey selection has no registered runner owners")
    runners = []
    for selector in selectors:
        runner = RUNNERS.get(selector)
        if runner is None:
            raise ValueError(f"native Journey selection names an unknown runner {selector!r}")
        if runner.mode != "local":
            raise ValueError(f"native local Journey cannot run {selector}: runner mode is {runner.mode}")
        runner_owners_by_selector = plan.get("selectedOwningStepsByRunner")
        runner_owners = (runner_owners_by_selector.get(selector)
                         if isinstance(runner_owners_by_selector, dict) else None)
        if not isinstance(runner_owners, dict) or not runner_owners:
            raise ValueError(f"native Journey selection has no owning steps for runner {selector!r}")
        lane = lane_for_runner(selector)
        if lane:
            raise ValueError(f"native local Journey does not provide the {lane!r} lane required by {selector}")
        runners.append(runner_payload(runner))
    return runners


def promote_runner_reports(source: Path, destination: Path, selector: str, run_id: str,
                           runner_exit_code: int) -> list[Path]:
    """Publish selector-scoped reports where the existing release evidence gate reads them."""
    destination.mkdir(parents=True, exist_ok=True)
    slug = selector.replace(":", "-")
    promoted = []
    for path in sorted((*source.glob("service-*.json"), *source.glob("installer-case-*.json"))):
        target = destination / f"{path.stem}-native-macos-{slug}-{run_id}{path.suffix}"
        value = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(value, dict):
            raise ValueError(f"native Journey report must be an object: {path}")
        value["nativeExecution"] = {
            "runId": run_id, "runnerSelector": selector, "exitCode": runner_exit_code,
        }
        target.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        promoted.append(target)
    return promoted


def run_selection(plan: dict, *, root: Path, report_root: Path, environment: dict[str, str] | None = None) -> int:
    global _ACTIVE_RUNNER
    base = dict(os.environ if environment is None else environment)
    run_id = base.get("KB_JOURNEY_NATIVE_RUN_ID", "native-run")
    evidence_root = Path(base["KB_JOURNEY_NATIVE_REPORT_OUTPUT_ROOT"]) \
        if base.get("KB_JOURNEY_NATIVE_REPORT_OUTPUT_ROOT") else None
    status = 0
    run_records = []
    entrypoint = root / "e2e" / "journey" / "entrypoint.py"
    for runner in selected_native_runners(plan):
        env = runner_environment(plan, runner, base, report_root)
        print(f"==> native Journey {runner['selector']} ({runner['front_door']}/{runner['scenario']}/{runner['variant']})",
              flush=True)
        process = subprocess.Popen([sys.executable, str(entrypoint)], cwd=root, env=env,
                                   start_new_session=True)
        _ACTIVE_RUNNER = process
        try:
            return_code = process.wait()
        finally:
            _ACTIVE_RUNNER = None
        promoted = []
        if evidence_root is not None:
            promoted = promote_runner_reports(Path(env["KB_JOURNEY_INVOCATIONS"]), evidence_root,
                                              runner["selector"], run_id, return_code)
            if not promoted:
                print(f"Native Journey produced no machine-readable reports for {runner['selector']}.",
                      file=sys.stderr)
                status = 1
        if return_code != 0:
            status = 1
        run_records.append({
            "runnerSelector": runner["selector"], "exitCode": return_code,
            "reports": [{"path": path.relative_to(evidence_root).as_posix(),
                         "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}
                        for path in promoted],
        })
    execution_path = report_root / "native-execution.json"
    execution_path.write_text(json.dumps({
        "schema": "kb.journey-native-execution/v1",
        "runId": run_id,
        "status": "PASS" if status == 0 else "FAIL",
        "sourceCommit": base.get("KB_JOURNEY_EXPECTED_SOURCE_COMMIT", ""),
        "sourceTree": base.get("KB_JOURNEY_EXPECTED_SOURCE_TREE", ""),
        "releaseIndexSha256": base.get("KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256", ""),
        "releaseDigest": base.get("KB_JOURNEY_EXPECTED_RELEASE_DIGEST", ""),
        "inventorySha256": base.get("KB_JOURNEY_EXPECTED_INVENTORY_SHA256", ""),
        "runners": run_records,
    }, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return status


def main() -> int:
    if len(sys.argv) != 3:
        raise ValueError("usage: native_launcher.py <selection.json> <report-root>")
    root = Path(__file__).resolve().parents[2]
    plan = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(signum, _handle_native_signal)
    return run_selection(plan, root=root, report_root=Path(sys.argv[2]).resolve())


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(f"Native Journey launcher failed closed: {error}", file=sys.stderr)
        raise SystemExit(2)
