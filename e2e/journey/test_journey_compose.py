from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

from test_environment import isolated_environment, require_compose_command


ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "e2e" / "journey" / "run.sh"


class JourneyNativeLaneTests(unittest.TestCase):
    """The native lane declares no container runtime; the registry owner runs Verdaccio natively."""

    def test_release_matrix_preserves_artifact_scopes_when_collecting_reports(self):
        workflow = (ROOT / ".github/workflows/reusable-installer-journey.yml").read_text()
        for mode in ("local", "secured"):
            restore = workflow.split(f"- name: Restore {mode} journey results", 1)[1].split("- name:", 1)[0]
            self.assertIn(f"pattern: service-journey-results-{mode}-*", restore)
            self.assertIn(f"path: .journey/reports/{mode}", restore)
        self.assertNotIn("merge-multiple: true", workflow)
        self.assertIn("--reports .journey/reports/local", workflow)

    def test_candidate_artifact_inventory_excludes_os_specific_devkit_build_output(self):
        workflow = (ROOT / ".github/workflows/reusable-installer-journey.yml").read_text()
        artifact = workflow.split("name: installer-journey-candidate", 1)[1].split("retention-days:", 1)[0]
        self.assertIn("e2e/packages/*.tgz", artifact)
        self.assertIn(".journey/release/**", artifact)
        self.assertNotIn("tools/kb-devkit/kb-devkit", artifact)

    def test_native_registry_owner_detects_zombie_without_waiting_on_it_as_live(self):
        script = (
            f'source "{ROOT}/e2e/journey/candidate-services.sh"; '
            'sleep 0.05 & child=$!; sleep 0.2; '
            'if journey_native_registry_owner_running "$child" /bin/sleep; then exit 9; fi; '
            'wait "$child"'
        )
        result = subprocess.run(["bash", "-c", script], cwd=ROOT, capture_output=True,
                                text=True, check=False)
        self.assertEqual(result.returncode, 0, result.stderr)

    # case: S-261.13
    def test_native_dependency_install_isolated_and_stops_its_owned_registry(self):
        with tempfile.TemporaryDirectory(prefix="journey-native-dependencies-") as temporary:
            root = Path(temporary)
            home = root / "home"
            bin_dir = root / "bin"
            bin_dir.mkdir()
            audit = root / "environment.jsonl"
            stopped = root / "registry-stopped"
            fake = """#!/usr/bin/env python3
import http.server, json, os, signal, sys
with open(os.environ['AUDIT_FILE'], 'a', encoding='utf-8') as stream:
    stream.write(json.dumps({key: os.environ.get(key) for key in ('HOME','TMPDIR','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME')}) + '\\n')
args = sys.argv[1:]
port = int(args[args.index('--listen') + 1].rsplit(':', 1)[1])
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'{}')
    def log_message(self, *args): pass
server = http.server.HTTPServer(('127.0.0.1', port), Handler)
def stop(_signum, _frame):
    open(os.environ['STOP_FILE'], 'w').write('stopped')
    os._exit(0)
signal.signal(signal.SIGTERM, stop)
server.serve_forever()
"""
            for name in ("npx", "pnpm", "corepack"):
                path = bin_dir / name
                if name == "npx":
                    path.write_text(fake, encoding="utf-8")
                else:
                    path.write_text("#!/usr/bin/env python3\nimport json, os\n"
                                    "with open(os.environ['AUDIT_FILE'], 'a') as f: f.write(json.dumps({k: os.environ.get(k) for k in ('HOME','TMPDIR','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_CACHE_HOME')})+'\\n')\n",
                                    encoding="utf-8")
                    if name == "pnpm":
                        path.write_text(path.read_text(encoding="utf-8") +
                                        "raise SystemExit(int(os.environ.get('PNPM_EXIT', '0')))\n",
                                        encoding="utf-8")
                path.chmod(0o755)
            env = isolated_environment(
                home, bin_dir,
                required_tools=("bash", "python3", "curl", "sed", "mktemp", "mkdir", "rm", "dirname",
                                "kill", "sleep", "env", "ps", "lsof", "cat", "pwd", "find", "chmod"),
                overrides={"AUDIT_FILE": str(audit), "STOP_FILE": str(stopped),
                           "TMPDIR": str(root / "ambient-tmp"), "RUNNER_TEMP": str(root / "runner-temp")},
            )
            result = subprocess.run(["bash", str(ROOT / "e2e/journey/install-workspace-dependencies.sh"), "--native"],
                                    cwd=ROOT, env=env, capture_output=True, text=True, timeout=30, check=False)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertTrue(stopped.is_file(), result.stderr)
            self.assertTrue((home / ".cache/kb-labs/journey-locks/kb-journey-native.lock").is_file())
            rows = [json.loads(line) for line in audit.read_text().splitlines()]
            self.assertGreaterEqual(len(rows), 2)
            for row in rows:
                for key in ("HOME", "TMPDIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"):
                    self.assertIn("kb-journey-native-deps.", row[key], (key, row[key]))
            self.assertNotIn(str(root / "ambient-tmp"), audit.read_text())

            failed_stop = root / "registry-stopped-after-install-failure"
            failed_env = {**env, "PNPM_EXIT": "19", "STOP_FILE": str(failed_stop)}
            failed = subprocess.run(
                ["bash", str(ROOT / "e2e/journey/install-workspace-dependencies.sh"), "--native"],
                cwd=ROOT, env=failed_env, capture_output=True, text=True, timeout=30, check=False)
            self.assertEqual(failed.returncode, 19, failed.stdout + failed.stderr)
            self.assertTrue(failed_stop.is_file(), failed.stderr)

    def test_native_smoke_declares_the_lane_instead_of_requiring_compose(self):
        with tempfile.TemporaryDirectory(prefix="journey-native-lane-") as temp:
            bin_dir = Path(temp) / "bin"
            bin_dir.mkdir()
            # A stand-in `npx` that serves /-/ping like Verdaccio and records its arguments.
            server = bin_dir / "npx"
            server.write_text("""#!/usr/bin/env python3
import http.server, os, sys
args = sys.argv[1:]
open(os.environ["NPX_ARGS_OUT"], "w").write(" ".join(args))
port = int(args[args.index("--listen") + 1].rsplit(":", 1)[1])
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"{}")
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", port), Handler).serve_forever()
""")
            server.chmod(0o755)
            args_out = Path(temp) / "npx-args.txt"
            env = isolated_environment(
                Path(temp) / "home", bin_dir,
                required_tools=("bash", "python3", "curl", "sed", "mktemp", "mkdir", "rm", "dirname", "kill", "sleep", "env", "ps", "lsof", "cat"),
                overrides={"NPX_ARGS_OUT": str(args_out), "RUNNER_TEMP": temp})
            script = (
                'set -e\n'
                f'source "{ROOT}/e2e/compose-owner.sh"\nsource "{ROOT}/e2e/journey/candidate-services.sh"\n'
                f'journey_compose_init "{ROOT}" native\n'
                'trap journey_stop_registry EXIT\n'
                'journey_start_registry\n'
                'curl --fail --silent "$JOURNEY_REGISTRY_HOST_URL/-/ping"\n'
                'echo "lane=$JOURNEY_LANE_CONTAINER_RUNTIME compose=$COMPOSE_AVAILABLE registry=$JOURNEY_REGISTRY_HOST_URL"\n'
                'journey_stop_registry\n'
                'echo stopped\n'
            )
            result = subprocess.run(["bash", "-c", script], cwd=ROOT, env=env, capture_output=True,
                                    text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("lane=none compose=0", result.stdout)
            self.assertRegex(result.stdout, r"registry=http://127\.0\.0\.1:[1-9][0-9]*")
            self.assertIn("stopped", result.stdout)
            self.assertNotIn("Docker Compose", result.stderr)
            self.assertIn("verdaccio@5", args_out.read_text())
            self.assertIn("127.0.0.1:0", args_out.read_text())

    def test_native_lane_registry_version_matches_the_compose_image(self):
        compose = (ROOT / "e2e" / "docker-compose.yml").read_text()
        services = (ROOT / "e2e" / "journey" / "candidate-services.sh").read_text()
        self.assertIn("image: verdaccio/verdaccio:5", compose)
        self.assertIn('JOURNEY_NATIVE_VERDACCIO_SPEC="verdaccio@5"', services)

    def test_container_lane_without_compose_still_refuses(self):
        with tempfile.TemporaryDirectory(prefix="journey-container-lane-") as temp:
            bin_dir = Path(temp) / "bin"
            bin_dir.mkdir()
            env = isolated_environment(Path(temp) / "home", bin_dir,
                                       required_tools=("bash", "dirname", "python3"))
            script = (f'source "{ROOT}/e2e/compose-owner.sh"\nsource "{ROOT}/e2e/journey/candidate-services.sh"\n'
                      f'journey_compose_init "{ROOT}"\njourney_start_registry\n')
            result = subprocess.run(["bash", "-c", script], cwd=ROOT, env=env, capture_output=True,
                                    text=True, check=False)
            self.assertEqual(result.returncode, 2)
            self.assertIn("Journey registry needs Docker Compose", result.stderr)

    # case: S-285.7
    def test_native_candidate_origin_uses_owned_loopback_without_sudo_or_hosts_edits(self):
        with tempfile.TemporaryDirectory(prefix="journey-native-origin-") as temporary:
            root = Path(temporary)
            workspace = root / "workspace"
            bin_dir = root / "bin"
            fixture = workspace / ".journey/release/journey-candidate/release-index.json"
            binary = workspace / ".journey/release/2.120.1/kb-create-darwin-arm64"
            fixture.parent.mkdir(parents=True)
            binary.parent.mkdir(parents=True)
            fixture.write_bytes(b'{"schema":"kb.create.release-index/v1"}\n')
            binary.write_bytes(b"candidate-binary")
            (workspace / "e2e/journey").mkdir(parents=True)
            shutil.copy2(ROOT / "e2e/compose-owner.sh", workspace / "e2e/compose-owner.sh")
            shutil.copy2(ROOT / "e2e/journey/candidate-services.sh", workspace / "e2e/journey/candidate-services.sh")
            shutil.copy2(ROOT / "e2e/journey/native_origin.py", workspace / "e2e/journey/native_origin.py")
            bin_dir.mkdir()
            sudo_marker = root / "sudo-called"
            fake_sudo = bin_dir / "sudo"
            fake_sudo.write_text(f"#!/bin/sh\ntouch '{sudo_marker}'\nexit 97\n")
            fake_sudo.chmod(0o755)
            env = isolated_environment(
                root / "home", bin_dir,
                required_tools=("bash", "python3", "curl", "cat", "mktemp", "rm", "dirname", "kill", "sleep"),
                overrides={"RUNNER_TEMP": str(root)},
            )
            script = (
                'set -e; '
                f'source "{workspace}/e2e/compose-owner.sh"; '
                f'source "{workspace}/e2e/journey/candidate-services.sh"; '
                f'journey_compose_init "{workspace}" native; '
                'trap journey_stop_native_origin EXIT; '
                'journey_start_native_origin; '
                'printf "origin=%s\\n" "$JOURNEY_NATIVE_ORIGIN_URL"; '
                'curl --fail --silent "$JOURNEY_NATIVE_ORIGIN_URL/journey-candidate/release-index.json"; '
                'curl --fail --silent "$JOURNEY_NATIVE_ORIGIN_URL/2.120.1/kb-create-darwin-arm64"; '
                'journey_stop_native_origin; trap - EXIT; '
                'if curl --fail --silent "$JOURNEY_NATIVE_ORIGIN_URL/journey-candidate/release-index.json"; then exit 9; fi'
            )
            result = subprocess.run(["bash", "-c", script], cwd=workspace, env=env,
                                    capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertRegex(result.stdout, r"origin=http://127\.0\.0\.1:\d+")
            self.assertIn('{"schema":"kb.create.release-index/v1"}', result.stdout)
            self.assertIn("candidate-binary", result.stdout)
            self.assertFalse(sudo_marker.exists(), result.stderr)
            self.assertNotIn("/etc/hosts", result.stdout + result.stderr)


class JourneyComposeMountTests(unittest.TestCase):
    def _fake_compose_environment(self, temp: str) -> tuple[dict[str, str], Path]:
        bin_dir = Path(temp) / "bin"
        bin_dir.mkdir()
        git = bin_dir / "git"
        git.write_text("#!/bin/sh\nprintf 'test-revision\\n'\n")
        git.chmod(0o755)
        compose_args = Path(temp) / "compose-args.txt"
        compose = bin_dir / "docker"
        compose.write_text("""#!/bin/sh
if [ "$1 $2" = 'compose version' ]; then exit 0; fi
shift
printf '%s\\n' "$@" > "$COMPOSE_ARGS_OUT"
case "$*" in
  *' config --format json') printf '{}\\n'; exit 0 ;;
esac
printf '%s\\n' "$@" > "$COMPOSE_ARGS_OUT"
""")
        compose.chmod(0o755)
        env = isolated_environment(Path(temp) / "home", bin_dir,
                                   required_tools=("bash", "git", "dirname", "id", "node", "python3", "mktemp", "rm"),
                                   overrides={"COMPOSE_ARGS_OUT": str(compose_args)})
        return env, compose_args

    def test_compose_owner_canonicalizes_relative_and_symlinked_roots(self):
        with tempfile.TemporaryDirectory(prefix="journey-compose-owner-root-") as temp:
            env, _ = self._fake_compose_environment(temp)
            alias = Path(temp) / "workspace-link"
            alias.symlink_to(ROOT, target_is_directory=True)
            for supplied_root in (".", str(alias)):
                with self.subTest(supplied_root=supplied_root):
                    result = subprocess.run(
                        ["bash", "-c",
                         'source "$1"; journey_compose_init "$2"; printf "%s\\n" "$KB_JOURNEY_WORKSPACE_SOURCE"',
                         "journey-compose-owner", str(ROOT / "e2e" / "compose-owner.sh"), supplied_root],
                        cwd=ROOT, env=env, capture_output=True, text=True, check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(result.stdout.strip(), str(ROOT.resolve()))

    def test_compose_owner_accepts_its_reduced_checkout_without_workspace_manifest(self):
        with tempfile.TemporaryDirectory(prefix="journey-compose-owner-reduced-") as temp:
            env, _ = self._fake_compose_environment(temp)
            reduced_root = Path(temp) / "reduced-checkout"
            (reduced_root / "e2e").mkdir(parents=True)
            owner = reduced_root / "e2e" / "compose-owner.sh"
            shutil.copy2(ROOT / "e2e" / "compose-owner.sh", owner)
            result = subprocess.run(
                ["bash", "-c",
                 'set -e; source "$1"; journey_compose_init "$2"; printf "%s\\n" "$KB_JOURNEY_WORKSPACE_SOURCE"',
                 "journey-compose-owner-reduced", str(owner), str(reduced_root)],
                cwd=reduced_root, env=env, capture_output=True, text=True, check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), str(reduced_root.resolve()))

    def test_compose_owner_rejects_another_existing_workspace(self):
        with tempfile.TemporaryDirectory(prefix="journey-compose-owner-mismatch-") as temp:
            env, _ = self._fake_compose_environment(temp)
            unrelated = Path(temp) / "unrelated"
            unrelated.mkdir()
            result = subprocess.run(
                ["bash", "-c",
                 'source "$1"; if journey_compose_init "$2"; then exit 97; else status=$?; fi; '
                 'printf "%s" "${KB_JOURNEY_WORKSPACE_SOURCE:-}"; exit "$status"',
                 "journey-compose-owner", str(ROOT / "e2e" / "compose-owner.sh"), str(unrelated)],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, "")
        self.assertTrue(result.stderr)

    def test_compose_owner_requires_workspace_root(self):
        with tempfile.TemporaryDirectory(prefix="journey-compose-owner-missing-root-") as temp:
            env, _ = self._fake_compose_environment(temp)
            result = subprocess.run(
                ["bash", "-c",
                 'source "$1"; if journey_compose_init; then exit 97; else exit $?; fi',
                 "journey-compose-owner", str(ROOT / "e2e" / "compose-owner.sh")],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("journey_compose_init requires an existing workspace root", result.stderr)

    def _config(self, *, hosted: bool) -> dict:
        with tempfile.TemporaryDirectory(prefix="journey-compose-render-") as temp:
            bin_dir = Path(temp) / "bin"
            bin_dir.mkdir()
            compose_command = require_compose_command(self)
            env = isolated_environment(Path(temp) / "home", bin_dir,
                                       required_tools=("bash", "git", "dirname", "id", "node", "python3", "mktemp", "rm",
                                                       tuple(compose_command)),
                                       overrides={
                                           "KB_JOURNEY_GIT_REVISION": "test-revision",
                                           "KB_JOURNEY_RUNNER_UID": str(os.getuid()),
                                           "KB_JOURNEY_RUNNER_GID": str(os.getgid()),
                                       })
            composition = Path(temp) / "marketplace-registry-composition"
            producer = ROOT / "services" / "marketplace-registry" / "app" / "scripts" / "render-journey-composition.mjs"
            rendered = subprocess.run(
                ["node", str(producer), "--output", str(composition),
                 "--registry-url", "http://marketplace-registry:5071"],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(rendered.returncode, 0, rendered.stderr)
            producer_output = json.loads(rendered.stdout)
            overlay = Path(producer_output["composeOverlayPath"])
            gateway_secret_file = composition / ".kb" / "gateway-internal.env"
            self.assertEqual(gateway_secret_file.stat().st_mode & 0o777, 0o600)
            secret = gateway_secret_file.read_text().split("=", 1)[1].strip()
            overlay_text = overlay.read_text()
            self.assertNotIn(secret, overlay_text)
            self.assertNotIn(secret, rendered.stdout)
            self.assertIn(str(gateway_secret_file), overlay_text)
            self.assertEqual(overlay_text.count(str(gateway_secret_file)), 2)
            config_override = composition / ".kb" / "kb.config.override.json"
            self.assertTrue(config_override.is_file())
            self.assertFalse((composition / ".kb" / "kb.config.jsonc").exists())
            self.assertFalse((composition / ".kb" / "marketplace.lock").exists())
            self.assertEqual(set(json.loads(config_override.read_text())), {"marketplace"})
            self.assertTrue(overlay.is_file())
            validation = subprocess.run(
                ["node", "--input-type=module", "-e", """
import fs from 'node:fs';
import { validateProductConfig } from './core/config/dist/index.js';
const root = process.argv[1];
const config = JSON.parse(fs.readFileSync(`${root}/.kb/kb.config.override.json`, 'utf8'));
const configResult = validateProductConfig('marketplace', config.marketplace);
if (!configResult.ok) {
  process.stderr.write(JSON.stringify({ config: configResult.errors }));
  process.exitCode = 1;
}
""", str(composition)],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
            self.assertEqual(validation.returncode, 0, validation.stderr)
            if hosted:
                env["CI"] = "true"
                env["GITHUB_ACTIONS"] = "true"
            env["KB_JOURNEY_ONLY"] = "service-marketplace-registry:local"
            result = subprocess.run(
                ["bash", str(RUNNER), "--render-compose-config"],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertEqual(
            result.returncode, 0,
            f"journey Compose rendering failed. Output: {result.stderr.strip()}",
        )
        rendered = json.loads(result.stdout)
        mounts = {
            mount["target"]: mount
            for mount in rendered["services"]["marketplace-registry"].get("volumes", [])
            if mount.get("type") == "bind"
        }
        self.assertEqual(set(mounts), {"/app/.kb/kb.config.override.json"})
        config_source = Path(mounts["/app/.kb/kb.config.override.json"]["source"])
        self.assertEqual(config_source.name, "kb.config.override.json")
        self.assertEqual(config_source.parent.name, ".kb")
        self.assertTrue(all(mount.get("read_only") is True for mount in mounts.values()))
        registry_environment = rendered["services"]["marketplace-registry"].get("environment", {})
        self.assertEqual(registry_environment.get("KB_STATE_DAEMON_URL"), "http://marketplace-state:7777")
        self.assertEqual(registry_environment.get("KB_REGISTRY_URL"), "/api/v1/marketplace-registry")
        return rendered

    def test_default_compose_configuration_does_not_require_registry_lane_inputs(self):
        compose_command = require_compose_command(self)
        with tempfile.TemporaryDirectory(prefix="journey-compose-default-") as temp:
            env = isolated_environment(
                Path(temp) / "home", Path(temp) / "bin", required_tools=(compose_command[0],),
                overrides={
                    "KB_JOURNEY_GIT_REVISION": "test-revision",
                    "KB_JOURNEY_RUNNER_UID": str(os.getuid()),
                    "KB_JOURNEY_RUNNER_GID": str(os.getgid()),
                },
            )
            result = subprocess.run(
                ["/bin/bash", "-c",
                 'source e2e/compose-owner.sh; journey_compose_init "$PWD"; journey_compose config --quiet'],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_registry_proof_volume_is_scoped_to_journey_compose_overlay(self):
        compose_command = require_compose_command(self)
        with tempfile.TemporaryDirectory(prefix="journey-compose-proof-volume-") as temp:
            env = isolated_environment(
                Path(temp) / "home", Path(temp) / "bin", required_tools=(compose_command[0],),
                overrides={
                    "KB_JOURNEY_GIT_REVISION": "test-revision",
                    "KB_JOURNEY_RUNNER_UID": str(os.getuid()),
                    "KB_JOURNEY_RUNNER_GID": str(os.getgid()),
                    "KB_JOURNEY_WORKSPACE_SOURCE": str(ROOT),
                    "KB_JOURNEY_NODE_BASE_IMAGE": "node:24-alpine",
                },
            )
            base = subprocess.run(
                [*compose_command, "-f", "e2e/docker-compose.yml", "config", "--format", "json"],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
            journey = subprocess.run(
                [*compose_command, "-f", "e2e/docker-compose.yml", "-f",
                 "e2e/journey/docker-compose.yml", "config", "--format", "json"],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertEqual(base.returncode, 0, base.stderr)
        self.assertEqual(journey.returncode, 0, journey.stderr)
        base_config = json.loads(base.stdout)
        journey_config = json.loads(journey.stdout)
        self.assertNotIn("journey-registry-proof", base_config.get("volumes", {}))
        self.assertIn("journey-registry-proof", journey_config.get("volumes", {}))
        publisher_mounts = journey_config["services"]["publisher"].get("volumes", [])
        self.assertTrue(any(mount.get("target") == "/journey-registry-proof"
                            for mount in publisher_mounts))

    def test_internal_network_setting_renders_an_offline_journey_network(self):
        compose_command = require_compose_command(self)
        with tempfile.TemporaryDirectory(prefix="journey-compose-offline-") as temp:
            env = isolated_environment(
                Path(temp) / "home", Path(temp) / "bin", required_tools=(compose_command[0],),
                overrides={
                    "KB_JOURNEY_GIT_REVISION": "test-revision",
                    "KB_JOURNEY_RUNNER_UID": str(os.getuid()),
                    "KB_JOURNEY_RUNNER_GID": str(os.getgid()),
                    "KB_JOURNEY_NETWORK_INTERNAL": "true",
                },
            )
            result = subprocess.run(
                ["/bin/bash", "-c",
                 'source e2e/compose-owner.sh; journey_compose_init "$PWD"; journey_compose config --format json'],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        rendered = json.loads(result.stdout)
        self.assertTrue(rendered["networks"]["journey"]["internal"])

    def test_compose_configuration_rejects_missing_workspace_source(self):
        compose_command = require_compose_command(self)
        with tempfile.TemporaryDirectory(prefix="journey-compose-missing-source-") as temp:
            env = isolated_environment(
                Path(temp) / "home", Path(temp) / "bin", required_tools=(tuple(compose_command),),
                overrides={
                    "KB_JOURNEY_GIT_REVISION": "test-revision",
                    "KB_JOURNEY_RUNNER_UID": str(os.getuid()),
                    "KB_JOURNEY_RUNNER_GID": str(os.getgid()),
                },
            )
            result = subprocess.run(
                [*compose_command, "-f", "e2e/docker-compose.yml", "-f",
                 "e2e/journey/docker-compose.yml", "config", "--quiet"],
                cwd=ROOT, env=env, capture_output=True, text=True, check=False,
            )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("KB_JOURNEY_WORKSPACE_SOURCE", result.stderr)

    def test_registry_lane_adds_producer_overlay_through_compose_owner(self):
        for action, suffix in (("--render-compose-config", ["config", "--format", "json"]),
                               ("--down", ["down", "--remove-orphans"])):
            with tempfile.TemporaryDirectory(prefix="journey-compose-registry-owner-") as temp:
                env, compose_args = self._fake_compose_environment(temp)
                env["KB_JOURNEY_ONLY"] = "service-marketplace-registry:local"
                result = subprocess.run(
                    ["bash", str(RUNNER), action], cwd=ROOT, env=env,
                    capture_output=True, text=True, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                args = compose_args.read_text().splitlines()
            self.assertEqual(args.count("-f"), 3)
            self.assertTrue(any(argument.endswith("docker-compose.registry.yml") for argument in args))
            self.assertEqual(args[-len(suffix):], suffix)

    def test_default_compose_owner_uses_only_default_files(self):
        with tempfile.TemporaryDirectory(prefix="journey-compose-default-owner-") as temp:
            env, compose_args = self._fake_compose_environment(temp)
            env["COMPOSE_PROFILES"] = "marketplace-registry"
            result = subprocess.run(
                ["bash", str(RUNNER), "--render-compose-config"], cwd=ROOT, env=env,
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            args = compose_args.read_text().splitlines()
        self.assertNotIn("docker-compose.registry.yml", " ".join(args))

    # case: S-262.1
    def test_local_and_hosted_journeys_render_the_same_compose_bind_set(self):
        expected = {
            ("platform", "/workspace/e2e-host"): ROOT / "e2e",
            ("runner", "/summary"): ROOT / ".journey" / "reports",
            ("runner", "/opt/kb-workspace"): ROOT,
            ("runner", "/e2e-oidc-certs"): ROOT / "e2e" / "oidc-idp" / "certs",
            ("marketplace-tamper", "/fixture/marketplace_tamper_proxy.py"): ROOT / "e2e" / "journey" / "marketplace_tamper_proxy.py",
            ("origin", "/release"): ROOT / ".journey" / "release",
            ("mock-llm", "/fixture/mock_llm_server.py"): ROOT / "e2e" / "journey" / "mock_llm_server.py",
            ("idp-stub", "/certs"): ROOT / "e2e" / "oidc-idp" / "certs",
            ("verdaccio", "/verdaccio/conf/config.yaml"): ROOT / "e2e" / "verdaccio" / "config.yaml",
        }
        for hosted in (False, True):
            rendered = self._config(hosted=hosted)
            binds = {
                (service_name, mount["target"]): Path(mount["source"]).resolve()
                for service_name, service in rendered["services"].items()
                for mount in service.get("volumes", [])
                if mount.get("type") == "bind"
            }
            expected_binds = {key: source.resolve() for key, source in expected.items()}
            non_registry_binds = {key: source for key, source in binds.items()
                                  if key[0] != "marketplace-registry"}
            self.assertEqual(non_registry_binds, expected_binds)
            self.assertEqual(rendered["services"]["runner"]["user"], f"{os.getuid()}:{os.getgid()}")
            self.assertEqual(rendered["services"]["marketplace-registry"]["profiles"], ["marketplace-registry"])
            self.assertEqual(rendered["services"]["marketplace-state"]["profiles"], ["marketplace-registry"])
            self.assertEqual(rendered["services"]["marketplace-registry"]["build"]["dockerfile"],
                             "services/marketplace-registry/app/Dockerfile")
            self.assertEqual(rendered["services"]["marketplace-state"]["build"]["dockerfile"],
                             "services/state/daemon/Dockerfile")
            self.assertEqual(rendered["services"]["marketplace-tamper"]["profiles"], ["marketplace-registry"])
            runner_environment = rendered["services"]["runner"]["environment"]
            self.assertEqual(runner_environment["KB_JOURNEY_MARKETPLACE_PUBLISH_URL"],
                             "http://marketplace-registry:5071/api/v1")
            self.assertEqual(runner_environment["KB_JOURNEY_MARKETPLACE_AUTHOR_HANDLE"], "journey")
            workspace_mount = next(mount for mount in rendered["services"]["runner"]["volumes"]
                                   if mount.get("target") == "/opt/kb-workspace")
            workspace_source = Path(workspace_mount["source"])
            self.assertEqual(workspace_source.resolve(), ROOT.resolve())
            for relative in (
                    "cli/bin/dist/bin.js",
                    "plugins/marketplace-registry/dist/manifest.js",
                    "plugins/marketplace-registry/dist/commands/publish.js",
                    ):
                self.assertTrue((workspace_source / relative).exists(), relative)

    # case: S-262.1
    def test_local_and_hosted_journey_use_the_same_compose_file_list(self):
        invocations = []
        for hosted in (False, True):
            with tempfile.TemporaryDirectory(prefix="journey-compose-down-") as temp:
                env, compose_args = self._fake_compose_environment(temp)
                if hosted:
                    env["CI"] = "true"
                    env["GITHUB_ACTIONS"] = "true"
                result = subprocess.run(
                    ["bash", str(RUNNER), "--down"], cwd=ROOT, env=env,
                    capture_output=True, text=True, check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                invocations.append(compose_args.read_text().splitlines())

        self.assertEqual(invocations[0], invocations[1])
        self.assertEqual(invocations[0], [
            "-f", "e2e/docker-compose.yml",
            "-f", "e2e/journey/docker-compose.yml",
            "down", "--remove-orphans",
        ])

    def test_missing_compose_binary_fails_with_an_actionable_message(self):
        with tempfile.TemporaryDirectory(prefix="journey-compose-missing-") as temp:
            env, _ = self._fake_compose_environment(temp)
            # Remove the fake Docker CLI so the real host Compose plugin cannot satisfy this test.
            (Path(temp) / "bin" / "docker").unlink()
            owner = subprocess.run(
                ["bash", str(ROOT / "e2e" / "compose-owner.sh"), "resolve"], cwd=ROOT, env=env,
                capture_output=True, text=True, check=False,
            )
            result = subprocess.run(
                ["bash", str(RUNNER), "--render-compose-config"], cwd=ROOT, env=env,
                capture_output=True, text=True, check=False,
            )

            self.assertEqual(owner.returncode, 127)
            self.assertEqual(result.returncode, 127)
            self.assertEqual(result.stderr, owner.stderr)


if __name__ == "__main__":
    unittest.main()
