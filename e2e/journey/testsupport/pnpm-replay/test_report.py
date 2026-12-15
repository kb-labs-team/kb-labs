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
            (root / "observation").write_text(json.dumps({"exit": "failure", "events": [{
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


if __name__ == "__main__":
    unittest.main()


class ObservationCountTests(unittest.TestCase):
    def test_terminal_failure_conditions_are_distinguished(self):
        from report import observation_counts, terminal_failure_reason
        event = {"level": "error", "code": "ENOENT", "syscall": "open", "pathCategory": "store", "nestedError": False}
        success = {"exit": "success", "events": []}
        failed = {"exit": "failure", "events": [event]}
        empty = {"exit": "failure", "events": []}
        for records, reason in (([success], "failed_record_missing"),
                                ([failed, failed], "multiple_failed_records"),
                                ([failed, success], "failed_record_not_last"),
                                ([success, empty], "failed_record_without_events"),
                                ([success, failed], None)):
            self.assertEqual(terminal_failure_reason(records), reason)
        self.assertEqual(observation_counts([success, failed]), {
            "records": 2, "successful": 1, "failed": 1, "events": 1, "failedWithEvents": 1,
            "failedEvents": 1, "lastExit": "failure", "lastEventCount": 1,
        })
