from __future__ import annotations

import json
import os
import shlex
import tempfile
import time
from pathlib import Path
from typing import Callable

from invocations import run_command
from installed_fixture import configure_hermetic_cli_fixture
from service_steps import Journey
from workflow_steps import _json_cli, _run_id, _terminal_run, _workflow_run_list_data


def run_project_reregistration_step(journey: Journey, repo_root: Path) -> None:
    cli = repo_root / "cli/bin/dist/bin.js"

    def remove_and_register_again() -> str | None:
        with tempfile.TemporaryDirectory(prefix="kb-project-reregistration-home-") as home, \
                tempfile.TemporaryDirectory(prefix="kb-project-reregistration-repo-") as project_root:
            project = Path(project_root).resolve()
            env = configure_hermetic_cli_fixture(
                Path(home), env=os.environ,
                source_config=repo_root / ".kb" / "kb.config.jsonc")

            def invoke(*args: str) -> dict:
                result = run_command(
                    ["node", str(cli), *args], cwd=project, env=env,
                    capture_output=True, text=True, check=False, timeout=120)
                raw = result.stdout + result.stderr
                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError as error:
                    raise AssertionError(f"kb {' '.join(args)} returned invalid JSON: {raw!r}") from error
                if result.returncode != 0 or payload.get("ok") is not True:
                    raise AssertionError(f"kb {' '.join(args)} failed: {payload!r}")
                data = payload.get("data")
                if not isinstance(data, dict):
                    raise AssertionError(f"kb {' '.join(args)} omitted its data object")
                return data

            first = invoke("project", "add", str(project), "--json").get("project")
            if not isinstance(first, dict):
                return "project add omitted the registered project"
            project_id = first.get("id")
            first_show = invoke("project", "show", "--json").get("project")
            state_dir = first_show.get("stateDir") if isinstance(first_show, dict) else None
            if not isinstance(project_id, str) or not project_id:
                return "project add did not return its stable project ID"
            if not isinstance(state_dir, str) or not state_dir:
                return "project show did not return its persistent state directory"

            state = Path(state_dir)
            marker = state / "workflow" / "reregistration-preservation-marker.txt"
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.write_text("preserve this history", encoding="utf-8")

            invoke("project", "remove", project_id, "--yes", "--json")
            second = invoke("project", "add", str(project), "--json").get("project")
            if not isinstance(second, dict):
                return "project re-registration omitted the project"
            if second.get("id") != project_id:
                return "re-registering the same path changed its stable project ID"
            second_show = invoke("project", "show", "--json").get("project")
            if not isinstance(second_show, dict) or second_show.get("stateDir") != state_dir:
                return "re-registering the same path moved the project state directory"
            if marker.read_text(encoding="utf-8") != "preserve this history":
                return "project removal deleted state needed for workflow recovery"
            return None

    journey.step("remove and re-register project while preserving stable identity and state", "project",
                 remove_and_register_again)


