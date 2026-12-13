import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from subprocess import CompletedProcess
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))

import workflow_steps
from installed_fixture import configure_hermetic_cli_fixture, layout_value
from journey_selection import read_journey_selection, use_journey_selection
from service_steps import Journey
from invocations import catalogued_error_hint, catalogued_error_message
import jsonl


class WorkflowJourneyTests(unittest.TestCase):
    def test_s351_input_log_check_requires_the_step_output_marker(self):
        self.assertTrue(workflow_steps._workflow_input_marker_present(
            "journey-input=hello\n", "hello"))
        for unrelated in ("journey-hello\n", "other hello-workflow\n", "journey-input=hello-world\n"):
            with self.subTest(logs=unrelated):
                self.assertFalse(workflow_steps._workflow_input_marker_present(unrelated, "hello"))

    def test_s270_workflow_log_query_requires_exact_filters_and_distinct_step_execution_ids(self):
        plugin_id = "@kb-labs/journey-workflow-command"
        run_id = "workflow-run-1"
        matching = {"pluginId": plugin_id, "runId": run_id, "level": "error",
                    "executionId": "step-execution-1"}
        envelope = {"data": {"data": {"logs": [matching]}}}

        self.assertEqual(workflow_steps._workflow_failure_log_records(
            envelope, plugin_id=plugin_id, run_id=run_id), [matching])

        invalid_records = (
            [matching, None],
            [{**matching, "pluginId": "@other/plugin"}],
            [{**matching, "runId": "another-run"}],
            [{**matching, "level": "info"}],
            [{**matching, "executionId": run_id}],
            [{key: value for key, value in matching.items() if key != "executionId"}],
        )
        for records in invalid_records:
            with self.subTest(records=records):
                with self.assertRaises(AssertionError):
                    workflow_steps._workflow_failure_log_records(
                        {"data": {"data": {"logs": records}}}, plugin_id=plugin_id, run_id=run_id)

    def test_s008_7_cancellation_requires_finished_run_job_and_step(self):
        with tempfile.TemporaryDirectory(prefix="journey-cancel-details-") as temporary:
            project = Path(temporary)
            (project / ".kb" / "workflows").mkdir(parents=True)
            process_tree_running = [True]
            commands = []
            finished_at = "2026-12-12T12:34:56Z"
            detail = {"id": "cancel-run", "name": "journey-cancel", "status": "cancelled",
                      "finishedAt": finished_at, "jobs": [{
                          "id": "wait", "name": "wait", "status": "cancelled", "finishedAt": finished_at,
                          "steps": [{"spec": {"id": "wait"}, "name": "Wait for cancellation",
                                     "status": "cancelled", "finishedAt": finished_at}],
                      }]}

            def fake_run(args, *, env, cwd, timeout=120, input_text=None):
                commands.append(args)
                if args[:2] == ["workflow", "run"]:
                    (cwd / ".kb" / "workflow-cancel-pids").write_text("321 322\n", encoding="utf-8")
                    return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "runId": "cancel-run", "status": "running"}}))
                if args[:3] == ["workflow", "runs", "view"] and "--json=all" in args:
                    return CompletedProcess(args, 0, json.dumps({"ok": True, "data": detail}))
                if args[:3] == ["workflow", "runs", "view"]:
                    return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "id": "cancel-run", "name": "journey-cancel",
                        "status": "running" if process_tree_running[0] else "cancelled"}}))
                if args[:3] == ["workflow", "runs", "cancel"]:
                    if process_tree_running[0]:
                        process_tree_running[0] = False
                        return CompletedProcess(args, 0, "Cancellation requested for cancel-run")
                    return CompletedProcess(args, 1, "Workflow run is already finished")
                return CompletedProcess(args, 1, "unexpected fake CLI command")

            with patch.object(workflow_steps, "run_cli", side_effect=fake_run), \
                    patch.object(workflow_steps, "_local_process_running",
                                 side_effect=lambda _pid: process_tree_running[0]):
                journey = Journey("local", "s008-cancellation-details")
                workflow_steps._cancellation_case(journey, env={"HOME": temporary}, project=project,
                                                   clock=lambda: 0.0, sleep=lambda _seconds: None)

            claims = {claim["claimId"]: claim["status"] for claim in journey.result().case_run["claims"]}
            self.assertEqual(claims.get("S-008.7"), "PASS", (claims, journey.steps))
            self.assertIn(["workflow", "runs", "view", "cancel-run", "--json=all"], commands)

            missing_finish_time = json.loads(json.dumps(detail))
            del missing_finish_time["jobs"][0]["steps"][0]["finishedAt"]
            with self.assertRaisesRegex(AssertionError, "active step cancelled with finishedAt"):
                workflow_steps._assert_cancelled_run_tree_finished(missing_finish_time)

    def test_s008_7_and_s008_4_partial_selections_run_cancellation_dependencies(self):
        prerequisites = {
            "S-008.7": ["start active workflow for cancellation", "request workflow cancellation",
                        "verify cancelled workflow status"],
            "S-008.4": ["start active workflow for cancellation", "request workflow cancellation",
                        "verify cancelled workflow status", "verify cancelled run, job, and step details"],
        }
        for claim, required_steps in prerequisites.items():
            with self.subTest(claim=claim), tempfile.TemporaryDirectory(
                    prefix=f"journey-{claim.replace('.', '-')}-selection-") as temporary:
                project = Path(temporary)
                (project / ".kb" / "workflows").mkdir(parents=True)
                process_tree_running = [True]
                finished_at = "2026-12-12T12:34:56Z"
                detail = {"id": "cancel-run", "name": "journey-cancel", "status": "cancelled",
                          "finishedAt": finished_at, "jobs": [{
                              "id": "wait", "name": "wait", "status": "cancelled", "finishedAt": finished_at,
                              "steps": [{"spec": {"id": "wait"}, "name": "Wait for cancellation",
                                         "status": "cancelled", "finishedAt": finished_at}],
                          }]}

                def fake_run(args, *, env, cwd, timeout=120, input_text=None):
                    if args[:2] == ["workflow", "run"]:
                        (cwd / ".kb" / "workflow-cancel-pids").write_text("321 322\n", encoding="utf-8")
                        return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                            "runId": "cancel-run", "status": "running"}}))
                    if args[:3] == ["workflow", "runs", "view"] and "--json=all" in args:
                        return CompletedProcess(args, 0, json.dumps({"ok": True, "data": detail}))
                    if args[:3] == ["workflow", "runs", "view"]:
                        return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                            "id": "cancel-run", "name": "journey-cancel",
                            "status": "running" if process_tree_running[0] else "cancelled"}}))
                    if args[:3] == ["workflow", "runs", "cancel"]:
                        if process_tree_running[0]:
                            process_tree_running[0] = False
                            return CompletedProcess(args, 0, "Cancellation requested for cancel-run")
                        return CompletedProcess(args, 1, "Workflow run is already finished")
                    return CompletedProcess(args, 1, "unexpected fake CLI command")

                selection = read_journey_selection({
                    "KB_JOURNEY_CASES": claim,
                    "KB_JOURNEY_SELECTED_STEPS": claim,
                    "KB_JOURNEY_PREREQUISITE_STEPS": json.dumps(required_steps),
                    "KB_JOURNEY_PREREQUISITE_FLOWS": "[]",
                })
                with patch.object(workflow_steps, "run_cli", side_effect=fake_run), \
                        patch.object(workflow_steps, "_local_process_running",
                                     side_effect=lambda _pid: process_tree_running[0]), \
                        use_journey_selection(selection):
                    journey = Journey("local", f"{claim}-partial")
                    workflow_steps._cancellation_case(journey, env={"HOME": temporary}, project=project,
                                                       clock=lambda: 0.0, sleep=lambda _seconds: None)

                steps = {step.name: step for step in journey.steps}
                self.assertEqual(steps["request workflow cancellation"].status, "PASS")
                self.assertEqual(steps["verify cancelled workflow status"].status, "PASS")
                self.assertIn("step:case:S-008.2",
                              steps["verify cancelled workflow status"].details["requires"])
                if claim == "S-008.7":
                    self.assertEqual(steps["verify cancelled run, job, and step details"].status, "PASS")
                    self.assertEqual(steps["reject cancellation after workflow finished"].status, "SKIPPED")
                else:
                    self.assertEqual(steps["verify cancelled run, job, and step details"].status, "PASS")
                    self.assertEqual(steps["reject cancellation after workflow finished"].status, "PASS",
                                     steps["reject cancellation after workflow finished"].message)
                    self.assertEqual(steps["reject cancellation after workflow finished"].details["requires"], [
                        "step:case:S-008.2", "step:case:S-008.7",
                    ])

    def test_local_process_probe_uses_the_shared_harness_process_owner(self):
        with patch("workflow_steps.probe_harness_command") as probe:
            probe.return_value = CompletedProcess(["ps"], 0, "S\n", "")
            self.assertTrue(workflow_steps._local_process_running(42))
            probe.assert_called_once_with(["ps", "-o", "stat=", "-p", "42"], timeout=5)

            probe.return_value = CompletedProcess(["ps"], 0, "Z\n", "")
            self.assertFalse(workflow_steps._local_process_running(42))

            probe.return_value = None
            self.assertFalse(workflow_steps._local_process_running(42))

    def test_workflow_fixture_timeout_reports_ids_and_redacts_command_output(self):
        clock = [0.0]
        calls = [0]

        def fake_sleep(seconds):
            clock[0] += seconds

        def fake_run(args, *, env, cwd, timeout=120, input_text=None):
            calls[0] += 1
            if calls[0] == 1:
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": [
                    {"id": "journey-hello", "name": "journey-hello", "source": "standalone"},
                ]}))
            return CompletedProcess(args, 1, "", stderr="secret-token-must-not-appear")

        original = workflow_steps.run_cli
        workflow_steps.run_cli = fake_run
        try:
            with self.assertRaises(AssertionError) as caught:
                workflow_steps._wait_for_workflow_fixtures(
                    env={}, cwd=Path("/tmp/fixture"), clock=lambda: clock[0], sleep=fake_sleep,
                    additional_ids=("e2e-hello",))
        finally:
            workflow_steps.run_cli = original

        message = str(caught.exception)
        self.assertIn(
            "expected IDs: ['e2e-hello', 'journey-cron-target', 'journey-fails', 'journey-hello', 'journey-signal-fails']",
            message,
        )
        self.assertIn("observed IDs: ['journey-hello']", message)
        self.assertIn("last command error type: AssertionError", message)
        self.assertNotIn("secret-token-must-not-appear", message)

    # case: S-007.5
    def test_workflow_health_claim_uses_the_registered_project_and_raw_payload(self):
        with tempfile.TemporaryDirectory() as directory:
            calls = []

            def fake_run(args, *, env, cwd, timeout=120, input_text=None):
                calls.append((args, cwd))
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                    "status": "ok", "service": "workflow", "ts": 1795220000000,
                }}))

            original = workflow_steps.run_cli
            workflow_steps.run_cli = fake_run
            try:
                health = workflow_steps._workflow_health(env={"HOME": directory}, cwd=Path(directory))
            finally:
                workflow_steps.run_cli = original

        self.assertEqual(calls, [(["workflow", "health", "--json"], Path(directory))])
        self.assertEqual(health["status"], "ok")
        self.assertEqual(health["service"], "workflow")
        self.assertTrue(health["ts"])
        self.assertNotIn("ok", health)
        self.assertNotIn("data", health)

    # case: S-007.5
    def test_workflow_health_claim_rejects_a_nested_success_envelope(self):
        with tempfile.TemporaryDirectory() as directory:
            def fake_run(args, *, env, cwd, timeout=120, input_text=None):
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                    "ok": True, "data": {"status": "healthy", "service": "workflow", "ts": "now"},
                }}))

            original = workflow_steps.run_cli
            workflow_steps.run_cli = fake_run
            try:
                with self.assertRaisesRegex(AssertionError, "nested a success envelope"):
                    workflow_steps._workflow_health(env={"HOME": directory}, cwd=Path(directory))
            finally:
                workflow_steps.run_cli = original

    def test_registry_representative_selection_fails_for_unrepresented_protection_class(self):
        registry_listing = {
            "data": {"commands": [
                {"path": ["config", "show"], "protectionClass": "session:system", "requiresSession": True, "available": True},
                {"path": ["workflow", "defs", "list"], "protectionClass": "session:plugin", "requiresSession": True, "available": True},
                {"path": ["auth", "status"], "protectionClass": "public:system", "requiresSession": False, "available": True},
                {"path": ["new", "feature"], "protectionClass": "session:new-class", "requiresSession": True, "available": False},
            ]}
        }

        with self.assertRaisesRegex(AssertionError, "session:new-class"):
            workflow_steps.select_session_protection_representatives(registry_listing)

    def test_registry_representative_selection_uses_one_command_from_each_session_class(self):
        registry_listing = {
            "data": {"commands": [
                {"path": ["config", "show"], "protectionClass": "session:system", "requiresSession": True, "available": True},
                {"path": ["workflow", "defs", "list"], "protectionClass": "session:plugin", "requiresSession": True, "available": True},
                {"path": ["auth", "status"], "protectionClass": "public:system", "requiresSession": False, "available": True},
            ]}
        }

        self.assertEqual(workflow_steps.select_session_protection_representatives(registry_listing), {
            "session:system": ["config", "show"],
            "session:plugin": ["workflow", "defs", "list"],
        })

    # case: S-203.1
    def test_bash_profile_cli_capture_keeps_stderr_separate_from_stdout(self):
        with tempfile.TemporaryDirectory(prefix="journey-cli-streams-") as temp:
            env = {
                **os.environ,
                "HOME": temp,
                "KB_JOURNEY_INVOCATIONS": temp,
                "KB_JOURNEY_CLI_PATH": "/bin/sh",
            }
            result = workflow_steps.run_cli(
                ["-c", "printf envelope; printf diagnostic >&2"],
                env=env,
                cwd=Path(temp),
            )

        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "envelope")
        self.assertEqual(result.stderr, "diagnostic")

    def test_solo_workflow_list_claim_fails_when_workflow_id_field_is_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / ".kb" / "workflows").mkdir(parents=True)

            def fake_run(args, *, env, cwd, timeout=120, input_text=None):
                if args == ["workflow", "create"]:
                    (cwd / ".kb" / "workflows" / "hello.yml").write_text(
                        "on:\n  manual: true\ncommand: echo hello-workflow\n", encoding="utf-8")
                    return CompletedProcess(args, 0,
                                            "Created .kb/workflows/hello.yml\n"
                                            "Next: kb workflow lint && kb workflow run --workflow-id=hello\n")
                if args == ["workflow", "lint"]:
                    return CompletedProcess(args, 0, ".kb/workflows/hello.yml is valid\n")
                if args[:2] == ["workflow", "run"]:
                    return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "runId": "solo-run", "status": "queued"}}))
                if args[:3] == ["workflow", "runs", "view"] and "--json=all" in args:
                    return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "id": "solo-run", "name": "hello", "status": "success",
                        "jobs": [{"steps": [{"id": "hello", "status": "success",
                                               "output": "hello-workflow", "outputs": {}}]}]}}))
                if args[:3] == ["workflow", "runs", "view"]:
                    return CompletedProcess(args, 1, json.dumps({"ok": False, "error": {
                        "code": "KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND",
                        "message": "Workflow run journey-run-does-not-exist was not found.",
                        "hint": 'Run "kb workflow runs list" to inspect available runs.',
                    }}))
                if args[:3] == ["workflow", "runs", "list"]:
                    # Valid runs-list shape from the command's WorkflowRunSummary contract, but it omits
                    # S-002.5's required workflowId field instead of silently substituting another key.
                    return CompletedProcess(args, 0, json.dumps({"ok": True, "data": [{
                        "id": "solo-run", "name": "hello", "status": "success"}]}))
                return CompletedProcess(args, 1, "unexpected fake CLI command")

            old_run_cli = workflow_steps.run_cli
            workflow_steps.run_cli = fake_run
            try:
                journey = Journey("local", "workflow-list-contract")
                workflow_steps._solo_workflow_case(
                    journey, env={"HOME": directory}, project=project,
                    clock=lambda: 0.0, sleep=lambda _seconds: None)
            finally:
                workflow_steps.run_cli = old_run_cli

            claims = {claim["claimId"]: claim["status"] for claim in journey.result().case_run["claims"]}
            self.assertEqual(claims["S-002.5"], "FAIL")
            failed_step = next(step for step in journey.steps if step.name == "find solo project workflow in history")
            self.assertIn("requires `data[].workflowId`", failed_step.message)

    def test_new_workflow_claims_fail_against_fake_cli_errors(self):
        cases = {
            workflow_steps._solo_workflow_case: {f"S-002.{step}" for step in range(1, 7)},
            workflow_steps._cancellation_case: {*(f"S-008.{step}" for step in range(1, 5)), "S-008.7"},
            workflow_steps._live_progress_case: {f"S-027.{step}" for step in range(1, 4)},
            workflow_steps._real_work_case: {f"S-028.{step}" for step in range(1, 4)},
            workflow_steps._rerun_case: {f"S-143.{step}" for step in range(1, 5)},
        }

        def fake_failure(args, *, env, cwd, timeout=120):
            return CompletedProcess(args, 1, "fake gateway failure")

        def fake_watch(command, *, cwd, env, timeout, on_output):
            return CompletedProcess(command, 1, "fake gateway failure"), 0.0

        old_run_cli = workflow_steps.run_cli
        old_pty = workflow_steps.run_pty_command
        workflow_steps.run_cli = fake_failure
        workflow_steps.run_pty_command = fake_watch
        try:
            for helper, expected_claims in cases.items():
                with self.subTest(helper=helper.__name__), tempfile.TemporaryDirectory() as directory:
                    project = Path(directory)
                    (project / ".kb" / "workflows").mkdir(parents=True)
                    journey = Journey("local", f"red-{helper.__name__}")
                    kwargs = {"env": {"HOME": directory}, "project": project}
                    if helper is workflow_steps._solo_workflow_case:
                        kwargs.update(clock=lambda: 0.0, sleep=lambda _seconds: None)
                    elif helper is workflow_steps._cancellation_case:
                        kwargs.update(clock=lambda: 0.0, sleep=lambda _seconds: None)
                    elif helper in {workflow_steps._real_work_case, workflow_steps._rerun_case}:
                        kwargs.update(clock=lambda: 0.0, sleep=lambda _seconds: None)
                    helper(journey, **kwargs)
                    statuses = {claim: step.status for step in journey.steps for claim in step.cases}
                    self.assertEqual(set(statuses), expected_claims)
                    if helper is workflow_steps._cancellation_case:
                        expected_statuses = {"S-008.1": "FAIL", "S-008.2": "BLOCKED",
                                             "S-008.3": "BLOCKED", "S-008.4": "BLOCKED",
                                             "S-008.7": "BLOCKED"}
                    elif helper is workflow_steps._live_progress_case:
                        expected_statuses = {"S-027.1": "FAIL", "S-027.2": "BLOCKED", "S-027.3": "BLOCKED"}
                    elif helper is workflow_steps._rerun_case:
                        expected_statuses = {"S-143.1": "BLOCKED", "S-143.2": "BLOCKED",
                                             "S-143.3": "BLOCKED", "S-143.4": "FAIL"}
                    else:
                        expected_statuses = {claim: "FAIL" for claim in expected_claims}
                    self.assertEqual(statuses, expected_statuses)
        finally:
            workflow_steps.run_cli = old_run_cli
            workflow_steps.run_pty_command = old_pty

    def test_s198_9_import_case_is_registered_and_checks_installed_history(self):
        with tempfile.TemporaryDirectory(prefix="journey-legacy-history-") as directory:
            root = Path(directory)
            project = root / "project"
            project.mkdir()
            home = root / "home"
            kb_home = home / ".kb"
            kb_home.mkdir(parents=True)
            state_dir = root / "platform" / "state" / "home" / "state" / "prj_0000000000000001"
            env = {"HOME": str(home), "KB_HOME": str(kb_home)}
            restarted = []
            calls = []

            def fake_run(args, *, env, cwd, timeout=120, input_text=None):
                calls.append(args)
                if args == ["config", "get", "--scope", "platform", "platform.adapters.storage", "--json"]:
                    data = {"found": True, "value": "@kb-labs/adapters-fs"}
                elif args == ["config", "get", "--scope", "platform", "platform.adapterOptions.storage", "--json"]:
                    data = {"found": True, "value": {"baseDir": "storage"}}
                elif args == ["adapter", "unbind", "storage", "--json"]:
                    data = {"slot": "storage", "changed": True}
                elif args[:4] == ["config", "set", "--scope", "platform"] and args[-1] == "--json":
                    data = {"key": args[4], "value": json.loads(args[5])}
                elif args == ["project", "show", "--json"]:
                    data = {"project": {"id": "prj_0000000000000001",
                                         "stateDir": str(state_dir)}}
                elif args == ["adapter", "list", "--json"]:
                    data = {"adapters": [{
                        "slot": "storage",
                        "mode": "real",
                        "implementation": "@kb-labs/adapters-fs",
                        "baseDir": str(state_dir / "storage"),
                    }]}
                elif args == ["workflow", "runs", "list", "--limit=100", "--json"]:
                    legacy_dir = state_dir / "storage" / "workflows"
                    record = next(legacy_dir.glob("journey-legacy-*.json"))
                    stored = json.loads(record.read_text(encoding="utf-8"))
                    self.assertEqual(stored.get("metadata", {}).get("workflowId"), "legacy-history-journey")
                    data = [{"id": record.stem, "name": "legacy-history-journey", "status": "success"}]
                else:
                    self.fail(f"unexpected CLI invocation for S-198.9: {args!r}")
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": data}))

            previous_run_cli = workflow_steps.run_cli
            workflow_steps.run_cli = fake_run
            try:
                journey = Journey("local", "legacy-history-import",
                                  selection=read_journey_selection({"KB_JOURNEY_CASES": "S-198.9"}))
                prerequisite = "discover installed project workflow definitions"
                journey.prerequisite_steps.add(prerequisite)
                journey.step(prerequisite, "workflow", lambda: None)
                def fake_restart():
                    restarted.append(True)
                    legacy_dir = state_dir / "storage" / "workflows"
                    records = list(legacy_dir.glob("journey-legacy-*.json"))
                    if not records:
                        return
                    record = records[0]
                    storage_root = legacy_dir.parent
                    project_key = "prj_0000000000000001".encode("utf-8").hex()
                    scoped = storage_root / "workflow" / "projects" / f"project-{project_key}" / "runs" / record.name
                    scoped.parent.mkdir(parents=True, exist_ok=True)
                    scoped.write_bytes(record.read_bytes())

                workflow_steps._legacy_history_import_case(
                    journey, env=env, project=project, restart_host=fake_restart)
            finally:
                workflow_steps.run_cli = previous_run_cli

            result = journey.result()
            imported_step = next(step for step in result.steps
                                 if step["name"] == "import owner-proven legacy workflow history")
            self.assertEqual(imported_step["status"], "PASS", imported_step)
            self.assertEqual(imported_step["cases"], ["S-198.9"])
            self.assertEqual(calls, [["config", "get", "--scope", "platform", "platform.adapters.storage", "--json"],
                                     ["config", "get", "--scope", "platform", "platform.adapterOptions.storage", "--json"],
                                     ["adapter", "unbind", "storage", "--json"],
                                     ["project", "show", "--json"],
                                     ["adapter", "list", "--json"],
                                     ["workflow", "runs", "list", "--limit=100", "--json"],
                                     ["config", "set", "--scope", "platform", "platform.adapters.storage",
                                      '"@kb-labs/adapters-fs"', "--json"],
                                     ["config", "set", "--scope", "platform", "platform.adapterOptions.storage",
                                      '{"baseDir":"storage"}', "--json"]])
            self.assertEqual(restarted, [True, True])
            self.assertEqual(list((state_dir / "storage" / "workflows").glob("*.json")), [])

    def test_secured_plugin_commands_are_gated_and_admin_login_recovers(self):
        authenticated = [False]
        calls = []
        repository = Path(__file__).resolve().parents[2]
        cli_path = repository / "cli" / "bin" / "dist" / "bin.js"
        with tempfile.TemporaryDirectory(prefix="journey-registry-cli-") as fixture:
            home = Path(fixture) / "home"
            home.mkdir()
            launcher = Path(fixture) / "kb-built"
            launcher.write_text(f'#!/bin/sh\nexec node "{cli_path}" "$@"\n', encoding="utf-8")
            launcher.chmod(0o755)
            registry_env = {key: value for key, value in os.environ.items() if not key.startswith("KB_")}
            registry_env.update({"HOME": str(home), "KB_JOURNEY_CLI_PATH": str(launcher)})
            registry_env = configure_hermetic_cli_fixture(
                home, env=registry_env, workspace_root=repository)
            registry_result = workflow_steps.run_cli(["registry", "commands", "--json"],
                                                       env=registry_env, cwd=Path(registry_env["KB_PROJECT_ROOT"]))
            if registry_result.returncode != 0:
                self.fail(f"built CLI registry listing failed: {(registry_result.stderr or registry_result.stdout).strip()}")
            real_listing = json.loads(registry_result.stdout)
        commands = real_listing["data"]["commands"]
        session_paths = [tuple(command["path"]) for command in commands if command["requiresSession"]]
        self.assertIn(("registry", "commands"), session_paths)
        self.assertIn(("project", "add"), session_paths)
        representatives = workflow_steps.select_session_protection_representatives(real_listing)

        def refused(args):
            correlation_id = f"journey-correlation-{len(calls)}"
            envelope = {"ok": False, "error": {
                "code": "KB_AUTH_REQUIRED", "message": catalogued_error_message("KB_AUTH_REQUIRED"),
                "hint": catalogued_error_hint("KB_AUTH_REQUIRED", gatewayUrl="http://127.0.0.1:4000"),
                "correlationId": correlation_id,
            }}
            diagnostic = json.dumps({"event": "cli.bootstrap.context.resolved", "correlationId": correlation_id})
            return CompletedProcess(args, 1, json.dumps(envelope), f"[WARN] CLI resolved invocation context {diagnostic}")

        def fake_run(args, *, env, cwd, timeout=120, input_text=None):
            args = list(args)
            calls.append(args)
            if args[:2] == ["auth", "login"] and "--help" not in args:
                self.assertIn("admin@example.test", args)
                self.assertNotIn("admin-password", args)
                self.assertEqual(input_text, "admin-password\n")
                authenticated[0] = True
                return CompletedProcess(args, 0, "Logged in")
            if args[:2] == ["auth", "logout"]:
                authenticated[0] = False
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {}}))
            path = tuple(argument for argument in args if argument != "--json")
            is_session_command = any(path[:len(command_path)] == command_path for command_path in session_paths)
            if is_session_command and not authenticated[0]:
                if "--json" not in args:
                    return CompletedProcess(args, 1,
                                            f"KB_AUTH_REQUIRED: {catalogued_error_message('KB_AUTH_REQUIRED')}\nHint: {catalogued_error_hint('KB_AUTH_REQUIRED', gatewayUrl='http://127.0.0.1:4000')}\n")
                return refused(args)
            if args[:2] == ["project", "add"]:
                target = Path(args[2]).resolve()
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"project": {"path": str(target)}}}))
            if args == ["project", "list", "--json"]:
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"projects": [{"path": "/tmp/project"}]}}))
            if args == ["registry", "commands", "--json"]:
                return CompletedProcess(args, 0, json.dumps(real_listing))
            if args == ["auth", "status", "--json"]:
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"authenticated": False, "session": {"authenticated": False}}}))
            if args in (["auth", "login", "--help"], ["version"], ["health", "--json"]):
                return CompletedProcess(args, 0, json.dumps({"ok": True}))
            if is_session_command:
                return CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"id": "fixture"}}))
            self.fail(f"unexpected CLI command: {args!r}")

        old_run_cli = workflow_steps.run_cli
        workflow_steps.run_cli = fake_run
        try:
            with tempfile.TemporaryDirectory() as home:
                journey = Journey("secured", "workflow-auth")
                report_root = Path(home) / "journey-report"
                workflow_steps.run_secured_cli_auth_step(
                    journey,
                    env={"HOME": home,
                         "KB_JOURNEY_CLI_PATH": "/installed/bin/kb",
                         "KB_JOURNEY_PLATFORM_ROOT": "/installed/platform",
                         "KB_JOURNEY_INVOCATIONS": str(report_root),
                         "KB_JOURNEY_BASE_URL": "http://127.0.0.1:4000",
                         "KB_JOURNEY_ADMIN_EMAIL": "admin@example.test",
                         "KB_JOURNEY_ADMIN_PASSWORD": "admin-password"},
                    project=Path("/tmp/project"),
                )
                registry_record = jsonl.read_jsonl(report_root / "project-registries.jsonl")[0].value
                self.assertEqual(registry_record["mode"], "secured")
                self.assertEqual(registry_record["projects"], [{"path": "/tmp/project"}])
        finally:
            workflow_steps.run_cli = old_run_cli

        result = journey.result()
        self.assertEqual(result.status, "PASS", result.first_failure)
        setup_login = calls.index(next(call for call in calls if call[:2] == ["auth", "login"] and "--help" not in call))
        project_add = calls.index(["project", "add", "/tmp/project", "--json"])
        listing_call = calls.index(["registry", "commands", "--json"])
        logout = calls.index(["auth", "logout", "--json"])
        self.assertLess(setup_login, project_add)
        self.assertLess(project_add, listing_call)
        self.assertLess(listing_call, logout)
        first_anonymous_probe = logout + 1
        self.assertEqual(calls[first_anonymous_probe], ["project", "add", str(Path(calls[first_anonymous_probe][2])), "--json"])
        expected_probe_paths = [[*paths, "--json"] for paths in representatives.values()]
        self.assertEqual(calls[first_anonymous_probe + 1:first_anonymous_probe + 1 + len(expected_probe_paths) * 2],
                         expected_probe_paths * 2)
        self.assertEqual(result.case_run["claims"], [
            {"claimId": "S-007.4", "kind": "journey", "status": "PASS"},
            {"claimId": "S-041.12", "kind": "journey", "status": "PASS"},
            {"claimId": "S-041.17", "kind": "journey", "status": "PASS"},
            {"claimId": "S-041.7", "kind": "journey", "status": "PASS"},
            {"claimId": "S-041.8", "kind": "journey", "status": "PASS"},
        ])

    def test_workflow_and_cron_cases_assert_outcomes_and_claim_steps(self):
        with tempfile.TemporaryDirectory() as directory:
            project = Path(directory)
            (project / ".kb").mkdir()
            clock = [0.0]
            run_list_calls = {"journey-hello": 0, "journey-fails": 0, "journey-cron-target": 0}
            cron_fired = [False]
            restart_calls = []
            marketplace_install_calls = []
            cancelled = [False]
            progress_finished = [False]
            successful_workflow_commands = []

            def fake_sleep(seconds):
                clock[0] += seconds

            def fake_run(args, *, env, cwd, timeout=120):
                args = list(args)
                output = {}
                if args == ["workflow", "health", "--json"]:
                    output = {"ok": True, "data": {"status": "ok", "service": "workflow", "ts": 1795220000000}}
                elif args == ["project", "show", "--json"]:
                    kb_home = Path(env.get("KB_HOME", Path(env.get("HOME", str(Path.home()))) / ".kb"))
                    output = {"ok": True, "data": {"project": {
                        "id": "prj_0000000000000001",
                        "stateDir": str(kb_home / "state" / "prj_0000000000000001"),
                    }}}
                elif args[:2] == ["config", "get"] and args[-1] == "--json":
                    output = {"ok": True, "data": {"found": False}}
                elif args == ["adapter", "unbind", "storage", "--json"]:
                    output = {"ok": True, "data": {"slot": "storage", "changed": False}}
                elif args == ["adapter", "list", "--json"]:
                    kb_home = Path(env.get("KB_HOME", Path(env.get("HOME", str(Path.home()))) / ".kb"))
                    output = {"ok": True, "data": {"adapters": [{
                        "slot": "storage",
                        "mode": "real",
                        "implementation": "@kb-labs/adapters-fs",
                        "baseDir": str(kb_home / "state" / "prj_0000000000000001" / "storage"),
                    }]}}
                elif args[:2] == ["marketplace", "install"]:
                    marketplace_install_calls.append(args)
                    output = {"ok": True, "data": {"installed": [{"id": "@kb-labs/steward"}]}}
                elif args == ["workflow", "create"]:
                    target = cwd / ".kb" / "workflows" / "hello.yml"
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_text("name: hello\non:\n  manual: true\ncommand: echo hello-workflow\n")
                    return CompletedProcess(args, 0, "Created .kb/workflows/hello.yml\nNext: kb workflow lint && kb workflow run --workflow-id=hello\n")
                elif args == ["workflow", "lint"]:
                    target = "real-work.yml" if (cwd / ".kb" / "workflows" / "real-work.yml").exists() else "hello.yml"
                    return CompletedProcess(args, 0, f".kb/workflows/{target} is valid\n")
                elif args[:2] == ["workflow", "run"]:
                    workflow_arg = next((arg.split("=", 1)[1] for arg in args if arg.startswith("--workflow-id=")), "")
                    if workflow_arg == "journey-hello":
                        successful_workflow_commands.append(workflow_arg)
                    if workflow_arg == "journey-cancel":
                        (cwd / ".kb" / "workflow-cancel-pids").write_text("321 322\n")
                    run_id = {"hello": "ok-run", "journey-hello": "ok-run", "journey-fails": "failed-run",
                              "journey-signal-fails": "signal-failed-run",
                              "journey-command-fails": "command-failed-run",
                              "journey-cancel": "cancel-run", "journey-progress": "progress-run",
                              "real-work": "real-run", "journey-rerun": "source-run"}.get(workflow_arg, "failed-run")
                    output = {"ok": True, "data": {"runId": run_id, "status": "queued"}}
                elif args[:3] == ["logs", "query", "--plugin-id"]:
                    plugin_id = args[3]
                    run_id = args[args.index("--run-id") + 1]
                    self.assertEqual(plugin_id, "@kb-labs/journey-workflow-command")
                    output = {"ok": True, "data": {"data": {"logs": [{
                        "level": "error", "pluginId": plugin_id, "runId": run_id,
                        "executionId": "step-execution-270", "correlationId": "workflow-error-correlation",
                        "msg": "workflow plugin failure [REDACTED]", "source": "workflow-plugin-execution",
                    }]}}}
                elif args[:3] == ["workflow", "runs", "cancel"]:
                    if cancelled[0]:
                        return CompletedProcess(args, 1, "", stderr="Run is already finished")
                    cancelled[0] = True
                    return CompletedProcess(args, 0, f"Cancellation requested for {args[3]}")
                elif args[:3] == ["workflow", "runs", "view"]:
                    run_id = args[3]
                    if run_id == "journey-run-does-not-exist":
                        return CompletedProcess(args, 1, json.dumps({"ok": False, "error": {
                            "code": "KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND",
                            "message": f"Workflow run {run_id} was not found.",
                            "hint": 'Run "kb workflow runs list" to inspect available runs.',
                        }}))
                    status = ("cancelled" if run_id == "cancel-run" and cancelled[0] else
                              "failed" if run_id in {"failed-run", "signal-failed-run", "command-failed-run", "source-run", "rerun-one", "rerun-failed"}
                              else "success")
                    if run_id == "cancel-run" and not cancelled[0]:
                        status = "running"
                    if run_id == "progress-run" and not progress_finished[0]:
                        status = "running"
                    if run_id == "rerun-one":
                        status = "failed"
                    output = {"ok": True, "data": {
                        "id": run_id,
                        "name": {"ok-run": "hello", "real-run": "real-work",
                                 "source-run": "journey-rerun", "rerun-one": "journey-rerun",
                                 "rerun-failed": "journey-rerun"}.get(run_id, "journey-fails"),
                        "status": status,
                        "finishedAt": "2026-12-12T12:34:56Z"
                        if run_id == "cancel-run" and status == "cancelled" else None,
                        "trigger": {"type": "schedule", "metadata": {"cronId": "journey-cron"}}
                        if run_id == "cron-run" else {"type": "manual"},
                        "metadata": {"cronId": "journey-cron"} if run_id == "cron-run" else {},
                        "inputs": {"message": "rerun-input"} if run_id in {"source-run", "rerun-one", "rerun-failed"} else
                                  {"message": "hello"} if run_id == "ok-run" else {},
                        "workflowId": "journey-rerun" if run_id in {"source-run", "rerun-one", "rerun-failed"} else
                                      "real-work" if run_id == "real-run" else "hello",
                        "jobs": [{"id": "wait", "name": "wait", "status": "cancelled",
                                  "finishedAt": "2026-12-12T12:34:56Z",
                                  "steps": [{"spec": {"id": "wait"}, "name": "Wait for cancellation",
                                             "status": "cancelled", "finishedAt": "2026-12-12T12:34:56Z"}]}]
                        if run_id == "cancel-run" and status == "cancelled" else
                        ([{"steps": [{"id": "failed-run:smoke:0", "name": "Deliberate failure",
                                              "spec": {"id": "deliberate-failure"}, "status": "failed",
                                              "error": {"code": "WORKFLOW_SHELL_COMMAND_FAILED",
                                                        "message": "command failed with exit code 23",
                                                        "hint": "Inspect the failing command output.",
                                                        "details": {"exitCode": "23"}}}]}]
                        if run_id == "failed-run" else ([{"steps": [
                            {"spec": {"id": "succeeds"}, "status": "success"},
                            {"spec": {"id": "fails"}, "status": "failed"}]}]
                            if run_id in {"source-run", "rerun-one", "rerun-failed"} else
                            ([{"steps": [{"output": "hello-workflow", "spec": {"id": "hello"}, "status": "success"}]}]
                             if run_id == "ok-run" else
                             ([{"steps": [
                                 {"spec": {"id": "write-marker"}, "status": "success"},
                                 {"spec": {"id": "check-health"}, "status": "success"}]}]
                              if run_id == "real-run" else [])))),
                    }}
                    if run_id == "command-failed-run":
                        output["data"]["jobs"] = [{"steps": [{
                            "spec": {"id": "command-failure"}, "status": "failed",
                            "error": {
                                "code": "KB_RUNTIME_COMMAND_FAILED", "hint": "Inspect the journey command output.",
                                "diagnostics": [{"code": "JOURNEY_COMMAND_FAILED", "severity": "error",
                                                 "path": "report.txt", "message": "A reported check failed."}],
                            },
                            "outputs": {"stdout": "partial workflow report", "stderr": "workflow failure details",
                                        "exitCode": 23},
                        }]}]
                    if run_id == "signal-failed-run":
                        output["data"]["jobs"] = [{"steps": [{
                            "spec": {"id": "signal-termination"}, "status": "failed",
                            "error": {
                                "code": "WORKFLOW_SHELL_PROCESS_TERMINATED",
                                "message": "Shell process was terminated by SIGKILL.",
                                "hint": "Inspect the failed shell step logs for captured command output.",
                                "details": {"signal": "SIGKILL"},
                            },
                        }]}]
                elif args[:3] == ["workflow", "runs", "logs"]:
                    run_id = args[3]
                    message = "journey-input=hello" if run_id == "ok-run" else "journey-failure-diagnostic"
                    if run_id == "real-run":
                        marker = cwd / ".kb" / "workflow-marker"
                        marker.write_text("done")
                        message = "healthy write-marker check-health"
                    if run_id == "cron-run":
                        message = "journey-cron-fired"
                    return CompletedProcess(args, 0, f"{message}\n")
                elif args[:3] == ["workflow", "runs", "rerun"]:
                    if args[3] == "run-does-not-exist":
                        return CompletedProcess(args, 1, json.dumps({"ok": False, "error": {
                            "code": "KB_RUNTIME_WORKFLOW_RUN_NOT_FOUND", "message": "Run run-does-not-exist not found",
                            "hint": "Run kb workflow runs list to see available runs"}}))
                    run_id = "rerun-failed" if "--failed-only" in args else "rerun-one"
                    output = {"ok": True, "data": {"runId": run_id, "status": "queued"}}
                elif args == ["workflow", "runs", "list", "--limit=100", "--json"]:
                    kb_home = Path(env.get("KB_HOME", Path(env.get("HOME", str(Path.home()))) / ".kb"))
                    storage_root = kb_home / "state" / "prj_0000000000000001" / "storage"
                    project_key = "prj_0000000000000001".encode("utf-8").hex()
                    runs_dir = storage_root / "workflow" / "projects" / f"project-{project_key}" / "runs"
                    imported_runs = [
                        {"id": record.stem, "name": "legacy-history-journey", "status": "success"}
                        for record in runs_dir.glob("journey-legacy-*.json")
                    ]
                    output = {"ok": True, "data": imported_runs or [
                        {"id": "ok-run", "name": "journey-hello", "status": "success", "createdAt": "now"},
                        {"id": "failed-run", "name": "journey-fails", "status": "failed", "createdAt": "now"},
                    ]}
                elif args[:3] == ["workflow", "runs", "list"]:
                    workflow_arg = next((arg.split("=", 1)[1] for arg in args if arg.startswith("--workflow=")), None)
                    if workflow_arg is None:
                        runs = [
                            {"id": "ok-run", "name": "journey-hello", "status": "success", "createdAt": "now"},
                            {"id": "failed-run", "name": "journey-fails", "status": "failed", "createdAt": "now"},
                        ]
                    elif workflow_arg == "journey-hello":
                        run_list_calls[workflow_arg] += 1
                        runs = [{"id": "ok-run", "name": "journey-hello", "status": "success", "createdAt": "now"}]
                    elif workflow_arg == "hello":
                        runs = [{"id": "ok-run", "name": "hello", "status": "success", "workflowId": "hello"}]
                    elif workflow_arg == "journey-fails":
                        run_list_calls[workflow_arg] += 1
                        runs = [{"id": "failed-run", "name": "journey-fails", "status": "failed", "createdAt": "now"}]
                    else:
                        run_list_calls[workflow_arg] += 1
                        schedule_file = cwd / ".kb" / "crons" / "journey-cron.yml"
                        enabled = schedule_file.exists() and "enabled: true" in schedule_file.read_text()
                        if enabled:
                            cron_fired[0] = True
                        if cron_fired[0]:
                            runs = [{"id": "cron-run", "name": "journey-cron-target", "status": "success",
                                     "trigger": {"type": "schedule", "metadata": {"cronId": "journey-cron"}}}]
                        else:
                            runs = []
                    output = {"ok": True, "data": runs}
                elif args[:3] == ["workflow", "crons", "list"]:
                    schedule_file = cwd / ".kb" / "crons" / "journey-cron.yml"
                    enabled = schedule_file.exists() and "enabled: true" in schedule_file.read_text()
                    exists = schedule_file.exists()
                    content = schedule_file.read_text() if exists else ""
                    schedule = next((line.split(":", 1)[1].strip().strip("'\"")
                                     for line in content.splitlines() if line.startswith("schedule:")), "")
                    errors = []
                    if "not a cron" in content:
                        errors = [{"file": ".kb/crons/journey-cron.yml", "reason": "invalid cron expression"}]
                    elif "missing-workflow" in content:
                        errors = [{"file": ".kb/crons/journey-cron.yml", "reason": "unknown workflow missing-workflow"}]
                    schedule = next((line.partition(":")[2].strip().strip("'\"")
                                     for line in content.splitlines() if line.startswith("schedule:")), "* * * * *")
                    output = {"ok": True, "data": {"crons": [{
                        "id": "journey-cron", "source": "user", "enabled": enabled,
                        "schedule": schedule, "target": {"workflow": "journey-cron-target"},
                        "input": {"message": "journey-cron-fired"},
                        "nextFireAt": "next",
                    }, {"id": "plugin:test:read-only", "source": "plugin", "enabled": True,
                        "schedule": "0 0 * * *", "target": {"handler": "test:cleanup"}}
                    ] if exists and not errors else [{"id": "plugin:test:read-only", "source": "plugin",
                        "enabled": True, "schedule": "0 0 * * *", "target": {"handler": "test:cleanup"}}], "errors": errors}}
                elif args[:3] == ["workflow", "crons", "disable"]:
                    schedule_file = cwd / ".kb" / "crons" / "journey-cron.yml"
                    schedule_file.write_text(schedule_file.read_text().replace("enabled: true", "enabled: false"))
                    output = {"ok": True, "data": {"enabled": False}}
                elif args[:3] == ["workflow", "crons", "enable"]:
                    if args[3].startswith("plugin:"):
                        return CompletedProcess(args, 1, "", stderr="CronMutationRefused: plugin crons are read-only")
                    schedule_file = cwd / ".kb" / "crons" / "journey-cron.yml"
                    schedule_file.write_text(schedule_file.read_text().replace("enabled: false", "enabled: true"))
                    output = {"ok": True, "data": {"enabled": True}}
                elif args[:3] == ["workflow", "defs", "list"]:
                    output = {"ok": True, "data": [
                        {"id": "journey-hello", "name": "journey-hello", "source": "standalone"},
                        {"id": "journey-fails", "name": "journey-fails", "source": "standalone"},
                        {"id": "journey-signal-fails", "name": "journey-signal-fails", "source": "standalone"},
                        {"id": "journey-command-fails", "name": "journey-command-fails", "source": "standalone"},
                        {"id": "journey-cron-target", "name": "journey-cron-target", "source": "standalone"},
                        {"id": "hello", "name": "hello", "source": "standalone"}]}
                else:
                    self.fail(f"unexpected CLI command: {args!r}")
                return CompletedProcess(args, 0, json.dumps(output))

            old_run_cli = workflow_steps.run_cli
            old_run_pty_command = workflow_steps.run_pty_command
            old_process_running = workflow_steps._local_process_running
            workflow_steps._local_process_running = lambda _pid: not cancelled[0]
            workflow_steps.run_cli = fake_run
            def fake_run_pty(command, *, cwd, env, timeout, on_output):
                run_id = command[-1]
                transcript = (f"Watching run {run_id}\nstep.started step:first-id\nstep.succeeded step:first-id\n"
                              "step.started step:second-i\nstep.succeeded step:second-i\n"
                              "run.finished\nRun SUCCESS.\n")
                on_output(transcript)
                progress_finished[0] = True
                return CompletedProcess(command, 0, transcript), 0.0
            workflow_steps.run_pty_command = fake_run_pty
            try:
                journey = Journey("local", "workflow-fixture", selection=read_journey_selection(
                    {"KB_JOURNEY_RUNNER_SELECTOR": "service-local:explore"}))
                journey_env = {"HOME": directory}

                def fake_restart():
                    restart_calls.append("kb-create restart --platform-root <platform>")
                    kb_home = Path(journey_env.get("KB_HOME", Path(journey_env["HOME"]) / ".kb"))
                    storage_root = kb_home / "state" / "prj_0000000000000001" / "storage"
                    legacy_dir = storage_root / "workflows"
                    project_key = "prj_0000000000000001".encode("utf-8").hex()
                    runs_dir = storage_root / "workflow" / "projects" / f"project-{project_key}" / "runs"
                    for source in legacy_dir.glob("journey-legacy-*.json"):
                        destination = runs_dir / source.name
                        destination.parent.mkdir(parents=True, exist_ok=True)
                        destination.write_bytes(source.read_bytes())
                workflow_steps.run_workflow_journey(
                    journey,
                    env=journey_env,
                    project=project,
                    restart_host=fake_restart,
                    clock=lambda: clock[0],
                    sleep=fake_sleep,
                )
                self.assertTrue((project / ".kb" / "crons").is_dir())
                self.assertFalse((project / ".kb" / "crons" / "journey-cron.yml").exists())
            finally:
                workflow_steps.run_cli = old_run_cli
                workflow_steps.run_pty_command = old_run_pty_command
                workflow_steps._local_process_running = old_process_running

        self.assertEqual(journey_env.get("KB_STUDIO_DIAGNOSTIC_RUN_ID"), "failed-run")
        self.assertEqual(journey_env.get("KB_STUDIO_LOG_RUN_ID"), "command-failed-run")
        self.assertEqual(journey_env.get("KB_STUDIO_LOG_EXECUTION_ID"), "step-execution-270")
        self.assertEqual(successful_workflow_commands, ["journey-hello"])

        result = journey.result()
        self.assertEqual(result.status, "PASS", result.first_failure)
        self.assertEqual(marketplace_install_calls, [["marketplace", "install", "@kb-labs/steward", "--json"]])
        self.assertEqual(restart_calls, [
            "kb-create restart --platform-root <platform>",
            "kb-create restart --platform-root <platform>",
            "kb-create restart --platform-root <platform>",
            "kb-create restart --platform-root <platform>",
        ])
        claims = {claim["claimId"] for claim in result.case_run["claims"]}
        self.assertEqual(claims, {
            "S-002.1", "S-002.2", "S-002.3", "S-002.4", "S-002.5", "S-002.6",
            "S-008.1", "S-008.2", "S-008.3", "S-008.4", "S-008.7",
            "S-007.5",
            "S-027.1", "S-027.2", "S-027.3", "S-028.1", "S-028.2", "S-028.3",
            "S-143.1", "S-143.2", "S-143.3", "S-143.4",
            "S-006.3", "S-007.1", "S-007.2", "S-007.3", "S-351.1", "S-351.2", "S-351.3", "S-009.1", "S-009.2", "S-009.3", "S-009.4", "PC-002.5",
            "S-198.9",
            "S-029.1", "S-029.2", "S-029.3", "S-029.4", "S-029.5", "S-270.6", "S-044.1", "S-044.2", "S-044.3", "S-044.4",
            "S-044.5", "S-044.6", "S-044.7", "S-044.8", "S-044.9",
            "S-056.1", "S-056.2", "S-056.3",
        })

        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / "service-local.json"
            report.write_text(json.dumps({
                "steps": [],
                "case_run": {"schema": "kb.qa-case-run/v2", "runId": "base", "mode": "local",
                             "claims": [{"claimId": "S-001.1", "kind": "journey", "status": "PASS"}]},
            }))
            merged = workflow_steps.merge_workflow_result(report, result.__dict__)
            merged_ids = {claim["claimId"] for claim in merged["case_run"]["claims"]}
            self.assertEqual(merged_ids, claims | {"S-001.1"})

    def test_workflow_report_merge_keeps_e2e_and_journey_claims(self):
        with tempfile.TemporaryDirectory() as directory:
            report = Path(directory) / "service-local.json"
            report.write_text(json.dumps({
                "steps": [],
                "case_run": {"mode": "local", "claims": [
                    {"claimId": "S-055.2", "kind": "e2e", "status": "FAIL"},
                ]},
            }))

            merged = workflow_steps.merge_workflow_result(report, {
                "status": "PASS",
                "steps": [],
                "case_run": {"claims": [
                    {"claimId": "S-055.2", "kind": "journey", "status": "PASS"},
                ]},
            })

        self.assertEqual(merged["case_run"]["claims"], [
            {"claimId": "S-055.2", "kind": "e2e", "status": "FAIL"},
            {"claimId": "S-055.2", "kind": "journey", "status": "PASS"},
        ])

    def test_workflow_report_merge_preserves_failure_and_blocked_owner_verdicts(self):
        for service_status, workflow_status, expected_claim, expected_report in (
                ("FAIL", "PASS", "FAIL", "FAIL"), ("PASS", "FAIL", "FAIL", "FAIL"),
                ("BLOCKED", "PASS", "FAIL", "BLOCKED"), ("SKIPPED", "PASS", "FAIL", "BLOCKED")):
            with self.subTest(service_status=service_status, workflow_status=workflow_status), \
                    tempfile.TemporaryDirectory() as directory:
                report = Path(directory) / "service-local.json"
                report.write_text(json.dumps({
                    "status": service_status if service_status in {"FAIL", "BLOCKED"} else "PASS",
                    "steps": ([] if service_status == "FAIL" else [{
                        "name": "service owner", "cases": ["S-055.2"], "status": service_status,
                    }]),
                    "case_run": {"claims": ([] if service_status in {"BLOCKED", "SKIPPED"} else [{
                        "claimId": "S-055.2", "kind": "journey", "status": service_status,
                    }])},
                }))
                merged = workflow_steps.merge_workflow_result(report, {
                    "status": "PASS", "steps": [{"name": "workflow owner", "cases": ["S-055.2"],
                                                     "status": workflow_status}],
                    "case_run": {"claims": [{"claimId": "S-055.2", "kind": "journey",
                                               "status": workflow_status}]},
                })
                self.assertEqual(merged["case_run"]["claims"][0]["status"], expected_claim)
                self.assertEqual(merged["status"], expected_report)

    def test_workflow_cron_fixture_cleanup_preserves_the_watched_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            crons = Path(directory) / ".kb" / "crons"
            crons.mkdir(parents=True)
            owned = crons / "journey-cron.yml"
            other = crons / "studio-a.yml"
            owned.write_text("schedule: disabled\n")
            other.write_text("schedule: enabled\n")

            workflow_steps.cleanup_workflow_cron_fixture(Path(directory))

            self.assertFalse(owned.exists())
            self.assertTrue(other.is_file())
            self.assertTrue(crons.is_dir())


if __name__ == "__main__":
    unittest.main()
