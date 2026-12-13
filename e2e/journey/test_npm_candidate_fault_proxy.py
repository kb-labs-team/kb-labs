from __future__ import annotations

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import tempfile
import unittest
from urllib.request import urlopen
from unittest.mock import patch

from npm_candidate_fault_proxy import NpmCandidateFaultProxy
from invocations import CompletedProcess
from installer_case_steps import (_s353_artifact_directory, _s353_attempt_root,
                                  _s353_test_index, gateway_registry_path)


class NpmCandidateFaultProxyTests(unittest.TestCase):
    def test_gateway_registry_path_uses_fixture_environment(self):
        path = gateway_registry_path("/fixture/home/.local/bin/kb-create",
                                     {"XDG_DATA_HOME": "/fixture/data"})
        self.assertEqual(path, Path("/fixture/data/kb-create/gateway-roots.json"))

    def test_failed_attempt_cleanup_preserves_root_when_orphan_host_stop_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            parent_dir = Path(temporary)
            with patch("installer_case_steps.register_preserved_fixture_root") as preserve:
                with self.assertRaisesRegex(RuntimeError, "fixture root preserved"):
                    with _s353_attempt_root(
                            parent_dir, launcher="kb-create", run_command=lambda *_args, **_kwargs:
                            CompletedProcess([], 1, "", "stop failed"), env={"HOME": temporary}) as root:
                        host_state = root / ".kb" / "state" / "host"
                        host_state.mkdir(parents=True)
                        (host_state / "host.pid").write_text("12345\n")
                preserve.assert_called_once()
                preserved_root = preserve.call_args.args[0]
                self.assertTrue(preserved_root.exists())

    def test_outer_context_preserves_artifacts_when_nested_attempt_stop_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            recorded = []

            def register(path):
                recorded.append(Path(path))

            with patch("installer_case_steps.register_preserved_fixture_root", side_effect=register), \
                    patch("installer_case_steps.preserved_fixture_roots", side_effect=lambda: set(recorded)):
                with self.assertRaisesRegex(RuntimeError, "fixture root preserved"):
                    with _s353_artifact_directory(Path(temporary)) as artifacts:
                        (artifacts / "candidate-tarballs.marker").write_text("retain exact fixture inputs")
                        with _s353_attempt_root(
                                artifacts, launcher="kb-create", run_command=lambda *_args, **_kwargs:
                                CompletedProcess([], 1, "", "stop failed"), env={"HOME": temporary}) as root:
                            host_state = root / ".kb" / "state" / "host"
                            host_state.mkdir(parents=True)
                            (host_state / "host.pid").write_text("12345\n")
                self.assertGreaterEqual(len(recorded), 2)
                outer = recorded[-1]
                self.assertTrue((outer / "candidate-tarballs.marker").is_file())
                preserved_attempts = list(outer.glob("s353-marketplace-install-*"))
                self.assertEqual(len(preserved_attempts), 1)
                self.assertTrue((preserved_attempts[0] / "root" / ".kb/state/host/host.pid").is_file())

    def test_failed_attempt_without_host_cleans_root_and_keeps_primary_error(self):
        with tempfile.TemporaryDirectory() as temporary:
            parent_dir = Path(temporary)
            with self.assertRaisesRegex(RuntimeError, "install probe failed"):
                with _s353_attempt_root(parent_dir, launcher="kb-create",
                                        run_command=lambda *_args, **_kwargs: self.fail("no host stop expected"),
                                        env={"HOME": temporary}) as root:
                    root.mkdir()
                    raise RuntimeError("install probe failed")
            self.assertEqual(list(parent_dir.iterdir()), [])

    def setUp(self):
        self.payload = b"original-tarball"
        self.package = "@kb-labs/adapter-fixture"
        self.version = "1.2.3"
        package = self.package
        version = self.version
        payload = self.payload

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, _format, *_args):
                return

            def do_GET(self):
                if self.path == "/@kb-labs%2fadapter-fixture":
                    body = json.dumps({"name": package, "versions": {version: {
                        "name": package, "version": version,
                        "dist": {"tarball": f"{upstream_url}/@kb-labs/adapter-fixture/-/adapter-fixture-1.2.3.tgz",
                                 "integrity": "sha512-test"},
                    }}}).encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                elif self.path == "/@kb-labs/adapter-fixture/-/adapter-fixture-1.2.3.tgz":
                    body = payload
                    self.send_response(200)
                    self.send_header("Content-Type", "application/octet-stream")
                else:
                    body = b"not found"
                    self.send_response(404)
                    self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        upstream_url = f"http://127.0.0.1:{self.upstream.server_port}"
        self.thread = Thread(target=self.upstream.serve_forever, daemon=True)
        self.thread.start()
        self.proxy = NpmCandidateFaultProxy(upstream_url).start()

    def tearDown(self):
        self.proxy.close()
        self.upstream.shutdown()
        self.upstream.server_close()
        self.thread.join(timeout=5)

    def test_proxy_forwards_and_rewrites_metadata_then_alters_only_exact_tarball(self):
        self.proxy.set_fault("pass", self.package, self.version)
        with urlopen(self.proxy.base_url + "/@kb-labs%2fadapter-fixture") as response:
            metadata = json.load(response)
        tarball_url = metadata["versions"][self.version]["dist"]["tarball"]
        self.assertTrue(tarball_url.startswith(self.proxy.base_url + "/"))
        with urlopen(tarball_url) as response:
            self.assertEqual(response.read(), self.payload)
        self.assertEqual(self.proxy.hits, [])

        self.proxy.set_fault("altered", self.package, self.version)
        with urlopen(self.proxy.base_url + "/@kb-labs%2fadapter-fixture") as response:
            altered_metadata = json.load(response)
        with urlopen(altered_metadata["versions"][self.version]["dist"]["tarball"]) as response:
            self.assertNotEqual(response.read(), self.payload)
        self.assertEqual(self.proxy.hits, [("altered", "tarball")])

    def test_missing_fault_returns_404_for_only_the_selected_package_metadata(self):
        self.proxy.set_fault("missing", self.package, self.version)
        with self.assertRaises(Exception) as caught:
            urlopen(self.proxy.base_url + "/@kb-labs%2fadapter-fixture")
        self.assertEqual(getattr(caught.exception, "code", None), 404)
        self.assertEqual(self.proxy.hits, [("missing", "metadata")])

    def test_test_index_reseals_same_pin_identity_with_only_the_run_owned_source_changed(self):
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary)
            candidate = workspace / ".journey/release/journey-candidate"
            candidate.mkdir(parents=True)
            packages = workspace / "packages"
            packages.mkdir()
            sealer = workspace / "sealer"
            sealer.touch()
            original = {
                "digest": "candidate-digest",
                "channels": {"stable": "2.4.0"},
                "platforms": [{"package": "@kb-labs/core-runtime", "version": "2.4.0",
                               "binaries": [{"url": "http://origin:8080/journey-candidate/binaries/2.4.0/kb-create-linux-amd64"}]}],
                "marketplaceDefaults": [{"id": "fs", "package": self.package, "version": self.version,
                                         "platformVersion": "2.4.0", "sha256": "a" * 64,
                                         "integrity": "sha512-test", "runtimeDependencies": [],
                                         "source": {"kind": "npm", "url": "http://verdaccio:4873"}}],
            }
            original_path = candidate / "release-index.json"
            original_path.write_text(json.dumps(original))
            (candidate / "candidate-provenance.json").write_text(json.dumps({
                "sourceCommit": "1" * 40, "sourceTree": "2" * 40,
            }))

            def execute(args, **_kwargs):
                if "verify" in args:
                    return CompletedProcess(args, 0, "", "")
                output_path = Path(args[args.index("--output") + 1])
                derived = json.loads(original_path.read_text())
                derived["marketplaceDefaults"][0]["source"]["url"] = args[args.index("--package-registry") + 1]
                output_path.write_text(json.dumps(derived))
                return CompletedProcess(args, 0, "", "")

            with patch("installer_case_steps.evidence_run_command", side_effect=execute) as run:
                output = _s353_test_index(workspace=workspace, candidate_root=candidate,
                                          original_index=original_path, packages=packages,
                                          output=workspace / "derived.json", sealer=sealer,
                                          registry_url="http://127.0.0.1:45678", env={})
            self.assertTrue(output.is_file())
            prepare = run.call_args_list[1].args[0]
            self.assertEqual(prepare[prepare.index("--package-registry") + 1], "http://127.0.0.1:45678")
            derived = json.loads(output.read_text())
            self.assertEqual(derived["marketplaceDefaults"][0]["sha256"], original["marketplaceDefaults"][0]["sha256"])
            self.assertEqual(derived["marketplaceDefaults"][0]["integrity"], original["marketplaceDefaults"][0]["integrity"])
            self.assertEqual(original_path.read_text(), json.dumps(original))


if __name__ == "__main__":
    unittest.main()
