"""Validate the observer output before printing its fixed vocabulary."""
import json
from pathlib import Path
import sys
from observer import CODES, PNPM_CODES, SYSCALLS, FS_CODES, TEXT_KINDS, TEXT_CODES, validate_probe_records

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
        if not isinstance(record, dict) or set(record) != {"exit", "events", "textSignals", "exitCategory", "observedExceptions", "terminalStderrCode", "terminalStderrSyscall", "drainComplete"}:
            raise ValueError("invalid observation")
        if record["exit"] not in ("success", "failure") or not isinstance(record["events"], list) or len(record["events"]) > 64:
            raise ValueError("invalid observation")
        exceptions = record["observedExceptions"]
        if (type(record["drainComplete"]) is not bool
                or not isinstance(record["terminalStderrCode"], str)
                or record["terminalStderrCode"] not in (TEXT_CODES - {"SPAWN", "SYSCALL", "HEAP_OOM"}) | {"absent"}
                or not isinstance(record["terminalStderrSyscall"], str)
                or record["terminalStderrSyscall"] not in SYSCALLS | {"uv_cwd", "absent"}
                or (not record["drainComplete"] and (record["terminalStderrCode"] != "absent"
                                                      or record["terminalStderrSyscall"] != "absent"))):
            raise ValueError("invalid observation")
        if not isinstance(exceptions, list) or len(exceptions) > 4:
            raise ValueError("invalid observation")
        encoded = b"\n".join(json.dumps(item).encode() for item in exceptions)
        if validate_probe_records(encoded) != exceptions:
            raise ValueError("invalid observation")
        status = record["exitCategory"]
        if (status not in ("success", "exit_1", "exit_137", "signal_kill", "other_signal", "other_nonzero")
                or (record["exit"] == "success") != (status == "success")
                or not isinstance(record["textSignals"], list) or len(record["textSignals"]) > 32):
            raise ValueError("invalid observation")
        for signal in record["textSignals"]:
            if (not isinstance(signal, dict) or set(signal) != {"kind", "code", "syscall", "pathCategory", "stream"}
                    or not isinstance(signal["kind"], str) or signal["kind"] not in TEXT_KINDS
                    or not isinstance(signal["code"], str) or signal["code"] not in TEXT_CODES
                    or not isinstance(signal["syscall"], str) or signal["syscall"] not in SYSCALLS | {"uv_cwd", "other_or_absent"}
                    or not isinstance(signal["pathCategory"], str) or signal["pathCategory"] not in CATEGORIES
                    or signal["stream"] not in ("stdout", "stderr")):
                raise ValueError("invalid observation")
            kind, code = signal["kind"], signal["code"]
            if ((kind in ("node_filesystem", "errno_token", "warning_token", "node_error_header", "node_error_property") and code not in FS_CODES)
                    or (kind == "module_not_found" and code not in {"MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"})
                    or (kind == "heap_oom" and code != "HEAP_OOM")
                    or (kind == "node_syscall_property" and (code != "SYSCALL" or signal["syscall"] not in SYSCALLS | {"uv_cwd"}
                                                               or signal["pathCategory"] != "absent"))
                    or (kind == "node_spawn_header" and (code not in FS_CODES or signal["syscall"] != "spawn"))
                    or (kind == "node_spawn_syscall" and (code != "SPAWN" or signal["syscall"] != "spawn"))
                    or (kind == "node_filesystem" and (signal["syscall"] not in SYSCALLS or signal["pathCategory"] == "absent"))
                    or (kind not in ("node_filesystem", "node_spawn_header", "node_spawn_syscall", "node_syscall_property")
                        and (signal["syscall"] != "other_or_absent" or signal["pathCategory"] != "absent"))):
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
        "textSignals": sum(len(record["textSignals"]) for record in records),
        "failedTextSignals": sum(len(record["textSignals"]) for record in failures),
        "failedExceptions": sum(len(record["observedExceptions"]) for record in failures),
    }


def terminal_failure_reason(records):
    failures = [record for record in records if record["exit"] == "failure"]
    if not failures:
        return "failed_record_missing"
    if len(failures) != 1:
        return "multiple_failed_records"
    if records[-1] is not failures[0]:
        return "failed_record_not_last"
    failed = failures[0]
    # The independent install proof establishes ENOENT. Require a matching
    # filesystem error with an allowlisted syscall and path category.
    structured = any(event["code"] == "ENOENT" and event["syscall"] in SYSCALLS
                     and event["pathCategory"] != "absent" for event in failed["events"])
    plain = any(signal["kind"] == "node_filesystem" and signal["code"] == "ENOENT"
                and signal["syscall"] == failed["terminalStderrSyscall"]
                for signal in failed["textSignals"])
    exception = (failed["drainComplete"] and failed["terminalStderrCode"] == "ENOENT"
                 and any(item["code"] == "ENOENT" and item["syscall"] != "other_or_absent"
                         and item["syscall"] == failed["terminalStderrSyscall"]
                         for item in failed["observedExceptions"]))
    if not failed["drainComplete"]:
        return "stream_drain_incomplete"
    if structured or plain or exception:
        return None
    if not failed["events"] and not failed["textSignals"] and not failed["observedExceptions"]:
        return "failed_record_without_events"
    return "failed_event_mismatch"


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
            # Only the failed record's validated enum fields are exposed.
            result["failedObservations"] = [record for record in records if record["exit"] == "failure"]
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
