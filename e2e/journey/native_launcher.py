#!/usr/bin/env python3
"""Dispatch the registered Journey runners in a native, isolated process lane."""
from __future__ import annotations

import json
import hashlib
import os
from pathlib import Path
import signal
import shutil
import sys
import time

from dispatch_registry import RUNNERS, lane_for_runner, runner_payload
from invocations import BackgroundCommand, CommandTimeout, run_harness_command, start_background_command


_ACTIVE_RUNNER: BackgroundCommand | None = None
_PENDING_SIGNAL: int | None = None


def _process_group_members(group_id: int) -> list[str] | None:
    result = run_harness_command(["ps", "-axo", "pid=,pgid=,sess=,command="], timeout=5)
    if result.returncode != 0:
        return None
    members = []
    for line in result.stdout.splitlines():
        fields = line.strip().split(None, 3)
        if len(fields) == 4 and fields[1].isdigit() and int(fields[1]) == group_id:
            if not fields[2].isdigit() or int(fields[2]) != group_id:
                return None
            members.append(fields[0])
    return members


def _preserve_native_root(reason: str) -> None:
    native_root = os.environ.get("KB_JOURNEY_NATIVE_ROOT")
    if native_root:
        marker = Path(native_root) / ".native-runner-processes-remain"
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.write_text(reason + "\n", encoding="utf-8")


def terminate_owned_runner(process: BackgroundCommand, signum: int, *, timeout: float = 75.0) -> None:
    """Stop the isolated runner process group created with start_new_session."""
    if process.poll() is not None:
        members = _process_group_members(process.pid)
        if members == []:
            process.wait()
            return
        _preserve_native_root(f"reaped runner leader {process.pid} has unverified remaining group members: {members!r}")
        raise RuntimeError("refusing to signal process group after its runner leader was reaped")
    process.signal_owned_group(signum)
    try:
        process.wait(timeout=timeout)
    except CommandTimeout:
        if process.poll() is not None:
            members = _process_group_members(process.pid)
            _preserve_native_root(f"runner leader {process.pid} exited but output did not drain; group {members!r}")
            raise RuntimeError("runner leader exited before its output stream drained")
        process.signal_owned_group(signal.SIGKILL)
        process.wait(timeout=10)
    deadline = time.monotonic() + 2.0
    while True:
        remaining = _process_group_members(process.pid)
        if remaining == []:
            return
        if remaining is None or time.monotonic() >= deadline:
            _preserve_native_root(f"runner process group {process.pid} still has processes: {remaining!r}")
            raise RuntimeError(f"native Journey process group {process.pid} did not fully exit")
        time.sleep(0.1)


