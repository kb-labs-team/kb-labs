"""Validate the observer output before printing its fixed vocabulary."""
import json
from pathlib import Path
import sys
from observer import CODES, PNPM_CODES, SYSCALLS

CATEGORIES = {"absent", "relative", "project", "store", "cache", "corepack", "other_absolute"}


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


def main(path, proof_path):
    with Path(proof_path).open("rb") as stream:
        proof = stream.read(1025)
    if len(proof) > 1024:
        raise ValueError("invalid proof")
    validate_proof(json.loads(proof))
    with Path(path).open("rb") as stream:
        raw = stream.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024:
        raise ValueError("observation too large")
    records = validate([json.loads(line) for line in raw.splitlines()])
    failures = [record for record in records if record["exit"] == "failure"]
    if len(failures) != 1 or records[-1] is not failures[0] or not failures[0]["events"]:
        raise ValueError("no terminal failed observation")
    print(json.dumps(records, separators=(",", ":")))
    return True


if __name__ == "__main__":
    try:
        ok = main(sys.argv[1], sys.argv[2])
    except (ValueError, OSError, TypeError, RecursionError):
        print("No validated pnpm observation")
        sys.exit(1)
    sys.exit(0 if ok else 1)
