"""Summarize every expected secured Journey, including jobs with no artifact."""
import json
import os
from pathlib import Path


def summarize(matrix, root):
    records = {}
    for path in root.rglob("installer-journey-job.json"):
        try:
            row = json.loads(path.read_text())
            records.setdefault(row["selector"], []).append((row, path.parent))
        except (OSError, ValueError, KeyError, TypeError):
            continue
    results = []
    for item in matrix:
        if item["mode"] != "secured":
            continue
        selector = item["selector"]
        matches = records.get(selector, [])
        status = "missing"
        if len(matches) == 1:
            row, directory = matches[0]
            reports = []
            for report in directory.rglob("service-*.json"):
                try:
                    value = json.loads(report.read_text())
                    if isinstance(value.get("case_run"), dict) and value["case_run"].get("mode") == "secured":
                        reports.append(value)
                except (OSError, ValueError, AttributeError):
                    continue
            status = row.get("status", "missing")
            if status == "success" and not reports:
                status = "missing-evidence"
        elif len(matches) > 1:
            status = "duplicate"
        results.append({"selector": selector, "status": status})
    return {"runners": results, "passed": all(r["status"] == "success" for r in results)}


if __name__ == "__main__":
    print(json.dumps(summarize(json.loads(os.environ["EXPECTED_MATRIX"]),
                               Path(".journey/reports/secured")), indent=2))
