"""Install and exercise the real SDK Activity plugin in disposable projects."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil

from installed_fixture import layout_value
from invocations import ProcessError, decode_ux_success_result, read_ux_cli_result, run_command
from kb_invocation import kb_command

FIXTURE = Path(__file__).parent / "fixtures" / "activity-publisher"


def call(cli: str, root: Path, args: list[str], env: dict[str, str], *, failure: bool = False):
    output_flag = [] if any(arg.startswith("--json") for arg in args) else ["--json"]
    result = run_command(kb_command([*args, *output_flag], executable=cli), cwd=root, env=env,
                         capture_output=True, text=True, check=False, timeout=90)
    try:
        envelope = read_ux_cli_result(result)
    except ValueError as error:
        raise ValueError(f"{args[0]} returned no valid JSON (exit {result.returncode}): {(result.stderr or result.stdout).strip()}") from error
    if failure:
        if result.returncode == 0 or envelope.get("ok") is not False:
            raise ValueError(f"{args[0]} unexpectedly succeeded")
        expected_messages = {
            "Activity resource is unavailable.", "Activity is unavailable.",
            "Activity operation is not permitted.", "Only the owner may report this operation.",
            "Invalid Activity scope.", "Incomplete Activity scope.",
        }
        expected_codes = {
            "NOT_FOUND", "FORBIDDEN", "INVALID_INPUT", "UNAVAILABLE",
            "KB_ACTIVITY_NOT_FOUND", "KB_ACTIVITY_FORBIDDEN",
            "KB_ACTIVITY_INVALID_INPUT", "KB_ACTIVITY_UNAVAILABLE",
        }
        error_payload = envelope.get("error", {})
        if not isinstance(error_payload, dict):
            error_payload = {}
        details = error_payload.get("details", {})
        if not isinstance(details, dict):
            details = {}
        direct_match = (
            error_payload.get("code") in expected_codes
            and error_payload.get("message") in expected_messages
        )
        legacy_match = (
            details.get("sourceErrorClass") == "ActivityError"
            and details.get("sourceMessage") in expected_messages
        )
        if not direct_match and not legacy_match:
            raise ValueError(f"{' '.join(args[:3])} failed for an unexpected reason: {envelope}")
        return envelope
    if result.returncode:
        raise ValueError(f"{' '.join(args[:3])} in {root} failed: {(result.stderr or result.stdout).strip()}")
    data = decode_ux_success_result(envelope)
    if args[0].startswith("journey-") and isinstance(data, dict) and data.get("ok") is True:
        return data["result"]
    return data


def sdk_path(env: dict[str, str]) -> Path:
    if env.get("KB_ACTIVITY_SDK_PATH"):
        return Path(env["KB_ACTIVITY_SDK_PATH"]).resolve(strict=True)
    platform = Path(env["KB_JOURNEY_PLATFORM_ROOT"]) / layout_value("currentLink")
    cli_package = platform / "node_modules/@kb-labs/cli-bin"
    script = """
