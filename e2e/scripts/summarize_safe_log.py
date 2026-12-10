#!/usr/bin/env python3
"""Emit allowlisted diagnostic counters and lifecycle projections only."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

LIMIT = 1_048_576
VERSION = re.compile(r"^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$")
CATALOG_FALLBACK = {
    "KB_ADAPTER_CREDENTIALS_MISSING",
    "KB_CONFIG_REQUIRED",
    "KB_HOST_UNHEALTHY",
    "KB_INSTALL_INCOMPATIBLE_COMPONENTS",
    "KB_RUNTIME_UNEXPECTED",
}
HOST_STATES = {"stopped", "running", "unhealthy", "host-exited"}
SEVERITIES = {"info", "warning", "error", "fatal"}
CHECK_IDS = {
    "receipt", "config", "host-spec", "host-state", "host-process", "adapters", "health",
    "project-runtimes",
    "auth", "client-profile", "client-runtime-config",
}
ADAPTER_SLOTS = {
    "logger", "analytics", "vectorStore", "llm", "embeddings", "cache", "config",
    "storage", "eventBus", "invoke", "documentDatabase", "kvStore", "logs",
    "artifacts", "snapshotManager", "notifier",
}
UPSTREAMS = {
    "gateway", "rest", "workflow", "marketplace", "marketplaceRegistry", "marketplace-registry", "marketplace-state",
    "state", "state-daemon", "mcp", "mcp-daemon", "studio", "registry",
}
ERROR_TYPES = {"AbortError", "AggregateError", "Error", "FastifyError", "RangeError", "ReferenceError", "SyntaxError", "TimeoutError", "TypeError"}
RUNTIME_ERROR_CODES = {
    "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ERR_HTTP_HEADERS_SENT",
    "ERR_INVALID_ARG_TYPE", "ERR_STREAM_WRITE_AFTER_END", "FST_ERR_REP_ALREADY_SENT",
    "FST_ERR_REP_INVALID_PAYLOAD_TYPE", "FST_ERR_RESPONSE_SERIALIZATION",
    "EADDRINUSE", "EACCES", "ENOTFOUND", "ERR_INVALID_URL", "ERR_MODULE_NOT_FOUND",
    "MODULE_NOT_FOUND", "KB_CONFIG_SECRET_MISSING",
}
HTTP_STATUSES = {400, 401, 403, 404, 409, 413, 429, 500, 502, 503, 504}
AUTH_ISSUES = {"no_active_admin"}
SIGNATURES = {
    "ECONNRESET": re.compile(r"\bECONNRESET\b", re.IGNORECASE),
    "socket_hang_up": re.compile(r"socket hang up", re.IGNORECASE),
    "ECONNREFUSED": re.compile(r"\bECONNREFUSED\b", re.IGNORECASE),
    "ETIMEDOUT": re.compile(r"\bETIMEDOUT\b", re.IGNORECASE),
    "EPIPE": re.compile(r"\bEPIPE\b", re.IGNORECASE),
    "uncaught_exception": re.compile(r"uncaughtException", re.IGNORECASE),
    "unhandled_rejection": re.compile(r"unhandledRejection", re.IGNORECASE),
}
CODE_PATTERN = re.compile(r"\b[A-Z][A-Z0-9_]{2,80}\b")


def catalog_codes() -> set[str]:
    paths = [
        Path("/opt/kb-journey/core/platform/src/error-envelope/errors.catalog.json"),
        Path(__file__).resolve().parents[2] / "core/platform/src/error-envelope/errors.catalog.json",
    ]
    codes = set(CATALOG_FALLBACK)
    for path in paths:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            continue
        entries = payload.get("codes", []) if isinstance(payload, dict) else []
        for item in entries:
            if isinstance(item, dict) and isinstance(item.get("code"), str):
                codes.add(item["code"])
        break
    return codes


CATALOG_CODES = catalog_codes()


def read_tail(path: str | None) -> bytes:
    if path is None:
        return sys.stdin.buffer.read(LIMIT)[-LIMIT:]
    source = Path(path)
    with source.open("rb") as stream:
        stream.seek(0, 2)
        size = stream.tell()
        stream.seek(max(0, size - LIMIT))
        return stream.read(LIMIT)


def valid_code(value: Any) -> bool:
    return isinstance(value, str) and value in CATALOG_CODES


def safe_route_failure(line: str) -> dict[str, Any] | None:
    payload_line = line.partition(" | ")[2] if " | " in line else line
    try:
        value = json.loads(payload_line)
    except (json.JSONDecodeError, TypeError):
        marker = "HTTP route failed "
        marker_position = payload_line.find(marker)
        if marker_position < 0:
            return None
        try:
            value = json.loads(payload_line[marker_position + len(marker):])
        except (json.JSONDecodeError, TypeError):
            return None
        if not isinstance(value, dict):
            return None
    if not isinstance(value, dict) or (value.get("msg") != "HTTP route failed" and "errorCode" not in value):
        return None
    status = value.get("statusCode")
    code = value.get("errorCode")
    if not isinstance(status, int) or status not in HTTP_STATUSES or not valid_code(code):
        return None
    error: dict[str, Any] = {"httpStatus": status, "errorCode": code}
    err = value.get("err", value.get("error"))
    if isinstance(err, dict):
        error_type = err.get("type", err.get("name"))
        message = err.get("message")
        stack = err.get("stack")
        if not isinstance(error_type, str) and isinstance(stack, str):
            stack_type = re.match(r"^([A-Za-z]+Error):", stack)
            if stack_type:
                error_type = stack_type.group(1)
        if isinstance(error_type, str) and error_type in ERROR_TYPES:
            error["errorType"] = error_type
        runtime_code = err.get("code")
        if not isinstance(runtime_code, str):
            diagnostic = " ".join(part for part in (message, stack) if isinstance(part, str))
            runtime_code = next((code for code in RUNTIME_ERROR_CODES if re.search(rf"\b{re.escape(code)}\b", diagnostic)), None)
        if isinstance(runtime_code, str) and runtime_code in RUNTIME_ERROR_CODES:
            error["runtimeCode"] = runtime_code
        if isinstance(message, str):
            lowered = message.lower()
            if "response" in lowered and ("schema" in lowered or "serializ" in lowered):
                error["messageKind"] = "response-serialization"
            elif any(marker in lowered for marker in ("econnrefused", "econnreset", "etimedout", "ehostunreach", "socket hang up")):
                error["messageKind"] = "transport"
            elif "timeout" in lowered or "timed out" in lowered:
                error["messageKind"] = "timeout"
            elif any(marker in lowered for marker in ("cannot read", "cannot destructure", "undefined is not", "null is not")):
                error["messageKind"] = "undefined-value"
    return error


def safe_upstream_failure(line: str) -> dict[str, Any] | None:
    payload_line = line.partition(" | ")[2] if " | " in line else line
    try:
        value = json.loads(payload_line)
    except (json.JSONDecodeError, TypeError):
        marker = "Gateway upstream health probe failed "
        marker_position = payload_line.find(marker)
        if marker_position < 0:
            return None
        try:
            value = json.loads(payload_line[marker_position + len(marker):])
        except (json.JSONDecodeError, TypeError):
            return None
    if not isinstance(value, dict):
        return None
    event = value.get("diagnosticEvent", value.get("event"))
    if event != "gateway.upstream.health" or value.get("reasonCode") != "upstream_unavailable":
        return None
    evidence = value.get("evidence")
    if not isinstance(evidence, dict):
        return None
    upstream_id = evidence.get("upstreamId")
    service_id = evidence.get("serviceId")
    if not isinstance(upstream_id, str) or upstream_id not in UPSTREAMS:
        return None
    if not isinstance(service_id, str) or service_id not in UPSTREAMS:
        return None
    failure: dict[str, Any] = {
        "upstreamId": upstream_id,
        "serviceId": service_id,
        "reasonCode": "upstream_unavailable",
    }
    status_code = evidence.get("statusCode")
    if isinstance(status_code, int) and status_code in HTTP_STATUSES:
        failure["httpStatus"] = status_code
    error = value.get("err", value.get("error"))
    if isinstance(error, dict):
        error_type = error.get("type", error.get("name"))
        if isinstance(error_type, str) and error_type in ERROR_TYPES:
            failure["errorType"] = error_type
        runtime_code = error.get("code")
        if isinstance(runtime_code, str) and runtime_code in RUNTIME_ERROR_CODES:
            failure["runtimeCode"] = runtime_code
    return failure


def safe_service_startup_failure(line: str) -> dict[str, Any] | None:
    payload_line = line.partition(" | ")[2] if " | " in line else line
    value: dict[str, Any] | None = None
    try:
        candidate = json.loads(payload_line)
    except (json.JSONDecodeError, TypeError):
        candidate = None
        # ConsoleLogger prepends a human-readable label before structured JSON.
        # Decode only the first JSON object; never retain its raw text in output.
        object_start = payload_line.find("{")
        if object_start >= 0:
            try:
                candidate, _ = json.JSONDecoder().raw_decode(payload_line[object_start:])
            except (json.JSONDecodeError, TypeError):
                candidate = None
        for marker in ("TypeError: ", "ReferenceError: ", "SyntaxError: ", "RangeError: ", "Error: "):
            if marker in payload_line:
                payload_line = payload_line[payload_line.find(marker):]
                break
    if isinstance(candidate, dict):
        value = candidate

    if value is not None and value.get("event") == "marketplace_registry.bootstrap_failure":
        failure: dict[str, Any] = {}
        error_type = value.get("errorType")
        if isinstance(error_type, str) and error_type in ERROR_TYPES:
            failure["errorType"] = error_type
        cause_code = value.get("causeCode")
        if isinstance(cause_code, str) and cause_code in RUNTIME_ERROR_CODES:
            failure["runtimeCode"] = cause_code
        category = value.get("category")
        if isinstance(category, str) and category in {
            "listen-failure", "missing-required-secret", "module-resolution", "startup-error",
            "transport", "undefined-value",
        }:
            failure["messageKind"] = category
        stack_frames = value.get("stackFrames")
        if isinstance(stack_frames, list):
            projected_frames = []
            for frame in stack_frames[:5]:
                if not isinstance(frame, dict):
                    continue
                filename = frame.get("file")
                line_number = frame.get("line")
                column_number = frame.get("column")
                if (
                    isinstance(filename, str)
                    and filename in {"bootstrap.js", "daemon.js", "index.js", "main.js", "platform-launch.js", "registry-service.js", "server.js"}
                    and isinstance(line_number, int) and 0 < line_number <= 1_000_000
                    and isinstance(column_number, int) and 0 < column_number <= 1_000_000
                ):
                    projected_frames.append({"file": filename, "line": line_number, "column": column_number})
            if projected_frames:
                failure["stackFrames"] = projected_frames
        return failure or None

    error = value.get("err", value.get("error")) if value is not None else None
    if not isinstance(error, dict):
        error = {}
    message = error.get("message", value.get("msg", value.get("message")) if value is not None else payload_line)
    stack = error.get("stack")
    error_type = error.get("type", error.get("name"))
    if not isinstance(error_type, str) and isinstance(stack, str):
        stack_type = re.match(r"^([A-Za-z]+Error):", stack)
        if stack_type:
            error_type = stack_type.group(1)
    if not isinstance(error_type, str):
        stack_type = re.match(r"^([A-Za-z]+Error):", payload_line)
        if stack_type:
            error_type = stack_type.group(1)
    if not isinstance(error_type, str) or error_type not in ERROR_TYPES:
        error_type = None

    runtime_code = error.get("code")
    cause = error.get("cause")
    if not isinstance(runtime_code, str) and isinstance(cause, dict):
        runtime_code = cause.get("code")
    diagnostic = " ".join(part for part in (message, stack, payload_line) if isinstance(part, str))
    if not isinstance(runtime_code, str):
        runtime_code = next((code for code in RUNTIME_ERROR_CODES if re.search(rf"\b{re.escape(code)}\b", diagnostic)), None)
    if not isinstance(runtime_code, str) or runtime_code not in RUNTIME_ERROR_CODES:
        runtime_code = None

    message_kind = None
    lowered = diagnostic.lower()
    if "gateway_internal_secret" in lowered and any(marker in lowered for marker in ("missing", "required", "not set", "undefined")):
        message_kind = "missing-required-secret"
    elif runtime_code in {"MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"} or "cannot find module" in lowered or "cannot find package" in lowered:
        message_kind = "module-resolution"
    elif runtime_code in {"EADDRINUSE", "EACCES"}:
        message_kind = "listen-failure"
    elif any(marker in lowered for marker in ("cannot read", "cannot destructure", "undefined is not", "null is not")):
        message_kind = "undefined-value"
    elif runtime_code in {"ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND"} or any(marker in lowered for marker in ("econnrefused", "econnreset", "etimedout", "ehostunreach", "enotfound", "socket hang up")):
        message_kind = "transport"

    failure = {}
    if error_type is not None:
        failure["errorType"] = error_type
    if runtime_code is not None:
        failure["runtimeCode"] = runtime_code
    if message_kind is not None:
        failure["messageKind"] = message_kind
    frames: list[dict[str, Any]] = []
    if isinstance(stack, str):
        for frame in re.finditer(r"\bat\s+(?:[^\n(]+\s+\()?([^/\\\s()]+\.(?:[cm]?js|tsx?)):(\d+):(\d+)\)?", stack):
            filename, line_number, column_number = frame.groups()
            if filename.startswith(("registry-", "bootstrap", "server", "index", "main")):
                item = {"file": filename, "line": int(line_number), "column": int(column_number)}
                if item not in frames:
                    frames.append(item)
            if len(frames) == 5:
                break
    if frames:
        failure["stackFrames"] = frames
    return failure or None


def safe_error_shape(line: str) -> dict[str, Any] | None:
    """Project a fixed allowlist of JSON key paths and value types only."""
    payload_line = line.partition(" | ")[2] if " | " in line else line
    try:
        value = json.loads(payload_line)
    except (json.JSONDecodeError, TypeError):
        object_start = payload_line.find("{")
        if object_start < 0:
            return None
        try:
            value, _ = json.JSONDecoder().raw_decode(payload_line[object_start:])
        except (json.JSONDecodeError, TypeError):
            return None
    if not isinstance(value, dict):
        return None

    fields: set[str] = set()
    denied_key_fragments = ("secret", "token", "password", "credential", "authorization", "apikey", "url", "host", "path", "query")

    def safe_key(key: Any) -> bool:
        return (
            isinstance(key, str)
            and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,31}", key) is not None
            and not any(fragment in key.lower() for fragment in denied_key_fragments)
        )

    def visit(item: Any, path: str, depth: int) -> None:
        if depth > 5 or len(fields) >= 48:
            return
        if isinstance(item, dict):
            for key, child in item.items():
                if not safe_key(key):
                    continue
                child_path = f"{path}.{key}"
                child_type = "null" if child is None else "object" if isinstance(child, dict) else "array" if isinstance(child, list) else "boolean" if isinstance(child, bool) else "number" if isinstance(child, (int, float)) else "string" if isinstance(child, str) else "other"
                fields.add(f"{child_path}:{child_type}")
                visit(child, child_path, depth + 1)
        elif isinstance(item, list):
            for child in item[:4]:
                visit(child, path + "[]", depth + 1)

    visit(value, "$", 0)
    if not fields:
        return None
    return {"fields": sorted(fields)}


def safe_check_id(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    if value in CHECK_IDS:
        return True
    for prefix, allowed in (("adapter:", ADAPTER_SLOTS), ("upstream:", UPSTREAMS), ("auth:", AUTH_ISSUES)):
        if value.startswith(prefix) and value[len(prefix):] in allowed:
            return True
    return False


def safe_projection(command: str, platform_root: str) -> int:
    try:
        result = subprocess.run(
            ["kb-create", command, "--platform-root", platform_root, "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
    except OSError:
        print(json.dumps({"command": command, "exitCode": 127, "projectionFailed": True}, sort_keys=True))
        return 0
    record: dict[str, Any] = {"command": command, "exitCode": result.returncode}
    try:
        payload = json.loads(result.stdout)
        if not isinstance(payload, dict):
            raise ValueError("unexpected payload")
        error = payload.get("error")
        if isinstance(error, dict) and valid_code(error.get("code")):
            record["errorCode"] = error["code"]
        data = payload.get("data", payload)
        if not isinstance(data, dict):
            raise ValueError("unexpected data")
        for key in ("ok", "installed", "running", "reachable", "bootstrapCompleted", "kbShimCorrect"):
            if isinstance(data.get(key), bool):
                record[key] = data[key]
        for key in ("installedVersion", "runningVersion", "platformVersion"):
            value = data.get(key)
            if isinstance(value, str) and VERSION.fullmatch(value):
                record[key] = value
        host_state = data.get("hostState")
        if isinstance(host_state, str) and host_state in HOST_STATES:
            record["hostState"] = host_state
        host = data.get("host")
        if isinstance(host, dict):
            projected = {}
            if isinstance(host.get("state"), str) and host["state"] in HOST_STATES:
                projected["state"] = host["state"]
            if isinstance(host.get("healthy"), bool):
                projected["healthy"] = host["healthy"]
            if type(host.get("pid")) is int and 0 <= host["pid"] <= 2**31 - 1:
                projected["pid"] = host["pid"]
            if type(host.get("restartCount")) is int and 0 <= host["restartCount"] <= 100_000:
                projected["restartCount"] = host["restartCount"]
            if projected:
                record["host"] = projected
        host_exit = data.get("hostExit")
        if isinstance(host_exit, dict):
            projected_exit = {}
            for key in ("died", "exhausted"):
                if isinstance(host_exit.get(key), bool):
                    projected_exit[key] = host_exit[key]
            for key in ("restartsUsed",):
                if type(host_exit.get(key)) is int and 0 <= host_exit[key] <= 100_000:
                    projected_exit[key] = host_exit[key]
            if projected_exit:
                record["hostExit"] = projected_exit
        if command == "doctor":
            codes: dict[str, int] = {}
            findings = data.get("findings")
            if isinstance(findings, list):
                for finding in findings:
                    if not isinstance(finding, dict):
                        continue
                    code = finding.get("code")
                    severity = finding.get("severity")
                    if valid_code(code):
                        codes[code] = codes.get(code, 0) + 1
                    if isinstance(severity, str) and severity in SEVERITIES:
                        key = "finding" + severity.title()
                        record[key] = record.get(key, 0) + 1
            if codes:
                record["findingCodes"] = codes
            for section_name in ("installation", "platform"):
                section = data.get(section_name)
                if not isinstance(section, dict):
                    continue
                projected_section: dict[str, Any] = {}
                if isinstance(section.get("ok"), bool):
                    projected_section["ok"] = section["ok"]
                checks = section.get("checks")
                if isinstance(checks, list):
                    projected_checks = []
                    for check in checks:
                        if not isinstance(check, dict) or not safe_check_id(check.get("id")):
                            continue
                        item = {"id": check["id"]}
                        if isinstance(check.get("ok"), bool):
                            item["ok"] = check["ok"]
                        if valid_code(check.get("code")):
                            item["code"] = check["code"]
                        projected_checks.append(item)
                    projected_section["checks"] = projected_checks
                record[section_name] = projected_section
    except Exception:
        # Preserve the process exit code while failing closed on malformed output.
        record["projectionFailed"] = True
    print(json.dumps(record, sort_keys=True))
    return 0


def safe_log_summary(sample: bytes, source: str) -> dict[str, Any]:
    text = sample.decode("utf-8", errors="replace")
    codes: dict[str, int] = {}
    for match in CODE_PATTERN.findall(text):
        if match in CATALOG_CODES:
            codes[match] = codes.get(match, 0) + 1
    route_failures: dict[str, dict[str, Any]] = {}
    upstream_failures: dict[str, dict[str, Any]] = {}
    startup_failures: dict[str, dict[str, Any]] = {}
    startup_shapes: dict[str, dict[str, Any]] = {}
    for line in text.splitlines():
        failure = safe_route_failure(line)
        if failure is not None:
            key = json.dumps(failure, sort_keys=True)
            route_failures[key] = {**failure, "count": route_failures.get(key, {}).get("count", 0) + 1}
        failure = safe_upstream_failure(line)
        if failure is not None:
            key = json.dumps(failure, sort_keys=True)
            upstream_failures[key] = {**failure, "count": upstream_failures.get(key, {}).get("count", 0) + 1}
        if source == "registry-fixture":
            shape = safe_error_shape(line)
            if shape is not None:
                key = json.dumps(shape, sort_keys=True)
                startup_shapes[key] = {**shape, "count": startup_shapes.get(key, {}).get("count", 0) + 1}
            failure = safe_service_startup_failure(line)
            if failure is not None:
                key = json.dumps(failure, sort_keys=True)
                startup_failures[key] = {**failure, "count": startup_failures.get(key, {}).get("count", 0) + 1}
    summary: dict[str, Any] = {
        "source": source,
        "present": True,
        "bytesSampled": len(sample),
        "lineCount": len(text.splitlines()),
        "signatures": {name: len(pattern.findall(text)) for name, pattern in SIGNATURES.items()},
        "catalogCodes": codes,
    }
    http_statuses = re.findall(r"(?m)^HTTP_STATUS:(\d{3})$", text)
    if http_statuses:
        summary["httpStatus"] = http_statuses[-1]
    if route_failures:
        summary["routeFailures"] = sorted(route_failures.values(), key=lambda item: json.dumps(item, sort_keys=True))
    if upstream_failures:
        summary["upstreamFailures"] = sorted(upstream_failures.values(), key=lambda item: json.dumps(item, sort_keys=True))
    if startup_failures:
        summary["startupFailures"] = sorted(startup_failures.values(), key=lambda item: json.dumps(item, sort_keys=True))
    if startup_shapes:
        summary["startupShapes"] = sorted(startup_shapes.values(), key=lambda item: json.dumps(item, sort_keys=True))[:6]
    for line in text.splitlines():
        payload_line = line.partition(" | ")[2] if " | " in line else line
        try:
            value = json.loads(payload_line)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(value, dict) or value.get("source") not in {"platform-health", "platform-readiness"}:
            continue
        http_status = value.get("httpStatus")
        if isinstance(http_status, str) and re.fullmatch(r"\d{3}", http_status):
            probe = {"httpStatus": http_status}
            body_kind = value.get("bodyKind")
            if body_kind in {"empty", "json-object", "json-array", "json-scalar", "non-json"}:
                probe["bodyKind"] = body_kind
            error_code = value.get("errorCode")
            if valid_code(error_code):
                probe["errorCode"] = error_code
            upstreams = value.get("errorUpstreams")
            if isinstance(upstreams, list):
                allowed = [item for item in upstreams if isinstance(item, str) and item in UPSTREAMS]
                if allowed:
                    probe["errorUpstreams"] = sorted(set(allowed))
            summary.setdefault("probes", {})[value["source"]] = probe
    if source in {"platform-health", "platform-readiness"}:
        response_body = text.split("HTTP_STATUS:", 1)[0].strip()
        if not response_body:
            summary["bodyKind"] = "empty"
        else:
            try:
                response_json = json.loads(response_body)
            except json.JSONDecodeError:
                summary["bodyKind"] = "non-json"
            else:
                if isinstance(response_json, dict):
                    summary["bodyKind"] = "json-object"
                    error = response_json.get("error")
                    if isinstance(error, dict):
                        code = error.get("code")
                        if valid_code(code):
                            summary["errorCode"] = code
                        details = error.get("details")
                        if isinstance(details, dict):
                            ids = [
                                details.get(key)
                                for key in ("upstream", "upstreamId", "serviceId", "dep", "target")
                            ]
                            allowed = sorted({item for item in ids if isinstance(item, str) and item in UPSTREAMS})
                            if allowed:
                                summary["errorUpstreams"] = allowed
                elif isinstance(response_json, list):
                    summary["bodyKind"] = "json-array"
                else:
                    summary["bodyKind"] = "json-scalar"
    startup_markers = (
        ("==> [1/3] Installing KB Labs", "installing"),
        ("==> [2/3] Bootstrapping project", "bootstrapping"),
        ("==> [3/3] Registering the project", "registering_project"),
        ("Waiting for gateway process to start", "waiting_for_gateway"),
        ("Gateway process up", "waiting_for_ready"),
        ("Waiting for the host to be ready", "waiting_for_ready"),
        ("Platform /ready did not pass", "ready_timeout"),
        ("Platform ready with registered project", "ready"),
    )
    for line in reversed(text.splitlines()):
        stage = next((name for marker, name in startup_markers if marker in line), None)
        if stage is not None:
            summary["startupStage"] = stage
            break
    # The platform entrypoint prints the Gateway /ready response on startup
    # timeout. Project only its stable readiness fields and allowlisted
    # upstream identifiers so CI can distinguish an unavailable dependency
    # without retaining request bodies, URLs, or arbitrary log text.
    for line in reversed(text.splitlines()):
        # `docker compose logs` prefixes each line with `<service> | `.
        payload_line = line.partition(" | ")[2] if " | " in line else line
        try:
            value = json.loads(payload_line)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(value, dict):
            continue
        # Gateway health routes use the standard UX success envelope. Keep
        # projecting only the health/readiness fields after removing that
        # transport wrapper.
        data = value.get("data")
        if isinstance(data, dict):
            value = data
        nested_readiness = value.get("readiness")
        nested_health = value.get("health")
        is_health = False
        if isinstance(nested_readiness, dict):
            value = nested_readiness
        elif isinstance(nested_health, dict):
            value = nested_health
            is_health = True
        elif isinstance(value.get("upstreams"), dict):
            is_health = True
        if is_health:
            health: dict[str, Any] = {}
            status = value.get("status")
            if isinstance(status, str) and status in {"healthy", "degraded", "unhealthy"}:
                health["status"] = status
            upstreams = value.get("upstreams")
            if isinstance(upstreams, dict):
                projected_upstreams = {}
                for key, upstream in upstreams.items():
                    if key not in UPSTREAMS or not isinstance(upstream, dict):
                        continue
                    state = upstream.get("status")
                    if isinstance(state, str) and state in {"up", "down"}:
                        projected_upstreams[key] = {"status": state}
                if projected_upstreams:
                    health["upstreams"] = projected_upstreams
            if health:
                summary["health"] = health
            if not isinstance(value.get("ready"), bool):
                continue
        if not isinstance(value.get("ready"), bool):
            continue
        readiness: dict[str, Any] = {"ready": value["ready"]}
        status = value.get("status")
        if isinstance(status, str) and status in {"ready", "degraded", "initializing"}:
            readiness["status"] = status
        reason = value.get("reason")
        if reason == "ready":
            readiness["reason"] = "ready"
        elif reason == "upstream_unavailable":
            readiness["reason"] = "upstream_unavailable"
            ids = value.get("unavailableUpstreams")
            if isinstance(ids, list):
                allowed_ids = [item for item in ids if isinstance(item, str) and item in UPSTREAMS]
                if allowed_ids:
                    readiness["unavailableUpstreams"] = allowed_ids
        elif isinstance(reason, str) and reason.startswith("upstream_unavailable:"):
            ids = [part for part in reason.partition(":")[2].split(",") if part in UPSTREAMS]
            readiness["reason"] = "upstream_unavailable"
            if ids:
                readiness["unavailableUpstreams"] = ids
        components = value.get("components")
        if isinstance(components, dict):
            projected = {}
            for key, component in components.items():
                if not safe_check_id(key) or not isinstance(component, dict):
                    continue
                item: dict[str, Any] = {}
                if isinstance(component.get("ready"), bool):
                    item["ready"] = component["ready"]
                state = component.get("status")
                if isinstance(state, str) and state in {"up", "down", "ready", "degraded", "initializing"}:
                    item["status"] = state
                if item:
                    projected[key] = item
            if projected:
                readiness["components"] = projected
        summary["readiness"] = readiness
    return summary


def main() -> int:
    parser = argparse.ArgumentParser()
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--file")
    source.add_argument("--command", choices=("status", "doctor"))
    source.add_argument("--stdin", action="store_true")
    parser.add_argument("--platform-root", default="/workspace/kb-e2e")
    parser.add_argument("--source", default="stdin")
    args = parser.parse_args()
    if args.command:
        return safe_projection(args.command, args.platform_root)
    try:
        sample = read_tail(args.file if args.file else None)
    except (FileNotFoundError, UnicodeDecodeError):
        print(json.dumps({"source": args.source, "present": False}, sort_keys=True))
        return 0
    print(json.dumps(safe_log_summary(sample, args.source), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
