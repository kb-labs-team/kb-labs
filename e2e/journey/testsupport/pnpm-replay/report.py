"""Validate the observer output before printing its fixed vocabulary."""
import json
from pathlib import Path
import sys
from observer import CODES, PNPM_CODES, SYSCALLS

CATEGORIES = {"absent", "relative", "project", "store", "cache", "corepack", "other_absolute"}
STAGES = {"runner_entry", "node_unavailable", "shim_ready", "bootstrap_seen",
          "pnpm_add_started", "pnpm_spawn_failed", "pnpm_add_success", "pnpm_add_failure",
          "runner_success", "runner_failure", "shim_setup_failed"}
PROOF_FAILURES = {"runner_succeeded", "installer_report_missing", "installer_report_invalid",
                  "lane_report_mismatch", "attempts_missing", "attempts_invalid",
                  "attempt_identity_mismatch", "invocations_missing", "invocations_invalid",
                  "install_invocation_missing", "install_invocation_ambiguous",
                  "install_failure_mismatch", "attestation_internal_error"}


class ReportError(ValueError):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def validate(records):
    if not isinstance(records, list) or not records or len(records) > 1024:
        raise ValueError("no valid observation")
    for record in records:
        if not isinstance(record, dict) or set(record) != {"exit", "events"}:
            raise ValueError("invalid observation")
        if record["exit"] not in ("success", "failure") or not isinstance(record["events"], list) or len(record["events"]) > 64:
            raise ValueError("invalid observation")
        for event in record["events"]:
            if (not isinstance(event, dict) or set(event) != {"level", "code", "syscall", "pathCategory", "nestedError"}
                or event["level"] not in ("error", "fatal")
                or not isinstance(event["code"], str) or event["code"] not in CODES | PNPM_CODES | {"other_or_absent"}
                or not isinstance(event["syscall"], str) or event["syscall"] not in SYSCALLS | {"other_or_absent"}
                or not isinstance(event["pathCategory"], str) or event["pathCategory"] not in CATEGORIES
                or type(event["nestedError"]) is not bool):
                raise ValueError("invalid observation")
    return records


def validate_proof(proof):
    if proof != {"lane": "service-local:explore", "failure": "marketplace-pnpm-add-enoent"}:
        raise ValueError("unexpected install proof")


def read_stages(path):
    try:
        with path.open("rb") as stream:
            raw = stream.read(65537)
        if len(raw) > 65536:
            return []
        stages = raw.decode("ascii").splitlines()
        if any(stage not in STAGES for stage in stages):
            return []
        return list(dict.fromkeys(stages))
    except (OSError, UnicodeError):
        return []


def read_proof(path):
    try:
        with path.open("rb") as stream:
            raw = stream.read(1025)
    except FileNotFoundError:
        raise ReportError("proof_missing") from None
    except OSError:
        raise ReportError("proof_unreadable") from None
    try:
        if len(raw) > 1024:
            raise ValueError()
        proof = json.loads(raw)
        if (isinstance(proof, dict) and set(proof) == {"failureReason"}
                and isinstance(proof["failureReason"], str) and proof["failureReason"] in PROOF_FAILURES):
            raise ReportError(proof["failureReason"])
        validate_proof(proof)
    except ReportError:
        raise
    except (ValueError, TypeError, RecursionError):
        raise ReportError("proof_invalid") from None



def observation_counts(records):
    failures = [record for record in records if record["exit"] == "failure"]
    return {
        "records": len(records),
        "successful": len(records) - len(failures),
        "failed": len(failures),
        "events": sum(len(record["events"]) for record in records),
        "failedWithEvents": sum(bool(record["events"]) for record in failures),
        "failedEvents": sum(len(record["events"]) for record in failures),
        "lastExit": records[-1]["exit"] if records else "absent",
        "lastEventCount": len(records[-1]["events"]) if records else 0,
    }


def terminal_failure_reason(records):
    failures = [record for record in records if record["exit"] == "failure"]
    if not failures:
        return "failed_record_missing"
    if len(failures) != 1:
        return "multiple_failed_records"
    if records[-1] is not failures[0]:
        return "failed_record_not_last"
    if not failures[0]["events"]:
        return "failed_record_without_events"
    return None


def main(path, proof_path):
    path, proof_path = Path(path), Path(proof_path)
    stages = read_stages(proof_path.parent / "stages")
    counts = None
    try:
        if not stages:
            raise ReportError("stage_data_missing_or_invalid")
        read_proof(proof_path)
        required = ["runner_entry", "shim_ready", "bootstrap_seen", "pnpm_add_started",
                    "pnpm_add_failure", "runner_failure"]
        if (any(stage not in stages for stage in required)
                or [stages.index(stage) for stage in required] != sorted(stages.index(stage) for stage in required)
                or "runner_success" in stages):
            raise ReportError("stage_sequence_incomplete")
        try:
            with path.open("rb") as stream:
                raw = stream.read(1024 * 1024 + 1)
        except FileNotFoundError:
            raise ReportError("observation_missing") from None
        except OSError:
            raise ReportError("observation_unreadable") from None
        if len(raw) > 1024 * 1024:
            raise ReportError("observation_too_large")
        try:
            records = validate([json.loads(line) for line in raw.splitlines()])
        except (ValueError, TypeError, RecursionError):
            raise ReportError("observation_invalid") from None
        counts = observation_counts(records)
        reason = terminal_failure_reason(records)
        if reason:
            raise ReportError(reason)
    except ReportError as error:
        result = {"stages": stages, "result": error.reason}
        if counts is not None:
            result["counts"] = counts
        print(json.dumps(result, separators=(",", ":")))
        raise
    print(json.dumps({"stages": stages, "result": "validated", "counts": counts, "observations": records}, separators=(",", ":")))
    return True


if __name__ == "__main__":
    try:
        main(sys.argv[1], sys.argv[2])
    except ReportError:
        sys.exit(1)
    except (OSError, ValueError, TypeError, RecursionError):
        print('{"result":"report_internal_error"}')
        sys.exit(1)
