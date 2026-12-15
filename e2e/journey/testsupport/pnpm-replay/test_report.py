from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest

from report import main, ReportError


class ReportTests(unittest.TestCase):
    def test_fixed_reasons_and_no_untrusted_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stages, proof, observation = (root / name for name in ("stages", "proof", "observations"))
            def check(reason):
                output = io.StringIO()
                with redirect_stdout(output), self.assertRaises(ReportError):
                    main(observation, proof)
                self.assertEqual(json.loads(output.getvalue())["result"], reason)
                self.assertNotIn("secret", output.getvalue())
            check("stage_data_missing_or_invalid")
            stages.write_text("runner_entry\nshim_ready\n")
            check("proof_missing")
            proof.write_text('{"failureReason":"installer_report_missing"}')
            check("installer_report_missing")
            proof.write_text('{"failureReason":"secret"}')
            check("proof_invalid")
            proof.write_text('{"lane":"service-local:explore","failure":"marketplace-pnpm-add-enoent"}')
            check("stage_sequence_incomplete")
            stages.write_text("runner_entry\nshim_ready\nbootstrap_seen\npnpm_add_started\npnpm_add_failure\nrunner_failure\n")
            check("observation_missing")
            observation.write_text("secret")
            check("observation_invalid")

    def test_success_requires_ordered_stages_and_valid_observation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "stages").write_text("runner_entry\nshim_ready\nbootstrap_seen\npnpm_add_started\npnpm_add_failure\nrunner_failure\n")
            (root / "proof").write_text('{"lane":"service-local:explore","failure":"marketplace-pnpm-add-enoent"}')
            (root / "observation").write_text(json.dumps({"exit": "failure", "exitCategory": "exit_1", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "textSignals": [], "events": [{
                "level": "error", "code": "ENOENT", "syscall": "open", "pathCategory": "store", "nestedError": False
            }]}) + "\n")
            output = io.StringIO()
            with redirect_stdout(output):
                self.assertTrue(main(root / "observation", root / "proof"))
            self.assertEqual(json.loads(output.getvalue())["result"], "validated")
            (root / "stages").write_text("runner_entry\nsecret\n")
            output = io.StringIO()
            with redirect_stdout(output), self.assertRaises(ReportError):
                main(root / "observation", root / "proof")
            self.assertNotIn("secret", output.getvalue())


class ObservationCountTests(unittest.TestCase):
    def test_plain_signal_requires_exact_filesystem_evidence(self):
        from report import terminal_failure_reason, validate
        record = {"exit": "failure", "exitCategory": "exit_1", "observedExceptions": [], "terminalStderrCode": "ENOENT", "terminalStderrSyscall": "scandir", "drainComplete": True, "events": [], "textSignals": [
            {"kind": "node_filesystem", "code": "ENOENT", "syscall": "scandir", "pathCategory": "store", "stream": "stderr"}]}
        validate([record])
        self.assertIsNone(terminal_failure_reason([record]))
        for kind, code in (("errno_token", "ENOENT"), ("warning_token", "ENOENT"), ("node_error_header", "ENOENT"),
                           ("node_error_property", "ENOENT"), ("module_not_found", "MODULE_NOT_FOUND"),
                           ("heap_oom", "HEAP_OOM")):
            signal = {"kind": kind, "code": code, "syscall": "other_or_absent", "pathCategory": "absent", "stream": "stderr"}
            changed = dict(record, textSignals=[signal])
            validate([changed])
            self.assertEqual(terminal_failure_reason([changed]), "failed_event_mismatch")

    def test_observed_exception_requires_matching_terminal_stderr_and_complete_drain(self):
        from report import terminal_failure_reason, validate
        observed = {"origin": "uncaughtException", "relation": "root", "depth": 0, "code": "ENOENT", "syscall": "open", "pathCategory": "project"}
        record = {"exit": "failure", "exitCategory": "exit_1", "events": [], "textSignals": [],
                  "observedExceptions": [observed], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True}
        validate([record])
        self.assertEqual(terminal_failure_reason([record]), "failed_event_mismatch")
        self.assertEqual(terminal_failure_reason([dict(record, terminalStderrCode="ENOENT", terminalStderrSyscall="stat")]),
                         "failed_event_mismatch")
        self.assertIsNone(terminal_failure_reason([dict(record, terminalStderrCode="ENOENT", terminalStderrSyscall="open")]))
        self.assertEqual(terminal_failure_reason([dict(record, terminalStderrCode="ENOENT", terminalStderrSyscall="open", drainComplete=False)]),
                         "stream_drain_incomplete")

    def test_spawn_target_is_not_a_confirmed_missing_path(self):
        from report import terminal_failure_reason, validate
        signals = [
            {"kind": "node_spawn_header", "code": "ENOENT", "syscall": "spawn", "pathCategory": "project", "stream": "stderr"},
            {"kind": "node_spawn_syscall", "code": "SPAWN", "syscall": "spawn", "pathCategory": "project", "stream": "stderr"},
        ]
        record = {"exit": "failure", "exitCategory": "exit_1", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "events": [], "textSignals": signals}
        validate([record])
        self.assertEqual(terminal_failure_reason([record]), "failed_event_mismatch")

    def test_terminal_failure_conditions_are_distinguished(self):
        from report import observation_counts, terminal_failure_reason
        event = {"level": "error", "code": "ENOENT", "syscall": "open", "pathCategory": "store", "nestedError": False}
        success = {"exit": "success", "exitCategory": "success", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "events": [], "textSignals": []}
        failed = {"exit": "failure", "exitCategory": "exit_1", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "events": [event], "textSignals": []}
        empty = {"exit": "failure", "exitCategory": "exit_1", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "events": [], "textSignals": []}
        for records, reason in (([success], "failed_record_missing"),
                                ([failed, failed], "multiple_failed_records"),
                                ([failed, success], "failed_record_not_last"),
                                ([success, empty], "failed_record_without_events"),
                                ([success, failed], None)):
            self.assertEqual(terminal_failure_reason(records), reason)
        self.assertEqual(observation_counts([success, failed]), {
            "records": 2, "successful": 1, "failed": 1, "events": 1, "failedWithEvents": 1,
            "failedEvents": 1, "lastExit": "failure", "lastEventCount": 1, "textSignals": 0, "failedTextSignals": 0, "failedExceptions": 0,
        })


if __name__ == "__main__":
    unittest.main()
