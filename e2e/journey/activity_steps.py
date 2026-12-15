"""Installed Activity publication and observation across independent CLI processes."""
from __future__ import annotations

import json
import os
import uuid
from pathlib import Path

from invocations import decode_ux_success_result, read_ux_cli_result, run_command
from kb_invocation import kb_command
from journey_values import journey_value


def activity_publication(project_root: str) -> str | None:
    cli = journey_value("KB_JOURNEY_CLI_PATH", "")
    if not cli or not Path(cli).is_file():
        return "BLOCKED: installed CLI unavailable for Activity publication"

    def call(operation: str, data: dict) -> dict:
        result = run_command(
            kb_command(["activity", operation, "--input", json.dumps(data), "--json"], executable=cli),
            cwd=Path(project_root), env=os.environ.copy(), capture_output=True, text=True, check=False, timeout=30,
        )
        if result.returncode:
            raise ValueError(f"activity {operation} failed: {(result.stderr or result.stdout).strip()}")
        return decode_ux_success_result(read_ux_cli_result(result))

    try:
        key = str(uuid.uuid4())
        root = call("create", {"source": "journey", "title": "Prepare release", "requestKey": key})
        read = call("read", {"id": root["id"]})["record"]
        if read["id"] != root["id"] or read["status"] != "running" or not read.get("startedAt"):
            return "Activity root was not visible from a second CLI process"
        children = [
            call("create", {"source": "journey", "title": f"Child {index}", "parentId": root["id"],
                            "requestKey": f"{key}-{index}"})
            for index in range(10)
        ]
        repeated = call("create", {"source": "journey", "title": "Child 0", "parentId": root["id"],
                                   "requestKey": f"{key}-0"})
        page = call("children", {"parentId": root["id"], "pageSize": 100})
        records = page.get("records", page.get("children", []))
        if len({child["id"] for child in children}) != 10 or repeated["id"] != children[0]["id"]:
            return "Activity creation did not preserve distinct children and idempotency"
        if {child["id"] for child in records} != {child["id"] for child in children}:
            return "Activity children do not match the published tree"
    except (ValueError, KeyError, TypeError) as error:
        return str(error)
    return None


def activity_cross_clients(project_root: str, project_id: str, token: str = "") -> str | None:
    from mcp_project_steps import mcp_call
    from project_service_path import project_service_path
    from service_runner import request

    cli = journey_value("KB_JOURNEY_CLI_PATH", "")
    if not cli or not Path(cli).is_file():
        return "BLOCKED: installed CLI unavailable for Activity parity"

    def cli_call(operation: str, data: dict):
        result = run_command(
            kb_command(["activity", operation, "--input", json.dumps(data), "--json"], executable=cli),
            cwd=Path(project_root), env=os.environ.copy(), capture_output=True, text=True, check=False, timeout=30,
        )
        if result.returncode:
            raise ValueError(f"CLI {operation}: {(result.stderr or result.stdout).strip()}")
        return decode_ux_success_result(read_ux_cli_result(result))

    def mcp(operation: str, data: dict):
        name = "kb-labs__activity_" + operation.replace(".", "_")
        status, response = mcp_call(project_id, 353, name, data, token)
        result = response.get("result", {}) if isinstance(response, dict) else {}
        envelope = result.get("structuredContent", {})
        if status != 200 or not envelope.get("ok"):
            raise ValueError(f"MCP {operation} failed with HTTP {status}: {envelope.get('error', {}).get('code')}")
        return envelope["data"]

    try:
        key = str(uuid.uuid4())
        root = cli_call("create", {"source": "journey", "title": "Cross-client root", "requestKey": key})
        child = cli_call("create", {"source": "journey", "title": "Child", "parentId": root["id"], "requestKey": key + "-child"})
        tree = mcp("children", {"parentId": root["id"]})
        if [item["id"] for item in tree["records"]] != [child["id"]]:
            return "MCP did not see the CLI-published child"
        updated = mcp("update", {"id": child["id"], "expectedVersion": child["version"],
                                  "patch": {"progress": {"message": "Working"}}, "requestKey": key + "-update"})
        new_root = mcp("create", {"source": "journey", "title": "MCP root", "requestKey": key + "-mcp"})
        cli_child = cli_call("read", {"id": child["id"]})["record"]
        cli_root = cli_call("read", {"id": new_root["id"]})["record"]
        status, response, _ = request(
            project_service_path(project_id, "rest", "activity/activity.read"), method="POST",
            token=token, payload={"id": child["id"]}, step="Activity project API read",
        )
        api_child = response.get("record", {}) if isinstance(response, dict) else {}
        if status != 200 or any(record.get("version") != updated["version"] for record in (cli_child, api_child)):
            return "CLI, MCP and REST did not agree on the updated version"
        if cli_root["id"] != new_root["id"] or cli_child["parentId"] != root["id"]:
            return "CLI and MCP did not agree on root identity and parentage"
        status, response = mcp_call(project_id, 354, "kb-labs__activity_create", {
            "source": "journey", "title": "Changed payload", "requestKey": key + "-mcp",
        }, token)
        error = response.get("result", {}).get("structuredContent", {}).get("error", {})
        if status != 200 or error.get("code") != "KB_ACTIVITY_CONFLICT":
            return "MCP accepted a changed payload under the original request key"
    except (ValueError, KeyError, TypeError) as error:
        return str(error)
    return None
