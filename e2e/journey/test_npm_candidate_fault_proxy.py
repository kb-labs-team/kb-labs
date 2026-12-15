from __future__ import annotations

import json
import hashlib
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
from pathlib import Path
from threading import Thread
import tempfile
import tarfile
import unittest
from urllib.request import urlopen
from unittest.mock import patch

from npm_candidate_fault_proxy import NpmCandidateFaultProxy
from invocations import CompletedProcess
from installer_case_steps import (_s353_artifact_directory, _s353_attempt_root,
                                  _s353_assert_lock_for_index, _s353_test_index,
                                  _s353_assert_installed_runtime_graph,
                                  _native_source_aligned_test_index,
                                  _native_original_candidate_index,
                                  _build_native_release_index_sealer,
                                  _s353_json_command, gateway_registry_path)


def write_candidate_package_fixture(packages: Path, package: str, version: str) -> None:
    filename = f"{package.removeprefix('@').replace('/', '-')}-{version}.tgz"
    package_json = json.dumps({"name": package, "version": version}).encode()
    with tarfile.open(packages / filename, "w:gz") as archive:
        entry = tarfile.TarInfo("package/package.json")
        entry.size = len(package_json)
        archive.addfile(entry, io.BytesIO(package_json))


def write_marketplace_stage_fixture(candidate: Path, packages: Path, package: str, version: str) -> None:
    filename = f"{package.removeprefix('@').replace('/', '-')}-{version}.tgz"
    stage = candidate / "marketplace-artifacts"
    stage.mkdir()
    (stage / "manifest.json").write_text(json.dumps([{
        "name": package, "version": version, "tarball": filename,
        "sha256": hashlib.sha256((packages / filename).read_bytes()).hexdigest(),
    }]))


