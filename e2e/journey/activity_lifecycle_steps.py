"""Activity lifecycle checks using the installed CLI and project MCP."""
from __future__ import annotations

import json
import os
from pathlib import Path
import uuid

from invocations import decode_ux_error_result, decode_ux_success_result, read_ux_cli_result, run_command
from journey_values import journey_value
from kb_invocation import kb_command


class ActivityClient:
    def __init__(self, root: str):
        self.root = Path(root)
        self.cli = journey_value("KB_JOURNEY_CLI_PATH", "")
        if not self.cli or not Path(self.cli).is_file():
            raise ValueError("BLOCKED: installed CLI unavailable for Activity lifecycle")
        self.key = str(uuid.uuid4())

    def call(self, operation: str, data: dict, *, failure: bool = False):
        result = run_command(
            kb_command(["activity", operation, "--input", json.dumps(data), "--json"], executable=self.cli),
            cwd=self.root, env=os.environ.copy(), capture_output=True, text=True, check=False, timeout=30,
        )
        envelope = read_ux_cli_result(result)
        if failure:
            if result.returncode == 0:
                raise ValueError(f"{operation} unexpectedly succeeded")
            return decode_ux_error_result(envelope)
        if result.returncode:
            raise ValueError(f"Activity {operation}: {(result.stderr or result.stdout).strip()}")
        return decode_ux_success_result(envelope)

    def create(self, title: str, **extra):
        return self.call("create", {"source": self.key, "title": title,
                                   "requestKey": str(uuid.uuid4()), **extra})

    def update(self, record, **patch):
        return self.call("update", {"id": record["id"], "expectedVersion": record["version"],
                                    "patch": patch, "requestKey": str(uuid.uuid4())})

    def mcp(self, project: str, token: str, operation: str, data: dict):
        from mcp_project_steps import mcp_call
        status, response = mcp_call(project, 353, "kb-labs__activity_" + operation.replace(".", "_"), data, token)
        envelope = response.get("result", {}).get("structuredContent", {}) if isinstance(response, dict) else {}
        if status != 200 or not envelope.get("ok"):
            raise ValueError(f"MCP {operation} failed: HTTP {status}, {envelope.get('error', {}).get('code')}")
        return envelope["data"]


def _check(fn):
    try:
        fn()
    except (ValueError, KeyError, TypeError, AssertionError) as error:
        return str(error) or "Activity lifecycle assertion failed"
    return None


def activity_child_lifecycle(root: str) -> str | None:
    def check():
        cli = ActivityClient(root)
        parent = cli.create("Lifecycle parent")
        children = [cli.create(f"Child {i}", parentId=parent["id"]) for i in range(10)]
        for index in range(6):
            cli.update(children[index], status="completed")
        cli.update(children[9], status="waiting")
        first = cli.call("children", {"parentId": parent["id"], "pageSize": 100})["records"]
        if sorted(item["status"] for item in first) != sorted(["completed"] * 6 + ["running"] * 3 + ["waiting"]):
            raise ValueError("Child status counts differ from the published tree")
        cli.update(children[6], status="completed")
        conflict = cli.call("update", {"id": children[6]["id"], "expectedVersion": children[6]["version"],
                                      "patch": {"status": "running"}, "requestKey": str(uuid.uuid4())}, failure=True)
        if conflict.get("code") != "KB_ACTIVITY_CONFLICT":
            raise ValueError("A stale child update did not return a conflict")
        if cli.call("read", {"id": parent["id"]})["record"]["status"] != "running":
            raise ValueError("Child completion changed the parent status")
        if cli.call("read", {"id": children[6]["id"]})["record"]["status"] != "completed":
            raise ValueError("A stale update changed the completed child")
    return _check(check)


