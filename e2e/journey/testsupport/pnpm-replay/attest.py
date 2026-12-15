"""Attest only the current lane's terminal, expected Marketplace install failure."""
import json
from pathlib import Path
import re
import sys


def expected_install_failure(row):
    if (not isinstance(row, dict) or row.get("step_id") != "PC-001.2"
            or row.get("kind") != "command" or type(row.get("exit_code")) is not int
            or row["exit_code"] == 0):
        return False
    argv = row.get("argv")
    if (not isinstance(argv, list) or len(argv) < 3 or not all(isinstance(arg, str) for arg in argv)
            or Path(argv[0]).name != "kb-create" or argv[1] != "install" or "--json" not in argv):
        return False
    stdout = row.get("stdout")
    if not isinstance(stdout, str) or len(stdout) > 1024 * 1024:
        return False
    try:
        records = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    except (ValueError, RecursionError):
        return False
    if not records or not isinstance(records[-1], dict):
        return False
    meta = records[-1].get("meta")
    stream = meta.get("stream") if isinstance(meta, dict) else None
    if (not isinstance(stream, dict) or stream.get("terminal") is not True
            or type(stream.get("exitCode")) is not int or stream["exitCode"] != row["exit_code"]):
        return False
    errors = [record["error"] for record in records if isinstance(record, dict)
              and record.get("ok") is False and isinstance(record.get("error"), dict)]
    if len(errors) != 1 or errors[0].get("code") != "KB_MARKETPLACE_INSTALL_FAILED":
        return False
    # This candidate wraps the bootstrap diagnostic in the outer error's cause.
    # Inspect only the fixed, catalogued markers produced by bootstrap.go.
    cause = errors[0].get("cause")
    return (isinstance(cause, str) and cause.startswith("Marketplace bootstrap failed: KB_MARKETPLACE_INSTALL_FAILED:")
            and " Package manager stage: pnpm-add." in cause
            and (" Filesystem errno: ENOENT." in cause
                 or " Package manager: PNPM_OBSERVED_ERRNO_ENOENT." in cause))


def read_json(path):
    with path.open("rb") as stream:
        data = stream.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError("report too large")
    return json.loads(data)


def attest(summary, status):
    if status == 0:
        raise ValueError("journey unexpectedly succeeded")
    summary = Path(summary)
    report = read_json(summary / "installer-case-local-agent-explore-default.json")
    case = report.get("case_run")
    if (report.get("status") != "FAIL" or not isinstance(case, dict)
            or case.get("runnerSelector") != "service-local:explore"
            or not isinstance(case.get("runId"), str) or not case["runId"]):
        raise ValueError("unexpected journey result")
    attempts = list((summary / "qa-attempts").iterdir())
    if len(attempts) != 1 or not re.fullmatch(re.escape(case["runId"]) + r"-[0-9a-f]{32}", attempts[0].name):
        raise ValueError("unexpected attempt identity")
    calls = attempts[0] / "invocations/calls.jsonl"
    with calls.open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        raise ValueError("invocations too large")
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    install_rows = [row for row in rows if isinstance(row, dict) and row.get("step_id") == "PC-001.2"]
    if len(install_rows) != 1 or not expected_install_failure(install_rows[0]):
        raise ValueError("unexpected install failure")


if __name__ == "__main__":
    try:
        attest(sys.argv[1], int(sys.argv[3]))
        with Path(sys.argv[2]).open("x", encoding="utf-8") as output:
            json.dump({"lane": "service-local:explore", "failure": "marketplace-pnpm-add-enoent"}, output)
    except (OSError, ValueError, TypeError, AttributeError, RecursionError):
        sys.exit(1)
