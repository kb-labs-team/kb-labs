"""Opt-in installed Analytics parity check for a prepared project fixture."""
from __future__ import annotations

import json
import os
from urllib.parse import urlencode

from invocations import decode_ux_success_result, read_ux_cli_result, run_command
from kb_invocation import kb_command
from mcp_project_steps import mcp_call
from project_service_path import project_service_path

TOOL = "kb-labs-analytics__analytics_report_show"


def _mcp_data(body: object) -> object:
    result = body.get("result") if isinstance(body, dict) else None
    if not isinstance(result, dict) or result.get("isError"):
        raise ValueError("MCP analytics report did not succeed")
    if isinstance(result.get("structuredContent"), dict):
        return decode_ux_success_result(result["structuredContent"])
    content = result.get("content", [])
    text = next((item.get("text") for item in content if isinstance(item, dict) and item.get("type") == "text"), None)
    if not isinstance(text, str):
        raise ValueError("MCP analytics report omitted JSON content")
    return decode_ux_success_result(json.loads(text))


def installed_analytics_report_parity(project_id: str, project_root: str, token: str,
                                      end_date: str, model: str, *, runner=run_command,
                                      request_mcp=mcp_call, request_rest=None) -> str | None:
    """Compare a closed UTC window after the fixture has emitted LLM usage."""
    if request_rest is None:
        from analytics_steps import _request
        request_rest = _request
    for selected_model in (None, model):
        flags = {"days": 7, "endDate": end_date}
        args = ["analytics", "report", "show", "--days", "7", "--end-date", end_date, "--json"]
        if selected_model is not None:
            flags["model"] = selected_model
            args.extend(["--model", selected_model])
        cli = runner(kb_command(args), cwd=project_root, env=os.environ.copy(), timeout=60,
                     capture_output=True, text=True, check=False)
        if cli.returncode != 0:
            return f"Analytics CLI report failed with exit {cli.returncode}"
        try:
            expected = decode_ux_success_result(read_ux_cli_result(cli))
            mcp_flags = {**flags, "end-date": flags["endDate"]}
            del mcp_flags["endDate"]
            status, body = request_mcp(project_id, 1219, TOOL, mcp_flags, token)
            if status != 200:
                return f"Analytics MCP report returned HTTP {status}"
            actual = _mcp_data(body)
            path = project_service_path(project_id, "rest", "plugins/analytics/report?" + urlencode(flags))
            status, rest = request_rest("GET", path, token=token)
            if status != 200:
                return f"Analytics REST report returned HTTP {status}"
            if not isinstance(expected, dict) or not expected.get("current", {}).get("calls"):
                return "Analytics fixture did not produce LLM calls in the selected window"
            if actual != expected or rest != expected:
                return f"Analytics report differs between CLI, MCP and REST for model {selected_model!r}"
        except (ValueError, KeyError, TypeError) as error:
            return f"Analytics report returned an invalid result: {error}"
    return None
