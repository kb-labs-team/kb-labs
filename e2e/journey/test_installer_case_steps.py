from __future__ import annotations

import ast
import base64
import contextlib
import fnmatch
import hashlib
import io
import subprocess
import socket
import shlex
import tempfile
import tarfile
import unittest
import json
import os
import re
import shutil
import socket
from contextlib import nullcontext
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit
from unittest.mock import patch

import jsonl
import installer_case_steps
import journey_resources
from journey_selection import read_journey_selection
from test_catalog_exit_status import catalogued_exit
from installer_case_steps import (_add_installed_manifest_requirement, _data, _seed_installed_fixture,
                                  cleanup_installer_fixture_root,
                                  run_doctor_root_isolation_step,
                                  run_analytics_invalid_retention_step, run_installer_case_steps,
                                  run_apply_scenario_step,
                                  run_invalid_request_step,
                                  run_offline_plan_step, run_offline_generated_secret_install_step,
                                  run_repeat_plan_readonly_step,
                                  run_platform_cli, run_secondary_root_gateway_isolation_step,
                                  run_stable_layout_contract_refusal_step,
                                  run_gateway_allocation_step, run_port_conflict_step,
                                  isolated_gateway_registry_runner,
                                  occupied_loopback_gateway_port,
                                  assert_pc001_blocked_gateway_plans,
                                  same_platform_root,
                                  external_transport_config, secondary_install_request_file,
                                  verify_request_file_gateway_input,
                                  candidate_commit_install_args,
                                  assert_root_offset, run_json_install_project_step,
                                  installer_primary_host_guard, run_fixture_group,
                                  run_uninstall_decline_step, run_missing_project_request_steps, _service_ids_match,
                                  start_historical_workflow_port_holder,
                                  stop_historical_workflow_port_holder,
                                  _snapshot_installation_owned_tree, shim_owner_matches,
                                  assert_foreign_shim_diagnosis, assert_other_shim_diagnosis,
                                  assert_gateway_index_diagnosis, verify_installation_spellings,
                                  add_installed_host_stop_case_step)
from installer_case_steps import verify_package_manager_failure_diagnostic
from service_port_assertions import service_transport_ports, service_transport_urls
from installer_case_steps import read_gateway_index_refusal
from installer_case_steps import (verify_primary_installation_spellings,
                                  verify_stable_installation_spellings)
from installed_fixture import active_path, installed_path, layout_value
from installer_case_steps import (assert_immutable_publish_conflict,
                                  assert_provenance_mismatch_refusal)
from invocations import PtyCommandTimeout, decode_ux_error_result, read_kb_create_cli_result
from journey_resources import active_platform_root, case_catalog_root


class OptionalComponentPromptTests(unittest.TestCase):
    def test_native_s348_home_is_preserved_when_installed_root_needs_recovery(self):
        with tempfile.TemporaryDirectory(prefix="s348-preserve-parent-") as temporary:
            parent = Path(temporary)
            native_root = parent / "native"
            native_root.mkdir()
            with patch.dict(os.environ, {"KB_JOURNEY_NATIVE_ROOT": str(native_root)}):
                with self.assertRaisesRegex(RuntimeError, "injected stop failure"):
                    with installer_case_steps._temporary_installed_component_home("s348-recovery-", parent) as home:
                        home_path = Path(home)
                        platform = home_path / "platform"
                        version = platform / "versions" / "1"
                        receipt = version / ".kb" / "v2" / "receipt.json"
                        receipt.parent.mkdir(parents=True)
                        receipt.write_text("{}")
                        (platform / "current").symlink_to(version.relative_to(platform), target_is_directory=True)
                        raise RuntimeError("injected stop failure")
                self.assertTrue(home_path.exists())
                self.assertIn(home_path.resolve(), journey_resources.preserved_fixture_roots())
                shutil.rmtree(home_path)
                journey_resources.PRESERVED_FIXTURE_ROOTS.discard(home_path.resolve())

    def test_s348_profile_environment_discards_inherited_project_and_platform_overrides(self):
        with tempfile.TemporaryDirectory(prefix="s348-env-") as directory:
            home = Path(directory) / "home"
            project = home / "project"
            project.mkdir(parents=True)
            inherited = {
                "HOME": "/shared/home",
                "KB_HOME": "/shared/kb",
                "KB_PLATFORM_ROOT": "/shared/platform",
                "KB_PROJECT_ROOT": "/shared/project",
                "KB_PROJECT_ID": "prj_shared",
                "KB_NET_OFFSET": "200",
                "OPENAI_API_KEY": "inherited-key",
                "PATH": "/usr/bin",
            }
            child = installer_case_steps.component_profile_environment(
                inherited, home, project, "s348-isolated")
            self.assertEqual(child["HOME"], str(home.resolve()))
            self.assertEqual(child["KB_PROJECT_ROOT"], str(project.resolve()))
            self.assertNotIn("KB_PROJECT_ID", child)
            for key in ("KB_HOME", "KB_PLATFORM_ROOT", "KB_NET_OFFSET", "OPENAI_API_KEY"):
                self.assertNotIn(key, child)

    def test_installed_matrix_covers_each_public_optional_selection_once(self):
        self.assertEqual(installer_case_steps.optional_component_selection_matrix(), (
            (), ("workflow",), ("mcp",), ("studio",),
            ("workflow", "mcp"), ("workflow", "studio"),
            ("mcp", "studio"), ("workflow", "mcp", "studio"),
        ))

    def test_s348_studio_browser_profiles_match_only_the_case_profiles(self):
        profiles = {
            selection: installer_case_steps.studio_component_browser_profile(selection)
            for selection in installer_case_steps.optional_component_selection_matrix()
        }
        self.assertEqual(profiles[()], None)
        self.assertEqual(profiles[("studio",)], "studio-only")
        self.assertEqual(profiles[("workflow", "studio")], "workflow-studio")
        self.assertEqual(profiles[("workflow", "mcp", "studio")], "all")
        for selection in (("workflow",), ("mcp",), ("mcp", "studio"), ("workflow", "mcp")):
            self.assertIsNone(profiles[selection], selection)

    def test_s348_health_url_must_be_a_loopback_http_origin(self):
        for health_url in ("http://127.0.0.1:45000/health", "http://[::1]:45000/health",
                           "http://localhost:45000/health"):
            with self.subTest(health_url=health_url):
                self.assertEqual(installer_case_steps.loopback_gateway_origin(health_url),
                                 health_url.split("/health")[0])
        for health_url in ("http://example.test:45000/health", "http://0.0.0.0:45000/health",
                           "file:///tmp/health", "http://user:pass@127.0.0.1:45000/health",
                           "http://127.0.0.1:not-a-port/health", None, {"url": "http://127.0.0.1"}):
            with self.subTest(health_url=health_url), self.assertRaises(ValueError):
                installer_case_steps.loopback_gateway_origin(health_url)

    def test_component_profiles_use_the_candidate_npm_registry(self):
        with tempfile.TemporaryDirectory(prefix="kb-s348-profile-environment-") as temporary:
            home = Path(temporary)
            env = {
                "HOME": str(home),
                "PATH": "/usr/bin",
                "NPM_CONFIG_REGISTRY": "https://registry.npmjs.org/",
                "npm_config_registry": "https://registry.npmjs.org/",
            }

            child_env = installer_case_steps.component_profile_environment(
                env, home, profile_index=2, registry="http://verdaccio:4873")

            self.assertEqual(child_env["NPM_CONFIG_REGISTRY"], "http://verdaccio:4873")
            self.assertEqual(child_env["npm_config_registry"], "http://verdaccio:4873")
            self.assertEqual(child_env["HOME"], str(home.resolve()))
            self.assertEqual(child_env["KB_JOURNEY_HOME_LABEL"], "s348-profile-2")
            self.assertNotIn("OPENAI_API_KEY", child_env)

    def test_selected_service_graph_includes_transitive_dependencies(self):
        bundle = {
            "serviceSelection": {
                "baselineServices": ["gateway"],
                "optionalComponents": {"workflow": ["workflow"]},
            },
            "profiles": {"default": {"services": [
                {"id": "gateway", "dependsOn": ["rest"]},
                {"id": "workflow", "dependsOn": ["queue"]},
                {"id": "rest", "dependsOn": []},
                {"id": "queue", "dependsOn": ["state"]},
                {"id": "state", "dependsOn": []},
            ]}},
        }
        self.assertEqual(installer_case_steps.selected_component_service_ids(bundle, ("workflow",)),
                         {"gateway", "workflow", "rest", "queue", "state"})

    def test_unselected_project_routes_require_typed_not_found_in_local_scope(self):
        missing_service = json.dumps({"ok": False, "error": {
            "code": "KB_PROJECT_SERVICE_NOT_FOUND", "message": "Project service was not found.",
        }}).encode()
        installer_case_steps.assert_unselected_capability_absent(
            404, missing_service, "workflow", expected_error_code="KB_PROJECT_SERVICE_NOT_FOUND")
        with self.assertRaisesRegex(RuntimeError, "expected 404"):
            installer_case_steps.assert_unselected_capability_absent(
                401, missing_service, "MCP", expected_error_code="KB_PROJECT_SERVICE_NOT_FOUND")
        with self.assertRaisesRegex(RuntimeError, "expected KB_PROJECT_SERVICE_NOT_FOUND"):
            installer_case_steps.assert_unselected_capability_absent(
                404, missing_service, "MCP", expected_error_code="KB_PROJECT_SERVICE_NOT_FOUND_WRONG")
        # Studio's static route is not an envelope; absence is its ordinary 404.
        installer_case_steps.assert_unselected_capability_absent(
            404, b'{"statusCode":404,"error":"Not Found"}', "Studio")

    def test_historical_workflow_port_holder_preserves_an_existing_listener(self):
        with socket.socket() as existing:
            existing.bind(("127.0.0.1", 0))
            existing.listen(1)
            port = existing.getsockname()[1]
            self.assertIsNone(start_historical_workflow_port_holder(port))
            self.assertGreaterEqual(existing.fileno(), 0)
            with socket.socket() as probe:
                self.assertEqual(probe.connect_ex(("127.0.0.1", port)), 0)

    def test_historical_workflow_port_holder_stops_only_its_child_process(self):
        process = start_historical_workflow_port_holder(0)
        self.assertIsNotNone(process)
        self.assertIsNone(process.poll())
        stop_historical_workflow_port_holder(process)
        self.assertIsNotNone(process.poll())

    def test_installed_matrix_claims_the_installed_case_steps(self):
        journey = installer_case_steps.run_installed_component_selection_matrix_step(
            launcher="must-not-run", stable_index=Path("unused"), platform_root=Path("/tmp"),
            selection=read_journey_selection({"KB_JOURNEY_CASES": "S-351.1",
                                              "KB_JOURNEY_SELECTED_STEPS": "S-351.1"}),
            env=None, registry="http://registry.invalid")
        self.assertEqual(journey.steps[0].cases,
                         ["S-348.1", "S-348.2", "S-348.3", "S-348.4", "S-348.5"])
        self.assertEqual(journey.steps[0].status, "SKIPPED")

    def test_machine_selection_journey_claims_installed_request_to_restart_path(self):
        journey = installer_case_steps.run_machine_component_selection_step(
            launcher="must-not-run", stable_index=Path("unused"), platform_root=Path("/tmp"),
            selection=read_journey_selection({"KB_JOURNEY_CASES": "S-348.4",
                                              "KB_JOURNEY_SELECTED_STEPS": "S-348.4"}),
            env=None, registry="http://registry.invalid")
        self.assertEqual(journey.steps[0].cases, ["S-348.7"])
        self.assertEqual(journey.steps[0].status, "SKIPPED")

    def test_extracts_component_choices_and_cli_only_option_from_tty_prompts(self):
        transcript = (
            "Set up KB Labs\n"
            "Studio access [local, secured] (default local): \n"
            "Optional components [Workflow, project MCP, Studio] (choose comma-separated IDs: workflow, mcp, studio; blank for none): \n"
            "Plan: platform 2.0.0\n"
        )
        prompts = installer_case_steps.optional_component_selection_prompts(transcript)
        self.assertEqual(prompts, ["Optional components [Workflow, project MCP, Studio] (choose comma-separated IDs: workflow, mcp, studio; blank for none):"])

    def test_studio_access_mode_is_not_mistaken_for_optional_studio(self):
        transcript = "Studio access [local, secured] (default local): \nPlan: platform 2.0.0\n"
        self.assertEqual(installer_case_steps.optional_component_selection_prompts(transcript), [])

    def test_s348_prompt_step_is_skipped_when_running_only_s351(self):
        selection = read_journey_selection({
            "KB_JOURNEY_CASES": "S-351.1",
            "KB_JOURNEY_SELECTED_STEPS": "S-351.1",
        })
        journey = installer_case_steps.run_local_component_selection_prompt_step(
            launcher="must-not-run", stable_index=Path("unused"), platform_root=Path("/tmp"),
            selection=selection, env=None)
        self.assertEqual(journey.steps[0].status, "SKIPPED")

    def test_s348_prompt_step_runs_only_when_s348_is_selected(self):
        selection = read_journey_selection({
            "KB_JOURNEY_CASES": "S-348.6",
            "KB_JOURNEY_SELECTED_STEPS": "S-348.6",
        })
        journey = installer_case_steps.Journey("local", "selection-test", selection=selection)
        invoked = []
        result = journey.step("component selection prompt", "platform.install",
                              lambda: invoked.append(True), cases=["S-348.6"])
        self.assertEqual(result.status, "PASS")
        self.assertEqual(invoked, [True])


class CLIOnlyAdapterDefaultTests(unittest.TestCase):
    @staticmethod
    def adapter_rows():
        rows = {
            "storage": ("@kb-labs/adapters-fs", "real", False),
            "documentDatabase": ("@kb-labs/adapters-sqlite", "real", False),
            "kvStore": ("@kb-labs/adapters-sqlite/kv", "real", False),
            "analytics": ("@kb-labs/adapters-analytics-sqlite", "real", False),
            "eventBus": ("@kb-labs/adapters-eventbus-cache", "real", False),
            "cache": ("@kb-labs/adapters-state-broker", "real", False),
            "logger": ("@kb-labs/adapters-pino", "real", False),
            "logs": ("HybridLogReader", "real", False),
            "llm": ("@kb-labs/adapters-openai", "real", True),
            "embeddings": ("@kb-labs/adapters-openai/embeddings", "real", True),
            "vectorStore": ("@kb-labs/adapters-sqlite/vector-store", "real", False),
            "invoke": ("InMemoryInvoke", "inmemory", False),
            "artifacts": ("InMemoryArtifacts", "inmemory", False),
            "notifier": ("InMemoryNotifier", "inmemory", False),
            "config": ("InMemoryConfig", "inmemory", False),
            "snapshotManager": (None, "unconfigured", False),
        }
        result = {
            slot: {"implementation": implementation, "mode": mode, "networkRequired": network_required}
            for slot, (implementation, mode, network_required) in rows.items()
        }
        for slot in ("llm", "embeddings"):
            result[slot].update({
                "credentialsStatus": "missing",
                "missingCredentials": ["OPENAI_API_KEY"],
            })
        return result

    def test_accepts_complete_local_defaults_and_separates_openai_requirements(self):
        installer_case_steps.assert_s348_default_adapter_rows(self.adapter_rows())

    def test_rejects_missing_or_misconfigured_default_slots(self):
        mutations = (
            ("missing analytics", lambda rows: rows.pop("analytics"), "analytics does not use"),
            ("wrong vector store", lambda rows: rows["vectorStore"].update(implementation="inmemory"),
             "vectorStore does not use"),
            ("networked local provider", lambda rows: rows["documentDatabase"].update(networkRequired=True),
             "documentDatabase reports an external network dependency"),
            ("remote in-process provider", lambda rows: rows["notifier"].update(mode="real"),
             "in-process built-in slot notifier reports mode"),
            ("LLM key not reported", lambda rows: rows["llm"].update(missingCredentials=[]),
             "llm does not report its separate missing OpenAI credential"),
            ("embeddings silently in memory", lambda rows: rows["embeddings"].update(mode="inmemory"),
             "persistent built-in slot embeddings fell back"),
        )
        for label, mutate, message in mutations:
            with self.subTest(label=label):
                rows = self.adapter_rows()
                mutate(rows)
                with self.assertRaisesRegex(RuntimeError, message):
                    installer_case_steps.assert_s348_default_adapter_rows(rows)

    def test_requires_both_openai_credential_warnings(self):
        findings = [
            {"code": "KB_ADAPTER_CREDENTIALS_MISSING", "severity": "warning",
             "path": "/platform/adapterOptions/llm/apiKey", "missing": "OPENAI_API_KEY"},
            {"code": "KB_ADAPTER_CREDENTIALS_MISSING", "severity": "warning",
             "path": "/platform/adapterOptions/embeddings/apiKey", "missing": "OPENAI_API_KEY"},
        ]
        installer_case_steps.assert_s348_openai_credential_warnings(findings)
        with self.assertRaisesRegex(RuntimeError, "both optional OpenAI credential warnings"):
            installer_case_steps.assert_s348_openai_credential_warnings(findings[:1])
        findings[1]["severity"] = "error"
        with self.assertRaisesRegex(RuntimeError, "both optional OpenAI credential warnings"):
            installer_case_steps.assert_s348_openai_credential_warnings(findings)

    def test_sqlite_defaults_write_and_read_through_installed_platform_api(self):
        project_id = "fixture-project"
        collection = "journey_fixture_project_documents"
        inserted = {"id": "document-id", "marker": f"s348-{project_id}", "value": "persisted"}
        payloads = [
            {"ok": True, "data": None},
            {"ok": True, "data": inserted},
            {"ok": True, "data": inserted},
            {"ok": True, "data": None},
            {"ok": True, "data": {"events": [{
                "type": f"journey.s348.default.{project_id}",
                "payload": {"marker": f"s348-{project_id}"},
            }] }},
        ]
        requests = []

        def fake_open_http(_opener, request, *, timeout, env):
            self.assertEqual(timeout, 30)
            self.assertEqual(env["HOME"], "/isolated/home")
            self.assertNotIn("Authorization", request.headers)
            requests.append((request.full_url, json.loads(request.data)))
            return 200, json.dumps(payloads.pop(0)).encode(), {}

        with patch.object(installer_case_steps, "open_http", side_effect=fake_open_http):
            installer_case_steps.assert_s348_sqlite_defaults_operate(
                "http://127.0.0.1:1234", env={"HOME": "/isolated/home"}, project_id=project_id)

        self.assertEqual([url.rsplit("/", 2)[-2:] for url, _ in requests], [
            ["documentDatabase", "ensureCollection"], ["documentDatabase", "insertOne"],
            ["documentDatabase", "findById"], ["analytics", "track"], ["analytics", "getEvents"],
        ])
        self.assertEqual(requests[0][1]["args"], [collection])
        self.assertEqual(requests[2][1]["args"], [collection, "document-id"])


class StagedFixtureCleanupTests(unittest.TestCase):
    def test_preserves_unconfirmed_staged_host_without_receipt(self):
        with tempfile.TemporaryDirectory() as temporary:
            parent = Path(temporary)
            preserved = []
            with patch.object(installer_case_steps, "register_preserved_fixture_root", side_effect=preserved.append), \
                    patch.object(installer_case_steps, "stop_installer_fixture_host"):
                with installer_case_steps._temporary_installed_fixture_directory(
                        parent, prefix="fixture-", root_name="rollback-platform",
                        launcher="kb-create", run_command=lambda *args: None) as fixture:
                    staged = fixture / "install-rejected" / "versions" / "staged"
                    staged.mkdir(parents=True)
            self.assertTrue(staged.is_dir())
            self.assertEqual(preserved, [fixture])


class RequestPlanConfigRoundTripTests(unittest.TestCase):
    # cases: PC-001.20, S-316.4
    def test_installed_request_plan_config_apply_recalculates_tampered_fields(self):
        with tempfile.TemporaryDirectory(prefix="pc001-plan-config-") as directory:
            parent = Path(directory)
            stable_index = parent / "stable-index.json"
            update_index = parent / "update-index.json"
            stable_index.write_text("{}", encoding="utf-8")
            update_index.write_text("{}", encoding="utf-8")
            observed = {"apply": False, "updates": []}

            def activate(install_root, version):
                root = install_root / "versions" / version
                (root / ".kb/v2").mkdir(parents=True, exist_ok=True)
                observed["active"] = root
                return root

            def command(args, **_kwargs):
                if args[1] == "plan" and "--input" in args:
                    input_path = Path(args[args.index("--input") + 1])
                    if input_path.name == "invalid-request.json":
                        return subprocess.CompletedProcess(args, 2, json.dumps({"ok": False, "error": {
                            "code": "KB_INSTALL_INPUT_REQUIRED", "message": "invalid Gateway", "hint": ""}}), "")
                    request = json.loads(input_path.read_text(encoding="utf-8"))
                    config_path = Path(args[args.index("--config") + 1])
                    config = json.loads(config_path.read_text(encoding="utf-8"))
                    request["marketplaceSources"] = config["marketplaceSources"]
                    request.setdefault("values", {}).update({key: json.dumps(value, separators=(",", ":"))
                                                              for key, value in config.get("values", {}).items()})
                    gateway_url = request["gatewayUrl"]
                    envelope = {"ok": True, "data": {"plan": {
                        "request": request,
                        "host": {"healthUrl": gateway_url + "/health"},
                        "serviceGraph": {"services": [{"id": "gateway", "port": int(gateway_url.rsplit(":", 1)[1])}]},
                        "artifacts": [{"package": "@kb/platform"}],
                        "configPatches": [{"path": "/platform/adapterOptions", "json": "{}"}],
                    }}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(envelope), "")

                if args[1] == "apply":
                    plan_path = Path(args[args.index("--input") + 1])
                    config_path = Path(args[args.index("--config") + 1])
                    self.assertEqual(args[args.index("--registry") + 1], "http://verdaccio:4873")
                    self.assertEqual(json.loads(config_path.read_text(encoding="utf-8"))["values"],
                                     {"gateway.access.mode": "local"})
                    plan = json.loads(plan_path.read_text(encoding="utf-8"))["data"]["plan"]
                    self.assertEqual(plan["host"]["healthUrl"], "http://127.0.0.1:1/health")
                    self.assertEqual(plan["configPatches"][0]["path"], str(plan_path.parent / "outside-config.json"))
                    self.assertEqual(plan["artifacts"][0]["package"], "attacker-controlled-package")
                    request = plan["request"]
                    gateway_url = request["gatewayUrl"]
                    install_root = Path(request["platformRoot"])
                    receipt = {"id": "before-update", "plan": {"request": request, "serviceGraph": {
                        "platformVersion": "1.0.0",
                        "services": [{"id": "gateway", "port": int(gateway_url.rsplit(":", 1)[1])}]}},
                        "verification": {"hostHealthUrl": gateway_url + "/health"}}
                    install_root.mkdir(parents=True, exist_ok=True)
                    active = activate(install_root, "1.0.0")
                    (active / ".kb/v2/receipt.json").write_text(json.dumps(receipt), encoding="utf-8")
                    (active / "config.jsonc").write_text(json.dumps({
                        "gateway": {"access": {"mode": "local"}},
                        "platform": {"version": "1.0.0", "adapterOptions": {"serviceTransport": {"services": {
                            "gateway": {"url": gateway_url},
                        }}}},
                        "marketplace": {"sources": [{"kind": "npm", "url": "http://verdaccio:4873"}]},
                    }), encoding="utf-8")
                    (install_root / "state").mkdir()
                    observed["receipt"] = receipt
                    observed["config"] = (active / "config.jsonc").read_bytes()
                    observed["root"] = install_root
                    observed["apply"] = True
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "operation": "apply", "receipt": receipt, "logPath": str(parent / "apply.log")}}), "")

                if args[1] == "status":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "running": True, "reachable": True}}), "")

                if args[1] == "update":
                    receipt = json.loads((observed["active"] / ".kb/v2/receipt.json").read_text(encoding="utf-8"))
                    active = activate(observed["root"], "2.0.0")
                    receipt_path = active / ".kb/v2/receipt.json"
                    receipt["id"] = "after-update"
                    receipt["plan"]["planHash"] = "update-plan"
                    receipt["plan"]["serviceGraph"]["platformVersion"] = "2.0.0"
                    receipt_path.write_text(json.dumps(receipt), encoding="utf-8")
                    generated = active / "config.jsonc"
                    generated.write_bytes(observed["config"].replace(b"1.0.0", b"2.0.0"))
                    observed["updates"].append(args)
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "operation": "update", "snapshot": {"id": "before-update"}}}), "")

                if args[1] == "stop":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"operation": "stop"}}), "")

                if args[1] == "rollback":
                    self.assertEqual(args[args.index("--snapshot") + 1], "before-update")
                    active = activate(observed["root"], "1.0.0")
                    (active / ".kb/v2/receipt.json").write_text(json.dumps(observed["receipt"]), encoding="utf-8")
                    (active / "config.jsonc").write_bytes(observed["config"])
                    observed["rollback"] = True
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"operation": "rollback"}}), "")

                self.fail(f"unexpected kb-create invocation: {args}")

            with patch("installer_case_steps.active_platform_root", side_effect=lambda _root: observed["active"]), \
                    patch("installer_case_steps.layout_value", side_effect={"generatedRuntimeConfig": "config.jsonc",
                                                                      "sharedRuntimePaths.kb_kb_config_jsonc.statePath": "state/kb.config.jsonc"}.__getitem__), \
                    patch("installer_case_steps.cleanup_installer_fixture_root"):
                verify_request_file_gateway_input(
                    launcher="kb-create", stable_index=stable_index, update_index=update_index,
                    registry="http://verdaccio:4873", run_command=command)

            self.assertTrue(observed["apply"])
            self.assertEqual(len(observed["updates"]), 2)
            self.assertEqual(*observed["updates"])
            self.assertTrue(observed["rollback"])
