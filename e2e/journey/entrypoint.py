#!/usr/bin/env python3
"""Run the journey while recording a result if Python startup itself fails."""
from __future__ import annotations
from journey_values import journey_value

import json
import os
import platform
import runpy
import shlex
import signal
import sys
import traceback
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from collections.abc import Mapping

from platform_state_dump import dump_platform_state, failure_dump_environment
from dispatch_registry import RUNNERS, runner_installs_platform
from scoreboard import write_scoreboards
from journey_resources import case_catalog_root, journey_module
from invocations import print_report_text, write_report_json, write_report_text
from journey_selection import JourneySelection, JourneySelectionError, read_journey_selection, use_journey_selection
import redaction
from journey_evidence import bind_release_candidate_to_report, fetch_verified_release_candidate_identity


class RunnerSignalTermination(RuntimeError):
    def __init__(self, signum: int):
        self.signum = signum
        super().__init__(f"received {signal.Signals(signum).name}")


RUNNER_INSTALLED_RECEIPT_DIGEST: str | None = None


@contextmanager
def _runner_signal_handlers():
    previous = {}

    def terminate(signum, _frame):
        raise RunnerSignalTermination(signum)

    try:
        for name in ("SIGTERM", "SIGINT", "SIGHUP"):
            signum = getattr(signal, name, None)
            if signum is not None:
                previous[signum] = signal.signal(signum, terminate)
        yield
    finally:
        for signum, handler in previous.items():
            signal.signal(signum, handler)


def _failure_message(error: BaseException) -> str:
    if isinstance(error, SystemExit):
        code = error.code
        return f"SystemExit: {code!r}"
    return f"{error.__class__.__name__}: {error}"


def _runner_report_environment(namespace: dict | None) -> dict[str, str]:
    """Keep the primary HOME while exposing all runner secrets to report redaction."""
    fallback = namespace.get("BASE_ENV") if namespace else None
    if not isinstance(fallback, Mapping):
        fallback = os.environ
    active = namespace.get("ACTIVE_MAIN_ENV") if namespace else None
    last = namespace.get("LAST_COMMAND_ENV") if namespace else None
    preferred = failure_dump_environment(
        active if isinstance(active, Mapping) else None,
        last if isinstance(last, Mapping) else None,
        fallback,
    )
    result = dict(preferred)
    retained = namespace.get("_JOURNEY_REDACTION_SECRET_VALUES", []) if namespace else []
    secrets = set(value for value in retained if isinstance(value, str)) if isinstance(retained, list) else set()
    for source in (os.environ, fallback, active, last):
        if not isinstance(source, Mapping):
            continue
        for key, value in source.items():
            if isinstance(key, str) and isinstance(value, str) and redaction.is_secret_key(key):
                secrets.add(value)
    if namespace is not None:
        namespace["_JOURNEY_REDACTION_SECRET_VALUES"] = sorted(secrets)
    for secret_index, value in enumerate(sorted(secrets)):
        result[f"journey_redaction_secret_{secret_index}"] = value
    return result


def write_case_scoreboards(summary_path: str | Path) -> None:
    report_dir = Path(summary_path).parent
    write_scoreboards(report_dir, case_catalog_root())


def _report_file_state(report_dir: Path) -> dict[Path, tuple[int, int]]:
    state = {}
    for path in (*report_dir.glob("service-*.json"), *report_dir.glob("installer-case-*.json")):
        try:
            stat = path.stat()
        except OSError:
            continue
        state[path] = (stat.st_mtime_ns, stat.st_size)
    return state


