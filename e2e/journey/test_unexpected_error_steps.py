from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent))

import unexpected_error_steps


class RecordingJourney:
    def __init__(self, mode: str):
        self.mode = mode
        self.steps = []

    def step(self, name, capability, check, cases=(), **_kwargs):
        message = check()
        details = _kwargs.get('details')() if _kwargs.get('details') else None
        self.steps.append((name, capability, list(cases), message, details))


class UnexpectedErrorJourneyTests(unittest.TestCase):
    def test_s270_log_queries_require_success_envelope_and_object_records(self):
        result = subprocess.CompletedProcess(
            ["kb", "logs", "query", "--json"], 0,
            json.dumps({"ok": True, "data": {"data": {"logs": [{"msg": "failure"}]}}}), "")
        self.assertEqual(unexpected_error_steps._logs_query_records(result), [{"msg": "failure"}])

        invalid_results = (
            subprocess.CompletedProcess(["kb"], 0,
                                        json.dumps({"data": {"data": {"logs": [{"msg": "failure"}]}}}), ""),
            subprocess.CompletedProcess(["kb"], 0,
                                        json.dumps({"ok": True, "data": {"data": {"logs": [{}, None]}}}), ""),
            subprocess.CompletedProcess(["kb"], 1,
                                        json.dumps({"ok": True, "data": {"data": {"logs": [{"msg": "failure"}]}}}), ""),
        )
        for invalid in invalid_results:
            with self.subTest(result=invalid):
                with self.assertRaises(ValueError):
                    unexpected_error_steps._logs_query_records(invalid)

    def test_s270_human_log_query_must_display_the_matching_record(self):
        record = {"msg": "fixture failure [REDACTED]"}

        self.assertTrue(unexpected_error_steps._human_log_query_contains_record(
            "[00:00:00] ERROR [cli-plugin-execution] fixture failure [REDACTED]", record))
        self.assertFalse(unexpected_error_steps._human_log_query_contains_record("No logs found", record))

    def test_s270_unfiltered_query_checks_standard_fields_on_every_entry(self):
        plugin_record = {"time": "2026-01-01T00:00:00Z", "level": "error",
                         "source": "plugin", "msg": "failure"}
        platform_record = {"time": "2026-01-01T00:00:01Z", "level": "info",
                           "source": "host", "msg": "ready"}

        self.assertTrue(unexpected_error_steps._records_have_query_fields([plugin_record, platform_record]))
        self.assertFalse(unexpected_error_steps._records_have_query_fields(
            [plugin_record, {"level": "info", "source": "host", "msg": "ready"}]))

    def test_installs_fixture_and_queries_plugin_handler_failure_for_both_host_states(self):
        journey = RecordingJourney('local')
        commands = []
        fixture_root = Path(__file__).parent / 'fixtures/plugin-error'
        package_name = json.loads((fixture_root / 'package.json').read_text())['name']
        error_catalog = json.loads((Path(__file__).parents[2] / 'core/platform/src/error-envelope/errors.catalog.json').read_text())
        plugin_failure = next(item for item in error_catalog['codes'] if item['code'] == 'KB_PLUGIN_COMMAND_FAILED')
        records_by_execution = {}

        def runner(command, **kwargs):
            commands.append(command)
            if command[1:3] == ['marketplace', 'install']:
                return subprocess.CompletedProcess(command, 0, json.dumps({'ok': True, 'data': {}}), '')
            if command[1:3] == ['logs', 'query']:
                if '--correlation-id' in command:
                    correlation_id = command[command.index('--correlation-id') + 1]
                    execution_id = f'exec-{correlation_id}'
                elif '--execution-id' in command:
                    execution_id = command[command.index('--execution-id') + 1]
                    correlation_id = next((record['correlationId'] for record in records_by_execution.values()
                                           if record['executionId'] == execution_id), 'missing-correlation')
                else:
                    record = next(reversed(records_by_execution.values()), None)
                    correlation_id = record['correlationId'] if record else 'missing-correlation'
                    execution_id = record['executionId'] if record else 'missing-execution'
                record = {
                    'time': '2026-01-01T00:00:00Z', 'level': 'error', 'source': 'cli-plugin-execution',
                    'msg': 'fixture failure [REDACTED]', 'pluginId': package_name,
                    'executionId': execution_id,
                    'correlationId': correlation_id,
                    'event': 'plugin.handler.failed',
                    'sourceErrorClass': 'Error',
                    'sourceMessage': 'journey fixture outer failure [REDACTED]',
                    'serializedError': {
                        'name': 'Error',
                        'message': 'journey fixture outer failure [REDACTED]',
                        'stack': 'Error: outer [REDACTED]',
                        'cause': {
                            'name': 'Error',
                            'message': 'journey fixture nested cause [REDACTED]',
                            'stack': 'Error: nested [REDACTED]',
                        },
                    },
                }
                records_by_execution[execution_id] = record
                result_records = [record]
                if command[1:] == ['logs', 'query', '--json']:
                    result_records.append({
                        'time': '2026-01-01T00:00:00Z', 'level': 'info', 'source': 'platform-host',
                        'msg': 'Host ready', 'serviceId': 'host', 'applicationId': 'kb-labs',
                    })
                if '--json' not in command:
                    return subprocess.CompletedProcess(command, 0,
                        '[2026-01-01T00:00:00Z] ERROR [cli-plugin-execution] fixture failure [REDACTED]\n', '')
                return subprocess.CompletedProcess(command, 0, json.dumps({'ok': True, 'data': {'data': {'logs': result_records}}}), '')
            if command[1:3] == ['journey-error', 'throw']:
                correlation_id = f'correlation-{len(commands)}'
                hint = plugin_failure['hint'].replace('{correlationId}', correlation_id)
                if '--json' in command:
                    output = json.dumps({'ok': False, 'error': {
                        'code': 'KB_PLUGIN_COMMAND_FAILED', 'correlationId': correlation_id,
                        'hint': hint, 'details': {'plugin': package_name, 'command': 'journey-error throw'},
                    }})
                else:
                    output = f"Plugin command journey-error throw in {package_name} failed unexpectedly. [KB_PLUGIN_COMMAND_FAILED]\nHint: {hint}"
                return subprocess.CompletedProcess(command, 1, output, '')
            return subprocess.CompletedProcess(command, 0, '', '')

        with patch.object(unexpected_error_steps, 'run_command', side_effect=runner), \
             patch.object(unexpected_error_steps.shutil, 'which', return_value='/installed/kb-create'):
            unexpected_error_steps.run_unexpected_error_steps(journey, mode='local', env={
                'KB_JOURNEY_CLI_PATH': '/installed/kb',
                'KB_JOURNEY_PLATFORM_ROOT': '/platform',
                'PATH': '/bin',
            })

        self.assertTrue(all(step[3] is None for step in journey.steps), journey.steps)
        self.assertEqual([step[2] for step in journey.steps if step[2]],
                         [['S-203.26', 'S-270.1', 'S-270.2', 'S-270.3', 'S-270.5'], ['S-203.26']])
        self.assertTrue(all(step[4] and step[4]['correlatedFailureRecords'] for step in journey.steps[:2]))
        installs = [command for command in commands if command[1:3] == ['marketplace', 'install']]
        self.assertEqual(installs, [['/installed/kb', 'marketplace', 'install', package_name, '--scope', 'platform', '--json']])
        failures = [command for command in commands if command[1:3] == ['journey-error', 'throw']]
        self.assertEqual(len(failures), 4)
        self.assertEqual(sum('--json' in command for command in failures), 2)
        self.assertEqual(sum('--json' not in command for command in failures), 2)
        queries = [command for command in commands if command[1:3] == ['logs', 'query']]
        self.assertEqual(len(queries), 16)
        self.assertTrue(any('--execution-id' in command and '--plugin-id' in command and '--level' in command
                            for command in queries))
        self.assertTrue(any(command == ['/installed/kb', 'logs', 'query', '--json'] for command in queries))
        self.assertTrue(any(command == ['/installed/kb', 'logs', 'query', '--correlation-id', 'correlation-2']
                            for command in queries))
        self.assertTrue(any(command[1:2] == ['stop'] for command in commands))
        self.assertTrue(any(command[1:2] == ['start'] for command in commands))


    def test_secured_stopped_host_reports_unavailable_without_claiming_plugin_failure(self):
        journey = RecordingJourney('secured')
        commands = []
        host_stopped = False
        fixture_root = Path(__file__).parent / 'fixtures/plugin-error'
        package_name = json.loads((fixture_root / 'package.json').read_text())['name']
        error_catalog = json.loads((Path(__file__).parents[2] / 'core/platform/src/error-envelope/errors.catalog.json').read_text())
        plugin_failure = next(item for item in error_catalog['codes'] if item['code'] == 'KB_PLUGIN_COMMAND_FAILED')
        host_failure = next(item for item in error_catalog['codes'] if item['code'] == 'KB_HOST_UNREACHABLE')
        records_by_execution = {}

        def runner(command, **kwargs):
            nonlocal host_stopped
            commands.append(command)
            if command[1:2] == ['stop']:
                host_stopped = True
                return subprocess.CompletedProcess(command, 0, '{}', '')
            if command[1:2] == ['start']:
                host_stopped = False
                return subprocess.CompletedProcess(command, 0, '{}', '')
            if command[1:3] == ['marketplace', 'install']:
                return subprocess.CompletedProcess(command, 0, json.dumps({'ok': True, 'data': {}}), '')
            if command[1:3] == ['logs', 'query']:
                if '--correlation-id' in command:
                    correlation_id = command[command.index('--correlation-id') + 1]
                    execution_id = f'exec-{correlation_id}'
                elif '--execution-id' in command:
                    execution_id = command[command.index('--execution-id') + 1]
                    correlation_id = next((record['correlationId'] for record in records_by_execution.values()
                                           if record['executionId'] == execution_id), 'missing-correlation')
                else:
                    record = next(reversed(records_by_execution.values()), None)
                    correlation_id = record['correlationId'] if record else 'missing-correlation'
                    execution_id = record['executionId'] if record else 'missing-execution'
                record = {
                    'time': '2026-01-01T00:00:00Z', 'level': 'error', 'source': 'cli-plugin-execution',
                    'msg': 'fixture failure [REDACTED]', 'pluginId': package_name,
                    'executionId': execution_id,
                    'correlationId': correlation_id, 'event': 'plugin.handler.failed',
                    'sourceErrorClass': 'Error', 'sourceMessage': 'fixture outer [REDACTED]',
                    'serializedError': {'name': 'Error', 'message': 'fixture outer [REDACTED]', 'stack': 'outer',
                                        'cause': {'name': 'Error', 'message': 'fixture nested [REDACTED]', 'stack': 'nested'}},
                }
                records_by_execution[execution_id] = record
                result_records = [record]
                if command[1:] == ['logs', 'query', '--json']:
                    result_records.append({
                        'time': '2026-01-01T00:00:00Z', 'level': 'info', 'source': 'platform-host',
                        'msg': 'Host ready', 'serviceId': 'host', 'applicationId': 'kb-labs',
                    })
                if '--json' not in command:
                    return subprocess.CompletedProcess(command, 0,
                        '[2026-01-01T00:00:00Z] ERROR [cli-plugin-execution] fixture failure [REDACTED]\n', '')
                return subprocess.CompletedProcess(command, 0, json.dumps({'ok': True, 'data': {'data': {'logs': result_records}}}), '')
            if command[1:3] == ['journey-error', 'throw']:
                if host_stopped:
                    correlation_id = 'host-down-correlation'
                    if '--json' in command:
                        output = json.dumps({'ok': False, 'error': {
                            'code': 'KB_HOST_UNREACHABLE', 'correlationId': correlation_id,
                            'message': host_failure['message'], 'hint': host_failure['hint'],
                        }})
                    else:
                        hint = host_failure['hint'].replace('{correlationId}', correlation_id)
                        output = f'KB_HOST_UNREACHABLE: connection failed\nHint: {hint}'
                    return subprocess.CompletedProcess(command, 1, output, '')
                correlation_id = f'plugin-correlation-{len(commands)}'
                hint = plugin_failure['hint'].replace('{correlationId}', correlation_id)
                if '--json' in command:
                    output = json.dumps({'ok': False, 'error': {
                        'code': 'KB_PLUGIN_COMMAND_FAILED', 'correlationId': correlation_id,
                        'hint': hint, 'details': {'plugin': package_name, 'command': 'journey-error throw'},
                    }})
                else:
                    output = f'KB_PLUGIN_COMMAND_FAILED: fixture failure\\nHint: {hint}'
                return subprocess.CompletedProcess(command, 1, output, '')
            return subprocess.CompletedProcess(command, 0, '', '')

        with patch.object(unexpected_error_steps, 'run_command', side_effect=runner), \
             patch.object(unexpected_error_steps.shutil, 'which', return_value='/installed/kb-create'):
            unexpected_error_steps.run_unexpected_error_steps(journey, mode='secured', env={
                'KB_JOURNEY_CLI_PATH': '/installed/kb', 'KB_JOURNEY_PLATFORM_ROOT': '/platform', 'PATH': '/bin',
            })

        self.assertTrue(all(step[3] is None for step in journey.steps), journey.steps)
        self.assertEqual([step[2] for step in journey.steps if step[2]],
                         [['S-203.26', 'S-270.1', 'S-270.2', 'S-270.3', 'S-270.5'], ['S-203.26']])
        self.assertEqual(len([command for command in commands if command[1:3] == ['journey-error', 'throw']]), 4)
        self.assertEqual(len([command for command in commands if command[1:3] == ['logs', 'query']]), 8)
        self.assertTrue(any(command[1:2] == ['stop'] for command in commands))
        self.assertTrue(any(command[1:2] == ['start'] for command in commands))


if __name__ == '__main__':
    unittest.main()
