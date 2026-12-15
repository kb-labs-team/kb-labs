import json
from pathlib import Path
import tempfile
import unittest

from attest import attest, expected_install_failure
from report import main, validate_proof


def install_row():
    error = {"ok": False, "error": {"code": "KB_MARKETPLACE_INSTALL_FAILED",
        "cause": "Marketplace bootstrap failed: INSTALL_FAILED: failed."
                 " Package manager: PNPM_OBSERVED_ERRNO_ENOENT; recovery failed. Package manager stage: pnpm-add."}}
    terminal = {"ok": True, "data": None, "meta": {"stream": {"terminal": True, "exitCode": 1}}}
    return {"step_id": "PC-001.2", "kind": "command", "exit_code": 1,
            "argv": ["/private/kb-create", "install", "--json"], "stdout": json.dumps(error) + "\n" + json.dumps(terminal) + "\n"}


class AttestationTests(unittest.TestCase):
    def test_requires_exact_failed_install_envelope(self):
        row = install_row()
        self.assertTrue(expected_install_failure(row))
        wrong_code = install_row()
        wrong_code["stdout"] = wrong_code["stdout"].replace("INSTALL_FAILED:", "OTHER_FAILED:")
        self.assertFalse(expected_install_failure(wrong_code))
        wrong_errno = install_row()
        wrong_errno["stdout"] = wrong_errno["stdout"].replace("PNPM_OBSERVED_ERRNO_ENOENT", "PNPM_OBSERVED_ERRNO_ENOENT_EXTRA")
        self.assertFalse(expected_install_failure(wrong_errno))
        for change in ({"step_id": "other"}, {"exit_code": 0}, {"argv": ["kb-create", "apply", "--json"]},
                       {"stdout": '{"ok":false,"error":{"code":"OTHER"}}'}):
            self.assertFalse(expected_install_failure(dict(row, **change)))

    def test_requires_current_lane_and_attempt_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report = {"status": "FAIL", "case_run": {"runnerSelector": "service-local:explore", "runId": "run"}}
            report_path = root / "installer-case-local-agent-explore-default.json"
            report_path.write_text(json.dumps(report))
            attempt = root / "qa-attempts" / ("run-" + "a" * 32) / "invocations"
            attempt.mkdir(parents=True)
            calls = attempt / "calls.jsonl"
            calls.write_text(json.dumps(install_row()) + "\n")
            attest(root, 1)
            with self.assertRaises(ValueError):
                attest(root, 0)
            report["case_run"]["runnerSelector"] = "other"
            report_path.write_text(json.dumps(report))
            with self.assertRaises(ValueError):
                attest(root, 1)
            report["case_run"]["runnerSelector"] = "service-local:explore"
            report_path.write_text(json.dumps(report))
            calls.write_text(json.dumps(install_row()) + "\n" + json.dumps(install_row()) + "\n")
            with self.assertRaises(ValueError):
                attest(root, 1)

    def test_requires_proof_and_terminal_failed_observation(self):
        proof = {"lane": "service-local:explore", "failure": "marketplace-pnpm-add-enoent"}
        validate_proof(proof)
        with self.assertRaises(ValueError):
            validate_proof(dict(proof, lane="other"))
        event = {"level": "error", "code": "ENOENT", "syscall": "open",
                 "pathCategory": "store", "nestedError": False}
        failure = {"exit": "failure", "exitCategory": "exit_1", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "textSignals": [], "events": [event]}
        success = {"exit": "success", "exitCategory": "success", "observedExceptions": [], "terminalStderrCode": "absent", "terminalStderrSyscall": "absent", "drainComplete": True, "textSignals": [], "events": []}
        with tempfile.TemporaryDirectory() as directory:
            path, proof_path = (Path(directory) / n for n in ("observations", "proof"))
            proof_path.write_text(json.dumps(proof))
            path.write_text(json.dumps(failure) + "\n" + json.dumps(success))
            with self.assertRaises(ValueError):
                main(path, proof_path)
            path.write_text(json.dumps(failure) + "\n" + json.dumps(failure))
            with self.assertRaises(ValueError):
                main(path, proof_path)


if __name__ == "__main__":
    unittest.main()