def _bind_release_candidate_reports(report_dir: Path, before: Mapping[Path, tuple[int, int]],
                                    identity: Mapping[str, str], *, runner_exit_code: int,
                                    runner_selector: str, installed_release_digest: str | None) -> None:
    """Bind only report files changed by this runner invocation."""
    for path, state in _report_file_state(report_dir).items():
        if before.get(path) == state:
            continue
        try:
            report = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            continue
        case_run = report.get("case_run") if isinstance(report, dict) else None
        if not isinstance(case_run, Mapping) or case_run.get("mode") != "local":
            continue
        report_selector = case_run.get("runnerSelector")
        if not isinstance(report_selector, str):
            raise ValueError(f"Journey report {path.name} has no registered runner identity")
        requires_installed_receipt = runner_installs_platform(report_selector)
        existing_digest = case_run.get("installedReleaseDigest")
        if (installed_release_digest is None and requires_installed_receipt):
            raise ValueError("Journey runner did not snapshot the installed receipt digest before teardown")
        if existing_digest is not None and existing_digest != installed_release_digest:
            raise ValueError(f"Journey report {path.name} receipt digest does not match installed platform")
        if installed_release_digest is not None:
            report["case_run"] = {**case_run, "installedReleaseDigest": installed_release_digest}
            derived_digest = os.environ.get("KB_JOURNEY_NATIVE_DERIVED_RELEASE_DIGEST")
            derived_sha = os.environ.get("KB_JOURNEY_NATIVE_DERIVED_INDEX_SHA256")
            if derived_digest and derived_sha:
                report["case_run"]["sourceAlignedIndex"] = {
                    "releaseDigest": derived_digest.casefold(),
                    "indexSha256": derived_sha.casefold(),
                    "registryUrl": os.environ.get("KB_JOURNEY_REGISTRY", ""),
                }
                original_digest = identity.get("releaseDigest")
                if isinstance(original_digest, str):
                    report["case_run"]["candidateId"] = f"sha256:{original_digest.casefold()}"
        bound = bind_release_candidate_to_report(
            report, identity, os_name=platform.system(),
            require_installed_receipt=requires_installed_receipt)
        bound["execution"] = {"runnerSelector": runner_selector, "exitCode": runner_exit_code}
        write_report_json(path, bound, env=os.environ)


def record_runner_failure(summary_path: str | Path, mode: str, error: BaseException, phase: str,
                          selection: JourneySelection | None = None,
                          env: dict[str, str] | None = None) -> None:
    name = "journey selection metadata" if phase == "selection" else "runner startup" if phase == "startup" else "runner crash"
    step = {
        "name": name,
        "capability": "journey.runner",
        "mode": mode,
        "status": "FAIL",
        "duration_seconds": 0.0,
        "message": _failure_message(error),
    }
    target = Path(summary_path).with_name(f"service-{mode}.json")
    try:
        result = json.loads(target.read_text())
        if not isinstance(result, dict) or not isinstance(result.get("steps"), list):
            raise ValueError("existing journey result has an invalid shape")
    except (OSError, json.JSONDecodeError, ValueError):
        result = {
            "schema": "kb.service-journey/v1",
            "run_id": f"runner-{mode}",
            "started_at": datetime.now(timezone.utc).isoformat(),
            "duration_seconds": 0.0,
            "status": "FAIL",
            "first_failure": step,
            "steps": [],
        }
    result["steps"].append(step)
    result["status"] = "FAIL"
    result["first_failure"] = result.get("first_failure") or step
    if selection and selection.requested:
        case_run = result.get("case_run")
        if not isinstance(case_run, dict):
            case_run = {
                "schema": "kb.qa-case-run/v2",
                "runId": result.get("run_id", f"runner-{mode}"),
                "mode": mode,
                "claims": [],
            }
        recorded_selection = case_run.get("selection", [])
        if not isinstance(recorded_selection, list) or any(not isinstance(item, str) for item in recorded_selection):
            recorded_selection = []
        case_run["selection"] = sorted(set(recorded_selection).union(selection.requested))
        case_run["selectedClaims"] = sorted(selection.claims)
        case_run["selectedOwningSteps"] = {
            name: sorted(claims) for name, claims in selection.owning_steps.items()
        }
        result["case_run"] = case_run
    write_report_json(target, result, env=env)