def run_project_queue_lifecycle_probe(journey: Journey, *, env: dict[str, str],
                                      request: Callable, token: str) -> None:
    """Exercise a real queued run through the installed Host and workflow worker.

    The worker slots are occupied by real shell jobs so the source remains
    queued while the registration is removed. Cron and retry use the same
    installed runtime and durable history.
    """
    def check() -> None:
        with tempfile.TemporaryDirectory(prefix="kb-queue-lifecycle-", dir=env["HOME"]) as directory:
            fixture = Path(directory).resolve()
            roots = [fixture / "project-a", fixture / "project-b"]
            gate = fixture / "release"
            old_marker = fixture / "queued-work"
            b_marker = fixture / "project-b-work"
            retry_marker = fixture / "retry-attempts"
            cron_marker = fixture / "cron-work"
            project_ids: list[str] = []
            state_dirs: dict[str, str] = {}
            concurrency = int(env.get("WORKFLOW_CONCURRENCY", "5"))
            if not 1 <= concurrency <= 20:
                raise AssertionError("queue lifecycle probe requires 1–20 workflow worker slots")

            def register(root: Path) -> str:
                status, data, _ = request("/api/v1/projects", method="POST",
                                          payload={"path": str(root)}, token=token)
                if status not in (200, 201) or not isinstance(data, dict) or not isinstance(data.get("id"), str):
                    raise AssertionError(f"registering {root.name} failed: HTTP {status}")
                if not isinstance(data.get("path"), str) or Path(data["path"]).resolve() != root:
                    raise AssertionError(f"registering {root.name} returned a different project path; refusing cleanup")
                project_ids.append(data["id"])
                if not isinstance(data.get("stateDir"), str):
                    raise AssertionError(f"registering {root.name} omitted its state directory")
                state_dirs[data["id"]] = data["stateDir"]
                return data["id"]

            def remove(project_id: str) -> None:
                status, _, _ = request(f"/api/v1/projects/{project_id}", method="DELETE", token=token)
                if status != 200:
                    raise AssertionError(f"removing {project_id} failed: HTTP {status}")
                project_ids.remove(project_id)

            def workflow(root: Path, name: str, jobs: dict, inputs: dict | None = None) -> None:
                folder = root / ".kb" / "workflows"
                folder.mkdir(parents=True, exist_ok=True)
                spec = {"name": name, "version": "1.0.0", "on": {"manual": True}, "jobs": jobs}
                if inputs:
                    spec["inputs"] = inputs
                (folder / f"{name}.yml").write_text(json.dumps(spec), encoding="utf-8")

            def job(command: str) -> dict:
                return {"runsOn": "local", "steps": [
                    {"id": "shell", "name": "Shell", "uses": "builtin:shell", "with": {"command": command}}
                ]}

            def start(root: Path, name: str, *args: str) -> str:
                return _run_id(_json_cli(["workflow", "run", f"--workflow-id={name}", *args, "--json"],
                                         env=env, cwd=root))

            def history(root: Path) -> list[dict]:
                return _workflow_run_list_data(_json_cli(
                    ["workflow", "runs", "list", "--limit=100", "--json"], env=env, cwd=root))

            def detail(root: Path, run_id: str) -> dict:
                result = _json_cli(["workflow", "runs", "view", run_id, "--json=all"], env=env, cwd=root)
                if not isinstance(result, dict):
                    raise AssertionError(f"workflow run {run_id} did not return a detail object")
                return result

            def wait_for(description: str, predicate: Callable[[], bool], seconds: int = 60) -> None:
                deadline = time.monotonic() + seconds
                while time.monotonic() < deadline:
                    if predicate():
                        return
                    time.sleep(1)
                raise AssertionError(f"timed out waiting for {description}")

            try:
                for root in roots:
                    root.mkdir()
                    initialized = run_command(["git", "init", "--quiet", str(root)], capture_output=True,
                                                 text=True, check=False, timeout=30)
                    if initialized.returncode:
                        raise AssertionError(f"could not initialize {root.name}: {initialized.stderr}")
                markers = [fixture / f"slot-{index}" for index in range(concurrency)]
                workflow(roots[0], "hold-slots", {
                    f"slot{index}": job(
                        f"touch {shlex.quote(str(marker))}; "
                        f"while [ ! -f {shlex.quote(str(gate))} ]; do sleep 0.1; done")
                    for index, marker in enumerate(markers)
                })
                workflow(roots[0], "queued-source", {
                    "main": job(f"echo '${{{{ inputs.message }}}}' >> {shlex.quote(str(old_marker))}")
                }, {"message": {"type": "string", "required": True}})
                retry_job = job(f"echo attempt >> {shlex.quote(str(retry_marker))}; exit 23")
                retry_job["retries"] = {"max": 1, "initialIntervalMs": 60000,
                                        "maxIntervalMs": 60000, "on": ["command"]}
                workflow(roots[0], "retry-source", {"main": retry_job})
                workflow(roots[0], "cron-probe", {"main": job(f"touch {shlex.quote(str(cron_marker))}")})
                workflow(roots[1], "project-b-check", {"main": job(f"touch {shlex.quote(str(b_marker))}")})
                first_id, b_id = register(roots[0]), register(roots[1])
                first_state_dir = state_dirs[first_id]
                retry_run = start(roots[0], "retry-source")
                wait_for("the first failed attempt", retry_marker.exists)
                blocker = start(roots[0], "hold-slots")
                wait_for("all real workflow worker slots to be occupied", lambda: all(p.exists() for p in markers))
                cron_dir = roots[0] / ".kb" / "crons"
                cron_dir.mkdir(parents=True, exist_ok=True)
                cron_file = cron_dir / "queue-lifecycle.yml"
                cron_file.write_text(json.dumps({
                    "schedule": "* * * * *", "workflow": "cron-probe", "enabled": True,
                }), encoding="utf-8")
                def cron_enabled() -> bool:
                    data = _json_cli(["workflow", "crons", "list", "--json"], env=env, cwd=roots[0])
                    return isinstance(data, dict) and any(
                        cron.get("id") == "queue-lifecycle" and cron.get("enabled") is True
                        for cron in data.get("crons", []))
                wait_for("the project cron to be discovered and enabled", cron_enabled)
                queued = start(roots[0], "queued-source", '--input={"message":"preserved"}')
                if detail(roots[0], queued).get("status") != "queued":
                    raise AssertionError("source run did not remain queued behind occupied worker slots")
                if old_marker.exists():
                    raise AssertionError("queued source started before removal")
                b_run = start(roots[1], "project-b-check")
                if _terminal_run(b_run, env=env, cwd=roots[1], timeout_seconds=60).get("status") != "success":
                    raise AssertionError("Project B could not execute independently")
                cron_before = {run["id"] for run in history(roots[0]) if run.get("name") == "cron-probe"}
                remove(first_id)
                # The old retry timer must become due while the project is
                # unregistered. Its warm cron also crosses several due times.
                deadline = time.monotonic() + 65
                while time.monotonic() < deadline:
                    time.sleep(1)
                cron_file.unlink(missing_ok=True)
                second_id = register(roots[0])
                if first_id != second_id:
                    raise AssertionError("re-registration changed the public project ID")
                if state_dirs[second_id] != first_state_dir:
                    raise AssertionError("re-registration changed the project state directory")
                after = history(roots[0])
                cron_after = {run["id"] for run in after if run.get("name") == "cron-probe"}
                if cron_after != cron_before:
                    raise AssertionError("the removed registration submitted a cron run")
                if retry_run not in {run["id"] for run in after}:
                    raise AssertionError("the removed registration's retry history was lost")
                gate.touch()
                # The old process may finish its already-running work. Give it
                # time to drain and observe the new runtime's history as well.
                time.sleep(5)
                old = detail(roots[0], queued)
                if old.get("status") != "queued" or old.get("inputs", {}).get("message") != "preserved" or old_marker.exists():
                    raise AssertionError("the removed registration's queued run was consumed or lost")
                if queued not in {run["id"] for run in history(roots[0])}:
                    raise AssertionError("old queued run is absent from re-registered project history")
                b_history = {run["id"] for run in history(roots[1])}
                if b_run not in b_history or queued in b_history or blocker in b_history or not b_marker.exists():
                    raise AssertionError("Project B history or execution was affected by Project A removal")
                rerun = _json_cli(["workflow", "runs", "rerun", queued, "--json"], env=env, cwd=roots[0])
                new_id = _run_id(rerun)
                if new_id == queued:
                    raise AssertionError("rerun resumed the old run instead of creating a new run")
                result = _terminal_run(new_id, env=env, cwd=roots[0], timeout_seconds=60)
                if result.get("status") != "success" or result.get("inputs", {}).get("message") != "preserved":
                    raise AssertionError("rerun did not preserve the source inputs")
                if old_marker.read_text(encoding="utf-8").strip() != "preserved":
                    raise AssertionError("the queued source executed more than once or lost its input")
                if retry_marker.read_text(encoding="utf-8").splitlines() != ["attempt"]:
                    raise AssertionError("the removed registration retried its old job")
            finally:
                gate.touch(exist_ok=True)
                for project_id in list(project_ids):
                    remove(project_id)

    # Expected to fail until the workflow runtime enforces registration ownership
    # on cron, retry and dequeue. Keep the case assertion active to expose regressions.
    journey.step("observe real queued work across project re-registration", "workflow", check,
                 cases=[],
                 requires=("state:host-running", "state:service-api-session", "state:project-registered"))
