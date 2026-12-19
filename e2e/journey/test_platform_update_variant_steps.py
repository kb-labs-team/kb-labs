from __future__ import annotations
from platform_update_variant_steps import _installed_marketplace_adapter_snapshot

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from platform_update_variant_steps import _file_fingerprints, _install_vibeproxy_adapter, _wait_for_staging_event, run_platform_update_variant_steps
from service_steps import Journey
from installed_fixture import layout_relative, layout_value
from journey_resources import workspace_resource
from invocations import catalogued_error_hint, catalogued_error_message


def _versioned_platform(root: Path, version: str) -> Path:
    platform = root / "platform"
    version_root = platform / "versions" / "v1"
    (version_root / ".kb/v2").mkdir(parents=True)
    generated = version_root / layout_value("generatedRuntimeConfig")
    generated.parent.mkdir(parents=True)
    generated.write_text("{}\n")
    (version_root / ".kb/kb.config.jsonc").write_text("{}\n")
    (version_root / ".kb/marketplace.lock").write_text('{"plugins":[]}\n')
    (version_root / ".kb/v2/receipt.json").write_text(json.dumps({
        "plan": {"serviceGraph": {"platformVersion": version}},
    }))
    platform.mkdir(exist_ok=True)
    (platform / "state").mkdir()
    (platform / "state" / "opaque-runtime-state.bin").write_bytes(b"fixture state")
    (platform / "current").symlink_to(Path("versions/v1"), target_is_directory=True)
    return platform