def _write_partial_journey_result(target: Path, journey, *, env: dict[str, str]) -> None:
    """Merge in-memory steps into an existing report instead of replacing prior evidence."""
    partial = redaction.redact_report_value(journey.result().__dict__, env=env)
    try:
        existing = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        write_report_json(target, partial, env=env)
        return
    if not isinstance(existing, dict) or not isinstance(existing.get("steps"), list):
        write_report_json(target, partial, env=env)
        return

    for step in partial.get("steps", []):
        if step not in existing["steps"]:
            existing["steps"].append(step)

    old_case_run = existing.get("case_run")
    new_case_run = partial.get("case_run")
    if isinstance(old_case_run, dict) and isinstance(new_case_run, dict):
        claims = {
            (item["claimId"], item.get("kind", "journey")): item
            for item in old_case_run.get("claims", [])
            if isinstance(item, dict) and isinstance(item.get("claimId"), str)
        }
        for item in new_case_run.get("claims", []):
            if isinstance(item, dict) and isinstance(item.get("claimId"), str):
                identity = (item["claimId"], item.get("kind", "journey"))
                current = claims.get(identity)
                if current is None or item.get("status") == "FAIL":
                    claims[identity] = item
        old_case_run["claims"] = [claims[key] for key in sorted(claims)]
        for key in ("selection", "selectedClaims"):
            old_case_run[key] = sorted(set(old_case_run.get(key, [])) | set(new_case_run.get(key, [])))
        owners = old_case_run.setdefault("selectedOwningSteps", {})
        for name, values in new_case_run.get("selectedOwningSteps", {}).items():
            owners[name] = sorted(set(owners.get(name, [])) | set(values))
    elif isinstance(new_case_run, dict):
        existing["case_run"] = new_case_run

    if existing.get("status") != "PASS" or partial.get("status") != "PASS":
        existing["status"] = "FAIL"
    existing["first_failure"] = existing.get("first_failure") or partial.get("first_failure")
    write_report_json(target, existing, env=env)


def _record_process_failure(summary_path: str | Path, mode: str, error: BaseException,
                            phase: str, namespace: dict | None = None,
                            selection: JourneySelection | None = None) -> None:
    report = Path(summary_path)
    report_env = _runner_report_environment(namespace)
    reason = _failure_message(error)
    diagnostic = report.with_name("journey-diagnostics.log")
    diagnostic_written = False
    try:
        trace = "".join(traceback.format_exception(type(error), error, error.__traceback__))
        write_report_text(diagnostic, f"\n== Journey {phase} failure ==\n{reason}\n{trace}\n",
                          env=report_env, append=True)
        diagnostic_written = True
    except BaseException as diagnostic_error:
        print_report_text(f"Journey failure diagnostics could not be written: {diagnostic_error}",
                          env=report_env,
                          stream=sys.stderr, flush=True)

    try:
        from service_steps import Journey

        journey = namespace.get("CASE_JOURNEY") if namespace is not None else None
        if isinstance(journey, Journey):
            _write_partial_journey_result(report.with_name(f"service-{mode}.json"), journey,
                                          env=report_env)
    except BaseException as partial_error:
        print_report_text(f"Journey partial results could not be written: {partial_error}",
                          env=report_env,
                          stream=sys.stderr, flush=True)

    try:
        record_runner_failure(summary_path, mode, error, phase, selection, env=report_env)
        write_case_scoreboards(summary_path)
    except BaseException as write_error:
        print_report_text(f"Journey runner {phase} failed; could not write result: {write_error}",
                          env=report_env,
                          stream=sys.stderr, flush=True)
    message = f"Journey runner crashed: {reason}" if phase == "crash" else f"Journey runner {phase} failed: {reason}"
    if diagnostic_written:
        message += f"\nNext: {shlex.join(['cat', str(diagnostic)])}"
    print_report_text(message, env=report_env, stream=sys.stdout, flush=True)


