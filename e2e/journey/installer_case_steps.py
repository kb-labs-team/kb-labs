"""Additional install, repair, and request-selection case claims."""
from __future__ import annotations

from kb_invocation import kb_command
from journey_values import journey_value

import json
import hashlib
import base64
import copy
import ipaddress
import errno
import os
import platform
import re
import shutil
import shlex
import socket
import stat
import sys
import tempfile
import tarfile
import threading
import time
import urllib.request
from contextlib import contextmanager
from pathlib import Path, PurePosixPath
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from typing import Callable, Mapping, Sequence
from urllib.parse import urlsplit
from invocations import BackgroundCommand, start_background_command

from platform_update_steps import _json_command
from release_index import stable_platform_version
from installed_fixture import (
    active_path,
    add_installed_manifest_requirement as _add_installed_manifest_requirement,
    cleanup_fixture_root as cleanup_installer_fixture_root,
    install_fixture_root as _seed_installed_fixture,
    installed_fixture as _installed_fixture,
    inject_existing_fault,
    installed_path,
    layout_relative,
    layout_value,
    stop_fixture_host as stop_installer_fixture_host,
    unused_loopback_gateway_url,
)
from invocations import (
    CompletedProcess,
    decode_ux_error_result,
    decode_ux_success_result,
    read_kb_create_cli_result,
    catalogued_error_hint,
    catalogued_error_message,
    open_http,
    read_ux_cli_result,
    read_ux_http_result,
    read_ux_cli_stream,
    run_command as evidence_run_command,
    run_pty_command,
    store_report_secret,
)
import jsonl
from journey_resources import (installer_case_fixture_root, installer_scenario_resources,
                               active_platform_root,
                               preserved_fixture_roots,
                               register_preserved_fixture_root,
                               resource_root, snapshot_tree, workspace_resource)
from commit_fixture import (candidate_commit_fixture_version,
                             commit_fixture_source_version)
from service_port_assertions import (assert_managed_root_offset, assert_root_offset, service_ports,
                                     service_transport_ports, service_transport_urls)
from journey_selection import JourneySelection
from npm_candidate_fault_proxy import NpmCandidateFaultProxy
from project_service_path import project_service_path
from service_steps import Journey

CommandRunner = Callable[..., CompletedProcess]

def optional_component_selection_prompts(transcript: str) -> list[str]:
    """Return interactive prompts that expose the optional component choices."""
    without_ansi = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", transcript)
    before_plan = without_ansi.split("Plan:", 1)[0]
    prompt_lines = [line.strip() for line in before_plan.splitlines()
                    if re.search(r"\[[^\]\n]*\].*:\s*$", line)]
    optional_words = re.compile(r"\b(?:workflow|mcp)\b|\bstudio\b(?!\s+access)", re.IGNORECASE)
    return [line for line in prompt_lines if optional_words.search(line)]


def assert_s348_default_adapter_rows(rows: Mapping[str, Mapping[str, object]]) -> None:
    """Check the no-config provider set that the local CLI-only release profile promises."""
    expected_defaults = {
        "storage": "@kb-labs/adapters-fs",
        "documentDatabase": "@kb-labs/adapters-sqlite",
        "kvStore": "@kb-labs/adapters-sqlite/kv",
        "analytics": "@kb-labs/adapters-analytics-sqlite",
        "eventBus": "@kb-labs/adapters-eventbus-cache",
        "cache": "@kb-labs/adapters-state-broker",
        "logger": "@kb-labs/adapters-pino",
        "logs": "HybridLogReader",
        "llm": "@kb-labs/adapters-openai",
        "embeddings": "@kb-labs/adapters-openai/embeddings",
        "vectorStore": "@kb-labs/adapters-sqlite/vector-store",
        "invoke": "InMemoryInvoke",
        "artifacts": "InMemoryArtifacts",
        "notifier": "InMemoryNotifier",
    }
    for slot, implementation in expected_defaults.items():
        row = rows.get(slot)
        if not isinstance(row, Mapping) or row.get("implementation") != implementation:
            actual = row.get("implementation") if isinstance(row, Mapping) else None
            raise RuntimeError(f"{slot} does not use its built-in default {implementation}; got {actual!r}")

    persistent_slots = (
        "storage", "cache", "logger", "analytics", "eventBus", "documentDatabase",
        "kvStore", "logs", "llm", "embeddings", "vectorStore",
    )
    for slot in persistent_slots:
        if rows[slot].get("mode") != "real":
            raise RuntimeError(f"persistent built-in slot {slot} fell back to {rows[slot].get('mode')!r}")

    local_slots = ("storage", "cache", "logger", "analytics", "eventBus", "documentDatabase",
                   "kvStore", "logs", "vectorStore")
    for slot in local_slots:
        if rows[slot].get("networkRequired") is not False:
            raise RuntimeError(f"local built-in slot {slot} reports an external network dependency")

    for slot in ("invoke", "artifacts", "notifier", "config"):
        if rows[slot].get("mode") != "inmemory":
            raise RuntimeError(f"in-process built-in slot {slot} reports mode {rows[slot].get('mode')!r}")

    for slot in ("llm", "embeddings"):
        row = rows[slot]
        if (row.get("networkRequired") is not True
                or row.get("credentialsStatus") != "missing"
                or row.get("missingCredentials") != ["OPENAI_API_KEY"]):
            raise RuntimeError(f"{slot} does not report its separate missing OpenAI credential")

    config = rows.get("config")
    if not isinstance(config, Mapping) or config.get("mode") != "inmemory" or not config.get("implementation"):
        raise RuntimeError("config does not use its local in-process default")
    snapshot_manager = rows.get("snapshotManager")
    if not isinstance(snapshot_manager, Mapping) or snapshot_manager.get("mode") != "unconfigured":
        raise RuntimeError("snapshotManager must remain unconfigured")


def assert_s348_openai_credential_warnings(findings: Sequence[Mapping[str, object]]) -> None:
    warning_paths = {
        finding.get("path") for finding in findings
        if finding.get("code") == "KB_ADAPTER_CREDENTIALS_MISSING"
        and finding.get("severity") == "warning"
        and "OPENAI_API_KEY" in json.dumps(finding)
    }
    expected_paths = {
        "/platform/adapterOptions/llm/apiKey",
        "/platform/adapterOptions/embeddings/apiKey",
    }
    if warning_paths != expected_paths:
        raise RuntimeError(f"doctor did not report both optional OpenAI credential warnings: {findings!r}")


def assert_s353_marketplace_install_provenance(receipt: Mapping[str, object]) -> None:
    """Match every selected sealed Marketplace default to its installed receipt record."""
    plan = receipt.get("plan")
    pins = plan.get("marketplaceDefaults") if isinstance(plan, Mapping) else None
    installs = receipt.get("marketplaceInstalls")
    if not isinstance(pins, list) or not pins or not isinstance(installs, list):
        raise RuntimeError("installed receipt omitted Marketplace default pins or provenance records")
    records_by_id = {record.get("id"): record for record in installs
                     if isinstance(record, Mapping) and isinstance(record.get("id"), str)}
    if len(records_by_id) != len(installs) or len(pins) != len({
            pin.get("id") for pin in pins if isinstance(pin, Mapping)}):
        raise RuntimeError("installed receipt contains duplicate Marketplace default pins or provenance records")
    pin_ids = {pin.get("id") for pin in pins if isinstance(pin, Mapping)}
    if set(records_by_id) != pin_ids:
        raise RuntimeError("installed Marketplace provenance does not cover exactly the sealed default pins")
    for pin in pins:
        if not isinstance(pin, Mapping) or not isinstance(pin.get("id"), str):
            raise RuntimeError("installed plan contains an invalid Marketplace default pin")
        record = records_by_id.get(pin["id"])
        source = pin.get("source")
        expected_source = source.get("kind") if isinstance(source, Mapping) else None
        expected_source_url = source.get("url") if isinstance(source, Mapping) else None
        if (not isinstance(record, Mapping)
                or record.get("package") != pin.get("package")
                or record.get("version") != pin.get("version")
                or record.get("sha256") != pin.get("sha256")
                or record.get("integrity") != pin.get("integrity")
                or not isinstance(expected_source, str) or record.get("source") != expected_source
                or not isinstance(expected_source_url, str) or not expected_source_url
                or record.get("sourceUrl") != expected_source_url):
            raise RuntimeError(f"Marketplace provenance does not match the sealed default pin {pin['id']!r}")


def assert_s348_sqlite_defaults_operate(gateway_url: str, *, env: Mapping[str, str], project_id: str) -> None:
    """Prove installed SQLite defaults persist data through the local Platform API."""
    def call(adapter: str, method: str, *args: object) -> object:
        request = urllib.request.Request(
            f"{gateway_url}/platform/v1/{adapter}/{method}",
            data=json.dumps({"args": list(args)}).encode(),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        status, body, _ = open_http(urllib.request.urlopen, request, timeout=30, env=env)
        try:
            envelope = read_ux_http_result(body, status)
            result = decode_ux_success_result(envelope)
        except ValueError as error:
            raise RuntimeError(f"installed {adapter}/{method} returned an invalid platform result") from error
        if status != 200:
            raise RuntimeError(f"installed {adapter}/{method} returned HTTP {status}")
        return result

    marker = f"s348-{project_id}"
    collection = f"journey_{project_id.replace('-', '_')}_documents"
    call("documentDatabase", "ensureCollection", collection)
    inserted = call("documentDatabase", "insertOne", collection, {"marker": marker, "value": "persisted"})
    if not isinstance(inserted, dict) or not isinstance(inserted.get("id"), str):
        raise RuntimeError("installed documentDatabase default did not return the inserted document ID")
    stored = call("documentDatabase", "findById", collection, inserted["id"])
    if not isinstance(stored, dict) or stored.get("marker") != marker or stored.get("value") != "persisted":
        raise RuntimeError("installed documentDatabase default did not read back the inserted document")

    event_type = f"journey.s348.default.{project_id}"
    call("analytics", "track", event_type, {"marker": marker})
    events = call("analytics", "getEvents", {"type": event_type, "limit": 10})
    event_rows = events.get("events", []) if isinstance(events, dict) else []
    if not any(isinstance(event, dict) and event.get("type") == event_type
               and isinstance(event.get("payload"), dict)
               and event["payload"].get("marker") == marker for event in event_rows):
        raise RuntimeError("installed analytics default did not read back the tracked event")


def optional_component_selection_matrix() -> tuple[tuple[str, ...], ...]:
    """The complete public selection matrix, including the supported empty profile."""
    return ((), ("workflow",), ("mcp",), ("studio",),
            ("workflow", "mcp"), ("workflow", "studio"),
            ("mcp", "studio"), ("workflow", "mcp", "studio"))


@contextmanager
def _temporary_installed_component_home(prefix: str, parent: Path):
    """Keep a failed native S-348 installation available for owner-verified teardown."""
    home = Path(tempfile.mkdtemp(prefix=prefix, dir=parent)).resolve()
    try:
        yield str(home)
    except BaseException:
        native_root = journey_value("KB_JOURNEY_NATIVE_ROOT", "")
        current_name = Path(layout_value("currentLink")).name
        host_state = Path(layout_value("hostStateDirectory"))
        receipt_present = any(current.is_symlink()
                              and (current / ".kb" / "v2" / "receipt.json").is_file()
                              for current in home.rglob(current_name))
        pid_present = any(record.parent == record.parents[len(host_state.parts)] / host_state
                          for record in home.rglob("host.pid")
                          if len(record.parents) > len(host_state.parts))
        if native_root and (receipt_present or pid_present):
            register_preserved_fixture_root(home)
        raise
    finally:
        if home not in preserved_fixture_roots():
            shutil.rmtree(home, ignore_errors=False)


def component_profile_cli_command(platform_root: Path, args: Sequence[str]) -> list[str]:
    """Address the CLI installed in this profile rather than relying on a shared PATH shim."""
    executable = active_platform_root(platform_root) / ".kb/v2/bin/kb"
    if not executable.is_file():
        raise RuntimeError(f"installed component profile CLI is missing: {executable}")
    return [str(executable), *args]


def studio_component_browser_profile(components: Sequence[str]) -> str | None:
    """Return the Studio browser profile explicitly required by S-348."""
    selected = set(components)
    if selected == {"studio"}:
        return "studio-only"
    if selected == {"workflow", "studio"}:
        return "workflow-studio"
    if selected == {"workflow", "mcp", "studio"}:
        return "all"
    return None


def loopback_gateway_origin(health_url: str) -> str:
    """Validate the installer's health URL before the Journey contacts its host."""
    if not isinstance(health_url, str):
        raise ValueError("Gateway health URL must be a string")
    parsed = urlsplit(health_url)
    try:
        hostname = parsed.hostname
        port = parsed.port
    except ValueError as error:
        raise ValueError("Gateway health URL has an invalid authority") from error
    if (parsed.scheme not in {"http", "https"} or not hostname or not parsed.netloc
            or parsed.username is not None or parsed.password is not None
            or port is None or not 1 <= port <= 65535):
        raise ValueError("Gateway health URL must be an HTTP(S) loopback URL with a valid port")
    try:
        is_loopback = ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        is_loopback = hostname.lower().rstrip(".") == "localhost"
    if not is_loopback:
        raise ValueError("Gateway health URL host must be loopback")
    return f"{parsed.scheme}://{parsed.netloc}"


def selected_component_service_ids(platform_bundle: dict, components: Sequence[str]) -> set[str]:
    """Resolve selected and baseline services through the sealed default graph."""
    metadata = platform_bundle.get("serviceSelection", {})
    baseline = metadata.get("baselineServices", [])
    optional = metadata.get("optionalComponents", {})
    profiles = platform_bundle.get("profiles", {})
    default_graph = profiles.get("default", {}) if isinstance(profiles, dict) else {}
    services = default_graph.get("services", []) if isinstance(default_graph, dict) else []
    service_by_id = {row.get("id"): row for row in services if isinstance(row, dict)}
    roots = list(baseline)
    for component in components:
        roots.extend(optional[component])
    selected: set[str] = set()
    active: set[str] = set()

    def include(service_id: str) -> None:
        if service_id in active:
            raise RuntimeError(f"sealed default service graph contains a cycle at {service_id}")
        if service_id in selected:
            return
        service = service_by_id.get(service_id)
        if not isinstance(service, dict):
            raise RuntimeError(f"sealed service selection references unknown service {service_id}")
        active.add(service_id)
        selected.add(service_id)
        for dependency in service.get("dependsOn", []):
            include(dependency)
        active.remove(service_id)

    for service_id in roots:
        include(service_id)
    return selected


def component_profile_environment(base: Mapping[str, str], home: Path, project: Path,
                                  label: str, registry: str) -> dict[str, str]:
    """Build a profile env that cannot inherit another Journey project or platform."""
    if not registry:
        raise RuntimeError("component selection requires the candidate npm registry URL")
    home = Path(home).expanduser().resolve()
    project = Path(project).expanduser().resolve()
    child_env = dict(base)
    child_env.update({
        "HOME": str(home),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "KB_JOURNEY_HOME_LABEL": label,
        "KB_PROJECT_ROOT": str(project),
        "NPM_CONFIG_REGISTRY": registry,
        "npm_config_registry": registry,
    })
    for key in ("KB_HOME", "KB_PLATFORM_ROOT", "KB_PROJECT_ID", "KB_NET_OFFSET", "OPENAI_API_KEY"):
        child_env.pop(key, None)
    child_env["PATH"] = str(home / ".local" / "bin") + os.pathsep + child_env.get("PATH", "")
    return child_env


def start_historical_workflow_port_holder(port: int = 7778) -> BackgroundCommand | None:
    """Start an unrelated child listener, or preserve an existing listener untouched."""
    source = (
        "import socket, sys, time\n"
        "listener = socket.socket()\n"
        "try:\n"
        "    listener.bind(('127.0.0.1', int(sys.argv[1])))\n"
        "    listener.listen(1)\n"
        "except OSError as error:\n"
        "    print(f'bind-error:{error.errno}', flush=True)\n"
        "    raise SystemExit(0)\n"
        "print('listening', flush=True)\n"
        "time.sleep(3600)\n"
    )
    process = start_background_command([sys.executable, "-c", source, str(port)])
    if process.wait_for_output("listening", timeout=5):
        if process.poll() is not None:
            process.wait(timeout=5)
            raise RuntimeError("historical Workflow-port holder exited after reporting readiness")
        return process
    if process.poll() is None:
        process.stop(timeout=5)
    else:
        process.wait(timeout=5)
    output = "".join(process.lines)
    if f"bind-error:{errno.EADDRINUSE}" in output:
        return None
    raise RuntimeError(f"historical Workflow-port holder did not start safely: {output}")


def stop_historical_workflow_port_holder(process: BackgroundCommand | None) -> None:
    """Stop only the child listener created by start_historical_workflow_port_holder."""
    if process is not None:
        process.stop(timeout=5)


def gateway_graph_port(plan: dict, label: str) -> int:
    """Read the externally allocated Gateway port without treating service metadata as listeners."""
    services = plan.get("serviceGraph", {}).get("services", [])
    gateway_rows = [item for item in services if isinstance(item, dict) and item.get("id") == "gateway"]
    if len(gateway_rows) != 1:
        raise RuntimeError(f"{label} must contain exactly one Gateway service")
    gateway_port = gateway_rows[0].get("port")
    if not isinstance(gateway_port, int) or gateway_port <= 0:
        raise RuntimeError(f"{label} Gateway must have an allocated external port")
    return gateway_port


def assert_unselected_capability_absent(status: int, body: bytes, capability: str,
                                        *, expected_error_code: str | None = None) -> None:
    """Require an absent capability to be unroutable, rather than unauthenticated or unhealthy."""
    if status != 404:
        raise RuntimeError(f"unselected {capability} capability returned HTTP {status}, expected 404")
    if expected_error_code is not None:
        try:
            envelope = read_ux_http_result(body, status)
            error = decode_ux_error_result(envelope)
        except ValueError as failure:
            raise RuntimeError(f"unselected {capability} route returned no typed 404 envelope") from failure
        if error.get("code") != expected_error_code:
            raise RuntimeError(f"unselected {capability} route returned {error.get('code')!r}, "
                               f"expected {expected_error_code}")


def run_installed_component_selection_matrix_step(*, launcher: str, stable_index: Path,
                                                   platform_root: Path,
                                                   selection: JourneySelection | None,
                                                   env: Mapping[str, str] | None,
                                                   registry: str) -> Journey:
    """Install each public component selection into its own HOME and root."""
    journey = Journey("local", "installed-component-selection-matrix", selection=selection)

    def install_and_inspect_matrix() -> None:
        if env is None or "HOME" not in env:
            raise RuntimeError("installed component selection requires the isolated Journey environment")
        try:
            index = json.loads(Path(stable_index).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError("could not read the sealed release index for component selection") from error
        bundles = index.get("platforms", []) if isinstance(index, dict) else []
        platform_bundle = next((item for item in bundles if isinstance(item, dict)
                                and item.get("serviceSelection")), None)
        metadata = platform_bundle.get("serviceSelection") if isinstance(platform_bundle, dict) else None
        if not isinstance(metadata, dict):
            raise RuntimeError("sealed release index does not declare serviceSelection metadata")
        baseline = metadata.get("baselineServices")
        optional = metadata.get("optionalComponents")
        if (not isinstance(baseline, list) or not all(isinstance(item, str) for item in baseline)
                or not isinstance(optional, dict)):
            raise RuntimeError("sealed release index has invalid serviceSelection metadata")

        selections = optional_component_selection_matrix()
        for profile_index, components in enumerate(selections):
            with _temporary_installed_component_home(f"s348-profile-{profile_index}-",
                                                      Path(env["HOME"])) as isolated_home:
                home = Path(isolated_home)
                root = home / "platform"
                project = home / "project"
                project.mkdir()
                child_env = component_profile_environment(
                    env, home, project, f"s348-profile-{profile_index}", registry)
                answered: set[str] = set()

                def answer_prompts(transcript: str) -> str | None:
                    answers = (
                        ("Scenario [", "\n"),
                        ("Platform channel [", "\n"),
                        ("Optional components [", ", ".join(components) + "\n"),
                        ("Studio access [", "\n"),
                        ("Plugins (comma-separated IDs; blank for none)", "\n"),
                        ("Adapters (comma-separated IDs; blank for automatic providers)", "\n"),
                    )
                    for prefix, answer in answers:
                        if prefix in transcript and prefix not in answered:
                            answered.add(prefix)
                            return answer
                    return None

                historical_workflow_process = start_historical_workflow_port_holder()

                try:
                    completed, _ = run_pty_command(
                        [launcher, "install", "--index", str(stable_index),
                         "--platform-root", str(root), "--project-root", str(project)],
                        env=child_env, timeout=1200, on_output=answer_prompts,
                        raise_on_timeout=False)
                    transcript = completed.stdout or ""
                    if completed.returncode != 0:
                        raise RuntimeError(f"interactive install for {components!r} failed with "
                                           f"exit {completed.returncode}: {transcript[-1800:]}")
                    receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
                    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                    plan = receipt.get("plan", {})
                    request = plan.get("request", {})
                    canonical_components = sorted(components)
                    if request.get("components") != canonical_components:
                        raise RuntimeError(f"{components!r} install receipt recorded components "
                                           f"{request.get('components')!r}")
                    component_patch = next((item for item in plan.get("configPatches", [])
                                            if isinstance(item, dict)
                                            and item.get("path") == "/platform/components"), None)
                    if (not isinstance(component_patch, dict)
                            or json.loads(component_patch.get("json", "null")) != canonical_components):
                        raise RuntimeError(f"{components!r} install plan did not preserve the explicit selection in config")
                    if (receipt.get("projectCanonicalPath") != str(project.resolve())
                            or not receipt.get("projectId")):
                        raise RuntimeError(f"{components!r} install receipt omitted its registered project")
                    service_ids = {row.get("id") for row in plan.get("serviceGraph", {}).get("services", [])
                                   if isinstance(row, dict)}
                    expected_services = selected_component_service_ids(platform_bundle, components)
                    if service_ids != expected_services:
                        raise RuntimeError(f"{components!r} install service graph {sorted(service_ids)!r} "
                                           f"does not match selection {sorted(expected_services)!r}")

                    cli_version = evidence_run_command(
                        component_profile_cli_command(root, ["--version"]), env=child_env, timeout=60)
                    if cli_version.returncode != 0 or not (cli_version.stdout or "").strip():
                        raise RuntimeError(f"CLI is unavailable after {components!r} install")
                    auth_status = evidence_run_command(
                        component_profile_cli_command(root, ["auth", "status", "--json"]),
                        env=child_env, timeout=60)
                    auth_data = decode_ux_success_result(read_ux_cli_result(auth_status))
                    sessions = auth_data.get("sessions", [])
                    if (auth_status.returncode != 0 or not isinstance(sessions, list) or not sessions
                            or sessions[0].get("authenticated") is not False):
                        raise RuntimeError(f"{components!r} install did not retain unauthenticated local CLI state")

                    workflow_help = evidence_run_command(
                        component_profile_cli_command(root, ["workflow", "--help"]),
                        cwd=str(project), env=child_env, timeout=60)
                    workflow_available = workflow_help.returncode == 0
                    if workflow_available != ("workflow" in components):
                        raise RuntimeError(f"{components!r} selection produced workflow CLI availability="
                                           f"{workflow_available}")

                    doctor = evidence_run_command([launcher, "doctor", "--platform-root", str(root), "--json"],
                                                  env=child_env, timeout=180)
                    doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
                    if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                            or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
                        raise RuntimeError(f"{components!r} install did not pass installed doctor")

                    local_access_patch = next((item for item in plan.get("configPatches", [])
                                               if isinstance(item, dict)
                                               and item.get("path") == "/gateway/access/mode"), None)
                    if (not isinstance(local_access_patch, dict)
                            or json.loads(local_access_patch.get("json", "null")) != "local"):
                        raise RuntimeError(f"{components!r} install did not resolve the local no-login scope")
                    health_url = plan.get("host", {}).get("healthUrl")
                    try:
                        gateway_url = loopback_gateway_origin(health_url or "")
                    except ValueError:
                        raise RuntimeError(f"{components!r} plan omitted a loopback host health URL")
                    parsed_health = urlsplit(health_url)
                    project_id = receipt.get("projectId")
                    if not isinstance(project_id, str) or not project_id:
                        raise RuntimeError(f"{components!r} install receipt omitted its registered project ID")
                    child_env["KB_PROJECT_ID"] = project_id

                    # The baseline REST route starts the registered project's runtime. All
                    # missing-capability probes below use the same local, tokenless scope.
                    rest_path = project_service_path(project_id, "rest", "health")
                    rest_request = urllib.request.Request(gateway_url + rest_path)
                    if "Authorization" in rest_request.headers:
                        raise RuntimeError("S-348 local runtime trigger unexpectedly sent authorization")
                    rest_status, rest_body, _ = open_http(
                        urllib.request.urlopen, rest_request, timeout=60, env=child_env)
                    if rest_status != 200:
                        raise RuntimeError(f"registered local project runtime did not start: GET {rest_path} "
                                           f"returned HTTP {rest_status}")
                    try:
                        read_ux_http_result(rest_body, rest_status)
                    except ValueError as error:
                        raise RuntimeError("registered local project runtime health returned no UX envelope") from error

                    workflow_run_ids: dict[str, str] = {}
                    if "workflow" in components:
                        from workflow_steps import (_run_id, _terminal_run, _wait_for_workflow_fixtures,
                                                    _workflow_run_jobs, prepare_workflow_fixtures)

                        prepare_workflow_fixtures(project, include_command_fixture=True)
                        _wait_for_workflow_fixtures(env=child_env, cwd=project,
                                                    clock=time.monotonic, sleep=time.sleep)
                        success_envelope = evidence_run_command(
                            ["kb", "workflow", "run", "--workflow-id=journey-hello",
                             '--input={"message":"s348-selected"}', "--json"],
                            cwd=str(project), env=child_env, timeout=120)
                        if success_envelope.returncode != 0:
                            raise RuntimeError(f"selected Workflow profile could not start the success fixture: "
                                               f"{(success_envelope.stdout or '')[-800:]}")
                        success_data = decode_ux_success_result(read_ux_cli_result(success_envelope))
                        success_id = _run_id(success_data)
                        success_detail = _terminal_run(success_id, env=child_env, cwd=project)
                        success_steps = [step for job in _workflow_run_jobs(
                            success_detail, "kb workflow runs view --json=all") for step in job["steps"]]
                        if (success_detail.get("status") != "success"
                                or not any("s348-selected" in json.dumps(step.get("outputs", {}))
                                           or "s348-selected" in str(step.get("output", ""))
                                           for step in success_steps)):
                            raise RuntimeError(f"selected Workflow success fixture did not complete as expected: "
                                               f"{success_detail!r}")

                        failure_envelope = evidence_run_command(
                            ["kb", "workflow", "run", "--workflow-id=journey-fails", "--json"],
                            cwd=str(project), env=child_env, timeout=120)
                        if failure_envelope.returncode != 0:
                            raise RuntimeError(f"selected Workflow profile could not start the failure fixture: "
                                               f"{(failure_envelope.stdout or '')[-800:]}")
                        failure_data = decode_ux_success_result(read_ux_cli_result(failure_envelope))
                        failure_id = _run_id(failure_data)
                        failure_detail = _terminal_run(failure_id, env=child_env, cwd=project)
                        failure_steps = [step for job in _workflow_run_jobs(
                            failure_detail, "kb workflow runs view --json=all") for step in job["steps"]
                            if step.get("status") == "failed"]
                        failure_message = str(failure_steps[0].get("error", {}).get("message", "")) \
                            if failure_steps and isinstance(failure_steps[0].get("error"), dict) else ""
                        if (failure_detail.get("status") != "failed" or not failure_steps
                                or "exit code 23" not in failure_message):
                            raise RuntimeError(f"selected Workflow failure fixture omitted its catalogued error: "
                                               f"{failure_detail!r}")
                        workflow_run_ids = {"success": success_id, "failure": failure_id}

                    if "mcp" in components:
                        from service_runner import prepare_mcp_projects, request_mcp
                        from mcp_project_steps import cli_mcp_read_parity
                        from mcp_tool_names import commit_tool
                        from unittest.mock import patch

                        if not registry:
                            raise RuntimeError("MCP component checks require the installed Journey package registry")
                        (home / ".npmrc").write_text(f"registry={registry}\n", encoding="utf-8")
                        child_env.update({
                            "NPM_CONFIG_REGISTRY": registry,
                            "KB_JOURNEY_PLATFORM_ROOT": str(root),
                            "KB_JOURNEY_PROJECT_FIXTURES_FILE": str(home / "project-fixtures.json"),
                            "GATEWAY_URL": gateway_url,
                        })
                        store_report_secret(child_env, "OPENAI_API_KEY", "kb-labs-s348-mock-key",
                                            "S-348 optional MCP fixture key")
                        git_init = evidence_run_command(["git", "init", "-q", str(project)],
                                                       cwd=str(home), env=child_env, timeout=30)
                        if git_init.returncode != 0:
                            raise RuntimeError("could not initialize the MCP profile's disposable project fixture")
                        staged_fixture = project / "s348-commit-fixture.md"
                        staged_fixture.write_text("S-348 selected MCP component fixture.\n", encoding="utf-8")
                        git_add = evidence_run_command(["git", "-C", str(project), "add", staged_fixture.name],
                                                      cwd=str(project), env=child_env, timeout=30)
                        if git_add.returncode != 0:
                            raise RuntimeError("could not stage the MCP profile's deterministic Commit plan input")
                        try:
                            with patch.dict(os.environ, child_env):
                                prepare_mcp_projects(str(project), registry, child_env, evidence_run_command)
                                initialize_status, initialized, _ = request_mcp(
                                    project_service_path(project_id, "mcp"), step="S-348.4 MCP initialize",
                                    payload={"jsonrpc": "2.0", "id": 3484, "method": "initialize",
                                             "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                                                        "clientInfo": {"name": "kb-labs-s348", "version": "1.0"}}})
                                if (initialize_status != 200 or not isinstance(initialized, dict)
                                        or not isinstance(initialized.get("result"), dict)):
                                    raise RuntimeError("selected project MCP endpoint did not initialize")
                                list_status, listed, _ = request_mcp(
                                    project_service_path(project_id, "mcp"), step="S-348.4 MCP tools/list",
                                    payload={"jsonrpc": "2.0", "id": 3485, "method": "tools/list", "params": {}})
                                tools = listed.get("result", {}).get("tools", []) if isinstance(listed, dict) else []
                                tool_name = commit_tool("commit plan show")
                                if (list_status != 200 or not isinstance(tools, list)
                                        or not any(isinstance(tool, dict) and tool.get("name") == tool_name
                                                   for tool in tools)):
                                    raise RuntimeError(f"selected project MCP catalog omitted {tool_name}")
                                parity_error = cli_mcp_read_parity(project_id, "", str(project))
                                if parity_error:
                                    raise RuntimeError(f"selected MCP Commit plan call did not match CLI: {parity_error}")
                        except Exception as error:
                            raise RuntimeError(f"selected MCP project fixture failed: {error}") from error

                    profile = studio_component_browser_profile(components)
                    if profile is not None:
                        from studio_steps import playwright_case_passed, run_studio_browser_step

                        other_project = home / "other-project"
                        other_project.mkdir()
                        other_registration = evidence_run_command(
                            ["kb", "project", "add", str(other_project), "--json"],
                            cwd=str(project), env=child_env, timeout=120)
                        if other_registration.returncode != 0:
                            raise RuntimeError("could not register a second project for the Studio selection check")
                        other_payload = decode_ux_success_result(read_ux_cli_result(other_registration))
                        other_id = other_payload.get("project", {}).get("id")
                        if not isinstance(other_id, str) or not other_id or other_id == project_id:
                            raise RuntimeError("Studio project-selection fixture did not register a distinct project")
                        studio_env = dict(child_env)
                        studio_env.update({
                            "GATEWAY_URL": gateway_url,
                            "KB_ACCESS_MODE": "local",
                            "KB_STUDIO_COMPONENT_SELECTION_PROFILE": profile,
                            "KB_STUDIO_FRESH_HOST_JOURNEY": "1",
                            "KB_STUDIO_FIRST_TIER_JOURNEY": "1",
                            "KB_STUDIO_PROJECT_ID": project_id,
                            "KB_STUDIO_PROJECT_NAME": project.name,
                            "KB_STUDIO_OTHER_PROJECT_ID": other_id,
                        })
                        if profile == "all":
                            studio_env["KB_STUDIO_PROJECT_A_HEALTHY_RUN_ID"] = workflow_run_ids["success"]
                            studio_env["KB_STUDIO_DIAGNOSTIC_RUN_ID"] = workflow_run_ids["failure"]
                        studio_json = home / "studio-component-selection.json"
                        studio_env.update({
                            "KB_STUDIO_PLAYWRIGHT_JSON": str(studio_json),
                            "KB_STUDIO_PLAYWRIGHT_OUTPUT_DIR": str(home / "studio-component-selection-results"),
                        })
                        studio_selector = ("Studio-only profile selects a registered project"
                                           if profile == "studio-only"
                                           else "all selected capabilities expose successful and catalogued failed")
                        passed, _, message = run_studio_browser_step(
                            ["/opt/kb-studio-playwright/node_modules/.bin/playwright", "test",
                             "--config=/opt/kb-studio-playwright/playwright.config.mjs",
                             "--grep", studio_selector],
                            studio_env, home / "studio-component-selection-report.json", "local", True,
                            cases=["S-348.4"], timeout=300, step_name=f"Studio {profile} component selection")
                        if not passed or not playwright_case_passed(studio_json, "S-348.4"):
                            raise RuntimeError(f"selected Studio profile did not pass its browser check: {message}")

                    if "workflow" not in components:
                        workflow_path = project_service_path(project_id, "workflow", "health")
                        workflow_request = urllib.request.Request(gateway_url + workflow_path)
                        if "Authorization" in workflow_request.headers:
                            raise RuntimeError("S-348 local workflow absence probe unexpectedly sent authorization")
                        status, body, _ = open_http(
                            urllib.request.urlopen, workflow_request, timeout=30, env=child_env)
                        assert_unselected_capability_absent(
                            status, body, "workflow", expected_error_code="KB_PROJECT_SERVICE_NOT_FOUND")

                    if "mcp" not in components:
                        mcp_path = project_service_path(project_id, "mcp")
                        mcp_request = urllib.request.Request(
                            gateway_url + mcp_path,
                            data=json.dumps({
                                "jsonrpc": "2.0", "id": 1, "method": "initialize",
                                "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                                           "clientInfo": {"name": "kb-labs-s348", "version": "1.0.0"}},
                            }).encode(),
                            headers={"Content-Type": "application/json",
                                     "Accept": "application/json, text/event-stream"},
                            method="POST",
                        )
                        if "Authorization" in mcp_request.headers:
                            raise RuntimeError("S-348 local MCP absence probe unexpectedly sent authorization")
                        status, body, _ = open_http(urllib.request.urlopen, mcp_request,
                                                    timeout=30, env=child_env)
                        assert_unselected_capability_absent(
                            status, body, "project MCP", expected_error_code="KB_PROJECT_SERVICE_NOT_FOUND")

                    if "studio" not in components:
                        studio_request = urllib.request.Request(gateway_url + "/", method="GET")
                        if "Authorization" in studio_request.headers:
                            raise RuntimeError("S-348 local Studio absence probe unexpectedly sent authorization")
                        status, body, _ = open_http(urllib.request.urlopen, studio_request,
                                                    timeout=30, env=child_env)
                        assert_unselected_capability_absent(status, body, "Studio")

                    if not components:
                        from adapter_defaults_steps import _assert_no_project_adapter_config

                        _assert_no_project_adapter_config(project)
                        adapter_list = evidence_run_command(
                            component_profile_cli_command(root, ["adapter", "list", "--json"]),
                            cwd=str(project), env=child_env, timeout=120)
                        adapter_data = decode_ux_success_result(read_ux_cli_result(adapter_list))
                        rows = {row.get("slot"): row for row in adapter_data.get("adapters", [])
                                if isinstance(row, dict)}
                        if adapter_list.returncode != 0:
                            raise RuntimeError("CLI-only project could not list its installed adapter defaults")
                        assert_s348_default_adapter_rows(rows)
                        assert_s348_sqlite_defaults_operate(gateway_url, env=child_env,
                                                            project_id=project_id)
                        findings = doctor_data.get("findings", [])
                        warnings = [item for item in findings if isinstance(item, dict)]
                        assert_s348_openai_credential_warnings(warnings)

                    me_url = f"{parsed_health.scheme}://{parsed_health.netloc}/auth/me"
                    status, body, _ = open_http(urllib.request.urlopen,
                        urllib.request.Request(me_url), timeout=30, env=child_env)
                    profile = json.loads(body)
                    user = profile.get("user", profile) if isinstance(profile, dict) else {}
                    if (status != 200 or (user.get("userId") != "local-admin"
                                          and user.get("handle") != "local-admin")):
                        raise RuntimeError(f"{components!r} local /auth/me did not identify local-admin")
                finally:
                    stop_historical_workflow_port_holder(historical_workflow_process)
                    if installed_path(root, "currentLink").is_symlink():
                        stopped = evidence_run_command([launcher, "stop", "--platform-root", str(root), "--json"],
                                                       env=child_env, timeout=120)
                        if stopped.returncode != 0:
                            raise RuntimeError(f"could not stop temporary S-348 host for {components!r}")

    journey.step("install and verify all eight optional-component profiles",
                 "platform.install", install_and_inspect_matrix,
                 cases=["S-348.1", "S-348.2", "S-348.3", "S-348.4", "S-348.5"],
                 runners=("service-local:explore", "service-secured:explore"))
    return journey


def run_machine_component_selection_step(*, launcher: str, stable_index: Path,
                                         platform_root: Path,
                                         selection: JourneySelection | None,
                                         env: Mapping[str, str] | None,
                                         registry: str) -> Journey:
    """Exercise the installed request/plan/apply/receipt/restart contract for every selection."""
    journey = Journey("local", "machine-component-selection", selection=selection)

    def install_machine_requests() -> None:
        if env is None or "HOME" not in env:
            raise RuntimeError("machine component selection requires an isolated Journey HOME")
        try:
            index = json.loads(Path(stable_index).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError("could not read the sealed release index for machine component selection") from error
        bundles = index.get("platforms", []) if isinstance(index, dict) else []
        platform_bundle = next((item for item in bundles if isinstance(item, dict)
                                and item.get("serviceSelection")), None)
        if not isinstance(platform_bundle, dict):
            raise RuntimeError("sealed release index does not declare serviceSelection metadata")

        def child_environment(home: Path, label: str) -> dict[str, str]:
            (home / ".npmrc").write_text(f"registry={registry}\n", encoding="utf-8")
            child_env = dict(env)
            child_env.update({
                "HOME": str(home),
                "XDG_DATA_HOME": str(home / ".local" / "share"),
                "XDG_CONFIG_HOME": str(home / ".config"),
                "XDG_CACHE_HOME": str(home / ".cache"),
                "KB_JOURNEY_HOME_LABEL": label,
                "NPM_CONFIG_REGISTRY": registry,
                "npm_config_registry": registry,
                "PATH": str(home / ".local" / "bin") + os.pathsep + child_env.get("PATH", ""),
            })
            for key in ("KB_HOME", "KB_PLATFORM_ROOT", "KB_NET_OFFSET", "OPENAI_API_KEY"):
                child_env.pop(key, None)
            return child_env

        def write_request(path: Path, root: Path, project: Path, components: list[str] | None,
                          gateway_url: str) -> None:
            request = {
                "schema": "kb.create/v2",
                "platform": {"channel": "stable"},
                "serviceProfile": "default",
                "source": "registry",
                "policy": "compatible",
                "platformRoot": str(root),
                "projectRoot": str(project),
                "gatewayUrl": gateway_url,
            }
            if components is not None:
                request["components"] = components
            path.write_text(json.dumps(request, sort_keys=True), encoding="utf-8")

        def assert_plan(plan: dict, components: list[str], bundle: dict) -> None:
            canonical_components = sorted(components)
            request = plan.get("request", {})
            if request.get("components") != canonical_components:
                raise RuntimeError(f"machine request {components!r} planned components "
                                   f"{request.get('components')!r}")
            patch = next((item for item in plan.get("configPatches", [])
                          if isinstance(item, dict) and item.get("path") == "/platform/components"), None)
            if (not isinstance(patch, dict)
                    or json.loads(patch.get("json", "null")) != canonical_components):
                raise RuntimeError(f"machine request {components!r} did not preserve its component config patch")
            actual = {row.get("id") for row in plan.get("serviceGraph", {}).get("services", [])
                      if isinstance(row, dict)}
            expected = selected_component_service_ids(bundle, components)
            if actual != expected:
                raise RuntimeError(f"machine request {components!r} graph {sorted(actual)!r} "
                                   f"does not match selection {sorted(expected)!r}")

        selections: tuple[list[str], ...] = tuple(list(items) for items in optional_component_selection_matrix())
        for selection_index, components in enumerate(selections):
            with _temporary_installed_component_home(f"s348-agent-{selection_index}-",
                                                      Path(env["HOME"])) as isolated_home:
                home = Path(isolated_home)
                child_env = child_environment(home, f"s348-agent-{selection_index}")
                root, project = home / "platform", home / "project"
                project.mkdir()
                request_path = home / "install-request.json"
                write_request(request_path, root, project, components,
                              unused_loopback_gateway_url())
                try:
                    planned = evidence_run_command(
                        [launcher, "plan", "--json", "--index", str(stable_index), "--input", str(request_path)],
                        env=child_env, timeout=180)
                    if planned.returncode != 0:
                        raise RuntimeError(f"agent/CI plan for {components!r} failed: "
                                           f"{(planned.stdout or '')[-1600:]} {(planned.stderr or '')[-800:]}")
                    plan_data = decode_ux_success_result(read_kb_create_cli_result("plan", planned))
                    plan = plan_data.get("plan") if isinstance(plan_data, dict) else None
                    if not isinstance(plan, dict):
                        raise RuntimeError(f"agent/CI plan for {components!r} omitted the resolved plan")
                    assert_plan(plan, components, platform_bundle)

                    applied = evidence_run_command(
                        [launcher, "apply", "--json", "--index", str(stable_index), "--input", str(request_path)],
                        env=child_env, timeout=1200)
                    if applied.returncode != 0:
                        raise RuntimeError(f"agent/CI apply for {components!r} failed: "
                                           f"{(applied.stdout or '')[-1600:]} {(applied.stderr or '')[-800:]}")
                    apply_data = decode_ux_success_result(read_kb_create_cli_result("apply", applied))
                    receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
                    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                    receipt_plan = receipt.get("plan", {})
                    if (receipt.get("ok") is False or receipt_plan.get("request", {}).get("components") != components
                            or (isinstance(apply_data, dict) and apply_data.get("receipt") is not None
                                and apply_data["receipt"].get("plan", {}).get("request", {}).get("components")
                                != components)):
                        raise RuntimeError(f"agent/CI apply receipt lost component selection {components!r}")
                    assert_plan(receipt_plan, components, platform_bundle)

                    restarted = evidence_run_command(
                        [launcher, "restart", "--platform-root", str(root), "--json"],
                        env=child_env, timeout=180)
                    if restarted.returncode != 0:
                        raise RuntimeError(f"agent/CI restart for {components!r} failed: "
                                           f"{(restarted.stdout or '')[-1200:]} {(restarted.stderr or '')[-800:]}")
                    doctor = evidence_run_command([launcher, "doctor", "--platform-root", str(root), "--json"],
                                                  env=child_env, timeout=180)
                    doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
                    if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                            or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
                        raise RuntimeError(f"agent/CI selection {components!r} did not survive restart")
                    restarted_receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                    assert_plan(restarted_receipt.get("plan", {}), components, platform_bundle)
                finally:
                    if installed_path(root, "currentLink").is_symlink():
                        stopped = evidence_run_command([launcher, "stop", "--platform-root", str(root), "--json"],
                                                       env=child_env, timeout=120)
                        if stopped.returncode != 0:
                            raise RuntimeError(f"could not stop temporary agent/CI host for {components!r}")

        # An omitted field is normalized to the supported minimum profile by the request boundary.
        with _temporary_installed_component_home("s348-agent-omitted-",
                                                 Path(env["HOME"])) as isolated_home:
            home = Path(isolated_home)
            root, project = home / "platform", home / "project"
            project.mkdir()
            request_path = home / "install-request.json"
            child_env = child_environment(home, "s348-agent-omitted")
            write_request(request_path, root, project, None, unused_loopback_gateway_url())
            omitted = evidence_run_command(
                [launcher, "plan", "--json", "--index", str(stable_index), "--input", str(request_path)],
                env=child_env, timeout=180)
            omitted_data = decode_ux_success_result(read_kb_create_cli_result("plan", omitted))
            omitted_plan = omitted_data.get("plan", {})
            assert_plan(omitted_plan, [], platform_bundle)
            applied = evidence_run_command(
                [launcher, "apply", "--json", "--index", str(stable_index), "--input", str(request_path)],
                env=child_env, timeout=1200)
            if applied.returncode != 0:
                raise RuntimeError(f"omitted agent selection failed to apply: "
                                   f"{(applied.stdout or '')[-1600:]} {(applied.stderr or '')[-800:]}")
            receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            omitted_receipt_plan = receipt.get("plan", {})
            if omitted_receipt_plan.get("request", {}).get("components") != []:
                raise RuntimeError("omitted agent selection was not normalized to empty in the receipt")
            assert_plan(omitted_receipt_plan, [], platform_bundle)
            try:
                restarted = evidence_run_command(
                    [launcher, "restart", "--platform-root", str(root), "--json"],
                    env=child_env, timeout=180)
                if restarted.returncode != 0:
                    raise RuntimeError(f"omitted agent selection did not restart: "
                                       f"{(restarted.stdout or '')[-1200:]} {(restarted.stderr or '')[-800:]}")
                doctor = evidence_run_command(
                    [launcher, "doctor", "--platform-root", str(root), "--json"],
                    env=child_env, timeout=180)
                doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
                if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                        or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
                    raise RuntimeError("omitted agent selection did not remain healthy after restart")
                assert_plan(json.loads(receipt_path.read_text(encoding="utf-8")).get("plan", {}),
                            [], platform_bundle)
            finally:
                if installed_path(root, "currentLink").is_symlink():
                    stopped = evidence_run_command([launcher, "stop", "--platform-root", str(root), "--json"],
                                                   env=child_env, timeout=120)
                    if stopped.returncode != 0:
                        raise RuntimeError("could not stop temporary omitted-selection host")

        # Unknown names and indexes without release-owned selection metadata fail before apply.
        with _temporary_installed_component_home("s348-agent-reject-",
                                                 Path(env["HOME"])) as isolated_home:
            home = Path(isolated_home)
            root, project = home / "platform", home / "project"
            project.mkdir()
            child_env = child_environment(home, "s348-agent-reject")
            request_path = home / "install-request.json"
            write_request(request_path, root, project, ["unknown"], unused_loopback_gateway_url())
            unknown = evidence_run_command(
                [launcher, "plan", "--json", "--index", str(stable_index), "--input", str(request_path)],
                env=child_env, timeout=180)
            unknown_error = decode_ux_error_result(read_kb_create_cli_result("plan", unknown))
            if unknown.returncode == 0 or unknown_error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS":
                raise RuntimeError(f"unknown agent component was not rejected by planning: {unknown_error!r}")
            if installed_path(root, "currentLink").exists():
                raise RuntimeError("unknown agent component created an installation before rejection")

            old_index = home / "index-without-selection-metadata.json"
            old_index_fixture = workspace_resource("e2e/platform/fixtures/release-index-v2.json")
            old_index_data = json.loads(old_index_fixture.read_text(encoding="utf-8"))
            old_index_bundles = old_index_data.get("platforms", [])
            if (not old_index_bundles or any(item.get("serviceSelection")
                                             for item in old_index_bundles if isinstance(item, dict))):
                raise RuntimeError("metadata-less V2 release-index fixture unexpectedly has selection metadata")
            shutil.copyfile(old_index_fixture, old_index)
            write_request(request_path, root, project, [], unused_loopback_gateway_url())
            unsupported = evidence_run_command(
                [launcher, "plan", "--json", "--index", str(old_index), "--input", str(request_path)],
                env=child_env, timeout=180)
            unsupported_error = decode_ux_error_result(read_kb_create_cli_result("plan", unsupported))
            if (unsupported.returncode == 0 or unsupported_error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS"
                    or "does not declare component selection metadata" not in unsupported_error.get("message", "")):
                raise RuntimeError(f"metadata-less release index was not rejected at the selection boundary: "
                                   f"{unsupported_error!r}")
            if installed_path(root, "currentLink").exists():
                raise RuntimeError("metadata-less release index created an installation before rejection")

    journey.step("resolve, apply, receipt, and restart all machine component selections",
                 "platform.install", install_machine_requests, cases=["S-348.7"],
                 runners=("service-local:explore", "service-secured:explore"))
    return journey


def run_local_component_selection_prompt_step(*, launcher: str, stable_index: Path,
                                              platform_root: Path,
                                              selection: JourneySelection | None,
                                              env: Mapping[str, str] | None) -> Journey:
    """Exercise the installed candidate's real interactive install prompt."""
    journey = Journey("local", "local-component-selection-prompt", selection=selection)

    def inspect_component_choices() -> None:
        if env is None or "HOME" not in env:
            raise RuntimeError("component selection journey requires the isolated installer HOME")
        temporary_root = tempfile.TemporaryDirectory(prefix="s348-choice-prompt-", dir=platform_root.parent)
        root = Path(temporary_root.name) / "platform"
        answered: set[str] = set()
        selection_prompts: list[str] = []

        def respond(transcript: str) -> str | None:
            nonlocal selection_prompts
            selection_prompts = optional_component_selection_prompts(transcript)
            for prompt in selection_prompts:
                if prompt not in answered:
                    answered.add(prompt)
                    return "\n"  # blank selection must be the CLI-only choice
            prompt_defaults = (
                ("Project directory (", "\n"),
                ("Scenario [", "\n"),
                ("Platform channel [", "\n"),
                ("Service profile [", "\n"),
                ("Studio access [", "\n"),
            )
            for prefix, answer in prompt_defaults:
                if prefix in transcript and prefix not in answered:
                    answered.add(prefix)
                    return answer
            if "KB_INSTALL_INCOMPATIBLE_COMPONENTS" in transcript:
                return None
            if "Plan:" in transcript:
                return "\x03"
            return None

        try:
            completed, _ = run_pty_command(
                [launcher, "install", "--index", str(stable_index), "--platform-root", str(root),
                 "--platform-version", "0.0.0"],
                env=dict(env), timeout=180, on_output=respond, raise_on_timeout=False)
            transcript = completed.stdout or ""
            selection_prompts = optional_component_selection_prompts(transcript)
            if completed.returncode == 0 or "KB_INSTALL_INCOMPATIBLE_COMPONENTS" not in transcript:
                raise RuntimeError("the interactive install did not stop at the deliberate unavailable-version "
                                   f"diagnostic; exit={completed.returncode}; transcript={transcript[-1200:]!r}")
            prompt_text = " ".join(selection_prompts).lower()
            missing = [name for name in ("workflow", "mcp", "studio") if name not in prompt_text]
            has_cli_only_choice = bool(re.search(r"\b(none|no optional|skip|blank for none)\b", prompt_text))
            if missing or not has_cli_only_choice:
                raise RuntimeError("the interactive install has no complete optional-component chooser; "
                                   f"missing component choices={missing}; CLI-only/none choice="
                                   f"{has_cli_only_choice}; observed selection prompts={selection_prompts!r}")
            if installed_path(root, "currentLink").exists() or installed_path(root, "currentLink", ".kb/v2/receipt.json").exists():
                raise RuntimeError("the diagnostic install unexpectedly wrote an active platform receipt")
        finally:
            temporary_root.cleanup()

    journey.step("show optional component choices before applying the install plan",
                 "platform.install", inspect_component_choices, cases=["S-348.6"],
                 runners=("service-local:explore", "service-secured:explore"))
    return journey


def parse_install_refusal(result: CompletedProcess[str]) -> dict | None:
    """Return the typed product envelope from a failed JSON install stream."""
    try:
        envelope = read_ux_cli_stream(result)
    except ValueError:
        return None
    failures = [decode_ux_error_result(record) for record in envelope if record.get("ok") is False]
    return failures[0] if len(failures) == 1 else None


def verify_installed_candidate_provenance(active_root: Path) -> None:
    """Compare executed package bytes reported by the verifier with the receipt."""
    active_root = Path(active_root)
    installed_path = active_root / ".kb/v2/installed-provenance.json"
    if not installed_path.is_file():
        raise RuntimeError("installed candidate omitted verifier-produced package provenance")
    installed = json.loads(installed_path.read_text())
    packages = installed.get("packages", [])
    if not packages or any(not all(package.get(field) for field in
                                   ("name", "version", "integrity", "installedPath", "sourceRevision", "contentDigest"))
                           for package in packages):
        raise RuntimeError("installed candidate provenance omitted a resolved identity field")
    receipt = json.loads((active_root / ".kb/v2/receipt.json").read_text())
    sealed = {
        (artifact.get("package"), artifact.get("version")): artifact.get("provenance", {}).get("distSha256")
        for artifact in receipt.get("plan", {}).get("artifacts", [])
        if artifact.get("package")
    }
    executed = {
        (package.get("name"), package.get("version")): package.get("contentDigest")
        for package in packages
    }
    if set(executed) != set(sealed):
        missing = sorted(set(sealed) - set(executed))
        unexpected = sorted(set(executed) - set(sealed))
        raise RuntimeError(
            "installed package closure differs from the sealed release manifest: "
            f"missing={missing}, unexpected={unexpected}")
    if not executed or any(sealed.get(identity) != digest for identity, digest in executed.items()):
        raise RuntimeError("installed executed package dist digests differ from the sealed provenance manifest")


def _candidate_package_records(index: dict) -> list[dict]:
    records = []
    for platform_bundle in index.get("platforms", []):
        records.append(platform_bundle)
        records.extend(platform_bundle.get("members", []))
    records.extend(index.get("sdks", []))
    records.extend(index.get("plugins", []))
    records.extend(index.get("adapters", []))
    return [record for record in records
            if isinstance(record, dict) and all(isinstance(record.get(field), str) and record[field]
                                                for field in ("package", "version", "tarball", "sha256"))]


def _workspace_provenance_tarball(packages_directory: Path, package: str,
                                  version: str, expected_integrity: str) -> Path:
    """Find and verify a packed workspace dependency absent from index records."""
    filename_prefix = package.removeprefix("@").replace("/", "-")
    if not filename_prefix or not re.fullmatch(r"[A-Za-z0-9._-]+", filename_prefix):
        raise RuntimeError(f"candidate provenance has an unsafe package name: {package}")
    if not isinstance(version, str) or not re.fullmatch(r"[A-Za-z0-9.+_-]+", version):
        raise RuntimeError(f"candidate provenance has an unsafe package version for {package}")
    tarball = Path(packages_directory) / f"{filename_prefix}-{version}.tgz"
    if not tarball.is_file():
        raise RuntimeError(f"candidate provenance has no indexed record or workspace package for {package}@{version}")
    try:
        with tarfile.open(tarball, "r:gz") as archive:
            member = archive.extractfile("package/package.json")
            manifest = json.load(member) if member is not None else None
    except (OSError, tarfile.TarError, json.JSONDecodeError) as error:
        raise RuntimeError(f"candidate workspace package is unreadable for {package}@{version}") from error
    if not isinstance(manifest, dict) or (manifest.get("name"), manifest.get("version")) != (package, version):
        raise RuntimeError(f"candidate workspace package identity disagrees with provenance for {package}@{version}")
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode()
    if integrity != expected_integrity:
        raise RuntimeError(f"candidate workspace package integrity disagrees with provenance for {package}@{version}")
    return tarball


def _verify_candidate_package_tarball(tarball: Path, key: tuple[str, str],
                                     provenance: dict[tuple[str, str], dict]) -> None:
    """Verify resolved candidate tarball bytes against sealed SHA-512 provenance."""
    record = provenance.get(key)
    integrity = record.get("integrity") if isinstance(record, dict) else None
    actual = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode()
    if not isinstance(integrity, str) or integrity != actual:
        raise RuntimeError(f"candidate tarball integrity disagrees with sealed provenance for {key[0]}@{key[1]}")


def _workspace_provenance_packages_directory() -> Path:
    workspace_root = Path(journey_value("KB_JOURNEY_WORKSPACE_ROOT", str(resource_root())))
    return workspace_root / "e2e" / "packages"


def _candidate_provenance_source_tarball(item: dict, source_tarballs: dict[tuple[str, str], Path]) -> Path:
    """Resolve a provenance tarball from index records or packed workspace packages."""
    key = item["package"], item["version"]
    source_tarball = source_tarballs.get(key)
    if source_tarball is None:
        source_tarball = _workspace_provenance_tarball(
            _workspace_provenance_packages_directory(), key[0], key[1], item.get("integrity", ""))
        source_tarballs[key] = source_tarball
    return source_tarball


def _stage_candidate_release_manifests(index: dict, manifest_root: Path) -> None:
    """Recreate the release prep's generated artifact manifests for sealing."""
    for item in _candidate_package_records(index):
        package = item["package"]
        if not isinstance(item.get("id"), str) or not item["id"]:
            raise RuntimeError(f"candidate release index has no artifact ID for {package}")
        package_path = PurePosixPath(package)
        if package_path.is_absolute() or ".." in package_path.parts or not package_path.parts:
            raise RuntimeError(f"candidate release index has an unsafe package name: {package}")
        package_root = manifest_root / "node_modules" / Path(*package_path.parts)
        package_root.mkdir(parents=True, exist_ok=True)
        requirements = []
        for config in item.get("config", []):
            requirement = dict(config)
            default = requirement.get("default")
            if default:
                try:
                    requirement["default"] = json.loads(default)
                except (TypeError, json.JSONDecodeError) as error:
                    raise RuntimeError(f"candidate release index has an invalid default for {package}") from error
            requirements.append(requirement)
        manifest = {
            "schema": "kb.create.artifact-manifest/v2",
            "id": item["id"],
            "package": package,
            "version": item["version"],
            "requirements": requirements,
        }
        (package_root / "kb-create.manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")


def commit_marketplace_install_record(receipt: dict) -> dict | None:
    """Return the resolved Marketplace record for the requested Commit scenario plugin."""
    installs = receipt.get("marketplaceInstalls", [])
    return next((entry for entry in installs
                 if isinstance(entry, dict) and entry.get("id") == "@kb-labs/commit"
                 and entry.get("spec") in ("@kb-labs/commit", f"@kb-labs/commit@{entry.get('version')}")
                 and entry.get("version") and entry.get("source")), None)


def first_admin_credential_disclosed_once(credential: dict, output: str) -> bool:
    """Check the public firstAdmin disclosure state and single output occurrence."""
    password = credential.get("password")
    return (credential.get("email") == "journey-admin@example.test"
            and credential.get("state") == "disclosed"
            and isinstance(password, str) and bool(password)
            and output.count(password) == 1)


def requested_commit_marketplace_install_satisfied(receipt: dict) -> bool:
    """Require a matching Commit receipt only when the resolved request selected it."""
    request = receipt.get("plan", {}).get("request", {})
    specs = request.get("marketplaceInstallSpecs", [])
    if specs is None:
        specs = []
    if not isinstance(specs, list) or any(not isinstance(spec, str) for spec in specs):
        return False
    requested = [spec for spec in specs
                 if spec == "@kb-labs/commit" or spec.startswith("@kb-labs/commit@")]
    if not requested:
        return True
    record = commit_marketplace_install_record(receipt)
    return record is not None and record.get("spec") in requested


def assert_commit_marketplace_receipt(receipt: dict) -> None:
    """Require the built-in Commit scenario result to come from Marketplace."""
    request = receipt.get("plan", {}).get("request", {})
    if request.get("scenarioId") != "commit":
        raise RuntimeError("Commit scenario receipt does not identify the commit scenario")
    if not commit_marketplace_install_record(receipt):
        raise RuntimeError("Commit scenario receipt omitted requested spec, Marketplace source, or resolved version")
    if any(artifact.get("id") == "@kb-labs/commit" for artifact in receipt.get("plan", {}).get("artifacts", [])):
        raise RuntimeError("Commit Marketplace identity was incorrectly resolved from the release index")


def assert_commit_fixture_marketplace_receipt(receipt: dict, expected_version: str) -> None:
    """Require the unversioned Commit request to resolve from the published npm fixture."""
    record = commit_marketplace_install_record(receipt)
    if (record is None or record.get("spec") != "@kb-labs/commit"
            or record.get("version") != expected_version or record.get("source") != "npm"):
        raise RuntimeError("Commit Marketplace receipt does not match the published npm fixture version")


def assert_apply_shim_owner(result: dict, platform_root: Path) -> None:
    """Check the apply result's shim when the invocation owns or links it."""
    shim = result.get("shim")
    if shim is not None and shim != {"linked": True, "owner": str(platform_root.resolve())}:
        raise RuntimeError("apply result reported a shim that is not linked to the canonical platform root")


def isolated_apply_launcher(launcher: str | Path, directory: Path) -> str:
    """Copy the candidate launcher into a private directory with no existing kb shim."""
    source = Path(launcher)
    if not source.is_file():
        raise RuntimeError(f"isolated apply launcher source is not a file: {source}")
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / source.name
    shim = directory / "kb"
    if target.exists() or shim.exists() or shim.is_symlink():
        raise RuntimeError(f"isolated apply launcher directory is not empty: {directory}")
    shutil.copy2(source, target)
    if shim.exists() or shim.is_symlink():
        raise RuntimeError(f"isolated apply launcher directory already has a kb shim: {shim}")
    return str(target)


def _extract_candidate_tarball(tarball: Path, package_root: Path, package: str) -> None:
    with tarfile.open(tarball, "r:gz") as archive:
        for member in archive.getmembers():
            path = PurePosixPath(member.name)
            if path.is_absolute() or ".." in path.parts or not path.parts or path.parts[0] != "package":
                raise RuntimeError(f"candidate tarball for {package} has an unsafe member path")
            if member.issym() or member.islnk():
                raise RuntimeError(f"candidate tarball for {package} contains a symlink")
            if member.isdir():
                continue
            if not member.isfile():
                raise RuntimeError(f"candidate tarball for {package} contains a non-file member")
            relative = Path(*path.parts[1:])
            destination = package_root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            source = archive.extractfile(member)
            if source is None:
                raise RuntimeError(f"candidate tarball for {package} contains an unreadable file")
            with source, destination.open("wb") as output:
                shutil.copyfileobj(source, output)


def _mutate_candidate_dist(source_tarball: Path, destination: Path, package: str) -> None:
    with tempfile.TemporaryDirectory(prefix="pc001-package-unpack-") as temporary:
        extracted = Path(temporary)
        _extract_candidate_tarball(source_tarball, extracted, package)
        dist = extracted / "dist"
        dist_files = sorted(path for path in dist.rglob("*") if path.is_file())
        if not dist_files:
            raise RuntimeError(f"candidate package {package} has no regular file under dist")
        changed = dist_files[0]
        data = changed.read_bytes()
        changed.write_bytes(bytes([data[0] ^ 1]) + data[1:] if data else b"\0")
        with tarfile.open(destination, "w:gz") as archive:
            for path in sorted(extracted.rglob("*")):
                archive.add(path, arcname=Path("package") / path.relative_to(extracted), recursive=False)


def _extract_candidate_package(tarball: Path, manifest_root: Path, package: str) -> None:
    package_root = manifest_root / "node_modules" / Path(*PurePosixPath(package).parts)
    _extract_candidate_tarball(tarball, package_root, package)


def _repack_candidate_with_changed_mtimes(source: Path, destination: Path) -> None:
    with tarfile.open(source, "r:gz") as original, tarfile.open(destination, "w:gz") as repacked:
        for member in original.getmembers():
            changed = copy.copy(member)
            changed.mtime += 120
            if member.isfile():
                contents = original.extractfile(member)
                if contents is None:
                    raise RuntimeError(f"candidate archive member {member.name} could not be read")
                with contents:
                    repacked.addfile(changed, contents)
            else:
                repacked.addfile(changed)


def _serve_candidate_directory(directory: Path):
    handler = lambda *args, **kwargs: SimpleHTTPRequestHandler(*args, directory=str(directory), **kwargs)
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, name="pc001-provenance-origin", daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


@contextmanager
def _candidate_origin(directory: Path):
    yield from _serve_candidate_directory(directory)


def _build_candidate_provenance_mutation(*, index_path: Path, directory: Path,
                                         sealer: str, install_receipt: dict,
                                         origin_base: str) -> tuple[Path, str, str, str, Path]:
    index = json.loads(index_path.read_text(encoding="utf-8"))
    provenance = {(item["package"], item["version"]): item
                  for item in index.get("provenance", [])}
    selected = next((item for item in install_receipt.get("plan", {}).get("artifacts", [])
                     if (item.get("package"), item.get("version")) in provenance), None)
    if selected is None:
        raise RuntimeError("candidate has no selected package artifact with sealed provenance")
    identity = (selected["package"], selected["version"])
    records = _candidate_package_records(index)
    changed_record = next((item for item in records
                           if (item["package"], item["version"]) == identity), None)
    if changed_record is None:
        raise RuntimeError(f"sealed candidate omits package record {identity[0]}@{identity[1]}")

    directory.mkdir(parents=True, exist_ok=True)
    original = directory / "original-package.tgz"
    request = urllib.request.Request(changed_record["tarball"])
    status, body, _ = open_http(urllib.request.urlopen, request, timeout=60, env=os.environ)
    if status != 200:
        raise RuntimeError(f"candidate package request returned HTTP {status}")
    original.write_bytes(body)
    mutated = directory / "mutated-package.tgz"
    _mutate_candidate_dist(original, mutated, identity[0])
    expected_dist = provenance[identity]["distSha256"]
    mutated_name = f"{identity[0].replace('/', '-')}-{identity[1]}-mutated.tgz"
    served_tarball = directory / mutated_name
    mutated.replace(served_tarball)
    for item in records:
        if (item["package"], item["version"]) == identity:
            item["tarball"] = f"{origin_base}/{mutated_name}"
            item["sha256"] = hashlib.sha256(served_tarball.read_bytes()).hexdigest()
            item["sizeBytes"] = served_tarball.stat().st_size

    manifest_root = directory / "manifest-root"
    source_tarballs: dict[tuple[str, str], Path] = {}
    for item in records:
        key = item["package"], item["version"]
        if key in source_tarballs:
            continue
        if key == identity:
            source_tarball = original
        else:
            source_tarball = directory / f"package-{len(source_tarballs)}.tgz"
            status, body, _ = open_http(urllib.request.urlopen,
                                       urllib.request.Request(item["tarball"]),
                                       timeout=60, env=os.environ)
            if status != 200:
                raise RuntimeError(f"candidate package request returned HTTP {status}")
            source_tarball.write_bytes(body)
        source_tarballs[key] = source_tarball
        package_tarball = served_tarball if key == identity else source_tarball
        _extract_candidate_package(package_tarball, manifest_root, item["package"])

    original_set = directory / "candidate-packages-original"
    repacked_set = directory / "candidate-packages-repacked"
    changed_set = directory / "candidate-packages-changed"
    for package_set in (original_set, repacked_set, changed_set):
        package_set.mkdir()
    for position, item in enumerate(index.get("provenance", [])):
        key = item["package"], item["version"]
        source_tarball = _candidate_provenance_source_tarball(item, source_tarballs)
        _verify_candidate_package_tarball(source_tarball, key, provenance)
        filename = f"candidate-{position}.tgz"
        copy = original_set / filename
        shutil.copyfile(source_tarball, copy)
        changed_copy = changed_set / filename
        shutil.copyfile(served_tarball if key == identity else source_tarball, changed_copy)
        _repack_candidate_with_changed_mtimes(source_tarball, repacked_set / filename)

    producer = workspace_resource("e2e", "platform", "journey-update-packages.mjs")
    def candidate_version(package_set: Path) -> str:
        result = evidence_run_command(["node", str(producer), "--base-version", "1.0.0",
                                       "--packages-dir", str(package_set),
                                       "--digest-tool", sealer], timeout=300)
        if result.returncode != 0:
            detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
            raise RuntimeError(f"candidate content version calculation failed: {detail}")
        return result.stdout.strip()

    original_version = candidate_version(original_set)
    if original_version != candidate_version(repacked_set):
        raise RuntimeError("candidate version changed when unchanged package bytes were repacked with different mtimes")
    changed_version = candidate_version(changed_set)
    if original_version == changed_version:
        raise RuntimeError("candidate version did not change when one packed dist byte changed")

    mutated_index = directory / "release-index-provenance-mismatch.json"
    candidate_input = directory / "candidate-index.json"
    candidate_input.write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")
    _stage_candidate_release_manifests(index, manifest_root)
    result = evidence_run_command([sealer, "--input", str(candidate_input), "--manifest-root", str(manifest_root),
                                   "--output", str(mutated_index)], timeout=300)
    if result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
        raise RuntimeError(f"could not seal the candidate-derived provenance mutation index: {detail}")
    return mutated_index, identity[0], identity[1], expected_dist, served_tarball


def assert_provenance_mismatch_refusal(result: CompletedProcess[str], *, install_root: Path,
                                       package: str, expected_dist: str) -> None:
    _, error = _diagnostic(result, "PC-001.19 tampered candidate install")
    if error.get("code") != "KB_INSTALL_PROVENANCE_MISMATCH":
        raise RuntimeError("tampered candidate install did not return the catalogued provenance-mismatch code")
    details = error.get("details", {})
    field = details.get("field") if isinstance(details, dict) else None
    expected_value = details.get("expected") if isinstance(details, dict) else None
    actual_value = details.get("actual") if isinstance(details, dict) else None
    package_path = f"node_modules/{package}"
    template_values = {
        "package": package, "field": field, "expected": expected_value,
        "actual": actual_value, "packagePath": package_path, "digestVersion": "kb-dist-digest/v1",
    }
    digest_mismatch = (field == "digest" and expected_value == expected_dist
                       and re.fullmatch(r"[a-f0-9]{64}", str(actual_value)) is not None
                       and actual_value != expected_value)
    integrity_mismatch = (field == "integrity" and isinstance(expected_value, str)
                          and expected_value.startswith("sha512-")
                          and isinstance(actual_value, str) and actual_value.startswith("sha512-")
                          and actual_value != expected_value)
    if (not isinstance(details, dict) or not (digest_mismatch or integrity_mismatch)
            or details.get("package") != package
            or details.get("packagePath") != package_path
            or details.get("digestVersion") != "kb-dist-digest/v1"
            or error.get("message") != catalogued_error_message("KB_INSTALL_PROVENANCE_MISMATCH").format_map(template_values)
            or not isinstance(error.get("hint"), str)
            or not error["hint"].startswith(catalogued_error_hint("KB_INSTALL_PROVENANCE_MISMATCH", **template_values))):
        raise RuntimeError("provenance refusal omitted its catalogued differing field, values, package path, or digest version")
    current = install_root / layout_value("currentLink")
    versions = install_root / layout_value("versionRoots.path")
    if current.exists() or current.is_symlink():
        raise RuntimeError("provenance mismatch changed current before install activation")
    if versions.exists() and any(versions.iterdir()):
        raise RuntimeError("provenance mismatch created a version root before install activation")


def assert_immutable_publish_conflict(result: CompletedProcess[str], *, package: str,
                                      version: str, changed_tarball: Path) -> None:
    output = f"{result.stdout}\n{result.stderr}"
    expected_message = catalogued_error_message("KB_RELEASE_VERSION_CONFLICT").format(
        package=package, version=version)
    expected_hint = catalogued_error_hint("KB_RELEASE_VERSION_CONFLICT", package=package, version=version)
    if result.returncode == 0 or "KB_RELEASE_VERSION_CONFLICT" not in output:
        raise RuntimeError("publisher accepted a package version that already exists in the immutable registry")
    if expected_message not in output or expected_hint not in output:
        raise RuntimeError("publisher conflict omitted its catalogued message or hint")
    registry_line = next((line for line in output.splitlines() if line.startswith("Registry digest:")), "")
    local_integrity = f"sha512-{base64.b64encode(hashlib.sha512(changed_tarball.read_bytes()).digest()).decode()}"
    registry_digest, separator, local_digest = registry_line.removeprefix("Registry digest: ").partition("; local digest: ")
    local_digest = local_digest.removesuffix(".")
    if (not separator or not registry_digest or not local_digest or registry_digest == local_digest
            or local_integrity != local_digest):
        raise RuntimeError("publisher conflict omitted the registry and changed tarball digests")


def run_candidate_provenance_mismatch_step(*, launcher: str, candidate_index: Path,
                                           installed_root: Path, registry: str,
                                           run_command: CommandRunner) -> None:
    sealer = shutil.which("kb-create-release-index")
    if not sealer:
        raise RuntimeError("journey runner is missing kb-create-release-index; run `KB_JOURNEY_CASES=PC-001.19 e2e/journey/run.sh` to rebuild and rerun the case")
    receipt = json.loads((installed_root / ".kb/v2/receipt.json").read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(prefix="pc001-provenance-mismatch-") as temporary:
        directory = Path(temporary)
        with _candidate_origin(directory) as origin_base:
            mutated_index, package, version, expected_dist, changed_tarball = _build_candidate_provenance_mutation(
                index_path=candidate_index, directory=directory, sealer=sealer,
                install_receipt=receipt, origin_base=origin_base)
            disposable_root = directory / "install-root"
            disposable_root.mkdir()
            install_environment = os.environ.copy()
            install_environment.pop("npm_config_registry", None)
            install_environment.pop("NPM_CONFIG_REGISTRY", None)
            result = run_command([launcher, "install", "--json", "--index", str(mutated_index),
                                  "--platform-root", str(disposable_root),
                                  "--service-profile", "default", "--scenario", "commit"],
                                 env=install_environment)
            assert_provenance_mismatch_refusal(result, install_root=disposable_root,
                                               package=package, expected_dist=expected_dist)
            publisher_dir = directory / "publisher-conflict"
            publisher_dir.mkdir()
            publisher_tarball = publisher_dir / changed_tarball.name
            shutil.copyfile(changed_tarball, publisher_tarball)
            publisher_environment = dict(os.environ)
            publisher_environment.update({
                "PUBLISH_PACKAGES_DIR": str(publisher_dir),
                "PUBLISH_PARALLELISM": "1",
                "VERDACCIO_URL": registry,
                "KB_ERROR_CATALOG_PATH": str(workspace_resource(
                    "core", "platform", "src", "error-envelope", "errors.catalog.json")),
            })
            conflict = evidence_run_command(["sh", str(workspace_resource(
                "e2e", "publisher", "publish.sh"))], env=publisher_environment, timeout=180)
            assert_immutable_publish_conflict(conflict, package=package, version=version,
                                              changed_tarball=publisher_tarball)


def _hint_has_argv(text: str, expected: list[str]) -> bool:
    for command in re.findall(r"`([^`]*)`", text):
        try:
            if shlex.split(command)[:len(expected)] == expected:
                return True
        except ValueError:
            continue
    return False


def shim_owner_matches(data: dict, install_root: Path, expected_owner: Path) -> bool:
    owner = data.get("shim", {}).get("owner")
    if not owner:
        return False
    canonical_owner = Path(owner).resolve()
    expected_owner = Path(expected_owner).resolve()
    owns_shim = canonical_owner == Path(install_root).resolve()
    return canonical_owner == expected_owner and data.get("shim") == {
        "linked": owns_shim, "owner": str(canonical_owner)}


def gateway_registry_path(launcher: str, env: Mapping[str, str] | None = None) -> Path:
    home = Path(launcher).absolute().parents[2]
    effective_env = os.environ if env is None else env
    return Path(effective_env.get("XDG_DATA_HOME") or home / ".local" / "share") / "kb-create" / "gateway-roots.json"


def gateway_registry_rows_for_installation(registry_path: Path, installation_id: str) -> list[dict]:
    registry = json.loads(Path(registry_path).read_text(encoding="utf-8"))
    if registry["schema"] != 2:
        raise RuntimeError(f"Gateway registry has unsupported schema {registry['schema']}")
    return [row for row in registry["roots"] if row["installationId"] == installation_id]


def verify_installation_spellings(*, launcher: str, index: Path, install_root: Path,
                                  channel: str, version: str, gateway_url: str,
                                  installation_id: str, receipt_id: str,
                                  operations: tuple[str, ...], shim_owner_root: Path,
                                  run_command: CommandRunner) -> None:
    """Prove the installed root's aliases resolve one receipt, Gateway row, and shim."""
    install_root = Path(install_root)
    spellings = (install_root, install_root / layout_value('currentLink'), active_platform_root(install_root))
    registry_path = gateway_registry_path(launcher)
    shim_path = Path(launcher).absolute().parent / "kb"
    before_shim = shim_path.readlink() if shim_path.is_symlink() else None
    registry_before = registry_path.read_bytes()
    expected_shim = Path(shim_owner_root).resolve() / layout_relative('currentLink', '.kb/v2/bin/kb')
    if before_shim is None or (shim_path.parent / before_shim).resolve() != expected_shim.resolve():
        raise RuntimeError(f"kb shim does not point to the scenario owner {shim_owner_root}: {before_shim}")
    matching = gateway_registry_rows_for_installation(registry_path, installation_id)
    if (len(matching) != 1 or matching[0].get("installationId") != installation_id
            or matching[0].get("url") != gateway_url):
        raise RuntimeError(f"Gateway registry does not have one row for {install_root}: {matching}")

    for spelling in spellings:
        for operation in operations:
            arguments = [launcher, operation, "--json"]
            if operation in ("plan", "update"):
                arguments.extend(["--index", str(index), "--platform-channel", channel,
                                  "--policy", "compatible"])
            arguments.extend(["--platform-root", str(spelling)])
            result = _data(run_command(arguments), f"{channel} {operation} through {spelling}")

            if operation == "plan":
                plan = result.get("plan", {})
                request = plan.get("request", {})
                if (request.get("gatewayUrl") != gateway_url
                        or plan.get("serviceGraph", {}).get("platformVersion") != version):
                    raise RuntimeError(f"plan through {spelling} changed installation identity or Gateway allocation: {plan}")
            elif operation == "status":
                installation = result.get("installation", {})
                if (installation.get("receiptId") != receipt_id
                        or installation.get("platformChannel") != channel
                        or installation.get("platformVersion") != version):
                    raise RuntimeError(f"status through {spelling} did not resolve the same installation: {result}")
            elif operation == "update":
                if result.get("operation") != "update" or result.get("alreadyUpToDate") is not True:
                    raise RuntimeError(f"update through {spelling} did not preserve the installed selection: {result}")
            else:
                raise ValueError(f"unsupported installation spelling operation: {operation}")

            if operation in ("plan", "update"):
                status_args = [launcher, "status", "--json", "--platform-root", str(spelling)]
                status = _data(run_command(status_args), f"{channel} status after {operation} through {spelling}")
                expected_owner = str(Path(shim_owner_root).resolve())
                expected_linked = expected_owner == str(install_root.resolve())
                if status.get("shim") != {"linked": expected_linked, "owner": expected_owner}:
                    raise RuntimeError(
                        f"status after {operation} through {spelling} did not report the scenario's kb owner: "
                        f"{status.get('shim')!r}")

        if registry_path.read_bytes() != registry_before:
            raise RuntimeError(f"{channel} {spelling} changed or duplicated the Gateway registry row")
        after_shim = shim_path.readlink() if shim_path.is_symlink() else None
        if after_shim != before_shim:
            raise RuntimeError(f"{channel} {spelling} changed the kb shim target: {before_shim} -> {after_shim}")


def verify_primary_installation_spellings(*, launcher: str, index: Path, install_root: Path,
                                          run_command: CommandRunner) -> None:
    receipt = json.loads((active_platform_root(install_root) / ".kb/v2/receipt.json").read_text())
    plan = receipt["plan"]
    health_url = urlsplit(receipt["verification"]["hostHealthUrl"])
    verify_installation_spellings(
        launcher=launcher, index=index, install_root=install_root,
        channel=plan["platformChannel"], version=plan["serviceGraph"]["platformVersion"],
        gateway_url=f"{health_url.scheme}://{health_url.netloc}",
        installation_id=receipt["installationId"], receipt_id=receipt["id"],
        operations=("plan", "update"), shim_owner_root=install_root,
        run_command=run_command)


def verify_stable_installation_spellings(*, launcher: str, index: Path, install_root: Path,
                                         shim_owner_root: Path,
                                         run_command: CommandRunner) -> None:
    receipt = json.loads((active_platform_root(install_root) / ".kb/v2/receipt.json").read_text())
    plan = receipt["plan"]
    verify_installation_spellings(
        launcher=launcher, index=index, install_root=install_root,
        channel="stable", version=plan["serviceGraph"]["platformVersion"],
        gateway_url=plan["request"]["gatewayUrl"],
        installation_id=receipt["installationId"], receipt_id=receipt["id"],
        operations=("status", "plan", "update"), shim_owner_root=shim_owner_root,
        run_command=run_command)


def assert_foreign_shim_diagnosis(data: dict, human_output: str, link: Path,
                                  target: Path, install_root: Path) -> None:
    finding = next((item for item in data.get("findings", [])
                    if item.get("code") == "KB_INSTALL_SHIM_DANGLING"), None)
    if not finding or finding.get("path") != str(link):
        raise RuntimeError(f"doctor omitted the foreign shim finding or link path: {data}")
    hint = finding.get("hint", "")
    repair = f"'kb-create' 'doctor' '--fix' '--platform-root' '{install_root}'"
    required = (str(link), str(target), "cannot be mapped to a validated installation",
                "considers it foreign and will not change it", "'rm' '--'", repair)
    for output in (hint, human_output):
        positions = [output.find(fragment) for fragment in required]
        if any(position < 0 for position in positions) or positions != sorted(positions):
            raise RuntimeError(f"doctor did not explain the foreign shim and ordered cleanup/repair: {output}")


def assert_other_shim_diagnosis(data: dict, human_output: str, link: Path,
                                owner_root: Path, install_root: Path) -> None:
    installation = data.get("installation", {})
    checks = installation.get("checks", [])
    check = next((item for item in checks if item.get("id") == "kb-command-shim"), None)
    if check is None:
        raise RuntimeError(f"doctor omitted the other-installation shim check: {data}")
    remove = "'rm' '--' '" + str(link) + "'"
    repair = f"'kb-create' 'doctor' '--fix' '--platform-root' '{install_root}'"
    expected = (str(link), "validated installation", str(owner_root.resolve()),
                "leaves it with that installation", remove, repair)
    for output in (check.get("hint", ""), human_output):
        positions = [output.find(fragment) for fragment in expected]
        if any(position < 0 for position in positions) or positions != sorted(positions):
            raise RuntimeError(f"doctor did not explain the other shim owner and deliberate switch: {output}")


def assert_gateway_index_diagnosis(data: dict, path: Path, root: Path) -> None:
    error = data.get("error", {})
    hint = error.get("hint", "")
    remove = f"'rm' '--' '{path}'"
    repair = f"'kb-create' 'doctor' '--fix' '--platform-root' '{root}'"
    expected = ("KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE", str(path), "unsupported schema 1", remove, repair)
    text = " ".join((error.get("code", ""), error.get("message", ""), hint))
    positions = [text.find(part) for part in expected]
    if any(position < 0 for position in positions) or positions != sorted(positions):
        raise RuntimeError(f"Gateway index diagnostic lacks path, reason, or ordered recovery commands: {data}")


def read_gateway_index_refusal(result: CompletedProcess, label: str,
                               path: Path, root: Path) -> dict:
    envelope = read_kb_create_cli_result(result.args[1], result)
    error = decode_ux_error_result(envelope)
    exit_code = result.returncode
    if exit_code != 1:
        raise RuntimeError(f"{label}: expected operation-failure exit 1, got {exit_code}")
    assert_gateway_index_diagnosis({"error": error}, path, root)
    return error


def diagnostic_hint_has_next_command(error: dict) -> bool:
    details = error.get("details")
    next_command = details.get("nextCommand") if isinstance(details, dict) else None
    hint = error.get("hint")
    return isinstance(next_command, str) and bool(next_command) and isinstance(hint, str) and next_command in hint


class InstallerHostLifecycle:
    """Single owner for inspecting, changing, and restoring fixture host state."""

    def __init__(self, launcher: str, run_command: CommandRunner):
        self.launcher = launcher
        self.run_command = run_command

    def state(self, root: Path) -> tuple[bool, dict]:
        status = _json_command(self.run_command,
                               [self.launcher, "status", "--platform-root", str(root), "--json"],
                               f"host lifecycle status for {root}")
        host = status.get("host", {})
        return isinstance(host, dict) and host.get("state") == "running", status

    def set_running(self, root: Path, running: bool) -> None:
        operation = "start" if running else "stop"
        _json_command(self.run_command,
                      [self.launcher, operation, "--platform-root", str(root), "--json"],
                      f"{operation} host for {root}")

    @contextmanager
    def preserve(self, roots: list[Path]):
        initial = {root: self.state(root)[0] for root in roots}
        action_error: Exception | None = None
        try:
            yield initial
        except Exception as error:
            action_error = error
        finally:
            failures = []
            for root, was_running in reversed(list(initial.items())):
                try:
                    running, _ = self.state(root)
                    if running != was_running:
                        self.set_running(root, was_running)
                except Exception as error:
                    failures.append(f"{root}: {error}")
            if failures:
                message = "could not restore installer host state: " + "; ".join(failures)
                if action_error is not None:
                    raise RuntimeError(f"{action_error}; {message}") from action_error
                raise RuntimeError(message)
        if action_error is not None:
            raise action_error


def _data(result: CompletedProcess, label: str) -> dict:
    _, payload = _payload(result, label)
    if result.returncode == 0 and isinstance(payload, dict):
        return payload
    raise RuntimeError(f"{label}: exit {result.returncode}; {' '.join(result.stdout.split())[-500:]}")


def _assert_repeat_install_applied(result: CompletedProcess, *, launcher: str, root: Path,
                                   run_command: CommandRunner, expected_identity: dict, label: str) -> None:
    data = _data(result, label)
    if data.get("operation") != "apply":
        raise RuntimeError(f"{label}: expected an ordinary apply result")
    receipt = data.get("receipt", {})
    fields = ("projectSelectedPath", "projectId", "projectCanonicalPath")
    if any(receipt.get(field) != expected_identity.get(field) for field in fields):
        raise RuntimeError(f"{label}: repeat install changed the recorded project identity")
    if "first administrator credentials" in result.stdout.lower() or "password:" in result.stdout.lower():
        raise RuntimeError(f"{label}: repeat install disclosed or prompted for credentials")
    status = _json_command(run_command, [launcher, "status", "--platform-root", str(root), "--json"],
                           f"host status after {label}")
    host = status.get("host", {})
    if (not isinstance(host, dict) or host.get("state") != "running"
            or status.get("running") is not True or status.get("reachable") is not True):
        raise RuntimeError(f"{label}: host is not running and reachable after apply")


def _payload(result: CompletedProcess, label: str) -> tuple[dict, dict]:
    command = result.args[1]
    if result.returncode != 0:
        try:
            envelope = read_kb_create_cli_result(command, result)
            error = decode_ux_error_result(envelope)
        except ValueError as failure:
            raise RuntimeError(f"{label}: expected a structured CLI failure: {failure}") from failure
        return {"ok": False, "error": error}, error

    try:
        envelope = read_kb_create_cli_result(command, result)
        data = decode_ux_success_result(envelope)
    except ValueError as error:
        raise RuntimeError(f"{label}: expected the registered kb-create JSON result form: {error}") from error
    return envelope, data if isinstance(data, dict) else {}


def _fixture_contains_secret_material(root: Path) -> bool:
    markers = ("fixture-secret-value", "fixture.required=value")
    for path in root.rglob("*"):
        if not path.is_file():
            continue
        with path.open("r", encoding="utf-8", errors="replace") as source:
            if any(marker in line for line in source for marker in markers):
                return True
    return False


def _diagnostic(result: CompletedProcess, label: str) -> tuple[dict, dict]:
    envelope, error = _payload(result, label)
    if result.returncode == 0 or not isinstance(error, dict):
        raise RuntimeError(f"{label}: expected a structured error")
    return envelope, error


def add_installed_host_stop_case_step(journey: Journey, platform_root: Path,
                                     env: dict[str, str], *, executable: str | Path,
                                     runner: CommandRunner = evidence_run_command) -> None:
    """Claim the installed host stop lifecycle after the PC-002 start journey."""
    root = Path(platform_root).resolve()
    launcher = str(executable)

    def stop_and_confirm() -> None:
        stop_command = [launcher, "stop", "--platform-root", str(root), "--json"]
        stopped = runner(stop_command, cwd=str(root), env=env, capture_output=True,
                         text=True, check=False, timeout=120)
        stop_data = _data(stopped, "kb-create stop")
        if stop_data.get("operation") != "stop":
            raise RuntimeError("kb-create stop JSON did not report operation stop")

        status_command = [launcher, "status", "--platform-root", str(root), "--json"]
        status = _data(runner(status_command, cwd=str(root), env=env, capture_output=True,
                              text=True, check=False, timeout=120), "status after kb-create stop")
        host = status.get("host")
        if (status.get("running") is not False or not isinstance(host, dict)
                or host.get("state") != "stopped"):
            raise RuntimeError("kb-create status did not report host.state stopped and running false after stop")

    journey.step("stop the installed host after start and service checks", "platform.host",
                 stop_and_confirm, cases=["PC-002.4"],
                 plan_after_phase="all-steps")


def _commands_in_hint(hint: str) -> list[list[str]]:
    """Read the shell commands the diagnostic offers as executable argv."""
    commands = [shlex.split(command) for command in re.findall(r"`([^`]+)`", hint)]
    retry = hint.partition("then retry:")[2].strip()
    if retry:
        commands.append(shlex.split(retry))
    return commands


def run_port_conflict_step(*, mode: str, launcher: str, stable_index: Path,
                           platform_root: Path, run_command: CommandRunner) -> Journey:
    """Prove apply reports a foreign owner for the Gateway port it resolved."""
    journey = Journey(mode, f"port-conflict-{mode}")
    conflict_root = platform_root.parent / "pc001-port-conflict-root"
    conflict_gateway_url = unused_loopback_gateway_url()

    def port_conflict_ux() -> None:
        plan = _json_command(run_command, [launcher, "plan", "--json", "--index", str(stable_index),
                                           "--platform-root", str(conflict_root),
                                           "--gateway-url", conflict_gateway_url,
                                           "--service-profile", "default", "--scenario", "commit"],
                             "PC-001 port-conflict plan").get("plan", {})
        health_url = plan.get("host", {}).get("healthUrl")
        port = urlsplit(health_url).port if isinstance(health_url, str) else None
        if port is None:
            raise RuntimeError("PC-001 port-conflict plan omitted its Gateway port")
        with socket.socket() as owner:
            owner.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            owner.bind(("127.0.0.1", port))
            owner.listen(1)
            result = run_command([launcher, "apply", "--json", "--index", str(stable_index),
                                  "--platform-root", str(conflict_root),
                                  "--gateway-url", conflict_gateway_url,
                                  "--service-profile", "default", "--scenario", "commit"])
        envelope, error = _diagnostic(result, "PC-001 port conflict")
        details = error.get("details", error.get("meta", {}))
        if (result.returncode == 0 or envelope.get("ok") is not False
                or error.get("code") != "KB_INSTALL_PORT_IN_USE"
                or not isinstance(details, dict)
                or details.get("port") != str(port) or not details.get("pid") or not details.get("command")
                or str(details["pid"]) not in error.get("hint", "")
                or str(details["command"]) not in error.get("hint", "")):
            raise RuntimeError(f"port conflict omitted its catalogued code, owner, or apply hint: {error}")
        retry = next((argv for argv in _commands_in_hint(error.get("hint", ""))
                      if argv[:2] == ["kb-create", "apply"] and "--gateway-url" in argv), None)
        if (retry is None or "--platform-root" not in retry
                or retry[retry.index("--platform-root") + 1] != str(conflict_root)
                or retry[retry.index("--gateway-url") + 1] == conflict_gateway_url):
            raise RuntimeError(f"port conflict did not offer a shell-safe apply retry for this root and another Gateway URL: {error}")

    journey.step("report the owning process when apply cannot claim a required port", "platform.install",
                 port_conflict_ux, cases=["PC-001.9"])
    return journey


def verify_package_manager_failure_diagnostic(*, launcher: str, stable_index: Path,
                                              platform_root: Path, registry: str,
                                              run_command: CommandRunner,
                                              fixture_index: Path | None = None,
                                              fixture_identity: Mapping[str, object] | None = None) -> str | None:
    """Prove apply retains a redacted package-manager tail and full transcript."""
    install_index = fixture_index or stable_index
    failure_root = platform_root.parent / "pc001-pnpm-failure-root"
    request_path = platform_root.parent / "pc001-pnpm-failure-request.json"
    fake_bin = platform_root.parent / "pc001-pnpm-failure-bin"
    stderr = "x149-pnpm-fixture: registry unavailable"

    def assert_failure_diagnostic() -> None:
        plan = _json_command(
            run_command,
            [launcher, "plan", "--json", "--index", str(install_index), "--platform-root", str(failure_root),
             "--service-profile", "default", "--scenario", "commit", "--registry", registry,
             "--marketplace-npm-url", registry],
            "PC-001 package-manager failure plan",
        ).get("plan", {})
        request = plan.get("request")
        if not isinstance(request, dict) or request.get("platformRoot") != str(failure_root):
            raise RuntimeError("package-manager failure plan omitted its isolated install request")
        request_path.write_text(json.dumps(request) + "\n", encoding="utf-8")
        fake_bin.mkdir(mode=0o700, exist_ok=True)
        fake_corepack = fake_bin / "corepack"
        fake_corepack.write_text(f"#!/bin/sh\nprintf '%s\\n' '{stderr}' >&2\nexit 47\n", encoding="utf-8")
        fake_corepack.chmod(0o700)
        failure_env = dict(os.environ)
        failure_env["PATH"] = str(fake_bin) + os.pathsep + failure_env.get("PATH", "")
        result = run_command(
            [launcher, "apply", "--json", "--index", str(install_index), "--input", str(request_path),
             "--platform-root", str(failure_root), "--registry", registry,
             "--marketplace-npm-url", registry],
            env=failure_env,
        )
        _, error = _diagnostic(result, "PC-001 package-manager failure")
        details = error.get("details", error.get("meta", {}))
        if (error.get("code") != "KB_INSTALL_APPLY_FAILED" or not isinstance(details, dict)
                or details.get("packageManagerExitCode") != "47"
                or stderr not in details.get("packageManagerStderrTail", "")):
            raise RuntimeError(f"package-manager failure omitted its exit code or stderr tail: {error}")
        log_path = details.get("logPath")
        diagnostic_path = details.get("diagnosticPath")
        if (not isinstance(log_path, str) or not Path(log_path).is_file()
                or stderr not in Path(log_path).read_text(encoding="utf-8")
                or not isinstance(diagnostic_path, str) or not Path(diagnostic_path).is_file()):
            raise RuntimeError("package-manager failure omitted its redacted installer transcript or diagnostic dossier")

    assert_failure_diagnostic()
    if fixture_identity is None:
        return None
    original = fixture_identity.get("originalCandidate", {})
    derived = fixture_identity.get("derivedTestIndex", {})
    return ("Used a source-aligned derived test index; original candidate identity remains separately recorded: "
            f"candidate sha256={original.get('sha256')}, releaseDigest={original.get('releaseDigest')}; "
            f"test-index sha256={derived.get('sha256')}, releaseDigest={derived.get('releaseDigest')}, "
            f"Marketplace source={derived.get('marketplaceSourceUrl')}; identity evidence="
            f"{fixture_identity.get('evidencePath')}.")


def verify_request_file_gateway_input(*, launcher: str, stable_index: Path,
                                     update_index: Path, registry: str,
                                     run_command: CommandRunner) -> None:
    """Exercise the typed Gateway topology input through public request-file plan/apply/update."""
    with tempfile.TemporaryDirectory(prefix="pc001-request-gateway-") as temporary:
        parent = Path(temporary)
        root = parent / "platform"
        request_path = parent / "request.json"
        config_path = parent / "config.json"
        plan_path = parent / "plan.json"
        gateway_url = unused_loopback_gateway_url()
        request = {
            "schema": "kb.create/v2",
            "platform": {"channel": "stable"},
            "serviceProfile": "default",
            "gatewayUrl": gateway_url,
            "platformRoot": str(root),
        }
        request_path.write_text(json.dumps(request, indent=2) + "\n", encoding="utf-8")
        config = {
            "marketplaceSources": {"npmUrl": registry},
            "values": {"gateway.access.mode": "local"},
        }
        config_path.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")

        invalid_root = parent / "invalid-platform"
        invalid_request_path = parent / "invalid-request.json"
        invalid_request = {**request, "gatewayUrl": "https://example.test:45100",
                           "platformRoot": str(invalid_root)}
        invalid_request_path.write_text(json.dumps(invalid_request, indent=2) + "\n", encoding="utf-8")
        invalid_result = run_command([launcher, "plan", "--json", "--index", str(stable_index),
                                      "--input", str(invalid_request_path), "--registry", registry])
        _, invalid_error = _diagnostic(invalid_result, "PC-001 invalid request-file Gateway")
        if (invalid_result.returncode == 0 or invalid_error.get("code") != "KB_INSTALL_INPUT_REQUIRED"
                or invalid_root.exists()):
            raise RuntimeError("invalid request-file Gateway input was not rejected before target writes")

        plan_result = run_command(
            [launcher, "plan", "--json", "--index", str(stable_index),
             "--input", str(request_path), "--config", str(config_path), "--registry", registry],
        )
        plan_envelope, plan_data = _payload(plan_result, "PC-001 request-file Gateway plan")
        planned = plan_data.get("plan", {})
        planned_request = planned.get("request", {})
        planned_host = planned.get("host", {})
        gateway_service = next((item for item in planned.get("serviceGraph", {}).get("services", [])
                                if item.get("id") == "gateway"), {})
        if (planned_request.get("gatewayUrl") != gateway_url
                or planned_request.get("marketplaceSources", {}).get("npmUrl") != registry
                or planned_request.get("values", {}).get("gateway.access.mode") != '"local"'
                or planned_host.get("healthUrl") != gateway_url + "/health"
                or gateway_service.get("port") != urlsplit(gateway_url).port):
            raise RuntimeError("request-file plan did not carry the Gateway topology and declarative Marketplace config")
        if root.exists():
            raise RuntimeError("planning the request-file Gateway input changed the target root")

        # Applying a saved plan consumes only its request. Derived plan fields
        # are recalculated from the sealed index and cannot redirect writes.
        tampered = json.loads(json.dumps(plan_envelope))
        tampered_plan = tampered.get("data", {}).get("plan", {})
        tampered_plan.setdefault("host", {})["healthUrl"] = "http://127.0.0.1:1/health"
        if tampered_plan.get("configPatches"):
            tampered_plan["configPatches"][0]["path"] = str(parent / "outside-config.json")
        if tampered_plan.get("artifacts"):
            tampered_plan["artifacts"][0]["package"] = "attacker-controlled-package"
        plan_path.write_text(json.dumps(tampered, indent=2) + "\n", encoding="utf-8")

        try:
            result = _data(
                run_command([launcher, "apply", "--json", "--index", str(stable_index),
                             "--input", str(plan_path), "--config", str(config_path), "--registry", registry]),
                "PC-001 request-file Gateway apply",
            )
            if result.get("operation") != "apply" or not result.get("receipt") or not result.get("logPath"):
                raise RuntimeError("request-file apply omitted its receipt or log path")

            receipt_path = active_platform_root(root) / ".kb/v2/receipt.json"
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            installed_plan = receipt.get("plan", {})
            installed_request = installed_plan.get("request", {})
            health_url = receipt.get("verification", {}).get("hostHealthUrl")
            installed_gateway = next((item for item in installed_plan.get("serviceGraph", {}).get("services", [])
                                      if item.get("id") == "gateway"), {})
            config_path = active_platform_root(root) / layout_value("generatedRuntimeConfig")
            original_config = config_path.read_bytes()
            config = json.loads(original_config)
            gateway_config = (config.get("platform", {}).get("adapterOptions", {})
                              .get("serviceTransport", {}).get("services", {}).get("gateway", {}))
            marketplace_sources = config.get("marketplace", {}).get("sources", [])
            if (installed_request.get("gatewayUrl") != gateway_url
                    or installed_request.get("marketplaceSources", {}).get("npmUrl") != registry
                    or installed_request.get("values", {}).get("gateway.access.mode") != '"local"'
                    or health_url != gateway_url + "/health"
                    or installed_gateway.get("port") != urlsplit(gateway_url).port
                    or gateway_config.get("url") != gateway_url
                    or marketplace_sources != [{"kind": "npm", "url": registry}]):
                raise RuntimeError("apply did not re-resolve the saved plan and persist its Gateway and Marketplace config")

            status = _data(run_command([launcher, "status", "--json", "--platform-root", str(root)]),
                           "PC-001 request-file Gateway status")
            if status.get("running") is not True or status.get("reachable") is not True:
                raise RuntimeError("request-file Gateway install did not leave a running, reachable host")

            user_config = root / layout_value("sharedRuntimePaths.kb_kb_config_jsonc.statePath")
            user_config.write_text('{\n  // operator setting\n  "analytics": {"enabled": false}\n}\n', encoding="utf-8")
            user_before_update = user_config.read_bytes()
            update_args = [launcher, "update", "--json", "--index", str(update_index),
                           "--platform-root", str(root), "--registry", registry]
            updated = _data(run_command(update_args),
                            "PC-001 request-file Gateway update")
            updated_root = active_platform_root(root)
            updated_receipt = json.loads((updated_root / ".kb/v2/receipt.json").read_text(encoding="utf-8"))
            updated_plan = updated_receipt.get("plan", {})
            updated_request = updated_plan.get("request", {})
            updated_health = updated_receipt.get("verification", {}).get("hostHealthUrl")
            updated_gateway = next((item for item in updated_plan.get("serviceGraph", {}).get("services", [])
                                    if item.get("id") == "gateway"), {})
            updated_config_bytes = (updated_root / layout_value("generatedRuntimeConfig")).read_bytes()
            updated_config = json.loads(updated_config_bytes)
            effective_gateway = (updated_config.get("platform", {}).get("adapterOptions", {})
                                 .get("serviceTransport", {}).get("services", {}).get("gateway", {}))
            updated_marketplace_sources = updated_config.get("marketplace", {}).get("sources", [])
            effective_access_mode = (updated_config.get("gateway", {}).get("access", {})
                                     .get("mode"))
            if (updated.get("operation") != "update"
                    or updated_request.get("gatewayUrl") != gateway_url
                    or updated_request.get("marketplaceSources", {}).get("npmUrl") != registry
                    or effective_access_mode != "local"
                    or updated_health != gateway_url + "/health"
                    or updated_gateway.get("port") != urlsplit(gateway_url).port
                    or effective_gateway.get("url") != gateway_url
                    or updated_marketplace_sources != [{"kind": "npm", "url": registry}]):
                raise RuntimeError("update did not preserve the request-file Gateway and Marketplace config")
            if user_config.read_bytes() != user_before_update:
                raise RuntimeError("update modified the shared user config")
            if updated_config["platform"]["version"] != updated_plan["serviceGraph"]["platformVersion"]:
                raise RuntimeError("update did not activate matching generated config and receipt versions")

            user_after_update = user_before_update.replace(b"operator setting", b"edited operator setting")
            user_config.write_bytes(user_after_update)
            snapshot_id = updated["snapshot"]["id"]
            _data(run_command([launcher, "stop", "--json", "--platform-root", str(root)]),
                  "S-316 stop before rollback")
            _data(run_command([launcher, "rollback", "--json", "--yes", "--platform-root", str(root),
                               "--snapshot", snapshot_id, "--registry", registry]),
                  "S-316 rollback")
            restored_root = active_platform_root(root)
            restored_receipt = json.loads((restored_root / ".kb/v2/receipt.json").read_text(encoding="utf-8"))
            if (restored_root == updated_root
                    or restored_receipt["id"] != receipt["id"]
                    or (restored_root / layout_value("generatedRuntimeConfig")).read_bytes() != original_config
                    or user_config.read_bytes() != user_after_update):
                raise RuntimeError("rollback did not restore the prior generated config and preserve shared settings")
            _data(run_command(update_args), "S-316 repeat update after rollback")
            repeated_root = active_platform_root(root)
            repeated_receipt = json.loads((repeated_root / ".kb/v2/receipt.json").read_text(encoding="utf-8"))
            if (repeated_root == restored_root or repeated_receipt["plan"]["planHash"] != updated_plan["planHash"]
                    or (repeated_root / layout_value("generatedRuntimeConfig")).read_bytes() != updated_config_bytes
                    or user_config.read_bytes() != user_after_update):
                raise RuntimeError("the same update plan did not reactivate its generated config after rollback")
        finally:
            cleanup_installer_fixture_root(root, launcher, run_command)


def run_platform_cli(platform_root: Path, args: list[str], run_command: CommandRunner,
                     *, input_text: str | None = None) -> CompletedProcess:
    """Run the CLI installed for the requested root, independent of PATH shim ownership."""
    executable = active_platform_root(platform_root) / ".kb/v2/bin/kb"
    if not executable.is_file():
        raise RuntimeError(f"platform CLI is missing for {platform_root}: {executable}")
    options = {"input": input_text} if input_text is not None else {}
    return run_command(kb_command(args, executable=executable), **options)


def installer_primary_host_guard(root: Path, launcher: str,
                                 run_command: CommandRunner) -> Callable[[str, Callable[[], str | None]], str | None]:
    """Keep the primary host's run-state stable across each installer-case step."""
    lifecycle = InstallerHostLifecycle(launcher, run_command)

    def listener_context(payload: dict) -> str:
        host = payload.get("host", {})
        pid = host.get("pid", "unknown") if isinstance(host, dict) else "unknown"
        ports = []
        try:
            receipt = json.loads((active_platform_root(root) / ".kb/v2/receipt.json").read_text())
            plan = receipt.get("plan", {})
            host_url = plan.get("host", {}).get("healthUrl")
            if host_url and urlsplit(host_url).port:
                ports.append(str(urlsplit(host_url).port))
        except (OSError, json.JSONDecodeError, AttributeError, TypeError) as error:
            return f"root {root}, pid {pid}, port(s) unavailable: {error}"
        listeners = listener_state(ports)
        rendered_listeners = ", ".join(f"{port}/{owner_pid} ({command})"
                                        for port, owner_pid, command in listeners) or "none"
        return (f"root {root}, pid {pid}, port(s) {', '.join(sorted(set(ports))) or 'unknown'}, "
                f"listeners {rendered_listeners}")

    def listener_state(ports: list[str]) -> tuple[tuple[str, str, str], ...]:
        owners = []
        for port in sorted(set(ports)):
            result = run_command(["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-Fp", "-Fc"])
            if result.returncode == 1:
                continue
            if result.returncode != 0:
                raise RuntimeError(f"could not inspect listener ownership for port {port}: {result.stderr.strip()}")
            pid = None
            command = None
            for line in result.stdout.splitlines():
                if line.startswith("p"):
                    pid = line[1:]
                elif line.startswith("c") and pid:
                    command = line[1:]
                    owners.append((port, pid, command))
                    pid = None
                    command = None
            if pid is not None:
                owners.append((port, pid, command or "unknown"))
            if not result.stdout.strip():
                continue
        return tuple(sorted(owners))

    def signature(payload: dict) -> tuple[bool, str, str, tuple[tuple[str, str, str], ...]]:
        host = payload.get("host", {})
        running = isinstance(host, dict) and host.get("state") == "running"
        pid = str(host.get("pid", "unknown")) if isinstance(host, dict) else "unknown"
        try:
            receipt = json.loads((active_platform_root(root) / ".kb/v2/receipt.json").read_text())
            plan = receipt.get("plan", {})
            ports = []
            host_url = plan.get("host", {}).get("healthUrl")
            if host_url and urlsplit(host_url).port:
                ports.append(str(urlsplit(host_url).port))
            listeners = listener_state(ports)
        except (OSError, json.JSONDecodeError, AttributeError, TypeError) as error:
            return running, pid if running else "stopped", f"listener state unavailable: {error}", ()
        return running, pid if running else "stopped", ",".join(sorted(set(ports))), listeners

    def guard(name: str, check: Callable[[], str | None]) -> str | None:
        before_running, before = lifecycle.state(root)
        before_signature = signature(before)
        action_error: Exception | None = None
        message: str | None = None
        try:
            message = check()
        except Exception as error:
            action_error = error
        _, after = lifecycle.state(root)
        after_signature = signature(after)
        after_running = isinstance(after.get("host"), dict) and after["host"].get("state") == "running"
        violation = None
        if after_signature != before_signature:
            violation = (f"installer step {name!r} changed primary host run-state "
                         f"from {listener_context(before)} to {listener_context(after)}")
            try:
                if after_running != before_running:
                    lifecycle.set_running(root, before_running)
            except Exception as restore_error:
                violation += f"; restoration failed: {restore_error}"
        if action_error is not None:
            if violation:
                raise RuntimeError(f"{action_error}; {violation}") from action_error
            raise action_error
        if violation:
            raise RuntimeError(violation)
        return message

    return guard


def run_fixture_group(journey: Journey, label: str, run_fixture: Callable[[], Journey], *,
                      cases: Sequence[str] = ()) -> None:
    """Run a nested fixture journey inside the owning journey's host guard and keep its rows.

    The fixture always runs and always reports its claims: a guard that cannot
    observe the host is one failed row, not a reason to drop the group.
    """
    collected: list[Journey] = []
    failures: list[str] = []
    started = False

    def run() -> None:
        nonlocal started
        started = True
        fixture = run_fixture()
        if cases:
            recorded = {claim for step in fixture.steps for claim in step.cases}
            missing = sorted(set(cases) - recorded)
            if missing:
                raise RuntimeError(
                    f"fixture {label!r} did not record its declared claims: {', '.join(missing)}")
        collected.append(fixture)

    for attempt in (lambda: journey.step_guard(label, run), run):
        if started:
            break
        try:
            attempt()
        except Exception as error:
            failures.append(str(error) or error.__class__.__name__)
    for failure in failures:
        journey.step(f"installer fixture group: {label}", "journey.orchestration",
                     lambda failure=failure: failure, role="lifecycle")
    for fixture in collected:
        journey.steps.extend(fixture.steps)
        preserve_paths = set(getattr(journey, "preserve_fixture_roots", set()))
        preserve_paths.update(getattr(fixture, "preserve_fixture_roots", set()))
        if preserve_paths:
            journey.preserve_fixture_roots = preserve_paths


def cleanup_generated_fixture_roots(roots: Iterable[Path], preserve_paths: Iterable[Path] = ()) -> None:
    """Remove disposable roots unless cleanup failure left evidence to inspect."""
    preserved = {Path(path).resolve() for path in preserve_paths}
    for path in preserved:
        register_preserved_fixture_root(path)
    for root in roots:
        path = Path(root)
        if path.resolve() not in preserved:
            shutil.rmtree(path, ignore_errors=True)


def run_uninstall_decline_step(*, mode: str, args: list[str], receipt_path: Path,
                               run_pty: Callable[..., tuple[CompletedProcess, float]]) -> Journey:
    """Confirm terminal uninstall cancellation preserves the active receipt."""
    journey = Journey(mode, f"uninstall-decline-{mode}")

    def decline() -> None:
        before = receipt_path.read_bytes()
        prompt_seen = False

        def answer_no(transcript: str):
            nonlocal prompt_seen
            if not prompt_seen and "Continue? [y/N]" in transcript:
                prompt_seen = True
                return "n\n"
            return None

        result, _ = run_pty(args, on_output=answer_no)
        if (not prompt_seen or result.returncode != 1
                or "KB_INSTALL_OPERATION_CANCELLED" not in result.stdout
                or receipt_path.read_bytes() != before):
            raise RuntimeError("terminal decline did not preserve the receipt with KB_INSTALL_OPERATION_CANCELLED")

    journey.step("decline the terminal uninstall confirmation", "platform.uninstall", decline,
                 cases=["S-050.3"])
    return journey


def run_missing_project_request_steps(*, mode: str, launcher: str, stable_index: Path,
                                      home: Path, run_command: CommandRunner) -> Journey:
    """Reject a missing project in every request command before platform mutation."""
    journey = Journey(mode, f"missing-project-install-{mode}")

    def reject_missing_project(operations: tuple[str, ...]) -> None:
        def path_state(path: Path) -> tuple[str, bytes | str | None] | None:
            if path.is_symlink():
                return "symlink", str(path.readlink())
            if path.is_file():
                return "file", path.read_bytes()
            if path.is_dir():
                return "directory", None
            if path.exists():
                return "other", str(path.stat().st_mode)
            return None

        shim_path = Path(launcher).resolve().parent / "kb"
        registry_path = home / ".kb" / "projects.json"
        shim_before = path_state(shim_path)
        registry_before = path_state(registry_path)
        with tempfile.TemporaryDirectory(prefix="journey-missing-project-install-") as temp:
            root = Path(temp)
            project = root / "missing-project"
            for operation in operations:
                target = root / operation
                result = run_command([launcher, operation, "--json", "--index", str(stable_index),
                                      "--platform-root", str(target), "--project-root", str(project)])
                _, error = _diagnostic(result, f"{operation} with a missing project directory")
                hint = error.get("hint", "")
                receipt_path = target / ".kb" / "v2" / "receipt.json"
                scenario_path = target / ".kb" / "v2" / "scenarios" / "custom.json"
                shim_changed = path_state(shim_path) != shim_before
                registry_changed = path_state(registry_path) != registry_before
                if (result.returncode == 0 or error.get("code") != "KB_INSTALL_INPUT_REQUIRED"
                        or "must exist" not in error.get("message", "")
                        or "'mkdir' '-p'" not in hint
                        or "existing project directory" not in hint
                        or target.exists() or receipt_path.exists() or shim_changed or registry_changed
                        or scenario_path.exists() or Path(str(scenario_path) + ".tmp").exists()):
                    raise RuntimeError(f"missing project {operation} was not rejected before mutation: "
                                       f"exit={result.returncode}, code={error.get('code')}, "
                                       f"platform root exists={target.exists()}, receipt exists={receipt_path.exists()}, "
                                       f"shim changed={shim_changed}, project registry changed={registry_changed}, "
                                       f"scenario state exists={scenario_path.exists()}")

    journey.step("reject installation when the selected project directory is missing",
                 "platform.install", lambda: reject_missing_project(("install",)), cases=["S-187.7"])
    journey.step("reject plan and apply when the selected project directory is missing",
                 "platform.install", lambda: reject_missing_project(("plan", "apply")), cases=["S-187.8"])
    return journey


def _without_jsonc_comments(source: str) -> str:
    """Remove JSONC comments without changing comment markers inside strings."""
    output: list[str] = []
    quoted = escaped = False
    index = 0
    while index < len(source):
        char = source[index]
        following = source[index + 1] if index + 1 < len(source) else ""
        if quoted:
            output.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                quoted = False
            index += 1
        elif char == '"':
            quoted = True
            output.append(char)
            index += 1
        elif char == "/" and following == "/":
            index += 2
            while index < len(source) and source[index] not in "\r\n":
                index += 1
        elif char == "/" and following == "*":
            index += 2
            while index + 1 < len(source) and source[index:index + 2] != "*/":
                index += 1
            index = min(len(source), index + 2)
        elif char == ",":
            lookahead = index + 1
            while lookahead < len(source) and source[lookahead].isspace():
                lookahead += 1
            if lookahead < len(source) and source[lookahead] in "]}":
                index += 1
            else:
                output.append(char)
                index += 1
        else:
            output.append(char)
            index += 1
    return "".join(output)


def run_analytics_invalid_retention_step(*, mode: str, launcher: str, platform_root: Path,
                                         run_command: CommandRunner) -> Journey:
    """Prove invalid SQLite retention config fails a real installed host start."""
    journey = Journey(mode, f"analytics-invalid-retention-{mode}")

    def invalid_retention() -> None:
        config_path = active_platform_root(platform_root) / layout_value('sharedRuntimePaths.kb_kb_config_jsonc.platformPath')
        original_config = config_path.read_bytes()
        lifecycle = InstallerHostLifecycle(launcher, run_command)
        with lifecycle.preserve([platform_root]) as initial:
            action_error: Exception | None = None
            try:
                config = json.loads(_without_jsonc_comments(original_config.decode()))
                platform_config = config.setdefault("platform", {})
                options = platform_config.setdefault("adapterOptions", {})
                options.setdefault("analytics", {})["retentionDays"] = 0
                config_path.write_text(json.dumps(config, indent=2) + "\n")
                if initial[platform_root]:
                    lifecycle.set_running(platform_root, False)
                result = run_command([launcher, "start", "--platform-root", str(platform_root), "--json"])
                envelope, error = _diagnostic(result, "invalid analytics retention")
                detail = json.dumps(error, sort_keys=True)
                expected_hint = (
                    "kb config set --scope platform "
                    "platform.adapterOptions.analytics.retentionDays 90"
                )
                if (result.returncode != 1 or envelope.get("ok") is not False
                        or error.get("code") != "KB_CONFIG_INVALID"
                        or "platform.adapterOptions.analytics.retentionDays" not in detail
                        or "positive integer" not in detail
                        or expected_hint not in str(error.get("hint", ""))
                        or error.get("code") == "KB_RUNTIME_UNEXPECTED"):
                    raise RuntimeError(f"invalid analytics retention did not return its catalogued config error: {error}")
            except Exception as error:
                action_error = error
            try:
                config_path.write_bytes(original_config)
            except Exception as restore_error:
                if action_error is not None:
                    raise RuntimeError(f"{action_error}; could not restore the platform config: {restore_error}") from action_error
                raise
            if action_error is not None:
                raise action_error

    journey.step("reject invalid SQLite retention during installed host startup", "platform.install",
                 invalid_retention, cases=["S-191.7"])
    return journey


def run_offline_plan_step(*, mode: str, launcher: str, stable_index: Path,
                          platform_root: Path, run_command: CommandRunner) -> Journey:
    """Populate a dedicated root's verified artifact cache, then resolve offline from it."""
    journey = Journey(mode, f"offline-plan-{mode}")

    def offline_plan() -> None:
        root = platform_root.parent / "s181-offline-root"
        lifecycle = InstallerHostLifecycle(launcher, run_command)
        with lifecycle.preserve([platform_root]) as initial:
            primary_was_running = initial[platform_root]
            if primary_was_running:
                lifecycle.set_running(platform_root, False)
            _data(run_command([launcher, "apply", "--json", "--index", str(stable_index),
                               "--platform-channel", "stable", "--platform-root", str(root)]),
                  "online cache priming apply")
            current_link = root / layout_value("currentLink")
            spellings = [root, current_link, current_link.resolve(strict=True)]
            for spelling in spellings:
                plan = _json_command(run_command, [launcher, "plan", "--json", "--index", str(stable_index),
                                                   "--platform-channel", "stable", "--offline",
                                                   "--platform-root", str(spelling)], "offline plan").get("plan", {})
                artifacts = plan.get("artifacts", [])
                if (plan.get("request", {}).get("source") != "offline" or not artifacts
                        or any(item.get("resolvedFrom") != "cache" or item.get("resolvedUrl") for item in artifacts)):
                    raise RuntimeError(f"offline plan for {spelling} omitted cache provenance or claimed registry/network resolution")

    journey.step("resolve a fresh request from the local artifact cache", "platform.install", offline_plan,
                 cases=["S-181.4"])
    return journey


def assert_offline_cache_receipt(receipt: dict, label: str) -> None:
    plan = receipt.get("plan", {})
    request = plan.get("request", {})
    artifacts = plan.get("artifacts", [])
    if (request.get("source") != "offline" or not artifacts
            or any(item.get("resolvedFrom") != "cache" or item.get("resolvedUrl") for item in artifacts)):
        raise RuntimeError(f"{label} receipt did not prove cache-only offline resolution")


def run_offline_generated_secret_install_step(*, mode: str, launcher: str, stable_index: Path,
                                             platform_root: Path,
                                             run_command: CommandRunner) -> Journey:
    """Exercise generated-secret install and reapply using the install-owned cache."""
    journey = Journey(mode, f"offline-generated-secret-install-{mode}")

    def install_and_reapply() -> None:
        root = (platform_root.parent / "s181-offline-generated-secret-root").resolve()
        gateway_url = unused_loopback_gateway_url()
        root.mkdir(parents=True, exist_ok=True)
        def exercise() -> None:
            plan = _json_command(run_command, [launcher, "plan", "--json", "--index", str(stable_index),
                                               "--platform-channel", "stable", "--platform-root", str(root),
                                               "--gateway-url", gateway_url],
                                 "S-181.7 cache source plan").get("plan", {})
            artifacts = plan.get("artifacts", [])
            if not artifacts:
                raise RuntimeError("S-181.7 plan resolved no artifacts to cache")
            index = json.loads(stable_index.read_text())
            stable_version = index.get("channels", {}).get("stable")
            selected = next((release for release in index.get("platforms", [])
                             if release.get("version") == stable_version), None)
            declarations = list((selected or {}).get("config", []))
            declarations.extend(item for member in (selected or {}).get("members", [])
                                for item in member.get("config", []))
            generated = [item for item in declarations
                         if item.get("secret") is True and item.get("generate") is True]
            if not generated:
                raise RuntimeError("S-181.7 selected sealed platform does not declare generated secret inputs")

            cache_root = root / layout_value("sharedRuntimePaths.kb_v2_cache.statePath")
            package_manager_root = root / layout_value("packageManagerStateDirectories.installer.path")
            provisioned = _data(run_command([launcher, "install", "--json", "--index", str(stable_index),
                                             "--platform-channel", "stable", "--platform-root", str(root),
                                             "--gateway-url", gateway_url,
                                             "--secret-env", "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD"],
                                            timeout=1200), "S-181.7 same-release online provisioning")
            if provisioned.get("operation") != "apply":
                raise RuntimeError("S-181.7 same-release provisioning did not complete through the install apply")

            lifecycle = InstallerHostLifecycle(launcher, run_command)
            running, _ = lifecycle.state(root)
            if running:
                lifecycle.set_running(root, False)

            # The online same-release install creates the product-owned root,
            # provisions its Corepack/pnpm state, and fills the checksum-verified
            # V2 cache. Verify those bytes before clearing only installed versions
            # and generated secrets to return to an empty first-install target.
            for artifact in artifacts:
                digest = artifact.get("sha256")
                if not digest:
                    raise RuntimeError(f"S-181.7 online plan omitted the checksum for {artifact.get('id')}")
                cached = (cache_root / "binaries" / digest if artifact.get("kind") == "binary"
                          else cache_root / "packages" / f"{digest}.tgz")
                if not cached.is_file() or hashlib.sha256(cached.read_bytes()).hexdigest() != digest:
                    raise RuntimeError(f"S-181.7 online provisioning did not prime verified cache bytes for {artifact.get('id')}")

            owner_path = root / layout_value("ownershipRecord")
            state_root = root / layout_value("sharedStateDirectory")
            if (not owner_path.is_file() or not package_manager_root.is_dir()
                    or not cache_root.is_dir()):
                raise RuntimeError("S-181.7 online provisioning omitted product-owned install state")

            def remove_path(path: Path) -> None:
                if path.is_symlink() or path.is_file():
                    path.unlink()
                elif path.exists():
                    shutil.rmtree(path)

            for path in root.iterdir():
                if path not in {owner_path, state_root}:
                    remove_path(path)
            for path in state_root.iterdir():
                if path not in {package_manager_root, cache_root}:
                    remove_path(path)
            if any(path.name != state_root.name and path != owner_path for path in root.iterdir()):
                raise RuntimeError("S-181.7 provisioning reset left an active installation entry")

            installed = _data(run_command([launcher, "install", "--json", "--offline", "--index",
                                           str(stable_index), "--platform-channel", "stable",
                                           "--platform-root", str(root), "--gateway-url", gateway_url, "--secret-env",
                                           "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD"], timeout=1200),
                             "S-181.7 offline generated-secret install")
            receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
            receipt = json.loads(receipt_path.read_text())
            assert_offline_cache_receipt(receipt, "S-181.7 offline install")
            canonical_root = str(root.resolve())
            if (installed.get("operation") != "apply"
                    or receipt.get("plan", {}).get("request", {}).get("platformRoot") != canonical_root):
                raise RuntimeError("S-181.7 install did not activate a receipt for the canonical stable root")
            active = active_platform_root(root)
            secret_state_path = active / layout_value("sharedRuntimePaths.kb_v2_secret-state_json.platformPath")
            if not secret_state_path.is_file():
                raise RuntimeError("S-181.7 generated-secret install omitted the active version secret state")
            secret_state = json.loads(secret_state_path.read_text())
            persisted_generated = {item.get("id") for item in generated
                                   if item.get("id") != "gateway.bootstrap.password"}
            if not any(secret_state.get("requirements", {}).get(secret_id)
                       for secret_id in persisted_generated):
                raise RuntimeError("S-181.7 install did not persist a generated non-bootstrap secret")

            reapplied = _data(run_command([launcher, "apply", "--json", "--offline", "--index",
                                           str(stable_index), "--platform-channel", "stable",
                                           "--platform-root", str(root), "--gateway-url", gateway_url],
                                          timeout=1200), "S-181.7 offline reapply")
            if reapplied.get("operation") != "apply" or not receipt_path.is_file():
                raise RuntimeError("S-181.7 offline reapply did not preserve an active receipt")
            reapplied_receipt = json.loads(receipt_path.read_text())
            assert_offline_cache_receipt(reapplied_receipt, "S-181.7 offline reapply")

            artifact = artifacts[0]
            digest = artifact["sha256"]
            cache_path = (cache_root / "packages" / f"{digest}.tgz" if artifact.get("package")
                          else cache_root / "binaries" / digest)
            cache_path.unlink()
            refused = run_command([launcher, "apply", "--json", "--offline", "--index",
                                   str(stable_index), "--platform-channel", "stable",
                                   "--platform-root", str(root), "--gateway-url", gateway_url], timeout=1200)
            envelope, error = _diagnostic(refused, "S-181.7 missing offline artifact")
            detail = error.get("details", {})
            if (refused.returncode == 0 or envelope.get("ok") is not False
                    or error.get("code") != "KB_INSTALL_OFFLINE_ARTIFACT_MISSING"
                    or error.get("code") == "KB_RUNTIME_DIAGNOSTIC_CONTRACT_VIOLATION"
                    or detail.get("artifact") != artifact.get("id")
                    or detail.get("cachePath") != str(cache_path)):
                raise RuntimeError(f"S-181.7 missing cache refusal lost its exact diagnostic: {error}")

        operation_error: BaseException | None = None
        try:
            exercise()
        except BaseException as error:
            operation_error = error

        cleanup_error: BaseException | None = None
        try:
            owner_path = root / layout_value("ownershipRecord")
            if owner_path.is_file():
                lifecycle = InstallerHostLifecycle(launcher, run_command)
                try:
                    running, _ = lifecycle.state(root)
                except Exception as status_error:
                    try:
                        lifecycle.set_running(root, False)
                    except Exception as stop_error:
                        raise RuntimeError(f"status failed: {status_error}; stop failed: {stop_error}") from status_error
                    running = False
                if running:
                    lifecycle.set_running(root, False)
                receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
                if receipt_path.is_file():
                    removed = _data(run_command([launcher, "uninstall", "--yes", "--json",
                                                 "--platform-root", str(root)], timeout=1200),
                                    "S-181.7 disposable root cleanup")
                    if removed.get("operation") != "uninstall":
                        raise RuntimeError("S-181.7 disposable root cleanup did not uninstall its Gateway row")
        except BaseException as error:
            cleanup_error = error

        if operation_error is not None:
            if cleanup_error is not None:
                preserve_paths = set(getattr(journey, "preserve_fixture_roots", set()))
                preserve_paths.add(root)
                journey.preserve_fixture_roots = preserve_paths
                register_preserved_fixture_root(root)
                raise RuntimeError(
                    f"{operation_error}; disposable root preserved at {root}; cleanup failed: {cleanup_error}"
                ) from operation_error
            raise operation_error
        if cleanup_error is not None:
            preserve_paths = set(getattr(journey, "preserve_fixture_roots", set()))
            preserve_paths.add(root)
            journey.preserve_fixture_roots = preserve_paths
            register_preserved_fixture_root(root)
            raise RuntimeError(f"disposable root preserved at {root}; cleanup failed: {cleanup_error}") from cleanup_error

    journey.step("install and reapply generated secrets from the offline artifact cache",
                 "platform.install", install_and_reapply, cases=["S-181.7"])
    return journey


def run_secondary_root_gateway_isolation_step(*, mode: str, launcher: str, primary_root: Path,
                                             secondary_root: Path, admin_password: str,
                                             run_command: CommandRunner) -> Journey:
    """Check the secondary root while live, then verify its stopped-host error."""
    journey = Journey(mode, f"secondary-gateway-isolation-{mode}")
    try:
        primary_receipt = active_platform_root(primary_root) / ".kb/v2/receipt.json"
        secondary_receipt = active_platform_root(secondary_root) / ".kb/v2/receipt.json"
    except FileNotFoundError as error:
        journey.step("isolate the secondary Gateway from the primary root", "platform.install",
                     lambda: f"prerequisite installation is missing: {error}", cases=["PC-001.12"])
        return journey

    def gateway_isolation() -> None:
        primary_installation = json.loads(primary_receipt.read_text()).get("installationId")
        secondary_data = json.loads(secondary_receipt.read_text())
        secondary_installation = secondary_data.get("installationId")
        gateway_url = secondary_data.get("plan", {}).get("request", {}).get("gatewayUrl", "")
        primary_gateway = json.loads(primary_receipt.read_text()).get("verification", {}).get("hostHealthUrl", "")
        primary_port, secondary_port = urlsplit(primary_gateway).port, urlsplit(gateway_url).port
        if not primary_port or not secondary_port or secondary_port == primary_port:
            raise RuntimeError(f"secondary root receipt does not declare a distinct Gateway address: {gateway_url}")

        lifecycle = InstallerHostLifecycle(launcher, run_command)
        with lifecycle.preserve([primary_root, secondary_root]) as initial:
            for root in (primary_root, secondary_root):
                if not initial[root]:
                    lifecycle.set_running(root, True)

            admin_email = "journey-admin@example.test"
            login = run_platform_cli(secondary_root, [
                "auth", "login", "--gateway-url", gateway_url, "--email", admin_email, "--password-stdin",
            ], run_command, input_text=admin_password + "\n")
            if login.returncode != 0:
                raise RuntimeError("could not authenticate to the secured secondary Gateway with its fixture admin")

            live = run_platform_cli(secondary_root, ["adapter", "list", "--json"], run_command)
            _, live_data = _payload(live, "secondary root adapter list while running")
            if not isinstance(live_data.get("adapters"), list):
                raise RuntimeError("running secondary root adapter list omitted adapter state")

            lifecycle.set_running(secondary_root, False)
            stopped = run_platform_cli(secondary_root, ["adapter", "list", "--json"], run_command)
            _, error = _diagnostic(stopped, "secondary root adapter list while stopped")
            unreachable_hint = f'Run "kb-create start --platform-root {secondary_root}" and retry the command.'
            unreachable = error.get("code") == "KB_HOST_UNREACHABLE" and error.get("hint") == unreachable_hint
            primary_answers = (error.get("code") == "KB_HOST_IDENTITY_MISMATCH"
                               and error.get("details", {}).get("actualInstallationId") == primary_installation
                               and error.get("details", {}).get("expectedInstallationId") == secondary_installation)
            if stopped.returncode == 0 or not (unreachable or primary_answers):
                raise RuntimeError(f"stopped secondary root did not identify its own unavailable Gateway: {error}")

    journey.step("verify the secondary root's Gateway while running and stopped", "platform.install",
                 gateway_isolation, cases=["PC-001.12"])
    return journey


def run_stable_layout_contract_refusal_step(*, mode: str, platform_root: Path,
                                            run_command: CommandRunner) -> Journey:
    """Verify the installed CLI refuses a stable-root-only layout contract."""
    journey = Journey(mode, f"stable-layout-contract-refusal-{mode}")

    def refuse_stable_contract() -> None:
        active_root = active_platform_root(platform_root)
        contract_suffix = (".kb", "v2", "platform-layout.json")
        active_contract = active_root.joinpath(*contract_suffix)
        stable_contract = platform_root.joinpath(*contract_suffix)
        expected_path = installed_path(platform_root, "currentLink", *contract_suffix)
        if not active_contract.is_file():
            raise RuntimeError(f"active version layout contract is missing before fixture setup: {active_contract}")
        original_active = active_contract.read_bytes()
        original_active_mode = stat.S_IMODE(active_contract.stat().st_mode)
        original_stable = stable_contract.read_bytes() if stable_contract.exists() else None
        original_stable_mode = stat.S_IMODE(stable_contract.stat().st_mode) if original_stable is not None else None
        stable_parent_existed = stable_contract.parent.exists()
        stable_kb_parent_existed = stable_contract.parent.parent.exists()
        root_before = snapshot_tree(platform_root)
        contract_bytes = workspace_resource("tools", "kb-create", "v2", "contracts", "platform-layout.json").read_bytes()
        failure: BaseException | None = None
        try:
            stable_contract.parent.mkdir(parents=True, exist_ok=True)
            stable_contract.write_bytes(contract_bytes)
            active_contract.unlink()
            result = run_platform_cli(platform_root, ["adapter", "list", "--json"], run_command)
            _, error = _diagnostic(result, "stable-root-only platform layout contract")
            if (error.get("code") != "KB_CONFIG_INVALID"
                    or error.get("details", {}).get("contractPath") != str(expected_path)
                    or error.get("details", {}).get("remedyOperation") != "update"
                    or error.get("details", {}).get("remedyPlatformRoot") != str(platform_root)):
                raise RuntimeError(f"CLI did not diagnose the stable-root-only platform layout contract: {error}")
        except BaseException as error:
            failure = error

        restore_error: Exception | None = None
        try:
            active_contract.write_bytes(original_active)
            os.chmod(active_contract, original_active_mode)
            if original_stable is None:
                stable_contract.unlink(missing_ok=True)
            else:
                stable_contract.write_bytes(original_stable)
                if original_stable_mode is not None:
                    os.chmod(stable_contract, original_stable_mode)
            if not stable_parent_existed:
                stable_contract.parent.rmdir()
            if not stable_kb_parent_existed:
                stable_contract.parent.parent.rmdir()
            if snapshot_tree(platform_root) != root_before:
                raise RuntimeError("stable-layout contract fixture did not restore the install root byte-for-byte")
        except Exception as error:
            restore_error = error
        if failure is not None and restore_error is not None:
            raise RuntimeError(f"{failure}; fixture restoration failed: {restore_error}") from failure
        if failure is not None:
            raise failure
        if restore_error is not None:
            raise RuntimeError(f"fixture restoration failed: {restore_error}") from restore_error

    journey.step("refuse a stable-root-only layout contract", "cli", refuse_stable_contract,
                 cases=["S-054.23"])
    return journey


@contextmanager
def private_json_file(document: dict, parent: Path, prefix: str):
    """Write a private JSON fixture file and remove it when its command finishes."""
    path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=prefix,
                                         suffix=".json", dir=parent, delete=False) as stream:
            path = Path(stream.name)
            stream.write(json.dumps(document))
        path.chmod(0o600)
        yield path
    finally:
        if path is not None:
            path.unlink(missing_ok=True)


def external_transport_config(plan: dict) -> dict:
    """Carry stable non-Gateway service addresses into a plan with a Gateway override."""
    stable_urls = {service_id: url for service_id, url in service_transport_urls(plan).items()
                   if service_id != "gateway"}
    return {"serviceTransportURLs": stable_urls} if stable_urls else {}


@contextmanager
def secondary_install_request_file(secondary_plan: dict, root: Path,
                                   project_root: Path | None = None, *,
                                   include_gateway_url: bool = True):
    """Write the scenario-resolved request for a secondary root."""
    request = copy.deepcopy(secondary_plan.get("request"))
    if not isinstance(request, dict) or not request:
        raise RuntimeError("secondary plan omitted its normalized request")
    if not include_gateway_url:
        request.pop("gatewayUrl", None)
    request["platformRoot"] = str(root)
    if project_root is not None:
        request["projectRoot"] = str(project_root)
    else:
        request.pop("projectRoot", None)
    with private_json_file(request, root.parent, ".pc001-request-") as request_path:
        yield request_path


@contextmanager
def occupied_loopback_gateway_port(port: int):
    """Hold a loopback TCP port for the duration of a Gateway allocation check."""
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", port))
        listener.listen(1)
    except OSError as error:
        listener.close()
        raise RuntimeError(f"cannot reserve required PC-001.10 loopback port {port}") from error
    try:
        yield
    finally:
        listener.close()


def assert_pc001_blocked_gateway_plans(preview_plan: dict, configured_plan: dict) -> None:
    """Require both no-override plans to skip the occupied 4100 port to 4200."""
    expected = "http://127.0.0.1:4200"
    preview_gateway = preview_plan.get("request", {}).get("gatewayUrl")
    configured_gateway = configured_plan.get("request", {}).get("gatewayUrl")
    if preview_gateway != expected:
        raise RuntimeError(f"PC-001.10 expected the occupied-port preview to select {expected}, got {preview_gateway}")
    if configured_gateway != expected or configured_gateway != preview_gateway:
        raise RuntimeError(f"PC-001.10 configured plan changed the expected Gateway address: {configured_gateway}")


def run_gateway_allocation_step(*, mode: str, launcher: str, stable_index: Path,
                                primary_root: Path, automatic_root: Path,
                                explicit_root: Path, run_command: CommandRunner) -> Journey:
    """Verify the automatically assigned root address and explicit override."""
    journey = Journey(mode, f"gateway-allocation-{mode}")

    def assert_allocation_domain(plan: dict, gateway_port: int, label: str) -> None:
        if gateway_graph_port(plan, label) != gateway_port:
            raise RuntimeError(f"{label} Gateway allocation does not match the asserted address")
        if gateway_port < 4000 or gateway_port > 9900 or (gateway_port - 4000) % 100:
            raise RuntimeError(f"{label} Gateway allocation left the 4000–9900 product domain: {gateway_port}")
        transport_ports = (port for service_id, port in service_transport_ports(plan).items()
                           if service_id == "gateway")
        unsafe_ports = [port for port in [gateway_port, *transport_ports] if port >= 32768]
        if unsafe_ports:
            raise RuntimeError(f"{label} produced service ports in the conventional ephemeral range: {unsafe_ports}")

    def verify_gateway_addresses() -> None:
        primary_receipt = json.loads((active_platform_root(primary_root) / ".kb/v2/receipt.json").read_text())
        automatic_receipt = json.loads((active_platform_root(automatic_root) / ".kb/v2/receipt.json").read_text())
        primary_url = primary_receipt.get("verification", {}).get("hostHealthUrl", "")
        automatic_url = automatic_receipt.get("verification", {}).get("hostHealthUrl", "")
        primary_port, automatic_port = urlsplit(primary_url).port, urlsplit(automatic_url).port
        if not primary_port or automatic_port != primary_port + 200:
            raise RuntimeError(f"no-flag apply did not allocate the next Gateway offset: {automatic_url}")
        automatic_plan = automatic_receipt.get("plan", {})
        automatic_services = automatic_plan.get("serviceGraph", {}).get("services", [])
        assert_allocation_domain(automatic_plan, automatic_port, "secondary receipt")
        primary_plan = primary_receipt.get("plan", {})
        assert_allocation_domain(primary_plan, primary_port, "primary receipt")
        primary_ports = service_ports(primary_plan)
        primary_transport_urls = service_transport_urls(primary_plan)
        assert_root_offset(automatic_plan, primary_ports, primary_transport_urls, 200,
                           "secondary receipt")
        InstallerHostLifecycle(launcher, run_command).set_running(automatic_root, False)

        explicit_installed = False
        try:
            project_root = explicit_root.parent / "pc001-explicit-gateway-project"
            project_root.mkdir(parents=True, exist_ok=True)
            explicit_gateway = "http://127.0.0.1:4300"
            config = external_transport_config(primary_plan)
            with private_json_file(config, explicit_root.parent, ".pc001-config-") as config_path:
                plan_result = run_command([launcher, "plan", "--json", "--index", str(stable_index),
                                           "--platform-channel", "stable", "--platform-root", str(explicit_root),
                                           "--service-profile", "default", "--scenario", "custom",
                                           "--scenario-answers", json.dumps({"access.mode": "local"}),
                                           "--gateway-url", explicit_gateway, "--project-root", str(project_root),
                                           "--config", str(config_path)])
                explicit_plan = _data(plan_result, "explicit secondary plan").get("plan", {})
                with secondary_install_request_file(explicit_plan, explicit_root,
                                                    project_root) as request_path:
                    result = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                          "--input", str(request_path), "--platform-root", str(explicit_root),
                                          "--project-root", str(project_root)])
            explicit_installed = (active_platform_root(explicit_root) / ".kb/v2/receipt.json").is_file()
            data = _data(result, "explicit Gateway install")
            if not shim_owner_matches(data, install_root=explicit_root, expected_owner=primary_root):
                raise RuntimeError(f"explicit secondary install reported the wrong shim owner: {data.get('shim')}")
            explicit_receipt = data.get("receipt", {})
            explicit_url = explicit_receipt.get("verification", {}).get("hostHealthUrl", "")
            if explicit_url != "http://127.0.0.1:4300/health":
                raise RuntimeError(f"explicit Gateway override was not recorded in the receipt: {explicit_url}")
            explicit_plan = explicit_receipt.get("plan", {})
            assert_allocation_domain(explicit_plan, 4300, "explicit secondary receipt")
            assert_root_offset(explicit_plan, primary_ports, primary_transport_urls, 300,
                               "explicit secondary receipt")
            persisted_explicit = json.loads(
                (active_platform_root(explicit_root) / ".kb/v2/receipt.json").read_text())
            persisted_plan = persisted_explicit.get("plan", {})
            if (persisted_explicit.get("verification", {}).get("hostHealthUrl") != explicit_url
                    or service_transport_urls(persisted_plan) != service_transport_urls(explicit_plan)):
                raise RuntimeError("explicit secondary receipt did not persist the configured transport URLs")
            assert_root_offset(persisted_plan, primary_ports, primary_transport_urls, 300,
                               "persisted explicit secondary receipt")

            registry_path = (primary_root.parent / "pc001-gateway-xdg-data" / "kb-create"
                             / "gateway-roots.json")
            registry = json.loads(registry_path.read_text(encoding="utf-8"))
            roots = registry.get("roots", [])
            expected_roots = {
                primary_receipt.get("installationId"): (primary_root,
                    primary_url.removesuffix("/health")),
                automatic_receipt.get("installationId"): (automatic_root,
                    automatic_url.removesuffix("/health")),
                explicit_receipt.get("installationId"): (explicit_root,
                    explicit_url.removesuffix("/health")),
            }
            if (len(expected_roots) != 3
                    or not all(isinstance(installation_id, str) and installation_id
                        for installation_id in expected_roots)
                    or len(roots) != len(expected_roots)
                    or len({row.get("installationId") for row in roots if isinstance(row, dict)}) != len(roots)
                    or any(sum(1 for row in roots if isinstance(row, dict)
                               and row.get("installationId") == installation_id
                               and same_platform_root(row.get("platformRoot"), expected_root)
                               and row.get("url") == expected_url) != 1
                           for installation_id, (expected_root, expected_url) in expected_roots.items())):
                raise RuntimeError("Gateway registry did not retain exactly one row for each of roots A, B, and C")

            next_plan = _data(run_command([launcher, "plan", "--json", "--index", str(stable_index),
                                           "--platform-channel", "stable", "--platform-root",
                                           str(explicit_root.parent / "root-d")]), "plan after stopped root allocation").get("plan", {})
            next_url = next_plan.get("request", {}).get("gatewayUrl", "")
            if urlsplit(next_url).port != primary_port + 100:
                raise RuntimeError(f"released loopback port was not reused by the next root: new root planned {next_url}")
            assert_allocation_domain(next_plan, urlsplit(next_url).port, "next planned root")
            assert_managed_root_offset(next_plan, primary_ports, primary_transport_urls, 100,
                                       "next planned root")

            planned = _data(run_command([launcher, "plan", "--json", "--index", str(stable_index),
                                         "--platform-channel", "stable", "--platform-root",
                                         str(automatic_root)]), "repeat automatic Gateway plan").get("plan", {})
            if (planned.get("request", {}).get("gatewayUrl") != automatic_url.removesuffix("/health")
                    or planned.get("host", {}).get("healthUrl") != automatic_url
                    or planned.get("serviceGraph", {}).get("services") != automatic_services):
                raise RuntimeError(f"replanning changed the stopped root's Gateway or service ports: {planned}")
            assert_allocation_domain(planned, automatic_port, "re-planned secondary root")
        finally:
            if explicit_installed:
                stop_installer_fixture_host(explicit_root, launcher, run_command)

    journey.step("allocate an unused Gateway address by default and honor an explicit override",
                 "platform.install", verify_gateway_addresses, cases=["PC-001.10", "PC-001.16"])

    return journey


def isolated_gateway_registry_runner(*, primary_root: Path, env: Mapping[str, str],
                                     run_command: CommandRunner) -> CommandRunner:
    """Use a fresh registry seeded only with the primary installation for PC-001.10."""
    primary_receipt_path = active_platform_root(primary_root) / ".kb/v2/receipt.json"
    primary_receipt = json.loads(primary_receipt_path.read_text(encoding="utf-8"))
    verification = primary_receipt.get("verification", {})
    health_url = verification.get("hostHealthUrl") if isinstance(verification, dict) else None
    installation_id = primary_receipt.get("installationId")
    parsed = urlsplit(health_url) if isinstance(health_url, str) else None
    if (not isinstance(installation_id, str) or not installation_id or parsed is None
            or not parsed.scheme or not parsed.netloc):
        raise RuntimeError("PC-001.10 primary receipt omitted its installation identity or Gateway URL")
    primary_url = parsed._replace(path=parsed.path.removesuffix("/health").rstrip("/"),
                                  query="", fragment="").geturl()
    user_data_home = Path(env.get("XDG_DATA_HOME") or
                          (Path(env.get("HOME", str(Path.home()))) / ".local" / "share"))
    source_registry_path = user_data_home / "kb-create" / "gateway-roots.json"
    try:
        source_registry = json.loads(source_registry_path.read_text(encoding="utf-8"))
        primary_rows = [row for row in source_registry.get("roots", [])
                        if isinstance(row, dict) and row.get("installationId") == installation_id]
    except (OSError, UnicodeError, json.JSONDecodeError, AttributeError) as error:
        raise RuntimeError("PC-001.10 primary Gateway registry row is unavailable") from error
    if len(primary_rows) != 1:
        raise RuntimeError("PC-001.10 expected exactly one registered Gateway row for primary root A")
    primary_row = primary_rows[0]
    if (not same_platform_root(primary_row.get("platformRoot"), primary_root)
            or primary_row.get("url") != primary_url):
        raise RuntimeError("PC-001.10 primary Gateway registry row disagrees with its receipt")
    data_home = primary_root.parent / "pc001-gateway-xdg-data"
    registry_dir = data_home / "kb-create"
    registry_dir.mkdir(parents=True, exist_ok=True)
    registry_path = registry_dir / "gateway-roots.json"
    registry = {
        "schema": 2,
        "roots": [primary_row],
    }
    registry_path.write_text(json.dumps(registry, indent=2) + "\n", encoding="utf-8")
    registry_path.chmod(0o600)

    def run_isolated(args: list[str], **kwargs):
        command_env = dict(env)
        supplied_env = kwargs.pop("env", None)
        if supplied_env:
            command_env.update(supplied_env)
        command_env["XDG_DATA_HOME"] = str(data_home)
        return run_command(args, env=command_env, **kwargs)

    return run_isolated


def same_platform_root(recorded_root: object, expected_root: Path) -> bool:
    """Compare install paths by filesystem identity, including `current` symlinks."""
    if not isinstance(recorded_root, str) or not recorded_root:
        return False
    try:
        expected_platform_root = installed_path(expected_root, "currentLink")
        return Path(recorded_root).resolve(strict=True) == expected_platform_root.resolve(strict=True)
    except OSError:
        return False


def run_json_install_project_step(*, mode: str, launcher: str, stable_index: Path,
                                  platform_root: Path, project_root: Path,
                                  run_command: CommandRunner) -> Journey:
    """Install a custom scenario in JSON mode and verify its project registry entry."""
    journey = Journey(mode, f"json-install-project-{mode}")
    installed = False

    def install_and_show() -> None:
        nonlocal installed
        platform_root.parent.mkdir(parents=True, exist_ok=True)
        platform_root.mkdir(parents=True, exist_ok=True)
        project_root.mkdir(parents=True, exist_ok=True)
        try:
            result = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                  "--platform-root", str(platform_root), "--service-profile", "default",
                                  "--scenario", "custom", "--scenario-answers", '{"access.mode":"local"}',
                                  "--gateway-url", unused_loopback_gateway_url(),
                                  "--project-root", str(project_root)])
            install_data = _data(result, "JSON custom-scenario install with project")
            receipt = install_data.get("receipt", {})
            selected_path = str(project_root.absolute())
            canonical_path = str(project_root.resolve())
            shown = _data(run_platform_cli(platform_root, ["project", "show", str(project_root), "--json"], run_command),
                          "registered project after JSON install").get("project", {})
            if (shown.get("path") != canonical_path or not shown.get("id")
                    or receipt.get("projectSelectedPath") != selected_path
                    or receipt.get("projectCanonicalPath") != canonical_path
                    or receipt.get("projectId") != shown.get("id")):
                raise RuntimeError(f"JSON install did not register the canonical project path: {shown}")
            repeated = _data(run_platform_cli(platform_root,
                                              ["project", "add", str(project_root), "--json"], run_command),
                             "idempotent add of installer-registered project")
            if repeated.get("alreadyExisted") is not True or repeated.get("project", {}).get("id") != shown.get("id"):
                raise RuntimeError("duplicate project add did not return the existing registration")
            if (project_root / ".kb").exists():
                raise RuntimeError("JSON project registration wrote KB Labs files into the project repository")
            installed = True
        except Exception:
            cleanup_installer_fixture_root(platform_root, launcher, run_command)
            raise

    def update_after_project_removed() -> None:
        if not installed:
            raise RuntimeError("project install fixture did not complete")
        request_path = platform_root.parent / "s187-receipt-request.json"
        try:
            receipt = json.loads((active_platform_root(platform_root) / ".kb/v2/receipt.json").read_text())
            request_path.write_text(json.dumps(receipt["plan"]["request"]))
            shutil.rmtree(project_root)
            updated = _data(run_command([launcher, "update", "--json", "--index", str(stable_index),
                                         "--input", str(request_path)]),
                            "update after registered project directory was removed")
            if updated.get("ok") is not True or not updated.get("alreadyUpToDate"):
                raise RuntimeError(f"update did not accept the receipt request after project removal: {updated}")
        finally:
            request_path.unlink(missing_ok=True)
            cleanup_installer_fixture_root(platform_root, launcher, run_command)

    def reject_changed_project_selection() -> None:
        recorded = project_root
        selected = platform_root.parent / "s187-changed-project-alias"
        if not selected.exists():
            selected.symlink_to(recorded, target_is_directory=True)
        receipt_path = active_platform_root(platform_root) / ".kb/v2/receipt.json"
        before = receipt_path.read_bytes()
        before_root = snapshot_tree(platform_root)
        result = run_command([launcher, "install", "--json", "--index", str(stable_index),
                              "--platform-root", str(platform_root), "--project-root", str(selected)])
        _, failure = _diagnostic(result, "install with a changed project selection")
        if (failure.get("code") != "KB_INSTALL_PROJECT_SELECTION_CHANGED"
                or "path spelling differs" not in failure.get("message", "")
                or "different project" in failure.get("message", "").lower()
                or not _hint_has_argv(failure.get("hint", ""), kb_command([ "project", "add"]))
                or not _hint_has_argv(failure.get("hint", ""), kb_command([ "project", "show"]))
                or receipt_path.read_bytes() != before or snapshot_tree(platform_root) != before_root):
            raise RuntimeError("changed project selection was not refused before the active receipt changed")
        apply_result = run_command([launcher, "apply", "--json", "--index", str(stable_index),
                                    "--platform-root", str(platform_root), "--project-root", str(selected)])
        _, apply_failure = _diagnostic(apply_result, "apply with a changed project selection")
        if (apply_failure.get("code") != "KB_INSTALL_PROJECT_SELECTION_CHANGED"
                or not _hint_has_argv(apply_failure.get("hint", ""), kb_command([ "project", "add"]))
                or not _hint_has_argv(apply_failure.get("hint", ""), kb_command([ "project", "show"]))
                or receipt_path.read_bytes() != before or snapshot_tree(platform_root) != before_root):
            raise RuntimeError("apply changed the active receipt instead of refusing the selection")

    def accept_existing_project_selections() -> None:
        root = platform_root.parent / "s187-repeat-install"
        selected_project = platform_root.parent / "s187-repeat-project"
        selected_alias = platform_root.parent / "s187-repeat-project-alias"
        root.mkdir(parents=True, exist_ok=True)
        selected_project.mkdir(parents=True, exist_ok=True)
        selected_alias.symlink_to(selected_project, target_is_directory=True)
        registry_path = Path.home() / ".kb/projects.json"
        try:
            initial = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                   "--platform-root", str(root), "--service-profile", "default",
                                   "--scenario", "custom", "--scenario-answers", '{"access.mode":"local"}',
                                   "--gateway-url", unused_loopback_gateway_url(),
                                   "--project-root", str(selected_alias)])
            initial_data = _data(initial, "initial install for repeated project selection")
            recorded_identity = {field: initial_data.get("receipt", {}).get(field)
                                 for field in ("projectSelectedPath", "projectId", "projectCanonicalPath")}
            before = registry_path.read_bytes()
            repeated = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                    "--platform-root", str(root), "--service-profile", "default",
                                    "--scenario", "custom", "--scenario-answers", '{"access.mode":"local"}',
                                    "--project-root", str(selected_alias)])
            _assert_repeat_install_applied(repeated, launcher=launcher, root=root, run_command=run_command,
                                           expected_identity=recorded_identity,
                                           label="repeat install with the recorded selected spelling")
            canonical_repeat = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                            "--platform-root", str(root), "--service-profile", "default",
                                            "--scenario", "custom", "--scenario-answers", '{"access.mode":"local"}',
                                            "--project-root", str(selected_project.resolve())])
            _assert_repeat_install_applied(canonical_repeat, launcher=launcher, root=root, run_command=run_command,
                                           expected_identity=recorded_identity,
                                           label="repeat install with the recorded canonical spelling")
            omitted = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                   "--platform-root", str(root), "--service-profile", "default",
                                   "--scenario", "custom", "--scenario-answers", '{"access.mode":"local"}'])
            _assert_repeat_install_applied(omitted, launcher=launcher, root=root, run_command=run_command,
                                           expected_identity=recorded_identity,
                                           label="repeat install with no selected project")
            after = registry_path.read_bytes()
            if (initial.returncode != 0 or repeated.returncode != 0 or canonical_repeat.returncode != 0 or omitted.returncode != 0
                    or after != before):
                raise RuntimeError("an existing recorded or omitted selection triggered project registration")
        finally:
            action_error = sys.exc_info()[1]
            try:
                cleanup_installer_fixture_root(root, launcher, run_command)
            except Exception as cleanup_error:
                if action_error is not None:
                    raise RuntimeError(f"{action_error}; fixture cleanup failed: {cleanup_error}") from action_error
                raise

    def install_secured_project_without_session() -> None:
        root = platform_root.parent / "s187-secured"
        project = platform_root.parent / "s187-secured-project"
        project_alias = platform_root.parent / "s187-secured-project-alias"
        admin_password = journey_value("KB_JOURNEY_ADMIN_PASSWORD", "JourneyInstallSecret1!")
        root.mkdir(parents=True, exist_ok=True)
        project.mkdir(parents=True, exist_ok=True)
        project_alias.symlink_to(project, target_is_directory=True)
        selected_path = str(project_alias.absolute())
        canonical_path = str(project.resolve())
        try:
            result = run_command([launcher, "install", "--index", str(stable_index),
                                  "--platform-root", str(root), "--service-profile", "default",
                                  "--scenario", "custom", "--scenario-answers",
                                  '{"access.mode":"secured","admin.email":"x18-admin@example.test","admin.tenant":"default"}',
                                  "--secret-env", "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                                  "--project-root", str(project_alias)])
            if result.returncode != 0 or "First administrator credentials (shown once)" not in result.stdout:
                raise RuntimeError("secured install did not complete or disclose the first administrator once")
            if not _hint_has_argv(result.stdout, kb_command([ "project", "show", canonical_path])):
                raise RuntimeError("secured install omitted its project verification command")
            registry_path = Path.home() / ".kb/projects.json"
            registry = json.loads(registry_path.read_text())
            registered = [entry for entry in registry.get("projects", [])
                          if entry.get("path") == str(project.resolve())]
            if len(registered) != 1 or (Path.home() / ".kb/session.json").exists():
                raise RuntimeError("secured install did not register once or left a CLI session")
            if (project / ".kb").exists():
                raise RuntimeError("secured project registration wrote into the project repository")
            active_root = active_platform_root(root)
            receipt = json.loads((active_root / ".kb/v2/receipt.json").read_text())
            if (receipt.get("projectSelectedPath") != selected_path
                    or receipt.get("projectCanonicalPath") != canonical_path
                    or receipt.get("projectId") != registered[0].get("id")
                    or canonical_path not in result.stdout):
                raise RuntimeError("secured install did not report the registry-owned project identity")
            recorded_identity = {field: receipt.get(field)
                                 for field in ("projectSelectedPath", "projectId", "projectCanonicalPath")}
            gateway_url = receipt.get("verification", {}).get("hostHealthUrl", "")
            gateway_origin = urlsplit(gateway_url)
            gateway_url = f"{gateway_origin.scheme}://{gateway_origin.netloc}"
            login = evidence_run_command(kb_command([ "auth", "login",
                                          "--gateway-url", gateway_url, "--email", "x18-admin@example.test",
                                          "--password-stdin"], executable=str(active_root / ".kb/v2/bin/kb")), input=admin_password + "\n")
            if login.returncode != 0 or not (Path.home() / ".kb/session.json").is_file():
                raise RuntimeError("explicit administrator login did not create a CLI session")
            shown = _data(run_platform_cli(root, ["project", "show", str(project), "--json"], run_command),
                          "printed project verification command after explicit login").get("project", {})
            if shown.get("path") != str(project.resolve()) or shown.get("id") != registered[0].get("id"):
                raise RuntimeError("the printed project verification command did not show the registered project")
            (Path.home() / ".kb/session.json").unlink(missing_ok=True)
            registry_before_repeat = registry_path.read_bytes()
            repeat = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                  "--platform-root", str(root), "--service-profile", "default",
                                  "--scenario", "custom", "--scenario-answers",
                                  '{"access.mode":"secured","admin.email":"x18-admin@example.test","admin.tenant":"default"}',
                                  "--project-root", str(project_alias)])
            _assert_repeat_install_applied(repeat, launcher=launcher, root=root, run_command=run_command,
                                           expected_identity=recorded_identity,
                                           label="repeat secured install with its recorded project")
            canonical_repeat = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                            "--platform-root", str(root), "--service-profile", "default",
                                            "--scenario", "custom", "--scenario-answers",
                                            '{"access.mode":"secured","admin.email":"x18-admin@example.test","admin.tenant":"default"}',
                                            "--project-root", str(project.resolve())])
            _assert_repeat_install_applied(canonical_repeat, launcher=launcher, root=root, run_command=run_command,
                                           expected_identity=recorded_identity,
                                           label="repeat secured install with recorded canonical path")
            omitted = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                   "--platform-root", str(root), "--service-profile", "default",
                                   "--scenario", "custom", "--scenario-answers",
                                   '{"access.mode":"secured","admin.email":"x18-admin@example.test","admin.tenant":"default"}'])
            _assert_repeat_install_applied(omitted, launcher=launcher, root=root, run_command=run_command,
                                           expected_identity=recorded_identity,
                                           label="repeat secured install without a project selection")
            if repeat.returncode != 0 or canonical_repeat.returncode != 0 or omitted.returncode != 0 or registry_path.read_bytes() != registry_before_repeat:
                raise RuntimeError("secured existing project selections unexpectedly required login")
            receipt_path = active_platform_root(root) / ".kb/v2/receipt.json"
            before = receipt_path.read_bytes()
            before_root = snapshot_tree(root)
            changed = platform_root.parent / "s187-secured-changed-project-alias"
            changed.symlink_to(project, target_is_directory=True)
            refusal = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                  "--platform-root", str(root), "--project-root", str(changed)])
            _, failure = _diagnostic(refusal, "secured install with changed project selection")
            if (failure.get("code") != "KB_INSTALL_PROJECT_SELECTION_CHANGED"
                    or "path spelling differs" not in failure.get("message", "")
                    or "different project" in failure.get("message", "").lower()
                    or not _hint_has_argv(failure.get("hint", ""), kb_command([ "auth", "login", "--gateway-url"]))
                    or not _hint_has_argv(failure.get("hint", ""), kb_command([ "project", "add"]))
                    or not _hint_has_argv(failure.get("hint", ""), kb_command([ "project", "show"]))
                    or receipt_path.read_bytes() != before or snapshot_tree(root) != before_root):
                raise RuntimeError("secured changed project selection was not refused before apply")
            apply_refusal = run_command([launcher, "apply", "--json", "--index", str(stable_index),
                                         "--platform-root", str(root), "--project-root", str(changed)])
            _, apply_failure = _diagnostic(apply_refusal, "secured apply with changed project selection")
            if (apply_failure.get("code") != "KB_INSTALL_PROJECT_SELECTION_CHANGED"
                    or not _hint_has_argv(apply_failure.get("hint", ""), kb_command([ "auth", "login", "--gateway-url"]))
                    or not _hint_has_argv(apply_failure.get("hint", ""), kb_command([ "project", "add"]))
                    or not _hint_has_argv(apply_failure.get("hint", ""), kb_command([ "project", "show"]))
                    or receipt_path.read_bytes() != before or snapshot_tree(root) != before_root):
                raise RuntimeError("secured apply changed the active receipt instead of refusing the selection")
        finally:
            (Path.home() / ".kb/session.json").unlink(missing_ok=True)
            cleanup_installer_fixture_root(root, launcher, run_command)

    journey.step("install a custom scenario in JSON mode and register its project",
                 "platform.install", install_and_show, cases=["S-187.6"])
    journey.step("make project registration idempotent for the same canonical path",
                 "platform.install", install_and_show, cases=["S-124.14"])
    if mode == "local":
        journey.step("refuse a changed project selection before applying an existing installation",
                     "platform.install", reject_changed_project_selection, cases=["S-187.11"],
                     runners=("agent:commit", "service-local:explore"))
    if mode == "local":
        journey.step("accept the recorded or omitted project selection without registering again",
                     "platform.install", accept_existing_project_selections, cases=["S-187.12"],
                     runners=("agent:commit", "service-local:explore"))
    if mode == "secured":
        journey.step("register the selected project during secured first install without saving a session",
                     "platform.install", install_secured_project_without_session,
                     cases=["S-187.10", "S-187.11", "S-187.12"],
                     runners=("agent-secured:commit", "service-secured:explore"))
    journey.step("update after the registered project directory was removed",
                 "platform.update", update_after_project_removed, cases=["S-187.9"])
    return journey


def run_repeat_plan_readonly_step(*, mode: str, launcher: str, stable_index: Path,
                                  platform_root: Path, run_command: CommandRunner) -> Journey:
    """Compare repeat plans while the host runs, excluding declared runtime state."""
    journey = Journey(mode, f"repeat-plan-readonly-{mode}")
    root = str(platform_root)

    def repeat_plan() -> None:
        lifecycle = InstallerHostLifecycle(launcher, run_command)
        with lifecycle.preserve([platform_root]) as initial:
            if not initial[platform_root]:
                lifecycle.set_running(platform_root, True)
            before = _snapshot_installation_owned_tree(platform_root)
            args = [launcher, "plan", "--json", "--index", str(stable_index),
                    "--platform-root", root, "--service-profile", "default",
                    "--scenario", "commit"]
            first = _json_command(run_command, args, "first clean-install plan").get("plan", {})
            second = _json_command(run_command, args, "repeat clean-install plan").get("plan", {})
            if any(first.get(key) != second.get(key) for key in ("planHash", "artifacts", "serviceGraph")):
                raise RuntimeError("repeat plan changed planHash, artifacts, or serviceGraph")
            after = _snapshot_installation_owned_tree(platform_root)
            changes = _snapshot_changes(before, after)
            if any(changes.values()):
                raise RuntimeError(_format_snapshot_changes(changes))
            status = _json_command(run_command, [launcher, "status", "--platform-root", root, "--json"],
                                   "status after repeat plan")
            host = status.get("host", {})
            if (not isinstance(host, dict) or host.get("state") != "running"
                    or status.get("running") is not True or status.get("reachable") is not True):
                raise RuntimeError("host health check failed after PC-001.8: expected running and reachable")

    journey.step("repeat install planning without changing the installed root", "platform.install",
                 repeat_plan, cases=["PC-001.8"])
    return journey


def _runtime_state_paths() -> tuple[str, ...]:
    layout_path = workspace_resource("tools", "kb-create", "v2", "contracts", "platform-layout.json")
    layout = json.loads(layout_path.read_text(encoding="utf-8"))
    return tuple(layout["runtimeStatePaths"]) + (layout["platformDataRoot"]["statePath"],)


def _snapshot_installation_owned_tree(root: Path) -> dict[str, tuple[str, bytes | str | None]]:
    layout_path = workspace_resource("tools", "kb-create", "v2", "contracts", "platform-layout.json")
    layout = json.loads(layout_path.read_text(encoding="utf-8"))
    runtime_paths = tuple(Path(path).parts for path in _runtime_state_paths())
    runtime_paths += tuple(Path(item["statePath"]).parts for item in layout.get("sharedRuntimePaths", []))
    shared_platform_paths = (Path(layout["platformDataRoot"]["platformPath"]).parts,)
    shared_platform_paths += tuple(Path(item["platformPath"]).parts for item in layout.get("sharedRuntimePaths", []))
    version_root = Path(layout["versionRoots"]["path"]).parts
    version_state_paths = tuple(Path(entry["path"]).parts for entry in layout.get("versionStatePaths", []))
    version_state_paths += shared_platform_paths
    snapshot = snapshot_tree(root)
    return {
        path: value for path, value in snapshot.items()
        if not any(Path(path).parts[:len(runtime_path)] == runtime_path for runtime_path in runtime_paths)
        and not any(Path(path).parts[:len(version_state)] == version_state
                    for version_state in version_state_paths)
        and not any(parts[index + len(version_root) + 1:][:len(version_state)] == version_state
                    for version_state in version_state_paths
                    for parts in (Path(path).parts,)
                    for index in range(len(parts) - len(version_root) + 1)
                    if parts[index:index + len(version_root)] == version_root)
    }


def _service_ids_match(planned_graph: dict, declared_graph: dict) -> bool:
    planned = planned_graph.get("services", [])
    declared = declared_graph.get("services", [])
    if not planned or not declared:
        return False
    planned_ids = [service.get("id") for service in planned]
    declared_ids = [service.get("id") for service in declared]
    return all(planned_ids) and all(declared_ids) and len(planned_ids) == len(set(planned_ids)) \
        and len(declared_ids) == len(set(declared_ids)) and set(planned_ids) == set(declared_ids)


def _snapshot_changes(before: dict[str, tuple[str, bytes | str | None]],
                      after: dict[str, tuple[str, bytes | str | None]]) -> dict[str, list[str]]:
    old_paths, new_paths = set(before), set(after)
    added = sorted(new_paths - old_paths)
    removed = sorted(old_paths - new_paths)
    changed = sorted(path for path in old_paths & new_paths if before[path] != after[path])
    return {"changed": changed, "added": added, "removed": removed}


def _format_snapshot_changes(changes: dict[str, list[str]]) -> str:
    total = sum(len(paths) for paths in changes.values())
    remaining = 20
    categories = []
    for category in ("changed", "added", "removed"):
        paths = changes[category]
        visible = paths[:remaining]
        remaining -= len(visible)
        categories.append(f"{category} ({len(paths)}): {', '.join(visible) if visible else 'none'}")
    shown = min(total, 20)
    return ("planning changed the active platform root: " + "; ".join(categories)
            + f"; {total} path(s) total, showing {shown} of {total}")


def run_invalid_request_step(*, mode: str, launcher: str, stable_index: Path,
                             platform_root: Path, run_command: CommandRunner) -> Journey:
    """Prove invalid request validation is actionable and does not mutate an install."""
    journey = Journey(mode, f"invalid-request-{mode}")

    def invalid_request_actionable() -> None:
        request_file = platform_root.parent / f"s039-invalid-request-{mode}.json"
        request_file.write_text(json.dumps({"schema": "kb.create/v2", "platformRoot": ""}) + "\n")
        before = _snapshot_installation_owned_tree(platform_root)
        try:
            result = run_command([launcher, "apply", "--json", "--index", str(stable_index),
                                  "--input", str(request_file)])
            envelope, error = _diagnostic(result, "invalid install request")
            after = _snapshot_installation_owned_tree(platform_root)
            hint = error.get("hint", "")
            retry = ["kb-create", "apply", "--index", str(stable_index), "--input", str(request_file), "--json"]
            if (result.returncode == 0 or envelope.get("ok") is not False
                    or error.get("code") != "KB_INSTALL_INPUT_REQUIRED"
                    or "platformRoot" not in hint or str(request_file) not in hint
                    or retry not in _commands_in_hint(hint)
                    or before != after):
                raise RuntimeError(f"invalid request omitted field repair guidance or exact retry command, or changed installed state: {error}")
        finally:
            request_file.unlink(missing_ok=True)

    journey.step("report the invalid request field and preserve installed state", "platform.install",
                 invalid_request_actionable, cases=["S-039.4"])
    return journey


def run_apply_scenario_step(*, mode: str, launcher: str, stable_index: Path,
                            platform_root: Path, registry: str,
                            run_command: CommandRunner) -> Journey:
    """Prove direct JSON apply resolves scenario answers into its receipt."""
    journey = Journey(mode, f"apply-scenario-{mode}")
    apply_root = platform_root.parent / f"s039-apply-scenario-{mode}"

    def apply_scenario_and_check_receipt() -> None:
        answers = json.dumps({"cache": "state-broker"}, separators=(",", ":"))
        result = run_command([launcher, "apply", "--json", "--index", str(stable_index),
                              "--platform-root", str(apply_root), "--service-profile", "default",
                              "--registry", registry, "--marketplace-npm-url", registry,
                              "--gateway-url", unused_loopback_gateway_url(),
                              "--scenario", "commit", "--scenario-answers", answers])
        try:
            apply_result = read_kb_create_cli_result("apply", result)
            if result.returncode != 0 or apply_result.get("ok") is not True:
                raise RuntimeError("apply JSON document did not contain its successful result")
            apply_result = decode_ux_success_result(apply_result)
            request = apply_result.get("receipt", {}).get("plan", {}).get("request", {})
            receipt_value = apply_result.get("receipt", {})
            if (apply_result.get("operation") != "apply" or request.get("platformRoot") != str(apply_root)
                    or request.get("providerPreferences", {}).get("cache") != "state-broker"
                    or not apply_result.get("logPath")):
                raise RuntimeError("apply result receipt omitted the isolated root or selected cache provider")
            assert_commit_marketplace_receipt(receipt_value)
            commit_record = commit_marketplace_install_record(receipt_value)
            if commit_record is None or commit_record.get("source") != "npm":
                raise RuntimeError("Commit scenario receipt did not resolve from the configured journey npm fixture")
        finally:
            cleanup_installer_fixture_root(apply_root, launcher, run_command)

    journey.step("apply scenario answers and verify the selected provider in the receipt",
                 "platform.install", apply_scenario_and_check_receipt, cases=["S-039.1"])
    return journey


def candidate_commit_install_args(launcher: str, stable_index: Path,
                                  install_root: Path, registry: str) -> list[str]:
    """Install the Commit scenario from the disposable candidate npm source."""
    return [launcher, "install", "--json", "--index", str(stable_index),
            "--platform-root", str(install_root), "--service-profile", "default",
            "--scenario", "commit", "--marketplace-npm-url", registry]


@contextmanager
def _temporary_installed_fixture_directory(parent_dir: Path, *, prefix: str, root_name: str,
                                           launcher: str, run_command: CommandRunner):
    """Stop the disposable host before removing its root; retain it if cleanup fails."""
    parent = Path(tempfile.mkdtemp(prefix=prefix, dir=parent_dir))
    rollback_root = parent / root_name
    operation_error: BaseException | None = None
    try:
        yield parent
    except BaseException as error:
        operation_error = error

    cleanup_error: BaseException | None = None
    try:
        stop_installer_fixture_host(rollback_root, launcher, run_command)
    except BaseException as error:
        cleanup_error = error
    if cleanup_error is None:
        try:
            shutil.rmtree(parent)
        except BaseException as error:
            cleanup_error = error
    if cleanup_error is not None:
        register_preserved_fixture_root(parent)
        if operation_error is not None:
            raise RuntimeError(
                f"{operation_error}; installed fixture cleanup also failed: {cleanup_error}; "
                f"fixture root preserved at {parent}"
            ) from operation_error
        raise RuntimeError(
            f"installed fixture cleanup failed: {cleanup_error}; fixture root preserved at {parent}"
        ) from cleanup_error
    if operation_error is not None:
        raise operation_error.with_traceback(operation_error.__traceback__)


@contextmanager
def _s353_artifact_directory(parent_dir: Path):
    """Keep derived index/package fixtures when a nested installed root needs preservation."""
    parent = Path(tempfile.mkdtemp(prefix="s353-marketplace-failure-", dir=parent_dir))
    operation_error: BaseException | None = None
    try:
        yield parent
    except BaseException as error:
        operation_error = error

    preserved_children = [path for path in preserved_fixture_roots()
                          if Path(path) == parent or Path(path).is_relative_to(parent)]
    cleanup_error: BaseException | None = None
    if preserved_children:
        register_preserved_fixture_root(parent)
    else:
        try:
            shutil.rmtree(parent)
        except BaseException as error:
            cleanup_error = error
            register_preserved_fixture_root(parent)

    if cleanup_error is not None:
        if operation_error is not None:
            raise RuntimeError(
                f"{operation_error}; S-353.3 artifact fixture cleanup also failed: {cleanup_error}; "
                f"fixture root preserved at {parent}"
            ) from operation_error
        raise RuntimeError(
            f"S-353.3 artifact fixture cleanup failed: {cleanup_error}; fixture root preserved at {parent}"
        ) from cleanup_error
    if operation_error is not None:
        raise operation_error.with_traceback(operation_error.__traceback__)


@contextmanager
def _s353_attempt_root(parent_dir: Path, *, launcher: str, run_command: CommandRunner,
                       env: Mapping[str, str]):
    """Own one S-353 isolated install root, stopping any host even if activation failed."""
    parent = Path(tempfile.mkdtemp(prefix="s353-marketplace-install-", dir=parent_dir))
    root = parent / "root"
    operation_error: BaseException | None = None
    try:
        yield root
    except BaseException as error:
        operation_error = error

    cleanup_error: BaseException | None = None
    try:
        receipt = installed_path(root, "currentLink", ".kb/v2/receipt.json")
        if receipt.is_file():
            stop_installer_fixture_host(root, launcher, run_command)
        else:
            pid_files = list(root.rglob("host.pid")) if root.exists() else []
            if pid_files:
                stopped = run_command([launcher, "stop", "--platform-root", str(root), "--json"],
                                      env=env, timeout=120)
                if stopped.returncode != 0 or any(path.exists() for path in pid_files):
                    raise RuntimeError("could not confirm stop for S-353.3 host without an active receipt")
        shutil.rmtree(parent)
    except BaseException as error:
        cleanup_error = error
    if cleanup_error is not None:
        register_preserved_fixture_root(parent)
        if operation_error is not None:
            raise RuntimeError(
                f"{operation_error}; S-353.3 root cleanup also failed: {cleanup_error}; "
                f"fixture root preserved at {parent}"
            ) from operation_error
        raise RuntimeError(
            f"S-353.3 root cleanup failed: {cleanup_error}; fixture root preserved at {parent}"
        ) from cleanup_error
    if operation_error is not None:
        raise operation_error.with_traceback(operation_error.__traceback__)


def _s353_install_log_files(root: Path, env: Mapping[str, str]) -> set[Path]:
    """Find text logs/diagnostic files rooted in the attempt or its npm cache."""
    cache = Path(env.get("npm_config_cache") or env.get("NPM_CONFIG_CACHE")
                 or (Path(env["HOME"]) / ".npm"))
    roots = (root, cache / "_logs")
    found: set[Path] = set()
    for directory in roots:
        if not directory.is_dir():
            continue
        for path in directory.rglob("*"):
            if not path.is_file():
                continue
            name = path.name.lower()
            if path.suffix.lower() in {".log", ".jsonl"} or "diagnostic" in name:
                found.add(path)
    return found


def _s353_update_index(*, stable_index: Path, packages: Path, registry_url: str) -> Path:
    """Verify the generated N+1 index and its Marketplace archives came from candidate tarballs."""
    update_index = stable_index.parent / "release-index-update.json"
    if not update_index.is_file():
        raise RuntimeError("S-353 Marketplace fixture omitted its separately sealed update index")
    stable = json.loads(stable_index.read_text(encoding="utf-8"))
    update = json.loads(update_index.read_text(encoding="utf-8"))
    stable_version, update_version = stable_platform_version(stable), stable_platform_version(update)
    def numeric_version(value: str) -> tuple[int, int, int] | None:
        match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)", value)
        return tuple(int(part) for part in match.groups()) if match else None
    old, new = numeric_version(stable_version), numeric_version(update_version)
    if old is None or new is None or new <= old:
        raise RuntimeError("S-353 update index is not a newer stable platform candidate")

    package_identity: dict[tuple[str, str], tuple[Path, bytes]] = {}
    for archive_path in packages.glob("*.tgz"):
        try:
            with tarfile.open(archive_path, "r:gz") as archive:
                entry = archive.extractfile("package/package.json")
                if entry is None:
                    continue
                manifest = json.load(entry)
        except (OSError, tarfile.TarError, json.JSONDecodeError):
            continue
        name, version = manifest.get("name"), manifest.get("version")
        if isinstance(name, str) and isinstance(version, str):
            package_identity[(name, version)] = (archive_path, archive_path.read_bytes())
    pins = [pin for pin in update.get("marketplaceDefaults", [])
            if isinstance(pin, dict) and pin.get("platformVersion") == update_version]
    stable_pins = [pin for pin in stable.get("marketplaceDefaults", [])
                   if isinstance(pin, dict) and pin.get("platformVersion") == stable_version]
    if (not pins or {pin.get("id") for pin in pins} != {pin.get("id") for pin in stable_pins}
            or any(pin.get("source", {}).get("url") != registry_url for pin in pins)):
        raise RuntimeError("S-353 update index changed the default adapter set or its sealed source")
    for pin in pins:
        artifact = package_identity.get((pin.get("package"), pin.get("version")))
        if artifact is None:
            raise RuntimeError(f"S-353 update pin has no exact local candidate archive: {pin.get('package')}@{pin.get('version')}")
        _, data = artifact
        sha256 = hashlib.sha256(data).hexdigest()
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
        if pin.get("sha256") != sha256 or pin.get("integrity") != integrity:
            raise RuntimeError(f"S-353 update pin digest differs from its candidate archive: {pin.get('package')}")
    return update_index


def _s353_receipt_runtime_inventory(receipt: Mapping[str, object]) -> list[tuple[str, ...]]:
    plan = receipt.get("plan")
    rows = plan.get("platformRuntimeArtifacts", []) if isinstance(plan, Mapping) else []
    inventory = []
    for artifact in rows:
        if not isinstance(artifact, Mapping):
            continue
        provenance = artifact.get("provenance")
        integrity = provenance.get("integrity", "") if isinstance(provenance, Mapping) else ""
        inventory.append(tuple(str(value) for value in (
            artifact.get("package", ""), artifact.get("version", ""),
            artifact.get("sha256", ""), integrity)))
    return sorted(inventory)


def _s353_assert_installed_runtime_graph(index: Mapping[str, object], receipt: Mapping[str, object],
                                         install_root: Path) -> None:
    """Verify sealed runtime overrides and the peer packages materialized at the root."""
    version = stable_platform_version(index)
    plan = receipt.get("plan")
    service_graph = plan.get("serviceGraph") if isinstance(plan, Mapping) else None
    selected_version = service_graph.get("platformVersion") if isinstance(service_graph, Mapping) else None
    if selected_version != version:
        raise RuntimeError("S-353 installed receipt does not select the platform in the sealed index")
    cache_root = install_root / layout_value("sharedRuntimePaths.kb_v2_cache.statePath")
    package_root = install_root / layout_value("packageManagerStateDirectories.installer.path")
    workspace_path = package_root / "pnpm-workspace.yaml"
    try:
        workspace_text = workspace_path.read_text(encoding="utf-8")
    except OSError as error:
        raise RuntimeError("S-353 installed runtime workspace configuration is missing") from error
    if not re.search(r"(?m)^autoInstallPeers:\s*false\s*$", workspace_text):
        raise RuntimeError("S-353 installed runtime graph does not disable pnpm peer auto-install")

    bundle = next((row for row in index.get("platforms", [])
                   if isinstance(row, Mapping) and row.get("version") == version), None)
    if not isinstance(bundle, Mapping):
        raise RuntimeError(f"S-353 sealed index has no platform bundle {version}")
    raw_artifacts = bundle.get("runtimeArtifacts")
    if not isinstance(raw_artifacts, list) or any(not isinstance(row, Mapping) for row in raw_artifacts):
        raise RuntimeError("S-353 sealed runtime inventory is malformed")
    artifacts = raw_artifacts
    receipt_rows = plan.get("platformRuntimeArtifacts") if isinstance(plan, Mapping) else None
    if not isinstance(receipt_rows, list) or any(not isinstance(row, Mapping) for row in receipt_rows):
        raise RuntimeError("S-353 receipt runtime inventory is malformed")
    inventory_by_name: dict[str, Mapping[str, object]] = {}
    for artifact in artifacts:
        name, artifact_version, sha256 = (artifact.get(key) for key in ("package", "version", "sha256"))
        if not all(isinstance(value, str) and value for value in (name, artifact_version, sha256)):
            raise RuntimeError("S-353 sealed runtime inventory contains an incomplete artifact")
        if name in inventory_by_name:
            raise RuntimeError(f"S-353 sealed runtime inventory repeats package {name}")
        inventory_by_name[str(name)] = artifact

    roots = plan.get("artifacts", []) if isinstance(plan, Mapping) else []
    if not isinstance(roots, list) or any(not isinstance(row, Mapping) for row in roots):
        raise RuntimeError("S-353 selected install artifact roots are malformed")
    root_by_package = {row.get("package"): row for row in roots if isinstance(row.get("package"), str)}
    defaults = plan.get("marketplaceDefaults", []) if isinstance(plan, Mapping) else []
    if not isinstance(defaults, list) or any(not isinstance(row, Mapping) for row in defaults):
        raise RuntimeError("S-353 selected Marketplace runtime edges are malformed")
    selected: dict[str, tuple[str, str, str, str]] = {}
    selected_providers: set[str] = set()
    for pin in defaults:
        dependencies = pin.get("runtimeDependencies", [])
        if not isinstance(dependencies, list) or any(not isinstance(row, Mapping) for row in dependencies):
            raise RuntimeError("S-353 Marketplace runtime dependency edges are malformed")
        for dependency in dependencies:
            if dependency.get("owner") != "platform":
                continue
            name = dependency.get("package")
            sealed = inventory_by_name.get(name) if isinstance(name, str) else None
            identity = tuple(str(dependency.get(key, "")) for key in ("package", "version", "sha256", "integrity"))
            if sealed is None or identity != tuple(str(sealed.get(key, "")) for key in
                                                    ("package", "version", "sha256", "integrity")):
                raise RuntimeError(f"S-353 Marketplace runtime edge is not sealed in selected platform: {name}")
            root = root_by_package.get(name)
            if root is not None:
                if (root.get("version") != sealed.get("version") or root.get("sha256") != sealed.get("sha256")
                        or root.get("tarball") != sealed.get("tarball")):
                    raise RuntimeError(f"S-353 selected artifact root conflicts with sealed runtime edge: {name}")
                continue
            prior = selected.get(name)
            if prior is not None and prior != identity:
                raise RuntimeError(f"S-353 selected runtime edges conflict for {name}")
            selected[name] = identity
            if dependency.get("dependencyType") == "peer":
                selected_providers.add(name)

    selected_receipt = _s353_receipt_runtime_inventory(receipt)
    expected_selected = sorted(selected.values())
    if selected_receipt != expected_selected:
        raise RuntimeError("S-353 receipt runtime graph differs from selected Marketplace runtime edges")
    if len(receipt_rows) != len(selected):
        raise RuntimeError("S-353 receipt runtime graph contains extra or duplicate dependencies")

    by_name: dict[str, Mapping[str, object]] = {}
    overrides: dict[str, str] = {}
    for name in selected:
        artifact = inventory_by_name[name]
        _name, artifact_version, sha256 = (artifact.get(key) for key in ("package", "version", "sha256"))
        archive_path = cache_root / "packages" / f"{sha256}.tgz"
        try:
            archive = archive_path.read_bytes()
        except OSError as error:
            raise RuntimeError(f"S-353 exact runtime archive is not materialized: {name}@{artifact_version}") from error
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode("ascii")
        if hashlib.sha256(archive).hexdigest() != sha256 or integrity != artifact.get("integrity"):
            raise RuntimeError(f"S-353 materialized runtime archive differs from sealed SHA/SRI: {name}@{artifact_version}")
        by_name[str(name)] = artifact
        overrides[str(name)] = "file:" + str(archive_path.resolve())

    for name, spec in overrides.items():
        line = re.compile(r"(?m)^\s*[\"']?" + re.escape(name) + r"[\"']?:\s*[\"']?" +
                          re.escape(spec) + r"[\"']?\s*$")
        if len(line.findall(workspace_text)) != 1:
            raise RuntimeError(f"S-353 runtime override does not point to its exact sealed archive: {name}")

    providers = plan.get("platformRuntimeProviders", []) if isinstance(plan, Mapping) else []
    if (not isinstance(providers, list) or any(not isinstance(name, str) for name in providers)
            or len(providers) != len(set(providers)) or set(providers) != selected_providers):
        raise RuntimeError("S-353 receipt runtime peer providers differ from selected Marketplace peer edges")
    package_json_path = package_root / "package.json"
    try:
        package_json = json.loads(package_json_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError("S-353 installed runtime package manifest is missing") from error
    dependencies = package_json.get("dependencies", {})
    if not isinstance(dependencies, Mapping):
        raise RuntimeError("S-353 installed runtime dependencies are invalid")
    for name in providers:
        artifact = by_name.get(name) if isinstance(name, str) else None
        if artifact is None:
            raise RuntimeError(f"S-353 required peer provider is absent from sealed runtime graph: {name}")
        expected_spec = "file:" + str((cache_root / "packages" / f"{artifact['sha256']}.tgz").resolve())
        if dependencies.get(name) != expected_spec:
            raise RuntimeError(f"S-353 required peer provider does not use its exact sealed archive: {name}")
        manifest_path = package_root / "node_modules" / Path(*name.split("/")) / "package.json"
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError(f"S-353 required peer provider is not materialized: {name}") from error
        if manifest.get("name") != name or manifest.get("version") != artifact.get("version"):
            raise RuntimeError(f"S-353 installed peer provider differs from sealed identity: {name}")


def _s353_marketplace_lock_entries(lock_bytes: bytes) -> dict:
    try:
        lock = json.loads(lock_bytes)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise RuntimeError("S-353 installed Marketplace lock is not valid JSON") from error
    adapters = lock.get("adapters") if isinstance(lock, dict) else None
    if lock.get("schema") != "kb.marketplace/3" or not isinstance(adapters, dict):
        raise RuntimeError("S-353 installed Marketplace lock omitted its adapter entries")
    return adapters


def _s353_assert_no_secret_leak(*, completed: CompletedProcess[str], error: Mapping[str, object],
                                root: Path, calls_path: Path, calls_before: int,
                                secrets: set[str], label: str) -> None:
    visible = "\n".join((completed.stdout or "", completed.stderr or "", json.dumps(error)))
    if any(secret and secret in visible for secret in secrets):
        raise RuntimeError(f"{label} diagnostic exposed a credential value")
    if not calls_path.is_file():
        raise RuntimeError(f"{label} Journey invocation log is unavailable")
    new_calls = jsonl.read_jsonl(calls_path)[calls_before:]
    matching = [row.value for row in new_calls if row.error is None and isinstance(row.value, dict)
                and isinstance(row.value.get("argv"), list) and str(root) in row.value["argv"]]
    if len(matching) != 1 or any(secret and secret in json.dumps(matching[0]) for secret in secrets):
        raise RuntimeError(f"{label} invocation log is missing or exposed a credential value")
    failed_output = calls_path.parent / "failed-command-output.jsonl"
    if failed_output.is_file():
        matching_failures = [row.value for row in jsonl.read_jsonl(failed_output)
                             if row.error is None and isinstance(row.value, dict)
                             and isinstance(row.value.get("argv"), list)
                             and str(root) in row.value["argv"]]
        if any(secret and secret in json.dumps(row) for row in matching_failures for secret in secrets):
            raise RuntimeError(f"{label} failed-command log exposed a credential value")


def _s353_lock_matches_receipt(lock_bytes: bytes, receipt: Mapping[str, object]) -> dict:
    adapters = _s353_marketplace_lock_entries(lock_bytes)
    records = receipt.get("marketplaceInstalls")
    if not isinstance(records, list):
        raise RuntimeError("S-353 receipt omitted Marketplace install provenance")
    by_id = {row.get("id"): row for row in records if isinstance(row, Mapping)}
    if not by_id or set(by_id) != set(adapters):
        raise RuntimeError("S-353 Marketplace lock does not contain exactly the receipt's default adapter entries")
    for adapter_id, record in by_id.items():
        row = adapters[adapter_id]
        if (row.get("package") != record.get("package")
                or row.get("version") != record.get("version")
                or row.get("integrity") != record.get("integrity")
                or row.get("artifactSha256") != record.get("sha256")
                or row.get("marketplaceSource") != record.get("source")
                or row.get("marketplaceSourceUrl") != record.get("sourceUrl")
                or row.get("source") != "marketplace"
                or row.get("enabled") is not True):
            raise RuntimeError(f"S-353 Marketplace lock does not match exact enabled default {adapter_id}")
    return adapters


def _s353_assert_lock_for_index(lock_bytes: bytes, receipt: Mapping[str, object],
                                index: Mapping[str, object]) -> dict:
    """Require lock and receipt provenance to equal every sealed default pin."""
    adapters = _s353_lock_matches_receipt(lock_bytes, receipt)
    pins = update_pins_by_id(index)
    if not pins or set(pins) != set(adapters):
        raise RuntimeError("S-353 installed Marketplace entries differ from the sealed default set")
    for adapter_id, pin in pins.items():
        row = adapters[adapter_id]
        source_url = pin.get("source", {}).get("url") if isinstance(pin.get("source"), Mapping) else None
        if (row.get("package") != pin.get("package") or row.get("version") != pin.get("version")
                or row.get("artifactSha256") != pin.get("sha256")
                or row.get("integrity") != pin.get("integrity")
                or row.get("marketplaceSourceUrl") != source_url):
            raise RuntimeError(f"S-353 installed Marketplace entry differs from sealed pin {adapter_id}")
    return adapters


def _s353_fixture_health(*, launcher: str, root: Path, env: Mapping[str, str], label: str) -> dict:
    status_result = evidence_run_command([launcher, "status", "--platform-root", str(root), "--json"],
                                         env=env, timeout=60)
    status = decode_ux_success_result(read_kb_create_cli_result("status", status_result))
    doctor_result = evidence_run_command([launcher, "doctor", "--platform-root", str(root), "--json"],
                                         env=env, timeout=180)
    doctor = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor_result))
    if (status_result.returncode != 0 or status.get("running") is not True
            or status.get("reachable") is not True or doctor_result.returncode != 0
            or doctor.get("running") is not True or doctor.get("reachable") is not True):
        raise RuntimeError(f"{label} did not leave the previous or restored host healthy")
    return status


def _s353_json_command(run_command: CommandRunner, args: list[str], label: str,
                       env: Mapping[str, str]) -> dict:
    """Run an S-353 lifecycle command with its isolated environment bound to the runner."""
    return _json_command(lambda command_args: run_command(command_args, env=env, timeout=1200),
                         args, label)


def _run_s353_default_workflow(*, launcher: str, root: Path, project: Path,
                               env: Mapping[str, str]) -> None:
    from adapter_defaults_steps import _project_state_dir
    from workflow_steps import _run_id, _terminal_run, _wait_for_workflow_fixtures, prepare_workflow_fixtures

    workflows = project / ".kb" / "workflows"
    workflows.mkdir(parents=True, exist_ok=True)
    hello = workflows / "e2e-hello.yml"
    if hello.exists():
        raise RuntimeError("S-353.5 clean project unexpectedly already contains e2e-hello.yml")
    hello.write_text(
        "name: e2e-hello\nversion: 1.0.0\ndescription: S-353 rollback default-storage workflow\n"
        "on:\n  manual: true\njobs:\n  smoke:\n    runsOn: local\n    steps:\n"
        "      - name: Say hello\n        id: hello\n        uses: builtin:shell\n"
        "        with:\n          command: echo rollback-workflow\n",
        encoding="utf-8",
    )
    prepare_workflow_fixtures(project, include_command_fixture=True)
    _wait_for_workflow_fixtures(env=env, cwd=project, clock=time.monotonic,
                                sleep=time.sleep, additional_ids=("e2e-hello",))
    started = evidence_run_command(
        component_profile_cli_command(root, ["workflow", "run", "--workflow-id=e2e-hello", "--json"]),
        cwd=str(project), env=env, timeout=180)
    if started.returncode != 0:
        raise RuntimeError("S-353.5 restored Workflow component could not start e2e-hello")
    run_id = _run_id(decode_ux_success_result(read_ux_cli_result(started)))
    detail = _terminal_run(run_id, env=env, cwd=project)
    if detail.get("status") != "success":
        raise RuntimeError("S-353.5 restored Workflow component did not complete e2e-hello")
    project_state = _project_state_dir(project, dict(env))
    storage_root = project_state / "storage"
    adapters = evidence_run_command(
        component_profile_cli_command(root, ["adapter", "list", "--json"]),
        cwd=str(project), env=env, timeout=120)
    adapter_data = decode_ux_success_result(read_ux_cli_result(adapters))
    storage = next((row for row in adapter_data.get("adapters", [])
                    if isinstance(row, dict) and row.get("slot") == "storage"), None)
    record_path = storage_root / "workflows" / f"{run_id}.json"
    if (not isinstance(storage, dict) or storage.get("baseDir") != str(storage_root)
            or not record_path.is_file()):
        raise RuntimeError("S-353.5 restored default-backed Workflow did not write its default-storage record")
    try:
        record = json.loads(record_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError("S-353.5 restored default-storage record is not readable JSON") from error
    if record.get("runId") != run_id or str(record.get("status", "")).lower() != "success":
        raise RuntimeError("S-353.5 default-storage record does not match the successful restored Workflow run")


def run_s348_sqlite_runtime_policy_step(*, launcher: str, stable_index: Path,
                                        update_index: Path, platform_root: Path,
                                        registry: str, run_command: CommandRunner,
                                        env: Mapping[str, str] | None) -> None:
    """Exercise the staged native probe on install and failed rollback with Node's real addon policy."""
    base_env = dict(env or os.environ)
    real_node = shutil.which("node", path=base_env.get("PATH"))
    if not real_node:
        raise RuntimeError("S-348.8 requires the supported Node.js executable used by this Journey")
    real_node = str(Path(real_node).resolve(strict=True))

    with _temporary_installed_fixture_directory(
            platform_root.parent, prefix="s348-sqlite-runtime-", root_name="rollback-platform",
            launcher=launcher, run_command=run_command) as parent:
        wrapper_dir = parent / "node-no-addons"
        wrapper_dir.mkdir()
        node_wrapper = wrapper_dir / "node"
        node_wrapper.write_text("#!/bin/sh\nexec " + shlex.quote(real_node) + " --no-addons \"$@\"\n",
                                encoding="utf-8")
        node_wrapper.chmod(0o755)
        restricted_env = dict(base_env)
        restricted_env["PATH"] = str(wrapper_dir) + os.pathsep + base_env.get("PATH", "")

        def invoke_with(command_env: Mapping[str, str]):
            return lambda args, **kwargs: run_command(args, env=command_env, **kwargs)

        failed_install_root = parent / "install-rejected"
        failed_install = run_command(
            [launcher, "install", "--json", "--index", str(stable_index),
             "--platform-root", str(failed_install_root), "--service-profile", "default",
             "--scenario", "explore", "--secret-env", "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
             "--marketplace-npm-url", registry],
            env=restricted_env, timeout=1200,
        )
        install_envelope = read_kb_create_cli_result("install", failed_install)
        if failed_install.returncode == 0:
            raise RuntimeError("install unexpectedly accepted SQLite when Node.js addons were disabled")
        install_error = decode_ux_error_result(install_envelope)
        install_text = " ".join(str(install_error.get(key, "")) for key in ("message", "cause", "reason", "hint"))
        if (install_error.get("code") != "KB_MARKETPLACE_INSTALL_FAILED"
                or "@kb-labs/adapters-sqlite" not in install_text
                or "better-sqlite3@13.0.3" not in install_text
                or "ERR_DLOPEN_DISABLED" not in install_text):
            raise RuntimeError(f"restricted Node install did not preserve the staged SQLite probe diagnostic: "
                               f"{install_error!r}")
        failed_current = installed_path(failed_install_root, "currentLink")
        if failed_current.is_symlink() or installed_path(
                failed_install_root, "currentLink", ".kb/v2/receipt.json").exists():
            raise RuntimeError("failed SQLite install left an active receipt or current-version pointer")

        def verify_rollback_lifecycle() -> None:
            rollback_root = parent / "rollback-platform"
            normal_command = invoke_with(base_env)
            _seed_installed_fixture(rollback_root, launcher=launcher, index=stable_index,
                                    run_command=normal_command, label="S-348.8 rollback baseline",
                                    marketplace_npm_url=registry)
            receipt_path = installed_path(rollback_root, "currentLink", ".kb/v2/receipt.json")
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            baseline = receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
            request = copy.deepcopy(receipt.get("plan", {}).get("request"))
            if not isinstance(request, dict):
                raise RuntimeError("S-348.8 baseline receipt omitted its V2 update request")
            target_version = stable_platform_version(json.loads(update_index.read_text(encoding="utf-8")))
            if not baseline or target_version == baseline:
                raise RuntimeError("S-348.8 requires distinct sealed baseline and update release versions")
            request.setdefault("platform", {})["version"] = target_version
            request["platform"].pop("channel", None)
            request["sdk"] = {"version": target_version}
            request_file = parent / "update-request.json"
            request_file.write_text(json.dumps(request) + "\n", encoding="utf-8")
            updated = _json_command(normal_command,
                                    [launcher, "update", "--platform-root", str(rollback_root), "--json",
                                     "--index", str(update_index), "--input", str(request_file),
                                     "--registry", registry, "--marketplace-npm-url", registry],
                                    "S-348.8 prepare the outgoing version")
            snapshot_id = updated.get("snapshot", {}).get("id")
            if not isinstance(snapshot_id, str) or not snapshot_id:
                raise RuntimeError("S-348.8 update omitted the exact snapshot needed for rollback")
            outgoing_receipt = receipt_path.read_bytes()
            current_link = installed_path(rollback_root, "currentLink")
            outgoing_target = current_link.readlink()
            outgoing_root = active_platform_root(rollback_root)
            outgoing_version = json.loads(outgoing_receipt).get("plan", {}).get("serviceGraph", {}).get("platformVersion")
            if outgoing_version != target_version:
                raise RuntimeError("S-348.8 did not activate the expected outgoing update version")
            stop_installer_fixture_host(rollback_root, launcher, normal_command)

            failed_rollback = run_command(
                [launcher, "rollback", "--platform-root", str(rollback_root), "--snapshot", snapshot_id,
                 "--yes", "--json"], env=restricted_env, timeout=1200,
            )
            rollback_error = decode_ux_error_result(read_kb_create_cli_result("rollback", failed_rollback))
            rollback_text = " ".join(str(rollback_error.get(key, ""))
                                      for key in ("message", "cause", "reason", "hint"))
            expected_hint = ("Use a Node.js, OS, and libc runtime supported by better-sqlite3@13.0.3, "
                             "or select a compatible adapter, then retry the install or rollback.")
            if (failed_rollback.returncode == 0 or rollback_error.get("code") != "KB_UPDATE_APPLY_FAILED"
                    or "KB_MARKETPLACE_INSTALL_FAILED" not in rollback_text
                    or "@kb-labs/adapters-sqlite" not in rollback_text
                    or "better-sqlite3@13.0.3" not in rollback_text
                    or "ERR_DLOPEN_DISABLED" not in rollback_text
                    or rollback_error.get("hint") != expected_hint):
                raise RuntimeError(f"restricted Node rollback did not preserve the nested SQLite diagnostic "
                                   f"and exact compatibility hint: {rollback_error!r}")
            if (receipt_path.read_bytes() != outgoing_receipt or not current_link.is_symlink()
                    or current_link.readlink() != outgoing_target
                    or active_platform_root(rollback_root) != outgoing_root):
                raise RuntimeError("failed SQLite rollback changed the outgoing active receipt or version pointer")

            retried = _json_command(normal_command,
                                    [launcher, "rollback", "--platform-root", str(rollback_root), "--snapshot",
                                     snapshot_id, "--yes", "--json"],
                                    "S-348.8 retry rollback with the supported Node runtime")
            restored_root = active_platform_root(rollback_root)
            restored_receipt = json.loads(installed_path(
                rollback_root, "currentLink", ".kb/v2/receipt.json").read_text(encoding="utf-8"))
            restored_version = restored_receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
            if (retried.get("operation") != "rollback" or restored_version != baseline
                    or restored_root == outgoing_root):
                raise RuntimeError("the same snapshot did not roll back successfully with the supported Node runtime")


        verify_rollback_lifecycle()


def run_s353_workflow_default_storage_step(*, launcher: str, stable_index: Path,
                                          platform_root: Path, registry: str,
                                          run_command: CommandRunner,
                                          env: Mapping[str, str] | None) -> None:
    """Install the exact Workflow selection and prove its real run uses Marketplace defaults."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-353.2 requires the isolated installed Journey environment")
    from adapter_defaults_steps import (_assert_no_project_adapter_config, _project_state_dir, config)
    from workflow_steps import (_run_id, _terminal_run, _wait_for_workflow_fixtures,
                                prepare_workflow_fixtures)

    with _temporary_installed_fixture_directory(
            Path(env["HOME"]), prefix="s353-workflow-defaults-", root_name="platform",
            launcher=launcher, run_command=run_command) as parent:
        home = parent
        root = home / "platform"
        project = home / "project"
        project.mkdir()
        child_env = component_profile_environment(env, home, project, "s353-workflow-defaults", registry)
        child_env["KB_JOURNEY_PLATFORM_ROOT"] = str(root)
        answered: set[str] = set()

        def answer_prompts(transcript: str) -> str | None:
            answers = (
                ("Scenario [", "\n"),
                ("Platform channel [", "\n"),
                ("Optional components [", "workflow\n"),
                ("Studio access [", "\n"),
                ("Plugins (comma-separated IDs; blank for none)", "\n"),
                ("Adapters (comma-separated IDs; blank for automatic providers)", "\n"),
            )
            for prefix, answer in answers:
                if prefix in transcript and prefix not in answered:
                    answered.add(prefix)
                    return answer
            return None

        completed, _ = run_pty_command(
            [launcher, "install", "--index", str(stable_index), "--platform-root", str(root),
             "--project-root", str(project)],
            env=child_env, timeout=1200, on_output=answer_prompts, raise_on_timeout=False,
        )
        transcript = completed.stdout or ""
        if completed.returncode != 0:
            raise RuntimeError(f"S-353.2 Workflow profile install failed with exit {completed.returncode}: "
                               f"{transcript[-1800:]}")
        receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        plan = receipt.get("plan", {})
        request = plan.get("request", {})
        if request.get("components") != ["workflow"]:
            raise RuntimeError(f"S-353.2 install did not select Workflow exactly: {request.get('components')!r}")
        if (receipt.get("projectCanonicalPath") != str(project.resolve())
                or not isinstance(receipt.get("projectId"), str) or not receipt["projectId"]):
            raise RuntimeError("S-353.2 install did not register its fixture project")
        index = json.loads(Path(stable_index).read_text(encoding="utf-8"))
        platform_bundle = next((item for item in index.get("platforms", [])
                                if isinstance(item, dict) and item.get("serviceSelection")), None)
        if not isinstance(platform_bundle, dict):
            raise RuntimeError("S-353.2 sealed index omitted component-selection metadata")
        service_ids = {row.get("id") for row in plan.get("serviceGraph", {}).get("services", [])
                       if isinstance(row, dict)}
        if service_ids != selected_component_service_ids(platform_bundle, ("workflow",)):
            raise RuntimeError("S-353.2 installed plan did not resolve exactly the Workflow-selected service graph")
        assert_s353_marketplace_install_provenance(receipt)

        cli = lambda args: evidence_run_command(
            component_profile_cli_command(root, args), cwd=str(project), env=child_env, timeout=180)
        adapter_list = cli(["adapter", "list", "--json"])
        adapter_data = decode_ux_success_result(read_ux_cli_result(adapter_list))
        rows = {row.get("slot"): row for row in adapter_data.get("adapters", [])
                if isinstance(row, dict) and isinstance(row.get("slot"), str)}
        if adapter_list.returncode != 0:
            raise RuntimeError("S-353.2 installed CLI could not list default adapters")
        assert_s348_default_adapter_rows(rows)

        doctor = evidence_run_command([launcher, "doctor", "--platform-root", str(root), "--json"],
                                      env=child_env, timeout=180)
        doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
        if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
            raise RuntimeError("S-353.2 doctor did not report a healthy running and reachable host")
        assert_s348_openai_credential_warnings(
            [row for row in doctor_data.get("findings", []) if isinstance(row, dict)])
        if "OPENAI_API_KEY" in child_env:
            raise RuntimeError("S-353.2 local install unexpectedly inherited OPENAI_API_KEY")

        _assert_no_project_adapter_config(project)
        platform_config = config(active_platform_root(root)).get("platform", {})
        for key in ("adapters", "adapterOptions"):
            if platform_config.get(key):
                raise RuntimeError(f"S-353.2 install wrote user platform {key}")

        workflows = project / ".kb" / "workflows"
        workflows.mkdir(parents=True, exist_ok=True)
        hello = workflows / "e2e-hello.yml"
        if hello.exists():
            raise RuntimeError("S-353.2 clean fixture project already contains e2e-hello.yml")
        hello.write_text(
            "name: e2e-hello\nversion: 1.0.0\ndescription: Installed Journey default-storage smoke workflow\n"
            "on:\n  manual: true\njobs:\n  smoke:\n    runsOn: local\n    steps:\n"
            "      - name: Say hello\n        id: hello\n        uses: builtin:shell\n"
            "        with:\n          command: echo hello-workflow\n",
            encoding="utf-8",
        )
        prepare_workflow_fixtures(project, include_command_fixture=True)
        _wait_for_workflow_fixtures(env=child_env, cwd=project, clock=time.monotonic,
                                    sleep=time.sleep, additional_ids=("e2e-hello",))
        started = cli(["workflow", "run", "--workflow-id=e2e-hello", "--json"])
        if started.returncode != 0:
            raise RuntimeError("S-353.2 could not start e2e-hello using the installed Workflow component")
        run_id = _run_id(decode_ux_success_result(read_ux_cli_result(started)))
        detail = _terminal_run(run_id, env=child_env, cwd=project)
        if detail.get("status") != "success":
            raise RuntimeError(f"S-353.2 e2e-hello did not finish successfully: {detail!r}")

        project_state = _project_state_dir(project, child_env)
        storage_root = project_state / "storage"
        if rows.get("storage", {}).get("baseDir") != str(storage_root):
            raise RuntimeError("S-353.2 did not use the default filesystem storage root for the registered project")
        run_record = storage_root / "workflows" / f"{run_id}.json"
        if not run_record.is_file():
            raise RuntimeError("S-353.2 successful workflow run record is missing from default storage")
        try:
            record = json.loads(run_record.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError("S-353.2 default-storage workflow record is not readable JSON") from error
        if record.get("runId") != run_id or str(record.get("status", "")).lower() != "success":
            raise RuntimeError("S-353.2 default-storage record does not match the successful e2e-hello run")


def _assert_candidate_platform_assets_preserved(original: Mapping[str, object],
                                                derived: Mapping[str, object],
                                                registry_url: str) -> None:
    """Preserve sealed bytes while allowing runtime tarballs' expected registry origin change."""
    def platform_rows(index: Mapping[str, object]) -> dict[tuple[str, str, str], Mapping[str, object]]:
        rows = index.get("platforms")
        if not isinstance(rows, list) or not rows:
            raise RuntimeError("release index omitted platform asset rows")
        result: dict[tuple[str, str, str], Mapping[str, object]] = {}
        for row in rows:
            if not isinstance(row, Mapping):
                raise RuntimeError("release index contains an invalid platform asset row")
            key = tuple(row.get(field) for field in ("id", "version", "package"))
            if any(not isinstance(value, str) or not value for value in key):
                raise RuntimeError("release index platform asset row omitted its ID, version, or package")
            if key in result:
                raise RuntimeError(f"release index contains duplicate platform asset row {key!r}")
            result[key] = row
        return result

    def origin(value: object) -> tuple[str, str, int | None] | None:
        if not isinstance(value, str):
            return None
        try:
            parsed = urlsplit(value)
            if parsed.scheme.lower() not in {"http", "https"} or not parsed.hostname:
                return None
            return parsed.scheme.lower(), parsed.hostname.lower(), parsed.port
        except ValueError:
            return None

    pins = original.get("marketplaceDefaults")
    if not isinstance(pins, list):
        raise RuntimeError("candidate index omitted source pins for platform artifact URL validation")
    source_origins = {
        origin(pin.get("source", {}).get("url"))
        for pin in pins if isinstance(pin, Mapping) and isinstance(pin.get("source"), Mapping)
    }
    source_origins.discard(None)
    expected_new_origin = origin(registry_url)
    if len(source_origins) != 1 or expected_new_origin is None:
        raise RuntimeError("candidate test index has ambiguous Marketplace registry origins")
    old_origin = next(iter(source_origins))

    before, after = platform_rows(original), platform_rows(derived)
    if set(before) != set(after):
        raise RuntimeError("derived test index changed candidate platform bundle identities")
    for identity, original_platform in before.items():
        derived_platform = after[identity]
        if original_platform.get("binaries", []) != derived_platform.get("binaries", []):
            raise RuntimeError(
                f"derived test index changed candidate platform binaries for {identity[0]}@{identity[1]}"
            )
        runtime_before = original_platform.get("runtimeArtifacts", [])
        runtime_after = derived_platform.get("runtimeArtifacts", [])
        if (not isinstance(runtime_before, list) or not isinstance(runtime_after, list)
                or len(runtime_before) != len(runtime_after)):
            raise RuntimeError(
                f"derived test index changed candidate platform runtimeArtifacts for {identity[0]}@{identity[1]}"
            )
        for before_artifact, after_artifact in zip(runtime_before, runtime_after):
            if not isinstance(before_artifact, Mapping) or not isinstance(after_artifact, Mapping):
                raise RuntimeError("candidate platform runtimeArtifacts contains an invalid row")
            before_identity = {key: value for key, value in before_artifact.items() if key != "tarball"}
            after_identity = {key: value for key, value in after_artifact.items() if key != "tarball"}
            if before_identity != after_identity:
                raise RuntimeError(
                    f"derived test index changed candidate platform runtime artifact identity or digest "
                    f"for {before_artifact.get('package')}@{before_artifact.get('version')}"
                )
            before_url, after_url = before_artifact.get("tarball"), after_artifact.get("tarball")
            try:
                before_parts = urlsplit(before_url) if isinstance(before_url, str) else None
                after_parts = urlsplit(after_url) if isinstance(after_url, str) else None
            except ValueError:
                before_parts = after_parts = None
            if (before_parts is None or after_parts is None or origin(before_url) != old_origin
                    or origin(after_url) != expected_new_origin
                    or (before_parts.path, before_parts.query, before_parts.fragment) !=
                    (after_parts.path, after_parts.query, after_parts.fragment)):
                raise RuntimeError(
                    f"derived test index changed candidate runtime artifact URL beyond the expected registry origin "
                    f"for {before_artifact.get('package')}@{before_artifact.get('version')}"
                )


def _s353_test_index(*, workspace: Path, candidate_root: Path, original_index: Path,
                     packages: Path, output: Path, sealer: Path, registry_url: str,
                     env: Mapping[str, str]) -> Path:
    """Reseal an isolated test index from the already packed candidate bytes."""
    candidate_manifest = candidate_root / "candidate-provenance.json"
    original = json.loads(original_index.read_text(encoding="utf-8"))
    builder_index = json.loads((candidate_root / "release-index.json").read_text(encoding="utf-8"))
    if original.get("digest") != builder_index.get("digest"):
        raise RuntimeError("S-353.3 installer index does not match the verified builder candidate")
    provenance = json.loads(candidate_manifest.read_text(encoding="utf-8"))
    expected_commit = env.get("KB_JOURNEY_EXPECTED_SOURCE_COMMIT") or provenance.get("sourceCommit")
    expected_tree = env.get("KB_JOURNEY_EXPECTED_SOURCE_TREE") or provenance.get("sourceTree")
    if not expected_commit or not expected_tree:
        raise RuntimeError("S-353.3 cannot verify the builder candidate source identity")
    verification = evidence_run_command(
        [sys.executable, str(workspace / "e2e/journey/candidate_provenance.py"), "verify",
         "--root", str(workspace), "--expected-commit", expected_commit, "--expected-tree", expected_tree],
        cwd=str(workspace), env=env, timeout=30)
    if verification.returncode != 0:
        raise RuntimeError("S-353.3 original builder candidate failed identity verification")
    if not sealer.is_file():
        raise RuntimeError("S-353.3 candidate artifact omitted the release-index sealer")
    candidate_packages = _s353_select_candidate_packages(
        original, packages, output.parent / f"{output.stem}-candidate-packages",
        candidate_root / "marketplace-artifacts" / "manifest.json")
    executable_sealer = output.parent / "kb-create-release-index-test-tool"
    shutil.copyfile(sealer, executable_sealer)
    executable_sealer.chmod(0o700)

    runtime = next((item for item in original.get("platforms", [])
                    if isinstance(item, dict) and item.get("package") == "@kb-labs/core-runtime"), None)
    source_revision = provenance.get("sourceCommit")
    if not isinstance(runtime, dict) or not isinstance(source_revision, str):
        raise RuntimeError("S-353.3 original candidate omitted its platform runtime identity")
    binary = next((item for item in runtime.get("binaries", [])
                   if isinstance(item, dict) and isinstance(item.get("url"), str)), None)
    if not binary:
        raise RuntimeError("S-353.3 original candidate omitted its binary source URL")
    binary_url = urlsplit(binary["url"])
    path_parts = binary_url.path.rstrip("/").split("/")
    if len(path_parts) >= 3 and path_parts[-3] == "binaries":
        binary_base_path = "/".join(path_parts[:-3])
    else:
        binary_base_path = "/".join(path_parts[:-2])
    binary_base = f"{binary_url.scheme}://{binary_url.netloc}{binary_base_path}"

    args = ["node", str(workspace / "e2e/platform/prepare-release-index.mjs"),
            "--packages-dir", str(candidate_packages),
            "--registry-manifest", str(workspace / "e2e/platform/registry-manifest.json"),
            "--sealer", str(executable_sealer),
            "--binary-dir", str(candidate_root),
            "--binary-manifest", str(candidate_root / "binary-manifest.json"),
            "--binary-manifest-map", str(candidate_root / "binary-manifest-map.json"),
            "--release-config", str(workspace / "tools/kb-create/config/platform-release.jsonc"),
            "--binary-version", runtime["version"],
            "--source-revision", source_revision,
            "--prepare-script", str(workspace / "tools/kb-create/scripts/prepare-release-index.mjs"),
            "--package-registry", registry_url,
            "--binary-base-url", binary_base,
            "--output", str(output)]
    prepared = evidence_run_command(args, cwd=str(workspace), env=env, timeout=900)
    if prepared.returncode != 0 or not output.is_file():
        details = (prepared.stderr or prepared.stdout or "").strip()[-1500:]
        raise RuntimeError(f"S-353.3 could not seal the isolated index from candidate tarballs: {details}")

    derived = json.loads(output.read_text(encoding="utf-8"))
    if stable_platform_version(derived) != stable_platform_version(original):
        raise RuntimeError("S-353.3 derived index changed the exact candidate platform version")
    _assert_candidate_platform_assets_preserved(original, derived, registry_url)
    def pins(index: dict) -> dict[tuple[str, str], dict]:
        return {(row.get("package"), row.get("version")): row
                for row in index.get("marketplaceDefaults", []) if isinstance(row, dict)}
    original_pins, derived_pins = pins(original), pins(derived)
    if not original_pins or set(original_pins) != set(derived_pins):
        raise RuntimeError("S-353.3 derived index changed the candidate default package identities")
    for identity, original_pin in original_pins.items():
        derived_pin = derived_pins[identity]
        for field in ("id", "package", "version", "platformVersion", "sha256", "integrity", "runtimeDependencies"):
            if derived_pin.get(field) != original_pin.get(field):
                raise RuntimeError(f"S-353.3 derived index changed candidate pin {identity[0]} {field}")
        if derived_pin.get("source", {}).get("url") != registry_url:
            raise RuntimeError(f"S-353.3 derived index did not seal the run-owned source for {identity[0]}")
    return output


def _s353_select_candidate_packages(index: Mapping[str, object], source: Path, destination: Path,
                                    marketplace_manifest: Path | None = None) -> Path:
    """Select only sealed package identities from the multi-version E2E registry fixture."""
    identities: set[tuple[str, str]] = set()
    marketplace_hashes: dict[tuple[str, str], str] = {}

    def add_rows(rows: object) -> None:
        if not isinstance(rows, list):
            return
        for row in rows:
            if not isinstance(row, Mapping):
                continue
            package, version = row.get("package"), row.get("version")
            if isinstance(package, str) and package and isinstance(version, str) and version:
                identities.add((package, version))

    for key in ("sdks", "plugins", "adapters", "marketplaceDefaults"):
        add_rows(index.get(key))
    for platform in index.get("platforms", []) if isinstance(index.get("platforms"), list) else []:
        if not isinstance(platform, Mapping):
            continue
        add_rows([platform])
        for key in ("members", "runtimeArtifacts", "adapterRefs"):
            add_rows(platform.get(key))
    for pin in index.get("marketplaceDefaults", []) if isinstance(index.get("marketplaceDefaults"), list) else []:
        if isinstance(pin, Mapping):
            runtime_dependencies = pin.get("runtimeDependencies")
            if isinstance(runtime_dependencies, list):
                # The production release sealer records only internal @kb-labs
                # runtime edges here. External npm packages resolve from the
                # configured registry and have no candidate workspace tarball.
                add_rows([edge for edge in runtime_dependencies
                          if isinstance(edge, Mapping)
                          and isinstance(edge.get("package"), str)
                          and edge["package"].startswith("@kb-labs/")])
    if marketplace_manifest is not None:
        # The sealed index omits the Marketplace plugin closure. The builder's
        # provenance-verified stage manifest contains its exact tarball identities.
        rows = json.loads(marketplace_manifest.read_text(encoding="utf-8"))
        if not isinstance(rows, list) or not rows:
            raise RuntimeError("S-353.3 candidate Marketplace stage manifest is empty or invalid")
        for row in rows:
            if (not isinstance(row, Mapping) or not isinstance(row.get("name"), str)
                    or not row["name"] or not isinstance(row.get("version"), str) or not row["version"]
                    or not isinstance(row.get("sha256"), str)
                    or not re.fullmatch(r"[0-9a-f]{64}", row["sha256"])):
                raise RuntimeError("S-353.3 candidate Marketplace stage identity is invalid")
            identity = (row["name"], row["version"])
            if identity in marketplace_hashes and marketplace_hashes[identity] != row["sha256"]:
                raise RuntimeError("S-353.3 candidate Marketplace stage has conflicting digests")
            marketplace_hashes[identity] = row["sha256"]
            identities.add(identity)
    if not identities:
        raise RuntimeError("S-353.3 candidate index contains no package identities")
    versions_by_package: dict[str, str] = {}
    for package, version in identities:
        previous = versions_by_package.get(package)
        if previous is not None and previous != version:
            raise RuntimeError(f"S-353.3 sealed candidate index contains duplicate package identities: {package}")
        versions_by_package[package] = version

    if destination.exists():
        raise RuntimeError("S-353.3 candidate package selection directory already exists")
    destination.mkdir(parents=True)
    filename_owners: dict[str, tuple[str, str]] = {}
    for package, version in sorted(identities):
        filename = f"{package.removeprefix('@').replace('/', '-')}-{version}.tgz"
        previous = filename_owners.get(filename)
        if previous is not None and previous != (package, version):
            raise RuntimeError("S-353.3 candidate package filenames are ambiguous")
        filename_owners[filename] = (package, version)
        artifact = source / filename
        if not artifact.is_file():
            raise RuntimeError(f"S-353.3 sealed candidate package artifact is missing: {package}@{version}")
        expected_digest = marketplace_hashes.get((package, version))
        if expected_digest:
            digest = hashlib.sha256()
            with artifact.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            if digest.hexdigest() != expected_digest:
                raise RuntimeError(f"S-353.3 candidate Marketplace package digest differs: {package}@{version}")
        shutil.copyfile(artifact, destination / filename)
    return destination


def _native_source_aligned_test_index(*, original_index: Path, registry_url: str,
                                      env: Mapping[str, str]) -> tuple[Path, dict[str, object]]:
    """Reseal candidate pins for the native run-owned registry without changing package bytes."""
    home = Path(env.get("HOME", ""))
    workspace = Path(env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    if not home.is_dir() or not workspace.is_dir():
        raise RuntimeError("native source-aligned test index requires the isolated HOME and workspace")
    candidate_root = workspace / ".journey/release/journey-candidate"
    packages = workspace / "e2e/packages"
    if not packages.is_dir() or not candidate_root.is_dir():
        raise RuntimeError("native source-aligned test index is missing verified candidate fixture inputs")

    fixture_root = Path(tempfile.mkdtemp(prefix="native-source-aligned-index-", dir=home))
    sealer = fixture_root / "kb-create-release-index-native"
    target = _build_native_release_index_sealer(workspace=workspace, output=sealer, env=env)

    derived_path = fixture_root / "release-index.json"
    _s353_test_index(workspace=workspace, candidate_root=candidate_root,
                     original_index=original_index, packages=packages, output=derived_path,
                     sealer=sealer, registry_url=registry_url, env=env)
    original_bytes = original_index.read_bytes()
    derived_bytes = derived_path.read_bytes()
    original = json.loads(original_bytes)
    derived = json.loads(derived_bytes)
    identity: dict[str, object] = {
        "schema": "kb.journey.native-derived-index/v1",
        "originalCandidate": {
            "path": str(original_index),
            "sha256": hashlib.sha256(original_bytes).hexdigest(),
            "releaseDigest": original.get("digest"),
        },
        "derivedTestIndex": {
            "path": str(derived_path),
            "sha256": hashlib.sha256(derived_bytes).hexdigest(),
            "releaseDigest": derived.get("digest"),
            "marketplaceSourceUrl": registry_url,
            "packagePinsPreserved": True,
        },
        "sealer": {"path": str(sealer), "goos": target[0], "goarch": target[1]},
    }
    evidence_root = Path(env.get("KB_JOURNEY_INVOCATIONS", str(fixture_root)))
    evidence_root.mkdir(parents=True, exist_ok=True)
    identity_path = evidence_root / "pc001-source-aligned-index-identity.json"
    identity["evidencePath"] = str(identity_path)
    identity_path.write_text(json.dumps(identity, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return derived_path, identity


def _native_original_candidate_index(stable_index: Path, env: Mapping[str, str] | None) -> Path:
    """Resolve the verified builder index when native installs consume a derived index."""
    if not env or not env.get("KB_JOURNEY_NATIVE_ROOT"):
        return Path(stable_index)
    workspace = Path(env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    original = workspace / ".journey/release/journey-candidate/release-index.json"
    if not original.is_file():
        raise RuntimeError("native Journey original candidate index is missing")
    raw = original.read_bytes()
    expected_sha = env.get("KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256", "").casefold()
    expected_digest = env.get("KB_JOURNEY_EXPECTED_RELEASE_DIGEST", "").casefold()
    value = json.loads(raw)
    if (not expected_sha or hashlib.sha256(raw).hexdigest() != expected_sha
            or not isinstance(value, dict) or str(value.get("digest", "")).casefold() != expected_digest):
        raise RuntimeError("native Journey original candidate index does not match verified candidate identity")
    return original


def _build_native_release_index_sealer(*, workspace: Path, output: Path,
                                       env: Mapping[str, str]) -> tuple[str, str]:
    """Compile the sealer for this macOS runner; never execute the Linux artifact sealer."""
    native_env = dict(env)
    native_env.pop("GOOS", None)
    native_env.pop("GOARCH", None)
    native_env["CGO_ENABLED"] = "0"
    native_env["GOTOOLCHAIN"] = "local"
    cwd = str(workspace / "tools/kb-create")
    toolchain = evidence_run_command(["go", "env", "GOOS", "GOARCH"], cwd=cwd,
                                    env=native_env, timeout=30)
    target = toolchain.stdout.split()
    expected_arch = {"x86_64": "amd64", "amd64": "amd64", "arm64": "arm64", "aarch64": "arm64"}.get(
        platform.machine().lower())
    if (toolchain.returncode != 0 or len(target) != 2 or target[0] != "darwin"
            or target[1] != expected_arch):
        raise RuntimeError("native release-index sealer Go target does not match the macOS runner architecture")
    built = evidence_run_command(
        ["go", "build", "-trimpath", "-o", str(output), "./v2/cmd/kb-create-release-index"],
        cwd=cwd, env=native_env, timeout=300)
    if built.returncode != 0 or not output.is_file():
        details = (built.stderr or built.stdout or "").strip()[-1000:]
        raise RuntimeError(f"could not build the native macOS release-index sealer: {details}")
    return target[0], target[1]


def run_s353_marketplace_install_failures_step(*, launcher: str, stable_index: Path,
                                               platform_root: Path, registry: str,
                                               run_command: CommandRunner,
                                               secret_value: str,
                                               env: Mapping[str, str] | None) -> None:
    """Prove missing and altered Marketplace artifacts fail before install activation."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-353.3 requires the isolated installed Journey environment")
    from release_index import stable_platform_version as _stable_version

    base_env = dict(env)
    workspace = Path(base_env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    candidate_root = workspace / ".journey/release/journey-candidate"
    source_packages = workspace / "e2e/packages"
    if not workspace.is_dir() or not source_packages.is_dir():
        raise RuntimeError("S-353.3 runner does not have the builder candidate workspace assets")
    original_index = _native_original_candidate_index(stable_index, base_env)
    candidate_index = candidate_root / "release-index.json"
    if not candidate_index.is_file():
        raise RuntimeError("S-353.3 builder candidate release index is missing")
    sealer = workspace / ".journey/kb-create-release-index"
    index = json.loads(candidate_index.read_text(encoding="utf-8"))
    pins = [pin for pin in index.get("marketplaceDefaults", [])
            if isinstance(pin, dict) and pin.get("platformVersion") == _stable_version(index)]
    if not pins:
        raise RuntimeError("S-353.3 candidate has no Marketplace defaults to fault")
    target = pins[0]
    target_package, target_version = target.get("package"), target.get("version")
    if not isinstance(target_package, str) or not isinstance(target_version, str):
        raise RuntimeError("S-353.3 candidate default pin has no exact package identity")

    with _s353_artifact_directory(Path(base_env["HOME"])) as parent:
        # Two attempts have independent, owner-cleaned install roots while one
        # run-owned proxy and its source URL are sealed into the derived index.
        packages = parent / "candidate-packages"
        shutil.copytree(source_packages, packages)
        derived_index = parent / "release-index-test.json"
        with NpmCandidateFaultProxy(registry) as proxy:
            _s353_test_index(workspace=workspace, candidate_root=candidate_root,
                             original_index=original_index, packages=packages, output=derived_index,
                             sealer=sealer, registry_url=proxy.base_url, env=base_env)

            secret_values = {secret_value} | {value for key, value in base_env.items()
                                               if value and any(token in key.upper() for token in
                                                                ("PASSWORD", "TOKEN", "SECRET", "API_KEY"))}
            for mode in ("missing", "altered"):
                proxy.set_fault(mode, target_package, target_version)
                with _s353_attempt_root(parent, launcher=launcher,
                                        run_command=run_command, env=base_env) as root:
                    install_env = dict(base_env)
                    install_env["NPM_CONFIG_REGISTRY"] = registry
                    install_env["npm_config_registry"] = registry
                    gateway_registry = gateway_registry_path(launcher, install_env)
                    gateway_before = gateway_registry.read_bytes() if gateway_registry.is_file() else None
                    calls_path = Path(install_env.get("KB_JOURNEY_INVOCATIONS", "")) / "invocations/calls.jsonl"
                    calls_before = len(jsonl.read_jsonl(calls_path)) if calls_path.is_file() else 0
                    log_files_before = {path: (path.stat().st_mtime_ns, path.stat().st_size)
                                        for path in _s353_install_log_files(root, install_env)}
                    args = [launcher, "install", "--json", "--index", str(derived_index),
                            "--platform-root", str(root), "--service-profile", "default",
                            "--scenario", "explore", "--secret-env",
                            "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                            "--marketplace-npm-url", proxy.base_url]
                    completed = run_command(args, env=install_env, timeout=1200)
                    try:
                        error = decode_ux_error_result(read_kb_create_cli_result("install", completed))
                    except (ValueError, json.JSONDecodeError) as failure:
                        raise RuntimeError(f"S-353.3 {mode} fault did not return a structured install error") from failure
                    error_text = " ".join(str(error.get(key, ""))
                                           for key in ("message", "cause", "reason", "hint"))
                    if (completed.returncode == 0 or error.get("code") != "KB_MARKETPLACE_INSTALL_FAILED"
                            or f"{target_package}@{target_version}" not in error_text):
                        raise RuntimeError(f"S-353.3 {mode} artifact fault did not identify the exact Marketplace pin: {error!r}")
                    if mode == "missing" and not re.search(r"404|not found|not-found|unresolved", error_text, re.I):
                        raise RuntimeError("S-353.3 missing package failure omitted its not-found diagnostic")
                    if mode == "altered" and not re.search(r"integrity|digest|sha-?256|checksum", error_text, re.I):
                        raise RuntimeError("S-353.3 altered artifact failure omitted its integrity diagnostic")
                    expected_hit = "metadata" if mode == "missing" else "tarball"
                    if (mode, expected_hit) not in proxy.hits:
                        raise RuntimeError(f"S-353.3 {mode} failure did not reach its selected proxy fault")
                    if (root / layout_value("currentLink")).is_symlink():
                        raise RuntimeError(f"S-353.3 {mode} failure left an active platform pointer")
                    if list(root.rglob("receipt.json")):
                        raise RuntimeError(f"S-353.3 {mode} failure wrote a successful receipt")
                    if list(root.rglob("host.pid")):
                        raise RuntimeError(f"S-353.3 {mode} failure started or registered a host process")
                    visible = "\n".join((completed.stdout or "", completed.stderr or "", json.dumps(error)))
                    if any(secret in visible for secret in secret_values):
                        raise RuntimeError(f"S-353.3 {mode} diagnostic exposed a credential value")
                    for log_path in _s353_install_log_files(root, install_env):
                        current_stat = log_path.stat()
                        before_stat = log_files_before.get(log_path)
                        is_attempt_output = log_path.is_relative_to(root)
                        if not is_attempt_output and before_stat == (current_stat.st_mtime_ns, current_stat.st_size):
                            continue
                        try:
                            log_text = log_path.read_text(encoding="utf-8", errors="replace")
                        except OSError as failure:
                            raise RuntimeError(f"S-353.3 could not inspect install log {log_path.name}") from failure
                        if any(secret in log_text for secret in secret_values):
                            raise RuntimeError(f"S-353.3 {mode} install log exposed a credential value")
                    if (gateway_registry.read_bytes() if gateway_registry.is_file() else None) != gateway_before:
                        raise RuntimeError(f"S-353.3 {mode} failure changed Gateway registration")

                    # The CLI diagnostic and the Journey invocation log are both
                    # user-visible evidence. Product host logs do not exist because
                    # this operation must fail before activation/host startup.
                    if not calls_path.is_file():
                        raise RuntimeError("S-353.3 invocation log is unavailable for credential-leak verification")
                    new_calls = jsonl.read_jsonl(calls_path)[calls_before:]
                    matching_calls = [row.value for row in new_calls if row.error is None
                                      and isinstance(row.value, dict)
                                      and isinstance(row.value.get("argv"), list)
                                      and str(root) in row.value["argv"]]
                    if len(matching_calls) != 1:
                        raise RuntimeError(f"S-353.3 {mode} invocation log did not record exactly one install call")
                    if any(secret in json.dumps(matching_calls[0]) for secret in secret_values):
                        raise RuntimeError(f"S-353.3 {mode} invocation log exposed a credential value")
                    failed_output_path = calls_path.parent / "failed-command-output.jsonl"
                    if failed_output_path.is_file():
                        failed_rows = jsonl.read_jsonl(failed_output_path)
                        matching_failures = [row.value for row in failed_rows if row.error is None
                                             and isinstance(row.value, dict)
                                             and isinstance(row.value.get("argv"), list)
                                             and str(root) in row.value["argv"]]
                        if any(secret in json.dumps(row) for row in matching_failures for secret in secret_values):
                            raise RuntimeError(f"S-353.3 {mode} failed-command log exposed a credential value")


def run_s353_observed_install_step(*, launcher: str, stable_index: Path,
                                   platform_root: Path, registry: str,
                                   run_command: CommandRunner,
                                   env: Mapping[str, str] | None) -> None:
    """Observe the installed defaults lifecycle and all Node HTTP destinations."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-353.8 requires an isolated installed Journey environment")
    from adapter_defaults_steps import _assert_no_project_adapter_config, config
    from workflow_steps import (_run_id, _terminal_run, _wait_for_workflow_fixtures,
                                prepare_workflow_fixtures)
    from network_sentinel import NetworkSentinelProxy

    base_env = dict(env)
    node = shutil.which("node", path=base_env.get("PATH"))
    if not node:
        raise RuntimeError("S-353.8 cannot observe installed requests without the Journey Node runtime")
    node_version = evidence_run_command([node, "--version"], env=base_env, timeout=10)
    version_match = re.fullmatch(r"v?(\d+)\.(\d+)\.(\d+)", node_version.stdout.strip())
    if node_version.returncode != 0 or not version_match or int(version_match.group(1)) < 24:
        raise RuntimeError("S-353.8 requires Node 24 env-proxy support on the installed Journey runner")

    workspace = Path(base_env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    candidate_root = workspace / ".journey/release/journey-candidate"
    source_packages = workspace / "e2e/packages"
    candidate_index = candidate_root / "release-index.json"
    sealer = workspace / ".journey/kb-create-release-index"
    if not candidate_index.is_file() or not source_packages.is_dir():
        raise RuntimeError("S-353.8 runner is missing its verified builder candidate assets")

    with _s353_artifact_directory(Path(base_env["HOME"])) as artifacts:
        packages = artifacts / "candidate-packages"
        shutil.copytree(source_packages, packages)
        index_path = artifacts / "release-index-test.json"
        with NpmCandidateFaultProxy(registry) as marketplace_proxy:
            _s353_test_index(workspace=workspace, candidate_root=candidate_root,
                             original_index=_native_original_candidate_index(stable_index, base_env), packages=packages,
                             output=index_path, sealer=sealer,
                             registry_url=marketplace_proxy.base_url, env=base_env)
            marketplace_proxy._load_local_packages(packages)
            with NetworkSentinelProxy() as observer:
                with _s353_attempt_root(artifacts, launcher=launcher,
                                        run_command=run_command, env=base_env) as root:
                    project = root.parent / "project"
                    project.mkdir()
                    child_env = component_profile_environment(
                        base_env, root.parent, project, "s353-observed-install", registry)
                    child_env.update({
                        "NODE_USE_ENV_PROXY": "1",
                        "HTTP_PROXY": observer.url, "HTTPS_PROXY": observer.url,
                        "http_proxy": observer.url, "https_proxy": observer.url,
                        "ALL_PROXY": observer.url, "all_proxy": observer.url,
                        "NO_PROXY": "", "no_proxy": "",
                    })
                    if "OPENAI_API_KEY" in child_env:
                        raise RuntimeError("S-353.8 observer install unexpectedly has OPENAI_API_KEY")
                    install = run_command(
                        [launcher, "install", "--json", "--index", str(index_path),
                         "--platform-root", str(root), "--project-root", str(project),
                         "--service-profile", "default", "--scenario", "explore",
                         "--components", "workflow", "--secret-env",
                         "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                         "--registry", registry, "--marketplace-npm-url", marketplace_proxy.base_url],
                        env=child_env, timeout=1200)
                    stream = read_ux_cli_stream(install)
                    if install.returncode != 0:
                        raise RuntimeError(f"S-353.8 observed install failed: {(install.stderr or install.stdout)[-1200:]}")
                    events = [record.get("data") for record in stream[:-1]
                              if isinstance(record.get("data"), dict)]
                    host_starts = [(i, event) for i, event in enumerate(events)
                                   if event.get("phase") == "Start host" and event.get("state") == "started"]
                    render_completions = [i for i, event in enumerate(events)
                                          if event.get("phase") == "Render config" and event.get("state") == "completed"]
                    if (len(host_starts) != 1 or len(render_completions) != 1
                            or render_completions[0] >= host_starts[0][0]):
                        raise RuntimeError("S-353.8 lifecycle stream did not prove config rendering before first host start")

                    receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
                    receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
                    assert_s353_marketplace_install_provenance(receipt)
                    active_root = active_platform_root(root)
                    lock_path = active_root / layout_value("versionStatePaths.kb_marketplace_lock")
                    index = json.loads(index_path.read_text(encoding="utf-8"))
                    _s353_assert_lock_for_index(lock_path.read_bytes(), receipt, index)
                    _s353_assert_installed_runtime_graph(index, receipt, root)
                    pid_path = active_root / layout_value("hostStateDirectory") / "host.pid"
                    pid_record = json.loads(pid_path.read_text(encoding="utf-8"))
                    from datetime import datetime
                    started_at = datetime.fromisoformat(str(pid_record.get("startedAt")).replace("Z", "+00:00"))
                    if max(receipt_path.stat().st_mtime, lock_path.stat().st_mtime) >= started_at.timestamp():
                        raise RuntimeError("S-353.8 exact receipt/Marketplace lock were not persisted before host start")

                    cli = lambda args: evidence_run_command(
                        component_profile_cli_command(root, args), cwd=str(project),
                        env=child_env, timeout=180)
                    adapter_list = cli(["adapter", "list", "--json"])
                    adapter_data = decode_ux_success_result(read_ux_cli_result(adapter_list))
                    rows = {row.get("slot"): row for row in adapter_data.get("adapters", [])
                            if isinstance(row, dict) and isinstance(row.get("slot"), str)}
                    if adapter_list.returncode != 0:
                        raise RuntimeError("S-353.8 installed adapter diagnostics failed")
                    assert_s348_default_adapter_rows(rows)
                    doctor = evidence_run_command(
                        [launcher, "doctor", "--platform-root", str(root), "--json"],
                        env=child_env, timeout=180)
                    doctor_data = decode_ux_success_result(read_kb_create_cli_result("doctor", doctor))
                    if (doctor.returncode != 0 or doctor_data.get("installed") is not True
                            or doctor_data.get("running") is not True or doctor_data.get("reachable") is not True):
                        raise RuntimeError("S-353.8 doctor did not confirm the installed Gateway is reachable")
                    assert_s348_openai_credential_warnings(
                        [row for row in doctor_data.get("findings", []) if isinstance(row, dict)])
                    _assert_no_project_adapter_config(project)
                    for key in ("adapters", "adapterOptions"):
                        if config(active_root).get("platform", {}).get(key):
                            raise RuntimeError(f"S-353.8 install wrote user platform {key}")
                    _run_s353_default_workflow(launcher=launcher, root=root, project=project, env=child_env)

                    parsed_registry = urlsplit(registry)
                    registry_host = (parsed_registry.hostname or "").lower()
                    registry_port = parsed_registry.port or (443 if parsed_registry.scheme == "https" else 80)
                    marketplace_port = urlsplit(marketplace_proxy.base_url).port
                    targets = {(host, port) for _method, host, port in observer.events}
                    if (registry_host, registry_port) not in targets:
                        raise RuntimeError("S-353.8 observer saw no request to the configured test npm registry")
                    if not any(port == marketplace_port and host in {"127.0.0.1", "localhost"}
                               for host, port in targets):
                        raise RuntimeError("S-353.8 observer saw no request to its sealed Marketplace source")
                    gateway_url = receipt.get("plan", {}).get("request", {}).get("gatewayUrl")
                    if not isinstance(gateway_url, str):
                        gateway_url = config(active_root).get("platform", {}).get("adapterOptions", {}).get(
                            "serviceTransport", {}).get("services", {}).get("gateway", {}).get("url")
                    gateway = urlsplit(gateway_url or "")
                    gateway_host = (gateway.hostname or "").lower()
                    gateway_port = gateway.port
                    if not gateway_host or not gateway_port or (gateway_host, gateway_port) not in targets:
                        raise RuntimeError("S-353.8 observer saw no separately identified local Gateway request")
                    if any(host == "openai.com" or host.endswith(".openai.com")
                           for _method, host, _port in observer.events):
                        raise RuntimeError("S-353.8 network observer recorded a blocked OpenAI endpoint request")


def run_s353_marketplace_update_rollback_step(*, launcher: str, stable_index: Path,
                                              platform_root: Path, registry: str,
                                              run_command: CommandRunner,
                                              env: Mapping[str, str] | None) -> None:
    """Prove Marketplace update failure is atomic and exact snapshot rollback restores defaults."""
    if env is None or "HOME" not in env:
        raise RuntimeError("S-353.4/.5 require the isolated installed Journey environment")
    base_env = dict(env)
    original_index = _native_original_candidate_index(stable_index, base_env)
    workspace = Path(base_env.get("KB_JOURNEY_WORKSPACE_ROOT", "")).resolve()
    candidate_root = workspace / ".journey/release/journey-candidate"
    source_packages = workspace / "e2e/packages"
    candidate_index = candidate_root / "release-index.json"
    sealer = workspace / ".journey/kb-create-release-index"
    if not workspace.is_dir() or not source_packages.is_dir() or not candidate_index.is_file():
        raise RuntimeError("S-353.4/.5 runner is missing the verified builder candidate assets")

    with _s353_artifact_directory(Path(base_env["HOME"])) as artifacts:
        stable_packages = artifacts / "candidate-packages"
        shutil.copytree(source_packages, stable_packages)
        stable_index = artifacts / "release-index-test.json"
        # A temporary proxy supplies the sealed source URL while the test
        # index is derived. Its package overlay is loaded after the N+1 archives
        # are generated below, before either index is consumed.
        with NpmCandidateFaultProxy(registry) as proxy:
            _s353_test_index(workspace=workspace, candidate_root=candidate_root,
                             original_index=original_index, packages=stable_packages,
                             output=stable_index, sealer=sealer,
                             registry_url=proxy.base_url, env=base_env)
            update_packages = stable_index.parent / "update-packages"
            if not update_packages.is_dir():
                raise RuntimeError("S-353.4/.5 derived candidate omitted its N+1 Marketplace archives")
            for archive in update_packages.glob("*.tgz"):
                shutil.copy2(archive, stable_packages / archive.name)
            proxy._load_local_packages(stable_packages)
            update_index = _s353_update_index(stable_index=stable_index,
                                              packages=update_packages,
                                              registry_url=proxy.base_url)
            stable_data = json.loads(stable_index.read_text(encoding="utf-8"))
            update_data = json.loads(update_index.read_text(encoding="utf-8"))
            stable_version = stable_platform_version(stable_data)
            update_version = stable_platform_version(update_data)
            update_pins = [pin for pin in update_data.get("marketplaceDefaults", [])
                           if isinstance(pin, dict) and pin.get("platformVersion") == update_version]
            if not update_pins:
                raise RuntimeError("S-353.4/.5 update candidate has no exact Marketplace defaults")
            stable_by_id = {pin.get("id"): pin for pin in stable_data.get("marketplaceDefaults", [])
                            if isinstance(pin, dict) and pin.get("platformVersion") == stable_version}
            update_by_id = {pin.get("id"): pin for pin in update_pins if isinstance(pin.get("id"), str)}
            changed_defaults = [adapter_id for adapter_id, pin in update_by_id.items()
                                if adapter_id in stable_by_id
                                and (pin.get("package"), pin.get("version")) !=
                                (stable_by_id[adapter_id].get("package"), stable_by_id[adapter_id].get("version"))]
            if not changed_defaults:
                raise RuntimeError("S-353.4/.5 update candidate did not advance any sealed Marketplace default pin")
            target = next(pin for pin in update_pins if pin.get("id") in changed_defaults)
            target_package, target_version = target.get("package"), target.get("version")
            if not isinstance(target_package, str) or not isinstance(target_version, str):
                raise RuntimeError("S-353.4/.5 update default has no exact package identity")

            # S-353.4: install the stable candidate, then inject one exact
            # missing N+1 package while update applies. Verify every protected
            # active-state byte and the still-running host afterward.
            proxy.set_fault("pass", "", "")
            with _s353_attempt_root(artifacts, launcher=launcher,
                                    run_command=run_command, env=base_env) as failure_root:
                failure_env = dict(base_env)
                failure_env["NPM_CONFIG_REGISTRY"] = registry
                failure_env["npm_config_registry"] = registry
                gateway_path = gateway_registry_path(launcher, failure_env)
                install = run_command(
                    [launcher, "install", "--json", "--index", str(stable_index),
                     "--platform-root", str(failure_root), "--service-profile", "default",
                     "--scenario", "explore", "--components", "workflow", "--secret-env",
                     "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                     "--registry", registry, "--marketplace-npm-url", proxy.base_url],
                    env=failure_env, timeout=1200)
                if install.returncode != 0:
                    raise RuntimeError("S-353.4 failed to install its healthy baseline candidate")
                active_link = installed_path(failure_root, "currentLink")
                gateway_before = gateway_path.read_bytes() if gateway_path.is_file() else None
                receipt_path = installed_path(failure_root, "currentLink", ".kb/v2/receipt.json")
                provenance_path = installed_path(failure_root, "currentLink", ".kb/v2/installed-provenance.json")
                lock_path = active_platform_root(failure_root) / layout_value("versionStatePaths.kb_marketplace_lock")
                if not all(path.is_file() for path in (receipt_path, provenance_path, lock_path)):
                    raise RuntimeError("S-353.4 baseline omitted its receipt, provenance, or Marketplace lock")
                receipt_before = receipt_path.read_bytes()
                provenance_before = provenance_path.read_bytes()
                lock_before = lock_path.read_bytes()
                link_before = active_link.readlink()
                active_root_before = active_platform_root(failure_root)
                receipt_data = json.loads(receipt_before)
                assert_s353_marketplace_install_provenance(receipt_data)
                _s353_assert_lock_for_index(lock_before, receipt_data, stable_data)
                _s353_fixture_health(launcher=launcher, root=failure_root,
                                     env=failure_env, label="S-353.4 baseline")

                proxy.set_fault("missing", target_package, target_version)
                logs_before = {path: (path.stat().st_mtime_ns, path.stat().st_size)
                               for path in _s353_install_log_files(failure_root, failure_env)}
                calls_path = Path(failure_env.get("KB_JOURNEY_INVOCATIONS", "")) / "invocations/calls.jsonl"
                calls_before = len(jsonl.read_jsonl(calls_path)) if calls_path.is_file() else 0
                failed_update = run_command(
                    [launcher, "update", "--json", "--index", str(update_index),
                     "--platform-root", str(failure_root), "--registry", registry,
                     "--marketplace-npm-url", proxy.base_url],
                    env=failure_env, timeout=1200)
                try:
                    error = decode_ux_error_result(read_kb_create_cli_result("update", failed_update))
                except (ValueError, json.JSONDecodeError) as failure:
                    raise RuntimeError("S-353.4 missing default did not return a structured update error") from failure
                error_text = json.dumps(error, sort_keys=True)
                if (failed_update.returncode == 0 or error.get("code") != "KB_UPDATE_APPLY_FAILED"
                        or "KB_MARKETPLACE_INSTALL_FAILED" not in error_text
                        or f"{target_package}@{target_version}" not in error_text
                        or not re.search(r"404|not found|not-found|unresolved", error_text, re.I)):
                    raise RuntimeError(f"S-353.4 update failure did not identify its exact missing default: {error!r}")
                if ("missing", "metadata") not in proxy.hits:
                    raise RuntimeError("S-353.4 update did not reach the exact run-owned missing-package fault")
                if (receipt_path.read_bytes() != receipt_before
                        or provenance_path.read_bytes() != provenance_before
                        or lock_path.read_bytes() != lock_before or not active_link.is_symlink()
                        or active_link.readlink() != link_before
                        or active_platform_root(failure_root) != active_root_before):
                    raise RuntimeError("S-353.4 failed update changed active receipt, provenance, lock, or pointer")
                gateway_after = gateway_path.read_bytes() if gateway_path.is_file() else None
                if gateway_after != gateway_before:
                    raise RuntimeError("S-353.4 failed update changed Gateway registration")
                secret_values = {value for key, value in failure_env.items()
                                 if value and any(token in key.upper() for token in
                                                  ("PASSWORD", "TOKEN", "SECRET", "API_KEY"))}
                _s353_assert_no_secret_leak(completed=failed_update, error=error,
                                            root=failure_root, calls_path=calls_path,
                                            calls_before=calls_before, secrets=secret_values,
                                            label="S-353.4")
                for log_path in _s353_install_log_files(failure_root, failure_env):
                    current_stat = log_path.stat()
                    if not log_path.is_relative_to(failure_root) and logs_before.get(log_path) == (
                            current_stat.st_mtime_ns, current_stat.st_size):
                        continue
                    try:
                        log_text = log_path.read_text(encoding="utf-8", errors="replace")
                    except OSError as failure:
                        raise RuntimeError(f"S-353.4 could not inspect changed log {log_path.name}") from failure
                    if any(secret and secret in log_text for secret in secret_values):
                        raise RuntimeError("S-353.4 failed update log exposed a credential value")
                _s353_fixture_health(launcher=launcher, root=failure_root,
                                     env=failure_env, label="S-353.4 failed update")

            # S-353.5: on an independent clean root, apply the sealed N+1
            # candidate, record its snapshot ID, then restore exact baseline
            # default pins and runtime inventory before running Workflow again.
            proxy.set_fault("pass", "", "")
            with _s353_attempt_root(artifacts, launcher=launcher,
                                    run_command=run_command, env=base_env) as rollback_root:
                project = rollback_root.parent / "project"
                project.mkdir()
                rollback_env = dict(base_env)
                rollback_env["NPM_CONFIG_REGISTRY"] = registry
                rollback_env["npm_config_registry"] = registry
                rollback_env["KB_JOURNEY_PLATFORM_ROOT"] = str(rollback_root)
                install = run_command(
                    [launcher, "install", "--json", "--index", str(stable_index),
                     "--platform-root", str(rollback_root), "--project-root", str(project),
                     "--service-profile", "default", "--scenario", "explore",
                     "--components", "workflow", "--secret-env",
                     "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD",
                     "--registry", registry, "--marketplace-npm-url", proxy.base_url],
                    env=rollback_env, timeout=1200)
                if install.returncode != 0:
                    raise RuntimeError("S-353.5 failed to install its exact Workflow baseline")
                receipt_path = installed_path(rollback_root, "currentLink", ".kb/v2/receipt.json")
                active_link = installed_path(rollback_root, "currentLink")
                baseline_root = active_platform_root(rollback_root)
                baseline_receipt_bytes = receipt_path.read_bytes()
                baseline_receipt = json.loads(baseline_receipt_bytes)
                baseline_lock_path = baseline_root / layout_value("versionStatePaths.kb_marketplace_lock")
                baseline_lock = baseline_lock_path.read_bytes()
                baseline_entries = _s353_assert_lock_for_index(baseline_lock, baseline_receipt, stable_data)
                assert_s353_marketplace_install_provenance(baseline_receipt)
                _s353_assert_installed_runtime_graph(stable_data, baseline_receipt, rollback_root)
                baseline_inventory = _s353_receipt_runtime_inventory(baseline_receipt)
                if baseline_receipt.get("plan", {}).get("request", {}).get("components") != ["workflow"]:
                    raise RuntimeError("S-353.5 baseline did not select Workflow exactly")
                _s353_fixture_health(launcher=launcher, root=rollback_root,
                                     env=rollback_env, label="S-353.5 baseline")
                updated = _s353_json_command(
                    run_command,
                    [launcher, "update", "--json", "--index", str(update_index),
                     "--platform-root", str(rollback_root), "--registry", registry,
                     "--marketplace-npm-url", proxy.base_url],
                    "S-353.5 update to the sealed N+1 candidate", rollback_env)
                if updated.get("operation") != "update":
                    raise RuntimeError("S-353.5 candidate update returned the wrong operation result")
                snapshot_id = updated.get("snapshot", {}).get("id")
                if not isinstance(snapshot_id, str) or not snapshot_id:
                    raise RuntimeError("S-353.5 update omitted its exact rollback snapshot ID")
                outgoing_root = active_platform_root(rollback_root)
                outgoing_receipt_path = installed_path(rollback_root, "currentLink", ".kb/v2/receipt.json")
                outgoing_receipt = json.loads(outgoing_receipt_path.read_text(encoding="utf-8"))
                outgoing_version = outgoing_receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
                if outgoing_version != update_version:
                    raise RuntimeError("S-353.5 update did not activate its exact N+1 platform")
                outgoing_lock_path = outgoing_root / layout_value("versionStatePaths.kb_marketplace_lock")
                outgoing_lock = outgoing_lock_path.read_bytes()
                outgoing_entries = _s353_assert_lock_for_index(outgoing_lock, outgoing_receipt, update_data)
                _s353_assert_installed_runtime_graph(update_data, outgoing_receipt, rollback_root)
                if (set(outgoing_entries) != set(baseline_entries)
                        or {key: value.get("version") for key, value in outgoing_entries.items()}
                           != {key: value.get("version") for key, value in update_pins_by_id(update_data).items()}):
                    raise RuntimeError("S-353.5 outgoing Marketplace lock does not match the sealed N+1 defaults")
                rollback = _s353_json_command(
                    run_command,
                    [launcher, "rollback", "--json", "--yes", "--snapshot", snapshot_id,
                     "--platform-root", str(rollback_root), "--registry", registry],
                    "S-353.5 rollback the recorded snapshot", rollback_env)
                restored_root = active_platform_root(rollback_root)
                restored_receipt = json.loads(installed_path(
                    rollback_root, "currentLink", ".kb/v2/receipt.json").read_text(encoding="utf-8"))
                restored_lock_path = restored_root / layout_value("versionStatePaths.kb_marketplace_lock")
                restored_lock = restored_lock_path.read_bytes()
                restored_version = restored_receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
                _s353_assert_installed_runtime_graph(stable_data, restored_receipt, rollback_root)
                if (rollback.get("operation") != "rollback"
                        or restored_version != stable_version
                        or restored_lock != baseline_lock
                        or _s353_assert_lock_for_index(restored_lock, restored_receipt, stable_data) != baseline_entries
                        or _s353_receipt_runtime_inventory(restored_receipt) != baseline_inventory):
                    raise RuntimeError("S-353.5 rollback did not restore the exact sealed defaults/runtime inventory")
                _s353_fixture_health(launcher=launcher, root=rollback_root,
                                     env=rollback_env, label="S-353.5 rollback")
                _run_s353_default_workflow(launcher=launcher, root=rollback_root,
                                           project=project, env=rollback_env)


def update_pins_by_id(index: Mapping[str, object]) -> dict[str, Mapping[str, object]]:
    version = stable_platform_version(index)
    pins = index.get("marketplaceDefaults", [])
    return {str(pin.get("id")): pin for pin in pins if isinstance(pin, Mapping)
            and pin.get("platformVersion") == version and isinstance(pin.get("id"), str)}


def run_installer_case_steps(*, mode: str, launcher: str, stable_index: Path,
                             update_index: Path, jump_index: Path,
                             canary_index: Path, platform_root: Path,
                             secret_value: str, registry: str,
                             run_command: CommandRunner,
                             env: Mapping[str, str] | None = None) -> Journey:
    """Claim request, configuration, doctor-repair, and compatibility cases.

    Install roots used by the request-selection steps are children of the
    journey's already isolated HOME; callers must pass that HOME's paths.
    """
    journey = Journey(mode, f"installer-cases-{mode}")
    host_os = "darwin" if sys.platform == "darwin" else "linux" if sys.platform.startswith("linux") else "unsupported"
    host_arch = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine().lower(), platform.machine().lower())
    try:
        installed_root = active_platform_root(platform_root)
    except FileNotFoundError:
        journey.step("preflight installer case fixtures", "journey.orchestration",
                     lambda: f"no installed platform at {platform_root}")
        return journey
    installed_cli_entry = installed_root / "node_modules/@kb-labs/cli-bin/dist/bin.js"
    required_paths = [*installer_scenario_resources(host_os, host_arch), installed_cli_entry]
    catalog_root = required_paths[0]
    missing_resources = [str(path) for path in required_paths
                         if not (path.is_dir() if path == catalog_root else path.is_file())]
    if missing_resources:
        journey.step("preflight installer case fixtures", "journey.orchestration",
                     lambda: "missing installer journey resource(s): " + ", ".join(missing_resources))
        return journey

    if mode == "local":
        profile_journey = run_local_component_selection_prompt_step(
            launcher=launcher, stable_index=stable_index,
            platform_root=platform_root, selection=journey.selection_boundary, env=env)
        journey.steps.extend(profile_journey.steps)
        matrix_journey = run_installed_component_selection_matrix_step(
            launcher=launcher, stable_index=stable_index,
            platform_root=platform_root, selection=journey.selection_boundary, env=env,
            registry=registry)
        journey.steps.extend(matrix_journey.steps)
        machine_journey = run_machine_component_selection_step(
            launcher=launcher, stable_index=stable_index,
            platform_root=platform_root, selection=journey.selection_boundary, env=env,
            registry=registry)
        journey.steps.extend(machine_journey.steps)
        journey.step("install the selected Workflow profile and verify Marketplace defaults in default storage",
                     "platform.install",
                     lambda: run_s353_workflow_default_storage_step(
                         launcher=launcher, stable_index=stable_index, platform_root=platform_root,
                         registry=registry, run_command=run_command, env=env),
                     cases=["S-353.2"], runners=("service-local:explore",))
        journey.step("observe Marketplace bootstrap before host start and block OpenAI traffic through diagnostics and Workflow",
                     "platform.install",
                     lambda: run_s353_observed_install_step(
                         launcher=launcher, stable_index=stable_index, platform_root=platform_root,
                         registry=registry, run_command=run_command, env=env),
                     cases=["S-353.8"], runners=("service-local:explore",))
        journey.step("refuse missing and altered Marketplace defaults before activation",
                     "platform.install",
                     lambda: run_s353_marketplace_install_failures_step(
                         launcher=launcher, stable_index=stable_index, platform_root=platform_root,
                         registry=registry, run_command=run_command, secret_value=secret_value, env=env),
                     cases=["S-353.3"], runners=("service-local:explore",))
        journey.step("preserve the active install when an exact Marketplace update default is missing, then rollback a successful default-backed update",
                     "platform.install",
                     lambda: run_s353_marketplace_update_rollback_step(
                         launcher=launcher, stable_index=stable_index, platform_root=platform_root,
                         registry=registry, run_command=run_command, env=env),
                     cases=["S-353.4", "S-353.5"], runners=("service-local:explore",))
        journey.step("verify staged SQLite compatibility before install and rollback activation",
                     "platform.install",
                     lambda: run_s348_sqlite_runtime_policy_step(
                         launcher=launcher, stable_index=stable_index, update_index=update_index,
                         platform_root=platform_root, registry=registry, run_command=run_command, env=env),
                     cases=["S-348.8"], runners=("service-local:explore",))

    journey.step_guard = installer_primary_host_guard(platform_root, launcher, run_command)
    journey.step("compare installed candidate bytes with sealed provenance", "platform.install",
                 lambda: verify_installed_candidate_provenance(installed_root), cases=["PC-001.19"])
    def package_manager_failure_journey_step() -> str | None:
        fixture_index = None
        fixture_identity = None
        if env and env.get("KB_JOURNEY_NATIVE_ROOT"):
            fixture_index, fixture_identity = _native_source_aligned_test_index(
                original_index=_native_original_candidate_index(stable_index, env),
                registry_url=registry, env=env)
        return verify_package_manager_failure_diagnostic(
            launcher=launcher, stable_index=stable_index, platform_root=platform_root,
            registry=registry, run_command=run_command,
            fixture_index=fixture_index, fixture_identity=fixture_identity)

    journey.step("report package-manager stderr when exact-artifact apply fails", "platform.install",
                 package_manager_failure_journey_step,
                 cases=["PC-001.2"])
    journey.step("refuse candidate-derived package bytes that disagree with provenance", "platform.install",
                 lambda: run_candidate_provenance_mismatch_step(
                     launcher=launcher, candidate_index=stable_index, installed_root=installed_root,
                     registry=registry, run_command=run_command), cases=["PC-001.19"])

    fixture_dir = installer_case_fixture_root()
    root = str(platform_root)
    run_fixture_group(journey, "PC-001 port ownership", lambda: run_port_conflict_step(
        mode=mode, launcher=launcher, stable_index=stable_index,
        platform_root=platform_root, run_command=run_command))

    # PC-001.4 applies an explicit fresh fixture so the end-to-end installer
    # remains the single main journey install and can continue serving later cases.
    apply_root = platform_root.parent / "pc001-apply-root"
    apply_root.mkdir(parents=True, exist_ok=True)
    selected_plan: dict = {}

    def apply_and_check() -> None:
        with tempfile.TemporaryDirectory(prefix="pc001-apply-bin-", dir=apply_root.parent) as isolated_directory:
            launcher_directory = Path(isolated_directory)
            apply_launcher = isolated_apply_launcher(launcher, launcher_directory)
            apply_shim = launcher_directory / "kb"
            if apply_shim.exists() or apply_shim.is_symlink():
                raise RuntimeError(f"PC-001 apply launcher unexpectedly has an existing shim: {apply_shim}")
            selected_plan["serviceGraph"] = _json_command(
                run_command, [apply_launcher, "plan", "--json", "--index", str(stable_index),
                              "--platform-root", str(apply_root),
                              "--service-profile", "default", "--registry", registry,
                              "--marketplace-npm-url", registry, "--scenario", "commit"],
                "PC-001 selected profile plan").get("plan", {}).get("serviceGraph", {})
            result = _data(run_command([apply_launcher, "apply", "--json", "--index", str(stable_index),
                                       "--platform-root", str(apply_root),
                                       "--service-profile", "default", "--registry", registry,
                                       "--marketplace-npm-url", registry, "--scenario", "commit"]),
                          "PC-001 apply")
            if result.get("operation") != "apply" or not result.get("receipt") or not result.get("logPath"):
                raise RuntimeError("apply result omitted operation, receipt, or logPath")
            assert_apply_shim_owner(result, apply_root)
            assert_commit_marketplace_receipt(result["receipt"])
            assert_commit_fixture_marketplace_receipt(
                result["receipt"], candidate_commit_fixture_version(
                    Path((env or {}).get("KB_JOURNEY_WORKSPACE_ROOT", str(resource_root()))) / "e2e" / "packages"))
            status = _data(run_command([apply_launcher, "status", "--json", "--platform-root", str(apply_root)]),
                           "PC-001 apply status")
            host = status.get("host", {})
            if (status.get("installed") is not True or status.get("running") is not True
                    or status.get("reachable") is not True or host.get("state") != "running"):
                raise RuntimeError(f"successful apply did not leave a running, reachable host: {status}")
            removed = _data(run_command([apply_launcher, "uninstall", "--yes", "--json",
                                         "--platform-root", str(apply_root)]),
                            "PC-001 apply fixture cleanup")
            if removed.get("operation") != "uninstall":
                raise RuntimeError("PC-001 apply fixture cleanup did not uninstall its disposable platform")

    journey.step("apply the resolved default service profile", "platform.install", apply_and_check,
                 cases=["PC-001.4"])

    journey.step("plan and apply the declared Gateway topology from a request file",
                 "platform.install",
                 lambda: verify_request_file_gateway_input(
                     launcher=launcher, stable_index=stable_index, update_index=update_index,
                     registry=registry, run_command=run_command),
                 cases=["PC-001.20", "S-316.4"])

    def isolated_container_install() -> None:
        with tempfile.TemporaryDirectory(prefix="pc001-container-") as temporary:
            parent = Path(temporary)
            install_root = parent / "install"
            request_handle = tempfile.NamedTemporaryFile(prefix="s023-container-update-", suffix=".json")
            request_path = Path(request_handle.name)
            request_handle.close()
            try:
                result = _data(run_command(candidate_commit_install_args(
                                            launcher, stable_index, install_root, registry)),
                               "PC-001 install container")
                current = install_root / layout_value('currentLink')
                versions = install_root / layout_value('versionRoots.path')
                current_target = Path(current.readlink()) if current.is_symlink() else Path()
                if (result.get("operation") != "apply" or sorted(path.name for path in parent.iterdir()) != ["install"]
                        or not current.is_symlink() or current_target.is_absolute()):
                    raise RuntimeError("fresh install wrote outside its container or omitted the relative current link")
                verify_installed_candidate_provenance(current.resolve())
                resolved = current.resolve(strict=True)
                if resolved.parent != versions.resolve(strict=True) or not (resolved / ".kb/v2/receipt.json").is_file():
                    raise RuntimeError("current did not resolve to a complete version root inside the container")
                receipt = json.loads((active_platform_root(install_root) / ".kb/v2/receipt.json").read_text())
                original_version = receipt.get("plan", {}).get("serviceGraph", {}).get("platformVersion")
                for label, index in (("first", update_index), ("second", jump_index)):
                    index_payload = json.loads(index.read_text())
                    target = index_payload.get("channels", {}).get("stable")
                    if not target:
                        raise RuntimeError(f"{label} container update index has no stable platform release")
                    request = dict(receipt.get("plan", {}).get("request", {}))
                    platform_request = dict(request.get("platform", {}))
                    platform_request["version"] = target
                    platform_request.pop("channel", None)
                    request["platform"] = platform_request
                    request["sdk"] = {"version": target}
                    request_path.write_text(json.dumps(request) + "\n")
                    updated = _data(run_command([launcher, "update", "--json", "--index", str(index),
                                                 "--input", str(request_path), "--platform-root", str(install_root)]),
                                    f"S-023.17 {label} update")
                    pending = updated.get("pendingRestart")
                    if (updated.get("hostRestarted") is not False
                            or not isinstance(pending, dict) or pending.get("installedVersion") != target
                            or sorted(path.name for path in parent.iterdir()) != ["install"]):
                        raise RuntimeError(f"{label} update changed outside the install root or restarted the host")
                    receipt = json.loads((active_platform_root(install_root) / ".kb/v2/receipt.json").read_text())
                    status = _data(run_command([launcher, "status", "--platform-root", str(install_root), "--json"]),
                                   f"S-023.17 {label} status")
                    if (status.get("runningVersion") != original_version
                            or status.get("installedVersion") != target
                            or sorted(path.name for path in parent.iterdir()) != ["install"]):
                        raise RuntimeError(f"{label} update changed the running version or wrote outside the root")
                restarted = _data(run_command([launcher, "restart", "--platform-root", str(install_root), "--json"]),
                                  "S-023.17 restart after repeated updates")
                if (restarted.get("pendingRestart") is not None
                        or sorted(path.name for path in parent.iterdir()) != ["install"]):
                    raise RuntimeError("restart did not clear pendingRestart or changed the parent directory")
            finally:
                request_path.unlink(missing_ok=True)
                cleanup_installer_fixture_root(install_root, launcher, run_command)
            if list(parent.iterdir()):
                raise RuntimeError("uninstall left an installation-owned path outside or inside the temporary parent")

        with tempfile.TemporaryDirectory(prefix="pc001-interrupted-install-") as temporary:
            parent = Path(temporary)
            install_root = parent / "install"
            (install_root / layout_value('versionRoots.path') / ".stage-interrupted").mkdir(parents=True)
            (install_root / layout_value('ownershipRecord')).write_text(
                json.dumps({"schema": "kb.create.installation-owner/v1", "installationId": "a" * 32}) + "\n")
            retried = _data(run_command(candidate_commit_install_args(
                                         launcher, stable_index, install_root, registry)),
                            "PC-001 interrupted install retry")
            if (retried.get("operation") != "apply" or not (install_root / layout_value('currentLink')).is_symlink()
                    or (install_root / layout_value('versionRoots.path') / ".stage-interrupted").exists()
                    or sorted(path.name for path in parent.iterdir()) != ["install"]):
                raise RuntimeError("retry did not recover the owned interrupted install container")
            cleanup_installer_fixture_root(install_root, launcher, run_command)
            if list(parent.iterdir()):
                raise RuntimeError("interrupted install retry cleanup left owned paths behind")

        with tempfile.TemporaryDirectory(prefix="pc001-empty-install-root-") as temporary:
            parent = Path(temporary)
            install_root = parent / "install"
            install_root.mkdir()
            try:
                result = _data(run_command(candidate_commit_install_args(
                                            launcher, stable_index, install_root, registry)),
                               "PC-001 empty-root install")
                if (result.get("operation") != "apply" or not (install_root / layout_value('currentLink')).is_symlink()
                        or sorted(path.name for path in parent.iterdir()) != ["install"]):
                    raise RuntimeError("install into an empty target did not create only its versioned container")
            except Exception:
                cleanup_installer_fixture_root(install_root, launcher, run_command)
                raise
            else:
                cleanup_installer_fixture_root(install_root, launcher, run_command)
            if list(parent.iterdir()):
                raise RuntimeError("empty-root install cleanup left owned paths behind")

        with tempfile.TemporaryDirectory(prefix="pc001-interrupted-uninstall-") as temporary:
            parent = Path(temporary)
            install_root = parent / "install"
            (install_root / layout_value('versionRoots.path') / ".stage-interrupted").mkdir(parents=True)
            (install_root / layout_value('ownershipRecord')).write_text(
                json.dumps({"schema": "kb.create.installation-owner/v1", "installationId": "b" * 32}) + "\n")
            foreign = install_root / "foreign.txt"
            foreign.write_text("preserve me\n")
            removed = _data(run_command([launcher, "uninstall", "--yes", "--json", "--platform-root",
                                         str(install_root)]), "PC-001 interrupted install uninstall")
            if (removed.get("operation") != "uninstall" or foreign.read_text() != "preserve me\n"
                    or sorted(path.name for path in install_root.iterdir()) != ["foreign.txt"]):
                raise RuntimeError("uninstall did not remove interrupted owned entries and preserve foreign data")
        with tempfile.TemporaryDirectory(prefix="pc001-foreign-target-") as temporary:
            foreign_root = Path(temporary) / "foreign"
            foreign_root.mkdir()
            foreign_file = foreign_root / "keep.txt"
            foreign_file.write_text("user data\n")
            refused = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                   "--platform-root", str(foreign_root),
                                   "--service-profile", "default", "--scenario", "commit"])
            _, error = _diagnostic(refused, "PC-001 foreign target")
            if (error.get("code") != "KB_INSTALL_LAYOUT_UNSUPPORTED"
                    or "kb-create install --platform-root" not in error.get("hint", "")
                    or foreign_file.read_text() != "user data\n"):
                raise RuntimeError("fresh install did not refuse a foreign non-empty directory unchanged")

        with tempfile.TemporaryDirectory(prefix="pc001-damaged-target-") as temporary:
            damaged_root = Path(temporary) / "damaged"
            (damaged_root / layout_value('currentLink')).mkdir(parents=True)
            before = snapshot_tree(damaged_root)
            refused = run_command([launcher, "install", "--json", "--index", str(stable_index),
                                   "--platform-root", str(damaged_root),
                                   "--service-profile", "default", "--scenario", "commit"])
            _, error = _diagnostic(refused, "PC-001 damaged target")
            if (error.get("code") != "KB_INSTALL_LAYOUT_UNSUPPORTED"
                    or "kb-create install --platform-root" not in error.get("hint", "")
                    or snapshot_tree(damaged_root) != before):
                raise RuntimeError("install did not refuse the damaged current entry unchanged")

        with tempfile.TemporaryDirectory(prefix="s050-foreign-container-") as temporary:
            parent = Path(temporary)
            install_root = parent / "install"
            sibling = parent / "unrelated-sibling"
            sibling.mkdir()
            marker = sibling / "keep.txt"
            marker.write_text("sibling user data\n")
            _data(run_command([launcher, "apply", "--json", "--index", str(stable_index),
                               "--platform-root", str(install_root), "--service-profile", "default",
                               "--scenario", "commit"]), "S-050.8 install")
            foreign = install_root / "keep.txt"
            foreign.write_text("installation-root user data\n")
            removed = _data(run_command([launcher, "uninstall", "--json", "--yes",
                                         "--platform-root", str(install_root)]), "S-050.8 uninstall")
            if (foreign.read_text() != "installation-root user data\n"
                    or marker.read_text() != "sibling user data\n"
                    or removed.get("preservedEntries") != [str(foreign)]
                    or sorted(path.name for path in parent.iterdir()) != ["install", "unrelated-sibling"]):
                raise RuntimeError("uninstall did not preserve and name foreign entries byte-for-byte")
            foreign.unlink()
            install_root.rmdir()

    journey.step("install, update twice, restart, and uninstall inside a fresh container", "platform.update",
                 isolated_container_install, cases=["PC-001.17", "PC-001.18", "S-023.17", "S-050.8", "S-223.4"])

    def inspect_generated_config() -> None:
        config_path = active_platform_root(apply_root) / layout_value("generatedRuntimeConfig")
        if not config_path.is_file():
            raise RuntimeError("apply did not generate the runtime config")
        config = json.loads(_without_jsonc_comments(config_path.read_text()))
        if not isinstance(config, dict):
            raise RuntimeError("generated runtime config is not a JSON object")
        receipt = json.loads((active_platform_root(apply_root) / ".kb/v2/receipt.json").read_text())
        graph = receipt.get("plan", {}).get("serviceGraph", {})
        if (selected_plan["serviceGraph"].get("profile") != "default"
                or graph.get("profile") != "default"
                or not _service_ids_match(selected_plan["serviceGraph"], graph)):
            raise RuntimeError("receipt service declarations do not equal the selected profile plan")
        layout = json.loads(workspace_resource("tools", "kb-create", "v2", "contracts", "platform-layout.json").read_text())
        roots_contract = layout.get("versionRoots", {})
        version_dir = apply_root / roots_contract.get("path", layout_value('versionRoots.path'))
        if not apply_root.is_dir() or not (apply_root / layout_value('currentLink')).is_symlink() or not (version_dir / (apply_root / layout_value('currentLink')).resolve().name).is_dir():
            raise RuntimeError("fresh install did not create the install container, stable link, and contract-declared version root")
        doctor = _data(run_command([launcher, "doctor", "--json", "--platform-root", str(apply_root)]),
                       "PC-001 platform layout doctor")
        retained = doctor.get("retention", {})
        if retained.get("versionsDirectory") != str(version_dir):
            raise RuntimeError("doctor did not report the platform-layout version root directory")
        with tempfile.TemporaryDirectory(prefix="pc001-unversioned-") as temporary:
            legacy_root = Path(temporary) / "legacy-platform"
            shutil.copytree(active_platform_root(apply_root), legacy_root, symlinks=True)
            legacy_request = Path(temporary) / "request.json"
            legacy_receipt = legacy_root / ".kb/v2/receipt.json"
            request = json.loads(legacy_receipt.read_text())["plan"]["request"]
            request["platformRoot"] = str(legacy_root)
            legacy_request.write_text(json.dumps(request) + "\n")
            before = hashlib.sha256(legacy_receipt.read_bytes()).digest()
            refused = run_command([launcher, "update", "--json", "--index", str(stable_index),
                                   "--input", str(legacy_request)])
            error = decode_ux_error_result(read_kb_create_cli_result("update", refused))
            after = hashlib.sha256(legacy_receipt.read_bytes()).digest()
            if (refused.returncode == 0 or error.get("code") != "KB_INSTALL_LAYOUT_UNSUPPORTED"
                    or not diagnostic_hint_has_next_command(error) or before != after):
                raise RuntimeError("update did not reject the unversioned root with a reinstall command and preserved bytes")
            for operation, arguments in (
                ("restart", ["--platform-root", str(legacy_root), "--json"]),
                ("rollback", ["--platform-root", str(legacy_root), "--snapshot", "snapshot-from-copy", "--yes", "--json"]),
            ):
                refused = run_command([launcher, operation, *arguments])
                error = decode_ux_error_result(read_kb_create_cli_result(operation, refused))
                if (refused.returncode == 0 or error.get("code") != "KB_INSTALL_LAYOUT_UNSUPPORTED"
                        or not diagnostic_hint_has_next_command(error)
                        or hashlib.sha256(legacy_receipt.read_bytes()).digest() != before):
                    raise RuntimeError(f"{operation} did not refuse the unversioned root unchanged with a reinstall command")

    journey.step("inspect generated runtime config and service declarations", "platform.install",
                 inspect_generated_config, cases=["PC-001.5", "S-023.16", "S-223.3"],
                 requires=("step:apply the resolved default service profile",))

    run_fixture_group(journey, "analytics retention validation", lambda: run_analytics_invalid_retention_step(
        mode=mode, launcher=launcher, platform_root=apply_root, run_command=run_command))

    run_fixture_group(journey, "repeat plan", lambda: run_repeat_plan_readonly_step(
        mode=mode, launcher=launcher, stable_index=stable_index,
        platform_root=platform_root, run_command=run_command))

    def channel_plan(channel: str, index: Path, root_name: str) -> None:
        plan = _json_command(run_command, [launcher, "plan", "--json", "--index", str(index),
                                           "--platform-channel", channel, "--policy", "compatible",
                                           "--platform-root", str(platform_root.parent / root_name)],
                             f"{channel} plan").get("plan", {})
        artifacts = plan.get("artifacts", [])
        if (plan.get("platformChannel") != channel or not plan.get("serviceGraph", {}).get("platformVersion")
                or not artifacts or not all(item.get("sha256") for item in artifacts)):
            raise RuntimeError(f"{channel} plan did not resolve an exact version and immutable hashes")
        applied = _data(run_command([launcher, "apply", "--json", "--index", str(index),
                                     "--platform-channel", channel, "--policy", "compatible",
                                     "--platform-root", str(platform_root.parent / root_name)]),
                        f"{channel} apply")
        if not shim_owner_matches(applied, install_root=platform_root.parent / root_name,
                                  expected_owner=platform_root):
            raise RuntimeError(f"{channel} apply changed the live command owner: {applied.get('shim')}")
        status = _json_command(run_command, [launcher, "status", "--json", "--platform-root",
                                             str(platform_root.parent / root_name)], f"{channel} status")
        installation = status.get("installation", status)
        exact_version = plan["serviceGraph"]["platformVersion"]
        if (not applied.get("receipt") or installation.get("platformChannel") != channel
                or installation.get("platformVersion") != exact_version):
            raise RuntimeError(f"receipt-backed status did not confirm {channel} {exact_version}")
    def verify_stable_spellings() -> None:
        stable_root = platform_root.parent / "s181-stable-root"
        verify_stable_installation_spellings(
            launcher=launcher, index=stable_index, install_root=stable_root,
            shim_owner_root=platform_root, run_command=run_command)

    secret_root = platform_root.parent / "s181-secret-root"
    explicit_gateway_root = platform_root.parent / "pc001-explicit-gateway-root"
    gateway_command = isolated_gateway_registry_runner(
        primary_root=platform_root, env=env or {}, run_command=run_command)

    def secret_apply() -> None:
        if not secret_value:
            raise RuntimeError("isolated journey secret is unavailable for S-181.3")
        primary_receipt = json.loads((active_platform_root(platform_root) / ".kb/v2/receipt.json").read_text())
        primary_plan = primary_receipt.get("plan", {})
        answers = json.dumps({"access.mode": "secured", "admin.email": "journey-admin@example.test",
                              "admin.tenant": "journey"})
        plan_args = [launcher, "plan", "--json", "--index", str(stable_index),
                     "--platform-channel", "stable", "--platform-root", str(secret_root),
                     "--service-profile", "default", "--scenario", "custom", "--scenario-answers", answers]
        config = external_transport_config(primary_plan)
        with occupied_loopback_gateway_port(4100):
            preview = _data(gateway_command(plan_args), "secondary secure plan").get("plan", {})
            with private_json_file(config, secret_root.parent, ".pc001-config-") as config_path:
                planned = _data(gateway_command([*plan_args, "--config", str(config_path)]),
                                "configured secondary secure plan").get("plan", {})
                assert_pc001_blocked_gateway_plans(preview, planned)
                with secondary_install_request_file(planned, secret_root,
                                                    include_gateway_url=False) as request_path:
                    apply_result = gateway_command([launcher, "apply", "--json", "--index", str(stable_index),
                                                    "--input", str(request_path), "--config", str(config_path),
                                                    "--secret-env", "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD"])
        payload = _data(apply_result, "secret apply")
        if not shim_owner_matches(payload, install_root=secret_root, expected_owner=platform_root):
            raise RuntimeError(f"secret apply changed the live command owner: {payload.get('shim')}")
        secondary_receipt = json.loads((active_platform_root(secret_root) / ".kb/v2/receipt.json").read_text())
        if secondary_receipt.get("verification", {}).get("hostHealthUrl") != "http://127.0.0.1:4200/health":
            raise RuntimeError("secondary apply did not record its automatically allocated Gateway address")
        shim_path = Path(shutil.which(launcher) or launcher).absolute().parent / "kb"
        if not shim_path.is_symlink() or shim_path.readlink() != platform_root / layout_relative('currentLink', '.kb/v2/bin/kb'):
            raise RuntimeError("secondary apply moved the kb shim away from the primary platform root")
        cli = run_platform_cli(platform_root, ["--help"], run_command)
        if cli.returncode != 0:
            raise RuntimeError(f"the existing kb shim did not run the primary platform CLI: {cli.stdout[-500:]}")
        receipt_path = active_platform_root(secret_root) / ".kb/v2/receipt.json"
        serialized = apply_result.stdout + (receipt_path.read_text() if receipt_path.is_file() else "")
        if secret_value in serialized or "KB_JOURNEY_ADMIN_PASSWORD" in serialized:
            raise RuntimeError("secret apply serialized the secret value or environment-variable name")

    journey.step("apply a secret through an environment reference", "platform.install", secret_apply,
                 cases=["S-181.3", "PC-001.10"])

    refusal_roots = {
        "install": platform_root.parent / "s181-secret-input-install",
        "apply": platform_root.parent / "s181-secret-input-apply",
    }

    def reject_undeclared_secret_inputs() -> None:
        if not secret_value:
            raise RuntimeError("isolated journey secret is unavailable for S-181.6")
        variable = "KB_JOURNEY_ADMIN_PASSWORD"
        mapping = f"operator.unknownSecret={variable}"
        answers = json.dumps({"access.mode": "secured", "admin.email": "journey-admin@example.test",
                              "admin.tenant": "journey"})
        for root in refusal_roots.values():
            if root.exists():
                raise RuntimeError("S-181.6 expected an empty isolated install root")
        empty_before = {name: snapshot_tree(root) for name, root in refusal_roots.items()}
        active = active_platform_root(platform_root)
        installed_before = snapshot_tree(active)
        commands = (
            ("install", [launcher, "install", "--json", "--index", str(stable_index),
                          "--platform-channel", "stable", "--platform-root", str(refusal_roots["install"]),
                          "--scenario", "custom", "--scenario-answers", answers, "--secret-env", mapping]),
            ("apply", [launcher, "apply", "--json", "--index", str(stable_index),
                        "--platform-channel", "stable", "--platform-root", str(refusal_roots["apply"]),
                        "--scenario", "custom", "--scenario-answers", answers, "--secret-env", mapping]),
            ("update", [launcher, "update", "--json", "--index", str(update_index),
                         "--platform-channel", "stable", "--platform-root", str(platform_root),
                         "--secret-env", mapping]),
        )
        for operation, argv in commands:
            result = run_command(argv)
            envelope, error = _diagnostic(result, f"S-181.6 {operation} undeclared secret input")
            output = result.stdout + result.stderr
            if (result.returncode != 2 or envelope.get("ok") is not False
                    or error.get("code") != "KB_INSTALL_SECRET_INPUT_INVALID"
                    or "operator.unknownSecret" not in json.dumps(error)
                    or variable in output or secret_value in output):
                raise RuntimeError(f"S-181.6 {operation} did not refuse the undeclared secret input safely")
        if any(snapshot_tree(root) != empty_before[name] for name, root in refusal_roots.items()):
            raise RuntimeError("S-181.6 refusal wrote files under an empty install root")
        if snapshot_tree(active) != installed_before:
            raise RuntimeError("S-181.6 update refusal changed the installed receipt, config, or secret state")

    journey.step("refuse undeclared secret environment inputs before writing state", "platform.install",
                 reject_undeclared_secret_inputs, cases=["S-181.6"],
                 runners=("service-local:explore", "service-secured:explore"),
                 requires=("step:apply a secret through an environment reference",))

    run_fixture_group(journey, "gateway allocation", lambda: run_gateway_allocation_step(
        mode=mode, launcher=launcher, stable_index=stable_index,
        primary_root=platform_root, automatic_root=secret_root,
        explicit_root=explicit_gateway_root, run_command=gateway_command))

    def verify_primary_spellings() -> None:
        verify_primary_installation_spellings(
            launcher=launcher, index=stable_index, install_root=platform_root,
            run_command=run_command)

    journey.step("plan and update the primary install through all root spellings",
                 "platform.install", verify_primary_spellings, cases=["PC-001.10"])

    journey.step("plan, apply, and verify stable install", "platform.install",
                 lambda: channel_plan("stable", stable_index, "s181-stable-root"), cases=["S-181.1"])
    journey.step("check status, plan, and update stable install through all root spellings", "platform.install",
                 verify_stable_spellings, cases=["S-181.1"])
    journey.step("plan, apply, and verify canary install", "platform.install",
                 lambda: channel_plan("canary", canary_index, "s181-canary-root"), cases=["S-181.2"])

    run_fixture_group(journey, "stable-root layout contract refusal", lambda: run_stable_layout_contract_refusal_step(
        mode=mode, platform_root=platform_root, run_command=run_command))

    run_fixture_group(journey, "secondary root gateway isolation", lambda: run_secondary_root_gateway_isolation_step(
        mode=mode, launcher=launcher, primary_root=platform_root,
        secondary_root=secret_root, admin_password=secret_value, run_command=run_command))

    def repair_dangling_shim() -> None:
        shim_path = Path(shutil.which(launcher) or launcher).absolute().parent / "kb"
        _data(run_command([launcher, "doctor", "--fix", "--platform-root", str(secret_root), "--json"]),
              "doctor fix live non-owner")
        if not shim_path.is_symlink() or shim_path.readlink() != platform_root / layout_relative('currentLink', '.kb/v2/bin/kb'):
            raise RuntimeError("doctor --fix changed a shim owned by another live platform")
        dangling_root = platform_root.parent / "removed-shim-owner"
        existing_target = platform_root.parent / "arbitrary-kb-target"
        existing_target.write_text("user-owned target bytes")
        missing_target = platform_root.parent / "missing-kb-target"
        foreign_targets = (existing_target, missing_target, dangling_root / layout_relative('currentLink', '.kb/v2/bin/kb'))
        for target in foreign_targets:
            shim_path.unlink(missing_ok=True)
            shim_path.symlink_to(target)
            diagnosis = _data(run_command([launcher, "doctor", "--platform-root", str(platform_root), "--json"]),
                              f"doctor foreign shim {target}")
            human_diagnosis = run_command([launcher, "doctor", "--platform-root", str(platform_root)])
            assert_foreign_shim_diagnosis(diagnosis, human_diagnosis.stdout, shim_path, target, platform_root)
            if shim_path.readlink() != target:
                raise RuntimeError(f"doctor changed foreign shim target {target}")
        other_target = active_platform_root(secret_root) / ".kb/v2/bin/kb"
        shim_path.unlink()
        shim_path.symlink_to(other_target)
        other_diagnosis = _data(run_command([launcher, "doctor", "--platform-root", str(platform_root), "--json"]),
                                "doctor shim owned by another validated installation")
        other_human = run_command([launcher, "doctor", "--platform-root", str(platform_root)])
        assert_other_shim_diagnosis(other_diagnosis, other_human.stdout, shim_path, secret_root, platform_root)
        if shim_path.readlink() != other_target:
            raise RuntimeError("doctor changed the shim owned by another validated installation")

        shim_path.unlink()
        _data(run_command([launcher, "doctor", "--fix", "--platform-root", str(platform_root), "--json"]),
              "doctor fix absent shim after explicit removal")
        if shim_path.resolve() != (platform_root / layout_relative('currentLink', '.kb/v2/bin/kb')).resolve():
            raise RuntimeError("doctor --fix did not link the shim to its requested live platform root")

    journey.step("diagnose and repair a dangling managed kb command", "platform.install",
                 repair_dangling_shim, cases=["S-025.9"])

    def repair_gateway_index() -> None:
        registry_path = gateway_registry_path(launcher)
        root = explicit_gateway_root
        registry_before = registry_path.read_bytes()
        receipt_path = active_platform_root(root) / ".kb/v2/receipt.json"
        receipt_before = receipt_path.read_bytes()
        try:
            invalid_data = '{"schema":1,"roots":[]}'
            registry_path.write_text(invalid_data, encoding="utf-8")
            for operation in ("plan", "apply", "status", "doctor", "uninstall"):
                args = [launcher, operation, "--platform-root", str(root), "--json"]
                if operation in ("plan", "apply"):
                    args += ["--index", str(stable_index)]
                if operation == "uninstall":
                    args.append("--yes")
                result = run_command(args)
                payload = read_gateway_index_refusal(result, f"{operation} unusable Gateway index",
                                                     registry_path, root)
                if registry_path.read_text(encoding="utf-8") != invalid_data:
                    raise RuntimeError(f"{operation} changed the unsupported Gateway index")
                if not receipt_path.is_file() or receipt_path.read_bytes() != receipt_before:
                    raise RuntimeError(f"{operation} changed the installation before registry repair")

            hinted_commands = [shlex.split(command) for command in re.findall(r"`([^`]*)`", payload.get("hint", ""))]
            remove_argv = next((argv for argv in hinted_commands
                                if argv[:2] == ["rm", "--"] and argv[2:] == [str(registry_path)]), None)
            if remove_argv is None:
                raise RuntimeError("the diagnostic did not print the exact index removal command")
            removed = run_command(remove_argv)
            if removed.returncode != 0:
                raise RuntimeError(f"the hinted Gateway index removal command failed: {' '.join(remove_argv)}")
            repaired = _data(run_command([launcher, "doctor", "--fix", "--platform-root", str(root), "--json"]),
                             "doctor fix after removing the unusable Gateway index")
            rebuilt = json.loads(registry_path.read_text(encoding="utf-8"))
            receipt = json.loads(receipt_before)
            rows = [row for row in rebuilt.get("roots", [])
                    if row.get("installationId") == receipt.get("installationId")]
            if repaired.get("operation") != "doctor-fix" or rebuilt.get("schema") != 2 or len(rows) != 1:
                raise RuntimeError(f"doctor fix did not rebuild this root's schema-2 Gateway row: {rebuilt}")
        finally:
            registry_path.write_bytes(registry_before)

    journey.step("diagnose and rebuild an unusable Gateway address index", "platform.install",
                 repair_gateway_index, cases=["S-025.10"])

    def uninstall_non_owner() -> None:
        result = _data(run_command([launcher, "uninstall", "--platform-root", str(secret_root), "--yes", "--json"]),
                       "uninstall non-owning root")
        canonical_owner = str(platform_root.resolve())
        if result.get("shimAction") != "left" or result.get("shimOwner") != canonical_owner:
            raise RuntimeError(f"non-owner uninstall did not report the canonical shim owner: {result}")
        shim_path = Path(shutil.which(launcher) or launcher).absolute().parent / "kb"
        if not shim_path.is_symlink() or shim_path.readlink() != platform_root / layout_relative('currentLink', '.kb/v2/bin/kb'):
            raise RuntimeError("uninstall changed the live owner's kb shim")
        if not (active_platform_root(platform_root) / ".kb/v2/bin/kb").is_file():
            raise RuntimeError("uninstall removed the owning platform CLI")

    journey.step("uninstall a platform that does not own the kb command", "platform.install",
                 uninstall_non_owner, cases=["PC-001.11"])

    run_fixture_group(journey, "offline plan", lambda: run_offline_plan_step(
        mode=mode, launcher=launcher, stable_index=stable_index,
        platform_root=platform_root, run_command=run_command))
    run_fixture_group(journey, "offline generated-secret install", lambda: run_offline_generated_secret_install_step(
        mode=mode, launcher=launcher, stable_index=stable_index,
        platform_root=platform_root, run_command=run_command), cases=("S-181.7",))

    cleanup_generated_fixture_roots(
        (apply_root, platform_root.parent / "s181-stable-root",
         platform_root.parent / "s181-canary-root", secret_root,
         explicit_gateway_root, platform_root.parent / "pc001-explicit-gateway-project",
         platform_root.parent / "removed-shim-owner",
         platform_root.parent / "s181-offline-root",
         platform_root.parent / "s181-offline-generated-secret-root"),
        getattr(journey, "preserve_fixture_roots", set()))
    run_fixture_group(journey, "installer fixtures", lambda: run_installer_fixture_steps(
        mode=mode, launcher=launcher, platform_root=platform_root,
        stable_index=stable_index, run_command=run_command))
    return journey


def run_installer_fixture_steps(*, mode: str, launcher: str, platform_root: Path,
                                stable_index: Path, run_command: CommandRunner) -> Journey:
    """Exercise isolated doctor, compatibility, and project-install fixtures."""
    journey = Journey(mode, f"installer-fixtures-{mode}")
    fixture_dir = installer_case_fixture_root()
    host_os = "darwin" if sys.platform == "darwin" else "linux" if sys.platform.startswith("linux") else "unsupported"
    host_arch = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine().lower(), platform.machine().lower())
    if host_os == "unsupported":
        raise RuntimeError("installer compatibility fixtures support only Linux and macOS journey runners")
    matrix = fixture_dir / f"compatibility-matrix-{host_os}-{host_arch}.json"
    missing_binary = fixture_dir / f"missing-host-binary-{host_os}-{host_arch}.json"
    scratch = platform_root.parent / "installer-case-fixtures"
    scratch.mkdir(parents=True, exist_ok=True)

    def strict_matrix_and_range() -> None:
        strict = run_command([launcher, "plan", "--json", "--index", str(matrix),
                              "--platform-version", "3.2.0", "--sdk-version", "3.2.0",
                              "--policy", "strict", "--platform-root", str(scratch / "strict-sdk")])
        _, error = _diagnostic(strict, "strict SDK matrix plan")
        meta = error.get("details", {})
        if strict.returncode == 0 or error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or not isinstance(meta, dict):
            raise RuntimeError("strict SDK plan did not return KB_INSTALL_INCOMPATIBLE_COMPONENTS")
        if any(meta.get(key) != value for key, value in (("kind", "sdk"), ("id", "sdk"),
                                                          ("selectedVersion", "3.2.0"),
                                                          ("requiredRange", ">=3.0.0 <4.0.0"),
                                                          ("policy", "strict"))):
            raise RuntimeError(f"strict SDK error details are incomplete: {meta}")
        if error.get("hint") != "Use an exact platform/SDK pair from the release matrix or choose --policy compatible.":
            raise RuntimeError("strict SDK refusal omitted its exact correction hint")
        compatible = _data(run_command([launcher, "plan", "--json", "--index", str(matrix),
                                        "--platform-version", "3.2.0", "--sdk-version", "3.2.0",
                                        "--policy", "compatible", "--platform-root", str(scratch / "compatible-sdk")]),
                           "compatible SDK matrix plan")
        if compatible.get("plan", {}).get("serviceGraph", {}).get("platformVersion") != "3.2.0":
            raise RuntimeError("compatible policy did not resolve the indexed SDK in the declared range")

    journey.step("compare strict and compatible SDK matrix selection", "platform.install", strict_matrix_and_range, cases=["S-053.2"])

    def incompatible_adapter() -> None:
        result = run_command([launcher, "plan", "--json", "--index", str(matrix),
                              "--platform-version", "3.2.0", "--sdk-version", "3.0.0",
                              "--adapters", "fixture-adapter@1.0.0", "--policy", "compatible",
                              "--platform-root", str(scratch / "adapter-range")])
        _, error = _diagnostic(result, "adapter range plan")
        meta = error.get("details", {})
        if result.returncode == 0 or error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or not isinstance(meta, dict):
            raise RuntimeError("out-of-range adapter plan did not return KB_INSTALL_INCOMPATIBLE_COMPONENTS")
        if (meta.get("kind") != "adapter" or meta.get("id") != "fixture-adapter"
                or meta.get("selectedVersion") != "3.2.0" or meta.get("requiredRange") != "<3.2.0"):
            raise RuntimeError(f"adapter range refusal omitted its component details: {meta}")
        if error.get("hint") != "Choose compatible versions or pass an explicit supported provider.":
            raise RuntimeError("adapter range refusal omitted its correction hint")
        if (scratch / "adapter-range").exists():
            raise RuntimeError("adapter range refusal changed the isolated install root")

    journey.step("refuse an adapter outside its platform range", "platform.install", incompatible_adapter, cases=["S-053.4"])

    def installed_component_update(kind: str, component: str, claim: str) -> None:
        root = scratch / f"{claim.replace('.', '-')}-root"
        with _installed_fixture(root, launcher=launcher, index=stable_index, run_command=run_command,
                                label=f"installed {kind} update fixture",
                                selection=("--plugins" if kind == "plugin" else "--adapters",
                                           f"{component}@1.0.0")) as receipt_path:
            def exclude_installed_component(current: bytes) -> bytes:
                receipt = json.loads(current)
                installed = next((item for item in receipt.get("plan", {}).get("artifacts", [])
                                  if item.get("kind") == kind and item.get("id") == component), None)
                if not isinstance(installed, dict):
                    raise RuntimeError(f"product install did not install {kind} {component}; refusing to fabricate its receipt")
                installed["platformRange"] = "<3.2.0"
                return (json.dumps(receipt, indent=2) + "\n").encode()

            receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
            inject_existing_fault(root, "currentLink", exclude_installed_component, ".kb/v2/receipt.json")
            before_receipt = receipt_path.read_bytes()
            before_files = {str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*") if path.is_file()}
            before_directories = {str(path.relative_to(root)) for path in root.rglob("*") if path.is_dir()}
            result = run_command([launcher, "update", "--json", "--index", str(matrix),
                                  "--platform-version", "3.2.0", "--sdk-version", "3.0.0",
                                  "--policy", "compatible", "--platform-root", str(root)])
            _, error = _diagnostic(result, "installed component update")
            meta = error.get("details", {})
            expected_code = "KB_UPDATE_INCOMPATIBLE"
            expected_hint = catalogued_error_hint(
                "KB_UPDATE_INCOMPATIBLE", kind=kind, id=component,
                selectedVersion="3.2.0", requiredRange="<3.2.0",
            )
            after_files = {str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*") if path.is_file()}
            after_directories = {str(path.relative_to(root)) for path in root.rglob("*") if path.is_dir()}
            if result.returncode == 0 or error.get("code") != expected_code or not isinstance(meta, dict):
                raise RuntimeError(f"incompatible installed {kind} update did not return {expected_code}: {error}")
            if (meta.get("kind") != kind or meta.get("id") != component or meta.get("selectedVersion") != "3.2.0"
                    or meta.get("requiredRange") != "<3.2.0" or error.get("hint") != expected_hint):
                raise RuntimeError(f"installed {kind} refusal omitted its range or correction details: {error}")
            if (receipt_path.read_bytes() != before_receipt or before_files != after_files
                    or before_directories != after_directories):
                raise RuntimeError(f"incompatible {kind} update mutated the active receipt or install root")

    journey.step("refuse update beyond an installed plugin range", "platform.update", lambda: installed_component_update("plugin", "fixture-compat", "S-053.3"), cases=["S-053.3"])

    def sdk_and_binary_ranges() -> None:
        sdk_result = run_command([launcher, "plan", "--json", "--index", str(matrix),
                                  "--platform-version", "3.2.0", "--sdk-version", "4.0.0",
                                  "--policy", "compatible", "--platform-root", str(scratch / "sdk-outside-range")])
        _, sdk_error = _diagnostic(sdk_result, "out-of-range SDK plan")
        sdk_meta = sdk_error.get("details", {})
        if sdk_result.returncode == 0 or sdk_error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or not isinstance(sdk_meta, dict):
            raise RuntimeError("out-of-range SDK plan did not fail with the typed incompatibility")
        if (sdk_meta.get("kind") != "sdk" or sdk_meta.get("id") != "sdk"
                or sdk_meta.get("selectedVersion") != "4.0.0"
                or sdk_meta.get("requiredRange") != ">=3.0.0 <4.0.0"):
            raise RuntimeError(f"out-of-range SDK refusal omitted component, version, or range: {sdk_meta}")
        if not sdk_error.get("hint"):
            raise RuntimeError("out-of-range SDK refusal omitted its correction hint")
        binary_result = run_command([launcher, "plan", "--json", "--index", str(missing_binary),
                                     "--platform-version", "3.2.0", "--sdk-version", "3.0.0",
                                     "--policy", "compatible", "--platform-root", str(scratch / "missing-binary")])
        _, binary_error = _diagnostic(binary_result, "missing binary plan")
        binary_meta = binary_error.get("details", {})
        if binary_result.returncode == 0 or binary_error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or not isinstance(binary_meta, dict):
            raise RuntimeError("missing host binary plan did not fail with the typed incompatibility")
        if (binary_meta.get("kind") != "binary"
                or binary_meta.get("id") != "kb-create"
                or binary_meta.get("target") != f"{host_os}/{host_arch}"
                or not binary_error.get("hint")):
            raise RuntimeError(f"missing binary error omitted its binary identity, target, or hint: {binary_error}")

    journey.step("refuse an SDK outside range and a release missing the host binary", "platform.install", sdk_and_binary_ranges, cases=["S-053.5"])

    journey.step("refuse update beyond an installed adapter range", "platform.update", lambda: installed_component_update("adapter", "fixture-adapter", "S-053.6"), cases=["S-053.6"])

    def missing_host_binary_before_mutation() -> None:
        target = scratch / "missing-host-root"
        before_exists = target.exists()
        before = {str(path.relative_to(target)): path.read_bytes() for path in target.rglob("*") if path.is_file()} if target.exists() else {}
        before_directories = {str(path.relative_to(target)) for path in target.rglob("*") if path.is_dir()} if target.exists() else set()
        result = run_command([launcher, "plan", "--json", "--index", str(missing_binary),
                              "--platform-version", "3.2.0", "--sdk-version", "3.0.0",
                              "--policy", "compatible", "--platform-root", str(target)])
        _, error = _diagnostic(result, "missing host binary plan")
        meta = error.get("details", {})
        after = {str(path.relative_to(target)): path.read_bytes() for path in target.rglob("*") if path.is_file()} if target.exists() else {}
        after_directories = {str(path.relative_to(target)) for path in target.rglob("*") if path.is_dir()} if target.exists() else set()
        after_exists = target.exists()
        if result.returncode == 0 or error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or not isinstance(meta, dict):
            raise RuntimeError("missing host binary did not refuse planning with the typed incompatibility")
        if (meta.get("kind") != "binary"
                or meta.get("id") != "kb-create"
                or meta.get("target") != f"{host_os}/{host_arch}"
                or not error.get("hint")):
            raise RuntimeError("missing binary refusal omitted its kind/id, target, or correction hint")
        if before != after or before_directories != after_directories or before_exists != after_exists:
            raise RuntimeError("missing binary refusal changed the isolated install root")

    journey.step("refuse planning without the runner binary", "platform.install", missing_host_binary_before_mutation, cases=["S-053.7"])

    def incompatible_plugin_sdk_range() -> None:
        for label, platform_selection in (("explicit-version", ["--platform-version", "3.2.0"]),
                                          ("channel", ["--platform-channel", "stable"])):
            target = scratch / f"plugin-sdk-range-{label}"
            result = run_command([launcher, "plan", "--json", "--index", str(matrix),
                                  *platform_selection,
                                  "--plugins", "fixture-sdk-incompat@1.0.0", "--policy", "compatible",
                                  "--platform-root", str(target)])
            _, error = _diagnostic(result, f"plugin sdk-range plan selected by {label}")
            meta = error.get("details", {})
            if result.returncode == 0 or error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or not isinstance(meta, dict):
                raise RuntimeError(f"incompatible plugin SDK range did not refuse planning with the typed incompatibility: {error}")
            if (meta.get("kind") != "plugin" or meta.get("id") != "fixture-sdk-incompat"
                    or meta.get("selectedVersion") != "3.0.0" or meta.get("requiredRange") != "<3.0.0"):
                raise RuntimeError(f"plugin SDK range refusal omitted its component details: {meta}")
            if error.get("hint") != "Choose compatible versions or pass an explicit supported provider.":
                raise RuntimeError("plugin SDK range refusal omitted its correction hint")
            if target.exists():
                raise RuntimeError("plugin SDK range refusal changed the isolated install root")

    journey.step("refuse a plugin outside its channel-selected SDK range", "platform.install", incompatible_plugin_sdk_range, cases=["S-053.8"])

    def incompatible_plugin_request() -> None:
        result = run_command([launcher, "plan", "--json", "--index", str(matrix),
                              "--platform-version", "3.2.0", "--sdk-version", "3.0.0",
                              "--plugins", "fixture-plugin@1.0.0", "--policy", "strict",
                              "--platform-root", str(scratch / "plugin-request")])
        _, error = _diagnostic(result, "incompatible plugin request")
        if result.returncode == 0 or error.get("code") != "KB_INSTALL_INCOMPATIBLE_COMPONENTS" or "fixture-plugin" not in str(error):
            raise RuntimeError(f"strict incompatible plugin request was not refused: {error}")
        if not error.get("hint"):
            raise RuntimeError("strict incompatible plugin request omitted its correction hint")

    journey.step("refuse a strict incompatible plugin request before mutation", "platform.install", incompatible_plugin_request, cases=["S-181.5"])

    def doctor_finding(*, secret: bool = False) -> None:
        root = scratch / ("s025-secret" if secret else "s025-required")
        requirement = {"id": "fixture.required", "path": "/fixture/required", "required": True,
                       "secret": secret, "hint": "provide the fixture value"}
        with _installed_fixture(root, launcher=launcher, index=stable_index, run_command=run_command,
                                label="doctor required-input fixture") as receipt_path:
            _add_installed_manifest_requirement(root, requirement)
            result = run_command([launcher, "doctor", "--platform-root", str(root), "--json"])
            envelope, payload = _payload(result, "doctor required-input fixture")
            findings = payload.get("findings", [])
            finding = next((item for item in findings if isinstance(item, dict) and item.get("path") == "/fixture/required"), None)
            if (result.returncode != 0 or envelope.get("ok") is not True or payload.get("operation") != "doctor"
                    or payload.get("status") != "unhealthy" or not isinstance(finding, dict)):
                raise RuntimeError("doctor did not return an unhealthy report for the manifest-declared required input")
            if not finding.get("component") or not finding.get("code") or not finding.get("hint"):
                raise RuntimeError(f"doctor finding omitted component, code, or hint: {finding}")
            if not isinstance(payload.get("installation"), dict):
                raise RuntimeError("doctor unhealthy result omitted its structured installation report")
            if secret:
                if _fixture_contains_secret_material(root) or any(
                        value in result.stdout for value in ("fixture-secret-value", "fixture.required=value")):
                    raise RuntimeError("doctor output or isolated files serialized secret material or its value assignment")

    journey.step("diagnose a missing required non-secret config value", "platform.install", lambda: doctor_finding(), cases=["S-025.1"])
    journey.step("diagnose missing secret input without exposing a value", "platform.install", lambda: doctor_finding(secret=True), cases=["S-025.2"])

    def doctor_hostspec_invalid() -> None:
        root = scratch / "s025-hostspec-invalid"
        with _installed_fixture(root, launcher=launcher, index=stable_index, run_command=run_command,
                                label="doctor host-spec fixture") as receipt_path:
            def clear_installed_host_command(current: bytes) -> bytes:
                active = json.loads(current)
                active["plan"]["host"]["command"] = ""
                return (json.dumps(active, indent=2) + "\n").encode()

            receipt_path = installed_path(root, "currentLink", ".kb/v2/receipt.json")
            inject_existing_fault(root, "currentLink", clear_installed_host_command, ".kb/v2/receipt.json")
            result = run_command([launcher, "doctor", "--platform-root", str(root), "--json"])
            envelope, payload = _payload(result, "doctor host-spec mismatch")
            installation = payload.get("installation", {})
            checks = installation.get("checks", []) if isinstance(installation, dict) else []
            failed = [item for item in checks if isinstance(item, dict) and item.get("id") == "host-spec" and item.get("ok") is False]
            if (result.returncode != 0 or envelope.get("ok") is not True
                    or payload.get("operation") != "doctor" or payload.get("status") != "unhealthy"
                    or not failed or failed[0].get("code") != "KB_HOST_SPEC_INVALID"
                    or "command is required" not in str(failed[0].get("detail", ""))
                    or "kb-create apply --platform-root" not in str(failed[0].get("hint", ""))):
                raise RuntimeError("doctor did not report the invalid receipt host specification as an unhealthy diagnosis")

    journey.step("diagnose an invalid host specification from the active receipt", "platform.install", doctor_hostspec_invalid, cases=["S-025.3"])

    def doctor_safe_default() -> None:
        root = scratch / "s025-safe-default"
        requirement = {"id": "fixture.default", "path": "/fixture/default", "required": True,
                       "default": "\"manifest-safe-value\"", "hint": "safe default"}
        with _installed_fixture(root, launcher=launcher, index=stable_index, run_command=run_command,
                                label="doctor safe-default fixture") as receipt_path:
            _add_installed_manifest_requirement(root, requirement)
            result = run_command([launcher, "doctor", "--fix", "--platform-root", str(root), "--json"])
            payload = _data(result, "doctor safe-default repair")
            config = active_path(root, "generatedRuntimeConfig").read_text()
            if payload.get("operation") != "doctor-fix" or not payload.get("snapshot", {}).get("id") or "hostRestarted" not in payload:
                raise RuntimeError("doctor --fix omitted operation, snapshot, or host restart result")
            if "manifest-safe-value" not in config:
                raise RuntimeError("doctor --fix did not write the manifest-declared safe default")

    journey.step("apply only a manifest-declared safe default", "platform.install", doctor_safe_default, cases=["S-025.4"])

    def doctor_required_input_after_projection_repair() -> None:
        root = scratch / "s025-required-after-fix"
        requirement = {"id": "fixture.secret", "path": "/fixture/secret", "required": True,
                       "secret": True, "hint": "supply the secret separately"}
        with _installed_fixture(root, launcher=launcher, index=stable_index, run_command=run_command,
                                label="doctor missing-projection fixture") as receipt_path:
            _add_installed_manifest_requirement(root, requirement)
            inject_existing_fault(
                root, "currentLink", lambda _current: None,
                layout_value("generatedRuntimeConfig"))
            result = run_command([launcher, "doctor", "--fix", "--platform-root", str(root), "--json"])
            envelope, payload = _payload(result, "doctor fix unresolved input")
            repair = payload.get("repair", {})
            required = repair.get("requiredInput", []) if isinstance(repair, dict) else []
            if result.returncode != 0 or envelope.get("ok") is not True or not required:
                raise RuntimeError("doctor --fix did not preserve unresolved requiredInput in its result")
            if not any(item.get("path") == "/fixture/secret" for item in required if isinstance(item, dict)):
                raise RuntimeError(f"doctor --fix returned the wrong required-input finding: {required}")
            if payload.get("hostRestarted") is not False:
                raise RuntimeError("doctor --fix restarted the host while required input remains unresolved")
            host_status = _data(run_command([launcher, "status", "--platform-root", str(root), "--json"]),
                                "status after unresolved-input doctor repair")
            if host_status.get("host", {}).get("state") != "stopped":
                raise RuntimeError("doctor --fix did not keep the host stopped while required input remains unresolved")
            if "fixture-secret-value" in result.stdout:
                raise RuntimeError("doctor --fix serialized a secret value")

    journey.step("preserve unresolved user input in doctor-fix JSON", "platform.install", doctor_required_input_after_projection_repair, cases=["S-025.5"])

    def doctor_failure_dossier() -> None:
        root = scratch / "s025-failure"
        with _installed_fixture(root, launcher=launcher, index=stable_index, run_command=run_command,
                                label="doctor recovery-failure fixture"):
            result = run_command([launcher, "rollback", "--platform-root", str(root), "--snapshot",
                                  "fixture-missing-snapshot", "--yes", "--json"])
            envelope, error = _diagnostic(result, "rollback recovery failure")
            if result.returncode == 0 or envelope.get("ok") is not False:
                raise RuntimeError("rollback unexpectedly accepted a missing recovery snapshot")
            if not all(error.get(key) for key in ("code", "stage", "message", "hint")):
                raise RuntimeError(f"recovery error omitted structured diagnostics: {error}")
            details = error.get("details", {})
            if not details.get("logPath") or not details.get("diagnosticPath"):
                raise RuntimeError("recovery error omitted its log or diagnostic dossier path")
            dossier = Path(details["diagnosticPath"]).read_text()
            if "fixture-secret-value" in dossier:
                raise RuntimeError("diagnostic dossier serialized a secret value")

    journey.step("inspect structured recovery failure diagnostics", "platform.recovery", doctor_failure_dossier, cases=["S-025.6"])

    def install_with_project() -> None:
        root, project = scratch / "s187-with-project", scratch / "s187-project"
        project.mkdir(parents=True, exist_ok=True)
        before = set(project.iterdir())
        try:
            result = run_command([launcher, "install", "--index", str(stable_index),
                                  "--platform-root", str(root), "--project-root", str(project)])
            canonical = str(project.resolve())
            if (result.returncode != 0 or "Verification: platform installed at" not in result.stdout
                    or canonical not in result.stdout or not (active_platform_root(root) / ".kb/v2/receipt.json").is_file()):
                raise RuntimeError("non-interactive install did not verify and register the canonical project path")
            if set(project.iterdir()) != before:
                raise RuntimeError("project registration wrote KB Labs files into the project repository")
        finally:
            cleanup_installer_fixture_root(root, launcher, run_command)

    journey.step("install non-interactively and register a project", "platform.install", install_with_project, cases=["S-187.4"])

    def install_without_project() -> None:
        root = scratch / "s187-no-project"
        try:
            result = run_command([launcher, "install", "--index", str(stable_index), "--platform-root", str(root)])
            if result.returncode != 0 or not _hint_has_argv(result.stdout, kb_command([ "project", "add", "<path>"])):
                raise RuntimeError("install without a project omitted the exact `kb project add <path>` next step")
            receipt = json.loads((active_platform_root(root) / ".kb/v2/receipt.json").read_text())
            if receipt.get("project") or receipt.get("projects"):
                raise RuntimeError("install without a project unexpectedly registered one")
        finally:
            cleanup_installer_fixture_root(root, launcher, run_command)

    journey.step("install without a project and print its registration command", "platform.install", install_without_project, cases=["S-187.5"])

    json_install_journey = run_json_install_project_step(
        mode=mode, launcher=launcher, stable_index=stable_index,
        platform_root=scratch / "s187-json-with-project",
        project_root=scratch / "s187-json-project", run_command=run_command)
    journey.steps.extend(json_install_journey.steps)

    shutil.rmtree(scratch, ignore_errors=True)
    return journey


def run_doctor_root_isolation_step(*, mode: str, launcher: str, stable_index: Path,
                                   platform_root: Path, run_command: CommandRunner,
                                   marketplace_npm_url: str) -> Journey:
    """Prove the per-user launcher never controls a different platform root."""
    journey = Journey(mode, f"doctor-root-isolation-{mode}")
    root = platform_root.parent / "installer-case-fixtures" / "s025-root-isolation"
    main_receipt = json.loads((platform_root / layout_relative('currentLink', '.kb/v2/receipt.json')).read_text())
    main_receipt_id = main_receipt.get("id")

    def repair_fixture_without_stopping_main() -> None:
        requirement = {"id": "fixture.default", "path": "/fixture/default", "required": True,
                       "default": "\"manifest-safe-value\"", "hint": "safe default"}
        lifecycle = InstallerHostLifecycle(launcher, run_command)
        with lifecycle.preserve([platform_root]) as initial:
            if not initial[platform_root]:
                lifecycle.set_running(platform_root, True)
            action_error: Exception | None = None
            try:
                isolated_gateway = unused_loopback_gateway_url()
                _seed_installed_fixture(root, launcher=launcher, index=stable_index,
                                         run_command=run_command, label="isolated-root doctor fixture",
                                         gateway_url=isolated_gateway,
                                         marketplace_npm_url=marketplace_npm_url)
                _add_installed_manifest_requirement(root, requirement)
                stop_installer_fixture_host(root, launcher, run_command)
                result = run_command([launcher, "doctor", "--fix", "--platform-root", str(root), "--json"])
                payload = _data(result, "isolated-root doctor repair")
                if payload.get("hostRestarted") is not False:
                    raise RuntimeError("doctor --fix treated another platform root's host as the fixture host")
                fixture_status = _data(run_command([launcher, "status", "--platform-root", str(root), "--json"]),
                                       "isolated platform status")
                if fixture_status.get("host", {}).get("state") != "stopped":
                    raise RuntimeError("status for platform B did not report its stopped host")
                main_status = _data(run_command([launcher, "status", "--platform-root", str(platform_root), "--json"]),
                                    "main platform status after isolated-root repair")
                if main_status.get("host", {}).get("state") != "running":
                    raise RuntimeError("repairing an isolated root stopped or replaced the main platform host")
                for spelling in (platform_root, platform_root / layout_value('currentLink'), (platform_root / layout_value('currentLink')).resolve()):
                    spelling_status = _data(run_command([launcher, "status", "--platform-root", str(spelling), "--json"]),
                                            f"main platform status through {spelling}")
                    if (spelling_status.get("host", {}).get("state") != "running"
                            or spelling_status.get("installation", {}).get("receiptId") != main_receipt_id):
                        raise RuntimeError(f"status through {spelling} did not identify platform A's original running host")
            except Exception as error:
                action_error = error
            try:
                cleanup_installer_fixture_root(root, launcher, run_command)
            except Exception as cleanup_error:
                if action_error is not None:
                    raise RuntimeError(f"{action_error}; fixture cleanup failed: {cleanup_error}") from action_error
                raise
            if action_error is not None:
                raise action_error

    journey.step("repair an isolated root without stopping the running platform", "platform.install",
                 repair_fixture_without_stopping_main, cases=["S-025.7"])

    def refuse_start_for_other_root() -> None:
        try:
            cleanup_installer_fixture_root(root, launcher, run_command)
            if root.exists():
                raise RuntimeError("cross-root Gateway apply requires platform B to be absent")
            gateway_health = main_receipt.get("verification", {}).get("hostHealthUrl", "")
            gateway = urlsplit(gateway_health)
            if not gateway.scheme or not gateway.netloc:
                raise RuntimeError("platform A's active receipt omitted its Gateway health URL")
            main_gateway_url = f"{gateway.scheme}://{gateway.netloc}"
            lifecycle = InstallerHostLifecycle(launcher, run_command)
            with lifecycle.preserve([platform_root]) as initial:
                if not initial[platform_root]:
                    lifecycle.set_running(platform_root, True)
                result = run_command([launcher, "apply", "--json", "--index", str(stable_index),
                                      "--platform-root", str(root), "--gateway-url", main_gateway_url,
                                      "--service-profile", "default", "--scenario", "commit",
                                      "--marketplace-npm-url", marketplace_npm_url])
                envelope, error = _diagnostic(result, "cross-root Gateway apply")
                details = error.get("meta", error.get("details", {}))
                next_command = details.get("nextCommand", "") if isinstance(details, dict) else ""
                stop_argv = shlex.split(next_command) if isinstance(next_command, str) else []
                expected_stop = ["kb-create", "stop", "--platform-root", str(platform_root.resolve())]
                if (result.returncode == 0 or envelope.get("ok") is not False
                        or error.get("code") != "KB_HOST_ALREADY_RUNNING"
                        or str(platform_root.resolve()) not in error.get("message", "")
                        or not isinstance(details, dict) or not details.get("pid")
                        or details.get("platformRoot") != str(platform_root.resolve())
                        or not next_command or next_command not in error.get("hint", "")
                        or stop_argv != expected_stop):
                    raise RuntimeError(f"cross-root apply did not identify the active Gateway owner and runnable stop command: {error}")
                if root.exists():
                    raise RuntimeError("conflicting cross-root apply modified platform B before reporting its owner")
                stopped = run_command([launcher, *stop_argv[1:], "--json"])
                _data(stopped, "execute printed cross-root stop command")
                main_status = _data(run_command([launcher, "status", "--platform-root", str(platform_root), "--json"]),
                                    "main status after suggested stop command")
                if main_status.get("host", {}).get("state") != "stopped":
                    raise RuntimeError("executing the printed stop command did not stop platform A")
        finally:
            action_error = sys.exc_info()[1]
            try:
                cleanup_installer_fixture_root(root, launcher, run_command)
            except Exception as cleanup_error:
                if action_error is not None:
                    raise RuntimeError(f"{action_error}; fixture cleanup failed: {cleanup_error}") from action_error
                raise

    journey.step("refuse to start a second platform while the user's host is running", "platform.install",
                 refuse_start_for_other_root, cases=["S-025.8"])
    return journey
