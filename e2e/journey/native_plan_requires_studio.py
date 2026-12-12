"""Check whether a native Journey plan includes Studio owned steps."""
from __future__ import annotations

import json
from pathlib import Path
import sys


def plan_requires_studio(path: Path) -> bool:
    plan = json.loads(path.read_text(encoding="utf-8"))
    sources = plan.get("stepSources", [])
    return isinstance(sources, list) and any(
        isinstance(source, str) and source.startswith("e2e/studio/")
        for source in sources
    )


if __name__ == "__main__":
    raise SystemExit(0 if plan_requires_studio(Path(sys.argv[1])) else 1)