def run_runner(runner_path: str | Path, summary_path: str | Path, mode: str,
               selection: JourneySelection | None = None) -> int:
    global RUNNER_INSTALLED_RECEIPT_DIGEST
    RUNNER_INSTALLED_RECEIPT_DIGEST = None
    namespace = None
    phase = "startup"
    exit_code = 0
    try:
        with _runner_signal_handlers():
            namespace = runpy.run_path(str(runner_path), run_name="journey_runner_module")
            runner_main = namespace.get("main")
            if not callable(runner_main):
                raise RuntimeError("Journey runner does not define main()")
            # runpy returns a snapshot mapping; the function's globals are the live
            # namespace that receives assignments made while main() is running.
            namespace = runner_main.__globals__
            phase = "crash"
            exit_code = int(runner_main())
    except BaseException as error:
        if isinstance(error, SystemExit) and error.code in (None, 0):
            exit_code = 0
        else:
            try:
                report = Path(summary_path)
                environment = namespace.get("env") if namespace is not None else None
                report_env = _runner_report_environment(namespace)
                active_env = namespace.get("ACTIVE_MAIN_ENV") if namespace is not None else None
                last_env = namespace.get("LAST_COMMAND_ENV") if namespace is not None else None
                dump_env = failure_dump_environment(
                    active_env if isinstance(active_env, Mapping) else None,
                    last_env if isinstance(last_env, Mapping) else None,
                    environment if isinstance(environment, Mapping) else os.environ,
                )
                dump = namespace.get("STATE_DUMP_GUARD") if namespace is not None else None
                write_dump = dump.dump if dump is not None else dump_platform_state
                write_dump(
                    namespace.get("PLATFORM", Path.home() / "kb-platform") if namespace is not None
                    else Path.home() / "kb-platform",
                    report.parent, mode=mode,
                    front=journey_value("KB_JOURNEY_FRONT_DOOR", "agent"),
                    scenario=journey_value("KB_JOURNEY_SCENARIO", "commit"),
                    variant=journey_value("KB_JOURNEY_VARIANT", "default"),
                    first_failure=redaction.redact_text(_failure_message(error), report_env),
                    env=dump_env,
                    cwd=namespace.get("LAST_COMMAND_CWD") if namespace is not None else None,
                    admin_password="JourneyPassw0rd!" if mode == "secured" else "",
                )
            except BaseException as dump_error:
                print_report_text(f"Journey state dump failed: {dump_error.__class__.__name__}: {dump_error}",
                                  env=_runner_report_environment(namespace),
                                  stream=sys.stderr, flush=True)
            _record_process_failure(summary_path, mode, error, phase, namespace, selection)
            exit_code = 1
    finally:
        if namespace is not None:
            digest = namespace.get("CLEAN_INSTALL_RECEIPT_DIGEST")
            if isinstance(digest, str) and len(digest) == 64:
                RUNNER_INSTALLED_RECEIPT_DIGEST = digest.casefold()
        cleanup = namespace.get("cleanup") if namespace is not None else None
        if callable(cleanup):
            try:
                cleanup()
            except BaseException as cleanup_error:
                _record_process_failure(summary_path, mode, cleanup_error, "crash", namespace, selection)
                exit_code = 1
    return exit_code


def main() -> int:
    summary_path = journey_value("KB_JOURNEY_SUMMARY", "/summary/journey-summary.md")
    mode = "secured" if journey_value("KB_JOURNEY_VARIANT", "default").endswith("secured") else "local"
    selection = None
    try:
        selection = read_journey_selection(os.environ, strict=True)
        with use_journey_selection(selection):
            runner = RUNNERS.get(selection.runner_selector)
            if runner is None:
                raise ValueError(f"unknown registered journey runner {selection.runner_selector!r}")
            runner_path = journey_module("runner.py")
            mode = runner.mode
            identity = None
            report_dir = Path(summary_path).parent
            before = {}
            if journey_value("KB_JOURNEY_RELEASE_CANDIDATE_REQUIRED", "false").casefold() == "true":
                identity = fetch_verified_release_candidate_identity(
                    expected_source_commit=journey_value("KB_JOURNEY_EXPECTED_SOURCE_COMMIT", ""),
                    actual_source_commit=journey_value("KB_JOURNEY_GIT_REVISION", ""),
                    expected_release_index_sha256=journey_value("KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256", ""),
                    download_base_url=journey_value("KB_CREATE_DOWNLOAD_BASE_URL", ""),
                )
                identity.update({
                    "sourceTree": journey_value("KB_JOURNEY_EXPECTED_SOURCE_TREE", ""),
                    "releaseDigest": journey_value("KB_JOURNEY_EXPECTED_RELEASE_DIGEST", ""),
                    "inventorySha256": journey_value("KB_JOURNEY_EXPECTED_INVENTORY_SHA256", ""),
                })
                before = _report_file_state(report_dir)
            result = run_runner(runner_path, summary_path, mode, selection)
            if identity is not None:
                _bind_release_candidate_reports(
                    report_dir, before, identity, runner_exit_code=result,
                    runner_selector=selection.runner_selector,
                    installed_release_digest=RUNNER_INSTALLED_RECEIPT_DIGEST,
                )
            return result
    except BaseException as error:
        if isinstance(error, SystemExit) and error.code in (None, 0):
            return 0
        phase = "selection" if isinstance(error, JourneySelectionError) else "crash"
        _record_process_failure(summary_path, mode, error, phase, selection=selection)
        return 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:
        print_report_text(f"Journey runner failed: {error.__class__.__name__}: {error}",
                          stream=sys.stderr, flush=True)
        raise SystemExit(1)
