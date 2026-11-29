#!/usr/bin/env python3
"""Build a pinned Studio Journey plan from executable area claims only."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path, PurePosixPath

sys.path.insert(0, str(Path(__file__).resolve().parent / "journey"))
from select_from_cases import claim_step_ids_for_area, coverage_results, selection_from_coverage


OMISSION_REASON = "no executable Journey registration; external E2E source"


def sources_for_step(results: list[dict], area: str, step_id: str) -> list[str]:
    sources = set()
    for coverage in results:
        for case in coverage.get("cases", []):
            if case.get("status") != "active" or case.get("area") != area:
                continue
            for step in case.get("steps", []):
                if step.get("stepId") != step_id:
                    continue
                for claim in step.get("claims", []):
                    if claim.get("kind") not in {"journey", "e2e"}:
                        continue
                    source = claim.get("source")
                    if not isinstance(source, str) or not source:
                        raise ValueError(f"claim {step_id} has an invalid source path")
                    path = PurePosixPath(source)
                    if (path.is_absolute() or ".." in path.parts or "\\" in source
                            or path.as_posix() != source or len(path.parts) < 3
                            or path.parts[0] != "e2e"):
                        raise ValueError(f"claim {step_id} source path is not repository-relative E2E: {source!r}")
                    sources.add(source)
    return sorted(sources)


def is_external_e2e_only(sources: list[str]) -> bool:
    paths = [PurePosixPath(source) for source in sources]
    return bool(paths) and all(
        len(path.parts) >= 3 and path.parts[0] == "e2e"
        and path.parts[1] not in {"journey", "studio"}
        for path in paths
    )


def create_plan(results: list[dict], *, area: str, mode: str) -> dict:
    requested = claim_step_ids_for_area(results, area, mode)
    if not requested:
        raise ValueError(f"product area {area!r} has no claimed steps for {mode} mode")
    selected = []
    excluded = []
    for step_id in requested:
        try:
            resolution = selection_from_coverage(results, step_id, mode=mode, requested_runners="")
        except ValueError as error:
            message = str(error)
            expected_error = (
                f"selected claims have no executable registration for the requested mode: {step_id}. "
                f"Available registrations: {step_id} has no eligible runner variant; "
                "register the claim on its executable step"
            )
            if message != expected_error:
                raise
            sources = sources_for_step(results, area, step_id)
            if not is_external_e2e_only(sources):
                raise ValueError(
                    f"ownerless Studio claim {step_id} has a mixed or internal Journey source: "
                    + ", ".join(sources)
                ) from error
            excluded.append({"stepId": step_id, "sources": sources, "reason": OMISSION_REASON})
            continue
        if not isinstance(resolution, dict) or not resolution.get("runners") or not resolution.get("steps"):
            raise ValueError(f"Studio claim {step_id} resolved to an empty Journey plan")
        selected.append(step_id)
    if not selected:
        raise ValueError("Studio area has no executable Journey claims for the requested mode")
    plan = selection_from_coverage(results, ",".join(selected), mode=mode, requested_runners="")
    owner_map = plan.get("owners")
    if not isinstance(owner_map, dict) or set(owner_map) != set(plan.get("runners", [])):
        raise ValueError("aggregate Studio plan has no runner ownership map")
    runner_claims = set()
    for runner in plan.get("runners", []):
        claims = owner_map.get(runner)
        if (not isinstance(claims, list) or not claims
                or any(not isinstance(item, str) or not item for item in claims)):
            raise ValueError(f"aggregate Studio runner {runner!r} has an invalid ownership map")
        runner_claims.update(claims)
    named_owner_map = plan.get("selectedClaimOwners", {})
    if not isinstance(named_owner_map, dict):
        raise ValueError("aggregate Studio plan has an invalid named-owner projection")
    named_claims = set()
    for name, claims in named_owner_map.items():
        if (not isinstance(name, str) or not name or not isinstance(claims, list) or not claims
                or any(not isinstance(item, str) or not item for item in claims)):
            raise ValueError("aggregate Studio plan has an invalid named-owner projection")
        named_claims.update(claims)
    if (plan.get("selection") != sorted(selected) or plan.get("steps") != sorted(selected)
            or runner_claims != set(selected) or not plan.get("runners")
            or not named_claims.issubset(set(selected))):
        raise ValueError("aggregate Studio plan selection, steps, and runner ownership differ")
    plan["requestedClaims"] = sorted(requested)
    plan["selectedClaims"] = sorted(selected)
    plan["excludedClaims"] = sorted(excluded, key=lambda item: item["stepId"])
    plan["area"] = area
    plan["mode"] = mode
    return plan


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--area", default="studio")
    parser.add_argument("--mode", choices=("local", "secured"), required=True)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--claims", type=Path, required=True)
    args = parser.parse_args()
    plan = create_plan(coverage_results(), area=args.area, mode=args.mode)
    args.plan.parent.mkdir(parents=True, exist_ok=True)
    args.claims.parent.mkdir(parents=True, exist_ok=True)
    args.plan.write_text(json.dumps(plan, sort_keys=True, separators=(",", ":")) + "\n",
                         encoding="utf-8")
    args.claims.write_text(",".join(plan["selectedClaims"]) + "\n", encoding="utf-8")
    args.plan.chmod(0o600)
    args.claims.chmod(0o600)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2)
