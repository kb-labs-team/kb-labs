"""Installed CLI checks for correlated plugin handler failure diagnostics."""
from __future__ import annotations

import json
import secrets
import shutil
from pathlib import Path
from typing import Mapping

from invocations import (
    catalogued_error_hint,
    parse_error_correlation_id,
    read_ux_cli_result,
    run_command,
)
import redaction


_ERROR_FIXTURE = Path(__file__).parent / 'fixtures/plugin-error/package.json'
_ERROR_CODE = 'KB_PLUGIN_COMMAND_FAILED'
_HOST_UNAVAILABLE_CODE = 'KB_HOST_UNREACHABLE'
_ERROR_COMMAND = ['journey-error', 'throw']


def _logs_query_records(result) -> list[dict[str, object]]:
    """Require the real successful CLI envelope and an unfiltered object record list."""
    envelope = read_ux_cli_result(result)
    command_data = envelope.get('data')
    query_data = command_data.get('data') if isinstance(command_data, dict) else None
    records = query_data.get('logs') if isinstance(query_data, dict) else None
    if not isinstance(records, list) or any(not isinstance(record, dict) for record in records):
        raise ValueError('logs query response omitted data.logs objects')
    return records


def _human_log_query_contains_record(output: str, record: dict[str, object]) -> bool:
    message = record.get('msg')
    return isinstance(message, str) and bool(message) and message in output


def _records_have_query_fields(records: list[dict[str, object]]) -> bool:
    return bool(records) and all(isinstance(record.get(key), str) and bool(record[key])
                                 for record in records for key in ('time', 'level', 'source', 'msg'))