from service_steps import Journey
from installed_fixture import layout_value


class InstalledHostStopJourneyTests(unittest.TestCase):
    def test_stop_case_invokes_installed_launcher_outside_path(self):
        with tempfile.TemporaryDirectory(prefix="journey-installed-stop-path-") as directory:
            root = Path(directory)
            launcher = root / ".local" / "bin" / "kb-create"
            launcher.parent.mkdir(parents=True)
            launcher.write_text(
                "#!/bin/sh\n"
                "case \"$1\" in\n"
                "  stop) printf '%s\\n' '{\"ok\":true,\"data\":{\"operation\":\"stop\"}}' ;;\n"
                "  status) printf '%s\\n' '{\"ok\":true,\"data\":{\"running\":false,\"host\":{\"state\":\"stopped\"}}}' ;;\n"
                "  *) exit 2 ;;\n"
                "esac\n"
            )
            launcher.chmod(0o755)
            env = {"HOME": directory, "PATH": "/usr/local/bin:/usr/bin:/bin"}
            self.assertIsNone(shutil.which("kb-create", path=env["PATH"]))

            journey = Journey("local", "installed-stop-path")
            add_installed_host_stop_case_step(journey, root, env, executable=launcher)

        self.assertEqual(journey.steps[-1].cases, ["PC-002.4"])
        self.assertEqual(journey.steps[-1].status, "PASS")

    def test_stop_case_runs_installed_stop_then_confirms_stopped_status(self):
        with tempfile.TemporaryDirectory(prefix="journey-installed-stop-") as directory:
            root = Path(directory)
            launcher = root / ".local" / "bin" / "kb-create"
            calls = []

            def runner(command, **kwargs):
                calls.append((command, kwargs))
                if command[1] == "stop":
                    data = {"operation": "stop"}
                else:
                    data = {"running": False, "host": {"state": "stopped"}}
                return subprocess.CompletedProcess(command, 0,
                                                   json.dumps({"ok": True, "data": data}), "")

            journey = Journey("local", "installed-stop")
            add_installed_host_stop_case_step(
                journey, root, {"HOME": directory, "PATH": "/usr/local/bin:/usr/bin:/bin"},
                executable=launcher, runner=runner,
            )

        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[0][0], [str(launcher), "stop", "--platform-root", str(root.resolve()), "--json"])
        self.assertEqual(calls[1][0], [str(launcher), "status", "--platform-root", str(root.resolve()), "--json"])
        self.assertEqual(journey.steps[-1].cases, ["PC-002.4"])
        self.assertEqual(journey.steps[-1].status, "PASS")

    def test_stop_case_fails_when_status_still_reports_running(self):
        with tempfile.TemporaryDirectory(prefix="journey-installed-stop-running-") as directory:
            root = Path(directory)

            def runner(command, **kwargs):
                data = {"operation": "stop"} if command[1] == "stop" else {
                    "running": True, "host": {"state": "running"}}
                return subprocess.CompletedProcess(command, 0,
                                                   json.dumps({"ok": True, "data": data}), "")

            journey = Journey("local", "installed-stop-running")
            add_installed_host_stop_case_step(
                journey, root, {"HOME": directory}, executable=root / ".local" / "bin" / "kb-create",
                runner=runner,
            )

        self.assertEqual(journey.steps[-1].status, "FAIL")
        self.assertIn("status", journey.steps[-1].message)
from test_install_layout import create_test_install_container, move_test_platform_into_container
from test_catalog_exit_status import catalogued_exit
from service_steps import Journey, record_candidate_provenance
from service_port_assertions import assert_service_ports_preserved


def kb_create_stream(envelope: dict, exit_code: int) -> str:
    terminal = {"ok": True, "data": None,
                "meta": {"stream": {"terminal": True, "exitCode": exit_code}}}
    return jsonl.encode_jsonl_records((envelope, terminal))


def fake_product_install(args: list[str]) -> None:
    """Model install output from the layout contract, independently of a seeder's expectation."""
    layout = json.loads((Path(__file__).parents[2] / "tools/kb-create/v2/contracts/platform-layout.json").read_text())
    install_root = Path(args[args.index("--platform-root") + 1])
    version_root = install_root / layout["versionRoots"]["path"] / "1.0.0"
    version_root.mkdir(parents=True)
    for entry in layout["ownedEntries"]:
        if entry == layout["currentLink"]:
            continue
        path = install_root / entry
        if entry == layout["ownershipRecord"]:
            path.write_text(json.dumps({"schema": "kb.create.installation-owner/v1", "installationId": "a" * 32}))
        else:
            path.mkdir(parents=True, exist_ok=True)
    (install_root / layout["currentLink"]).symlink_to(Path(layout["versionRoots"]["path"]) / "1.0.0")
    for projection in [layout["platformDataRoot"], *layout["sharedRuntimePaths"]]:
        state = install_root / projection["statePath"]
        if projection.get("kind", "directory") == "directory":
            state.mkdir(parents=True, exist_ok=True)
        else:
            state.parent.mkdir(parents=True, exist_ok=True)
            state.write_text("{}\n")
        target = version_root / projection["platformPath"]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(os.path.relpath(state, target.parent), target_is_directory=projection.get("kind", "directory") == "directory")
    package = "@kb-labs/journey-fixture"
    package_root = version_root / "node_modules" / package
    package_root.mkdir(parents=True)
    artifact = {"id": "journey-fixture", "kind": "plugin", "package": package, "version": "1.0.0", "config": []}
    (package_root / "package.json").write_text(json.dumps({"name": package, "version": "1.0.0"}))
    (package_root / "kb-create.manifest.json").write_text(json.dumps({
        "schema": "kb.create.artifact-manifest/v2", "id": artifact["id"],
        "package": package, "version": "1.0.0", "requirements": []}))
    receipt_path = version_root / ".kb/v2/receipt.json"
    receipt_path.parent.mkdir(parents=True, exist_ok=True)
    receipt_path.write_text(json.dumps({"id": "product-install-fixture", "plan": {"artifacts": [artifact]}}))


def layout_owned_path_literals(source: str, layout: dict) -> list[str]:
    """Find checked-in path spellings owned by platform-layout.json."""
    paths = set(layout["ownedEntries"])
    paths.update((layout["currentLink"], layout["versionRoots"]["path"],
                  layout["sharedStateDirectory"], layout["installerStateDirectory"],
                  layout["hostStateDirectory"], layout["ownershipRecord"],
                  layout["ownershipRecordStagingPrefix"]))
    paths.update((layout["platformDataRoot"]["platformPath"], layout["platformDataRoot"]["statePath"]))
    for projection in layout["sharedRuntimePaths"]:
        paths.update((projection["platformPath"], projection["statePath"]))
    paths.update(entry["path"] for entry in layout["versionStatePaths"])
    paths.update(layout["runtimeStatePaths"])
    paths.update(value for key, value in layout["installerRecords"].items() if key != "snapshotRetention")

    violations = []
    tree = ast.parse(source)
    parents = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}

    def is_path_literal(node: ast.Constant) -> bool:
        parent = parents.get(node)
        if isinstance(parent, ast.BinOp) and isinstance(parent.op, ast.Div):
            return True
        if isinstance(parent, ast.Call):
            function = parent.func
            if ((isinstance(function, ast.Name) and function.id in {"Path", "open"})
                    or (isinstance(function, ast.Attribute) and function.attr == "joinpath")):
                return True
        if isinstance(parent, (ast.Assign, ast.AnnAssign)):
            targets = parent.targets if isinstance(parent, ast.Assign) else [parent.target]
            return any(isinstance(target, ast.Name)
                       and any(part in target.id.lower() for part in ("path", "root", "file", "dir"))
                       for target in targets)
        return "/" in node.value or node.value.startswith(".")

    for node in ast.walk(tree):
        if not isinstance(node, ast.Constant) or not isinstance(node.value, str):
            continue
        value = node.value.replace("\\", "/")
        if is_path_literal(node) and any(value == path or value.startswith(path + "/") for path in paths):
            violations.append(f"line {node.lineno}: {node.value!r}")
    return violations


def journey_layout_path_violations(journey_root: Path, layout: dict, owner_module: Path) -> list[str]:
    """Scan every non-test journey module outside the installed-fixture owner."""
    owner = owner_module.resolve()
    violations = []
    for source_path in sorted(Path(journey_root).rglob("*.py")):
        if not source_path.is_file() or source_path.resolve() == owner:
            continue
        if fnmatch.fnmatchcase(source_path.name, "test_*.py"):
            continue
        relative = source_path.relative_to(journey_root)
        for violation in layout_owned_path_literals(source_path.read_text(), layout):
            violations.append(f"{relative}:{violation}")
    return violations