def activity_recovery(root: str, project: str, token: str) -> str | None:
    def check():
        cli = ActivityClient(root)
        work = cli.create("Recover work")
        snapshot = cli.call("snapshot", {"view": "live", "filters": {"source": cli.key}, "pageSize": 2})
        cursor = snapshot["cursor"]
        waiting = cli.update(work, status="waiting")
        request = cli.call("interaction-open", {"activityId": work["id"], "kind": "text", "prompt": "Continue?",
                                               "inputSchema": {"type": "string", "minLength": 1},
                                               "requestKey": str(uuid.uuid4())})
        answer = {"id": request["id"], "expectedVersion": request["version"], "answer": "continue",
                  "requestKey": str(uuid.uuid4())}
        receipt = cli.call("interaction-answer", answer)
        if cli.call("interaction-answer", answer)["id"] != receipt["id"]:
            raise ValueError("Repeated answer produced another receipt")
        resumed = cli.update(waiting, status="running", progress={"message": "Resumed"})
        completion = {"id": resumed["id"], "expectedVersion": resumed["version"],
                      "patch": {"status": "completed"}, "requestKey": str(uuid.uuid4())}
        completed = cli.call("update", completion)
        if cli.call("update", completion)["version"] != completed["version"]:
            raise ValueError("Repeated completion changed the publisher state")
        # Observe through MCP with bounded pages, and replay the initial cursor.
        first = cli.mcp(project, token, "changes", {"cursor": cursor, "pageSize": 2})
        replay = cli.mcp(project, token, "changes", {"cursor": cursor, "pageSize": 2})
        if first["transitions"] != replay["transitions"]:
            raise ValueError("Replayed changes differ")
        transitions = list(first["transitions"])
        page = first
        for _ in range(100):
            if not page["more"]:
                break
            page = cli.mcp(project, token, "changes", {"cursor": page["cursor"], "pageSize": 2})
            transitions.extend(page["transitions"])
        else:
            raise ValueError("Activity change pagination did not terminate")
        sequences = [item["sequence"] for item in transitions]
        if sequences != sorted(set(sequences)):
            raise ValueError("Change pages were duplicated or out of order")
        lifecycle = [item["type"] for item in transitions if item.get("recordId") == work["id"]]
        if lifecycle != ["activity.waiting", "activity.running", "activity.completed"]:
            raise ValueError("Lifecycle transitions were missing or duplicated")
        if not any(item.get("recordId") == work["id"] and item.get("type") == "activity.completed" for item in transitions):
            raise ValueError("Completion was missing after reconnect")
        if "continue" in json.dumps(transitions):
            raise ValueError("Answer text appeared in the change feed")
    return _check(check)


def activity_filtered_pagination(root: str) -> str | None:
    def check():
        cli = ActivityClient(root)
        work = [cli.create(f"Paged work {i}") for i in range(4)]
        query = {"view": "live", "filters": {"source": cli.key}, "pageSize": 2}
        page = cli.call("snapshot", query)
        cursor = page["cursor"]
        cli.update(work[0], status="completed")
        records = list(page["records"])
        for _ in range(10):
            if not page.get("nextPageToken"):
                break
            page = cli.call("snapshot", {**query, "pageToken": page["nextPageToken"]})
            records.extend(page["records"])
        else:
            raise ValueError("Snapshot pagination did not terminate")
        if len(records) != 4 or {r["id"] for r in records} != {r["id"] for r in work}:
            raise ValueError("Snapshot pages lost or duplicated work")
        changes = cli.call("changes", {"cursor": cursor, "pageSize": 100})
        removed = [item for item in changes["transitions"] if item.get("recordId") == work[0]["id"]
                   and item.get("data", {}).get("removed")]
        history = cli.call("snapshot", {"view": "history", "filters": {"source": cli.key}, "pageSize": 100})
        if len(removed) != 1 or [r["id"] for r in history["records"]].count(work[0]["id"]) != 1:
            raise ValueError("Completed work did not leave Live and enter History once")
    return _check(check)


def activity_retry(root: str) -> str | None:
    def check():
        cli = ActivityClient(root)
        work = cli.create("Retry work", actions=["retry"])
        failed = cli.update(work, status="failed", outcome="failed")
        command = {"id": work["id"], "action": "retry", "expectedVersion": failed["version"],
                   "requestKey": str(uuid.uuid4())}
        receipt = cli.call("control", command)
        repeated = cli.call("control", command)
        if receipt["id"] != repeated["id"] or receipt["status"] != "pending":
            raise ValueError("Retry did not return the original pending command")
        ack = cli.call("control-acknowledge", {"id": receipt["id"], "outcome": "acknowledged",
                                             "requestKey": str(uuid.uuid4())})
        children = cli.call("children", {"parentId": work["id"], "pageSize": 100})["records"]
        if len(children) != 1 or children[0]["id"] != ack.get("attemptId"):
            raise ValueError("Retry did not create exactly one linked attempt")
        if cli.call("read", {"id": work["id"]})["record"]["status"] != "failed":
            raise ValueError("Retry changed the original failure")
    return _check(check)


def activity_unsubscribe(root: str, project: str, token: str) -> str | None:
    def check():
        cli = ActivityClient(root)
        work = cli.create("Subscription work")
        cli.call("subscribe", {"id": work["id"], "requestKey": str(uuid.uuid4())})
        cli.mcp(project, token, "unsubscribe", {"id": work["id"], "requestKey": str(uuid.uuid4())})
        cli.update(work, status="completed")
        subscriptions = cli.call("subscriptions", {"pageSize": 200})["records"]
        notifications = cli.call("notifications", {"pageSize": 200})["records"]
        if any(item.get("id") == work["id"] for item in subscriptions):
            raise ValueError("Unsubscribed activity is still listed")
        if any(item.get("activityId") == work["id"] for item in notifications):
            raise ValueError("Completion generated a notification after unsubscribe")
        if cli.call("read", {"id": work["id"]})["record"]["status"] != "completed":
            raise ValueError("Completion is missing from history")
    return _check(check)
