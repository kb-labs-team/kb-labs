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
from select_from_cases import coverage_results, selection_from_coverage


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
    # download-artifact preserves one top-level directory per uploaded artifact.
    # Reports are promoted at that artifact's root; nested native run output is
    # diagnostic material and must not be accepted as matrix evidence.
    paths = sorted({path for scope in artifact_scopes(report_dir)
                    for pattern in ("service-*.json", "installer-case-*.json")
                    for path in scope.glob(pattern)})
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


def artifact_scopes(report_dir: Path) -> list[Path]:
    """Return unpacked artifact roots, or report_dir for direct local inputs."""
    scopes = sorted(path for path in report_dir.iterdir() if path.is_dir()) if report_dir.is_dir() else []
    named_scopes = [path for path in scopes if path.name.startswith("service-journey-results-")]
    if named_scopes:
        return named_scopes
    return [report_dir]


def native_execution_problems(report_dir: Path, candidate: dict[str, Any],
                              original_index: Path | None = None) -> list[str]:
    problems = []
    scopes = artifact_scopes(report_dir)
    execution_paths = [(scope, path) for scope in scopes
                       for path in sorted(scope.glob("native/macos/**/native-execution.json"))]
    # Direct local layouts are useful for unit tests and local validation, but
    # still require manifests under the native artifact subtree.
    if not execution_paths:
        return ["native macOS Journey execution manifest is missing"]
    referenced_reports: set[str] = set()
    for scope, path in execution_paths:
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
        aligned = value.get("sourceAlignedIndex")
        if aligned is not None:
            try:
                from native_source_aligned_index import validate_source_aligned_index_pair
                if original_index is None or not isinstance(aligned, dict):
                    raise ValueError("original candidate index is unavailable")
                index_rel, identity_rel = aligned.get("indexPath"), aligned.get("identityPath")
                if not isinstance(index_rel, str) or not isinstance(identity_rel, str):
                    raise ValueError("derived index evidence paths are malformed")
                for rel in (Path(index_rel), Path(identity_rel)):
                    if rel.is_absolute() or ".." in rel.parts:
                        raise ValueError("derived index evidence path is unsafe")
                derived_path, identity_path = path.parent / index_rel, path.parent / identity_rel
                derived_bytes = derived_path.read_bytes()
                identity = json.loads(identity_path.read_text(encoding="utf-8"))
                derived_index = json.loads(derived_bytes)
                original_bytes = original_index.read_bytes()
                original_value = json.loads(original_bytes)
                validate_source_aligned_index_pair(original_value, derived_index, aligned["registryUrl"])
                if (hashlib.sha256(derived_bytes).hexdigest() != aligned.get("indexSha256")
                        or hashlib.sha256(original_bytes).hexdigest() != aligned.get("originalIndexSha256")
                        or identity.get("originalCandidate", {}).get("sha256") != aligned.get("originalIndexSha256")
                        or identity.get("derivedTestIndex", {}).get("sha256") != aligned.get("indexSha256")
                        or identity.get("derivedTestIndex", {}).get("marketplaceSourceUrl") != aligned.get("registryUrl")
                        or identity.get("originalCandidate", {}).get("releaseDigest") != candidate.get("releaseDigest")
                        or identity.get("derivedTestIndex", {}).get("releaseDigest") != aligned.get("releaseDigest")):
                    raise ValueError("derived index identity does not match the verified candidate")
            except (OSError, UnicodeError, json.JSONDecodeError, KeyError, TypeError, ValueError) as error:
                problems.append(f"native source-aligned index evidence is invalid: {error}")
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
                report_path = scope / relative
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
                if isinstance(aligned, dict) and isinstance(report, dict):
                    case_run = report.get("case_run", {})
                    report_aligned = case_run.get("sourceAlignedIndex") if isinstance(case_run, dict) else None
                    if (not isinstance(report_aligned, dict)
                            or report_aligned.get("indexSha256") != aligned.get("indexSha256")
                            or report_aligned.get("releaseDigest") != aligned.get("releaseDigest")):
                        problems.append(f"native runner {selector} report is not bound to the derived index")
                referenced_reports.add((scope.name, relative.as_posix()))
    promoted = {(scope.name, path.relative_to(scope).as_posix())
                for scope in scopes for path in scope.glob("*-native-macos-*.json")}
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
    try:
        resolved = selection_from_coverage(coverage_results(Path.cwd()), ",".join(claims), mode="local")
        required_owner_sources = resolved.get("selectedOwningSourcesByRunner")
        if not isinstance(required_owner_sources, dict) or not required_owner_sources:
            raise ValueError("resolver returned no local owner source map")
        resolved_claims = {claim for owner_map in required_owner_sources.values()
                           for claim_map in owner_map.values() for claim in claim_map}
        unresolved = sorted(set(claims) - resolved_claims)
        if unresolved:
            raise ValueError("required claims have no source-bound local owner: " + ", ".join(unresolved))
    except (OSError, RuntimeError, ValueError, KeyError) as error:
        return [f"verified checkout could not resolve the required local owner plan: {error}"]
    reports, problems = load_reports(report_dir)
    problems.extend(release_candidate_matrix_problems(
        reports,
        required_claims=claims,
        required_owner_sources=required_owner_sources,
        expected_source_commit=source_commit,
        expected_release_index_sha256=digest,
        expected_source_tree=source_tree,
        expected_release_digest=candidate["releaseDigest"],
        expected_inventory_sha256=candidate["inventorySha256"],
    ))
    problems.extend(native_execution_problems(report_dir, candidate, release_index))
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