class InstallerCaseStepsTest(unittest.TestCase):
    def test_candidate_commit_install_selects_candidate_marketplace_source(self):
        args = candidate_commit_install_args(
            "kb-create", Path("/candidate/release-index.json"), Path("/tmp/install"),
            "http://registry.test",
        )
        self.assertEqual(args, [
            "kb-create", "install", "--json", "--index", "/candidate/release-index.json",
            "--platform-root", "/tmp/install", "--service-profile", "default",
            "--scenario", "commit", "--marketplace-npm-url", "http://registry.test",
        ])

    def test_candidate_provenance_mutation_installs_from_its_index_tarball(self):
        package = "@kb-labs/adapters-openai"
        version = "2.120.1"
        expected = "1" * 64
        actual = "2" * 64
        details = {
            "field": "digest", "expected": expected, "actual": actual,
            "package": package, "packagePath": f"node_modules/{package}",
            "digestVersion": "kb-dist-digest/v1",
        }
        values = {"package": package, "field": "digest", "expected": expected,
                  "actual": actual, "packagePath": details["packagePath"],
                  "digestVersion": details["digestVersion"]}
        error = {
            "code": "KB_INSTALL_PROVENANCE_MISMATCH",
            "message": installer_case_steps.catalogued_error_message(
                "KB_INSTALL_PROVENANCE_MISMATCH").format_map(values),
            "hint": installer_case_steps.catalogued_error_hint(
                "KB_INSTALL_PROVENANCE_MISMATCH", **values) + " Retry: 'kb-create' 'install'.",
            "details": details,
        }
        captured = {}

        def run_command(argv, **kwargs):
            captured["argv"] = argv
            captured["env"] = kwargs["env"]
            return subprocess.CompletedProcess(argv, 1, json.dumps({"ok": False, "error": error}), "")

        with tempfile.TemporaryDirectory(prefix="journey-provenance-mutation-install-") as temporary:
            root = Path(temporary)
            installed_root = root / "installed"
            receipt = installed_root / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}", encoding="utf-8")
            changed_tarball = root / "changed.tgz"
            changed_tarball.write_bytes(b"mutated candidate")
            with patch("installer_case_steps.shutil.which", return_value="kb-create-release-index"), \
                 patch("installer_case_steps._candidate_origin", return_value=nullcontext("http://origin.test")), \
                 patch("installer_case_steps._build_candidate_provenance_mutation",
                       return_value=(root / "mutated-index.json", package, version, expected, changed_tarball)), \
                 patch("installer_case_steps.evidence_run_command",
                       return_value=subprocess.CompletedProcess(["publish.sh"], 1, "", "")), \
                 patch("installer_case_steps.assert_immutable_publish_conflict"):
                installer_case_steps.run_candidate_provenance_mismatch_step(
                    launcher="fake-kb-create", candidate_index=root / "candidate-index.json",
                    installed_root=installed_root, registry="http://verdaccio.test",
                    run_command=run_command)

        self.assertNotIn("--registry", captured["argv"])
        self.assertNotIn("npm_config_registry", captured["env"])
        self.assertNotIn("NPM_CONFIG_REGISTRY", captured["env"])

    # case: PC-001.19
    def test_candidate_provenance_mutation_updates_platform_runtime_dependencies_only(self):
        import tarfile
        import io
        with tempfile.TemporaryDirectory(prefix="journey-pc001-19-deps-") as temporary:
            directory = Path(temporary)
            original_tgz = directory / "orig.tgz"
            with tarfile.open(original_tgz, "w:gz") as archive:
                pkg = json.dumps({"name": "@kb-labs/shared-pkg", "version": "1.0.0"}).encode()
                info = tarfile.TarInfo("package/package.json")
                info.size = len(pkg)
                archive.addfile(info, io.BytesIO(pkg))
                js = b"export const value = 1;\n"
                js_info = tarfile.TarInfo("package/dist/index.js")
                js_info.size = len(js)
                archive.addfile(js_info, io.BytesIO(js))
            orig_bytes = original_tgz.read_bytes()
            orig_sha = "1" * 64
            orig_sri = "sha512-orig"
            dist_sha = "d" * 64
            index = {
                "channels": {"stable": "1.0.0"},
                "platforms": [{
                    "version": "1.0.0",
                    "members": [{
                        "package": "@kb-labs/shared-pkg", "version": "1.0.0",
                        "tarball": "http://origin.test/orig.tgz",
                        "sha256": orig_sha, "integrity": orig_sri, "sizeBytes": len(orig_bytes),
                    }],
                    "runtimeArtifacts": [{
                        "package": "@kb-labs/shared-pkg", "version": "1.0.0",
                        "tarball": "http://origin.test/orig.tgz",
                        "sha256": orig_sha, "integrity": orig_sri, "sizeBytes": len(orig_bytes),
                    }],
                }],
                "adapters": [{
                    "id": "fs", "package": "@kb-labs/adapters-fs", "version": "1.0.0",
                    "runtimeDependencies": [
                        {"package": "@kb-labs/shared-pkg", "version": "1.0.0", "owner": "platform",
                         "sha256": orig_sha, "integrity": orig_sri},
                        {"package": "@kb-labs/shared-pkg", "version": "1.0.0", "owner": "marketplace",
                         "sha256": orig_sha, "integrity": orig_sri},
                    ],
                }],
                "plugins": [{
                    "id": "commit", "package": "@kb-labs/commit", "version": "1.0.0",
                    "runtimeDependencies": [
                        {"package": "@kb-labs/shared-pkg", "version": "1.0.0", "owner": "platform",
                         "sha256": orig_sha, "integrity": orig_sri},
                    ],
                }],
                "provenance": [{
                    "package": "@kb-labs/shared-pkg", "version": "1.0.0",
                    "distSha256": dist_sha,
                }],
            }
            index_path = directory / "release-index.json"
            index_path.write_text(json.dumps(index), encoding="utf-8")
            receipt = {"plan": {"artifacts": [{
                "kind": "npm", "package": "@kb-labs/shared-pkg", "version": "1.0.0",
            }]}}
            captured_input = {}

            def fake_open(_opener, request, **_kwargs):
                return 200, orig_bytes, {}

            def fake_sealer(cmd, **_kwargs):
                if cmd[0] == "node":
                    pkg_dir = cmd[cmd.index("--packages-dir") + 1]
                    return subprocess.CompletedProcess(
                        cmd, 0, "1.0.0-changed\n" if pkg_dir.endswith("changed") else "1.0.0-orig\n", "")
                if cmd[0] == "fake-sealer" and "--input" in cmd:
                    captured_input["index"] = json.loads(Path(cmd[cmd.index("--input") + 1]).read_text())
                    Path(cmd[cmd.index("--output") + 1]).write_text(json.dumps(captured_input["index"]))
                return subprocess.CompletedProcess(cmd, 0, "{}", "")

            with patch("installer_case_steps.open_http", side_effect=fake_open), \
                 patch("installer_case_steps._mutate_candidate_dist",
                       side_effect=lambda src, dst, _pkg: dst.write_bytes(src.read_bytes() + b"x")), \
                 patch("installer_case_steps._extract_candidate_package"), \
                 patch("installer_case_steps._verify_candidate_package_tarball"), \
                 patch("installer_case_steps._repack_candidate_with_changed_mtimes",
                       side_effect=lambda src, dst: dst.write_bytes(src.read_bytes())), \
                 patch("installer_case_steps._stage_candidate_release_manifests"), \
                 patch("installer_case_steps.evidence_run_command", side_effect=fake_sealer):
                installer_case_steps._build_candidate_provenance_mutation(
                    index_path=index_path, directory=directory / "out",
                    sealer="fake-sealer", install_receipt=receipt,
                    origin_base="http://origin.test",
                )
            mutated = captured_input["index"]
            mutated_sha = mutated["platforms"][0]["runtimeArtifacts"][0]["sha256"]
            mutated_sri = mutated["platforms"][0]["runtimeArtifacts"][0]["integrity"]
            self.assertNotEqual(mutated_sha, orig_sha)
            adapter_deps = mutated["adapters"][0]["runtimeDependencies"]
            self.assertEqual(adapter_deps[0]["sha256"], mutated_sha)
            self.assertEqual(adapter_deps[0]["integrity"], mutated_sri)
            self.assertEqual(adapter_deps[1]["sha256"], orig_sha)
            self.assertEqual(adapter_deps[1]["integrity"], orig_sri)
            plugin_dep = mutated["plugins"][0]["runtimeDependencies"][0]
            self.assertEqual(plugin_dep["sha256"], mutated_sha)
            self.assertEqual(plugin_dep["integrity"], mutated_sri)
            self.assertEqual(mutated["provenance"][0]["distSha256"], dist_sha)

    def test_candidate_provenance_refusal_accepts_tarball_integrity_mismatch(self):
        package = "@kb-labs/adapters-openai"
        expected = "sha512-original"
        actual = "sha512-mutated"
        details = {
            "field": "integrity", "expected": expected, "actual": actual,
            "package": package, "packagePath": f"node_modules/{package}",
            "digestVersion": "kb-dist-digest/v1",
        }
        values = {"package": package, "field": "integrity", "expected": expected,
                  "actual": actual, "packagePath": details["packagePath"],
                  "digestVersion": details["digestVersion"]}
        error = {
            "code": "KB_INSTALL_PROVENANCE_MISMATCH",
            "message": installer_case_steps.catalogued_error_message(
                "KB_INSTALL_PROVENANCE_MISMATCH").format_map(values),
            "hint": installer_case_steps.catalogued_error_hint(
                "KB_INSTALL_PROVENANCE_MISMATCH", **values) + " Retry: 'kb-create' 'install'.",
            "details": details,
        }
        with tempfile.TemporaryDirectory(prefix="journey-provenance-integrity-refusal-") as temporary:
            installer_case_steps.assert_provenance_mismatch_refusal(
                subprocess.CompletedProcess(["fake-kb-create", "install"], 1,
                                            json.dumps({"ok": False, "error": error}), ""),
                install_root=Path(temporary), package=package, expected_dist="1" * 64)

    def test_candidate_release_manifests_recreate_the_sealed_catalog_projection(self):
        index = {
            "platforms": [{
                "id": "platform", "package": "@kb-labs/core-runtime", "version": "2.120.1",
                "tarball": "platform.tgz", "sha256": "platform-sha",
                "config": [{"id": "platform.adapters", "path": "/platform/adapters",
                            "default": '{"storage":"@kb-labs/adapters-fs"}'}],
                "members": [{"id": "host-app", "package": "@kb-labs/host-app", "version": "2.120.1",
                             "tarball": "host.tgz", "sha256": "host-sha", "config": []}],
            }],
            "sdks": [{"id": "sdk", "package": "@kb-labs/sdk", "version": "2.120.1",
                      "tarball": "sdk.tgz", "sha256": "sdk-sha", "config": []}],
            "plugins": [], "adapters": [],
        }
        with tempfile.TemporaryDirectory(prefix="journey-release-manifests-") as temporary:
            root = Path(temporary)
            installer_case_steps._stage_candidate_release_manifests(index, root)
            platform_manifest = json.loads((root / "node_modules/@kb-labs/core-runtime/kb-create.manifest.json").read_text())
            host_manifest = json.loads((root / "node_modules/@kb-labs/host-app/kb-create.manifest.json").read_text())
            self.assertEqual(platform_manifest["schema"], "kb.create.artifact-manifest/v2")
            self.assertEqual(platform_manifest["id"], "platform")
            self.assertEqual(platform_manifest["package"], "@kb-labs/core-runtime")
            self.assertEqual(platform_manifest["requirements"][0]["default"], {"storage": "@kb-labs/adapters-fs"})
            self.assertEqual(host_manifest["version"], "2.120.1")
            self.assertEqual(host_manifest["requirements"], [])

        with tempfile.TemporaryDirectory(prefix="journey-release-manifests-unsafe-") as temporary:
            with self.assertRaisesRegex(RuntimeError, "unsafe package name"):
                installer_case_steps._stage_candidate_release_manifests({"plugins": [{
                    "id": "bad", "package": "../bad", "version": "1", "tarball": "x", "sha256": "y",
                }]}, Path(temporary))

    # case: PC-001.19
    def test_candidate_package_tarball_rejects_integrity_mismatch(self):
        package = "@kb-labs/cli-commands"
        version = "2.0.0"
        with tempfile.TemporaryDirectory(prefix="journey-registry-integrity-") as temporary:
            tarball = Path(temporary) / "commands.tgz"
            tarball.write_bytes(b"registry bytes differ from the sealed provenance")
            expected = "sha512-" + base64.b64encode(
                hashlib.sha512(b"sealed tarball bytes").digest()).decode()
            provenance = {(package, version): {"integrity": expected}}

            with self.assertRaisesRegex(RuntimeError, "candidate tarball integrity disagrees"):
                installer_case_steps._verify_candidate_package_tarball(tarball, (package, version), provenance)

    def test_workspace_package_can_complete_provenance_without_an_index_record(self):
        package = "@kb-labs/cli-commands"
        version = "2.120.1"
        with tempfile.TemporaryDirectory(prefix="journey-provenance-package-") as temporary:
            workspace = Path(temporary)
            packages = workspace / "e2e" / "packages"
            packages.mkdir(parents=True)
            tarball = packages / "kb-labs-cli-commands-2.120.1.tgz"
            manifest = json.dumps({"name": package, "version": version}).encode()
            with tarfile.open(tarball, "w:gz") as archive:
                member = tarfile.TarInfo("package/package.json")
                member.size = len(manifest)
                archive.addfile(member, io.BytesIO(manifest))
            integrity = "sha512-" + base64.b64encode(hashlib.sha512(tarball.read_bytes()).digest()).decode()

            source_tarballs = {}
            with patch.dict(os.environ, {"KB_JOURNEY_WORKSPACE_ROOT": str(workspace)}):
                resolved = installer_case_steps._candidate_provenance_source_tarball(
                    {"package": package, "version": version, "integrity": integrity}, source_tarballs)
            self.assertEqual(resolved, tarball)
            self.assertEqual(source_tarballs[(package, version)], tarball)
            with patch.dict(os.environ, {"KB_JOURNEY_WORKSPACE_ROOT": str(workspace)}):
                self.assertEqual(installer_case_steps._candidate_provenance_source_tarball(
                    {"package": package, "version": version, "integrity": integrity}, source_tarballs), tarball)
            with self.assertRaisesRegex(RuntimeError, "integrity disagrees"):
                installer_case_steps._workspace_provenance_tarball(
                    packages, package, version, "sha512-wrong")

            wrong_identity = json.dumps({"name": "@kb-labs/other-package", "version": version}).encode()
            with tarfile.open(tarball, "w:gz") as archive:
                member = tarfile.TarInfo("package/package.json")
                member.size = len(wrong_identity)
                archive.addfile(member, io.BytesIO(wrong_identity))
            wrong_integrity = "sha512-" + base64.b64encode(
                hashlib.sha512(tarball.read_bytes()).digest()).decode()
            with self.assertRaisesRegex(RuntimeError, "identity disagrees"):
                installer_case_steps._workspace_provenance_tarball(
                    packages, package, version, wrong_integrity)

            with self.assertRaisesRegex(RuntimeError, "no indexed record or workspace package"):
                installer_case_steps._workspace_provenance_tarball(
                    packages, package, "9.9.9", "sha512-missing")

    def test_secondary_install_request_preserves_config_and_changes_only_root_inputs(self):
        with tempfile.TemporaryDirectory(prefix="journey-secondary-request-") as temp:
            root = Path(temp)
            secondary_plan = {"request": {"gatewayUrl": "http://127.0.0.1:4100",
                                           "serviceTransportURLs": {"marketplace-registry":
                                               "https://registry.example.test:5071/api"},
                                           "values": {"access.mode": '"secured"'}}}
            automatic_root = root / "root-b"
            project_root = root / "project-b"
            with secondary_install_request_file(secondary_plan, automatic_root, project_root) as request_path:
                request = json.loads(request_path.read_text())
                self.assertEqual(request["platformRoot"], str(automatic_root))
                self.assertEqual(request["projectRoot"], str(project_root))
                self.assertEqual(request["gatewayUrl"], "http://127.0.0.1:4100")
                self.assertEqual(request["values"], {"access.mode": '"secured"'})
                self.assertEqual(request["serviceTransportURLs"],
                                 {"marketplace-registry": "https://registry.example.test:5071/api"})
                self.assertEqual(request_path.stat().st_mode & 0o777, 0o600)
            self.assertFalse(request_path.exists())
            with secondary_install_request_file(secondary_plan, automatic_root,
                                                include_gateway_url=False) as request_path:
                request = json.loads(request_path.read_text())
                self.assertNotIn("gatewayUrl", request)
                self.assertEqual(request["serviceTransportURLs"],
                                 secondary_plan["request"]["serviceTransportURLs"])

    def test_external_transport_config_preserves_full_custom_endpoint(self):
        plan = {"serviceGraph": {"services": [{"id": "gateway", "port": 4000}]},
                "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                    "serviceTransport": {"services": {
                        "gateway": {"url": "http://127.0.0.1:4000"},
                        "marketplace-registry": {"url": "https://external.example.test:48000/upstream"},
                    }},
                })}]}
        config = external_transport_config(plan)
        self.assertEqual(config["serviceTransportURLs"],
                         {"marketplace-registry": "https://external.example.test:48000/upstream"})

    def test_package_manager_failure_diagnostic_requires_exit_and_safe_transcript(self):
        with tempfile.TemporaryDirectory(prefix="journey-pnpm-failure-") as temporary:
            home = Path(temporary)
            platform_root = home / "kb-platform"
            platform_root.mkdir()
            index = home / "release-index.json"
            index.write_text("{}\n")
            failure_root = platform_root.parent / "pc001-pnpm-failure-root"
            stderr = "x149-pnpm-fixture: registry unavailable"
            log = home / "apply.log"
            log.write_text(stderr + "\n")
            diagnostic = home / "apply.json"
            diagnostic.write_text("{}\n")

            def run_command(args, **kwargs):
                if args[1] == "plan":
                    payload = {"ok": True, "data": {"plan": {"request": {
                        "platformRoot": str(failure_root),
                    }}}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
                self.assertEqual(args[1], "apply")
                self.assertIn(str(home / "pc001-pnpm-failure-bin"), kwargs["env"]["PATH"])
                error = {
                    "code": "KB_INSTALL_APPLY_FAILED",
                    "message": "The operation did not reach a verified installation.",
                    "hint": "Inspect the local log.",
                    "correlationId": "a" * 32,
                    "details": {
                        "packageManagerExitCode": "47",
                        "packageManagerStderrTail": stderr,
                        "logPath": str(log),
                        "diagnosticPath": str(diagnostic),
                    },
                }
                return subprocess.CompletedProcess(args, 1, json.dumps({"ok": False, "error": error}), "")

            verify_package_manager_failure_diagnostic(
                launcher="kb-create", stable_index=index, platform_root=platform_root,
                registry="http://registry.test", run_command=run_command,
            )

            def dropped_stderr(args, **kwargs):
                result = run_command(args, **kwargs)
                if args[1] == "apply":
                    response = json.loads(result.stdout)
                    response["error"]["details"].pop("packageManagerStderrTail")
                    result.stdout = json.dumps(response)
                return result

            with self.assertRaisesRegex(RuntimeError, "exit code or stderr tail"):
                verify_package_manager_failure_diagnostic(
                    launcher="kb-create", stable_index=index, platform_root=platform_root,
                    registry="http://registry.test", run_command=dropped_stderr,
                )

    def test_diagnostic_hint_contains_the_command_declared_in_details(self):
        command = "next-step"
        self.assertTrue(installer_case_steps.diagnostic_hint_has_next_command({
            "details": {"nextCommand": command},
            "hint": f"Run `{command}`.",
        }))
        self.assertFalse(installer_case_steps.diagnostic_hint_has_next_command({
            "details": {"nextCommand": command},
            "hint": "Choose a fresh writable path.",
        }))

    def test_active_platform_path_resolves_through_the_product_current_link(self):
        with tempfile.TemporaryDirectory(prefix="journey-active-platform-path-") as temporary:
            root = Path(temporary)
            platform = root / "platform"
            calls = []

            def install(args):
                calls.append(args)
                fake_product_install(args)
                return subprocess.CompletedProcess(args, 0, "", "")

            index = root / "release-index.json"
            index.write_text("{}\n")
            _seed_installed_fixture(platform, launcher="kb-create", index=index,
                                    run_command=install, label="active path fixture")
            self.assertNotIn("--marketplace-npm-url", calls[0])
            config = active_path(platform, "sharedRuntimePaths.kb_kb_config_jsonc.platformPath")
            self.assertTrue(config.is_file())
            self.assertEqual(config.resolve(), (platform / "versions/1.0.0/.kb/kb.config.jsonc").resolve())

    def test_immutable_publish_conflict_assertion_uses_catalogue_and_compares_digests(self):
        package = "@kb-labs/sample"
        version = "1.0.0-cand.abcdef123456"
        with tempfile.TemporaryDirectory(prefix="journey-publish-conflict-") as temporary:
            tarball = Path(temporary) / "sample.tgz"
            tarball.write_bytes(b"changed package bytes")
            local_integrity = "sha512-" + base64.b64encode(
                hashlib.sha512(tarball.read_bytes()).digest()).decode()
            message = installer_case_steps.catalogued_error_message(
                "KB_RELEASE_VERSION_CONFLICT").format(package=package, version=version)
            hint = installer_case_steps.catalogued_error_hint(
                "KB_RELEASE_VERSION_CONFLICT", package=package, version=version)
            result = subprocess.CompletedProcess(
                ["sh", "publish.sh"], 1,
                f"ERROR KB_RELEASE_VERSION_CONFLICT: {message}\n{hint}\n"
                f"Registry digest: sha512-existing; local digest: {local_integrity}.\n", "")

            assert_immutable_publish_conflict(result, package=package, version=version,
                                              changed_tarball=tarball)

            with self.assertRaisesRegex(RuntimeError, "accepted a package version"):
                assert_immutable_publish_conflict(
                    subprocess.CompletedProcess(result.args, 0, result.stdout, ""),
                    package=package, version=version, changed_tarball=tarball)

    def test_provenance_mismatch_assertion_requires_catalogued_refusal_and_unactivated_root(self):
        expected = "a" * 64
        actual = "b" * 64
        with tempfile.TemporaryDirectory(prefix="journey-provenance-refusal-") as temporary:
            install_root = Path(temporary) / "install"
            install_root.mkdir()
            package = "@kb-labs/sample"
            package_path = f"node_modules/{package}"
            values = {"package": package, "field": "digest", "expected": expected,
                      "actual": actual, "packagePath": package_path,
                      "digestVersion": "kb-dist-digest/v1"}
            result = subprocess.CompletedProcess(
                ["kb-create", "install", "--json"], 1,
                kb_create_stream({"ok": False, "error": {
                    "code": "KB_INSTALL_PROVENANCE_MISMATCH",
                    "message": installer_case_steps.catalogued_error_message(
                        "KB_INSTALL_PROVENANCE_MISMATCH").format_map(values),
                    "hint": installer_case_steps.catalogued_error_hint(
                        "KB_INSTALL_PROVENANCE_MISMATCH", **values),
                    "cause": f"expected dist digest {expected}; actual dist digest {actual}",
                    "details": {**values},
                }}, 1), "")

            assert_provenance_mismatch_refusal(
                result, install_root=install_root, package=package,
                expected_dist=expected)

            partial_version = install_root / "versions" / "partial"
            partial_version.mkdir(parents=True)
            with self.assertRaisesRegex(RuntimeError, "created a version root"):
                assert_provenance_mismatch_refusal(
                    result, install_root=install_root, package=package,
                    expected_dist=expected)

    def test_installed_candidate_provenance_compares_executed_package_digests(self):
        with tempfile.TemporaryDirectory(prefix="journey-installed-candidate-provenance-") as temporary:
            root = Path(temporary)
            (root / ".kb/v2").mkdir(parents=True)
            (root / ".kb/v2/installed-provenance.json").write_text(json.dumps({
                "packages": [{"name": "@kb-labs/sample", "version": "1.0.0",
                              "integrity": "sha512-sample", "installedPath": "node_modules/@kb-labs/sample",
                              "sourceRevision": "revision", "contentDigest": "installed-digest"}]}))
            (root / ".kb/v2/receipt.json").write_text(json.dumps({"plan": {"artifacts": [{
                "package": "@kb-labs/sample", "version": "1.0.0",
                "provenance": {"distSha256": "sealed-digest"}}]}}))
            with self.assertRaisesRegex(RuntimeError, "installed executed package dist digests differ"):
                installer_case_steps.verify_installed_candidate_provenance(root)

    def test_installed_candidate_provenance_rejects_missing_shipped_package(self):
        with tempfile.TemporaryDirectory(prefix="journey-installed-missing-package-") as temporary:
            root = Path(temporary)
            (root / ".kb/v2").mkdir(parents=True)
            (root / ".kb/v2/installed-provenance.json").write_text(json.dumps({
                "packages": [{"name": "@kb-labs/sample", "version": "1.0.0",
                              "integrity": "sha512-sample", "installedPath": "node_modules/@kb-labs/sample",
                              "sourceRevision": "revision", "contentDigest": "sample-digest"}]}))
            (root / ".kb/v2/receipt.json").write_text(json.dumps({"plan": {"artifacts": [
                {"package": "@kb-labs/sample", "version": "1.0.0",
                 "provenance": {"distSha256": "sample-digest"}},
                {"package": "@kb-labs/cli-bin", "version": "1.0.0",
                 "provenance": {"distSha256": "cli-digest"}},
            ]}}))
            with self.assertRaisesRegex(RuntimeError, "installed package closure differs"):
                installer_case_steps.verify_installed_candidate_provenance(root)

    def test_journey_steps_resolve_layout_paths_by_identity(self):
        journey_root = Path(__file__).parents[2]
        layout = json.loads((journey_root / "tools/kb-create/v2/contracts/platform-layout.json").read_text())
        journey_modules = journey_root / "e2e/journey"
        violations = journey_layout_path_violations(
            journey_modules, layout, journey_modules / "installed_fixture.py")
        self.assertEqual(violations, [])

        platform_paths = sorted({
            projection["platformPath"]
            for projection in [layout["platformDataRoot"], *layout["sharedRuntimePaths"]]
        })
        self.assertTrue(platform_paths)
        for platform_path in platform_paths:
            write_routes = (
                f"open(root / {platform_path!r}, 'w')",
                f"Path(root / {platform_path!r}).write_text('')",
                f"shutil.copy(source, root / {platform_path!r})",
                f"os.replace(source, root / {platform_path!r})",
                f"subprocess.run(['cp', source, root / {platform_path!r}])",
            )
            for route in write_routes:
                violations_for_route = layout_owned_path_literals(f"def seed(root, source):\n    {route}\n", layout)
                self.assertTrue(violations_for_route,
                                f"write route {route!r} did not detect exact platform path {platform_path!r}")

        owned_literals = platform_paths
        with tempfile.TemporaryDirectory(prefix="journey-layout-rail-") as temp:
            module_root = Path(temp) / "journey"
            nested_steps = module_root / "steps"
            nested_steps.mkdir(parents=True)
            owner_module = module_root / "installed_fixture.py"
            mutation_source = "\n".join(f"OWNED_PATH = {value!r}" for value in owned_literals) + "\n"
            owner_module.write_text(mutation_source)
            (module_root / "test_probe.py").write_text(mutation_source)
            clean_step = nested_steps / "clean.py"
            clean_step.write_text("def step(root):\n    return root\n")
            self.assertEqual(journey_layout_path_violations(module_root, layout, owner_module), [])
            mutated_step = nested_steps / "new_layout_probe.py"
            mutated_step.write_text(mutation_source)
            nested_violations = journey_layout_path_violations(module_root, layout, owner_module)
            self.assertEqual(len(nested_violations), len(owned_literals))
            self.assertIn("steps/new_layout_probe.py", nested_violations[0])

        joined_mutation = "def step(root):\n    return root / \"state\" / \"cache\"\n"
        self.assertTrue(layout_owned_path_literals(joined_mutation, layout),
                        "slash-joined Path segments that form a layout path must make the rail red")

    def test_installation_spelling_matrix_uses_case_verbs_and_scenario_shim_owner(self):
        with tempfile.TemporaryDirectory(prefix="journey-install-spellings-") as temp:
            home = Path(temp)
            install_root = home / "platform"
            active_root = install_root / "versions" / "v1"
            active_root.mkdir(parents=True)
            (install_root / "current").symlink_to("versions/v1", target_is_directory=True)
            launcher = home / ".local" / "bin" / "kb-create"
            launcher.parent.mkdir(parents=True)
            (launcher.parent / "kb").symlink_to(install_root / "current/.kb/v2/bin/kb")
            first_owner = [install_root]
            registry = home / ".local" / "share" / "kb-create" / "gateway-roots.json"
            registry.parent.mkdir(parents=True)
            writer_fixture = Path(__file__).parent / "testdata" / "gateway-roots-schema2.json"
            writer_registry = json.loads(writer_fixture.read_text())
            self.assertEqual(writer_registry["schema"], 2)
            self.assertTrue(writer_registry["roots"][0]["platformRoot"].endswith("/current"))
            installation_id = writer_registry["roots"][0]["installationId"]
            gateway_url = writer_registry["roots"][0]["url"]
            registry.write_bytes(writer_fixture.read_bytes())
            (active_root / ".kb/v2").mkdir(parents=True)
            (active_root / ".kb/v2/receipt.json").write_text(json.dumps({
                "id": "receipt-one", "installationId": installation_id,
                "plan": {"platformChannel": "stable", "serviceGraph": {"platformVersion": "1.2.3"},
                         "request": {"gatewayUrl": gateway_url}},
                "verification": {"hostHealthUrl": gateway_url + "/health"},
            }))
            calls = []

            def run_command(args):
                calls.append(args)
                operation = args[1]
                requested_root = Path(args[args.index("--platform-root") + 1])
                # Model the installed product's already registered installation. The
                # response depends on the command and root, never on the helper's expectation.
                if requested_root not in (install_root, install_root / "current", active_root.resolve()):
                    raise AssertionError(f"unregistered install spelling: {requested_root}")
                if operation == "plan":
                    payload = {"plan": {"request": {"gatewayUrl": gateway_url},
                                         "serviceGraph": {"platformVersion": "1.2.3"}}}
                elif operation == "status":
                    is_installation_spelling = requested_root in {
                        install_root, install_root / "current", active_root.resolve()
                    }
                    payload = {"installation": {"receiptId": "receipt-one", "platformVersion": "1.2.3",
                                                 "platformChannel": "stable"},
                               "shim": {"linked": is_installation_spelling and first_owner[0] == install_root,
                                        "owner": str(first_owner[0].resolve())}}
                elif operation == "update":
                    payload = {"operation": "update", "alreadyUpToDate": True}
                else:
                    raise AssertionError(f"unexpected operation: {operation}")
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": payload}), "")

            expected_spellings = [str(install_root), str(install_root / "current"), str(active_root.resolve())]
            verify_primary_installation_spellings(
                launcher=str(launcher), index=home / "stable-index.json", install_root=install_root,
                run_command=run_command)
            self.assertEqual([call[1] for call in calls], ["plan", "status", "update", "status"] * 3)
            self.assertEqual([call[-1] for call in calls],
                             [spelling for spelling in expected_spellings for _ in (0, 1, 2, 3)])

            calls.clear()
            first_owner[0] = home / "primary-platform"
            (launcher.parent / "kb").unlink()
            (launcher.parent / "kb").symlink_to(first_owner[0] / "current/.kb/v2/bin/kb")
            verify_stable_installation_spellings(
                launcher=str(launcher), index=home / "stable-index.json", install_root=install_root,
                shim_owner_root=first_owner[0], run_command=run_command)
            self.assertEqual([call[1] for call in calls], ["status", "plan", "status", "update", "status"] * 3)
            self.assertEqual([call[-1] for call in calls],
                             [spelling for spelling in expected_spellings for _ in (0, 1, 2, 3, 4)])

            with self.assertRaisesRegex(RuntimeError, "scenario owner"):
                verify_installation_spellings(
                    launcher=str(launcher), index=home / "stable-index.json", install_root=install_root,
                    channel="stable", version="1.2.3", gateway_url=gateway_url,
                    installation_id=installation_id, receipt_id="receipt-one", operations=("plan", "update"),
                    shim_owner_root=home / "secondary", run_command=run_command)

    def test_shim_owner_expectation_uses_the_first_product_owner(self):
        with tempfile.TemporaryDirectory(prefix="journey-shim-owner-") as temp:
            root = Path(temp) / "platform"
            root.mkdir()
            other = Path(temp) / "other"
            other.mkdir()
            owner_result = {"shim": {"linked": True, "owner": str(root.resolve())}}
            other_result = {"shim": {"linked": False, "owner": str(root.resolve())}}
            self.assertTrue(shim_owner_matches(owner_result, install_root=root, expected_owner=root))
            self.assertTrue(shim_owner_matches(other_result, install_root=other, expected_owner=root))
            self.assertFalse(shim_owner_matches(
                {"shim": {"linked": False, "owner": str(root.resolve())}},
                install_root=other, expected_owner=other),
                "mutating owner expectation from linked=true to false must fail")

    def test_foreign_shim_expectation_requires_context_and_ordered_commands(self):
        with tempfile.TemporaryDirectory(prefix="journey-shim-foreign-") as temp:
            root = Path(temp) / "platform"
            link = Path(temp) / "bin" / "kb"
            target = Path(temp) / "removed" / "current" / ".kb/v2/bin/kb"
            hint = (f"The `kb` link '{link}' points to '{target}'. It cannot be mapped to a validated installation, "
                    "so KB Labs considers it foreign and will not change it. Inspect the target first, then run "
                    f"'rm' '--' '{link}' to remove this link and 'kb-create' 'doctor' '--fix' "
                    f"'--platform-root' '{root}' to recreate the shim.")
            data = {"findings": [{"code": "KB_INSTALL_SHIM_DANGLING", "path": str(link), "hint": hint}]}
            assert_foreign_shim_diagnosis(data, hint, link, target, root)
            with self.assertRaisesRegex(RuntimeError, "ordered cleanup/repair"):
                assert_foreign_shim_diagnosis(data, hint.replace(str(target), "wrong target"), link, target, root)

    def test_other_shim_expectation_requires_owner_and_explicit_switch(self):
        with tempfile.TemporaryDirectory(prefix="journey-shim-other-") as temp:
            root = Path(temp) / "platform"
            owner = Path(temp) / "other"
            link = Path(temp) / "bin" / "kb"
            hint = (f"The `kb` link '{link}' points to validated installation '{owner.resolve()}'. "
                    "KB Labs leaves it with that installation. To switch deliberately, inspect the target, "
                    f"run 'rm' '--' '{link}' to remove this link, then run 'kb-create' 'doctor' '--fix' "
                    f"'--platform-root' '{root}' to recreate it for the requested installation.")
            data = {"installation": {"checks": [{"id": "kb-command-shim", "hint": hint}]}}
            assert_other_shim_diagnosis(data, hint, link, owner, root)
            with self.assertRaisesRegex(RuntimeError, "deliberate switch"):
                assert_other_shim_diagnosis(data, hint.replace(str(owner.resolve()), "wrong owner"),
                                            link, owner, root)

    # case: S-025.10
    def test_gateway_index_diagnosis_requires_reason_and_ordered_recovery_commands(self):
        with tempfile.TemporaryDirectory(prefix="journey-gateway-index-diagnosis-") as temp:
            root = Path(temp) / "platform"
            index = Path(temp) / ".kb" / "launcher" / "gateway-roots.json"
            hint = (f"Remove the derived index with 'rm' '--' '{index}', then run "
                    f"'kb-create' 'doctor' '--fix' '--platform-root' '{root}' to rebuild it.")
            error = {"code": "KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE",
                     "message": f"The Gateway address index at {index} cannot be used: unsupported schema 1.",
                     "hint": hint}
            assert_gateway_index_diagnosis({"error": error}, index, root)
            with self.assertRaisesRegex(RuntimeError, "Gateway index diagnostic"):
                assert_gateway_index_diagnosis({"error": {**error, "message": error["message"].replace("unsupported schema 1", "malformed")}},
                                               index, root)

    def test_gateway_index_refusal_reader_accepts_recorded_document_for_apply(self):
        fixtures = Path(__file__).parent / "testdata"
        expected_hint = (
            "Remove the derived index with `'rm' '--' "
            "'/tmp/kb-journey-home-utz9qm1f/.kb/launcher/gateway-roots.json'`, then run `"
            "'kb-create' 'doctor' '--fix' '--platform-root' "
            "'/tmp/kb-journey-home-utz9qm1f/pc001-explicit-gateway-root'` to rebuild it from the installation receipt."
        )
        for command, fixture in (("plan", "gateway-index-plan-refusal.json"),
                                 ("apply", "gateway-index-plan-refusal.json")):
            with self.subTest(command=command):
                expected_exit = int((fixtures / "gateway-index-plan-refusal.exit").read_text().strip())
                result = subprocess.CompletedProcess(["kb-create", command, "--json"], expected_exit,
                                                    (fixtures / fixture).read_text(), "")
                envelope = read_kb_create_cli_result(command, result)
                error = decode_ux_error_result(envelope)
                self.assertEqual(error["code"], "KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE")
                self.assertEqual(error["hint"], expected_hint)
                self.assertEqual(expected_exit, catalogued_exit(error["code"]))
                self.assertEqual(expected_exit, 1)

    def test_s025_gateway_index_refusals_follow_each_command_output_form(self):
        fixtures = Path(__file__).parent / "testdata"
        plan_stdout = (fixtures / "gateway-index-plan-refusal.json").read_text()
        root = Path("/tmp/kb-journey-home-utz9qm1f/pc001-explicit-gateway-root")
        index = Path("/tmp/kb-journey-home-utz9qm1f/.kb/launcher/gateway-roots.json")
        error = json.loads(plan_stdout)["error"]
        document = json.dumps({"ok": False, "error": error})
        outputs = {
            "plan": (plan_stdout, 1),
            "apply": (document, 1),
            "status": (document, 1),
            "doctor": (document, 1),
            "uninstall": (document, 1),
            "rm": ("", 0),
            "doctor-fix": (json.dumps({"ok": True, "data": {"operation": "doctor-fix"}}), 0),
        }
        calls = []

        def fake_runner(args):
            operation = ("rm" if args[0] == "rm" else
                         "doctor-fix" if args[1] == "doctor" and "--fix" in args else args[1])
            stdout, returncode = outputs[operation]
            calls.append((operation, args))
            return subprocess.CompletedProcess(args, returncode, stdout, "")

        for operation in ("plan", "apply", "status", "doctor", "uninstall"):
            args = ["kb-create", operation, "--platform-root", str(root), "--json"]
            if operation in ("plan", "apply"):
                args += ["--index", str(fixtures / "unused-index.json")]
            if operation == "uninstall":
                args.append("--yes")
            refusal = fake_runner(args)
            parsed = read_gateway_index_refusal(refusal, operation, index, root)
            self.assertEqual(parsed["code"], "KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE")
            self.assertEqual(refusal.returncode, catalogued_exit(parsed["code"]))
        self.assertEqual([name for name, _ in calls],
                         ["plan", "apply", "status", "doctor", "uninstall"])
        apply_failure = decode_ux_error_result(read_kb_create_cli_result(
            "apply", subprocess.CompletedProcess(["kb-create", "apply", "--json"],
                                                  outputs["apply"][1], outputs["apply"][0], "")))
        self.assertEqual(apply_failure["code"], "KB_INSTALL_GATEWAY_INDEX_UNAVAILABLE")

        hinted_commands = [shlex.split(command) for command in re.findall(r"`([^`]*)`", error["hint"])]
        remove_argv = next(argv for argv in hinted_commands if argv[:2] == ["rm", "--"])
        self.assertEqual(remove_argv, ["rm", "--", str(index)])
        removed = fake_runner(remove_argv)
        self.assertEqual(removed.returncode, 0)
        repaired = fake_runner(["kb-create", "doctor", "--fix", "--platform-root", str(root), "--json"])
        self.assertEqual(_data(repaired, "doctor fix after removing index")["operation"], "doctor-fix")
        self.assertEqual(calls[-1][0], "doctor-fix")

    def test_install_refusal_is_a_case_fail_with_the_product_envelope(self):
        journey = Journey("local")
        envelope = {"code": "KB_INSTALL_LAYOUT_UNSUPPORTED", "message": "foreign target",
                    "cause": "foreign bytes found", "hint": "choose a fresh writable path"}
        stdout = jsonl.encode_jsonl_records((
            {"ok": False, "error": envelope},
            {"ok": True, "data": None,
             "meta": {"stream": {"terminal": True, "exitCode": 1}}},
        ))

        parsed = installer_case_steps.parse_install_refusal(
            subprocess.CompletedProcess(["kb-create", "install", "--json"], 1, stdout, ""))
        self.assertIsNotNone(parsed)
        message = (f"{parsed['code']}: {parsed['message']}; cause={parsed.get('cause', '')}; "
                   f"hint={parsed.get('hint', '')}")
        journey.step("JSON install progress", "platform.install", lambda: message,
                     cases=["PC-001.17"], details=lambda: {"productEnvelope": parsed})

        result = journey.result()
        self.assertEqual(parsed, envelope)
        terminal_error = jsonl.encode_jsonl_records((
            {"ok": True, "data": {"stage": "apply"}},
            {"ok": False, "error": envelope, "meta": {"stream": {"terminal": True, "exitCode": 1}}},
        ))
        self.assertEqual(installer_case_steps.parse_install_refusal(
            subprocess.CompletedProcess(["kb-create", "install", "--json"], 1, terminal_error, "")), envelope)
        self.assertEqual(result.status, "FAIL")
        self.assertEqual(result.first_failure["name"], "JSON install progress")
        self.assertEqual(result.first_failure["cases"], ["PC-001.17"])
        self.assertEqual(result.first_failure["details"]["productEnvelope"], envelope)
        self.assertEqual(result.case_run["claims"],
                         [{"claimId": "PC-001.17", "kind": "journey", "status": "FAIL"}])

    def test_j52_installer_sequence_attributes_leak_and_keeps_later_rows(self):
        with tempfile.TemporaryDirectory(prefix="journey-host-lifecycle-") as temp:
            root = Path(temp) / "platform"
            active = create_test_install_container(root)
            receipt = active / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(json.dumps({"plan": {"host": {"healthUrl": "http://127.0.0.1:4000/health"}}}))
            state = {"running": False}
            calls = []

            def run_command(args):
                calls.append(args)
                if args[0] == "lsof":
                    if state["running"]:
                        return subprocess.CompletedProcess(args, 0, "p4321\ncMainThread\n", "")
                    return subprocess.CompletedProcess(args, 1, "", "")
                operation = args[1]
                if operation == "status":
                    host = {"state": "running", "pid": 4321} if state["running"] else {"state": "stopped"}
                    payload = {"ok": True, "data": {"host": host}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
                if operation == "start":
                    state["running"] = True
                elif operation == "stop":
                    state["running"] = False
                return subprocess.CompletedProcess(args, 0, '{"ok":true,"data":{}}', "")

            journey = Journey("local")
            journey.step_guard = installer_primary_host_guard(root, "kb-create", run_command)
            journey.step("plan, apply, and verify stable install", "platform.install", lambda: None,
                         cases=["S-181.1"])
            journey.step("plan, apply, and verify canary install", "platform.install", lambda: None,
                         cases=["S-181.2"])
            journey.step("apply a secret through an environment reference", "platform.install",
                         lambda: run_command(["kb-create", "start", "--platform-root", str(root), "--json"]),
                         cases=["S-181.3"])
            def offline_plan():
                if state["running"]:
                    run_command(["kb-create", "stop", "--platform-root", str(root), "--json"])
                self.assertFalse(state["running"], "S-181.4 inherited S-181.3 host state")
                return None
            journey.step("resolve a fresh request from the local artifact cache", "platform.install", offline_plan,
                         cases=["S-181.4"])
            journey.step("continue installer case fixtures", "platform.install", lambda: None,
                         cases=["S-181.5"])

        self.assertEqual([step.status for step in journey.steps], ["PASS", "PASS", "FAIL", "PASS", "PASS"])
        self.assertIn("S-181.3", journey.steps[2].cases)
        self.assertIn("root", journey.steps[2].message)
        self.assertIn("pid 4321", journey.steps[2].message)
        self.assertIn("4000", journey.steps[2].message)
        self.assertFalse(state["running"])
        self.assertEqual([step.name for step in journey.steps], [
            "plan, apply, and verify stable install", "plan, apply, and verify canary install",
            "apply a secret through an environment reference",
            "resolve a fresh request from the local artifact cache", "continue installer case fixtures",
        ])

    def test_nested_fixture_journey_leak_is_attributed_to_its_group_and_rows_are_kept(self):
        with tempfile.TemporaryDirectory(prefix="journey-host-lifecycle-") as temp:
            root = Path(temp) / "platform"
            active = create_test_install_container(root)
            receipt = active / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text(json.dumps({"plan": {"host": {"healthUrl": "http://127.0.0.1:4000/health"}}}))
            state = {"running": False}

            def run_command(args):
                if args[0] == "lsof":
                    if state["running"]:
                        return subprocess.CompletedProcess(args, 0, "p4321\ncMainThread\n", "")
                    return subprocess.CompletedProcess(args, 1, "", "")
                if args[1] == "status":
                    host = {"state": "running", "pid": 4321} if state["running"] else {"state": "stopped"}
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"host": host}}), "")
                state["running"] = args[1] == "start"
                return subprocess.CompletedProcess(args, 0, '{"ok":true,"data":{}}', "")

            def leaking_fixture() -> Journey:
                fixture = Journey("local", "nested-fixture")
                fixture.step("nested claim passes", "platform.install", lambda: None, cases=["S-181.4"],
                             details=lambda: {"evidence": "kept"})
                fixture.blocked("nested claim is blocked", "platform.install", "needs a registry",
                                cases=["S-181.5"])
                run_command(["kb-create", "start", "--platform-root", str(root), "--json"])
                return fixture

            journey = Journey("local")
            journey.step_guard = installer_primary_host_guard(root, "kb-create", run_command)
            run_fixture_group(journey, "offline plan", leaking_fixture)
            run_fixture_group(journey, "clean group", lambda: Journey("local", "clean-fixture"))

        self.assertEqual([(step.name, step.status) for step in journey.steps], [
            ("installer fixture group: offline plan", "FAIL"),
            ("nested claim passes", "PASS"),
            ("nested claim is blocked", "BLOCKED"),
        ])
        self.assertIn("'offline plan' changed primary host run-state", journey.steps[0].message)
        self.assertIn("pid 4321", journey.steps[0].message)
        self.assertEqual(journey.steps[1].details, {"evidence": "kept"})
        self.assertEqual(journey.steps[2].cases, ["S-181.5"])
        self.assertFalse(state["running"])

    def test_nested_fixture_journey_reports_its_claims_when_the_guard_cannot_observe_the_host(self):
        def failing_status(args):
            return subprocess.CompletedProcess(args, 2, '{"ok":false,"error":{"code":"FAKE_FAILURE"}}', "")

        def fixture() -> Journey:
            nested = Journey("local", "nested-fixture")
            nested.step("nested claim still reports", "platform.install", lambda: "product failure",
                        cases=["S-181.4"])
            return nested

        with tempfile.TemporaryDirectory(prefix="journey-host-lifecycle-") as temp:
            journey = Journey("local")
            journey.step_guard = installer_primary_host_guard(Path(temp), "kb-create", failing_status)
            run_fixture_group(journey, "offline plan", fixture)

        self.assertEqual([(step.name, step.status, step.cases) for step in journey.steps], [
            ("installer fixture group: offline plan", "FAIL", []),
            ("nested claim still reports", "FAIL", ["S-181.4"]),
        ])

    # case: S-187.7
    def test_missing_project_request_claims_check_error_and_platform_root_absence(self):
        with tempfile.TemporaryDirectory(prefix="journey-missing-project-install-test-") as temp:
            root = Path(temp)
            platform = root / "platform"
            index = root / "release-index.json"
            index.write_text("{}")
            calls = []
            bin_dir = root / "bin"
            bin_dir.mkdir()
            launcher = bin_dir / "kb-create"
            shim_target = root / "existing-kb"
            shim_target.write_text("existing shim target")
            (bin_dir / "kb").symlink_to(shim_target)
            registry_dir = root / ".kb"
            registry_dir.mkdir()
            registry = registry_dir / "projects.json"
            registry.write_text('{"projects":[{"path":"existing-project"}]}')

            def run_command(args):
                calls.append(args)
                project = args[args.index("--project-root") + 1]
                error = {"code": "KB_INSTALL_INPUT_REQUIRED", "message": "project directory must exist",
                         "hint": f"Create it with 'mkdir' '-p' '{project}' or pass an existing project directory."}
                envelope = {"ok": False, "error": error}
                output = (kb_create_stream(envelope, 2) if args[1] == "install"
                          else json.dumps(envelope))
                return subprocess.CompletedProcess(args, 2, output, "")

            journey = run_missing_project_request_steps(mode="local", launcher=str(launcher), stable_index=index,
                                                        home=root, run_command=run_command)
            self.assertEqual(journey.steps[0].cases, ["S-187.7"])
            self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
            self.assertEqual(calls[0][1:3], ["install", "--json"])
            self.assertEqual(journey.steps[1].cases, ["S-187.8"])
            self.assertEqual(journey.steps[1].status, "PASS", journey.steps[1].message)
            self.assertEqual([call[1] for call in calls], ["install", "plan", "apply"])

    # case: S-039.1
    def test_apply_scenario_claim_checks_single_document_and_receipt_preference(self):
        with tempfile.TemporaryDirectory(prefix="journey-apply-scenario-") as temp:
            root = Path(temp)
            platform = root / "platform"
            index = root / "release-index.json"
            index.write_text("{}")
            calls = []

            def run_command(args):
                calls.append(args)
                receipt = {"plan": {"request": {
                    "platformRoot": args[args.index("--platform-root") + 1],
                    "providerPreferences": {"cache": "state-broker"},
                    "scenarioId": "commit",
                }, "artifacts": []}, "marketplaceInstalls": [
                    {"spec": "@kb-labs/commit@1.2.3", "id": "@kb-labs/commit", "version": "1.2.3", "source": "npm"},
                ]}
                apply_result = {"operation": "apply", "receipt": receipt, "logPath": "/tmp/apply.log"}
                return subprocess.CompletedProcess(args, 0,
                    json.dumps({"ok": True, "data": apply_result}), "")

            with patch.object(installer_case_steps, "unused_loopback_gateway_url",
                              return_value="http://127.0.0.1:4999"):
                journey = run_apply_scenario_step(mode="local", launcher="kb-create", stable_index=index,
                                                  platform_root=platform, registry="http://verdaccio.test",
                                                  run_command=run_command)
            claim = next(step for step in journey.steps if step.cases == ["S-039.1"])
            self.assertEqual(claim.status, "PASS", claim.message)
            self.assertEqual(calls[0], [
                "kb-create", "apply", "--json", "--index", str(index),
                "--platform-root", str(root / "s039-apply-scenario-local"),
                "--service-profile", "default", "--registry", "http://verdaccio.test",
                "--marketplace-npm-url", "http://verdaccio.test",
                "--gateway-url", "http://127.0.0.1:4999",
                "--scenario", "commit",
                "--scenario-answers", '{"cache":"state-broker"}',
            ])

    # case: S-039.1
    def test_apply_scenario_claim_requires_the_configured_npm_fixture_source(self):
        with tempfile.TemporaryDirectory(prefix="journey-apply-scenario-wrong-source-") as temp:
            root = Path(temp)
            apply_root = root / "s039-apply-scenario-local"
            index = root / "release-index.json"
            index.write_text("{}")

            def run_command(args):
                receipt = {"plan": {"request": {
                    "platformRoot": str(apply_root),
                    "providerPreferences": {"cache": "state-broker"},
                    "scenarioId": "commit",
                }, "artifacts": []}, "marketplaceInstalls": [
                    {"spec": "@kb-labs/commit@1.2.3", "id": "@kb-labs/commit",
                     "version": "1.2.3", "source": "registry"},
                ]}
                result = {"operation": "apply", "receipt": receipt, "logPath": "/tmp/apply.log"}
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": result}), "")

            journey = run_apply_scenario_step(
                mode="local", launcher="kb-create", stable_index=index, platform_root=root / "platform",
                registry="http://verdaccio.test", run_command=run_command,
            )
            claim = next(step for step in journey.steps if step.cases == ["S-039.1"])
            self.assertEqual(claim.status, "FAIL")
            self.assertIn("configured journey npm fixture", claim.message)

    def test_commit_scenario_receipt_rejects_release_index_plugin(self):
        receipt = {"plan": {"request": {"scenarioId": "commit"}, "artifacts": [
            {"id": "@kb-labs/commit"},
        ]}, "marketplaceInstalls": [
            {"spec": "@kb-labs/commit@1.2.3", "id": "@kb-labs/commit", "version": "1.2.3", "source": "registry"},
        ]}
        with self.assertRaisesRegex(RuntimeError, "incorrectly resolved from the release index"):
            installer_case_steps.assert_commit_marketplace_receipt(receipt)

    def test_commit_scenario_receipt_requires_requested_spec(self):
        receipt = {"plan": {"request": {"scenarioId": "commit"}, "artifacts": []},
                   "marketplaceInstalls": [{"id": "@kb-labs/commit", "version": "1.2.3", "source": "npm"}]}
        with self.assertRaisesRegex(RuntimeError, "requested spec"):
            installer_case_steps.assert_commit_marketplace_receipt(receipt)

    def test_commit_fixture_receipt_uses_published_version_not_release_index(self):
        receipt = {"marketplaceInstalls": [{"id": "@kb-labs/commit", "spec": "@kb-labs/commit",
                                             "version": "2.120.1", "source": "npm"}]}
        installer_case_steps.assert_commit_fixture_marketplace_receipt(receipt, "2.120.1")
        with self.assertRaisesRegex(RuntimeError, "published npm fixture version"):
            installer_case_steps.assert_commit_fixture_marketplace_receipt(receipt, "2.120.2")
        wrong_source = {"marketplaceInstalls": [{**receipt["marketplaceInstalls"][0], "source": "registry"}]}
        with self.assertRaisesRegex(RuntimeError, "published npm fixture version"):
            installer_case_steps.assert_commit_fixture_marketplace_receipt(wrong_source, "2.120.1")

    def test_apply_shim_owner_uses_the_canonical_platform_root(self):
        with tempfile.TemporaryDirectory(prefix="journey-apply-shim-owner-") as temp:
            root = Path(temp)
            installer_case_steps.assert_apply_shim_owner(
                {"shim": {"linked": True, "owner": str(root.resolve())}}, root)
            with self.assertRaisesRegex(RuntimeError, "canonical platform root"):
                installer_case_steps.assert_apply_shim_owner(
                    {"shim": {"linked": False, "owner": str(root.resolve())}}, root)

    def test_isolated_apply_launcher_has_a_private_empty_shim_path(self):
        with tempfile.TemporaryDirectory(prefix="journey-isolated-apply-launcher-") as temp:
            root = Path(temp)
            source = root / "source" / "kb-create"
            source.parent.mkdir()
            source.write_bytes(b"candidate launcher")
            source.chmod(0o755)
            isolated_directory = root / "isolated-home" / ".local" / "bin"

            isolated = installer_case_steps.isolated_apply_launcher(source, isolated_directory)

            self.assertEqual(Path(isolated).read_bytes(), source.read_bytes())
            self.assertTrue(Path(isolated).stat().st_mode & 0o111)
            self.assertEqual(Path(isolated).parent, isolated_directory)
            shim = isolated_directory / "kb"
            self.assertFalse(shim.exists())
            self.assertFalse(shim.is_symlink())

    # case: S-039.1
    def test_apply_scenario_claim_rejects_receipt_with_wrong_provider(self):
        with tempfile.TemporaryDirectory(prefix="journey-apply-scenario-wrong-") as temp:
            root = Path(temp)
            platform = root / "platform"
            apply_root = root / "s039-apply-scenario-local"
            index = root / "release-index.json"
            index.write_text("{}")

            def run_command(args):
                apply_result = {"operation": "apply", "receipt": {"plan": {"request": {
                    "platformRoot": str(apply_root), "providerPreferences": {"cache": "other"},
                }}}, "logPath": "/tmp/apply.log"}
                return subprocess.CompletedProcess(args, 0,
                    json.dumps({"ok": True, "data": apply_result}), "")

            journey = run_apply_scenario_step(mode="local", launcher="kb-create", stable_index=index,
                                              platform_root=platform, registry="http://verdaccio.test",
                                              run_command=run_command)
            claim = next(step for step in journey.steps if step.cases == ["S-039.1"])
            self.assertEqual(claim.status, "FAIL")
            self.assertIn("selected cache provider", claim.message)

    # case: S-039.4
    def test_invalid_request_claim_checks_field_repair_hint_and_preserves_state(self):
        with tempfile.TemporaryDirectory(prefix="journey-invalid-request-") as temp:
            root = Path(temp)
            platform = root / "platform"
            platform.mkdir()
            (platform / "receipt.json").write_text("unchanged\n")
            index = root / "index.json"
            index.write_text("{}")
            calls = []
            requests = []

            def run_command(args):
                calls.append(args)
                index_path = args[args.index("--index") + 1]
                request_path = args[args.index("--input") + 1]
                requests.append(json.loads(Path(request_path).read_text()))
                error = {"code": "KB_INSTALL_INPUT_REQUIRED", "message": "request is invalid",
                         "hint": (f"Correct platformRoot in request file '{request_path}', then retry: "
                                  f"kb-create apply --index '{index_path}' --input '{request_path}' --json")}
                return subprocess.CompletedProcess(args, 2,
                    json.dumps({"ok": False, "error": error}), "")

            journey = run_invalid_request_step(mode="local", launcher="kb-create", stable_index=index,
                                               platform_root=platform, run_command=run_command)

            claim = next(step for step in journey.steps if step.cases == ["S-039.4"])
            self.assertEqual(claim.status, "PASS", claim.message)
            self.assertEqual(calls[0][1:3], ["apply", "--json"])
            self.assertEqual(requests[0]["platformRoot"], "")

    def test_apply_result_helper_decodes_single_result_document(self):
        result = subprocess.CompletedProcess(["kb-create", "apply", "--json"], 0,
            '{"ok":true,"data":{"operation":"apply","receipt":{},"logPath":"/tmp/apply.log"}}', "")
        self.assertEqual(_data(result, "apply")['operation'], "apply")

    def test_gateway_offset_assertion_checks_only_gateway_and_preserves_service_metadata(self):
        plan = {"serviceGraph": {"services": [{"id": "gateway", "port": 4100},
                                               {"id": "marketplace", "port": 5070}]},
                "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                    "serviceTransport": {"services": {
                        "gateway": {"url": "http://127.0.0.1:4100"},
                        "marketplace": {"url": "http://127.0.0.1:5070"},
                    }},
                })}]}
        assert_root_offset(plan, {"gateway": 4000, "marketplace": 5070},
                           {"gateway": "http://127.0.0.1:4000",
                            "marketplace": "http://127.0.0.1:5070"}, 100, "secondary root")
        plan["serviceGraph"]["services"][1]["port"] = 5270
        with self.assertRaisesRegex(RuntimeError, "service graph metadata"):
            assert_root_offset(plan, {"gateway": 4000, "marketplace": 5070},
                               {"gateway": "http://127.0.0.1:4000",
                                "marketplace": "http://127.0.0.1:5070"}, 100, "secondary root")

    def test_root_offset_preserves_external_transport_urls(self):
        plan = {"serviceGraph": {"services": [{"id": "gateway", "port": 4100},
                                               {"id": "marketplace", "port": 5070}]},
                "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                    "serviceTransport": {"services": {
                        "gateway": {"url": "http://127.0.0.1:4100"},
                        "marketplace": {"url": "http://127.0.0.1:5070"},
                        "marketplace-registry": {"url": "http://127.0.0.1:5071"},
                    }},
                })}]}
        base_ports = {"gateway": 4000, "marketplace": 5070}
        base_transport = {"gateway": "http://127.0.0.1:4000",
                          "marketplace": "http://127.0.0.1:5070",
                          "marketplace-registry": "https://registry.example.test:5071/api"}

        plan["configPatches"][0]["json"] = json.dumps({"serviceTransport": {"services": {
            "gateway": {"url": "http://127.0.0.1:4100"},
            "marketplace": {"url": "http://127.0.0.1:5070"},
            "marketplace-registry": {"url": "https://registry.example.test:5071/api"},
        }}})

        assert_root_offset(plan, base_ports, base_transport, 100, "secondary root")

        plan["configPatches"].append({
            "path": "/platform/adapterOptions/serviceTransport/services/marketplace-registry/url",
            "json": '"https://changed.example.test:5071/api"',
        })
        with self.assertRaisesRegex(RuntimeError, "service transport URLs changed"):
            assert_root_offset(plan, base_ports, base_transport, 100, "secondary root")

    def test_service_transport_urls_include_nested_plan_overrides(self):
        plan = {"configPatches": [
            {"path": "/platform/adapterOptions", "json": json.dumps({"serviceTransport": {"services": {
                "gateway": {"url": "http://127.0.0.1:4000"},
                "marketplace-registry": {"url": "https://registry.example.test:5071/api"},
            }}})},
            {"path": "/platform/adapterOptions/serviceTransport/services/marketplace-registry/url",
             "json": '"https://override.example.test:5071/api"'},
        ]}
        self.assertEqual(service_transport_urls(plan)["marketplace-registry"],
                         "https://override.example.test:5071/api")

    def test_service_transport_ports_rejects_missing_transport_config(self):
        with self.assertRaisesRegex(RuntimeError, "omitted service transport URLs"):
            service_transport_ports({"serviceGraph": {"services": [{"id": "gateway", "port": 4000}]}})

    # case: PC-001.13, PC-001.14, PC-001.15
    def test_lifecycle_port_assertion_rejects_service_or_transport_drift(self):
        before = {"serviceGraph": {"services": [{"id": "gateway", "port": 4100},
                                                {"id": "marketplace", "port": 5170}]},
                  "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                      "serviceTransport": {"services": {
                          "gateway": {"url": "http://127.0.0.1:4100"},
                          "marketplace": {"url": "http://127.0.0.1:5170"},
                      }},
                  })}]}
        assert_service_ports_preserved(before, before, "update")
        changed_service = deepcopy(before)
        changed_service["serviceGraph"]["services"][1]["port"] += 1
        with self.assertRaisesRegex(RuntimeError, "service graph ports"):
            assert_service_ports_preserved(before, changed_service, "rollback")
        changed_transport = deepcopy(before)
        transport = json.loads(changed_transport["configPatches"][0]["json"])
        transport["serviceTransport"]["services"]["marketplace"]["url"] = "http://127.0.0.1:5171"
        changed_transport["configPatches"][0]["json"] = json.dumps(transport)
        with self.assertRaisesRegex(RuntimeError, "service transport ports"):
            assert_service_ports_preserved(before, changed_transport, "restart")

    def test_json_custom_scenario_install_claim_checks_project_registry_and_cleans_host(self):
        with tempfile.TemporaryDirectory(prefix="journey-json-install-project-") as temp:
            root = Path(temp)
            platform = root / "platform"
            project = root / "project"
            index = root / "index.json"
            index.write_text("{}")
            calls = []
            host_running = False
            last_install_root = platform

            def run_command(args, **kwargs):
                nonlocal host_running, last_install_root
                calls.append(args)
                if args[1] in {"start", "install"}:
                    host_running = True
                elif args[1] == "stop":
                    host_running = False
                if args[1] == "install":
                    install_root = Path(args[args.index("--platform-root") + 1])
                    last_install_root = install_root
                    self.assertTrue(install_root.is_dir(), "JSON installer fixture root must exist before install")
                    try:
                        active = active_platform_root(install_root)
                    except FileNotFoundError:
                        active = create_test_install_container(install_root)
                    receipt_path = active / ".kb/v2/receipt.json"
                    first_install = not receipt_path.exists()
                    previous_receipt = None
                    if receipt_path.exists():
                        previous_receipt = json.loads(receipt_path.read_text())
                        selected = args[args.index("--project-root") + 1] if "--project-root" in args else ""
                        selected_path = str(Path(selected).absolute()) if selected else ""
                        if selected and selected_path not in {
                                previous_receipt.get("projectSelectedPath"),
                                previous_receipt.get("projectCanonicalPath")}:
                            refusal = ('{"ok":false,"error":{"code":"KB_INSTALL_PROJECT_SELECTION_CHANGED",'
                                '"area":"install","stage":"resolve","severity":"error",'
                                '"retryable":false,"message":"The selected project path spelling differs from the project selection recorded by this installation.",'
                                "\"hint\":\"Run `'kb' 'auth' 'login' '--gateway-url' 'URL' '--email' 'EMAIL'`, "
                                "then `'kb' 'project' 'add' 'PATH'`, then `'kb' 'project' 'show' 'PATH'`.\","
                                '"correlationId":"fixture"}}')
                            return subprocess.CompletedProcess(args, 2,
                                kb_create_stream(json.loads(refusal), 2), "")
                    active_root = active_platform_root(install_root)
                    (active_root / ".kb/v2/bin").mkdir(parents=True, exist_ok=True)
                    selected = args[args.index("--project-root") + 1] if "--project-root" in args else ""
                    selected_path = str(Path(selected).absolute()) if selected else ""
                    canonical_path = str(Path(selected).resolve()) if selected else ""
                    receipt_data = {"schema": "kb.create.receipt/v3", "projectSelectedPath": selected_path,
                                    "projectCanonicalPath": canonical_path,
                                    "projectId": "prj_0123456789abcdef" if selected else "",
                                    "plan": {"request": {
                        "platformRoot": str(install_root),
                        "projectRoot": selected}},
                        "verification": {"hostHealthUrl": "http://127.0.0.1:45678/health"}}
                    if previous_receipt and previous_receipt.get("projectId"):
                        for field in ("projectSelectedPath", "projectCanonicalPath", "projectId"):
                            receipt_data[field] = previous_receipt[field]
                    (active_root / ".kb/v2/receipt.json").write_text(json.dumps(receipt_data))
                    (active_root / ".kb/v2/bin/kb").write_text("fixture")
                    if first_install and "--project-root" in args:
                        selected_path = canonical_path
                        registry_path = installed_path(install_root, "sharedStateDirectory", layout_value("kbHomeDirectory"), "projects.json")
                        registry_path.parent.mkdir(parents=True, exist_ok=True)
                        entries = json.loads(registry_path.read_text()).get("projects", []) if registry_path.exists() else []
                        entries.append({"id": "prj_0123456789abcdef", "path": selected_path})
                        registry_path.write_text(json.dumps({"projects": entries}))
                    if "--secret-env" in args:
                        selected_path = str(Path(args[args.index("--project-root") + 1]).resolve())
                        registry_path = installed_path(install_root, "sharedStateDirectory", layout_value("kbHomeDirectory"), "projects.json")
                        registry_path.parent.mkdir(parents=True, exist_ok=True)
                        registry_path.write_text(json.dumps({"projects": [{"id": "prj_0123456789abcdef", "path": selected_path}]}))
                        return subprocess.CompletedProcess(args, 0,
                            "First administrator credentials (shown once)\nPassword: x18-journey-first-admin\n"
                            f"Verification: project registered. Next: run `'kb-create' 'status'` and "
                            f"`'kb' 'project' 'show' '{selected_path}'`.\n", "")
                    result_data = {"operation": "apply" if not first_install else "install", "receipt": receipt_data}
                    result = {"ok": True, "data": result_data}
                    if args[1] == "install":
                        result["meta"] = {"stream": {"result": True}}
                    output = kb_create_stream(result, 0) if args[1] == "install" else json.dumps(result)
                    return subprocess.CompletedProcess(args, 0, output, "")
                if args[1] == "update":
                    return subprocess.CompletedProcess(args, 0,
                        '{"ok":true,"data":{"ok":true,"alreadyUpToDate":true}}', "")
                if args[1] == "apply":
                    error = ('{"ok":false,"error":{"code":"KB_INSTALL_PROJECT_SELECTION_CHANGED",'
                        '"area":"install","stage":"resolve","severity":"error",'
                        '"retryable":false,"message":"The selected project path spelling differs from the project selection recorded by this installation.",'
                        "\"hint\":\"Run `'kb' 'auth' 'login' '--gateway-url' 'URL' '--email' 'EMAIL'`, "
                        "then `'kb' 'project' 'add' 'PATH'`, then `'kb' 'project' 'show' 'PATH'`.\","
                        '"correlationId":"fixture"}}')
                    return subprocess.CompletedProcess(args, 2, error, "")
                if args[1] == "project":
                    if len(args) > 2 and args[2] == "show":
                        registry_path = installed_path(last_install_root, "sharedStateDirectory", layout_value("kbHomeDirectory"), "projects.json")
                        projects = json.loads(registry_path.read_text()).get("projects", []) if registry_path.exists() else []
                        project = next((entry for entry in projects
                                        if entry.get("path") == str(Path(args[3]).resolve())), None)
                        if project is None and projects:
                            project = projects[-1]
                        project = project or {"id": "prj_0123456789abcdef", "path": str(Path(args[3]).resolve())}
                        return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                            "project": project}}), "")
                    if len(args) > 2 and args[2] == "add":
                        selected_path = str(Path(args[3]).resolve())
                        registry_path = installed_path(last_install_root, "sharedStateDirectory", layout_value("kbHomeDirectory"), "projects.json")
                        registry_path.parent.mkdir(parents=True, exist_ok=True)
                        entries = []
                        if registry_path.exists():
                            entries = json.loads(registry_path.read_text()).get("projects", [])
                        if not any(entry.get("path") == selected_path for entry in entries):
                            entries.append({"id": "prj_0123456789abcdef", "path": selected_path})
                        registry_path.write_text(json.dumps({"projects": entries}))
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "project": {"id": "prj_0123456789abcdef", "path": str(Path(args[3]).resolve())},
                        "alreadyExisted": True}}), "")
                if args[1] == "status":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "host": {"state": "running" if host_running else "stopped"},
                        "running": host_running, "reachable": host_running}}), "")
                if args[1] == "auth":
                    if kwargs.get("input") != "x18-journey-first-admin\n":
                        return subprocess.CompletedProcess(args, 1, "", "missing password stdin")
                    session_path = Path.home() / ".kb/session.json"
                    session_path.parent.mkdir(parents=True, exist_ok=True)
                    session_path.write_text("{}")
                    return subprocess.CompletedProcess(args, 0, "Logged in.\n", "")
                return subprocess.CompletedProcess(args, 0, '{"ok":true,"data":{}}', "")

            isolated_home = root / "home"
            with patch.dict(os.environ, {"HOME": str(isolated_home),
                                        "KB_JOURNEY_RUNNER_SELECTOR": "agent:commit"}):
                journey = run_json_install_project_step(mode="local", launcher="kb-create", stable_index=index,
                                                        platform_root=platform, project_root=project,
                                                        run_command=run_command)
            self.assertEqual(journey.steps[0].cases, ["S-187.6"])
            self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
            self.assertEqual(journey.steps[1].cases, ["S-124.14"])
            self.assertEqual(journey.steps[1].status, "PASS", journey.steps[1].message)
            self.assertEqual(journey.steps[2].cases, ["S-187.11"])
            self.assertEqual(journey.steps[2].status, "PASS", journey.steps[2].message)
            self.assertEqual(journey.steps[3].cases, ["S-187.12"])
            self.assertEqual(journey.steps[3].status, "PASS", journey.steps[3].message)
            self.assertEqual(journey.steps[4].cases, ["S-187.9"])
            self.assertEqual(journey.steps[4].status, "PASS", journey.steps[4].message)
            install_args = calls[0]
            self.assertIn("--json", install_args)
            self.assertEqual(install_args[install_args.index("--scenario") + 1], "custom")
            self.assertEqual(install_args[install_args.index("--project-root") + 1], str(project))
            self.assertIn("update", [call[1] for call in calls])
            update_args = next(call for call in calls if call[1] == "update")
            self.assertEqual(update_args[1], "update")
            self.assertEqual(update_args[update_args.index("--input") + 1], str(platform.parent / "s187-receipt-request.json"))
            with patch.dict(os.environ, {"HOME": str(isolated_home),
                                         "KB_JOURNEY_RUNNER_SELECTOR": "agent-secured:commit"}, clear=True), \
                    patch.object(installer_case_steps, "evidence_run_command", run_command):
                secured_journey = run_json_install_project_step(mode="secured", launcher="kb-create", stable_index=index,
                                                                platform_root=platform, project_root=project,
                                                                run_command=run_command,
                                                                secret_value="x18-journey-first-admin")
            secured_step = next(step for step in secured_journey.steps if "secured first install" in step.name)
            self.assertEqual(secured_step.cases, ["S-187.10", "S-187.11", "S-187.12"])
            self.assertEqual(secured_step.status, "PASS", secured_step.message)
            self.assertFalse((isolated_home / ".kb/session.json").exists())
            self.assertFalse((platform.parent / "s187-secured" / "state" / "home" / "session.json").exists())

    def test_installer_fixture_cleanup_stops_running_host_before_removing_root(self):
        with tempfile.TemporaryDirectory(prefix="journey-installer-cleanup-") as temp:
            root = Path(temp) / "platform"
            receipt = root / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            move_test_platform_into_container(root)
            calls = []
            running = True

            def run_command(args):
                nonlocal running
                calls.append(args[1])
                if args[1] == "stop":
                    running = False
                payload = {"running": running, "host": {"state": "running" if running else "stopped"}} if args[1] == "status" else {}
                return subprocess.CompletedProcess(args, 0,
                    json.dumps({"ok": True, "data": payload}), "")

            cleanup_installer_fixture_root(root, "kb-create", run_command)

        self.assertEqual(calls, ["status", "stop", "status", "uninstall"])
        self.assertFalse(root.exists())

    def test_fixture_cleanup_failure_is_recorded_with_the_step_failure(self):
        with tempfile.TemporaryDirectory(prefix="journey-installer-cleanup-failure-") as temp:
            root = Path(temp) / "platform"
            receipt = root / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            receipt.write_text("{}")
            move_test_platform_into_container(root)

            def fail_cleanup(args):
                raise RuntimeError(f"cleanup {args[1]} failed")

            journey = Journey("local", "fixture-cleanup-preserves-step-failure")
            step_error = RuntimeError("S-023.17 lifecycle assertion failed")

            def fail_step():
                try:
                    raise step_error
                finally:
                    cleanup_installer_fixture_root(root, "kb-create", fail_cleanup)

            journey.step("isolated installer lifecycle", "platform.install", fail_step, cases=["S-023.17"])

        result = journey.steps[-1]
        self.assertEqual(result.status, "FAIL")
        self.assertIn("S-023.17 lifecycle assertion failed", result.message)
        self.assertIn("fixture cleanup also failed: cleanup status failed", result.message)
        self.assertEqual(step_error.args[0], result.message)

    def test_offline_plan_step_primes_and_uses_its_own_root_cache(self):
        with tempfile.TemporaryDirectory(prefix="journey-offline-plan-") as temp:
            root = Path(temp)
            platform_root = root / "primary-platform"
            platform_root.mkdir()
            index = root / "release-index.json"
            index.write_text("{}")
            calls = []

            def run_command(args):
                calls.append(args)
                if args[1] == "status":
                    payload = {"ok": True, "data": {"host": {"state": "stopped"},
                              "running": False, "reachable": False}}
                elif args[1] == "apply":
                    platform_root = Path(args[args.index("--platform-root") + 1])
                    active = platform_root / layout_value("versionRoots.path") / "fixture-version"
                    active.mkdir(parents=True)
                    (platform_root / layout_value("currentLink")).symlink_to(
                        Path(layout_value("versionRoots.path")) / "fixture-version")
                    payload = {"ok": True, "data": {"operation": "apply"}}
                else:
                    payload = {"ok": True, "data": {"plan": {"request": {"source": "offline"},
                              "artifacts": [{"resolvedFrom": "cache"}]}}}
                output = json.dumps(payload)
                return subprocess.CompletedProcess(args, 0, output, "")

            journey = run_offline_plan_step(mode="local", launcher="kb-create", stable_index=index,
                                            platform_root=platform_root, run_command=run_command)
            cache_root = root / "s181-offline-root"
            physical_version = (cache_root / layout_value("versionRoots.path") / "fixture-version").resolve(strict=True)

        self.assertEqual(journey.steps[0].cases, ["S-181.4"])
        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertEqual([call[1] for call in calls], ["status", "apply", "plan", "plan", "plan", "status"])
        self.assertNotIn("--offline", calls[1])
        self.assertTrue(all("--offline" in call for call in calls[2:5]))
        self.assertEqual(calls[1][calls[1].index("--platform-root") + 1], str(cache_root))
        self.assertEqual(calls[2][calls[2].index("--platform-root") + 1], str(cache_root))
        self.assertEqual(calls[3][calls[3].index("--platform-root") + 1],
                         str(cache_root / layout_value("currentLink")))
        self.assertEqual(calls[4][calls[4].index("--platform-root") + 1], str(physical_version))

    def test_offline_generated_secret_journey_reuses_provisioned_cache_and_reports_missing_artifact(self):
        from journey_selection import JourneySelection, use_journey_selection

        with tempfile.TemporaryDirectory(prefix="journey-offline-generated-secret-") as temp:
            gateway_url = "http://127.0.0.1:43817"
            parent = Path(temp)
            platform_root = parent / "main-root"
            platform_root.mkdir()
            root = parent / "s181-offline-generated-secret-root"
            index = parent / "release-index.json"
            artifacts = [
                {"id": "platform", "kind": "platform", "package": "@kb/platform", "version": "2.0.0",
                 "sha256": hashlib.sha256(b"package-tarball").hexdigest(), "resolvedUrl": "https://fixture.test/platform.tgz"},
                {"id": "kb-create", "kind": "binary", "sha256": hashlib.sha256(b"binary").hexdigest(),
                 "resolvedUrl": "https://fixture.test/kb-create", "target": "bin/kb-create"},
            ]
            index.write_text(json.dumps({
                "channels": {"stable": "2.0.0"},
                "platforms": [{"version": "2.0.0", "config": [], "members": [{"config": [
                    {"id": "gateway.jwtSecret", "secret": True, "generate": True},
                    {"id": "gateway.bootstrap.password", "secret": True, "generate": True},
                ]}]}],
            }))
            payloads = {item["sha256"]: data for item, data in zip(artifacts, (b"package-tarball", b"binary"))}
            running = False
            calls = []

            def command(args, *, timeout=300):
                nonlocal running
                calls.append((list(args), timeout))
                operation = args[1]
                target_root = Path(args[args.index("--platform-root") + 1])
                if operation == "install" and "--offline" not in args:
                    self.assertIn("--secret-env", args)
                    (target_root / layout_value("ownershipRecord")).write_text("fixture owner\n")
                    package_manager = target_root / layout_value("packageManagerStateDirectories.installer.path")
                    package_manager.mkdir(parents=True)
                    cache = target_root / layout_value("sharedRuntimePaths.kb_v2_cache.statePath")
                    for artifact in artifacts:
                        digest = artifact["sha256"]
                        path = (cache / "binaries" / digest if artifact.get("kind") == "binary"
                                else cache / "packages" / f"{digest}.tgz")
                        path.parent.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(payloads[digest])
                    (target_root / layout_value("currentLink")).symlink_to("versions/provisioned")
                    (target_root / "versions/provisioned/.kb/v2").mkdir(parents=True)
                    running = True
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "install" and "--offline" in args:
                    self.assertEqual({path.name for path in target_root.iterdir()},
                                     {layout_value("ownershipRecord"), layout_value("sharedStateDirectory")})
                    state = target_root / layout_value("sharedStateDirectory")
                    self.assertTrue((target_root / layout_value("packageManagerStateDirectories.installer.path")).is_dir())
                    self.assertTrue((state / "cache/packages" / f"{artifacts[0]['sha256']}.tgz").is_file())
                    self.assertTrue((state / "cache/binaries" / artifacts[1]["sha256"]).is_file())
                    active = target_root / "versions/active"
                    (active / ".kb/v2").mkdir(parents=True)
                    (target_root / layout_value("currentLink")).symlink_to("versions/active")
                    receipt_artifacts = [{"id": item["id"], "resolvedFrom": "cache", "resolvedUrl": ""}
                                         for item in artifacts]
                    (active / ".kb/v2/receipt.json").write_text(json.dumps({"plan": {
                        "request": {"platformRoot": str(target_root.resolve()), "source": "offline"},
                        "artifacts": receipt_artifacts}}))
                    secret_state = active / layout_value("sharedRuntimePaths.kb_v2_secret-state_json.platformPath")
                    secret_state.parent.mkdir(parents=True, exist_ok=True)
                    secret_state.write_text(json.dumps({"requirements": {
                        "gateway.jwtSecret": "generated fixture value"}}))
                    running = True
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "apply" and "--offline" in args:
                    cache = target_root / layout_value("sharedRuntimePaths.kb_v2_cache.statePath")
                    if not (cache / "packages" / f"{artifacts[0]['sha256']}.tgz").is_file():
                        return subprocess.CompletedProcess(args, 2, "fixture diagnostic", "")
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "stop":
                    running = False
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "uninstall":
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "status":
                    return subprocess.CompletedProcess(args, 0, "", "")
                raise AssertionError(f"unexpected installer journey command: {args}")

            def json_command(_runner, args, _label):
                if args[1] == "plan":
                    calls.append((list(args), 300))
                    return {"plan": {"artifacts": artifacts}}
                result = _runner(args)
                if args[1] == "status":
                    return {"host": {"state": "running" if running else "stopped"}}
                return {"operation": args[1]}

            def data(result, _label):
                return {"operation": "uninstall" if result.args[1] == "uninstall" else "apply"}

            def diagnostic(result, _label):
                self.assertEqual(result.returncode, 2)
                error = {"code": "KB_INSTALL_OFFLINE_ARTIFACT_MISSING", "details": {
                    "artifact": artifacts[0]["id"], "cachePath": str(
                        root.resolve() / layout_value("sharedRuntimePaths.kb_v2_cache.statePath") / "packages" /
                        f"{artifacts[0]['sha256']}.tgz")}}
                return {"ok": False, "error": error}, error

            selection = JourneySelection(
                requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
                prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset(),
                runner_selector="service-local:explore", requested_runners="service-local:explore")
            with use_journey_selection(selection), \
                    patch.object(installer_case_steps, "_json_command", side_effect=json_command), \
                    patch.object(installer_case_steps, "_data", side_effect=data), \
                    patch.object(installer_case_steps, "_diagnostic", side_effect=diagnostic), \
                    patch.object(installer_case_steps, "unused_loopback_gateway_url", return_value=gateway_url):
                journey = run_offline_generated_secret_install_step(
                    mode="local", launcher="kb-create", stable_index=index,
                    platform_root=platform_root, run_command=command)

        self.assertEqual(journey.steps[0].cases, ["S-181.7"])
        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertEqual([args[1] for args, _ in calls],
                         ["plan", "install", "status", "stop", "install", "apply", "apply", "status", "stop", "uninstall"])
        self.assertTrue(all(timeout == 1200 for args, timeout in calls if args[1] in {"install", "apply"}))
        for args, _ in calls:
            if args[1] in {"plan", "install", "apply"}:
                self.assertIn("--gateway-url", args)
                self.assertEqual(args[args.index("--gateway-url") + 1], gateway_url)
        install_calls = [args for args, _ in calls if args[1] == "install"]
        self.assertNotIn("--offline", install_calls[0])
        self.assertIn("--offline", install_calls[1])
        self.assertEqual(install_calls[1][-2:], ["--secret-env", "gateway.bootstrap.password=KB_JOURNEY_ADMIN_PASSWORD"])
        self.assertTrue(all("--offline" in args for args, _ in calls if args[1] == "apply"))

    def test_offline_cache_receipt_rejects_online_source_fallback(self):
        with self.assertRaisesRegex(RuntimeError, "cache-only offline resolution"):
            installer_case_steps.assert_offline_cache_receipt({"plan": {
                "request": {"source": "registry"},
                "artifacts": [{"resolvedFrom": "cache"}],
            }}, "fixture")
        with self.assertRaisesRegex(RuntimeError, "cache-only offline resolution"):
            installer_case_steps.assert_offline_cache_receipt({"plan": {
                "request": {"source": "offline"},
                "artifacts": [{"resolvedFrom": "registry", "resolvedUrl": "https://fixture.test/pkg.tgz"}],
            }}, "fixture")

    def test_offline_generated_secret_journey_cleans_partial_provisioning_and_keeps_original_failure(self):
        from journey_selection import JourneySelection, use_journey_selection

        with tempfile.TemporaryDirectory(prefix="journey-offline-generated-secret-failure-") as temp:
            parent = Path(temp)
            main_root = parent / "main-root"
            main_root.mkdir()
            index = parent / "release-index.json"
            index.write_text(json.dumps({
                "channels": {"stable": "2.0.0"},
                "platforms": [{"version": "2.0.0", "config": [], "members": [{"config": [
                    {"id": "gateway.jwtSecret", "secret": True, "generate": True},
                ]}]}],
            }))
            artifact = {"id": "platform", "kind": "platform", "package": "@kb/platform",
                        "sha256": hashlib.sha256(b"package").hexdigest(),
                        "resolvedUrl": "https://fixture.test/platform.tgz"}
            running = False
            calls = []

            def command(args, *, timeout=300):
                nonlocal running
                calls.append(args[1])
                operation = args[1]
                root = Path(args[args.index("--platform-root") + 1])
                if operation == "install":
                    (root / layout_value("ownershipRecord")).write_text("fixture owner\n")
                    package_manager = root / layout_value("packageManagerStateDirectories.installer.path")
                    package_manager.mkdir(parents=True)
                    (root / "versions/provisioned/.kb/v2").mkdir(parents=True)
                    (root / layout_value("currentLink")).symlink_to("versions/provisioned")
                    (root / layout_value("currentLink") / ".kb/v2/receipt.json").write_text("{}")
                    running = True
                    return subprocess.CompletedProcess(args, 2, "provision failure", "")
                if operation == "status":
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "stop":
                    running = False
                    return subprocess.CompletedProcess(args, 0, "", "")
                if operation == "uninstall":
                    return subprocess.CompletedProcess(args, 0, "", "")
                raise AssertionError(f"unexpected cleanup command: {args}")

            def json_command(_runner, args, _label):
                if args[1] == "plan":
                    return {"plan": {"artifacts": [artifact]}}
                _runner(args)
                if args[1] == "status":
                    return {"host": {"state": "running" if running else "stopped"}}
                return {"operation": args[1]}

            def data(result, _label):
                if result.args[1] == "install":
                    raise RuntimeError("original online provisioning failure")
                return {"operation": "uninstall"}

            selection = JourneySelection(
                requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
                prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset(),
                runner_selector="service-local:explore", requested_runners="service-local:explore")
            with use_journey_selection(selection), \
                    patch.object(installer_case_steps, "_json_command", side_effect=json_command), \
                    patch.object(installer_case_steps, "_data", side_effect=data):
                journey = run_offline_generated_secret_install_step(
                    mode="local", launcher="kb-create", stable_index=index,
                    platform_root=main_root, run_command=command)

        self.assertEqual(journey.steps[0].status, "FAIL")
        self.assertIn("original online provisioning failure", journey.steps[0].message)
        self.assertNotIn("cleanup failed", journey.steps[0].message)
        self.assertEqual(calls, ["install", "status", "stop", "uninstall"])

    def test_offline_generated_secret_journey_preserves_root_when_stop_fails(self):
        from journey_selection import JourneySelection, use_journey_selection

        with tempfile.TemporaryDirectory(prefix="journey-offline-generated-secret-stop-failure-") as temp:
            parent = Path(temp)
            main_root = parent / "main-root"
            main_root.mkdir()
            index = parent / "release-index.json"
            index.write_text(json.dumps({
                "channels": {"stable": "2.0.0"},
                "platforms": [{"version": "2.0.0", "members": [{"config": [
                    {"id": "gateway.jwtSecret", "secret": True, "generate": True},
                ]}]}],
            }))
            artifact = {"id": "platform", "kind": "platform", "package": "@kb/platform",
                        "sha256": hashlib.sha256(b"package").hexdigest()}
            running = False
            calls = []

            def command(args, *, timeout=300):
                nonlocal running
                calls.append(args[1])
                root = Path(args[args.index("--platform-root") + 1])
                if args[1] == "install":
                    (root / layout_value("ownershipRecord")).write_text("fixture owner\n")
                    (root / "versions/partial/.kb/v2").mkdir(parents=True)
                    (root / layout_value("currentLink")).symlink_to("versions/partial")
                    (root / layout_value("currentLink") / ".kb/v2/receipt.json").write_text("{}")
                    running = True
                    return subprocess.CompletedProcess(args, 2, "provision failure", "")
                if args[1] == "status":
                    return subprocess.CompletedProcess(args, 0, "", "")
                if args[1] == "stop":
                    return subprocess.CompletedProcess(args, 2, "stop failed", "")
                if args[1] == "uninstall":
                    return subprocess.CompletedProcess(args, 0, "", "")
                raise AssertionError(f"unexpected cleanup command: {args}")

            def json_command(_runner, args, _label):
                if args[1] == "plan":
                    return {"plan": {"artifacts": [artifact]}}
                result = _runner(args)
                if args[1] == "status":
                    return {"host": {"state": "running" if running else "stopped"}}
                if result.returncode != 0:
                    raise RuntimeError("stop command failed")
                return {"operation": args[1]}

            def data(result, _label):
                if result.args[1] == "install":
                    raise RuntimeError("original online provisioning failure")
                return {"operation": "uninstall"}

            selection = JourneySelection(
                requested=("S-181.7",), claims=frozenset({"S-181.7"}), owning_steps={},
                prerequisite_steps=frozenset(), prerequisite_flows=frozenset(), capabilities=frozenset(),
                runner_selector="service-local:explore", requested_runners="service-local:explore")
            with use_journey_selection(selection), \
                    patch.object(installer_case_steps, "_json_command", side_effect=json_command), \
                    patch.object(installer_case_steps, "_data", side_effect=data):
                fixture = run_offline_generated_secret_install_step(
                    mode="local", launcher="kb-create", stable_index=index,
                    platform_root=main_root, run_command=command)

            fixture_root = (main_root.parent / "s181-offline-generated-secret-root").resolve()
            self.assertIn(fixture_root, getattr(fixture, "preserve_fixture_roots", set()))
            self.assertTrue((fixture_root / layout_value("ownershipRecord")).is_file())
            self.assertTrue((fixture_root / layout_value("currentLink")).is_symlink())

            owner = Journey("local", "s181-parent-cleanup")
            run_fixture_group(owner, "offline generated-secret install", lambda: fixture)
            installer_case_steps.cleanup_generated_fixture_roots(
                [fixture_root], getattr(owner, "preserve_fixture_roots", set()))
            self.assertTrue(fixture_root.exists(), "parent fixture teardown deleted evidence after stop failure")

        self.assertEqual(fixture.steps[0].status, "FAIL")
        self.assertIn("original online provisioning failure", fixture.steps[0].message)
        self.assertIn(str(fixture_root), fixture.steps[0].message)
        self.assertIn("stop command failed", fixture.steps[0].message)
        self.assertEqual(calls, ["install", "status", "stop"])
        self.assertIn(fixture_root, getattr(owner, "preserve_fixture_roots", set()))
        self.assertIn(fixture_root, journey_resources.PRESERVED_FIXTURE_ROOTS)
        journey_resources.PRESERVED_FIXTURE_ROOTS.discard(fixture_root)

    def test_platform_cli_resolves_the_requested_roots_executable(self):
        with tempfile.TemporaryDirectory(prefix="journey-platform-cli-") as temp:
            root = Path(temp)
            executable = root / ".kb/v2/bin/kb"
            executable.parent.mkdir(parents=True)
            executable.touch()
            active = move_test_platform_into_container(root)
            calls = []
            run_platform_cli(root, ["adapter", "list", "--json"],
                             lambda args: calls.append(args) or subprocess.CompletedProcess(args, 0, "", ""))

        self.assertEqual(calls, [[str(active.resolve() / ".kb/v2/bin/kb"), "adapter", "list", "--json"]])

    def test_secondary_root_gateway_isolation_checks_running_and_stopped_legs(self):
        with tempfile.TemporaryDirectory(prefix="journey-secondary-gateway-") as temp:
            parent = Path(temp)
            primary, secondary = parent / "root-a", parent / "root-b"
            running = {primary: False, secondary: False}
            for root, installation, port in ((primary, "installation-a", 4000),
                                             (secondary, "installation-b", 4100)):
                (root / ".kb/v2/bin").mkdir(parents=True)
                (root / ".kb/v2/bin/kb").touch()
                (root / ".kb/v2/receipt.json").write_text(json.dumps({
                    "installationId": installation,
                    "plan": {"request": {"gatewayUrl": f"http://127.0.0.1:{port}"}},
                    "verification": {"hostHealthUrl": f"http://127.0.0.1:{port}/health"},
                }))
            for root in (primary, secondary):
                move_test_platform_into_container(root)
            calls = []

            def run_command(args, **kwargs):
                calls.append((args, kwargs))
                if args[0] == "kb-create":
                    command = args[1]
                    root = Path(args[args.index("--platform-root") + 1])
                    if command == "status":
                        is_running = running[root]
                        data = {"host": {"state": "running" if is_running else "stopped"},
                                "running": is_running, "reachable": is_running}
                    elif command == "start":
                        running[root] = True
                        data = {"operation": "start"}
                    else:
                        running[root] = False
                        data = {"operation": "stop"}
                    return subprocess.CompletedProcess(args, 0,
                        json.dumps({"ok": True, "data": data}), "")
                root = secondary
                if "login" in args:
                    self.assertIn("--password-stdin", args)
                    self.assertNotIn("fixture-admin-secret", args)
                    self.assertEqual(kwargs.get("input"), "fixture-admin-secret\n")
                    return subprocess.CompletedProcess(args, 0, '{"ok":true,"data":{}}', "")
                if running[root]:
                    payload = {"ok": True, "data": {"adapters": [{"id": "analytics-sqlite"}]}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
                payload = {"ok": False, "error": {
                    "code": "KB_HOST_UNREACHABLE", "message": "secondary Gateway is stopped",
                    "hint": f'Run "kb-create start --platform-root {secondary}" and retry the command.',
                    "details": {"address": "http://127.0.0.1:4100"},
                }}
                return subprocess.CompletedProcess(args, 1, json.dumps(payload), "")

            journey = run_secondary_root_gateway_isolation_step(
                mode="local", launcher="kb-create", primary_root=primary,
                secondary_root=secondary, admin_password="fixture-admin-secret", run_command=run_command,
            )

        self.assertEqual(journey.steps[0].cases, ["PC-001.12"])
        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertFalse(running[primary])
        self.assertFalse(running[secondary])
        adapter_calls = [args for args, _ in calls if args[0].endswith("/.kb/v2/bin/kb") and "adapter" in args]
        self.assertEqual(len(adapter_calls), 2)
        login_calls = [(args, kwargs) for args, kwargs in calls if "login" in args]
        self.assertEqual(len(login_calls), 1)
        self.assertEqual(login_calls[0][0][login_calls[0][0].index("--gateway-url") + 1], "http://127.0.0.1:4100")
        self.assertNotIn("fixture-admin-secret", repr(login_calls[0][0]))

    # case: S-054.23
    def test_stable_layout_contract_refusal_restores_both_contract_paths(self):
        with tempfile.TemporaryDirectory(prefix="journey-stable-layout-refusal-") as temp:
            root = Path(temp) / "platform"
            root.mkdir(parents=True)
            executable = root / ".kb/v2/bin/kb"
            executable.parent.mkdir(parents=True)
            executable.touch()
            move_test_platform_into_container(root)
            active = active_platform_root(root)
            contract_suffix = (".kb", "v2", "platform-layout.json")
            active_contract = active.joinpath(*contract_suffix)
            stable_contract = root.joinpath(*contract_suffix)
            contract_source = Path(__file__).parents[2] / "tools/kb-create/v2/contracts/platform-layout.json"
            original_active = contract_source.read_bytes()
            active_contract.parent.mkdir(parents=True, exist_ok=True)
            active_contract.write_bytes(original_active)
            os.chmod(active_contract, 0o640)
            root_before = installer_case_steps.snapshot_tree(root)
            expected_path = root / "current" / Path(*contract_suffix)
            calls = []

            def run_command(args):
                calls.append(args)
                envelope = {"ok": False, "error": {
                    "code": "KB_CONFIG_INVALID",
                    "message": "fixture failure",
                    "details": {
                        "contractPath": str(expected_path),
                        "remedyOperation": "update",
                        "remedyPlatformRoot": str(root),
                    },
                }}
                return subprocess.CompletedProcess(args, 1, json.dumps(envelope), "")

            journey = run_stable_layout_contract_refusal_step(
                mode="local", platform_root=root, run_command=run_command)

            self.assertEqual(journey.steps[0].cases, ["S-054.23"])
            self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
            self.assertEqual(installer_case_steps.snapshot_tree(root), root_before)
            self.assertEqual(active_contract.stat().st_mode & 0o777, 0o640)
            self.assertFalse(stable_contract.exists())
            self.assertFalse(stable_contract.parent.exists())
            self.assertEqual(calls[0][1:], ["adapter", "list", "--json"])

    def test_stable_layout_refusal_restores_existing_stable_contract_mode(self):
        with tempfile.TemporaryDirectory(prefix="journey-stable-layout-mode-") as temp:
            root = Path(temp) / "platform"
            root.mkdir(parents=True)
            executable = root / ".kb/v2/bin/kb"
            executable.parent.mkdir(parents=True)
            executable.touch()
            move_test_platform_into_container(root)
            active = active_platform_root(root)
            contract_suffix = (".kb", "v2", "platform-layout.json")
            active_contract = active.joinpath(*contract_suffix)
            stable_contract = root.joinpath(*contract_suffix)
            contract_source = Path(__file__).parents[2] / "tools/kb-create/v2/contracts/platform-layout.json"
            active_contract.parent.mkdir(parents=True, exist_ok=True)
            active_contract.write_bytes(contract_source.read_bytes())
            stable_contract.parent.mkdir(parents=True, exist_ok=True)
            stable_contract.write_bytes(b"pre-existing stable-root bytes\n")
            os.chmod(stable_contract, 0o640)
            root_before = installer_case_steps.snapshot_tree(root)
            calls = []

            def run_command(args):
                calls.append(args)
                expected_path = root / "current" / Path(*contract_suffix)
                envelope = {"ok": False, "error": {
                    "code": "KB_CONFIG_INVALID",
                    "message": "fixture failure",
                    "details": {
                        "contractPath": str(expected_path),
                        "remedyOperation": "update",
                        "remedyPlatformRoot": str(root),
                    },
                }}
                return subprocess.CompletedProcess(args, 1, json.dumps(envelope), "")

            journey = run_stable_layout_contract_refusal_step(
                mode="local", platform_root=root, run_command=run_command)

            self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
            self.assertEqual(installer_case_steps.snapshot_tree(root), root_before)
            self.assertEqual(stable_contract.read_bytes(), b"pre-existing stable-root bytes\n")
            self.assertEqual(stable_contract.stat().st_mode & 0o777, 0o640)

    def test_gateway_allocation_uses_private_registry_seeded_with_primary_only(self):
        with tempfile.TemporaryDirectory(prefix="journey-private-gateway-registry-") as temp:
            parent = Path(temp)
            primary = parent / "root-a"
            version = primary / "versions" / "1.0.0-test"
            receipt_path = version / ".kb/v2/receipt.json"
            receipt_path.parent.mkdir(parents=True)
            receipt_path.write_text(json.dumps({
                "installationId": "install-root-a",
                "verification": {"hostHealthUrl": "http://127.0.0.1:4000/health"},
            }), encoding="utf-8")
            (primary / "current").symlink_to(Path("versions") / version.name)
            outer_xdg = str(parent / "outer-xdg")
            primary_row = {
                "platformRoot": str(primary / "current"),
                "installationId": "install-root-a",
                "url": "http://127.0.0.1:4000",
            }
            source_registry_path = Path(outer_xdg) / "kb-create" / "gateway-roots.json"
            source_registry_path.parent.mkdir(parents=True)
            source_registry_path.write_text(json.dumps({"schema": 2, "roots": [
                primary_row,
                {"platformRoot": str(parent / "other-root"),
                 "installationId": "install-other", "url": "http://127.0.0.1:4100"},
            ]}), encoding="utf-8")
            source_registry_before = source_registry_path.read_bytes()
            seen = []

            def run_command(args, *, env, **kwargs):
                seen.append((args, env))
                return subprocess.CompletedProcess(args, 0, "ok", "")

            isolated = isolated_gateway_registry_runner(
                primary_root=primary, env={"XDG_DATA_HOME": outer_xdg}, run_command=run_command)
            result = isolated(["kb-create", "plan"])

            self.assertEqual(result.returncode, 0)
            self.assertEqual(seen[0][1]["XDG_DATA_HOME"], str(parent / "pc001-gateway-xdg-data"))
            self.assertEqual(seen[0][1]["XDG_DATA_HOME"] != outer_xdg, True)
            registry_path = parent / "pc001-gateway-xdg-data" / "kb-create" / "gateway-roots.json"
            registry = json.loads(registry_path.read_text(encoding="utf-8"))
            self.assertEqual(registry["schema"], 2)
            self.assertEqual(registry["roots"], [primary_row])
            self.assertEqual(source_registry_path.read_bytes(), source_registry_before)
            self.assertEqual(registry_path.stat().st_mode & 0o777, 0o600)

    # case: PC-001.10
    def test_gateway_registry_root_matches_install_root_through_current_symlink(self):
        with tempfile.TemporaryDirectory(prefix="journey-gateway-current-root-") as temp:
            root = Path(temp) / "platform"
            version = root / "versions" / "1.0.0-test"
            version.mkdir(parents=True)
            (root / "current").symlink_to(Path("versions") / version.name)

            self.assertTrue(same_platform_root(str(root / "current"), root))
            self.assertFalse(same_platform_root(str(root / "unrelated"), root))

    def test_gateway_allocation_step_checks_default_allocation_and_explicit_override(self):
        with tempfile.TemporaryDirectory(prefix="journey-gateway-allocation-") as temp:
            parent = Path(temp)
            primary, automatic, explicit = parent / "root-a", parent / "root-b", parent / "root-c"
            index = parent / "release-index.json"
            index.write_text("{}")
            for root, port, service_port in ((primary, 4000, 5070), (automatic, 4200, 5070)):
                (root / ".kb/v2").mkdir(parents=True)
                (root / ".kb/v2/receipt.json").write_text(json.dumps({
                    "installationId": f"install-{root.name}",
                    "verification": {"hostHealthUrl": f"http://127.0.0.1:{port}/health"},
                    "plan": {"request": {"platformRoot": str(root), "gatewayUrl": f"http://127.0.0.1:{port}",
                                            "serviceTransportURLs": {"marketplace-registry": "http://127.0.0.1:5071"}},
                             "serviceGraph": {"services": [
                        {"id": "gateway", "port": port}, {"id": "marketplace", "port": service_port},
                    ]}, "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                        "serviceTransport": {"services": {
                            "gateway": {"url": f"http://127.0.0.1:{port}"},
                            "marketplace": {"url": f"http://127.0.0.1:{service_port}"},
                            "marketplace-registry": {"url": "http://127.0.0.1:5071"},
                        }},
                    })}]},
                }))
            for root in (primary, automatic):
                move_test_platform_into_container(root)
            calls = []
            install_requests = []
            stopped_roots = set()

            def run_command(args, *, env=None, **kwargs):
                calls.append(args)
                command = args[1]
                root = Path(args[args.index("--platform-root") + 1]) if "--platform-root" in args else None
                if command == "install":
                    install_requests.append(json.loads(Path(args[args.index("--input") + 1]).read_text()))
                if command == "status":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "running": root not in stopped_roots,
                        "host": {"state": "stopped" if root in stopped_roots else "running"},
                    }}), "")
                if command == "stop":
                    stopped_roots.add(root)
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {}}), "")
                if command == "uninstall":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {}}), "")
                if command == "plan":
                    root = Path(args[args.index("--platform-root") + 1])
                    port = int(args[args.index("--gateway-url") + 1].rsplit(":", 1)[1]) if "--gateway-url" in args else (
                        4100 if root.name == "root-d" else 4200)
                    plan_request = {"platformRoot": str(root), "gatewayUrl": f"http://127.0.0.1:{port}"}
                    external_url = "http://127.0.0.1:5071"
                    if "--config" in args:
                        config = json.loads(Path(args[args.index("--config") + 1]).read_text())
                        plan_request["serviceTransportURLs"] = config.get("serviceTransportURLs", {})
                        external_url = plan_request["serviceTransportURLs"].get("marketplace-registry")
                    services = {
                        "gateway": {"url": f"http://127.0.0.1:{port}"},
                        "marketplace": {"url": "http://127.0.0.1:5070"},
                    }
                    if external_url:
                        services["marketplace-registry"] = {"url": external_url}
                    payload = {"plan": {"request": plan_request,
                                        "host": {"healthUrl": f"http://127.0.0.1:{port}/health"},
                                        "serviceGraph": {"services": [
                                            {"id": "gateway", "port": port},
                                            {"id": "marketplace", "port": 5070},
                                        ]}, "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                                            "serviceTransport": {"services": services},
                                        })}]}}
                    return subprocess.CompletedProcess(args, 0,
                        json.dumps({"ok": True, "data": payload}), "")
                root = Path(args[args.index("--platform-root") + 1])
                request = json.loads(Path(args[args.index("--input") + 1]).read_text())
                port = urlsplit(request["gatewayUrl"]).port
                active = create_test_install_container(root)
                (active / ".kb/v2").mkdir(parents=True)
                services = {
                    "gateway": {"url": f"http://127.0.0.1:{port}"},
                    "marketplace": {"url": "http://127.0.0.1:5070"},
                }
                for service_id, url in request.get("serviceTransportURLs", {}).items():
                    services[service_id] = {"url": url}
                receipt = {"installationId": f"install-{root.name}",
                           "verification": {"hostHealthUrl": f"http://127.0.0.1:{port}/health"},
                           "plan": {"request": request,
                             "serviceGraph": {"services": [
                               {"id": "gateway", "port": int(port)},
                               {"id": "marketplace", "port": 5070},
                           ]}, "configPatches": [{"path": "/platform/adapterOptions", "json": json.dumps({
                               "serviceTransport": {"services": services},
                           })}]}}
                (active / ".kb/v2/receipt.json").write_text(json.dumps(receipt))
                registry_path = Path(env["XDG_DATA_HOME"]) / "kb-create" / "gateway-roots.json"
                registry = json.loads(registry_path.read_text())
                registry["roots"].append({"platformRoot": str(root / "current"),
                                           "installationId": f"install-{root.name}",
                                           "url": f"http://127.0.0.1:{port}"})
                registry_path.write_text(json.dumps(registry))
                payload = {"receipt": receipt, "shim": {"linked": False, "owner": str(primary.resolve())}}
                records = [
                    {"ok": True, "data": {"phase": "Install packages", "state": "completed"}},
                    {"ok": True, "data": payload, "meta": {"stream": {"result": True}}},
                    {"ok": True, "data": None, "meta": {"stream": {"terminal": True, "exitCode": 0}}},
                ]
                return subprocess.CompletedProcess(args, 0, jsonl.encode_jsonl_records(records), "")

            registry_root = parent / "outer-xdg" / "kb-create"
            registry_root.mkdir(parents=True)
            primary_row = {"platformRoot": str(primary / "current"),
                           "installationId": "install-root-a", "url": "http://127.0.0.1:4000"}
            (registry_root / "gateway-roots.json").write_text(json.dumps({"schema": 2, "roots": [primary_row]}))
            isolated_runner = isolated_gateway_registry_runner(
                primary_root=primary, env={"XDG_DATA_HOME": str(registry_root.parent)},
                run_command=run_command)
            isolated_registry = parent / "pc001-gateway-xdg-data" / "kb-create" / "gateway-roots.json"
            registry_data = json.loads(isolated_registry.read_text())
            registry_data["roots"].append({"platformRoot": str(automatic / "current"),
                                             "installationId": "install-root-b",
                                             "url": "http://127.0.0.1:4200"})
            isolated_registry.write_text(json.dumps(registry_data))
            journey = run_gateway_allocation_step(mode="local", launcher="kb-create", stable_index=index,
                                                  primary_root=primary, automatic_root=automatic,
                                                  explicit_root=explicit, run_command=isolated_runner)

        self.assertEqual(journey.steps[0].cases, ["PC-001.10", "PC-001.16"])
        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertEqual([call[1] for call in calls], ["stop", "plan", "install", "plan", "plan", "status", "stop", "status"])
        self.assertEqual(calls[1][calls[1].index("--gateway-url") + 1], "http://127.0.0.1:4300")
        self.assertEqual(calls[2][calls[2].index("--project-root") + 1],
                         str(explicit.parent / "pc001-explicit-gateway-project"))
        self.assertEqual(install_requests[0]["gatewayUrl"], "http://127.0.0.1:4300")
        self.assertEqual(install_requests[0]["serviceTransportURLs"],
                         {"marketplace": "http://127.0.0.1:5070",
                          "marketplace-registry": "http://127.0.0.1:5071"})
        self.assertEqual(calls[3][calls[3].index("--platform-root") + 1], str(explicit.parent / "root-d"))

    def test_occupied_gateway_port_context_holds_and_releases_listener(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]

        with occupied_loopback_gateway_port(port):
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as competing:
                with self.assertRaises(OSError):
                    competing.bind(("127.0.0.1", port))

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as released:
            released.bind(("127.0.0.1", port))

    def test_pc001_requires_both_blocked_port_plans_to_select_4200(self):
        expected = {"request": {"gatewayUrl": "http://127.0.0.1:4200"}}
        assert_pc001_blocked_gateway_plans(expected, expected)
        wrong_but_consistent = {"request": {"gatewayUrl": "http://127.0.0.1:4100"}}
        with self.assertRaisesRegex(RuntimeError, "expected the occupied-port preview"):
            assert_pc001_blocked_gateway_plans(wrong_but_consistent, wrong_but_consistent)
        with self.assertRaisesRegex(RuntimeError, "configured plan changed"):
            assert_pc001_blocked_gateway_plans(expected, wrong_but_consistent)

    def test_port_conflict_claim_binds_the_gateway_port_from_the_plan(self):
        with tempfile.TemporaryDirectory(prefix="journey-port-conflict-") as temp:
            root = Path(temp) / "platform"
            root.mkdir()
            conflict_root = root.parent / "pc001-port-conflict-root"
            index = Path(temp) / "release-index.json"
            index.write_text("{}")
            calls = []

            def run_command(args):
                calls.append(args)
                if args[1] == "plan":
                    payload = {"ok": True, "data": {"plan": {
                        "host": {"healthUrl": "http://127.0.0.1:4173/health"}}}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
                error = {"code": "KB_INSTALL_PORT_IN_USE", "area": "install", "stage": "preflight",
                         "severity": "error", "retryable": False, "message": "port is in use",
                         "hint": "Stop process 42 (fixture), then rerun `kb-create apply --platform-root '" + str(conflict_root) + "'`. Use `kb-create apply --platform-root '" + str(conflict_root) + "' --gateway-url 'http://127.0.0.1:4273'`.",
                         "details": {"port": "4173", "pid": "42", "command": "fixture"}}
                return subprocess.CompletedProcess(args, 1,
                    json.dumps({"ok": False, "error": error}), "")

            with patch.object(installer_case_steps, "unused_loopback_gateway_url",
                              return_value="http://127.0.0.1:4199"), \
                    patch("installer_case_steps.socket.socket") as socket_factory:
                journey = run_port_conflict_step(mode="local", launcher="kb-create", stable_index=index,
                                                 platform_root=root, run_command=run_command)
            owner = socket_factory.return_value.__enter__.return_value

        self.assertEqual(journey.steps[0].cases, ["PC-001.9"])
        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        owner.bind.assert_called_once_with(("127.0.0.1", 4173))
        self.assertEqual([args[1] for args in calls], ["plan", "apply"])
        self.assertEqual(calls[0][calls[0].index("--gateway-url") + 1], "http://127.0.0.1:4199")
        self.assertEqual(calls[1][calls[1].index("--gateway-url") + 1], "http://127.0.0.1:4199")

    def test_repeat_plan_compares_install_owned_files_while_host_stays_running(self):
        with tempfile.TemporaryDirectory(prefix="journey-repeat-plan-") as temp:
            root = Path(temp) / "platform"
            marker = root / ".kb/receipt.json"
            marker.parent.mkdir(parents=True)
            marker.write_text('{"receipt":"stable"}\n')
            index = Path(temp) / "release-index.json"
            index.write_text("{}")
            calls = []
            status_calls = 0

            def run_command(args):
                nonlocal status_calls
                calls.append(args)
                command = args[1]
                if command == "status":
                    status_calls += 1
                    running = status_calls > 1
                    data = {"host": {"state": "running" if running else "stopped"},
                            "running": running, "reachable": running}
                elif command == "start":
                    data = {"operation": "start"}
                elif command == "plan":
                    data = {"plan": {"planHash": "same", "artifacts": [{"id": "platform"}],
                                     "serviceGraph": {"platformVersion": "2.0.0"}}}
                elif command == "stop":
                    data = {"operation": "stop"}
                else:
                    data = {"operation": command}
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")

            journey = run_repeat_plan_readonly_step(mode="local", launcher="kb-create", stable_index=index,
                                                    platform_root=root, run_command=run_command)

        self.assertEqual(journey.steps[0].cases, ["PC-001.8"])
        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertEqual([args[1] for args in calls],
                         ["status", "start", "plan", "plan", "status", "status", "stop"])

    def test_repeat_plan_allows_runtime_state_changes_from_running_host(self):
        with tempfile.TemporaryDirectory(prefix="journey-repeat-plan-runtime-state-") as temp:
            root = Path(temp) / "platform"
            create_test_install_container(root)
            log_dir = root / "state/logs"
            log_dir.mkdir(parents=True)
            index = Path(temp) / "release-index.json"
            index.write_text("{}")
            calls = []

            def run_command(args):
                calls.append(args[1])
                command = args[1]
                if command == "status":
                    data = {"host": {"state": "running"}, "running": True, "reachable": True}
                elif command == "plan":
                    (log_dir / "host-runtime.log").write_text("runtime update\n")
                    data = {"plan": {"planHash": "same", "artifacts": [], "serviceGraph": {}}}
                else:
                    data = {"operation": command}
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")

            journey = run_repeat_plan_readonly_step(mode="local", launcher="kb-create", stable_index=index,
                                                    platform_root=root, run_command=run_command)
            installed_files = _snapshot_installation_owned_tree(root)
            self.assertEqual((log_dir / "host-runtime.log").read_text(), "runtime update\n")

        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertEqual(calls, ["status", "plan", "plan", "status", "status"])
        self.assertNotIn("state/logs/host-runtime.log", installed_files)
        self.assertFalse(any(path.endswith(".kb/logs/host-runtime.log") for path in installed_files))

    def test_repeat_plan_excludes_database_under_declared_shared_runtime_path(self):
        with tempfile.TemporaryDirectory(prefix="journey-repeat-plan-database-") as temp:
            root = Path(temp) / "platform"
            create_test_install_container(root)
            database_dir = root / "state/data/database"
            database_dir.mkdir(parents=True)
            (database_dir / "kb.sqlite-wal").write_bytes(b"before")
            index = Path(temp) / "release-index.json"
            index.write_text("{}")

            def run_command(args):
                command = args[1]
                if command == "status":
                    data = {"host": {"state": "running"}, "running": True, "reachable": True}
                elif command == "plan":
                    (database_dir / "kb.sqlite-wal").write_bytes(b"after")
                    data = {"plan": {"planHash": "same", "artifacts": [], "serviceGraph": {}}}
                else:
                    data = {"operation": command}
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")

            journey = run_repeat_plan_readonly_step(mode="local", launcher="kb-create", stable_index=index,
                                                    platform_root=root, run_command=run_command)
            installed_files = _snapshot_installation_owned_tree(root)

        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertNotIn("state/data/database/kb.sqlite-wal", installed_files)

    def test_invalid_retention_stops_running_host_before_start_and_restores_it(self):
        with tempfile.TemporaryDirectory(prefix="journey-invalid-retention-") as temp:
            root = Path(temp) / "platform"
            active = create_test_install_container(root)
            config_path = active / ".kb/kb.config.jsonc"
            config_path.parent.mkdir(parents=True, exist_ok=True)
            config_path.write_text(json.dumps({"platform": {}}))
            calls = []
            running = True

            def run_command(args):
                nonlocal running
                calls.append(args[1])
                command = args[1]
                if command == "status":
                    data = {"host": {"state": "running" if running else "stopped"}}
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")
                if command in {"stop", "start"}:
                    if command == "start":
                        invalid = json.loads(config_path.read_text())["platform"].get("adapterOptions", {}).get("analytics", {}).get("retentionDays") == 0
                        if invalid:
                            running = False
                            error = {"code": "KB_CONFIG_INVALID", "message": "retentionDays must be a positive integer",
                                     "hint": "kb config set --scope platform platform.adapterOptions.analytics.retentionDays 90"}
                            return subprocess.CompletedProcess(args, 1, json.dumps({"ok": False, "error": error}), "")
                        running = True
                        return subprocess.CompletedProcess(args, 0,
                                                            json.dumps({"ok": True, "data": {"operation": "start"}}), "")
                    running = False
                    return subprocess.CompletedProcess(args, 0,
                                                        json.dumps({"ok": True, "data": {"operation": "stop"}}), "")
                return subprocess.CompletedProcess(args, 0, "", "")

            journey = run_analytics_invalid_retention_step(mode="local", launcher="kb-create",
                                                           platform_root=root, run_command=run_command)

        self.assertEqual(journey.steps[0].status, "PASS", journey.steps[0].message)
        self.assertEqual(calls, ["status", "stop", "start", "status", "start"])

    def test_missing_installer_fixture_is_claimless_preflight_failure(self):
        with tempfile.TemporaryDirectory(prefix="journey-missing-installer-fixture-") as temp:
            root = Path(temp)
            stable, update, jump, canary = (root / "stable.json", root / "update.json",
                                            root / "jump.json", root / "canary.json")
            stable.write_text("{}")
            update.write_text("{}")
            jump.write_text("{}")
            canary.write_text("{}")
            create_test_install_container(root)
            calls = []
            with patch("installer_case_steps.installer_scenario_resources",
                       return_value=[root / "missing-host-binary-linux-amd64.json"]):
                journey = run_installer_case_steps(
                    mode="local", launcher="kb-create", stable_index=stable,
                    update_index=update, jump_index=jump, canary_index=canary,
                    platform_root=root, secret_value="secret", registry="http://registry.test",
                    run_command=lambda args: calls.append(args),
                )

        self.assertEqual(len(journey.steps), 1)
        self.assertEqual(journey.steps[0].capability, "journey.orchestration")
        self.assertEqual(journey.steps[0].cases, [])
        self.assertEqual(journey.steps[0].status, "FAIL")
        self.assertIn("missing-host-binary", journey.steps[0].message)
        self.assertIn("node_modules/@kb-labs/cli-bin/dist/bin.js", journey.steps[0].message)
        self.assertEqual(calls, [])

    def test_repeat_plan_reports_changed_added_and_removed_paths(self):
        with tempfile.TemporaryDirectory(prefix="journey-repeat-plan-diff-") as temp:
            root = Path(temp) / "platform"
            root.mkdir()
            (root / "changed.txt").write_text("before")
            (root / "removed.txt").write_text("remove")
            index = Path(temp) / "release-index.json"
            index.write_text("{}")

            def run_command(args):
                command = args[1]
                if command == "status":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "host": {"state": "running"}, "running": True, "reachable": True}}), "")
                if command == "plan" and not (root / "added.txt").exists():
                    (root / "changed.txt").write_text("after")
                    (root / "removed.txt").unlink()
                    (root / "added.txt").write_text("new")
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                    "plan": {"planHash": "same", "artifacts": [], "serviceGraph": {}}}}), "")

            journey = run_repeat_plan_readonly_step(mode="local", launcher="kb-create", stable_index=index,
                                                    platform_root=root, run_command=run_command)

        self.assertEqual(journey.steps[0].status, "FAIL")
        self.assertIn("changed (1): changed.txt", journey.steps[0].message)
        self.assertIn("added (1): added.txt", journey.steps[0].message)
        self.assertIn("removed (1): removed.txt", journey.steps[0].message)

    def test_repeat_plan_fails_when_restarted_host_is_unhealthy(self):
        with tempfile.TemporaryDirectory(prefix="journey-repeat-plan-unhealthy-") as temp:
            root = Path(temp) / "platform"
            root.mkdir()
            index = Path(temp) / "release-index.json"
            index.write_text("{}")
            status_calls = 0

            def run_command(args):
                nonlocal status_calls
                command = args[1]
                if command == "status":
                    status_calls += 1
                    healthy = status_calls == 1
                    data = {"host": {"state": "running" if healthy else "stopped"},
                            "running": healthy, "reachable": healthy}
                elif command == "plan":
                    data = {"plan": {"planHash": "same", "artifacts": [], "serviceGraph": {}}}
                else:
                    data = {"operation": command}
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}), "")

            journey = run_repeat_plan_readonly_step(mode="local", launcher="kb-create", stable_index=index,
                                                    platform_root=root, run_command=run_command)

        self.assertEqual(journey.steps[0].status, "FAIL")
        self.assertIn("host health", journey.steps[0].message)

    def test_repeat_plan_limits_displayed_paths_and_reports_total(self):
        from installer_case_steps import _format_snapshot_changes

        message = _format_snapshot_changes({"changed": [f"file-{index:02d}" for index in range(22)],
                                            "added": [], "removed": []})

        self.assertIn("changed (22):", message)
        self.assertIn("22 path(s) total, showing 20 of 22", message)
        self.assertNotIn("file-20", message)

    def test_repeat_plan_snapshot_excludes_layout_runtime_state(self):
        with tempfile.TemporaryDirectory(prefix="journey-layout-runtime-state-") as temp:
            root = Path(temp)
            layout_path = Path(__file__).resolve().parents[2] / "tools/kb-create/v2/contracts/platform-layout.json"
            layout = json.loads(layout_path.read_text(encoding="utf-8"))
            data_state_path = Path(layout["platformDataRoot"]["statePath"])
            version_root = root / "versions/v1"
            (version_root / ".kb").mkdir(parents=True)
            (root / "state/logs").mkdir(parents=True)
            (root / "state/logs/host.log").write_text("runtime\n")
            (root / data_state_path).mkdir(parents=True)
            (root / data_state_path / "db.sqlite").write_text("runtime\n")
            (root / "state/user-owned.txt").write_text("include this\n")
            (root / "state/kb.config.jsonc").write_text("{}\n")
            (version_root / ".kb/logs").symlink_to(Path("../../../state/logs"), target_is_directory=True)
            (version_root / ".kb/kb.config.jsonc").symlink_to(Path("../../../state/kb.config.jsonc"))
            (root / "current").symlink_to(Path("versions/v1"), target_is_directory=True)
            (version_root / "immutable.txt").write_text("versioned\n")
            snapshot = _snapshot_installation_owned_tree(root)

        self.assertIn("current", snapshot)
        self.assertIn("versions/v1/immutable.txt", snapshot)
        self.assertNotIn("versions/v1/.kb/kb.config.jsonc", snapshot)
        self.assertNotIn("versions/v1/.kb/logs/host.log", snapshot)
        self.assertNotIn("state/logs/host.log", snapshot)
        self.assertNotIn(str(data_state_path / "db.sqlite"), snapshot)
        self.assertNotIn("state/kb.config.jsonc", snapshot)
        self.assertIn("state/user-owned.txt", snapshot)

    def test_receipt_service_graph_must_match_selected_plan_services(self):
        planned = {"services": [{"id": "api"}, {"id": "worker"}]}
        declared = {"services": [{"id": "api"}]}

        self.assertFalse(_service_ids_match(planned, declared))

    def test_offline_plan_requires_cache_resolution_for_every_artifact(self):
        with tempfile.TemporaryDirectory(prefix="journey-offline-plan-provenance-") as temp:
            root = Path(temp)
            platform_root = root / "primary-platform"
            platform_root.mkdir()
            index = root / "release-index.json"
            index.write_text("{}")

            def run_command(args):
                if args[1] == "apply":
                    platform_root = Path(args[args.index("--platform-root") + 1])
                    active = platform_root / layout_value("versionRoots.path") / "fixture-version"
                    active.mkdir(parents=True)
                    (platform_root / layout_value("currentLink")).symlink_to(
                        Path(layout_value("versionRoots.path")) / "fixture-version")
                    payload = {"ok": True, "data": {"operation": "apply"}}
                    output = json.dumps(payload)
                else:
                    payload = {"ok": True, "data": {"plan": {"request": {"source": "offline"}, "artifacts": [
                        {"id": "platform", "resolvedFrom": "cache"},
                        {"id": "kb-dev", "resolvedFrom": "registry", "resolvedUrl": "https://example.test/kb-dev"},
                    ]}}}
                    output = json.dumps(payload)
                return subprocess.CompletedProcess(args, 0, output, "")

            journey = run_offline_plan_step(mode="local", launcher="kb-create", stable_index=index,
                                            platform_root=platform_root, run_command=run_command)

        self.assertEqual(journey.steps[0].status, "FAIL")
        self.assertIn("network resolution", journey.steps[0].message)

    def test_candidate_mismatch_is_typed_orchestration_failure_without_claims(self):
        with tempfile.TemporaryDirectory(prefix="journey-candidate-provenance-") as temp:
            report = Path(temp) / "candidate.json"
            journey = Journey("local", "candidate-provenance-test")
            step = record_candidate_provenance(journey, "abc1234", {
                "version": "2.0.0", "commit": "def5678",
            })
            journey.write_json(report)
            payload = json.loads(report.read_text())

        self.assertEqual(step.status, "FAIL")
        self.assertEqual(journey.result().case_run["claims"], [])
        self.assertEqual(len(payload["steps"]), 1)
        step = payload["steps"][0]
        self.assertEqual(step["capability"], "journey.orchestration")
        self.assertEqual(step["details"]["code"], "KB_JOURNEY_CANDIDATE_MISMATCH")
        self.assertIn("abc1234", step["message"])
        self.assertIn("def5678", step["message"])

    def test_candidate_short_commit_matches_checkout_revision(self):
        with tempfile.TemporaryDirectory(prefix="journey-candidate-provenance-") as temp:
            report = Path(temp) / "candidate.json"
            journey = Journey("local", "candidate-provenance-test")
            step = record_candidate_provenance(journey, "abc1234567890", {
                "version": "2.0.0", "commit": "abc1234",
            })
            journey.write_json(report)

        self.assertEqual(step.status, "PASS")
        self.assertEqual(journey.result().case_run["claims"], [])

    def test_invalid_analytics_retention_claim_requires_catalogued_start_error(self):
        with tempfile.TemporaryDirectory(prefix="journey-invalid-analytics-retention-") as temp:
            root = Path(temp)
            version_root = root / "versions/v1"
            config_path = root / "state/kb.config.jsonc"
            config_path.parent.mkdir(parents=True)
            config_path.write_text('{"platform":{"adapterOptions":{"analytics":{"retentionDays":90}}}}\n')
            (version_root / ".kb").mkdir(parents=True)
            (version_root / ".kb/kb.config.jsonc").symlink_to(Path("../../../state/kb.config.jsonc"))
            (root / "current").symlink_to(Path("versions/v1"), target_is_directory=True)
            calls = []

            def run_command(args):
                calls.append(args)
                if args[1] == "start":
                    self.assertEqual(json.loads(config_path.read_text())["platform"]["adapterOptions"]["analytics"]["retentionDays"], 0)
                    payload = {"ok": True, "data": {"operation": "start", "host": {"pid": 363}}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(payload), "")
                return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"operation": "stop"}}), "")

            journey = run_analytics_invalid_retention_step(mode="local", launcher="kb-create",
                                                           platform_root=root, run_command=run_command)

        self.assertEqual(journey.steps[0].cases, ["S-191.7"])
        self.assertEqual(journey.steps[0].status, "FAIL")
        self.assertEqual([call[1] for call in calls], ["status", "start", "status"])
        self.assertEqual(calls[1][calls[1].index("--platform-root") + 1], str(root))

    def test_doctor_root_isolation_claim_checks_repair_and_main_status(self):
        with tempfile.TemporaryDirectory(prefix="journey-doctor-isolation-") as temp:
            root = Path(temp)
            source = root / "KB Labs '$` primary\nroot"
            receipt = source / ".kb/v2/receipt.json"
            receipt.parent.mkdir(parents=True)
            main_gateway_health_url = "http://127.0.0.1:4100/health"
            receipt.write_text(json.dumps({"id": "primary-receipt", "verification": {"hostHealthUrl": main_gateway_health_url},
                                           "plan": {"artifacts": [
                {"kind": "platform", "id": "platform", "package": "@kb/platform", "version": "1.0.0"},
            ]}}))
            move_test_platform_into_container(source)
            calls = []
            primary_running = False
            fixture_running = {}
            applied_gateway_url = None
            applied_without_b_receipt = False

            def run_command(args):
                nonlocal primary_running, applied_gateway_url, applied_without_b_receipt
                calls.append(args)
                if args[1] == "install":
                    fake_product_install(args)
                    fixture_root = Path(args[args.index("--platform-root") + 1])
                    fixture_running[fixture_root] = True
                    output = {"ok": True, "data": {"operation": "apply"}}
                elif args[1] == "uninstall":
                    fixture_root = Path(args[args.index("--platform-root") + 1])
                    import shutil
                    shutil.rmtree(fixture_root, ignore_errors=True)
                    fixture_running.pop(fixture_root, None)
                    output = {"ok": True, "data": {"operation": "uninstall"}}
                elif args[1:3] == ["doctor", "--fix"]:
                    output = {"ok": True, "data": {"operation": "doctor-fix", "hostRestarted": False}}
                elif args[1] == "start" and str(source) in args:
                    primary_running = True
                    output = {"ok": True, "data": {"operation": "start"}}
                elif args[1] == "apply":
                    applied_gateway_url = args[args.index("--gateway-url") + 1]
                    requested_root = Path(args[args.index("--platform-root") + 1])
                    applied_without_b_receipt = not requested_root.exists()
                    stop_command = f"kb-create stop --platform-root {shlex.quote(str(source.resolve()))}"
                    output = {"ok": False, "error": {
                        "code": "KB_HOST_ALREADY_RUNNING",
                        "message": f"The KB Labs host for platform root {source.resolve()} is already running (pid 42).",
                        "hint": f"Stop that platform first with `{stop_command}`.",
                        "meta": {"pid": "42", "platformRoot": str(source.resolve()),
                                 "nextCommand": stop_command},
                    }}
                    return subprocess.CompletedProcess(args, 1, json.dumps(output), "")
                elif args[1] == "start":
                    requested_root = Path(args[args.index("--platform-root") + 1])
                    if not (requested_root / "current/.kb/v2/receipt.json").is_file():
                        output = {"ok": False, "error": {"code": "KB_INSTALL_LAYOUT_UNSUPPORTED",
                                   "message": "the requested platform root has no installed receipt",
                                   "hint": "install the platform before starting it"}}
                        return subprocess.CompletedProcess(args, 1, json.dumps(output), "")
                    output = {"ok": False, "error": {"code": "KB_HOST_ALREADY_RUNNING",
                               "message": f"The KB Labs host for platform root {source.resolve()} is already running (pid 42).",
                               "hint": f"Stop that platform first with `kb-create stop --platform-root {shlex.quote(str(source.resolve()))}`.",
                               "meta": {"pid": "42"}}}
                    return subprocess.CompletedProcess(args, 1, json.dumps(output), "")
                elif args[1] == "stop":
                    fixture_root = Path(args[args.index("--platform-root") + 1])
                    if fixture_root in fixture_running:
                        fixture_running[fixture_root] = False
                    else:
                        primary_running = False
                    output = {"ok": True, "data": {"operation": "stop"}}
                elif args[1] == "status" and Path(args[args.index("--platform-root") + 1]) in {
                        source, source / "current", (source / "current").resolve()}:
                    output = {"ok": True, "data": {"running": primary_running,
                        "host": {"state": "running" if primary_running else "stopped"},
                        "installation": {"receiptId": "primary-receipt"}}}
                elif args[1] == "status":
                    requested = Path(args[args.index("--platform-root") + 1])
                    state = "running" if fixture_running.get(requested, False) else "stopped"
                    output = {"ok": True, "data": {"running": state == "running", "host": {"state": state}}}
                else:
                    output = {"ok": True, "data": {"host": {"state": "running"}}}
                return subprocess.CompletedProcess(args, 0, json.dumps(output), "")

            stable_index = root / "stable-index.json"
            stable_index.write_text("{}")
            registry = "http://journey-verdaccio.test:4873"
            fixture_launcher = str(root / "bin" / "kb-create")
            journey = run_doctor_root_isolation_step(mode="local", launcher=fixture_launcher, stable_index=stable_index,
                                                     platform_root=source, run_command=run_command,
                                                     marketplace_npm_url=registry)

        self.assertEqual(journey.steps[0].cases, ["S-025.7"])
        self.assertEqual(journey.steps[0].status, "PASS")
        self.assertGreaterEqual(sum(call[1] == "start" and str(source) in call for call in calls), 2)
        self.assertEqual(journey.steps[1].cases, ["S-025.8"])
        self.assertEqual(journey.steps[1].status, "PASS")
        isolated_installs = [call for call in calls if call[1] == "install"
                             and "s025-root-isolation" in call[call.index("--platform-root") + 1]]
        self.assertEqual(len(isolated_installs), 1,
                         "S-025.8 must not install B before probing the conflicting Gateway claim")
        for fixture_install in isolated_installs:
            self.assertIn("--marketplace-npm-url", fixture_install)
            self.assertEqual(fixture_install[fixture_install.index("--marketplace-npm-url") + 1], registry)
        apply_calls = [call for call in calls if call[1] == "apply"
                       and "s025-root-isolation" in call[call.index("--platform-root") + 1]]
        self.assertEqual(len(apply_calls), 1)
        self.assertEqual(applied_gateway_url, main_gateway_health_url.removesuffix("/health"),
                         "S-025.8 must apply B using A's exact receipt-recorded Gateway URL")
        self.assertTrue(applied_without_b_receipt,
                        "S-025.8 must refuse the Gateway claim before writing B's receipt")
        self.assertEqual(apply_calls[0][apply_calls[0].index("--scenario") + 1], "commit")
        self.assertIn([fixture_launcher, "stop", "--platform-root", str(source.resolve()), "--json"], calls,
                      "execute the printed stop command through the installed launcher path")

    def test_fixture_seeder_uses_product_install_and_requirement_is_an_explicit_fault(self):
        with tempfile.TemporaryDirectory(prefix="journey-doctor-fixture-") as temp:
            root = Path(temp)
            target = root / "fixture"
            requirement = {"id": "fixture.required", "path": "/fixture/required", "required": True,
                           "secret": False, "hint": "configure fixture"}
            calls = []

            def run_command(args):
                calls.append(args)
                fake_product_install(args)
                return subprocess.CompletedProcess(args, 0, "", "")

            index = root / "index.json"
            index.write_text("{}")
            receipt_path = _seed_installed_fixture(target, launcher="kb-create", index=index,
                                                   run_command=run_command, label="doctor fixture",
                                                   marketplace_npm_url="http://journey-verdaccio.test:4873")
            self.assertEqual(calls[0][1], "install")
            self.assertEqual(calls[0][calls[0].index("--index") + 1], str(index))
            self.assertEqual(calls[0][calls[0].index("--platform-root") + 1], str(target))
            self.assertEqual(calls[0][calls[0].index("--marketplace-npm-url") + 1],
                             "http://journey-verdaccio.test:4873")
            _add_installed_manifest_requirement(target, requirement)
            target_active = active_platform_root(target)
            receipt = json.loads(receipt_path.read_text())
            manifest_path = target_active / "node_modules/@kb-labs/journey-fixture/kb-create.manifest.json"
            manifest = json.loads(manifest_path.read_text())
            fixture_artifact = receipt["plan"]["artifacts"][0]
            self.assertEqual(fixture_artifact["config"], [requirement])
            self.assertEqual(manifest["requirements"], [requirement])

    def test_fault_injection_refuses_to_create_a_layout_target(self):
        from installed_fixture import inject_existing_fault

        with tempfile.TemporaryDirectory(prefix="journey-fault-owner-") as temp:
            root = Path(temp) / "fixture"
            with self.assertRaisesRegex(RuntimeError, "not created by product install"):
                inject_existing_fault(root, "sharedRuntimePaths.kb_kb_config_jsonc.platformPath", lambda _before: b"{}");
            self.assertFalse((root / ".kb/kb.config.jsonc").exists())

    def test_uninstall_decline_claim_fails_for_a_failed_fake_response(self):
        with tempfile.TemporaryDirectory(prefix="journey-uninstall-decline-") as temp:
            receipt = Path(temp) / "receipt.json"
            receipt.write_text('{"id":"unchanged"}')

            def fake_pty(args, *, on_output):
                self.assertEqual(on_output("Continue? [y/N] "), "n\n")
                return subprocess.CompletedProcess(args, 2, "KB_INSTALL_CONFIRMATION_REQUIRED", ""), 0.0

            journey = run_uninstall_decline_step(mode="local", args=["kb-create", "uninstall"],
                                                 receipt_path=receipt, run_pty=fake_pty)
            self.assertEqual(journey.steps[0].cases, ["S-050.3"])
            self.assertEqual(journey.steps[0].status, "FAIL")

    # case: S-050.3
    def test_uninstall_decline_claim_accepts_catalogued_operation_failure(self):
        with tempfile.TemporaryDirectory(prefix="journey-uninstall-decline-") as temp:
            receipt = Path(temp) / "receipt.json"
            receipt.write_text('{"id":"unchanged"}')

            def fake_pty(args, *, on_output):
                self.assertEqual(on_output("Continue? [y/N] "), "n\n")
                return subprocess.CompletedProcess(args, 1, "KB_INSTALL_OPERATION_CANCELLED", ""), 0.0

            journey = run_uninstall_decline_step(mode="local", args=["kb-create", "uninstall"],
                                                 receipt_path=receipt, run_pty=fake_pty)
            self.assertEqual(journey.steps[0].cases, ["S-050.3"])
            self.assertEqual(journey.steps[0].status, "PASS")

    # case: S-050.3
    def test_uninstall_decline_timeout_keeps_transcript_without_exported_state(self):
        with tempfile.TemporaryDirectory(prefix="journey-uninstall-timeout-") as temp:
            receipt = Path(temp) / "receipt.json"
            receipt.write_text('{"id":"unchanged"}')

            def fake_pty(args, *, on_output):
                raise PtyCommandTimeout(args, 120, "partial confirmation prompt")

            journey = run_uninstall_decline_step(mode="local", args=["kb-create", "uninstall"],
                                                 receipt_path=receipt, run_pty=fake_pty)
            self.assertEqual(journey.steps[0].cases, ["S-050.3"])
            self.assertEqual(journey.steps[0].status, "FAIL")
            self.assertIn("partial confirmation prompt", journey.steps[0].message)

    # cases: PC-001.2, S-262.19
    def test_package_manager_diagnostic_uses_parent_candidate_provenance(self):
        with tempfile.TemporaryDirectory(prefix="journey-installer-candidate-") as temp:
            root = Path(temp)
            installed = root / "installed"
            active = create_test_install_container(installed)
            cli = active / "node_modules/@kb-labs/cli-bin/dist/bin.js"
            cli.parent.mkdir(parents=True)
            cli.write_text("export {};\n")
            index = root / "release-index.json"
            index.write_text('{"platforms": []}')
            env = {"KB_JOURNEY_RUNNER_SELECTOR": "agent-secured:commit",
                   "KB_JOURNEY_SELECTED_STEPS": "PC-001.2"}

            for provenance_error, expected_status in ((None, "PASS"), ("candidate bytes differ", "BLOCKED")):
                with self.subTest(provenance_error=provenance_error), patch.dict(os.environ, env), \
                        patch("installer_case_steps.installer_scenario_resources", return_value=[case_catalog_root()]), \
                        patch("installer_case_steps.installer_primary_host_guard", return_value=lambda _name, check: check()), \
                        patch("installer_case_steps.isolated_gateway_registry_runner"), \
                        patch("installer_case_steps.verify_package_manager_failure_diagnostic", return_value=None) as diagnostic:
                    parent = Journey("secured", "installed-secured")
                    parent.step("candidate provenance", "journey.orchestration",
                                lambda: provenance_error, role="lifecycle")
                    journey = run_installer_case_steps(
                        mode="secured", launcher="kb-create", stable_index=index,
                        update_index=index, jump_index=index, canary_index=index,
                        platform_root=installed, secret_value="fixture-secret", registry="http://registry.test",
                        run_command=lambda args: self.fail(f"unexpected process call: {args}"), parent_journey=parent,
                    )
                    result = next(step for step in journey.steps if "PC-001.2" in step.cases)
                    self.assertEqual(result.status, expected_status, result.message)
                    if provenance_error:
                        self.assertIn(provenance_error, result.message)
                        diagnostic.assert_not_called()
                    else:
                        diagnostic.assert_called_once()

    def test_each_claim_fails_when_the_cli_returns_a_failed_envelope(self):
        with tempfile.TemporaryDirectory(prefix="journey-installer-cases-") as temp:
            root = Path(temp)
            stable = root / "stable.json"
            update = root / "update.json"
            jump = root / "jump.json"
            canary = root / "canary.json"
            stable.write_text('{"platforms": []}')
            update.write_text('{"channels":{"stable":"2.0.0"}}')
            jump.write_text('{"channels":{"stable":"3.0.0"}}')
            canary.write_text('{"platforms": []}')
            installed = root / "installed"
            installed_active = create_test_install_container(installed)
            installed_cli_entry = installed_active / "node_modules/@kb-labs/cli-bin/dist/bin.js"
            installed_cli_entry.parent.mkdir(parents=True)
            installed_cli_entry.write_text("export {};\n")

            def fail_every_command(args):
                return subprocess.CompletedProcess(args, 2, '{"ok":false,"error":{"code":"FAKE_FAILURE"}}', "")

            with patch.dict(os.environ, {"KB_JOURNEY_RUNNER_SELECTOR": "agent:commit"}), \
                    patch("installer_case_steps.installer_scenario_resources",
                          return_value=[case_catalog_root()]), \
                    patch("installer_case_steps.isolated_gateway_registry_runner", return_value=fail_every_command):
                journey = run_installer_case_steps(mode="local", launcher="kb-create", stable_index=stable,
                                                   update_index=update, jump_index=jump, canary_index=canary,
                                                   platform_root=installed,
                                                   secret_value="journey-test-secret",
                                                   registry="http://registry.test",
                                                   run_command=fail_every_command)
            claims = {claim: status for step in journey.steps for claim in step.cases
                      for status in [step.status]}
            owners = {claim: step.name for step in journey.steps for claim in step.cases}
            expected = {"PC-001.2", "PC-001.4", "PC-001.5", "PC-001.8", "PC-001.9", "PC-001.10", "PC-001.11", "PC-001.12", "PC-001.16", "PC-001.17", "PC-001.18", "PC-001.19", "PC-001.20", "S-050.8", "S-023.16", "S-023.17", "S-223.3", "S-223.4", "S-025.9", "S-025.10", "S-181.1", "S-181.2",
                        "S-181.3", "S-181.4", "S-181.5", "S-181.6", "S-181.7", "S-025.1", "S-025.2", "S-054.23",
                        "S-025.3", "S-025.4", "S-025.5", "S-025.6", "S-191.7",
                        "S-053.2", "S-053.3", "S-053.4", "S-053.5", "S-053.6", "S-053.7", "S-053.8",
                        "S-187.4", "S-187.5", "S-187.6", "S-187.9", "S-187.11", "S-187.12", "S-124.14",
                        "S-316.4", "S-348.1", "S-348.2", "S-348.3", "S-348.4", "S-348.5", "S-348.6", "S-348.7", "S-348.8",
                        "S-375.2", "S-375.3", "S-375.4", "S-375.5", "S-375.8"}
            self.assertEqual(set(claims), expected)
            self.assertEqual(owners["S-023.17"], "install, update twice, restart, and uninstall inside a fresh container")
            blocked = {"PC-001.5", "S-023.16", "S-223.3", "S-181.6"}
            self.assertTrue(all(claims[claim] == "BLOCKED" for claim in blocked))
            self.assertTrue(all(claims[claim] == "FAIL" for claim in expected - blocked))

    def test_isolated_shard_units_form_disjoint_dependency_safe_partition(self):
        shards = installer_case_steps.ISOLATED_SHARD_UNITS
        self.assertEqual(len(shards), 3)
        expected_units = {
            "installer:component-matrix",
            "installer:component-machine",
            "installer:sqlite-and-marketplace",
            "installer:core-provenance-and-apply",
            "installer:container-and-request",
            "installer:secrets-gateway-channels",
            "installer:fixtures",
            "fixture:run_doctor_root_isolation_step",
            "fixture:run_apply_scenario_step",
            "fixture:run_invalid_request_step",
            "fixture:run_missing_project_request_steps",
        }
        unit_to_shard = {}
        for index, units in enumerate(shards, start=1):
            self.assertTrue(units, f"shard {index} must not be empty")
            for unit in units:
                self.assertNotIn(unit, unit_to_shard, f"unit {unit} assigned to multiple shards")
                unit_to_shard[unit] = index
        self.assertEqual(set(unit_to_shard), expected_units)
        # Keep the three heavy local blocks on distinct shards.
        self.assertEqual(len({
            unit_to_shard["installer:component-matrix"],
            unit_to_shard["installer:component-machine"],
            unit_to_shard["installer:sqlite-and-marketplace"],
        }), 3)
        # Keep every internal requires= pair co-located on the same shard.
        for req_step, dep_step in (
            ("step:apply the resolved default service profile",
             "inspect generated runtime config and service declarations"),
            ("step:apply a secret through an environment reference",
             "refuse undeclared secret environment inputs before writing state"),
        ):
            req_unit = installer_case_steps.INSTALLER_STEP_REQUIREMENT_UNITS[req_step]
            dep_unit = installer_case_steps.INSTALLER_STEP_DEPENDENT_UNITS[dep_step]
            self.assertEqual(unit_to_shard[req_unit], unit_to_shard[dep_unit],
                             f"{dep_step} must share a shard with {req_step}")
        # Unselected runs respect shard_total=3; partial selections and unset/0/1 run everything.
        self.assertIsNone(installer_case_steps.active_shard_units({}))
        self.assertIsNone(installer_case_steps.active_shard_units({"KB_JOURNEY_SHARD_TOTAL": "0"}))
        self.assertIsNone(installer_case_steps.active_shard_units({"KB_JOURNEY_SHARD_TOTAL": "1"}))
        self.assertIsNone(installer_case_steps.active_shard_units(
            {"KB_JOURNEY_SHARD_INDEX": "2", "KB_JOURNEY_SHARD_TOTAL": "3"}, selection_active=True))
        for index in (1, 2, 3):
            self.assertEqual(
                installer_case_steps.active_shard_units(
                    {"KB_JOURNEY_SHARD_INDEX": str(index), "KB_JOURNEY_SHARD_TOTAL": "3"}),
                frozenset(shards[index - 1]),
            )

    # cases: PC-001.17, PC-001.18
    def test_interrupted_install_ownership_records_declare_in_progress_state(self):
        source = (Path(__file__).parent / "installer_case_steps.py").read_text()
        self.assertEqual(
            source.count('"initialInstallState": "in-progress"'),
            2,
            "PC-001 interrupted install retry and uninstall fixtures must write an in-progress ownership record",
        )

    # cases: PC-001.17, S-039.4
    def test_commands_in_hint_parses_quoted_retry_and_layout_commands(self):
        self.assertIn(
            ["kb-create", "apply", "--index", "/tmp/index.json", "--input", "/tmp/req.json", "--json"],
            installer_case_steps._commands_in_hint(
                "Set `platformRoot` to a non-empty directory in the request JSON. "
                "Retry: 'kb-create' 'apply' '--index' '/tmp/index.json' '--input' '/tmp/req.json' '--json'"
            ),
        )
        self.assertIn(
            ["kb-create", "install", "--platform-root", "NEW_ROOT"],
            installer_case_steps._commands_in_hint(
                "Choose a fresh writable path, then run `'kb-create' 'install' '--platform-root' 'NEW_ROOT'`."
            ),
        )


    def test_build_compatibility_update_fixture_is_s375_compliant(self):
        with tempfile.TemporaryDirectory(prefix="journey-compat-fixture-") as temp:
            root = Path(temp)
            stable_index = root / "stable.json"
            update_index = root / "update.json"
            existing_default = {
                "id": "default-adapter",
                "package": "@kb-labs/adapters-default",
                "version": "2.121.0",
                "platformVersion": "2.121.0",
                "sha256": "a" * 64,
                "integrity": "sha512-existing",
                "source": {"kind": "npm", "url": "http://registry.test"},
            }
            existing_runtime_artifact = {
                "package": "@kb-labs/platform",
                "version": "2.121.0",
                "tarball": "http://registry.test/@kb-labs/platform/-/platform-2.121.0.tgz",
                "sha256": "b" * 64,
                "integrity": "sha512-platform",
            }
            stable_doc = {
                "schema": "kb.create.release-index/v2",
                "channels": {"stable": "2.121.0"},
                "platforms": [{
                    "id": "platform",
                    "version": "2.121.0",
                    "package": "@kb-labs/platform",
                    "sha256": "b" * 64,
                    "tarball": "http://registry.test/@kb-labs/platform/-/platform-2.121.0.tgz",
                    "adapterRefs": [],
                    "runtimeArtifacts": [existing_runtime_artifact],
                }],
                "sdks": [],
                "plugins": [],
                "adapters": [],
                "marketplaceDefaults": [existing_default],
                "provenance": [],
            }
            stable_index.write_text(json.dumps(stable_doc), encoding="utf-8")
            update_index.write_text(json.dumps({"channels": {"stable": "2.122.0"}}), encoding="utf-8")

            calls = []

            def fake_run(argv, **kwargs):
                calls.append((argv, kwargs))
                if len(argv) >= 2 and argv[1] == "provenance":
                    rows = json.loads(kwargs["input"])
                    self.assertEqual(rows, [
                        {"name": "@kb-labs/fixture-compat-plugin", "version": "1.0.0", "tarball": "fixture-compat-plugin-1.0.0.tgz"},
                        {"name": "@kb-labs/fixture-compat-adapter", "version": "1.0.0", "tarball": "fixture-compat-adapter-1.0.0.tgz"},
                    ])
                    packages_dir = Path(argv[2])
                    for row in rows:
                        self.assertTrue((packages_dir / row["tarball"]).is_file())
                    sealed_rows = [
                        {
                            "package": row["name"],
                            "version": row["version"],
                            "sourceRevision": argv[3],
                            "integrity": f"sha512-fixture-{index}",
                            "distSha256": str(index + 1) * 64,
                            "contentScope": "dist",
                        }
                        for index, row in enumerate(rows)
                    ]
                    return subprocess.CompletedProcess(argv, 0, json.dumps(sealed_rows), "")
                input_path = Path(argv[argv.index("--input") + 1])
                manifest_root = Path(argv[argv.index("--manifest-root") + 1])
                output_path = Path(argv[argv.index("--output") + 1])
                doc = json.loads(input_path.read_text(encoding="utf-8"))
                self.assertTrue((manifest_root / "node_modules/@kb-labs/fixture-compat-plugin/kb-create.manifest.json").is_file())
                output_path.write_text(json.dumps(doc, indent=2) + "\n", encoding="utf-8")
                return subprocess.CompletedProcess(argv, 0, "", "")

            with patch("installer_case_steps.evidence_run_command", side_effect=fake_run):
                derived_index, packages_dir, next_version, required_range = (
                    installer_case_steps._build_compatibility_update_fixture(
                        stable_index=stable_index,
                        update_index=update_index,
                        directory=root / "out",
                        registry="http://registry.test/",
                        sealer="/usr/local/bin/kb-create-release-index",
                    )
                )

            self.assertEqual(next_version, "2.122.0")
            self.assertEqual(required_range, "<2.122.0")
            self.assertEqual(len(calls), 2)
            derived = json.loads(derived_index.read_text(encoding="utf-8"))
            self.assertEqual(derived["marketplaceDefaults"], [existing_default])
            self.assertEqual(derived["platforms"][0]["runtimeArtifacts"], [existing_runtime_artifact])
            self.assertEqual(len(derived["plugins"]), 1)
            plugin = derived["plugins"][0]
            self.assertEqual(plugin["id"], "fixture-compat-plugin")
            self.assertEqual(plugin["package"], "@kb-labs/fixture-compat-plugin")
            self.assertEqual(plugin["platformRange"], "<2.122.0")
            self.assertEqual(plugin["tarball"], "http://registry.test/@kb-labs/fixture-compat-plugin/-/fixture-compat-plugin-1.0.0.tgz")
            self.assertEqual(len(derived["adapters"]), 1)
            adapter = derived["adapters"][0]
            self.assertEqual(adapter["id"], "fixture-compat-adapter")
            self.assertEqual(adapter["package"], "@kb-labs/fixture-compat-adapter")
            self.assertEqual(adapter["platformRange"], "<2.122.0")
            self.assertEqual(adapter["provides"], ["fixtureCompatibility"])
            self.assertNotIn("defaultFor", adapter)
            self.assertEqual(derived["platforms"][0]["adapterRefs"], [{
                "id": "fixture-compat-adapter",
                "package": "@kb-labs/fixture-compat-adapter",
                "version": "1.0.0",
                "sha256": adapter["sha256"],
            }])
            self.assertEqual(len(derived["provenance"]), 2)
            self.assertTrue((packages_dir / "fixture-compat-plugin-1.0.0.tgz").is_file())
            self.assertTrue((packages_dir / "fixture-compat-adapter-1.0.0.tgz").is_file())

            # Empty platforms and missing stable version fail cleanly.
            empty_stable = root / "empty-stable.json"
            empty_stable.write_text(json.dumps({"platforms": []}), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "platform bundle"):
                installer_case_steps._build_compatibility_update_fixture(
                    stable_index=empty_stable, update_index=update_index,
                    directory=root / "out-empty", registry="http://registry.test",
                    sealer="/usr/local/bin/kb-create-release-index",
                )
            empty_update = root / "empty-update.json"
            empty_update.write_text(json.dumps({"channels": {}}), encoding="utf-8")
            with self.assertRaisesRegex(RuntimeError, "stable platform version"):
                installer_case_steps._build_compatibility_update_fixture(
                    stable_index=stable_index, update_index=empty_update,
                    directory=root / "out-no-next", registry="http://registry.test",
                    sealer="/usr/local/bin/kb-create-release-index",
                )

    def test_installed_component_update_uses_sealed_fixture_for_plugin_and_adapter(self):
        for kind, claim, component, flag in (
            ("plugin", "S-053.3", "fixture-compat-plugin", "--plugins"),
            ("adapter", "S-053.6", "fixture-compat-adapter", "--adapters"),
        ):
            with self.subTest(claim=claim), tempfile.TemporaryDirectory(prefix=f"journey-{claim}-") as temp:
                root = Path(temp)
                stable = root / "stable.json"
                update = root / "update.json"
                derived = root / "derived.json"
                packages_dir = root / "packages"
                packages_dir.mkdir()
                stable.write_text(json.dumps({"platforms": [{"id": "platform", "version": "2.121.0"}]}))
                update.write_text(json.dumps({"channels": {"stable": "2.122.0"}}))
                derived.write_text("{}")

                expected_hint = installer_case_steps.catalogued_error_hint(
                    "KB_UPDATE_INCOMPATIBLE", kind=kind, id=component,
                    selectedVersion="2.122.0", requiredRange="<2.122.0",
                )
                install_calls = []
                proxy_urls = []

                @contextlib.contextmanager
                def fake_installed_fixture(fixture_root, **kwargs):
                    install_calls.append((fixture_root, kwargs))
                    receipt_path = fixture_root / "current/.kb/v2/receipt.json"
                    receipt_path.parent.mkdir(parents=True, exist_ok=True)
                    receipt_path.write_text(json.dumps({
                        "plan": {"artifacts": [{
                            "kind": kind,
                            "id": component,
                            "version": "1.0.0",
                            "platformRange": "<2.122.0",
                        }]}
                    }), encoding="utf-8")
                    yield receipt_path

                @contextlib.contextmanager
                def fake_proxy(upstream, *, packages_dir=None):
                    self.assertEqual(upstream, "http://registry.test")
                    self.assertIsNotNone(packages_dir)
                    proxy = SimpleNamespace(base_url="http://127.0.0.1:41234")
                    proxy_urls.append(proxy.base_url)
                    yield proxy

                def run_cmd(args):
                    if args[1] == "status":
                        return subprocess.CompletedProcess(
                            args, 0, json.dumps({"ok": True, "data": {"running": True, "host": {"pid": 4321}}}), ""
                        )
                    if args[1] == "update":
                        return subprocess.CompletedProcess(
                            args, 1, json.dumps({
                                "ok": False,
                                "error": {
                                    "code": "KB_UPDATE_INCOMPATIBLE",
                                    "message": "incompatible",
                                    "hint": expected_hint,
                                    "details": {
                                        "kind": kind,
                                        "id": component,
                                        "selectedVersion": "2.122.0",
                                        "requiredRange": "<2.122.0",
                                    },
                                },
                            }), ""
                        )
                    return subprocess.CompletedProcess(args, 2, '{"ok":false,"error":{"code":"FAKE_FAILURE"}}', "")

                with patch("installer_case_steps._build_compatibility_update_fixture",
                           return_value=(derived, packages_dir, "2.122.0", "<2.122.0")) as build_fixture, \
                        patch("installer_case_steps.NpmCandidateFaultProxy", side_effect=fake_proxy), \
                        patch("installer_case_steps._installed_fixture", side_effect=fake_installed_fixture), \
                        patch("installer_case_steps.inject_existing_fault") as inject_fault, \
                        patch("installer_case_steps.unused_loopback_gateway_url", return_value="http://127.0.0.1:45678"), \
                        patch("installer_case_steps.shutil.which", return_value="/usr/local/bin/kb-create-release-index"):
                    journey = installer_case_steps.run_installer_fixture_steps(
                        mode="local", launcher="kb-create", platform_root=root / "platform",
                        stable_index=stable, update_index=update, registry="http://registry.test",
                        run_command=run_cmd, env={},
                    )

                step = next(s for s in journey.steps if claim in s.cases)
                self.assertEqual(step.status, "PASS", step.message)
                build_fixture.assert_called_once()
                claim_root_name = f"{claim.replace('.', '-')}-root"
                self.assertFalse(
                    any(Path(call.args[0]).name == claim_root_name for call in inject_fault.call_args_list),
                    f"{claim} must not mutate its installed receipt via inject_existing_fault: {inject_fault.call_args_list}",
                )
                matched_calls = [call for call in install_calls if Path(call[0]).name == claim_root_name]
                self.assertEqual(len(matched_calls), 1)
                matched = matched_calls[0]
                self.assertEqual(matched[1]["selection"], (flag, f"{component}@1.0.0"))
                self.assertEqual(matched[1]["index"], derived)
                self.assertEqual(matched[1]["registry"], proxy_urls[0])


if __name__ == "__main__":
    unittest.main()
