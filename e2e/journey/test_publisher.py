import base64
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import io
import json
import os
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path
import threading


ROOT = Path(__file__).parents[2]
PUBLISHER = ROOT / "e2e" / "publisher" / "publish.sh"
PROOF_MODULE = ROOT / "e2e" / "publisher" / "registry_proof.py"


def load_registry_proof():
    """Load the host-only proof helper only in tests that exercise it."""
    spec = importlib.util.spec_from_file_location("journey_registry_proof", PROOF_MODULE)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load registry proof helper at {PROOF_MODULE}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class PublisherConflictTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="kb-publisher-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.packages = self.root / "packages"
        self.packages.mkdir()
        self.tarball = self.packages / "sample-1.2.3.tgz"
        self.write_tarball(self.tarball, "1.2.3", "default")
        self.local_integrity = self.integrity(self.tarball)
        self.local_shasum = hashlib.sha1(self.tarball.read_bytes()).hexdigest()
        self.publish_log = self.root / "published-digests.txt"
        self.tag_log = self.root / "published-tags.txt"
        self._write_executable(
            "curl",
            "#!/bin/sh\n"
            "case \"$*\" in *'-X PUT'*) printf '%s\\n' \"$*\" >> \"$PUBLISH_CURL_LOG\" ;; esac\n"
            "case \"$*\" in *'/-/ping'*) printf 'pong\\n' ;; *) printf '{}\\n' ;; esac\n",
        )
        self._write_executable(
            "npm",
            "#!/bin/sh\n"
            "case \"$1\" in\n"
            "  config) exit 0 ;;\n"
            "  whoami) [ \"${PUBLISH_AUTH_FAIL:-0}\" = 0 ] && { echo e2e; exit 0; }; exit 1 ;;\n"
            "  publish) printf 'sha512-%s\\n' \"$(python3 -c 'import hashlib,sys; print(hashlib.sha512(open(sys.argv[1],\"rb\").read()).hexdigest())' \"$2\")\" >> \"$PUBLISH_LOG\"; "
            "metadata=$(tar -xOzf \"$2\" package/package.json | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d[\"name\"]+\"@\"+d[\"version\"])'); "
            "tag=latest; while [ \"$#\" -gt 0 ]; do if [ \"$1\" = --tag ]; then tag=$2; shift 2; else shift; fi; done; "
            "printf '%s %s\\n' \"$metadata\" \"$tag\" >> \"$PUBLISH_TAG_LOG\"; "
            "if [ \"$PUBLISH_REJECT_OLD_LATEST\" = 1 ] && [ \"$metadata\" = '@kb-labs/sample@2.120.1' ] && [ \"$tag\" = latest ]; then echo 'npm ERR! Cannot implicitly apply latest because 2.120.2 is higher'; exit 1; fi; "
            "if [ \"$PUBLISH_CONFLICT\" = 1 ]; then echo 'npm ERR! code EPUBLISHCONFLICT: 409 already exists'; exit 1; fi; "
            "echo published; exit 0 ;;\n"
            "  view) [ \"$PUBLISH_CONFLICT\" = 1 ] || exit 1; case \"$*\" in *dist.integrity*) printf '%s\\n' \"$REGISTRY_INTEGRITY\" ;; "
            "*) printf '%s\\n' \"$REGISTRY_SHASUM\" ;; esac ;;\n"
            "  *) exit 2 ;;\n"
            "esac\n",
        )

    def _write_executable(self, name, contents):
        path = self.bin / name
        path.write_text(contents)
        path.chmod(0o755)

    def write_tarball(self, path, version, marker, package_name="@kb-labs/sample"):
        path.parent.mkdir(parents=True, exist_ok=True)
        with tarfile.open(path, "w:gz") as archive:
            files = {
                "package/package.json": json.dumps(
                    {"name": package_name, "version": version}
                ).encode(),
                "package/build-marker.txt": marker.encode(),
            }
            for name, contents in files.items():
                info = tarfile.TarInfo(name)
                info.size = len(contents)
                archive.addfile(info, io.BytesIO(contents))

    def integrity(self, path):
        return "sha512-" + base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()

    def publish(self, registry_integrity="", registry_shasum="", conflict=True, packages_dir=None, reject_old_latest=False, auth_failure=False, registry_mode="default", proof_path=None):
        resolution = subprocess.run(
            ["bash", str(ROOT / "e2e" / "compose-owner.sh"), "resolve"],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(resolution.returncode, 0, resolution.stderr)
        compose_command = json.loads(resolution.stdout)
        diagnostic_next = " ".join([
            *compose_command, "-f", "e2e/docker-compose.yml", "-f",
            "e2e/journey/docker-compose.yml", "logs", "verdaccio",
        ])
        self.publisher_diagnostic_next = diagnostic_next
        env = os.environ.copy()
        env.update(
            {
                "PATH": f"{self.bin}:{env['PATH']}",
                "VERDACCIO_URL": "http://registry.invalid",
                "KB_ERROR_CATALOG_PATH": str(ROOT / "core/platform/src/error-envelope/errors.catalog.json"),
                "PUBLISH_PACKAGES_DIR": str(packages_dir or self.packages),
                "PUBLISH_LOG": str(self.publish_log),
                "PUBLISH_TAG_LOG": str(self.tag_log),
                "PUBLISH_CONFLICT": "1" if conflict else "0",
                "PUBLISH_REJECT_OLD_LATEST": "1" if reject_old_latest else "0",
                "PUBLISH_AUTH_FAIL": "1" if auth_failure else "0",
                "PUBLISHER_DIAGNOSTIC_NEXT": diagnostic_next,
                "PUBLISH_REGISTRY_MODE": registry_mode,
                "PUBLISH_REUSE_PROOF_PATH": str(proof_path or (self.root / "proof.json")),
                "PUBLISH_CURL_LOG": str(self.root / "curl-writes.txt"),
                "PUBLISH_PARALLELISM": "1",
                "REGISTRY_INTEGRITY": registry_integrity,
                "REGISTRY_SHASUM": registry_shasum,
            }
        )
        return subprocess.run(
            ["sh", str(PUBLISHER)],
            env=env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            check=False,
        )

    # case: S-195.5
    def test_higher_stable_publishes_before_lower_stable_with_valid_tags(self):
        packages_dir = self.root / "versions"
        self.write_tarball(packages_dir / "01-higher.tgz", "2.120.2", "higher")
        self.write_tarball(packages_dir / "02-lower.tgz", "2.120.1", "lower")
        self.write_tarball(packages_dir / "03-canary.tgz", "2.120.3-canary.1", "canary")

        result = self.publish(conflict=False, packages_dir=packages_dir, reject_old_latest=True)

        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertEqual(
            self.tag_log.read_text().splitlines(),
            [
                "@kb-labs/sample@2.120.2 latest",
                "@kb-labs/sample@2.120.1 journey-2.120.1",
                "@kb-labs/sample@2.120.3-canary.1 canary",
            ],
        )

    # case: S-195.1
    def test_matching_registry_digest_conflict_is_refused(self):
        result = self.publish(self.local_integrity)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("KB_RELEASE_VERSION_CONFLICT", result.stdout)
        self.assertIn("bash e2e/journey/prepare-candidate.sh", result.stdout)

    # case: S-195.1
    def test_matching_registry_shasum_conflict_is_refused(self):
        result = self.publish(registry_shasum=self.local_shasum)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("KB_RELEASE_VERSION_CONFLICT", result.stdout)

    # case: S-195.4
    def test_pr_tarball_supersedes_same_version_base_tarball(self):
        packages_dir = self.root / "two-phase-packages"
        pr_tarball = packages_dir / "pr" / "sample-pr.tgz"
        base_tarball = packages_dir / "base" / "sample-base.tgz"
        self.write_tarball(pr_tarball, "1.2.3", "pr-build")
        self.write_tarball(base_tarball, "1.2.3", "base-build")

        result = self.publish(conflict=False, packages_dir=packages_dir)

        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("@kb-labs/sample@1.2.3 (superseded by PR tarball)", result.stdout)
        published_digest = "sha512-" + hashlib.sha512(pr_tarball.read_bytes()).hexdigest()
        self.assertEqual(self.publish_log.read_text().splitlines(), [published_digest])

    # case: S-195.2
    def test_different_registry_digest_fails_with_both_digests_and_recovery_hint(self):
        registry_integrity = "sha512-YmFkLWJ5dGVz"
        result = self.publish(registry_integrity)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("@kb-labs/sample@1.2.3", result.stdout)
        self.assertIn(registry_integrity, result.stdout)
        self.assertIn(self.local_integrity, result.stdout)
        self.assertIn("KB_RELEASE_VERSION_CONFLICT", result.stdout)
        self.assertIn("bash e2e/journey/prepare-candidate.sh", result.stdout)

    # case: S-262.2
    def test_auth_preflight_stops_before_package_publish_with_registry_diagnostic(self):
        result = self.publish(conflict=False, auth_failure=True)

        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn("Verdaccio publisher authentication failed for http://registry.invalid; check registry credentials and writable storage.", result.stdout)
        self.assertIn("Next: " + self.publisher_diagnostic_next, result.stdout)
        self.assertFalse(self.publish_log.exists(), "publisher attempted a package PUT before auth preflight")

    def test_strict_reuse_fails_without_receipt_and_does_not_publish(self):
        result = self.publish(conflict=False, registry_mode="reuse")
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("strict registry reuse requires an existing successful-publish receipt", result.stdout)
        self.assertNotIn("Publishing packages", result.stdout)
        self.assertFalse(self.publish_log.exists(), "strict reuse must not publish as a fallback")
        self.assertFalse((self.root / "curl-writes.txt").exists(), "strict reuse must verify before auth writes")

    def test_strict_reuse_fails_on_bad_receipt_without_publishing(self):
        proof = self.root / "proof.json"
        proof.write_text("not-json")
        result = self.publish(conflict=False, registry_mode="reuse", proof_path=proof)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn("registry reuse verification failed", result.stdout)
        self.assertNotIn("Publishing packages", result.stdout)
        self.assertFalse(self.publish_log.exists(), "strict reuse must not publish as a fallback")
        self.assertFalse((self.root / "curl-writes.txt").exists(), "strict reuse must verify before auth writes")

    def test_reuse_proof_checks_exact_versions_and_served_tarball_bytes(self):
        registry_proof = load_registry_proof()
        served = self.tarball.read_bytes()
        version = "1.2.3"

        class Handler(BaseHTTPRequestHandler):
            include_extra_version = False
            altered_bytes = None

            def do_GET(handler_self):
                if handler_self.path == "/@kb-labs%2Fsample":
                    versions = {version: {"dist": {
                        "integrity": self.local_integrity,
                        "tarball": f"http://127.0.0.1:{server.server_port}/tarball",
                    }}}
                    if handler_self.include_extra_version:
                        versions["1.2.4"] = {"dist": {}}
                    body = json.dumps({"name": "@kb-labs/sample", "versions": versions,
                                       "dist-tags": {"latest": version}}).encode()
                elif handler_self.path == "/tarball":
                    body = handler_self.altered_bytes or served
                elif handler_self.path == "/redirect":
                    handler_self.send_response(302)
                    handler_self.send_header("Location", "http://example.invalid/tarball")
                    handler_self.end_headers()
                    return
                else:
                    handler_self.send_error(404)
                    return
                handler_self.send_response(200)
                handler_self.send_header("Content-Length", str(len(body)))
                handler_self.end_headers()
                handler_self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        registry = f"http://127.0.0.1:{server.server_port}"
        proof = self.root / "proof.json"

        registry_proof.record(registry, proof, [self.tarball])
        registry_proof.verify(registry, proof, [self.tarball])
        with self.assertRaisesRegex(RuntimeError, "registry redirected a proof request"):
            registry_proof._request_bytes(f"{registry}/redirect")

        Handler.altered_bytes = b"stale or changed tarball bytes"
        with self.assertRaisesRegex(RuntimeError, "served registry tarball bytes mismatch"):
            registry_proof.verify(registry, proof, [self.tarball])

        Handler.altered_bytes = None
        Handler.include_extra_version = True
        with self.assertRaisesRegex(RuntimeError, "registry version set mismatch"):
            registry_proof.verify(registry, proof, [self.tarball])

    def test_reuse_proof_rejects_changed_candidate_tarball(self):
        registry_proof = load_registry_proof()
        proof = self.root / "proof.json"
        # A local test handler supplies the exact metadata and bytes expected by record().
        served = self.tarball.read_bytes()

        class Handler(BaseHTTPRequestHandler):
            def do_GET(handler_self):
                if handler_self.path == "/@kb-labs%2Fsample":
                    body = json.dumps({"name": "@kb-labs/sample", "versions": {"1.2.3": {"dist": {
                        "integrity": self.local_integrity,
                        "tarball": f"http://127.0.0.1:{server.server_port}/tarball",
                    }}}, "dist-tags": {"latest": "1.2.3"}}).encode()
                elif handler_self.path == "/tarball":
                    body = served
                else:
                    handler_self.send_error(404)
                    return
                handler_self.send_response(200)
                handler_self.send_header("Content-Length", str(len(body)))
                handler_self.end_headers()
                handler_self.wfile.write(body)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        registry = f"http://127.0.0.1:{server.server_port}"
        registry_proof.record(registry, proof, [self.tarball])
        self.tarball.write_bytes(self.tarball.read_bytes() + b"changed")
        with self.assertRaisesRegex(RuntimeError, "candidate package set differs"):
            registry_proof.verify(registry, proof, [self.tarball])

    def test_packed_unscoped_journey_fixtures_are_in_the_owned_candidate_set(self):
        registry_proof = load_registry_proof()
        fixtures = [self.root / "journey-npm-only-fixture.tgz", self.root / "fixture-compat.tgz"]
        self.write_tarball(fixtures[0], "1.0.0", "npm-only", package_name="journey-npm-only-fixture")
        self.write_tarball(fixtures[1], "1.0.0", "compat", package_name="fixture-compat")
        packages, versions = registry_proof._read_local(fixtures)
        self.assertEqual(
            {(package["name"], package["version"]) for package in packages},
            {("journey-npm-only-fixture", "1.0.0"), ("fixture-compat", "1.0.0")},
        )
        self.assertEqual(set(versions), {"journey-npm-only-fixture", "fixture-compat"})


if __name__ == "__main__":
    unittest.main()
