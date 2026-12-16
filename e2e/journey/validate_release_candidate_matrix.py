#!/usr/bin/env python3
"""Fail closed unless release-local Journey claims use one candidate on Linux and macOS."""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any

from journey_evidence import release_candidate_matrix_problems
from scoreboard import load_cases
from candidate_provenance import INDEX_RELATIVE, verify_manifest
from dispatch_registry import RUNNERS


def required_release_claims(catalog: Path) -> list[str]:
    claims = {
        claim
        for case in load_cases(catalog)
        if case["status"] == "active" and case["release"] and "local" in case["modes"]
        for claim in case["claims"]
    }
    return sorted(claims)


def load_reports(report_dir: Path) -> tuple[list[dict], list[str]]:
    reports = []
    problems = []
    # Artifact downloads retain one directory per Journey selector. Walk those
    # scopes so same-basename reports from separate runners are all inspected.
    paths = sorted({*report_dir.rglob("service-*.json"), *report_dir.rglob("installer-case-*.json")})
    for path in paths:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as error:
            problems.append(f"could not read Journey report {path}: {error}")
            continue
        if not isinstance(value, dict):
            problems.append(f"Journey report {path} must contain a JSON object")
            continue
        reports.append(value)
    if not reports:
        problems.append(f"no Journey reports found in {report_dir}")
    return reports, problems


def native_execution_problems(report_dir: Path, candidate: dict[str, Any]) -> list[str]:
    problems = []
    execution_paths = sorted(report_dir.rglob("native-execution.json"))
    if not execution_paths:
        return ["native macOS Journey execution manifest is missing"]
    referenced_reports: set[Path] = set()
    for path in execution_paths:
        # Native manifests and promoted reports share an uploaded artifact
        # root, which may be nested below the matrix download directory.
        native_dir = next((parent for parent in path.parents
                           if parent.name == "macos" and parent.parent.name == "native"), None)
        if native_dir is None or not native_dir.parent.parent.is_relative_to(report_dir):
            problems.append(f"native execution manifest {path} has an unexpected artifact layout")
            continue
        artifact_root = native_dir.parent.parent
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as error:
            problems.append(f"native execution manifest {path} is unreadable: {error}")
            continue
        if not isinstance(value, dict) or value.get("schema") != "kb.journey-native-execution/v1":
            problems.append(f"native execution manifest {path} has an unsupported schema")
            continue
        if value.get("status") != "PASS":
            problems.append(f"native execution manifest {path} did not complete with PASS")
        for field in ("sourceCommit", "sourceTree", "releaseIndexSha256", "releaseDigest", "inventorySha256"):
            if value.get(field) != candidate.get(field):
                problems.append(f"native execution manifest {path} has mismatched candidate {field}")
        run_id = value.get("runId")
        runners = value.get("runners")
        if not isinstance(run_id, str) or not run_id or not isinstance(runners, list) or not runners:
            problems.append(f"native execution manifest {path} has no runner result records")
            continue
        for runner in runners:
            if not isinstance(runner, dict) or not isinstance(runner.get("runnerSelector"), str):
                problems.append(f"native execution manifest {path} has a malformed runner record")
                continue
            selector = runner["runnerSelector"]
            declaration = RUNNERS.get(selector)
            if declaration is None or declaration.mode != "local":
                problems.append(f"native execution manifest names an unknown or non-local runner {selector}")
            if type(runner.get("exitCode")) is not int or runner.get("exitCode") != 0:
                problems.append(f"native runner {selector} exited {runner.get('exitCode')!r}")
            reports = runner.get("reports")
            if not isinstance(reports, list) or not reports:
                problems.append(f"native runner {selector} has no promoted report evidence")
                continue
            for record in reports:
                if (not isinstance(record, dict) or not isinstance(record.get("path"), str)
                        or not isinstance(record.get("sha256"), str)):
                    problems.append(f"native runner {selector} has malformed report provenance")
                    continue
                relative = Path(record["path"])
                if relative.is_absolute() or ".." in relative.parts:
                    problems.append(f"native runner {selector} report path is unsafe")
                    continue
                report_path = artifact_root / relative
                if not report_path.resolve().is_relative_to(artifact_root.resolve()):
                    problems.append(f"native runner {selector} report path is unsafe")
                    continue
                try:
                    raw = report_path.read_bytes()
                    report = json.loads(raw)
                except (OSError, UnicodeError, json.JSONDecodeError) as error:
                    problems.append(f"native runner {selector} report {relative} is unreadable: {error}")
                    continue
                digest = hashlib.sha256(raw).hexdigest()
                if digest != record["sha256"]:
                    problems.append(f"native runner {selector} report digest mismatch: {relative}")
                marker = report.get("nativeExecution") if isinstance(report, dict) else None
                if (not isinstance(marker, dict) or marker.get("runId") != run_id
                        or marker.get("runnerSelector") != selector or marker.get("exitCode") != 0):
                    problems.append(f"native runner {selector} report is not bound to its successful execution")
                referenced_reports.add(report_path)
    promoted = {path
                for path in report_dir.rglob("*-native-macos-*.json")}
    if not promoted:
        problems.append("native macOS promoted reports are missing")
    elif promoted != referenced_reports:
        problems.append("native execution manifest report inventory does not match promoted macOS reports")
    return problems


def validate(*, report_dir: Path, catalog: Path, release_index: Path,
             source_commit: str, source_tree: str, candidate_root: Path) -> list[str]:
    try:
        candidate = verify_manifest(candidate_root, expected_commit=source_commit,
                                    expected_tree=source_tree)
    except (OSError, UnicodeError, json.JSONDecodeError, ValueError) as error:
        return [f"builder candidate artifact could not be verified: {error}"]
    if release_index.resolve() != (candidate_root / INDEX_RELATIVE).resolve():
        return ["matrix release index path is not the index in the verified candidate artifact"]
    try:
        index_bytes = release_index.read_bytes()
    except OSError as error:
        return [f"release index is unavailable: {error}"]
    digest = hashlib.sha256(index_bytes).hexdigest()
    claims = required_release_claims(catalog)
    reports, problems = load_reports(report_dir)
    problems.extend(release_candidate_matrix_problems(
        reports,
        required_claims=claims,
        expected_source_commit=source_commit,
        expected_release_index_sha256=digest,
        expected_source_tree=source_tree,
        expected_release_digest=candidate["releaseDigest"],
        expected_inventory_sha256=candidate["inventorySha256"],
    ))
    problems.extend(native_execution_problems(report_dir, candidate))
    return sorted(set(problems))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reports", type=Path, required=True)
    parser.add_argument("--catalog", type=Path, required=True)
    parser.add_argument("--release-index", type=Path, required=True)
    parser.add_argument("--candidate-root", type=Path, required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--source-tree", required=True)
    args = parser.parse_args(argv)
    problems = validate(
        report_dir=args.reports,
        catalog=args.catalog,
        release_index=args.release_index,
        source_commit=args.source_commit,
        source_tree=args.source_tree,
        candidate_root=args.candidate_root,
    )
    if problems:
        for problem in problems:
            print(f"FAIL: {problem}", file=sys.stderr)
        return 1
    print("Release candidate Journey evidence matches on Linux and macOS.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