def run_unexpected_error_steps(journey, *, mode: str, env: Mapping[str, str],
                               project_root: str | Path | None = None) -> None:
    cli = env.get('KB_JOURNEY_CLI_PATH', '')
    platform_root = env.get('KB_JOURNEY_PLATFORM_ROOT', '')
    if not cli or not platform_root:
        journey.step("unexpected CLI trail", "cli", lambda: "BLOCKED: installed CLI and platform root are required",
                     cases=["S-203.26"])
        return

    fixture_package = json.loads(_ERROR_FIXTURE.read_text(encoding='utf-8'))['name']
    command_cwd = (str(project_root) if project_root else platform_root) if mode == 'secured' else platform_root
    installed = False
    correlated_records: list[dict[str, object]] = []

    def install_fixture() -> str | None:
        nonlocal installed
        result = run_command(
            [cli, 'marketplace', 'install', fixture_package, '--scope', 'platform', '--json'],
            cwd=platform_root, env=env, capture_output=True, text=True, check=False, timeout=120,
        )
        if result.returncode != 0:
            return f"failed to install {fixture_package}: marketplace install exited {result.returncode}"
        installed = True
        return None

    secret = secrets.token_urlsafe(24)

    def verify_state(host_state: str) -> str | None:
        if host_state == 'host-running' and not installed:
            install_error = install_fixture()
            if install_error:
                return install_error
        if not installed:
            return f"{mode} {host_state} plugin failure fixture was not installed"
        for output_mode, args in (
            ('json', ['--json']),
            ('human', []),
        ):
            failed = run_command(
                [cli, *_ERROR_COMMAND, '--secret', secret, *args],
                cwd=command_cwd, env=env, capture_output=True, text=True,
                check=False, timeout=120,
            )
            is_expected_failure, correlation_id = parse_error_correlation_id(
                failed.stdout, failed.stderr, expected_code=_ERROR_CODE,
            )
            if failed.returncode == 0 or not is_expected_failure:
                return f"{mode} {host_state} plugin command {output_mode} did not return {_ERROR_CODE}"
            if correlation_id is None:
                return f"{mode} {host_state} {output_mode} error omitted its correlation ID"
            expected_hint = catalogued_error_hint(_ERROR_CODE, correlationId=correlation_id)
            safe_output = failed.stdout + failed.stderr
            if secret in safe_output:
                return f"{mode} {host_state} {output_mode} failure exposed a secret command input"

            if output_mode == 'json':
                try:
                    envelope = json.loads(failed.stdout)
                except json.JSONDecodeError as error:
                    return f"{mode} JSON failure returned invalid JSON: {error}"
                error_envelope = envelope.get('error') if isinstance(envelope, dict) else None
                if not isinstance(error_envelope, dict) or error_envelope.get('code') != _ERROR_CODE:
                    return f"{mode} JSON failure returned no {_ERROR_CODE} envelope"
                if error_envelope.get('hint') != expected_hint:
                    return f"{mode} JSON failure did not render its next command from the error catalogue"
                if any(key in error_envelope for key in ('cause', 'stack', 'causeChain')):
                    return f"{mode} JSON failure exposed a cause or stack field"
                details = error_envelope.get('details')
                if not isinstance(details, dict) or details.get('plugin') != fixture_package:
                    return f"{mode} JSON failure did not name the fixture plugin"
                if details.get('command') != ' '.join(_ERROR_COMMAND):
                    return f"{mode} JSON failure did not name the fixture command"
            elif _ERROR_CODE not in safe_output:
                return f"{mode} human failure omitted {_ERROR_CODE}"
            elif expected_hint not in safe_output:
                return f"{mode} human failure omitted the catalogued log-query command"

            query = run_command(
                [cli, 'logs', 'query', '--correlation-id', correlation_id, '--json'],
                cwd=platform_root, env=env, capture_output=True, text=True,
                check=False, timeout=120,
            )
            if query.returncode != 0:
                return f"{mode} {host_state} diagnostic query exited {query.returncode}"
            try:
                logs = _logs_query_records(query)
            except (ValueError, json.JSONDecodeError) as error:
                return f"{mode} {host_state} diagnostic query returned invalid JSON or UX result: {error}"
            record = next((item for item in logs
                           if isinstance(item, dict) and item.get('correlationId') == correlation_id), None)
            if record is None:
                return f"{mode} {host_state} query did not return the matching correlation ID"
            if record.get('pluginId') != fixture_package or record.get('level') != 'error':
                return f"{mode} {host_state} correlation query returned a different plugin or log level"
            record_execution_id = record.get('executionId')
            if not isinstance(record_execution_id, str) or not record_execution_id:
                return f"{mode} {host_state} failure record omitted its execution ID"
            filtered_query = run_command(
                [cli, 'logs', 'query', '--plugin-id', fixture_package,
                 '--execution-id', record_execution_id, '--level', 'error', '--json'],
                cwd=platform_root, env=env, capture_output=True, text=True,
                check=False, timeout=120,
            )
            if filtered_query.returncode != 0:
                return f"{mode} {host_state} plugin/execution filter query exited {filtered_query.returncode}"
            try:
                filtered_records = _logs_query_records(filtered_query)
            except (ValueError, json.JSONDecodeError) as error:
                return f"{mode} {host_state} filtered query returned invalid JSON or UX result: {error}"
            if not filtered_records or any(
                item.get('pluginId') != fixture_package
                or item.get('executionId') != record_execution_id
                or item.get('level') != 'error'
                for item in filtered_records
            ):
                return f"{mode} {host_state} plugin/execution filter returned no exact error-level matches"
            all_query = run_command(
                [cli, 'logs', 'query', '--json'],
                cwd=platform_root, env=env, capture_output=True, text=True,
                check=False, timeout=120,
            )
            if all_query.returncode != 0:
                return f"{mode} {host_state} unfiltered log query exited {all_query.returncode}"
            try:
                all_records = _logs_query_records(all_query)
            except (ValueError, json.JSONDecodeError) as error:
                return f"{mode} {host_state} unfiltered log query returned invalid JSON or UX result: {error}"
            if not _records_have_query_fields(all_records):
                return f"{mode} {host_state} unfiltered log query returned an entry missing time, level, source, or message"
            if not any(item.get('serviceId') and not item.get('pluginId') for item in all_records):
                return f"{mode} {host_state} unfiltered log query omitted platform service records"
            all_record = next((item for item in all_records
                               if isinstance(item, dict) and item.get('correlationId') == correlation_id), None)
            if all_record is None:
                wide_query = run_command(
                    [cli, 'logs', 'query', '--limit', '500', '--json'],
                    cwd=platform_root, env=env, capture_output=True, text=True,
                    check=False, timeout=120,
                )
                if wide_query.returncode != 0:
                    return f"{mode} {host_state} wide log query exited {wide_query.returncode}"
                try:
                    wide_records = _logs_query_records(wide_query)
                except (ValueError, json.JSONDecodeError) as error:
                    return f"{mode} {host_state} wide log query returned invalid JSON or UX result: {error}"
                all_record = next((item for item in wide_records
                                   if isinstance(item, dict) and item.get('correlationId') == correlation_id), None)
                if not any(item.get('pluginId') == fixture_package for item in wide_records):
                    return f"{mode} {host_state} unfiltered log query omitted plugin records"
            elif not any(item.get('pluginId') == fixture_package for item in all_records):
                return f"{mode} {host_state} unfiltered log query omitted plugin records"
            if all_record is None or all_record.get('pluginId') != fixture_package or all_record.get('level') != 'error':
                return f"{mode} {host_state} unfiltered query omitted the matching plugin error record"
            serialized_error = record.get('serializedError')
            if (record.get('event') != 'plugin.handler.failed'
                    or record.get('sourceErrorClass') != 'Error'
                    or not record.get('sourceMessage')):
                return f"{mode} {host_state} record omitted the plugin failure event, error class, or message"
            if (not isinstance(serialized_error, dict)
                    or serialized_error.get('name') != 'Error'
                    or not serialized_error.get('message')
                    or not serialized_error.get('stack')):
                return f"{mode} {host_state} record omitted serialized error class, message, or stack"
            nested_cause = serialized_error.get('cause')
            if (not isinstance(nested_cause, dict)
                    or not nested_cause.get('message')
                    or not nested_cause.get('stack')):
                return f"{mode} {host_state} record omitted the nested cause message or stack"
            rendered = json.dumps(record, sort_keys=True)
            if secret in rendered:
                return f"{mode} {host_state} log record contains the secret command input"
            if '[REDACTED]' not in rendered:
                return f"{mode} {host_state} log record did not mark the secret as redacted"
            displayed_query = run_command(
                [cli, 'logs', 'query', '--correlation-id', correlation_id],
                cwd=platform_root, env=env, capture_output=True, text=True,
                check=False, timeout=120,
            )
            displayed_output = displayed_query.stdout + displayed_query.stderr
            if displayed_query.returncode != 0:
                return f"{mode} {host_state} human log query exited {displayed_query.returncode}"
            if secret in displayed_output:
                return f"{mode} {host_state} human log output exposed the secret command input"
            if not _human_log_query_contains_record(displayed_output, record):
                return f"{mode} {host_state} human log query did not display the matching failure record"
            for name, value in env.items():
                if value and redaction.is_secret_key(name) and (value in rendered or value in displayed_output):
                    return f"{mode} {host_state} log output contains the value of secret environment variable {name}"
            correlated_records.append(record)
        return None

    def verify_secured_host_stopped() -> str | None:
        for output_mode, args in (('json', ['--json']), ('human', [])):
            failed = run_command(
                [cli, *_ERROR_COMMAND, '--secret', secret, *args],
                cwd=command_cwd, env=env, capture_output=True, text=True,
                check=False, timeout=120,
            )
            output = failed.stdout + failed.stderr
            if failed.returncode == 0 or _HOST_UNAVAILABLE_CODE not in output:
                return f"secured host-stopped {output_mode} command did not return {_HOST_UNAVAILABLE_CODE} before plugin execution"
            if _ERROR_CODE in output:
                return f"secured host-stopped {output_mode} command claimed a plugin failure without running it"
            if secret in output:
                return f"secured host-stopped {output_mode} failure exposed a secret command input"
            if output_mode == 'json':
                try:
                    envelope = json.loads(failed.stdout)
                except json.JSONDecodeError as error:
                    return f"secured host-stopped JSON failure returned invalid JSON: {error}"
                error_envelope = envelope.get('error') if isinstance(envelope, dict) else None
                if not isinstance(error_envelope, dict) or error_envelope.get('code') != _HOST_UNAVAILABLE_CODE:
                    return f"secured host-stopped JSON failure returned no {_HOST_UNAVAILABLE_CODE} envelope"
        return None

    journey.step(
        'unexpected CLI error trail with host running',
        'cli',
        lambda: verify_state('host-running'),
        cases=['S-203.26', 'S-270.1', 'S-270.2', 'S-270.3', 'S-270.5'],
        details=lambda: {'correlatedFailureRecords': list(correlated_records)},
    )

    create_cli = shutil.which('kb-create', path=env.get('PATH'))
    if create_cli is None:
        journey.step('unexpected CLI error trail with host stopped', 'cli',
                     lambda: 'BLOCKED: installed kb-create is required to stop and restore the host',
                     cases=['S-203.26'])
        return

    stopped = False
    try:
        stop = run_command([create_cli, 'stop', '--platform-root', platform_root, '--json'],
                           cwd=platform_root, env=env, capture_output=True, text=True,
                           check=False, timeout=120)
        if stop.returncode != 0:
            journey.step('unexpected CLI error trail with host stopped', 'cli',
                         lambda: f'kb-create stop exited {stop.returncode}', cases=['S-203.26'])
        else:
            stopped = True
            journey.step(
                'unexpected CLI error trail with host stopped',
                'cli',
                lambda: verify_secured_host_stopped() if mode == 'secured' else verify_state('host-stopped'),
                cases=['S-203.26'],
                details=lambda: {'correlatedFailureRecords': list(correlated_records)},
            )
    finally:
        if stopped:
            restored = run_command([create_cli, 'start', '--platform-root', platform_root, '--json'],
                                   cwd=platform_root, env=env, capture_output=True, text=True,
                                   check=False, timeout=120)
            if restored.returncode != 0:
                journey.step('restore host after unexpected CLI trail', 'cli',
                             lambda: f'kb-create start exited {restored.returncode}')
