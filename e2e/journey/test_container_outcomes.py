from __future__ import annotations

import json
import signal
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from container_outcomes import (
    DockerCLI,
    DockerCommandError,
    _record_stop_request,
    _verdict,
    collect_container_outcomes,
    decode_engine_log_stream,
    main,
    monitor_container,
)
import jsonl

FULL_CONTAINER_ID = "a" * 64


class DockerModel:
    """Independent model of inspect, logs, events and stats at container teardown."""
    def __init__(self, states):
        self.states = states

    def inspect(self, container_id):
        return self.states[container_id]["inspect"]

    def logs(self, container_id):
        return self.states[container_id]["logs"]

    def events(self, since):
        return [
            {"Action": "oom", "Actor": {"ID": "oom-id"}, "time": 15},
            {"Action": "kill", "Actor": {"ID": "signal-id"}, "time": 16},
            {"Action": "die", "Actor": {"ID": "exit-id"}, "time": 17},
        ]

    def metrics(self, container_id):
        return self.states[container_id]["metrics"]


class ContainerOutcomeTests(unittest.TestCase):
    def test_exec_teardown_race_requires_exact_signature_and_full_container_identity(self):
        detail = (
            "OCI runtime exec failed: exec failed: unable to start container process: "
            "error executing setns process: exit status 1; runc init error(s): "
            "nsexec-1[733150]: failed to open /proc/86865/ns/ipc: No such file or directory; "
            "nsexec-0[733149]: failed to sync with stage-1: next state (got 0 of 4 bytes)"
        )
        exact = DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 1, detail)
        self.assertTrue(exact.is_exec_teardown_race_for(FULL_CONTAINER_ID))
        self.assertFalse(exact.is_exec_teardown_race_for("container-name"))
        self.assertTrue(DockerCommandError(
            ("exec", FULL_CONTAINER_ID, "sh"), 127, detail,
        ).is_exec_teardown_race_for(FULL_CONTAINER_ID))
        self.assertFalse(DockerCommandError(
            ("exec", FULL_CONTAINER_ID, "sh"), 126, detail,
        ).is_exec_teardown_race_for(FULL_CONTAINER_ID))
        self.assertIn("exit code 127", str(DockerCommandError(
            ("exec", FULL_CONTAINER_ID, "sh"), 127, detail,
        )))

        for changed in (
            detail.replace("/ns/ipc", "/ns/mnt"),
            detail.replace("No such file or directory", "Permission denied"),
            detail.replace("exit status 1", "exit status 2"),
            detail.replace("got 0 of 4 bytes", "got 1 of 4 bytes"),
        ):
            with self.subTest(detail=changed):
                error = DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 1, changed)
                self.assertFalse(error.is_exec_teardown_race_for(FULL_CONTAINER_ID))

    def test_exec_container_not_running_error_is_a_race_only_for_the_exact_exec_target(self):
        detail = f"Error response from daemon: container {FULL_CONTAINER_ID} is not running"
        exact = DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 1, detail)
        self.assertTrue(exact.is_exec_teardown_race_for(FULL_CONTAINER_ID))
        self.assertFalse(exact.is_exec_teardown_race_for("another-container"))
        self.assertFalse(DockerCommandError(
            ("exec", FULL_CONTAINER_ID, "sh"), 1,
            f"Error response from daemon: container {FULL_CONTAINER_ID} is paused",
        ).is_exec_teardown_race_for(FULL_CONTAINER_ID))
        self.assertFalse(DockerCommandError(
            ("exec", FULL_CONTAINER_ID, "sh"), 126, detail,
        ).is_exec_teardown_race_for(FULL_CONTAINER_ID))

    def test_proc_ready_failure_is_retryable_only_for_exact_exec_target_and_signature(self):
        detail = (
            "OCI runtime exec failed: exec failed: unable to start container process: "
            "procReady not received"
        )
        exact = DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 128, detail)
        self.assertTrue(exact.is_exec_proc_ready_failure_for(FULL_CONTAINER_ID))
        self.assertFalse(exact.is_exec_teardown_race_for(FULL_CONTAINER_ID))
        for argv, returncode, error_detail in (
            (("exec", "another-container", "sh"), 128, detail),
            (("exec", FULL_CONTAINER_ID, "sh"), 1, detail),
            (("run", FULL_CONTAINER_ID, "sh"), 128, detail),
            (("exec", FULL_CONTAINER_ID, "sh"), 128, detail + ": unknown"),
        ):
            with self.subTest(argv=argv, returncode=returncode, detail=error_detail):
                self.assertFalse(DockerCommandError(argv, returncode, error_detail)
                                 .is_exec_proc_ready_failure_for(FULL_CONTAINER_ID))

    def test_proc_ready_metrics_failure_retries_once_after_confirming_same_live_container(self):
        detail = (
            "OCI runtime exec failed: exec failed: unable to start container process: "
            "procReady not received"
        )

        class Backend:
            def __init__(self):
                self.inspect_states = iter((True, True, False))
                self.metrics_calls = 0

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "Name": "/origin",
                        "State": {"Running": next(self.inspect_states), "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, container_id):
                self.metrics_calls += 1
                if self.metrics_calls == 1:
                    raise DockerCommandError(("exec", container_id, "sh"), 128, detail)
                return {"memoryCurrentBytes": 10, "memoryPeakBytes": 20,
                        "freeDiskBytes": 30, "observedAt": "now"}

        backend = Backend()
        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with patch("container_outcomes.time.sleep"):
                outcomes = collect_container_outcomes(backend, [FULL_CONTAINER_ID], directory, since="now")
        self.assertEqual(backend.metrics_calls, 2)
        self.assertFalse(outcomes[0]["state"]["Running"])
        self.assertEqual(outcomes[0]["metrics"]["memoryCurrentBytes"], 10)

    def test_persistent_proc_ready_failure_stays_fatal_for_running_monitor_target(self):
        detail = (
            "OCI runtime exec failed: exec failed: unable to start container process: "
            "procReady not received"
        )

        class Backend:
            def __init__(self):
                self.metrics_calls = 0

            def inspect_for_monitor(self, _container_id, *, timeout):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": True, "ExitCode": 0}}

            def metrics_for_monitor(self, container_id):
                self.metrics_calls += 1
                raise DockerCommandError(("exec", container_id, "sh"), 128, detail)

        backend = Backend()
        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with patch("container_outcomes.time.sleep"):
                with self.assertRaisesRegex(DockerCommandError, "procReady not received"):
                    monitor_container(backend, FULL_CONTAINER_ID, directory)
        self.assertEqual(backend.metrics_calls, 2)

    def test_proc_ready_failure_accepts_confirmed_same_container_exit(self):
        detail = (
            "OCI runtime exec failed: exec failed: unable to start container process: "
            "procReady not received"
        )

        class Backend:
            def __init__(self):
                self.inspect_states = iter((True, False))
                self.metrics_calls = 0

            def inspect_for_monitor(self, _container_id, *, timeout):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": next(self.inspect_states), "ExitCode": 0}}

            def metrics_for_monitor(self, container_id):
                self.metrics_calls += 1
                raise DockerCommandError(("exec", container_id, "sh"), 128, detail)

        backend = Backend()
        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with patch("container_outcomes.time.sleep"):
                monitor_container(backend, FULL_CONTAINER_ID, directory)
        self.assertEqual(backend.metrics_calls, 1)

    def test_initial_inspect_timeout_retries_once_for_the_same_full_container_id(self):
        class Backend:
            def __init__(self):
                self.inspect_calls = 0
                self.metrics_calls = 0

            def inspect(self, container_id):
                self.inspect_calls += 1
                if self.inspect_calls == 1:
                    raise subprocess.TimeoutExpired(["docker", "inspect", container_id], 2)
                return {"Id": FULL_CONTAINER_ID, "Name": "/origin",
                        "State": {"Running": self.inspect_calls == 2, "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, _container_id):
                self.metrics_calls += 1
                return {"memoryCurrentBytes": 10, "memoryPeakBytes": 20,
                        "freeDiskBytes": 30, "observedAt": "now"}

        backend = Backend()
        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with patch("container_outcomes.time.sleep"):
                outcomes = collect_container_outcomes(backend, [FULL_CONTAINER_ID], directory, since="now")
        self.assertEqual(backend.inspect_calls, 3)
        self.assertEqual(backend.metrics_calls, 1)
        self.assertFalse(outcomes[0]["state"]["Running"])

    def test_repeated_initial_inspect_timeout_stays_fatal_without_metrics(self):
        class Backend:
            def __init__(self):
                self.inspect_calls = 0
                self.metrics_calls = 0

            def inspect(self, container_id):
                self.inspect_calls += 1
                raise subprocess.TimeoutExpired(["docker", "inspect", container_id], 2)

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, _container_id):
                self.metrics_calls += 1
                return {}

        backend = Backend()
        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with patch("container_outcomes.time.sleep"):
                with self.assertRaises(subprocess.TimeoutExpired):
                    collect_container_outcomes(backend, [FULL_CONTAINER_ID], directory, since="now")
        self.assertEqual(backend.inspect_calls, 2)
        self.assertEqual(backend.metrics_calls, 0)

    def test_monitor_does_not_retry_unknown_inspect_state(self):
        class Backend:
            def __init__(self):
                self.inspect_calls = 0
                self.metrics_calls = 0

            def inspect_for_monitor(self, _container_id, *, timeout):
                self.inspect_calls += 1
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": None}}

            def metrics_for_monitor(self, _container_id):
                self.metrics_calls += 1
                return {}

        backend = Backend()
        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with self.assertRaisesRegex(RuntimeError, "unknown running state"):
                monitor_container(backend, FULL_CONTAINER_ID, directory)
        self.assertEqual(backend.inspect_calls, 1)
        self.assertEqual(backend.metrics_calls, 0)

    def test_stopped_container_rc128_requires_exact_exec_error_and_target(self):
        for detail in (
            "OCI runtime exec failed: exec failed: cannot exec in a stopped container",
            "cannot exec in a stopped state",
        ):
            with self.subTest(detail=detail):
                self.assertTrue(DockerCommandError(
                    ("exec", FULL_CONTAINER_ID, "sh"), 128, detail,
                ).is_exec_teardown_race_for(FULL_CONTAINER_ID))
                for argv, error_detail in (
                    (("exec", "another-id", "sh"), detail),
                    (("exec", FULL_CONTAINER_ID, "sh"), detail + "."),
                    (("exec", FULL_CONTAINER_ID, "sh"), "exit 128"),
                    (("run", FULL_CONTAINER_ID, "sh"), detail),
                ):
                    self.assertFalse(DockerCommandError(argv, 128, error_detail)
                                     .is_exec_teardown_race_for(FULL_CONTAINER_ID))

    def test_namespace_path_rc127_is_reconciled_only_after_confirming_stopped_container(self):
        detail = "namespace path: lstat /proc/733150/ns/ipc: no such file or directory"
        exact = DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 127, detail)
        self.assertTrue(exact.is_exec_teardown_race_for(FULL_CONTAINER_ID))
        self.assertFalse(exact.is_exec_teardown_race_for("another-container"))
        for error in (
            DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 126, detail),
            DockerCommandError(("run", FULL_CONTAINER_ID, "sh"), 127, detail),
            DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 127,
                               detail.replace("/ns/ipc", "/ns/mnt")),
            DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 127,
                               detail.replace("no such file or directory", "permission denied")),
            DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 127,
                               "prefix: " + detail),
        ):
            self.assertFalse(error.is_exec_teardown_race_for(FULL_CONTAINER_ID))

        class Backend:
            def __init__(self, confirmation):
                self.states = iter((True, confirmation))

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": True, "ExitCode": 0}}

            def inspect_for_monitor(self, _container_id, *, timeout):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": next(self.states, True), "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, container_id):
                raise DockerCommandError(("exec", container_id, "sh"), 127, detail)

            def metrics_for_monitor(self, container_id):
                return self.metrics(container_id)

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            captured = collect_container_outcomes(
                Backend(False), [FULL_CONTAINER_ID], directory, since="now"
            )
        self.assertFalse(captured[0]["state"]["Running"])

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            monitor_container(Backend(False), "runner", directory)

        for confirmation, expected in ((True, "container remained running"),
                                       (None, "did not return a boolean")):
            with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                with self.assertRaisesRegex(RuntimeError, expected):
                    monitor_container(Backend(confirmation), "runner", directory)

    def test_stopped_container_rc128_is_reconciled_by_both_monitor_paths(self):
        detail = "OCI runtime exec failed: exec failed: cannot exec in a stopped container"

        class Backend:
            def __init__(self, confirmation):
                self.states = iter((True, confirmation))

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": True, "ExitCode": 0}}

            def inspect_for_monitor(self, _container_id, *, timeout):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": next(self.states, True), "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, container_id):
                raise DockerCommandError(("exec", container_id, "sh"), 128, detail)

            def metrics_for_monitor(self, container_id):
                return self.metrics(container_id)

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            captured = collect_container_outcomes(Backend(False), [FULL_CONTAINER_ID],
                                                  directory, since="now")
        self.assertFalse(captured[0]["state"]["Running"])

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            monitor_container(Backend(False), "runner", directory)

        for confirmation, expected in ((True, "container remained running"),
                                       (None, "did not return a boolean")):
            with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                with self.assertRaisesRegex(RuntimeError, expected):
                    monitor_container(Backend(confirmation), "runner", directory)

    def test_monitor_reconciles_daemon_not_running_race_but_stays_fail_closed(self):
        detail = f"Error response from daemon: container {FULL_CONTAINER_ID} is not running"

        class Publisher:
            def __init__(self, states):
                self.states = iter(states)

            def inspect_for_monitor(self, _container_id, *, timeout):
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": next(self.states, True)}}

            def metrics_for_monitor(self, container_id):
                raise DockerCommandError(("exec", container_id, "sh"), 1, detail)

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            monitor_container(Publisher((True, True, False)), "container-name", directory)

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            publisher = Publisher((True, *([True] * 20)))
            with patch("container_outcomes.time.sleep"):
                clock = [0.0]

                def advance_clock():
                    clock[0] += 0.1
                    return clock[0]

                with patch("container_outcomes.time.monotonic", side_effect=advance_clock):
                    with self.assertRaisesRegex(RuntimeError, "container remained running"):
                        monitor_container(publisher, "container-name", directory)

    def test_outcome_capture_reconciles_stale_running_inspect_after_exec_teardown(self):
        class ExitingContainer:
            def __init__(self):
                self.states = iter((True, True, False))
                self.confirmation_timeouts = []

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": next(self.states), "ExitCode": 0,
                                  "OOMKilled": False, "Error": "", "FinishedAt": "now"}}

            def inspect_for_monitor(self, _container_id, *, timeout):
                self.confirmation_timeouts.append(timeout)
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": next(self.states), "ExitCode": 0,
                                  "OOMKilled": False, "Error": "", "FinishedAt": "now"}}

            def logs(self, _container_id):
                return {"stdout": "runner output\n", "stderr": ""}

            def events(self, _since):
                return [{"Action": "die", "Actor": {"ID": FULL_CONTAINER_ID,
                        "Attributes": {"exitCode": "0"}}}]

            def metrics(self, container_id):
                raise DockerCommandError(
                    ("exec", container_id, "sh"), 127,
                    "OCI runtime exec failed: exec failed: unable to start container process: "
                    "error executing setns process: exit status 1; runc init error(s): "
                    "nsexec-1[733150]: failed to open /proc/86865/ns/ipc: No such file or directory; "
                    "nsexec-0[733149]: failed to sync with stage-1: next state (got 0 of 4 bytes)",
                )

        container = ExitingContainer()
        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            outcomes = collect_container_outcomes(
                container, [FULL_CONTAINER_ID], directory, since="now"
            )
        self.assertFalse(outcomes[0]["state"]["Running"])
        self.assertEqual(outcomes[0]["state"]["ExitCode"], 0)
        self.assertEqual(outcomes[0]["metrics"]["unavailable"],
                         "container exited before final metrics sampling")
        self.assertEqual(outcomes[0]["verdict"], "runner exited 0 after terminal event")
        self.assertTrue(container.confirmation_timeouts)
        self.assertTrue(all(timeout <= 2.0 for timeout in container.confirmation_timeouts))
        self.assertTrue(any(timeout <= 0.2 for timeout in container.confirmation_timeouts))

    def test_outcome_capture_rejects_identity_change_during_exec_race_confirmation(self):
        class ReplacedContainer:
            def __init__(self):
                self.inspect_calls = 0

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                        "State": {"Running": True, "ExitCode": 0}}

            def inspect_for_monitor(self, _container_id, *, timeout):
                self.inspect_calls += 1
                if self.inspect_calls == 1:
                    return {"Id": FULL_CONTAINER_ID, "Name": "/runner",
                            "State": {"Running": True, "ExitCode": 0}}
                return {"Id": "b" * 64, "Name": "/replacement",
                        "State": {"Running": False, "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, container_id):
                raise DockerCommandError(
                    ("exec", container_id, "sh"), 128,
                    "OCI runtime exec failed: exec failed: cannot exec in a stopped container",
                )

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with self.assertRaisesRegex(RuntimeError, "identity changed"):
                collect_container_outcomes(ReplacedContainer(), [FULL_CONTAINER_ID],
                                           directory, since="now")

    def test_unknown_metrics_runtime_error_is_not_suppressed_after_container_exit(self):
        class UnknownFailure:
            def inspect(self, _container_id):
                return {"Id": "container-id", "Name": "/runner",
                        "State": {"Running": False, "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, _container_id):
                raise RuntimeError("unexpected metrics decoding failure")

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with self.assertRaisesRegex(RuntimeError, "unexpected metrics decoding failure"):
                collect_container_outcomes(UnknownFailure(), ["container-id"],
                                           directory, since="now")

    def test_monitor_confirms_exact_setns_teardown_race_on_same_full_id(self):
        detail = (
            "OCI runtime exec failed: exec failed: unable to start container process: "
            "error executing setns process: exit status 1; runc init error(s): "
            "nsexec-1[733150]: failed to open /proc/86865/ns/ipc: No such file or directory; "
            "nsexec-0[733149]: failed to sync with stage-1: next state (got 0 of 4 bytes)"
        )

        class Publisher:
            def __init__(self, running, returncode):
                self.states = iter(running)
                self.last_state = running[-1]
                self.metrics_id = None
                self.returncode = returncode

            def inspect_for_monitor(self, container_id, *, timeout):
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": next(self.states, self.last_state)}}

            def metrics_for_monitor(self, container_id):
                self.metrics_id = container_id
                raise DockerCommandError(("exec", container_id, "sh"), self.returncode, detail)

        for returncode in (1, 127):
            with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                publisher = Publisher((True, False), returncode)
                monitor_container(publisher, "container-name", directory)
                self.assertEqual(publisher.metrics_id, FULL_CONTAINER_ID)

        for returncode in (1, 127):
            for running in ((True, *([True] * 20)), (True, *([None] * 20))):
                with self.subTest(running=running, returncode=returncode):
                    with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                        publisher = Publisher(running, returncode)
                        with patch("container_outcomes.time.sleep"):
                            clock = [0.0]

                            def advance_clock():
                                clock[0] += 0.1
                                return clock[0]

                            with patch("container_outcomes.time.monotonic", side_effect=advance_clock):
                                with self.assertRaisesRegex(RuntimeError, "OCI runtime exec failed"):
                                    monitor_container(publisher, "container-name", directory)

    def test_monitor_teardown_reconciliation_requires_stable_full_inspect_identity(self):
        class MissingInitialId:
            def inspect(self, _container_id):
                return {"State": {"Running": True}}

            def metrics(self, _container_id):
                raise DockerCommandError(("exec", "container-name", "sh"), 137, "exit 137")

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with self.assertRaisesRegex(RuntimeError, "initial inspect did not return a full ID"):
                monitor_container(MissingInitialId(), "container-name", directory)

        class ChangedConfirmationId:
            def __init__(self, confirmation_id):
                self.ids = iter((FULL_CONTAINER_ID, confirmation_id))
                self.states = iter((True, False))

            def inspect(self, _container_id):
                identity = next(self.ids)
                result = {"State": {"Running": next(self.states)}}
                if identity is not None:
                    result["Id"] = identity
                return result

            def metrics(self, _container_id):
                raise DockerCommandError(
                    ("exec", FULL_CONTAINER_ID, "sh"), 128,
                    "OCI runtime exec failed: exec failed: cannot exec in a stopped container",
                )

        for confirmation_id in ("b" * 64, None):
            with self.subTest(confirmation_id=confirmation_id):
                with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                    with self.assertRaisesRegex(RuntimeError, "identity changed"):
                        monitor_container(ChangedConfirmationId(confirmation_id), "container-name", directory)

    def test_final_metrics_exec_race_is_unavailable_only_after_container_exits(self):
        class ExitingContainer:
            def __init__(self):
                self.exited = False
                self.log_reads = 0

            def inspect(self, _container_id):
                if not self.exited:
                    return {"Id": "container-id", "Name": "/origin",
                            "State": {"Running": True, "ExitCode": 0,
                                      "OOMKilled": False, "Error": "", "FinishedAt": ""}}
                return {"Id": "container-id", "Name": "/origin",
                        "State": {"Running": False, "ExitCode": 137,
                                  "OOMKilled": True, "Error": "oom", "FinishedAt": "now"}}

            def logs(self, _container_id):
                self.log_reads += 1
                return {"stdout": "before exit\n" if self.log_reads == 1 else "oom output\n",
                        "stderr": ""}

            def events(self, _since):
                return [{"Action": "oom", "Actor": {"ID": "container-id"}}]

            def metrics(self, _container_id):
                self.exited = True
                raise DockerCommandError(("exec", "container-id", "sh"), 137, "exit 137")

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            outcomes = collect_container_outcomes(ExitingContainer(), ["container-id"],
                                                   directory, since="now")
        self.assertEqual(outcomes[0]["metrics"]["memoryPeakBytes"], None)
        self.assertEqual(outcomes[0]["metrics"]["unavailable"],
                         "container exited before final metrics sampling")
        self.assertEqual(outcomes[0]["state"]["ExitCode"], 137)
        self.assertTrue(outcomes[0]["state"]["OOMKilled"])
        self.assertEqual(outcomes[0]["stdout"], "oom output\n")
        self.assertEqual(outcomes[0]["events"][0]["Action"], "oom")
        self.assertIn("origin killed by OOM", outcomes[0]["verdict"])

    def test_final_metrics_exec_race_retries_transient_inspect_timeout(self):
        class ExitingContainer:
            def __init__(self):
                self.inspect_calls = 0

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "Name": "/origin",
                        "State": {"Running": True, "ExitCode": 0}}

            def inspect_for_monitor(self, _container_id, *, timeout):
                self.inspect_calls += 1
                if self.inspect_calls == 2:
                    raise subprocess.TimeoutExpired(["docker", "inspect"], timeout)
                return {"Id": FULL_CONTAINER_ID, "Name": "/origin",
                        "State": {"Running": self.inspect_calls < 3, "ExitCode": 0}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, _container_id):
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        backend = ExitingContainer()
        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            outcomes = collect_container_outcomes(
                backend, [FULL_CONTAINER_ID], directory, since="now"
            )
        self.assertEqual(backend.inspect_calls, 3)
        self.assertEqual(outcomes[0]["metrics"]["unavailable"],
                         "container exited before final metrics sampling")

    def test_final_metrics_exec_failure_stays_fatal_while_container_runs(self):
        class RunningContainer:
            def inspect(self, _container_id):
                return {"Id": "container-id", "Name": "/origin",
                        "State": {"Running": True}}

            def logs(self, _container_id):
                return {"stdout": "", "stderr": ""}

            def events(self, _since):
                return []

            def metrics(self, _container_id):
                raise RuntimeError("docker exec failed while container is running")

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with self.assertRaisesRegex(RuntimeError, "container is running"):
                collect_container_outcomes(RunningContainer(), ["container-id"],
                                           directory, since="now")

        class UnknownContainerState(RunningContainer):
            def __init__(self):
                self.inspections = iter((True, None))

            def inspect(self, _container_id):
                return {"Id": "container-id", "Name": "/origin",
                        "State": {"Running": next(self.inspections)}}

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            with self.assertRaisesRegex(RuntimeError, "container is running"):
                collect_container_outcomes(UnknownContainerState(), ["container-id"],
                                           directory, since="now")

    def test_terminal_event_refreshes_state_logs_and_verdict_after_last_running_inspect(self):
        class ExitingAfterInspect:
            def __init__(self):
                self.exited = False
                self.log_reads = 0

            def inspect(self, _container_id):
                if self.exited:
                    return {"Id": "container-id", "Name": "/origin",
                            "State": {"Running": False, "ExitCode": 137,
                                      "OOMKilled": True, "Error": "", "FinishedAt": "now"}}
                return {"Id": "container-id", "Name": "/origin",
                        "State": {"Running": True, "ExitCode": 0,
                                  "OOMKilled": False, "Error": "", "FinishedAt": ""}}

            def logs(self, _container_id):
                self.log_reads += 1
                return {"stdout": "stale live output\n" if self.log_reads == 1 else "final oom output\n",
                        "stderr": ""}

            def metrics(self, _container_id):
                return {"memoryCurrentBytes": 1024, "memoryPeakBytes": 2048,
                        "freeDiskBytes": 4096}

            def events(self, _since):
                self.exited = True
                return [
                    {"Action": "oom", "Actor": {"ID": "container-id"}},
                    {"Action": "die", "Actor": {"ID": "container-id",
                        "Attributes": {"exitCode": "137"}}},
                ]

        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            outcomes = collect_container_outcomes(ExitingAfterInspect(), ["container-id"],
                                                   directory, since="now")
            log = (Path(directory) / outcomes[0]["logPath"]).read_text()

        self.assertFalse(outcomes[0]["state"]["Running"])
        self.assertEqual(outcomes[0]["state"]["ExitCode"], 137)
        self.assertEqual(outcomes[0]["stdout"], "final oom output\n")
        self.assertEqual(outcomes[0]["events"][-1]["Action"], "die")
        self.assertIn("killed by OOM (exit 137)", outcomes[0]["verdict"])
        self.assertEqual(log, "stdout:\nfinal oom output\nstderr:\n")

    def test_verdict_reports_live_containers_as_running(self):
        container = {"id": "live-id", "name": "/origin",
                     "state": {"Running": True, "ExitCode": 0, "OOMKilled": False},
                     "stdout": "", "stderr": ""}
        self.assertEqual(_verdict(container, []), "origin still running")

    def test_verdict_uses_zero_die_event_when_inspect_is_stale(self):
        container = {"id": "clean-id", "name": "/origin",
                     "state": {"Running": True, "ExitCode": 0, "OOMKilled": False},
                     "stdout": "", "stderr": ""}
        events = [{"Action": "die", "Actor": {"ID": "clean-id",
                   "Attributes": {"exitCode": "0"}}}]
        self.assertEqual(_verdict(container, events), "origin exited 0 after terminal event")

    def test_verdict_uses_oom_event_exit_code_when_inspect_is_stale(self):
        container = {"id": "oom-id", "name": "/origin",
                     "state": {"Running": True, "ExitCode": 0, "OOMKilled": False},
                     "stdout": "", "stderr": ""}
        events = [
            {"Action": "oom", "Actor": {"ID": "oom-id"}},
            {"Action": "die", "Actor": {"ID": "oom-id",
                "Attributes": {"exitCode": "137"}}},
        ]
        self.assertEqual(_verdict(container, events), "origin killed by OOM (exit 137)")

    def test_verdict_keeps_kill_signal_reason_ahead_of_terminal_exit_summary(self):
        container = {"id": "killed-id", "name": "/origin",
                     "state": {"Running": False, "ExitCode": 137,
                               "OOMKilled": False, "Error": "signal 9"},
                     "stdout": "", "stderr": "shutdown interrupted\n"}
        events = [{"Action": "kill", "Actor": {"ID": "killed-id",
                   "Attributes": {"signal": "9"}}},
                  {"Action": "die", "Actor": {"ID": "killed-id",
                   "Attributes": {"exitCode": "137"}}}]
        self.assertEqual(_verdict(container, events), "origin killed by 9")

    def test_verdict_keeps_stderr_reason_for_nonzero_die_event(self):
        container = {"id": "failed-id", "name": "/origin",
                     "state": {"Running": False, "ExitCode": None,
                               "OOMKilled": False, "Error": ""},
                     "stdout": "", "stderr": "fatal worker error\n"}
        events = [{"Action": "die", "Actor": {"ID": "failed-id",
                   "Attributes": {"exitCode": "137"}}}]
        self.assertEqual(_verdict(container, events),
                         "origin exited 137 after reason fatal worker error")

    def test_monitor_treats_typed_exec_137_as_teardown_only_after_confirmed_exit(self):
        class ExitingPublisher:
            def __init__(self):
                self.inspections = iter((True, False))
                self.inspect_calls = []
                self.metrics_container_id = None

            def inspect_for_monitor(self, container_id, *, timeout):
                self.inspect_calls.append((container_id, timeout))
                return {"Id": FULL_CONTAINER_ID,
                        "State": {"Running": next(self.inspections)}}

            def inspect(self, _container_id):
                raise AssertionError("monitor should use bounded inspect")

            def metrics_for_monitor(self, container_id):
                self.metrics_container_id = container_id
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            publisher = ExitingPublisher()
            monitor_container(publisher, "publisher-id", directory)
            self.assertEqual(publisher.metrics_container_id, FULL_CONTAINER_ID)
            self.assertEqual([call[0] for call in publisher.inspect_calls],
                             ["publisher-id", FULL_CONTAINER_ID])
            self.assertEqual(publisher.inspect_calls[0][1], 2.0)
            self.assertLessEqual(publisher.inspect_calls[1][1], 0.2)
            self.assertFalse((Path(directory) / "container-metrics.jsonl").exists())

        class EventuallyExitingPublisher:
            def __init__(self):
                self.inspections = iter((True, True, True, True, False))
                self.metric_calls = 0

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": next(self.inspections)}}

            def metrics(self, _container_id):
                self.metric_calls += 1
                if self.metric_calls == 1:
                    return {"memoryCurrentBytes": 12, "memoryPeakBytes": 34,
                            "freeDiskBytes": 56, "observedAt": "sample-before-exit"}
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with patch("container_outcomes.time.sleep") as sleep:
                monitor_container(EventuallyExitingPublisher(), "publisher-id", directory)
            self.assertEqual(sleep.call_count, 3)
            samples = jsonl.read_jsonl(Path(directory) / "container-metrics.jsonl")
            self.assertEqual([sample.value["metrics"]["observedAt"] for sample in samples],
                             ["sample-before-exit"])

    def test_monitor_does_not_append_unavailable_sample_after_last_live_sample(self):
        class Publisher:
            def __init__(self):
                self.metrics_calls = 0

            def inspect(self, _container_id):
                return {"State": {"Running": True}}

            def metrics(self, _container_id):
                self.metrics_calls += 1
                if self.metrics_calls == 1:
                    return {"memoryCurrentBytes": 12, "memoryPeakBytes": 34,
                            "freeDiskBytes": 56, "observedAt": "last-live-sample"}
                return {"memoryCurrentBytes": None, "memoryPeakBytes": None,
                        "freeDiskBytes": None, "observedAt": "after-exit",
                        "unavailable": "container had exited before final metrics sampling"}

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with patch("container_outcomes.time.sleep"):
                monitor_container(Publisher(), "publisher-id", directory)
            samples = jsonl.read_jsonl(Path(directory) / "container-metrics.jsonl")
            self.assertEqual([sample.value["metrics"]["observedAt"] for sample in samples],
                             ["last-live-sample"])

        class StillRunningPublisher:
            def __init__(self):
                self.inspect_timeouts = []

            def inspect(self, _container_id):
                return {"State": {"Running": True}}

            def inspect_for_monitor(self, _container_id, *, timeout):
                self.inspect_timeouts.append(timeout)
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": True}}

            def metrics(self, _container_id):
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            publisher = StillRunningPublisher()
            with patch("container_outcomes.time.sleep"):
                clock = [0.0]

                def advance_clock():
                    clock[0] += 0.1
                    return clock[0]

                with patch("container_outcomes.time.monotonic", side_effect=advance_clock):
                    with self.assertRaisesRegex(RuntimeError, "exit 137"):
                        monitor_container(publisher, "publisher-id", directory)
            self.assertTrue(publisher.inspect_timeouts)
            self.assertEqual(publisher.inspect_timeouts[0], 2.0)
            self.assertTrue(all(timeout <= 0.2 for timeout in publisher.inspect_timeouts[1:]))

    def test_monitor_does_not_ignore_unrelated_error_when_container_later_exits(self):
        class Publisher:
            def __init__(self):
                self.inspections = iter((True, False))

            def inspect(self, _container_id):
                return {"State": {"Running": next(self.inspections)}}

            def metrics(self, _container_id):
                raise DockerCommandError(("exec", "publisher-id", "sh"), 126, "permission denied")

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with self.assertRaisesRegex(DockerCommandError, "permission denied"):
                monitor_container(Publisher(), "publisher-id", directory)

    def test_monitor_does_not_treat_untyped_runtime_error_as_teardown_race(self):
        class Publisher:
            def __init__(self):
                self.inspect_calls = 0

            def inspect(self, _container_id):
                self.inspect_calls += 1
                return {"State": {"Running": True}}

            def metrics(self, _container_id):
                raise RuntimeError("docker exec failed: exit 137")

        publisher = Publisher()
        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with self.assertRaisesRegex(RuntimeError, "exit 137"):
                monitor_container(publisher, "publisher-id", directory)
        self.assertEqual(publisher.inspect_calls, 1)

    def test_monitor_keeps_exec_137_fatal_when_confirmation_is_unknown_or_times_out(self):
        class Publisher:
            def __init__(self, state=None, timeout=False):
                self.state = state
                self.timeout = timeout
                self.calls = 0

            def inspect(self, _container_id):
                self.calls += 1
                if self.calls == 1:
                    return {"Id": FULL_CONTAINER_ID, "State": {"Running": True}}
                if self.timeout:
                    raise subprocess.TimeoutExpired(["docker", "inspect"], .2)
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": self.state}}

            def metrics(self, _container_id):
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        for publisher in (Publisher(state=None), Publisher(timeout=True)):
            with self.subTest(state=publisher.state, timeout=publisher.timeout):
                with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                    with self.assertRaisesRegex(RuntimeError, "exit 137") as caught:
                        monitor_container(publisher, "publisher-id", directory)
                    self.assertIn("container remained running" if publisher.timeout
                                  else "did not return a boolean Running state", str(caught.exception))

    def test_sigterm_during_exec_137_cannot_hide_unconfirmed_probe_failure(self):
        class Publisher:
            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": True}}

            def metrics(self, _container_id):
                _record_stop_request(signal.SIGTERM, None)
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        with patch("container_outcomes._STOP_REQUESTED", False):
            with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                with patch("container_outcomes.time.sleep"):
                    clock = [0.0]

                    def advance_clock():
                        clock[0] += 0.1
                        return clock[0]

                    with patch("container_outcomes.time.monotonic", side_effect=advance_clock):
                        with self.assertRaisesRegex(RuntimeError, "exit 137"):
                            monitor_container(Publisher(), "publisher-id", directory)

    def test_sigterm_during_exec_137_returns_cleanly_only_after_confirmed_exit(self):
        class Publisher:
            def __init__(self):
                self.inspections = iter((True, False))

            def inspect(self, _container_id):
                return {"Id": FULL_CONTAINER_ID, "State": {"Running": next(self.inspections)}}

            def metrics(self, _container_id):
                _record_stop_request(signal.SIGTERM, None)
                raise DockerCommandError(("exec", FULL_CONTAINER_ID, "sh"), 137, "exit 137")

        with patch("container_outcomes._STOP_REQUESTED", False):
            with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
                monitor_container(Publisher(), "publisher-id", directory)

    def test_cli_keeps_sigterm_handler_installed_until_process_exit(self):
        class StoppedPublisher:
            def inspect_for_monitor(self, _container_id, *, timeout):
                return {"State": {"Running": False}}

        with tempfile.TemporaryDirectory(prefix="journey-container-monitor-") as directory:
            with patch("container_outcomes.DockerCLI", return_value=StoppedPublisher()):
                with patch("container_outcomes.signal.signal") as signal_call:
                    with patch("sys.argv", ["container_outcomes.py", "--report-dir", directory,
                                             "--monitor", "publisher-id"]):
                        self.assertEqual(main(), 0)
            signal_call.assert_called_once_with(signal.SIGTERM, _record_stop_request)

    def test_docker_events_use_lf_jsonl_framing_for_unicode_separators(self):
        unusual = "NEL\x85 LS\u2028 FS\x1c"
        output = jsonl.encode_jsonl_records(({
            "Action": "die", "Actor": {"Attributes": {"note": unusual}},
        },))
        backend = DockerCLI()
        with patch.object(backend, "_run", return_value=output):
            events = backend.events("2026-10-14T09:00:00Z")
        self.assertEqual(events[0]["Actor"]["Attributes"]["note"], unusual)

    def test_docker_command_error_retains_operation_and_exit_code(self):
        backend = DockerCLI()
        result = subprocess.CompletedProcess(
            args=["docker", "exec", "full-id"], returncode=137, stdout="", stderr="exit 137"
        )
        with patch("invocations.run_harness_command", return_value=result) as run:
            with self.assertRaises(DockerCommandError) as caught:
                backend._run("exec", "full-id", timeout=3.0)
        self.assertTrue(caught.exception.is_exec_exit_137)
        run.assert_called_once_with(["docker", "exec", "full-id"], timeout=3.0)

        inspect_error = DockerCommandError(("inspect", "full-id"), 137, "exit 137")
        self.assertFalse(inspect_error.is_exec_exit_137)

    def test_monitor_metrics_accepts_only_literal_running_state_values(self):
        backend = DockerCLI()
        for state in ({"Running": None}, {"Running": 0}, {"Running": "false"}, {}):
            with self.subTest(state=state):
                with patch.object(backend, "_inspect", return_value={"State": state}):
                    with patch.object(backend, "_run") as run:
                        with self.assertRaisesRegex(RuntimeError, "unknown running state"):
                            backend.metrics_for_monitor("full-id")
                        run.assert_not_called()

        with patch.object(backend, "_inspect", return_value={"State": {"Running": False}}):
            metrics = backend.metrics_for_monitor("full-id")
        self.assertEqual(metrics["unavailable"], "container had exited before final metrics sampling")

    # case: S-262.2
    def test_engine_log_stream_keeps_stdout_and_stderr_distinct_and_rejects_truncation(self):
        def frame(channel, payload):
            return bytes([channel, 0, 0, 0]) + len(payload).to_bytes(4, "big") + payload

        decoded = decode_engine_log_stream(frame(1, b"stdout") + frame(2, b"stderr"), "container-id")
        self.assertEqual(decoded, {"stdout": "stdout", "stderr": "stderr"})
        with self.assertRaisesRegex(ValueError, "truncated log frame"):
            decode_engine_log_stream(b"\x01\x00", "container-id")

    def test_records_oom_kill_and_nonzero_with_events_outputs_metrics_and_verdicts(self):
        model = DockerModel({
            "oom-id": {"inspect": {"Id": "oom-id", "Name": "/runner", "State": {
                "ExitCode": 137, "OOMKilled": True, "Error": "", "FinishedAt": "2026-10-14T10:00:00Z"}},
                "logs": {"stdout": "partial steps\n", "stderr": "",},
                "metrics": {"memoryCurrentBytes": 8192, "memoryPeakBytes": 16384, "freeDiskBytes": 4096}},
            "signal-id": {"inspect": {"Id": "signal-id", "Name": "/platform", "State": {
                "ExitCode": 137, "OOMKilled": False, "Error": "signal 9", "FinishedAt": "2026-10-14T10:01:00Z"}},
                "logs": {"stdout": "", "stderr": "stopped\n"},
                "metrics": {"memoryCurrentBytes": 0, "memoryPeakBytes": 32768, "freeDiskBytes": 2048}},
            "exit-id": {"inspect": {"Id": "exit-id", "Name": "/worker", "State": {
                "ExitCode": 1, "OOMKilled": False, "Error": "", "FinishedAt": "2026-10-14T10:02:00Z"}},
                "logs": {"stdout": "setup started\nfailed step: bad config\n", "stderr": ""},
                "metrics": {"memoryCurrentBytes": 1024, "memoryPeakBytes": 2048, "freeDiskBytes": 1024}},
        })
        with tempfile.TemporaryDirectory(prefix="journey-container-outcome-") as directory:
            outcomes = collect_container_outcomes(model, ["oom-id", "signal-id", "exit-id"],
                                                   directory, since="2026-10-14T09:00:00Z")
            record = json.loads((Path(directory) / "container-outcomes.json").read_text())
            verdicts = (Path(directory) / "container-verdicts.txt").read_text()
            worker_log = (Path(directory) / "containers/worker.log").read_text()
        self.assertEqual(len(record["containers"]), 3)
        self.assertEqual(record["events"], model.events("2026-10-14T09:00:00Z"))
        self.assertEqual(record["containers"][0]["state"], {
            "Running": None, "ExitCode": 137, "OOMKilled": True, "Error": "",
            "FinishedAt": "2026-10-14T10:00:00Z",
        })
        self.assertEqual(record["containers"][0]["stdout"], "partial steps\n")
        self.assertEqual(record["containers"][1]["stderr"], "stopped\n")
        self.assertEqual(record["containers"][2]["metrics"]["freeDiskBytes"], 1024)
        self.assertEqual(record["containers"][0]["metrics"]["memoryPeakBytes"], 16384)
        self.assertIn("runner killed by OOM", verdicts)
        self.assertIn("platform killed by signal 9", verdicts)
        self.assertIn("worker exited 1 after reason failed step: bad config", verdicts)
        self.assertEqual(worker_log, "stdout:\nsetup started\nfailed step: bad config\nstderr:\n")
        self.assertIn("Next: cat ", outcomes[2]["verdict"])
        self.assertEqual(outcomes[2]["logPath"], "containers/worker.log")
        self.assertEqual(len(outcomes), 3)


if __name__ == "__main__":
    unittest.main()
