import json
from pathlib import Path
import subprocess
import shutil
import sys
import tempfile
import unittest

from observer import Lines, summarize, plain_signal, exit_category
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

    def test_plain_node_error_categories_are_allowlisted(self):
        signal = plain_signal(b"Error: ENOENT: no such file or directory, scandir '/store/secret'",
                              "/project", {"PNPM_STORE_DIR": "/store"})
        self.assertEqual(signal, {"kind": "node_filesystem", "code": "ENOENT",
                                  "syscall": "scandir", "pathCategory": "store"})
        self.assertNotIn("secret", json.dumps(signal))
        for text, kind, code in (
            (b"Error [ERR_MODULE_NOT_FOUND]: private", "module_not_found", "ERR_MODULE_NOT_FOUND"),
            (b"code: 'MODULE_NOT_FOUND'", "module_not_found", "MODULE_NOT_FOUND"),
            (b"FATAL ERROR: Reached heap limit", "heap_oom", "HEAP_OOM"),
            (b"some ENOENT token", "errno_token", "ENOENT"),
            (b"Error: EMFILE: too many open files, open '/tmp/secret'", "node_filesystem", "EMFILE"),
        ):
            result = plain_signal(text, "/project", {})
            self.assertEqual((result["kind"], result["code"]), (kind, code))
            self.assertNotIn("secret", json.dumps(result))
        self.assertIsNone(plain_signal(b'{"level":"warn","message":"ENOENT"}', "/project", {}))
        self.assertEqual(exit_category(-9), "signal_kill")
        self.assertEqual(exit_category(137), "exit_137")

    def test_warning_and_error_contexts_do_not_share_cause(self):
        for text, kind in (
            ("\u2009WARN\u2009Error: ENOENT: no such file or directory, scandir '/store/secret'", "warning_token"),
            ("Error: ENOENT: no such file or directory", "node_error_header"),
            ("code: 'ENOENT'", "node_error_property"),
            ("unclassified ENOENT", "errno_token"),
        ):
            signal = plain_signal(text.encode(), "/project", {"PNPM_STORE_DIR": "/store"})
            self.assertEqual(signal["kind"], kind)
            self.assertNotIn("secret", json.dumps(signal))

    @unittest.skipUnless(shutil.which("node"), "Node.js is required")
    def test_real_node_spawn_and_module_failure_shapes(self):
        node = shutil.which("node")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            missing = str(root / "private-missing")
            for script, expected in (
                ("require('node:child_process').spawn(process.argv[1])", "node_spawn_header"),
                ("import(process.argv[1])", "module_not_found"),
            ):
                result = subprocess.run([node, "-e", script, missing], cwd=root,
                                        capture_output=True, timeout=10)
                self.assertNotEqual(result.returncode, 0)
                lines = Lines(str(root), {})
                lines.feed(result.stderr)
                lines.finish()
                self.assertIn(expected, [signal["kind"] for signal in lines.signals])
                self.assertNotIn("private-missing", json.dumps(lines.signals))

    @unittest.skipUnless(shutil.which("node"), "Node.js is required")
    def test_preload_preserves_real_node_output_and_exit(self):
        from observer import validate_probe_records
        node = shutil.which("node")
        probe_dir = Path(__file__).parent.resolve()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script = root / "pnpm.cjs"
            missing = root / "private-missing"
            observed_file = root / "observation"
            command = ("import node_shim,sys; node_shim.NODE=sys.argv[1]; "
                       "node_shim.PRELOAD=sys.argv[2]; node_shim.OUTPUT=sys.argv[3]; "
                       "node_shim.STAGES=sys.argv[3]+'.stages'; "
                       "sys.exit(node_shim.main([sys.argv[4],'add','--reporter=ndjson',sys.argv[5]]))")
            # The shim forwards add arguments, so use a script that reads the final argument.
            script.write_text("process.stdout.write('original output\\n');\n"
                              "require('node:fs').readFileSync(process.argv[4]);\n")
            baseline = subprocess.run([node, str(script), "add", "--reporter=ndjson", str(missing)],
                                      cwd=root, capture_output=True)
            observed = subprocess.run([sys.executable, "-c", command, node,
                                       str(probe_dir / "node_error_probe.cjs"), str(observed_file),
                                       str(script), str(missing)], cwd=probe_dir, capture_output=True)
            self.assertEqual(observed.returncode, baseline.returncode)
            self.assertEqual(observed.stdout, baseline.stdout)
            self.assertEqual(observed.stderr, baseline.stderr)
            observation = json.loads(observed_file.read_text())
            validate([observation])
            self.assertEqual(observation["observedExceptions"], [{"origin": "uncaughtException", "relation": "root", "depth": 0,
                "code": "ENOENT", "syscall": "open", "pathCategory": "other_absolute"}])
            self.assertEqual(observation["terminalStderrCode"], "ENOENT")
            self.assertEqual(observation["terminalStderrSyscall"], "open")
            self.assertTrue(observation["drainComplete"])
            self.assertNotIn("private-missing", json.dumps(observation))
            self.assertEqual(validate_probe_records(b'{"code":"/private/secret"}'), [])

    @unittest.skipUnless(shutil.which("node"), "Node.js is required")
    def test_preload_observes_wrapped_rejection_and_aggregate_without_raw_fields(self):
        node = shutil.which("node")
        probe_dir = Path(__file__).parent.resolve()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            script, missing, observation = (root / name for name in ("pnpm.cjs", "private-missing", "observation"))
            script.write_text(
                "const fs = require('node:fs');\n"
                "let failure; try { fs.readFileSync(process.argv[4]); } catch (e) { failure = e; }\n"
                "failure.cause = failure;\n"
                "const group = new AggregateError([failure, failure], 'private aggregate');\n"
                "Promise.reject(new Error('private wrapper', {cause: group}));\n")
            baseline = subprocess.run([node, str(script), "add", "--reporter=ndjson", str(missing)],
                                      cwd=probe_dir, capture_output=True)
            command = ("import node_shim,sys; node_shim.NODE=sys.argv[1]; "
                       "node_shim.PRELOAD=sys.argv[2]; node_shim.OUTPUT=sys.argv[3]; "
                       "node_shim.STAGES=sys.argv[3]+'.stages'; "
                       "sys.exit(node_shim.main([sys.argv[4],'add','--reporter=ndjson',sys.argv[5]]))")
            result = subprocess.run([sys.executable, "-c", command, node,
                                     str(probe_dir / "node_error_probe.cjs"), str(observation),
                                     str(script), str(missing)], cwd=probe_dir, capture_output=True)
            self.assertEqual((result.returncode, result.stdout, result.stderr),
                             (baseline.returncode, baseline.stdout, baseline.stderr))
            raw = observation.read_text()
            self.assertNotIn("private", raw)
            record = json.loads(raw)
            validate([record])
            observed = record["observedExceptions"]
            self.assertEqual([(item["relation"], item["depth"]) for item in observed],
                             [("root", 0), ("cause", 1), ("aggregate", 2)])
            self.assertEqual(observed[-1]["code"], "ENOENT")
            self.assertEqual(observed[-1]["syscall"], "open")
            self.assertTrue(all(item["origin"] == "unhandledRejection" for item in observed))
            self.assertEqual(record["terminalStderrCode"], "ENOENT")
            self.assertEqual(record["terminalStderrSyscall"], "open")

    @unittest.skipUnless(hasattr(__import__("os"), "fork"), "POSIX fork is required")
    def test_inherited_pipe_cannot_hold_drain_open(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            child = root / "fake-node"
            observation = root / "observation"
            child.write_text("#!/usr/bin/env python3\n"
                             "import os,time\n"
                             "if os.fork() == 0:\n"
                             "    time.sleep(2)\n"
                             "    os._exit(0)\n"
                             "os._exit(1)\n")
            child.chmod(0o755)
            command = ("import node_shim,sys; node_shim.NODE=sys.argv[1]; "
                       "node_shim.OUTPUT=sys.argv[2]; node_shim.STAGES=sys.argv[2]+'.stages'; "
                       "node_shim.DRAIN_SECONDS=0.15; "
                       "sys.exit(node_shim.main(['pnpm.cjs','add','--reporter=ndjson']))")
            result = subprocess.run([sys.executable, "-c", command, str(child), str(observation)],
                                    cwd=Path(__file__).parent, capture_output=True, timeout=1.5)
            self.assertEqual(result.returncode, 1)
            record = json.loads(observation.read_text())
            validate([record])
            self.assertFalse(record["drainComplete"])
            self.assertEqual(record["terminalStderrCode"], "absent")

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

    def test_plain_error_subprocess_is_captured_without_raw_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            node = root / "fake-node"
            observation = root / "observation"
            node.write_text("#!/usr/bin/env python3\n"
                            "import sys\n"
                            'print("Error: ENOENT: no such file or directory, scandir \'/private/secret\'", file=sys.stderr)\n'
                            "sys.exit(1)\n")
            node.chmod(0o755)
            command = ("import node_shim,sys; node_shim.NODE=sys.argv[1]; "
                       "node_shim.OUTPUT=sys.argv[2]; node_shim.STAGES=sys.argv[2]+'.stages'; "
                       "sys.exit(node_shim.main(['pnpm.cjs','add','--reporter=ndjson']))")
            result = subprocess.run([sys.executable, "-c", command, str(node), str(observation)],
                                    cwd=Path(__file__).parent, capture_output=True)
            self.assertEqual(result.returncode, 1)
            self.assertIn(b"/private/secret", result.stderr)
            output = observation.read_text()
            self.assertNotIn("secret", output)
            record = json.loads(output)
            validate([record])
            self.assertEqual(record["exitCategory"], "exit_1")
            self.assertEqual(record["textSignals"][0]["syscall"], "scandir")
            self.assertEqual(record["textSignals"][0]["code"], "ENOENT")

    def test_output_rejects_untrusted_fields(self):
        with self.assertRaises(ValueError):
            validate([{"exit": "failure", "events": [], "secret": "value"}])
        with self.assertRaises(ValueError):
            validate([{"exit": "failure", "events": [{"level": "error", "code": "/secret",
                      "syscall": "open", "pathCategory": "project", "nestedError": False}]}])


if __name__ == "__main__":
    unittest.main()