class PlatformUpdateVariantStepsTests(unittest.TestCase):
    def test_installed_marketplace_adapter_snapshot_captures_identity_dependencies_and_ranges(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = _versioned_platform(Path(directory), "3.2.0") / "versions" / "v1"
            package = "@kb-labs/adapters-vibeproxy"
            package_root = root / "node_modules" / "@kb-labs" / "adapters-vibeproxy"
            (package_root / "dist").mkdir(parents=True)
            (package_root / "package.json").write_text(json.dumps({
                "name": package,
                "version": "2.120.1",
                "dependencies": {"@kb-labs/shared-http": "^2.120.0"},
                "peerDependencies": {"@kb-labs/sdk": ">=2.120.0 <3.0.0"},
            }))
            (package_root / "dist/manifest.json").write_text(json.dumps({
                "compatibility": {"platformRange": ">=2.120.0 <3.0.0", "sdkRange": ">=2.120.0 <3.0.0"},
            }))
            lock_path = root / layout_value("versionStatePaths.kb_marketplace_lock")
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            lock_path.write_text(json.dumps({"adapters": {"vibeproxy-llm": {
                "source": "marketplace",
                "package": package,
                "version": "2.120.1",
                "resolvedPath": "node_modules/@kb-labs/adapters-vibeproxy",
            }}}))

            for dependency in ("@kb-labs/shared-http", "@kb-labs/sdk"):
                dependency_root = root / "node_modules" / dependency
                dependency_root.mkdir(parents=True)
                (dependency_root / "package.json").write_text(json.dumps({"name": dependency, "version": "2.120.1"}))

            snapshot = _installed_marketplace_adapter_snapshot(root, package)
            self.assertEqual(snapshot["id"], "vibeproxy-llm")
            self.assertEqual(snapshot["source"], "marketplace")
            self.assertEqual(snapshot["version"], "2.120.1")
            self.assertEqual(snapshot["dependencies"], {"@kb-labs/shared-http": "^2.120.0"})
            self.assertEqual(snapshot["peerDependencies"], {"@kb-labs/sdk": ">=2.120.0 <3.0.0"})
            self.assertEqual(snapshot["compatibility"]["platformRange"], ">=2.120.0 <3.0.0")

            package_manifest_path = package_root / "package.json"
            changed_manifest = json.loads(package_manifest_path.read_text())
            changed_manifest["dependencies"]["@kb-labs/shared-http"] = "^2.121.0"
            package_manifest_path.write_text(json.dumps(changed_manifest))
            changed_snapshot = _installed_marketplace_adapter_snapshot(root, package)
            self.assertNotEqual(snapshot["dependencies"], changed_snapshot["dependencies"],
                                "the installed update assertion must observe real package dependency changes")

    def test_snapshot_accepts_absent_compatibility_and_detects_transitive_changes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            package = "@kb-labs/adapters-vibeproxy"
            adapter = root / "node_modules/@kb-labs/adapters-vibeproxy"
            (adapter / "dist").mkdir(parents=True)
            (adapter / "package.json").write_text(json.dumps({
                "name": package, "version": "1.0.0", "dependencies": {"dep": "^1"},
            }))
            (adapter / "dist/manifest.json").write_text("{}")
            dependency = root / "node_modules/dep"
            dependency.mkdir()
            (dependency / "package.json").write_text(json.dumps({"name": "dep", "version": "1.0.0",
                                                                  "dependencies": {"leaf": "^1"}}))
            leaf = root / "node_modules/leaf"
            leaf.mkdir()
            (leaf / "package.json").write_text(json.dumps({"name": "leaf", "version": "1.0.0"}))
            lock = root / layout_value("versionStatePaths.kb_marketplace_lock")
            lock.parent.mkdir(parents=True, exist_ok=True)
            lock.write_text(json.dumps({"adapters": {"vibeproxy": {
                "source": "marketplace", "package": package, "version": "1.0.0",
                "resolvedPath": str(adapter.relative_to(root)),
            }}}))
            before = _installed_marketplace_adapter_snapshot(root, package)
            self.assertIsNone(before["compatibility"])
            (leaf / "package.json").write_text(json.dumps({"name": "leaf", "version": "1.0.1"}))
            self.assertNotEqual(before["closure"], _installed_marketplace_adapter_snapshot(root, package)["closure"])

    def test_installed_marketplace_adapter_snapshot_rejects_identity_and_path_mismatch(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = _versioned_platform(Path(directory), "3.2.0") / "versions" / "v1"
            lock_path = root / layout_value("versionStatePaths.kb_marketplace_lock")
            lock_path.parent.mkdir(parents=True, exist_ok=True)
            lock_path.write_text(json.dumps({"adapters": {"vibeproxy-llm": {
                "source": "marketplace", "package": "@kb-labs/adapters-vibeproxy",
                "version": "2.120.1", "resolvedPath": "../../outside",
            }}}))
            with self.assertRaisesRegex(RuntimeError, "unsafe installed package path"):
                _installed_marketplace_adapter_snapshot(root, "@kb-labs/adapters-vibeproxy")

    def test_post_update_sqlite_marker_must_survive_restart(self):
        from platform_update_variant_steps import _write_update_marker, _read_update_marker
        import sqlite3
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "existing.sqlite"
            with sqlite3.connect(database) as connection:
                connection.execute("CREATE TABLE existing (value TEXT)")
            _write_update_marker(database, "after-update")
            _read_update_marker(database, "after-update")
            with sqlite3.connect(database) as connection:
                connection.execute("DELETE FROM journey_update_marker")
            with self.assertRaisesRegex(RuntimeError, "marker"):
                _read_update_marker(database, "after-update")

    def test_preservation_fingerprints_cover_owned_files_but_not_mutable_database_or_caches(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "platform"
            project = Path(directory) / "project"
            project.mkdir()
            current = root / layout_value("currentLink")
            current.mkdir(parents=True)
            layout = json.loads(workspace_resource(
                "tools", "kb-create", "v2", "contracts", "platform-layout.json").read_text())
            protected = [
                current / projection["platformPath"]
                for projection in layout["sharedRuntimePaths"]
                if projection.get("preserveUserState") is True and projection.get("kind") == "file"
            ]
            protected.extend(
                current / entry["path"] for entry in layout["versionStatePaths"]
                if entry.get("preserveUserState") is True and entry.get("kind") == "file"
            )
            self.assertTrue(protected, "platform layout must identify preserved user-state files")
            for path in protected:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("preserve me")
            (project / ".kb").mkdir()
            (project / ".kb" / "project.json").write_text("project identity")
            database = root / layout_value("sharedStateDirectory") / "data" / "analytics.sqlite"
            database.parent.mkdir(parents=True)
            database.write_bytes(b"sqlite bytes can change while durable rows remain")
            cache = root / layout_relative("sharedStateDirectory", "package-manager/xdg-data/pnpm/index.db")
            cache.parent.mkdir(parents=True)
            cache.write_bytes(b"package cache")

            fingerprints = _file_fingerprints(root, (project,))

        self.assertTrue(all(str(path) in fingerprints for path in protected))
        self.assertIn(str(project / ".kb" / "project.json"), fingerprints)
        self.assertNotIn(str(database), fingerprints)
        self.assertNotIn(str(cache), fingerprints)

    def test_update_fixture_installs_vibeproxy_through_platform_marketplace(self) -> None:
        calls = []

        def run(args, cwd):
            calls.append((args, cwd))
            return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {"package": "@kb-labs/adapters-vibeproxy"}}), "")

        with tempfile.TemporaryDirectory() as directory:
            cwd = Path(directory)
            _install_vibeproxy_adapter("/platform/bin/kb", run, cwd)

        self.assertEqual(len(calls), 1)
        args, called_cwd = calls[0]
        self.assertEqual(called_cwd, cwd)
        self.assertEqual(args[1:], ["marketplace", "install", "@kb-labs/adapters-vibeproxy",
                                   "--scope", "platform", "--json"])

    def test_marketplace_refusal_keeps_structured_error_on_journey_step(self) -> None:
        catalog = Path(__file__).resolve().parents[2] / "core" / "platform" / "src" / "error-envelope" / "errors.catalog.json"
        errors = json.loads(catalog.read_text(encoding="utf-8"))["codes"]
        error = next(item for item in errors if item["code"] == "KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING")
        result = subprocess.CompletedProcess(
            ["kb", "marketplace", "install"], 1,
            json.dumps({"ok": False, "error": {"code": error["code"], "message": error["message"]}}), "")
        journey = Journey("local", "marketplace-structured-error")
        step = journey.step("Marketplace install", "marketplace", lambda: _install_vibeproxy_adapter(
            "kb", lambda _args, _cwd: result, Path("/tmp")))

        self.assertEqual(step.status, "FAIL")
        self.assertEqual(step.details["error"], {"code": error["code"], "message": error["message"]})

    def test_installed_steps_register_each_update_variant_claim(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            platform = _versioned_platform(root, "3.2.0")
            project_a, project_b = root / "project-a", root / "project-b"
            for project in (project_a, project_b):
                project.mkdir()
            indexes = {name: root / f"{name}.json" for name in
                       ("base", "update", "patch", "minor", "jump", "next", "bad", "config", "doctor", "failed", "healthy")}
            registered = []

            def capture_step(journey, name, capability, check, cases=(), details=None, *, requires=()):
                registered.append((name, list(cases), check, tuple(requires)))

            def fake_runner(args, cwd):
                if args[1] == "project":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {}}), "")
                if args[1] in ("--version", "version"):
                    code = "KB_CLI_PLATFORM_VERSION_UNAVAILABLE"
                    return subprocess.CompletedProcess(args, 1, json.dumps({"ok": False, "error": {
                        "code": code, "message": catalogued_error_message(code),
                        "hint": catalogued_error_hint(code)}}), "")
                if args[1] == "update":
                    code = "KB_INSTALL_APPLY_FAILED"
                    return subprocess.CompletedProcess(args, 1, json.dumps({"ok": False, "error": {
                        "code": code, "message": catalogued_error_message(code),
                        "cause": "artifact checksum mismatch for fixture binary",
                        "hint": catalogued_error_hint(code)}}), "")
                if args[1] == "status":
                    return subprocess.CompletedProcess(args, 0, json.dumps({"ok": True, "data": {
                        "runningVersion": "3.2.0", "installedVersion": "3.2.0"}}), "")
                raise AssertionError(f"unexpected fake product command: {args[1]}")

            request_file = root / "request.json"
            request_file.write_text("{}\n")
            for index in indexes.values():
                index.write_text(json.dumps({"channels": {"stable": "3.2.1"}}))

            with patch.object(Journey, "step", capture_step), patch.dict(
                    os.environ, {"KB_JOURNEY_SELECTED_STEPS": "S-023.12"}):
                run_platform_update_variant_steps(
                    mode="local", launcher="kb-create", kb_binary="kb",
                    platform_root=platform, project_a=project_a, project_b=project_b,
                    request_file=request_file, base_index=indexes["base"], update_index=indexes["update"],
                    patch_index=indexes["patch"],
                    minor_index=indexes["minor"], jump_index=indexes["jump"],
                    next_index=indexes["next"], bad_checksum_index=indexes["bad"],
                    config_failure_index=indexes["config"], doctor_failure_index=indexes["doctor"],
                    failed_host_index=indexes["failed"], healthy_host_index=indexes["healthy"],
                    run=fake_runner, run_interactive=fake_runner,
                )
            claims = {case for _, cases, _, _ in registered for case in cases}
            self.assertTrue({"S-023.9", "S-023.10", "S-023.11", "S-023.12", "S-023.13",
                             "S-023.14", "S-023.15", "S-024.6", "S-194.7"}.issubset(claims))
            self.assertEqual(len(registered), 13)
            fixture_step = next(requires for name, _, _, requires in registered
                                if name == "prepare update preservation baseline")
            self.assertEqual(fixture_step, ("state:project-registered",))
            for claim in ("S-023.10", "S-023.15"):
                dependencies = next(requires for _, cases, _, requires in registered if claim in cases)
                self.assertIn("step:prepare update preservation baseline", dependencies)
            checksum_step = next(check for name, _, check, _ in registered
                                 if name == "reject corrupted sealed binary without changing N")
            checksum_step()
            missing_owner_step = next(check for name, _, check, _ in registered
                                      if name == "refuse CLI version when the platform receipt is missing")
            missing_owner_step()

    def test_n_plus_two_plan_requires_every_intervening_sealed_note(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            platform = _versioned_platform(root, "3.0.0")
            project_a, project_b = root / "project-a", root / "project-b"
            project_a.mkdir()
            project_b.mkdir()
            indexes = {name: root / f"{name}.json" for name in
                       ("base", "update", "patch", "minor", "jump", "next", "bad", "config", "doctor", "failed", "healthy")}
            versions = {"base": "3.0.0", "update": "3.0.1", "patch": "3.0.1", "minor": "3.1.0", "jump": "3.0.2",
                        "next": "3.0.1", "bad": "3.0.2", "config": "3.1.1", "doctor": "3.1.2", "failed": "3.2.0",
                        "healthy": "3.2.1"}
            for name, index in indexes.items():
                version = versions[name]
                index.write_text(json.dumps({"channels": {"stable": version}, "platforms": [
                    {"version": version, "releaseNotes": f"Release {version} notes."}]}))
            request_file = root / "request.json"
            request_file.write_text("{}\n")
            registered = []

            def capture_step(journey, name, capability, check, cases=(), details=None, *, requires=()):
                registered.append((name, list(cases), check))

            def fake_runner(args, cwd):
                if args[1] == "plan":
                    response = {"ok": True, "data": {"updateSummary": {"releaseNotes": [
                        {"version": "3.0.1", "notes": "Release 3.0.1 notes."},
                        {"version": "3.0.2", "notes": "Release 3.0.2 notes."},
                    ]}}}
                    return subprocess.CompletedProcess(args, 0, json.dumps(response), "")
                raise AssertionError(f"unexpected fake product command: {args[1]}")

            with patch.object(Journey, "step", capture_step), patch.dict(
                    os.environ, {"KB_JOURNEY_SELECTED_STEPS": "S-023.2"}):
                run_platform_update_variant_steps(
                    mode="local", launcher="kb-create", kb_binary="kb",
                    platform_root=platform, project_a=project_a, project_b=project_b,
                    request_file=request_file, base_index=indexes["base"], update_index=indexes["update"],
                    patch_index=indexes["patch"], minor_index=indexes["minor"], jump_index=indexes["jump"],
                    next_index=indexes["next"], bad_checksum_index=indexes["bad"],
                    config_failure_index=indexes["config"], doctor_failure_index=indexes["doctor"],
                    failed_host_index=indexes["failed"], healthy_host_index=indexes["healthy"],
                    run=fake_runner, run_interactive=fake_runner,
                )
            plan_step = next(check for name, cases, check in registered if "S-023.2" in cases)
            plan_step()

    # case: S-023.13
    def test_wait_for_staging_event_unwraps_clikit_stream_data(self):
        import threading

        class FakeProcess:
            def __init__(self, lines):
                self.lines = lines
                self.changed = threading.Condition()
                self.process = self

            def poll(self):
                return 0

        wrapped = FakeProcess([json.dumps({"ok": True, "data": {
            "phase": "Download and verify artifacts",
            "state": "started",
        }})])
        self.assertTrue(_wait_for_staging_event(wrapped, timeout=1))


if __name__ == "__main__":
    unittest.main()
