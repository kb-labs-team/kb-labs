import json
import unittest

from e2e.scripts.summarize_safe_log import safe_log_summary


class SafeReadinessProjectionTests(unittest.TestCase):
    def test_projects_allowlisted_registry_startup_failure_without_message(self) -> None:
        log = (
            'marketplace-registry-1 | {"level":50,"err":{"type":"Error",'
            '"code":"KB_CONFIG_SECRET_MISSING","message":"GATEWAY_INTERNAL_SECRET missing: private-value"}}\n'
        )

        result = safe_log_summary(log.encode(), "registry-fixture")

        self.assertEqual(result["startupFailures"], [{
            "errorType": "Error",
            "runtimeCode": "KB_CONFIG_SECRET_MISSING",
            "messageKind": "missing-required-secret",
            "count": 1,
        }])
        self.assertNotIn("private-value", json.dumps(result))

    def test_projects_registry_console_type_error_without_message(self) -> None:
        result = safe_log_summary(
            b"marketplace-registry-1 | TypeError: Cannot read properties of undefined (secret-value)\n",
            "registry-fixture",
        )

        self.assertEqual(result["startupFailures"], [{
            "errorType": "TypeError",
            "messageKind": "undefined-value",
            "count": 1,
        }])
        self.assertNotIn("secret-value", json.dumps(result))

    def test_projects_prefixed_structured_registry_failure_and_safe_frame(self) -> None:
        event = {
            "error": {
                "name": "TypeError",
                "message": "private-value",
                "cause": {"code": "ENOTFOUND", "message": "secret-host.invalid"},
                "stack": "TypeError: private-value\\n    at bootstrap (bootstrap.js:41:9)\\n    at private/path (private.js:2:1)",
            },
        }

        result = safe_log_summary(
            f"marketplace-registry-1 | [ERROR] service failed {json.dumps(event)}\\n".encode(),
            "registry-fixture",
        )

        self.assertEqual(result["startupFailures"], [{
            "errorType": "TypeError",
            "runtimeCode": "ENOTFOUND",
            "messageKind": "transport",
            "stackFrames": [{"file": "bootstrap.js", "line": 41, "column": 9}],
            "count": 1,
        }])
        self.assertNotIn("private-value", json.dumps(result))
        self.assertNotIn("secret-host", json.dumps(result))
        self.assertNotIn("private.js", json.dumps(result))

    def test_projects_only_allowlisted_registry_error_shape(self) -> None:
        event = {
            "level": 50,
            "msg": "private log message",
            "err": {"name": "TypeError", "message": "secret payload", "cause": {"code": "ENOTFOUND", "host": "private.invalid"}},
            "secretHost": "never project",
        }

        result = safe_log_summary(
            f"marketplace-registry-1 | [ERROR] {json.dumps(event)}\n".encode(), "registry-fixture",
        )

        self.assertEqual(result["startupShapes"], [{
            "fields": [
                "$.err.cause.code:string", "$.err.cause:object", "$.err.message:string", "$.err.name:string",
                "$.err:object", "$.level:number", "$.msg:string",
            ],
            "count": 1,
        }])
        self.assertNotIn("private", json.dumps(result))
        self.assertNotIn("host", json.dumps(result))

    def test_projects_safe_registry_bootstrap_fingerprint(self) -> None:
        event = {
            "event": "marketplace_registry.bootstrap_failure",
            "errorType": "TypeError",
            "causeCode": "ENOTFOUND",
            "category": "transport",
            "stackFrames": [
                {"file": "bootstrap.js", "line": 41, "column": 9},
                {"file": "private.js", "line": 2, "column": 1},
            ],
            "message": "secret payload",
        }

        result = safe_log_summary(
            f"marketplace-registry-1 | {json.dumps(event)}\\n".encode(), "registry-fixture",
        )

        self.assertEqual(result["startupFailures"], [{
            "errorType": "TypeError",
            "runtimeCode": "ENOTFOUND",
            "messageKind": "transport",
            "stackFrames": [{"file": "bootstrap.js", "line": 41, "column": 9}],
            "count": 1,
        }])
        self.assertNotIn("secret payload", json.dumps(result))
        self.assertNotIn("private.js", json.dumps(result))

    def test_projects_allowlisted_gateway_error_kind_without_message(self) -> None:
        event = {
            "msg": "HTTP route failed",
            "statusCode": 503,
            "errorCode": "KB_RUNTIME_UNEXPECTED",
            "err": {
                "type": "FastifyError",
                "code": "FST_ERR_RESPONSE_SERIALIZATION",
                "message": "response schema validation failed: secret-value",
                "stack": "private stack",
            },
        }

        result = safe_log_summary(f"platform-1 | {json.dumps(event)}\n".encode(), "platform-startup")

        self.assertEqual(result["routeFailures"], [{
            "httpStatus": 503,
            "errorCode": "KB_RUNTIME_UNEXPECTED",
            "errorType": "FastifyError",
            "runtimeCode": "FST_ERR_RESPONSE_SERIALIZATION",
            "messageKind": "response-serialization",
            "count": 1,
        }])
        self.assertNotIn("secret-value", json.dumps(result))
        self.assertNotIn("private stack", json.dumps(result))

    def test_projects_console_logger_gateway_error_safely(self) -> None:
        event = {
            "correlationId": "private-correlation",
            "statusCode": 503,
            "errorCode": "KB_RUNTIME_UNEXPECTED",
            "error": {
                "message": "response schema failed: private-value",
                "stack": "FastifyError: response schema failed: private-value\n    at private/path",
            },
        }

        result = safe_log_summary(
            f"platform-1 | [ERROR] HTTP route failed {json.dumps(event)}\n".encode(), "platform-startup",
        )

        self.assertEqual(result["routeFailures"], [{
            "httpStatus": 503,
            "errorCode": "KB_RUNTIME_UNEXPECTED",
            "errorType": "FastifyError",
            "messageKind": "response-serialization",
            "count": 1,
        }])
        self.assertNotIn("private-value", json.dumps(result))
        self.assertNotIn("private-correlation", json.dumps(result))

    def test_projects_safe_gateway_upstream_failure_evidence(self) -> None:
        event = {
            "event": "gateway.upstream.health",
            "diagnosticEvent": "gateway.upstream.health",
            "reasonCode": "upstream_unavailable",
            "serviceId": "gateway",
            "evidence": {
                "upstreamId": "marketplaceRegistry",
                "serviceId": "marketplace-registry",
                "statusCode": 401,
                "latencyMs": 25,
                "url": "secret-url",
            },
        }

        result = safe_log_summary(
            f"gateway-1 | [WARN] Gateway upstream health probe failed {json.dumps(event)}\n".encode(), "platform",
        )

        self.assertEqual(result["upstreamFailures"], [{
            "upstreamId": "marketplaceRegistry",
            "serviceId": "marketplace-registry",
            "reasonCode": "upstream_unavailable",
            "httpStatus": 401,
            "count": 1,
        }])
        self.assertNotIn("secret-url", json.dumps(result))

    def test_projects_last_known_platform_startup_stage(self) -> None:
        sample = (
            "platform-1 | ==> [1/3] Installing KB Labs...\n"
            "platform-1 | ==> [2/3] Bootstrapping project...\n"
            "platform-1 | private value should never be projected\n"
        ).encode()

        result = safe_log_summary(sample, "platform-startup")

        self.assertEqual(result["startupStage"], "bootstrapping")
        self.assertNotIn("private value", json.dumps(result))

    def test_projects_only_allowlisted_readiness_fields(self) -> None:
        response = {
            "ready": False,
            "status": "degraded",
            "reason": "upstream_unavailable:rest,marketplace,attacker-controlled-value",
            "components": {
                "upstream:rest": {"ready": False, "status": "down", "url": "http://secret.invalid"},
                "upstream:marketplace": {"ready": True, "status": "up"},
                "unknown-component": {"ready": False, "status": "down"},
            },
            "credential": "do-not-project",
        }

        result = safe_log_summary(f"platform-1 | {json.dumps(response)}\n".encode(), "platform-startup")

        self.assertEqual(result["readiness"], {
            "ready": False,
            "status": "degraded",
            "reason": "upstream_unavailable",
            "unavailableUpstreams": ["rest", "marketplace"],
            "components": {
                "upstream:rest": {"ready": False, "status": "down"},
                "upstream:marketplace": {"ready": True, "status": "up"},
            },
        })
        self.assertNotIn("credential", result)
        self.assertNotIn("url", json.dumps(result))

    def test_recovers_readiness_from_nested_safe_summary(self) -> None:
        response = {
            "ready": False,
            "status": "degraded",
            "reason": "upstream_unavailable:marketplace-registry",
            "components": {"upstream:marketplace-registry": {"ready": False, "status": "down"}},
        }
        inner = safe_log_summary(json.dumps(response).encode(), "platform-readiness")

        result = safe_log_summary(f"platform-1 | {json.dumps(inner)}\n".encode(), "platform-startup")

        self.assertEqual(result["readiness"], inner["readiness"])

    def test_projects_allowlisted_gateway_health_upstreams(self) -> None:
        response = {
            "status": "degraded",
            "upstreams": {
                "marketplace": {"status": "up", "latencyMs": 2},
                "marketplace-registry": {"status": "down", "url": "http://secret.invalid"},
                "unknown": {"status": "down"},
            },
        }

        result = safe_log_summary(json.dumps(response).encode(), "platform-health")

        self.assertEqual(result["health"], {
            "status": "degraded",
            "upstreams": {
                "marketplace": {"status": "up"},
                "marketplace-registry": {"status": "down"},
            },
        })
        self.assertNotIn("url", json.dumps(result))

    def test_projects_http_status_marker_without_response_body(self) -> None:
        result = safe_log_summary(b"HTTP_STATUS:503\n", "platform-readiness")
        self.assertEqual(result["httpStatus"], "503")

    def test_projects_two_level_platform_probe_summaries(self) -> None:
        health_response = {
            "status": "degraded",
            "upstreams": {
                "marketplace-registry": {"status": "down", "url": "secret"},
                "marketplaceRegistry": {"status": "down", "url": "secret"},
            },
        }
        readiness_response = {
            "ready": False,
            "status": "degraded",
            "reason": "upstream_unavailable:marketplace-registry",
            "components": {"upstream:marketplace-registry": {"ready": False, "status": "down"}},
        }
        health_inner = safe_log_summary(
            (json.dumps(health_response) + "\nHTTP_STATUS:503\n").encode(), "platform-health",
        )
        readiness_inner = safe_log_summary(
            (json.dumps(readiness_response) + "\nHTTP_STATUS:503\n").encode(), "platform-readiness",
        )
        compose_logs = (
            f"platform-1 | {json.dumps(health_inner)}\n"
            f"platform-1 | {json.dumps(readiness_inner)}\n"
        ).encode()

        result = safe_log_summary(compose_logs, "platform-startup")

        self.assertEqual(result["probes"], {
            "platform-health": {"httpStatus": "503", "bodyKind": "json-object"},
            "platform-readiness": {"httpStatus": "503", "bodyKind": "json-object"},
        })
        self.assertEqual(result["health"]["upstreams"], {
            "marketplace-registry": {"status": "down"},
            "marketplaceRegistry": {"status": "down"},
        })
        self.assertEqual(result["readiness"]["unavailableUpstreams"], ["marketplace-registry"])
        self.assertNotIn("secret", json.dumps(result))

    def test_projects_gateway_health_and_readiness_from_ux_data_envelope(self) -> None:
        health_response = {
            "ok": True,
            "data": {
                "status": "degraded",
                "upstreams": {"marketplace-registry": {"status": "down", "url": "secret"}},
            },
        }
        readiness_response = {
            "ok": True,
            "data": {
                "ready": False,
                "status": "degraded",
                "reason": "upstream_unavailable:marketplace-registry",
                "components": {"upstream:marketplace-registry": {"ready": False, "status": "down"}},
            },
        }

        health_inner = safe_log_summary(
            (json.dumps(health_response) + "\nHTTP_STATUS:200\n").encode(), "platform-health",
        )
        readiness_inner = safe_log_summary(
            (json.dumps(readiness_response) + "\nHTTP_STATUS:503\n").encode(), "platform-readiness",
        )
        compose_logs = (
            f"platform-1 | {json.dumps(health_inner)}\n"
            f"platform-1 | {json.dumps(readiness_inner)}\n"
        ).encode()

        result = safe_log_summary(compose_logs, "platform-startup")

        self.assertEqual(result["health"]["upstreams"], {"marketplace-registry": {"status": "down"}})
        self.assertEqual(result["readiness"]["unavailableUpstreams"], ["marketplace-registry"])
        self.assertNotIn("secret", json.dumps(result))

    def test_projects_only_catalogued_probe_error_and_allowlisted_upstream(self) -> None:
        response = {
            "ok": False,
            "error": {
                "code": "KB_RUNTIME_UNEXPECTED",
                "details": {"serviceId": "marketplace-registry", "target": "marketplace", "message": "secret"},
            },
        }
        inner = safe_log_summary(
            (json.dumps(response) + "\nHTTP_STATUS:503\n").encode(), "platform-readiness",
        )

        result = safe_log_summary(f"platform-1 | {json.dumps(inner)}\n".encode(), "platform-startup")

        self.assertEqual(result["probes"]["platform-readiness"], {
            "httpStatus": "503",
            "bodyKind": "json-object",
            "errorCode": "KB_RUNTIME_UNEXPECTED",
            "errorUpstreams": ["marketplace", "marketplace-registry"],
        })
        self.assertNotIn("secret", json.dumps(result))


if __name__ == "__main__":
    unittest.main()