class NpmCandidateFaultProxyTests(unittest.TestCase):
    def test_native_nested_fixture_selects_verified_original_candidate_not_installed_derived_index(self):
        with tempfile.TemporaryDirectory(prefix="native-original-index-selection-") as temporary:
            workspace = Path(temporary)
            candidate = workspace / ".journey/release/journey-candidate/release-index.json"
            candidate.parent.mkdir(parents=True)
            original = {"digest": "a" * 64, "marketplaceDefaults": []}
            candidate.write_text(json.dumps(original))
            derived = workspace / "derived-release-index.json"
            derived.write_text(json.dumps({"digest": "b" * 64}))
            raw = candidate.read_bytes()
            native_env = {
                "KB_JOURNEY_NATIVE_ROOT": str(workspace / "native"),
                "KB_JOURNEY_WORKSPACE_ROOT": str(workspace),
                "KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256": hashlib.sha256(raw).hexdigest(),
                "KB_JOURNEY_EXPECTED_RELEASE_DIGEST": "a" * 64,
            }
            self.assertEqual(_native_original_candidate_index(derived, native_env), candidate.resolve())
            self.assertEqual(_native_original_candidate_index(derived, {}), derived)
            native_env["KB_JOURNEY_EXPECTED_RELEASE_INDEX_SHA256"] = "0" * 64
            with self.assertRaisesRegex(RuntimeError, "does not match verified candidate identity"):
                _native_original_candidate_index(derived, native_env)

    def test_s353_installed_runtime_graph_requires_exact_archives_and_peer_provider(self):
        with tempfile.TemporaryDirectory(prefix="s353-runtime-graph-") as temporary:
            root = Path(temporary)
            package = "@kb-labs/runtime-peer"
            version = "2.3.4"
            transitive = "@kb-labs/runtime-transitive"
            artifacts = []
            cache = root / "state/cache/packages"
            cache.mkdir(parents=True)
            for name, artifact_version, content in (
                    (package, version, b"sealed-runtime-peer"),
                    (transitive, "1.8.0", b"sealed-runtime-transitive")):
                sha256 = hashlib.sha256(content).hexdigest()
                integrity = "sha512-" + base64.b64encode(hashlib.sha512(content).digest()).decode("ascii")
                (cache / f"{sha256}.tgz").write_bytes(content)
                artifacts.append({"package": name, "version": artifact_version,
                                  "sha256": sha256, "integrity": integrity,
                                  "tarball": f"https://registry.example/{name}-{artifact_version}.tgz"})
            unselected_bytes = b"valid sealed but unselected runtime artifact"
            unselected = {"package": "@kb-labs/runtime-extra", "version": "9.9.9",
                          "sha256": hashlib.sha256(unselected_bytes).hexdigest(),
                          "integrity": "sha512-" + base64.b64encode(hashlib.sha512(unselected_bytes).digest()).decode(),
                          "tarball": "https://registry.example/runtime-extra-9.9.9.tgz"}
            root_bytes = b"valid selected root artifact"
            root_artifact = {"package": "@kb-labs/runtime-root", "version": "4.0.0",
                             "sha256": hashlib.sha256(root_bytes).hexdigest(),
                             "integrity": "sha512-" + base64.b64encode(hashlib.sha512(root_bytes).digest()).decode(),
                             "tarball": "https://registry.example/runtime-root-4.0.0.tgz"}
            def receipt_artifact(row):
                return {"id": row["package"], "kind": "platform-runtime-dependency",
                        "package": row["package"], "version": row["version"],
                        "sha256": row["sha256"], "tarball": row["tarball"],
                        "provenance": {"integrity": row["integrity"]}}
            package_root = root / "state/package-manager"
            module = package_root / "node_modules/@kb-labs/runtime-peer"
            module.mkdir(parents=True)
            (module / "package.json").write_text(json.dumps({"name": package, "version": version}))
            override_lines = [f'  "{row["package"]}": "file:{(cache / (row["sha256"] + ".tgz")).resolve()}"'
                              for row in artifacts]
            workspace_text = "autoInstallPeers: false\noverrides:\n" + "\n".join(override_lines) + "\n"
            (package_root / "pnpm-workspace.yaml").write_text(workspace_text)
            (package_root / "package.json").write_text(json.dumps({
                "dependencies": {package: "file:" + str((cache / f"{artifacts[0]['sha256']}.tgz").resolve())},
            }))
            index = {
                "channels": {"stable": "1.0.0"},
                "platforms": [{"version": "1.0.0", "runtimeArtifacts": [*artifacts, root_artifact, unselected]}],
            }
            edges = [{"package": row["package"], "version": row["version"], "sha256": row["sha256"],
                      "integrity": row["integrity"], "owner": "platform",
                      "dependencyType": "peer" if row["package"] == package else "runtime"}
                     for row in [*artifacts, root_artifact]]
            selected_edges = list(edges)
            receipt = {"plan": {
                "serviceGraph": {"platformVersion": "1.0.0"},
                "platformRuntimeArtifacts": [receipt_artifact(row) for row in artifacts],
                "platformRuntimeProviders": [package],
                "artifacts": [receipt_artifact(root_artifact)],
                "marketplaceDefaults": [{"runtimeDependencies": edges}],
            }}
            _s353_assert_installed_runtime_graph(index, receipt, root)
            self.assertFalse((package_root / "node_modules/@kb-labs/runtime-transitive/package.json").exists())
            receipt["plan"]["platformRuntimeArtifacts"] = [
                *[receipt_artifact(row) for row in artifacts], receipt_artifact(unselected)]
            with self.assertRaisesRegex(RuntimeError, "receipt runtime graph differs"):
                _s353_assert_installed_runtime_graph(index, receipt, root)
            receipt["plan"]["platformRuntimeArtifacts"] = [receipt_artifact(row) for row in artifacts]
            receipt["plan"]["marketplaceDefaults"][0]["runtimeDependencies"].append({
                "package": unselected["package"], "version": unselected["version"],
                "sha256": unselected["sha256"], "integrity": unselected["integrity"],
                "owner": "platform", "dependencyType": "runtime",
            })
            with self.assertRaisesRegex(RuntimeError, "receipt runtime graph differs"):
                _s353_assert_installed_runtime_graph(index, receipt, root)
            receipt["plan"]["marketplaceDefaults"][0]["runtimeDependencies"] = selected_edges
            (package_root / "pnpm-workspace.yaml").write_text(workspace_text.replace(
                "autoInstallPeers: false", "autoInstallPeers: true"))
            with self.assertRaisesRegex(RuntimeError, "disable pnpm peer auto-install"):
                _s353_assert_installed_runtime_graph(index, receipt, root)
            (package_root / "pnpm-workspace.yaml").write_text(workspace_text)
            (package_root / "package.json").write_text(json.dumps({"dependencies": {package: version}}))
            with self.assertRaisesRegex(RuntimeError, "exact sealed archive"):
                _s353_assert_installed_runtime_graph(index, receipt, root)
            (package_root / "package.json").write_text(json.dumps({
                "dependencies": {package: "file:" + str((cache / f"{artifacts[0]['sha256']}.tgz").resolve())},
            }))
            (cache / f"{artifacts[0]['sha256']}.tgz").write_bytes(b"foreign-generation-bytes")
            with self.assertRaisesRegex(RuntimeError, "sealed SHA/SRI"):
                _s353_assert_installed_runtime_graph(index, receipt, root)

    def test_s353_lifecycle_json_command_binds_env_before_calling_json_helper(self):
        expected_env = {"PATH": "/fixture/bin", "KB_JOURNEY_MARKER": "fixture"}
        observed = {}

        def fake_run(args, *, env, timeout):
            observed.update(args=args, env=env, timeout=timeout)
            return CompletedProcess(args, 0, '{"ok":true,"data":{"operation":"rollback"}}', "")

        result = _s353_json_command(fake_run, ["kb-create", "rollback", "--json"],
                                    "S-353.5 rollback contract", expected_env)
        self.assertEqual(result, {"operation": "rollback"})
        self.assertEqual(observed["env"], expected_env)
        self.assertEqual(observed["timeout"], 1200)
        self.assertEqual(observed["args"], ["kb-create", "rollback", "--json"])

    def test_s353_lock_assertion_requires_exact_sealed_pin_and_source(self):
        index = {"channels": {"stable": "1.2.3"}, "marketplaceDefaults": [{
            "id": "storage", "package": "@kb-labs/adapters-fs", "version": "1.2.3",
            "platformVersion": "1.2.3", "sha256": "sha256", "integrity": "sha512-integrity",
            "source": {"url": "http://127.0.0.1:1234"},
        }]}
        record = {"id": "storage", "package": "@kb-labs/adapters-fs", "version": "1.2.3",
                  "sha256": "sha256", "integrity": "sha512-integrity",
                  "source": "marketplace", "sourceUrl": "http://127.0.0.1:1234"}
        lock = {"schema": "kb.marketplace/3", "adapters": {"storage": {
            "package": "@kb-labs/adapters-fs", "version": "1.2.3", "integrity": "sha512-integrity",
            "artifactSha256": "sha256", "marketplaceSource": "marketplace",
            "marketplaceSourceUrl": "http://127.0.0.1:1234", "source": "marketplace", "enabled": True,
        }}}
        receipt = {"marketplaceInstalls": [record]}
        encoded = json.dumps(lock).encode()
        self.assertEqual(_s353_assert_lock_for_index(encoded, receipt, index), lock["adapters"])

        lock["adapters"]["storage"]["version"] = "1.2.2"
        with self.assertRaisesRegex(RuntimeError, "Marketplace lock"):
            _s353_assert_lock_for_index(json.dumps(lock).encode(), receipt, index)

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

    def test_proxy_serves_local_derived_candidate_versions_without_publishing(self):
        package = "@kb-labs/update-fixture"
        version = "9.0.0-journey.1"
        manifest = json.dumps({"name": package, "version": version,
                               "dependencies": {"left-pad": "1.3.0"}}).encode()
        with tempfile.TemporaryDirectory() as temporary:
            archive_path = Path(temporary) / "update-fixture.tgz"
            with tarfile.open(archive_path, "w:gz") as archive:
                entry = tarfile.TarInfo("package/package.json")
                entry.size = len(manifest)
                archive.addfile(entry, io.BytesIO(manifest))
            proxy = NpmCandidateFaultProxy(
                f"http://127.0.0.1:{self.upstream.server_port}", packages_dir=Path(temporary)).start()
            try:
                proxy.set_fault("pass", package, version)
                with urlopen(proxy.base_url + "/@kb-labs%2fupdate-fixture") as response:
                    metadata = json.load(response)
                self.assertIn(version, metadata["versions"])
                tarball_url = metadata["versions"][version]["dist"]["tarball"]
                with urlopen(tarball_url) as response:
                    original = response.read()
                self.assertEqual(original, archive_path.read_bytes())

                proxy.set_fault("altered", package, version)
                with urlopen(proxy.base_url + "/@kb-labs%2fupdate-fixture") as response:
                    altered_metadata = json.load(response)
                with urlopen(altered_metadata["versions"][version]["dist"]["tarball"]) as response:
                    self.assertNotEqual(response.read(), original)
                self.assertEqual(proxy.hits, [("altered", "tarball")])
            finally:
                proxy.close()

    def test_test_index_reseals_same_pin_identity_with_only_the_run_owned_source_changed(self):
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary)
            candidate = workspace / ".journey/release/journey-candidate"
            candidate.mkdir(parents=True)
            packages = workspace / "packages"
            packages.mkdir()
            for package, version in (
                ("@kb-labs/adapter-fixture", "1.2.3"),
                ("@kb-labs/core-runtime", "2.4.0"),
                ("@kb-labs/core-platform", "2.4.0"),
            ):
                write_candidate_package_fixture(packages, package, version)
            write_marketplace_stage_fixture(candidate, packages, self.package, self.version)
            sealer = workspace / "sealer"
            sealer.touch()
            original = {
                "digest": "candidate-digest",
                "channels": {"stable": "2.4.0"},
                "platforms": [{"id": "platform", "package": "@kb-labs/core-runtime", "version": "2.4.0",
                               "runtimeArtifacts": [{"package": "@kb-labs/core-platform", "version": "2.4.0",
                                                     "tarball": "http://verdaccio:4873/@kb-labs/core-platform/-/core-platform-2.4.0.tgz", "sha256": "c" * 64,
                                                     "integrity": "sha512-runtime"}],
                               "binaries": [{"id": "kb-create", "version": "2.4.0", "os": "darwin",
                                             "arch": "arm64", "url": "http://origin:8080/journey-candidate/binaries/2.4.0/kb-create-darwin-arm64",
                                             "sha256": "d" * 64, "integrity": "sha512-binary", "sri": "sha512-binary-sri",
                                             "filename": "kb-create-darwin-arm64", "sizeBytes": 37}]}],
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
                derived["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
                    args[args.index("--package-registry") + 1]
                    + "/@kb-labs/core-platform/-/core-platform-2.4.0.tgz")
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

    def test_native_test_index_keeps_candidate_separate_and_records_both_hashes(self):
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary)
            home = workspace / "home"
            home.mkdir()
            candidate = workspace / ".journey/release/journey-candidate"
            candidate.mkdir(parents=True)
            packages = workspace / "e2e/packages"
            packages.mkdir(parents=True)
            for package, version in (
                ("@kb-labs/adapter-fixture", "1.2.3"),
                ("@kb-labs/core-runtime", "2.4.0"),
                ("@kb-labs/core-platform", "2.4.0"),
            ):
                write_candidate_package_fixture(packages, package, version)
            write_marketplace_stage_fixture(candidate, packages, self.package, self.version)
            original = {
                "digest": "original-candidate-digest",
                "channels": {"stable": "2.4.0"},
                "platforms": [{"id": "platform", "package": "@kb-labs/core-runtime", "version": "2.4.0",
                               "runtimeArtifacts": [{"package": "@kb-labs/core-platform", "version": "2.4.0",
                                                     "tarball": "http://verdaccio:4873/@kb-labs/core-platform/-/core-platform-2.4.0.tgz", "sha256": "c" * 64,
                                                     "integrity": "sha512-runtime"}],
                               "binaries": [{"id": "kb-create", "version": "2.4.0", "os": "darwin",
                                             "arch": "arm64", "url": "http://origin:8080/journey-candidate/binaries/2.4.0/kb-create-darwin-arm64",
                                             "sha256": "d" * 64, "integrity": "sha512-binary", "sri": "sha512-binary-sri",
                                             "filename": "kb-create-darwin-arm64", "sizeBytes": 37}]}],
                "marketplaceDefaults": [{"id": "fs", "package": self.package, "version": self.version,
                                         "platformVersion": "2.4.0", "sha256": "a" * 64,
                                         "integrity": "sha512-test", "runtimeDependencies": [],
                                         "source": {"kind": "npm", "url": "http://verdaccio:4873"}}],
            }
            original_path = candidate / "release-index.json"
            original_bytes = (json.dumps(original) + "\n").encode()
            original_path.write_bytes(original_bytes)
            (candidate / "candidate-provenance.json").write_text(json.dumps({
                "sourceCommit": "1" * 40, "sourceTree": "2" * 40,
            }))

            def execute(args, **_kwargs):
                if "verify" in args:
                    return CompletedProcess(args, 0, "", "")
                output_path = Path(args[args.index("--output") + 1])
                derived = json.loads(original_path.read_text())
                derived["digest"] = "derived-test-index-digest"
                registry_url = args[args.index("--package-registry") + 1]
                derived["marketplaceDefaults"][0]["source"]["url"] = registry_url
                derived["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
                    registry_url + "/@kb-labs/core-platform/-/core-platform-2.4.0.tgz")
                output_path.write_text(json.dumps(derived) + "\n")
                return CompletedProcess(args, 0, "", "")

            def build_native_sealer(*, output, **_kwargs):
                output.write_bytes(b"native macOS sealer fixture")
                return "darwin", "arm64"

            env = {
                "HOME": str(home), "KB_JOURNEY_WORKSPACE_ROOT": str(workspace),
                "KB_JOURNEY_EXPECTED_SOURCE_COMMIT": "1" * 40,
                "KB_JOURNEY_EXPECTED_SOURCE_TREE": "2" * 40,
            }
            with patch("installer_case_steps._build_native_release_index_sealer",
                       side_effect=build_native_sealer), \
                 patch("installer_case_steps.evidence_run_command", side_effect=execute):
                derived_path, identity = _native_source_aligned_test_index(
                    original_index=original_path, registry_url="http://127.0.0.1:49387", env=env)

            derived = json.loads(derived_path.read_text())
            candidate_identity = identity["originalCandidate"]
            derived_identity = identity["derivedTestIndex"]
            self.assertEqual(original_path.read_bytes(), original_bytes)
            for field in ("id", "package", "version", "platformVersion", "sha256", "integrity",
                          "runtimeDependencies"):
                self.assertEqual(derived["marketplaceDefaults"][0][field],
                                 original["marketplaceDefaults"][0][field])
            self.assertEqual(derived["marketplaceDefaults"][0]["source"],
                             {"kind": "npm", "url": "http://127.0.0.1:49387"})
            expected_runtime = dict(original["platforms"][0]["runtimeArtifacts"][0])
            expected_runtime["tarball"] = (
                "http://127.0.0.1:49387/@kb-labs/core-platform/-/core-platform-2.4.0.tgz")
            self.assertEqual(derived["platforms"][0]["runtimeArtifacts"], [expected_runtime])
            self.assertEqual(derived["platforms"][0]["binaries"], original["platforms"][0]["binaries"])
            self.assertEqual(candidate_identity["sha256"], hashlib.sha256(original_bytes).hexdigest())
            self.assertEqual(derived_identity["sha256"], hashlib.sha256(derived_path.read_bytes()).hexdigest())
            self.assertNotEqual(candidate_identity["sha256"], derived_identity["sha256"])
            self.assertEqual(candidate_identity["releaseDigest"], "original-candidate-digest")
            self.assertEqual(derived_identity["releaseDigest"], "derived-test-index-digest")
            self.assertEqual(identity["sealer"]["goos"], "darwin")
            self.assertEqual(identity["sealer"]["goarch"], "arm64")
            evidence_path = Path(identity["evidencePath"])
            evidence = json.loads(evidence_path.read_text())
            self.assertEqual(evidence["originalCandidate"], candidate_identity)
            self.assertEqual(evidence["derivedTestIndex"], derived_identity)

    def test_native_test_index_rejects_runtime_or_binary_mutation(self):
        for field, mutation in (("runtimeArtifacts", "sha256"), ("binaries", "sha256"),
                                ("runtimeArtifacts", "tarball")):
            with self.subTest(field=field, mutation=mutation), tempfile.TemporaryDirectory() as temporary:
                workspace = Path(temporary)
                home = workspace / "home"
                home.mkdir()
                candidate = workspace / ".journey/release/journey-candidate"
                candidate.mkdir(parents=True)
                packages = workspace / "e2e/packages"
                packages.mkdir(parents=True)
                for package, version in (
                    ("@kb-labs/adapter-fixture", "1.2.3"),
                    ("@kb-labs/core-runtime", "2.4.0"),
                    ("@kb-labs/core-platform", "2.4.0"),
                ):
                    write_candidate_package_fixture(packages, package, version)
                write_marketplace_stage_fixture(candidate, packages, self.package, self.version)
                original = {
                    "digest": "original-digest", "channels": {"stable": "2.4.0"},
                    "platforms": [{"id": "platform", "package": "@kb-labs/core-runtime", "version": "2.4.0",
                                   "runtimeArtifacts": [{"package": "@kb-labs/core-platform", "version": "2.4.0",
                                                         "tarball": "http://verdaccio:4873/@kb-labs/core-platform/-/core-platform-2.4.0.tgz", "sha256": "c" * 64,
                                                         "integrity": "sha512-runtime"}],
                                   "binaries": [{"id": "kb-create", "version": "2.4.0", "os": "darwin",
                                                 "arch": "arm64", "url": "http://origin/kb-create-darwin-arm64",
                                                 "sha256": "d" * 64, "integrity": "sha512-binary",
                                                 "sri": "sha512-binary-sri"}]}],
                    "marketplaceDefaults": [{"id": "fs", "package": self.package, "version": self.version,
                                             "platformVersion": "2.4.0", "sha256": "a" * 64,
                                             "integrity": "sha512-test", "runtimeDependencies": [],
                                             "source": {"kind": "npm", "url": "http://verdaccio:4873"}}],
                }
                original_path = candidate / "release-index.json"
                original_path.write_text(json.dumps(original) + "\n")
                (candidate / "candidate-provenance.json").write_text(json.dumps({
                    "sourceCommit": "1" * 40, "sourceTree": "2" * 40,
                }))

                def execute(args, **_kwargs):
                    if "verify" in args:
                        return CompletedProcess(args, 0, "", "")
                    derived = json.loads(original_path.read_text())
                    derived["digest"] = "derived-digest"
                    registry_url = args[args.index("--package-registry") + 1]
                    derived["marketplaceDefaults"][0]["source"]["url"] = registry_url
                    derived["platforms"][0]["runtimeArtifacts"][0]["tarball"] = (
                        registry_url + "/@kb-labs/core-platform/-/core-platform-2.4.0.tgz")
                    if mutation == "tarball":
                        derived["platforms"][0][field][0][mutation] = (
                            "http://unexpected.example/@kb-labs/core-platform/-/core-platform-2.4.0.tgz")
                    else:
                        derived["platforms"][0][field][0][mutation] = "e" * 64
                    Path(args[args.index("--output") + 1]).write_text(json.dumps(derived) + "\n")
                    return CompletedProcess(args, 0, "", "")

                def build_native_sealer(*, output, **_kwargs):
                    output.write_bytes(b"native macOS sealer fixture")
                    return "darwin", "arm64"

                env = {"HOME": str(home), "KB_JOURNEY_WORKSPACE_ROOT": str(workspace),
                       "KB_JOURNEY_EXPECTED_SOURCE_COMMIT": "1" * 40,
                       "KB_JOURNEY_EXPECTED_SOURCE_TREE": "2" * 40}
                with patch("installer_case_steps._build_native_release_index_sealer",
                           side_effect=build_native_sealer), \
                     patch("installer_case_steps.evidence_run_command", side_effect=execute):
                    message = ("changed candidate runtime artifact URL beyond the expected registry origin"
                               if mutation == "tarball" else
                               f"changed candidate platform runtime artifact identity or digest"
                               if field == "runtimeArtifacts" else
                               f"changed candidate platform binaries")
                    with self.assertRaisesRegex(RuntimeError, message):
                        _native_source_aligned_test_index(
                            original_index=original_path, registry_url="http://127.0.0.1:49387", env=env)

    def test_native_sealer_refuses_non_darwin_go_target(self):
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary)
            output = workspace / "sealer"
            result = CompletedProcess(["go", "env", "GOOS", "GOARCH"], 0, "linux\narm64\n", "")
            with patch("installer_case_steps.platform.machine", return_value="arm64"), \
                 patch("installer_case_steps.evidence_run_command", return_value=result) as run:
                with self.assertRaisesRegex(RuntimeError, "Go target does not match"):
                    _build_native_release_index_sealer(workspace=workspace, output=output, env={})
            self.assertEqual(run.call_count, 1)
            self.assertEqual(run.call_args.args[0], ["go", "env", "GOOS", "GOARCH"])
            self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