def _handle_native_signal(signum: int, _frame) -> None:
    # Signal handlers may interrupt Popen operations. Only record intent here;
    # the main loop owns all poll, wait, ownership checks, and signaling.
    global _PENDING_SIGNAL
    _PENDING_SIGNAL = signum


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
        "KB_JOURNEY_SELECTED_OWNING_SOURCES": json.dumps(
            plan.get("selectedOwningSourcesByRunner", {}).get(selector, {}), separators=(",", ":")),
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
    global _ACTIVE_RUNNER, _PENDING_SIGNAL
    _PENDING_SIGNAL = None
    base = dict(os.environ if environment is None else environment)
    run_id = base.get("KB_JOURNEY_NATIVE_RUN_ID", "native-run")
    derived_identity = None
    original_index = root / ".journey/release/journey-candidate/release-index.json"
    if base.get("KB_JOURNEY_NATIVE_ROOT") and base.get("KB_JOURNEY_REGISTRY"):
        # Candidate provenance remains the builder index. Native installs use a
        # run-owned reseal because their registry has a different origin.
        from installer_case_steps import _native_source_aligned_test_index
        fixture_env = dict(base)
        fixture_env.setdefault("HOME", str(Path(base["KB_JOURNEY_NATIVE_ROOT"]) / "home"))
        fixture_env["KB_JOURNEY_INVOCATIONS"] = str(report_root)
        derived, derived_identity = _native_source_aligned_test_index(
            original_index=original_index, registry_url=base["KB_JOURNEY_REGISTRY"], env=fixture_env)
        retained = report_root / "source-aligned-release-index.json"
        retained.write_bytes(derived.read_bytes())
        retained_identity = dict(derived_identity)
        retained_identity["derivedTestIndex"] = {
            **derived_identity["derivedTestIndex"], "path": "source-aligned-release-index.json",
        }
        identity_path = report_root / "source-aligned-index-identity.json"
        identity_path.write_text(json.dumps(retained_identity, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        base["KB_JOURNEY_NATIVE_DERIVED_INDEX"] = str(retained)
        base["KB_JOURNEY_NATIVE_DERIVED_INDEX_SHA256"] = retained_identity["derivedTestIndex"]["sha256"]
        base["KB_JOURNEY_NATIVE_DERIVED_RELEASE_DIGEST"] = retained_identity["derivedTestIndex"]["releaseDigest"]
        base["KB_JOURNEY_NATIVE_SOURCE_ALIGNED_IDENTITY"] = str(identity_path)
    evidence_root = Path(base["KB_JOURNEY_NATIVE_REPORT_OUTPUT_ROOT"]) \
        if base.get("KB_JOURNEY_NATIVE_REPORT_OUTPUT_ROOT") else None
    status = 0
    run_records = []
    entrypoint = root / "e2e" / "journey" / "entrypoint.py"
    for runner in selected_native_runners(plan):
        if _PENDING_SIGNAL is not None:
            return 128 + _PENDING_SIGNAL
        env = runner_environment(plan, runner, base, report_root)
        if derived_identity is not None:
            env["KB_JOURNEY_NATIVE_DERIVED_INDEX"] = base["KB_JOURNEY_NATIVE_DERIVED_INDEX"]
            env["KB_JOURNEY_NATIVE_DERIVED_INDEX_SHA256"] = base["KB_JOURNEY_NATIVE_DERIVED_INDEX_SHA256"]
            env["KB_JOURNEY_NATIVE_DERIVED_RELEASE_DIGEST"] = base["KB_JOURNEY_NATIVE_DERIVED_RELEASE_DIGEST"]
            env["KB_JOURNEY_NATIVE_SOURCE_ALIGNED_IDENTITY"] = base["KB_JOURNEY_NATIVE_SOURCE_ALIGNED_IDENTITY"]
        print(f"==> native Journey {runner['selector']} ({runner['front_door']}/{runner['scenario']}/{runner['variant']})",
              flush=True)
        process = start_background_command(
            [sys.executable, str(entrypoint)], cwd=root, env=env, start_new_session=True,
            on_output_line=lambda line: print(line, end="", flush=True),
        )
        _ACTIVE_RUNNER = process
        try:
            while process.poll() is None and _PENDING_SIGNAL is None:
                time.sleep(0.1)
            requested_signal = _PENDING_SIGNAL
            if requested_signal is not None and process.poll() is None:
                terminate_owned_runner(process, requested_signal)
                return_code = process.returncode
                if return_code is None:
                    raise RuntimeError("native runner teardown did not reap its leader")
                status = 1
            else:
                return_code = process.wait()
        except CommandTimeout as error:
            members = _process_group_members(process.pid)
            _preserve_native_root(f"runner leader {process.pid} exited before output drained; group {members!r}")
            raise RuntimeError(f"native runner output did not drain after leader exit: {members!r}") from error
        except (OSError, RuntimeError) as error:
            _preserve_native_root(f"runner teardown failed: {error}")
            raise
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
    if _PENDING_SIGNAL is not None:
        status = 1
    execution_path = report_root / "native-execution.json"
    execution_path.write_text(json.dumps({
        "schema": "kb.journey-native-execution/v1",
        "runId": run_id,
        "status": "PASS" if status == 0 else "FAIL",
        "sourceCommit": base.get("KB_JOURNEY_EXPECTED_SOURCE_COMMIT", ""),
        "sourceTree": base.get("KB_JOURNEY_EXPECTED_SOURCE_TREE", ""),
        "releaseIndexSha256": base.get("KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256", ""),
        "releaseDigest": base.get("KB_JOURNEY_EXPECTED_RELEASE_DIGEST", ""),
        "sourceAlignedIndex": {
            "identityPath": "source-aligned-index-identity.json",
            "indexPath": "source-aligned-release-index.json",
            "indexSha256": base.get("KB_JOURNEY_NATIVE_DERIVED_INDEX_SHA256", ""),
            "releaseDigest": base.get("KB_JOURNEY_NATIVE_DERIVED_RELEASE_DIGEST", ""),
            "registryUrl": base.get("KB_JOURNEY_REGISTRY", ""),
            "originalIndexSha256": base.get("KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256", ""),
        } if derived_identity is not None else None,
        "inventorySha256": base.get("KB_JOURNEY_EXPECTED_INVENTORY_SHA256", ""),
        "runners": run_records,
    }, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    if _PENDING_SIGNAL is not None:
        return 128 + _PENDING_SIGNAL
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
