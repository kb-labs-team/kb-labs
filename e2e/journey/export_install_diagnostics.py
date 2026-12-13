"""Export bounded, redacted clean-install diagnostics for failed Journey jobs."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import redaction
from invocations import write_report_json


MAX_ARTIFACT_BYTES = 512 * 1024
MAX_FIELD_BYTES = 48 * 1024
MAX_INVOCATIONS_PER_ATTEMPT = 12
MAX_DIAGNOSTICS_PER_ATTEMPT = 8
TRUNCATION_MARKER = "\n[truncated by Journey diagnostic export]\n"


def _bounded_text(value: Any, limit: int = MAX_FIELD_BYTES) -> str:
    text = value if isinstance(value, str) else str(value or "")
    encoded = text.encode("utf-8")
    if len(encoded) <= limit:
        return text
    marker = TRUNCATION_MARKER.encode("utf-8")
    if limit <= len(marker):
        return marker[:limit].decode("utf-8", errors="ignore")
    prefix = encoded[:max(0, limit - len(marker))].decode("utf-8", errors="ignore")
    return prefix + TRUNCATION_MARKER


def _read_calls(attempt: Path) -> list[dict[str, Any]]:
    rows = []
    seen = set()
    invocation_dir = attempt / "invocations"
    for calls in (invocation_dir / "calls.jsonl",
                  invocation_dir / "failed-command-output.jsonl"):
        try:
            with calls.open(encoding="utf-8") as stream:
                for line in stream:
                    try:
                        value = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(value, dict):
                        continue
                    row = {
                        key: value[key] for key in (
                            "step_id", "kind", "argv", "exit_code", "duration_seconds",
                            "stdout", "stderr", "error", "error_envelope",
                            "invocation_evidence", "correlated_log_query",
                        ) if key in value
                    }
                    signature = (row.get("step_id"), json.dumps(row.get("argv"), sort_keys=True),
                                 row.get("exit_code"), row.get("stdout"), row.get("stderr"))
                    if signature not in seen:
                        seen.add(signature)
                        rows.append(row)
        except (OSError, UnicodeError):
            continue
    return rows[-MAX_INVOCATIONS_PER_ATTEMPT:]


def _read_diagnostics(attempt: Path, calls: list[dict[str, Any]]) -> list[dict[str, str]]:
    diagnostics = []
    referenced = []
    for row in calls:
        evidence = row.get("invocation_evidence")
        if not isinstance(evidence, list):
            continue
        for value in evidence:
            if not isinstance(value, str):
                continue
            relative = Path(value)
            if relative.is_absolute() or ".." in relative.parts:
                continue
            if relative.parts[:2] != ("invocations", "evidence"):
                continue
            path = attempt / relative
            try:
                if path.resolve().is_relative_to((attempt / "invocations" / "evidence").resolve()) and path.is_file():
                    referenced.append(path)
            except OSError:
                continue
    for path in sorted(set(referenced))[:MAX_DIAGNOSTICS_PER_ATTEMPT]:
        try:
            contents = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        relative = path.relative_to(attempt).as_posix()
        diagnostics.append({
            "path": relative,
            # These files are created only by _capture_typed_error_files,
            # which writes through write_report_text with the child env.
            "contents": _bounded_text(redaction.redact_text(contents)),
        })
    return diagnostics


def _render_size(payload: dict[str, Any]) -> int:
    return len(json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) + 1


def export_install_diagnostics(reports: Path, output: Path) -> dict[str, Any]:
    attempts = []
    roots = sorted(path for path in reports.rglob("qa-attempts") if path.is_dir()) if reports.is_dir() else []
    for root in roots:
        for attempt in sorted(path for path in root.iterdir() if path.is_dir()):
            calls = _read_calls(attempt)
            diagnostics = _read_diagnostics(attempt, calls)
            if not calls and not diagnostics:
                continue
            attempts.append({"id": attempt.name, "invocations": calls, "diagnostics": diagnostics})

    payload: dict[str, Any] = {
        "schema": "kb.journey.install-failure-diagnostics/v1",
        "attempts": attempts,
    }
    # Keep useful structured fields while shrinking captured output until the
    # complete artifact, including JSON escaping, stays under its hard limit.
    while _render_size(payload) > MAX_ARTIFACT_BYTES:
        fields = []
        for attempt in payload["attempts"]:
            for row in attempt["invocations"]:
                fields.extend((len(row[key].encode("utf-8")), row, key)
                              for key in ("stdout", "stderr") if isinstance(row.get(key), str))
            fields.extend((len(item["contents"].encode("utf-8")), item, "contents")
                          for item in attempt["diagnostics"] if isinstance(item.get("contents"), str))
        if not fields:
            break
        size, target, key = max(fields, key=lambda item: item[0])
        current = target[key]
        encoded = current.encode("utf-8")
        if size == 0:
            break
        target[key] = _bounded_text(current, max(0, len(encoded) // 2))

    if _render_size(payload) > MAX_ARTIFACT_BYTES:
        # Non-text metadata can still be large. Preserve the most recent
        # install invocations and report explicitly that the export was cut.
        payload["attempts"] = payload["attempts"][-1:]
        for attempt in payload["attempts"]:
            attempt["invocations"] = attempt["invocations"][-2:]
            attempt["diagnostics"] = attempt["diagnostics"][:2]

    write_report_json(output, payload, indent=None)
    if output.stat().st_size > MAX_ARTIFACT_BYTES:
        output.unlink()
        raise ValueError("redacted install diagnostic export exceeded its 512 KiB limit")
    return payload


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reports", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    export_install_diagnostics(args.reports, args.output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
