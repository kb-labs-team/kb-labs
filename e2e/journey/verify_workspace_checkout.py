#!/usr/bin/env python3
"""Fail early when a Journey workspace is missing the producer's built outputs."""
from __future__ import annotations

from pathlib import Path
import sys

from workspace_steps import workspace_checkout_problem


def main() -> int:
    root = Path(__file__).resolve().parents[2]
    problem = workspace_checkout_problem(root)
    if problem:
        print(problem, file=sys.stderr)
        return 1
    print(f"Journey workspace build inputs are present: {root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