import { createRequire } from 'node:module';
import { realpathSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const req = createRequire(realpathSync(join(process.argv[1], 'package.json')));
for (const path of req.resolve.paths('@kb-labs/sdk') ?? []) {
  const candidate = join(path, '@kb-labs/sdk');
  if (existsSync(join(candidate, 'package.json'))) {
    process.stdout.write(realpathSync(candidate)); process.exit(0);
  }
}
throw new Error('Installed CLI SDK dependency unavailable');
"""
    result = run_command(["node", "--input-type=module", "-e", script, str(cli_package)], env=env, check=True)
    return Path(result.stdout).resolve(strict=True)


def install(cli: str, root: Path, env: dict[str, str], *, role: str = "publisher") -> Path:
    name = "activity-" + role
    target = root / ".kb" / "plugins" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(FIXTURE, target, ignore=shutil.ignore_patterns("dist", "node_modules"))
    if role != "publisher":
        manifest = target / "manifest.js"
        source = manifest.read_text().replace("@kb-labs/e2e-activity-publisher", "@kb-labs/e2e-activity-" + role)
        source = source.replace("journey-activity", "journey-" + role)
        if role == "denied":
            source = source.replace("activity: { read: true, publish: true, update: true }", "activity: { read: true }")
        elif role == "none":
            source = source.replace("activity: { read: true, publish: true, update: true }", "activity: {}")
        elif role == "wildcard":
            source = source.replace("read: true, publish: true, update: true",
                                    "read: { sources: ['*'] }, publish: true, update: true")
        elif role == "auditor":
            source = source.replace("read: true, publish: true, update: true",
                                    "read: { sources: ['@kb-labs/e2e-activity-publisher'] }, publish: true, update: true")
        manifest.write_text(source)
        package = target / "package.json"
        package.write_text(package.read_text().replace("@kb-labs/e2e-activity-publisher", "@kb-labs/e2e-activity-" + role))
    sdk_link = target / "node_modules/@kb-labs/sdk"
    sdk_link.parent.mkdir(parents=True)
    sdk_link.symlink_to(sdk_path(env), target_is_directory=True)
    run_command(["node", "build.mjs"], cwd=target, env=env, check=True, capture_output=True, text=True)
    call(cli, root, ["marketplace", "plugins", "add", "--link", str(target.relative_to(root))], env)
    return target


def invoke(cli: str, root: Path, env: dict[str, str], operation: str, marker: str, id_: str = "", *, role: str = "publisher",
           failure: bool = False):
    args = ["journey-" + ("activity" if role == "publisher" else role), "publish", "--operation", operation, "--marker", marker]
    if id_:
        args += ["--id", id_]
    return call(cli, root, args, env, failure=failure)



def restrict_reader(target: Path, env: dict[str, str]) -> None:
    manifest = target / "manifest.js"
    manifest.write_text(manifest.read_text().replace(
        "activity: { read: true, publish: true, update: true }", "activity: { read: true }"))
    run_command(["node", "build.mjs"], cwd=target, env=env, check=True, capture_output=True, text=True)


def check_source_scopes(cli: str, a: Path, b: Path, env: dict[str, str], marker: str, root: dict,
                        reader_target: Path) -> str | None:
    # Seed the reader's own tree while its manifest still grants publication.
    own = invoke(cli, a, env, "create", marker + "-reader", role="reader")["root"]
    child = invoke(cli, a, env, "attach", marker + "-reader-child", own["id"], role="reader")
    event = invoke(cli, a, env, "event", marker + "-reader-event", own["id"], role="reader")
    restrict_reader(reader_target, env)
    cursor = invoke(cli, a, env, "snapshot", marker, role="reader")["cursor"]
    foreign_child = invoke(cli, a, env, "attach", marker + "-foreign-child", root["id"])
    foreign_event = invoke(cli, a, env, "event", marker + "-foreign-event", root["id"])
    third = invoke(cli, a, env, "create", marker + "-third", role="wildcard")["root"]
    invoke(cli, a, env, "read", marker, root["id"], role="reader", failure=True)
    invoke(cli, a, env, "children", marker, root["id"], role="reader", failure=True)
    invoke(cli, a, env, "denied", marker + "-reader-write", root["id"], role="reader", failure=True)
    live = invoke(cli, a, env, "snapshot", marker, role="reader")
    history = invoke(cli, a, env, "history", marker, role="reader")
    own_children = invoke(cli, a, env, "children", marker, own["id"], role="reader")
    changes = invoke(cli, a, env, "changes", cursor, role="reader")
    if any(record.get("source") != "@kb-labs/e2e-activity-reader" for record in live["records"]):
        return "Read-only plugin saw another source in snapshot"
    if any(record.get("source") != "@kb-labs/e2e-activity-reader" for record in history["records"]):
        return "Read-only plugin saw another source in history"
    if event["id"] not in {record["id"] for record in history["records"]}:
        return "Read-only plugin did not see its own event"
    if own_children["count"] != 1 or own_children["records"][0]["id"] != child["id"]:
        return "Read-only plugin did not see its own child count"
    hidden = {root["id"], foreign_child["id"], foreign_event["id"], third["id"]}
    if any(change.get("recordId") in hidden for change in changes["transitions"]):
        return "Read-only plugin saw another source in changes"
    granted = invoke(cli, a, env, "read", marker, root["id"], role="auditor")
    if granted["record"]["id"] != root["id"]:
        return "Explicitly granted source could not be read"
    invoke(cli, a, env, "read", marker, third["id"], role="auditor", failure=True)
    wildcard = invoke(cli, a, env, "read", marker, root["id"], role="wildcard")
    if wildcard["record"]["id"] != root["id"]:
        return "Wildcard read did not return the granted source"
    invoke(cli, a, env, "update-foreign", str(root["version"]), root["id"], role="wildcard", failure=True)
    invoke(cli, b, env, "read", marker, root["id"], role="publisher", failure=True)
    invoke(cli, a, env, "snapshot", marker, role="none", failure=True)
    invoke(cli, a, env, "denied", marker + "-none-write", root["id"], role="none", failure=True)
    return None


def activity_plugin_journey(project_a: Path, project_b: Path, env: dict[str, str]) -> str | None:
    import uuid
    cli = env.get("KB_JOURNEY_CLI_PATH", "")
    if not cli or not Path(cli).is_file():
        return "BLOCKED: installed CLI unavailable for Activity plugin"
    marker = "plugin-activity-" + str(uuid.uuid4())
    installed = []
    try:
        for root, role in ((project_a, "publisher"), (project_b, "publisher"), (project_a, "denied"),
                           (project_a, "auditor"), (project_a, "reader"), (project_a, "wildcard"), (project_a, "none"),
                           (project_b, "wildcard")):
            path = install(cli, root, env, role=role)
            installed.append((root, path, role))
        before = invoke(cli, project_a, env, "snapshot", marker)["records"]
        before_again = invoke(cli, project_a, env, "snapshot", marker)["records"]
        if {r["id"] for r in before} != {r["id"] for r in before_again}:
            return "Calling the Activity hook created work"
        created = invoke(cli, project_a, env, "create", marker)
        root = created["root"]
        after = invoke(cli, project_a, env, "snapshot", marker)["records"]
        if {r["id"] for r in after} != {r["id"] for r in before} | {root["id"]}:
            return "Plugin publication created unexpected additional work"
        read = created["read"]["record"]
        if (root["id"] != read["id"] or read["source"] != "@kb-labs/e2e-activity-publisher"
                or read["status"] != "running" or read["progress"]["message"] != "Fixture progress"):
            return "Plugin hook and native context disagree on the published activity"
        cli_read = call(cli, project_a, ["activity", "read", "--input", json.dumps({"id": root["id"]})], env)
        if cli_read["record"]["id"] != root["id"] or cli_read["record"]["version"] != read["version"]:
            return "Separate CLI process did not read the plugin activity"
        invoke(cli, project_b, env, "read", marker, root["id"], failure=True)
        invoke(cli, project_b, env, "attach", marker + "-foreign", root["id"], failure=True)
        invoke(cli, project_a, env, "denied", marker + "-denied", root["id"], role="denied", failure=True)
        restricted = invoke(cli, project_a, env, "read", marker, root["id"], role="denied", failure=True)
        if marker in json.dumps(restricted):
            return "Restricted publisher received another publisher's activity"
        audited = invoke(cli, project_a, env, "read", marker, root["id"], role="auditor")
        if audited["record"]["id"] != root["id"]:
            return "Explicit project read did not return the other publisher's activity"
        reader_target = project_a / ".kb/plugins/activity-reader"
        scope_error = check_source_scopes(cli, project_a, project_b, env, marker, root, reader_target)
        if scope_error:
            return scope_error
        invoke(cli, project_b, env, "read", marker, root["id"], role="wildcard", failure=True)
        request = invoke(cli, project_a, env, "open", marker, root["id"])
        call(cli, project_a, ["activity", "interaction-answer", "--input", json.dumps({
            "id": request["id"], "expectedVersion": request["version"],
            "answer": "fixture secret answer", "requestKey": marker + "-answer",
        })], env)
        collected = invoke(cli, project_a, env, "collect", marker, request["id"])
        if collected["receipt"]["answer"] != "fixture secret answer":
            return "Plugin did not retrieve the answer"
        history = call(cli, project_a, ["activity", "snapshot", "--input", json.dumps({
            "view": "history", "filters": {"source": "@kb-labs/e2e-activity-publisher"},
        })], env)
        if "fixture secret answer" in json.dumps(history):
            return "Answer text appeared in Activity history"
        finished = invoke(cli, project_a, env, "finish", marker, root["id"])
        if finished["child"]["parentId"] != root["id"] or finished["root"]["status"] != "completed":
            return "Plugin did not complete its linked child and root"
    except (ValueError, KeyError, TypeError, OSError, ProcessError) as error:
        return str(error)
    finally:
        for root, path, role in reversed(installed):
            call(cli, root, ["marketplace", "uninstall", "@kb-labs/e2e-activity-" + role], env)
            shutil.rmtree(path)
    return None



def activity_plugin_workflow(project: Path, env: dict[str, str]) -> str | None:
    import time
    import uuid
    cli = env.get("KB_JOURNEY_CLI_PATH", "")
    if not cli or not Path(cli).is_file():
        return "BLOCKED: installed CLI unavailable for Activity workflow"
    marker = "plugin-workflow-" + str(uuid.uuid4())
    workflow_id = "activity-plugin-" + uuid.uuid4().hex
    target = None
    workflow = project / ".kb" / "workflows" / (workflow_id + ".yml")
    try:
        target = install(cli, project, env)
        workflow.parent.mkdir(parents=True, exist_ok=True)
        workflow.write_text(f"""name: {workflow_id}
version: 1.0.0
on:
  manual: true
jobs:
  main:
    runsOn: local
    steps:
      - id: publish
        name: Publish Activity
        uses: command:journey-activity publish
        with:
          operation: create
          marker: {marker}
      - id: observe
        name: Observe Activity
        uses: command:journey-activity publish
        with:
          operation: observe
          marker: {marker}
""", encoding="utf-8")
        run = call(cli, project, ["workflow", "run", "--workflow-id=" + workflow_id], env)
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            detail = call(cli, project, ["workflow", "runs", "view", run["runId"], "--json=all"], env)
            if detail["status"] in ("success", "failed", "cancelled"):
                break
            time.sleep(2)
        else:
            return "Activity plugin workflow did not finish"
        if detail["status"] != "success":
            return "Activity plugin workflow failed: " + json.dumps(detail)
        steps = [step for job in detail["jobs"] for step in job["steps"]]
        publish_step = next(
            (step for step in steps if step.get("id") == "publish" or step.get("name") == "Publish Activity"),
            None,
        )
        step_id = publish_step.get("activityId") if isinstance(publish_step, dict) else None
        if not step_id:
            return "Activity workflow publish step missing activityId"
        records = call(cli, project, ["activity", "snapshot", "--input", json.dumps({
            "view": "live", "filters": {"source": "@kb-labs/e2e-activity-publisher"}, "pageSize": 200,
        })], env)["records"]
        matches = [record for record in records if record["title"] == marker]
        if len(matches) != 1 or matches[0].get("parentId") != step_id:
            return "Plugin publication did not link to the workflow step"
        # The second step only reads. It must not publish another record.
        if len([record for record in records if record.get("parentId") == step_id]) != 1:
            return "Read-only plugin invocation created extra work"
    except (ValueError, KeyError, TypeError, OSError, StopIteration, ProcessError) as error:
        return str(error)
    finally:
        workflow.unlink(missing_ok=True)
        if target:
            call(cli, project, ["marketplace", "uninstall", "@kb-labs/e2e-activity-publisher"], env)
            shutil.rmtree(target)
    return None



def make_fixture_root(prefix: str) -> Path:
    import tempfile
    root = Path(tempfile.mkdtemp(prefix=prefix)).resolve()
    (root / ".kb-activity-fixture-root").write_text("kb-activity-plugin-fixture-v1", encoding="utf-8")
    return root


def browser_setup(env: dict[str, str]) -> dict:
    import tempfile
    import uuid
    cli = env["KB_JOURNEY_CLI_PATH"]
    directory = make_fixture_root("kb-studio-activity-")
    marker = "studio-plugin-activity-" + str(uuid.uuid4())
    try:
        names = {name: "Activity-" + name + "-" + directory.name for name in ("A", "B")}
        for name in ("A", "B"):
            project = directory / names[name]
            project.mkdir()
            call(cli, directory, ["project", "add", str(project)], env)
            install(cli, project, env)
        created = invoke(cli, directory / names["A"], env, "create", marker)
        return {"directory": str(directory), "marker": marker, "id": created["root"]["id"], "nameA": names["A"]}
    except Exception:
        browser_cleanup(str(directory), env)
        raise


def browser_cleanup(directory: str, env: dict[str, str]) -> None:
    import tempfile
    root = Path(directory).resolve()
    marker = root / ".kb-activity-fixture-root"
    if (root.parent != Path(tempfile.gettempdir()).resolve()
            or not root.name.startswith(("kb-studio-activity-", "kb-native-activity-"))
            or not marker.is_file() or marker.read_text(encoding="utf-8") != "kb-activity-plugin-fixture-v1"):
        raise ValueError("Refusing to clean up a path outside the generated Activity fixture")
    cli = env["KB_JOURNEY_CLI_PATH"]
    projects = call(cli, root, ["project", "list"], env)["projects"]
    registered = {Path(project["path"]).resolve() for project in projects if project.get("path")}
    for project in root.iterdir():
        if project.is_dir() and project.resolve() in registered:
            call(cli, root, ["project", "remove", str(project.resolve()), "--yes"], env)
    shutil.rmtree(root)


if __name__ == "__main__":
    import sys
    env = dict(os.environ)
    env.setdefault("KB_JOURNEY_CLI_PATH", env.get("KB_STUDIO_KB_BIN", ""))
    command, *args = sys.argv[1:]
    if command == "setup":
        result = browser_setup(env)
    elif command == "finish":
        directory, marker, id_, name = args
        result = invoke(env["KB_JOURNEY_CLI_PATH"], Path(directory) / name, env, "finish", marker, id_)
    elif command == "local":
        import tempfile
        directory = make_fixture_root("kb-native-activity-")
        cli = env["KB_JOURNEY_CLI_PATH"]
        try:
            for name in ("A", "B"):
                project = directory / name
                project.mkdir()
                call(cli, directory, ["project", "add", str(project)], env)
            error = activity_plugin_journey(directory / "A", directory / "B", env)
            if error:
                raise RuntimeError(error)
            if args and args[0] == "workflow":
                error = activity_plugin_workflow(directory / "A", env)
                if error:
                    raise RuntimeError(error)
            result = {"status": "PASS"}
        finally:
            browser_cleanup(str(directory), env)
    elif command == "cleanup":
        browser_cleanup(args[0], env)
        result = {}
    else:
        raise SystemExit("Unknown fixture command")
    print(json.dumps(result))
