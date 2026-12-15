import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from observer import Lines, summarize
from node_shim import is_add
from report import validate


class ObserverTests(unittest.TestCase):
    def test_only_errors_and_known_values_are_exposed(self):
        secret = "/private/secret-token"
        self.assertIsNone(summarize(json.dumps({"level": "warn", "code": "ENOENT"}), "/project", {}))
        event = summarize(json.dumps({"level": "error", "code": secret, "syscall": secret,
                                      "path": secret, "err": {"message": secret}}), "/project", {})
        self.assertEqual(event, {"level": "error", "code": "other_or_absent", "syscall": "other_or_absent",
                                 "pathCategory": "other_absolute", "nestedError": True})
        self.assertNotIn(secret, json.dumps(event))

    def test_nested_error_and_path_boundaries(self):
        event = summarize('{"level":"error","err":{"code":"ENOENT","syscall":"scandir","path":"/store/missing"}}',
                          "/project", {"PNPM_STORE_DIR": "/store"})
        self.assertEqual(event["code"], "ENOENT")
        self.assertEqual(event["syscall"], "scandir")
        self.assertEqual(event["pathCategory"], "store")
        event = summarize('{"level":"error","path":"/store-other/file"}', "/project", {"PNPM_STORE_DIR": "/store"})
        self.assertEqual(event["pathCategory"], "other_absolute")

    def test_streaming_and_bounded_lines(self):
        lines = Lines("/project", {})
        lines.feed(b"x" * 70000)
        lines.feed(b'\n{"level":"error","code":"ENOENT"')
        lines.feed(b'}\n')
        self.assertEqual(len(lines.finish()), 1)
        self.assertEqual(lines.events[0]["code"], "ENOENT")

    def test_only_bootstrap_reporter_add_is_observed(self):
        self.assertTrue(is_add(["/x/pnpm.cjs", "add", "--reporter=ndjson"]))
        self.assertFalse(is_add(["/x/pnpm.cjs", "install", "--reporter=ndjson"]))
        self.assertFalse(is_add(["/x/pnpm.cjs", "add"]))

    def test_subprocess_streams_are_forwarded_without_recording_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            node = root / "fake-node"
            output = root / "observation"
            node.write_text("#!/usr/bin/env python3\n"
                            "import sys\n"
                            'print(\'{"level":"error","code":"ENOENT","syscall":"open","path":"/private/secret"}\')\n'
                            'print("secret stderr", file=sys.stderr)\n'
                            "sys.exit(1)\n")
            node.chmod(0o755)
            command = ("import node_shim,sys; node_shim.NODE=sys.argv[1]; "
                       "node_shim.OUTPUT=sys.argv[2]; node_shim.STAGES=sys.argv[2]+'.stages'; "
                       "sys.exit(node_shim.main(['pnpm.cjs','add','--reporter=ndjson']))")
            result = subprocess.run([sys.executable, "-c", command, str(node), str(output)],
                                    cwd=Path(__file__).parent, capture_output=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn(b"/private/secret", result.stdout)
            self.assertIn(b"secret stderr", result.stderr)
            observation = output.read_text()
            self.assertNotIn("secret", observation)
            self.assertNotIn("/private", observation)
            self.assertEqual(json.loads(observation)["events"][0]["code"], "ENOENT")

    def test_output_rejects_untrusted_fields(self):
        with self.assertRaises(ValueError):
            validate([{"exit": "failure", "events": [], "secret": "value"}])
        with self.assertRaises(ValueError):
            validate([{"exit": "failure", "events": [{"level": "error", "code": "/secret",
                      "syscall": "open", "pathCategory": "project", "nestedError": False}]}])


if __name__ == "__main__":
    unittest.main()
