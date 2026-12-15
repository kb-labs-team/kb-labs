"""Shared service graph and transport port assertions for installer journeys."""
from __future__ import annotations

import json
from urllib.parse import urlsplit


def service_ports(plan: dict) -> dict[str, int]:
    services = plan.get("serviceGraph", {}).get("services", [])
    return {item["id"]: item["port"] for item in services
            if isinstance(item, dict) and item.get("id") and isinstance(item.get("port"), int)
            and item["port"] > 0}


def service_transport_urls(plan: dict) -> dict[str, str]:
    services: dict[str, str] = {}
    for patch in plan.get("configPatches", []):
        if not isinstance(patch, dict):
            continue
        path = patch.get("path")
        if path == "/platform/adapterOptions":
            config = json.loads(patch.get("json", "{}"))
            configured = config.get("serviceTransport", {}).get("services", {})
            if isinstance(configured, dict):
                for service_id, settings in configured.items():
                    if isinstance(settings, dict) and isinstance(settings.get("url"), str):
                        services[service_id] = settings["url"]
            continue
        prefix = "/platform/adapterOptions/serviceTransport/services/"
        if isinstance(path, str) and path.startswith(prefix) and path.endswith("/url"):
            pointer_id = path[len(prefix):-len("/url")]
            service_id = pointer_id.replace("~1", "/").replace("~0", "~")
            value = json.loads(patch.get("json", "null"))
            if isinstance(value, str):
                services[service_id] = value
    return services


def service_transport_ports(plan: dict) -> dict[str, int]:
    urls = service_transport_urls(plan)
    if not urls:
        raise RuntimeError("resolved plan omitted service transport URLs")
    return {service_id: urlsplit(url).port for service_id, url in urls.items()
            if urlsplit(url).port is not None}


def external_transport_urls(plan: dict) -> dict[str, str]:
    return {service_id: url for service_id, url in service_transport_urls(plan).items()
            if service_id not in service_ports(plan)}


def _same_endpoint_with_port_offset(base_url: str, current_url: str, offset: int) -> bool:
    base, current = urlsplit(base_url), urlsplit(current_url)
    return (base.scheme == current.scheme and base.hostname == current.hostname
            and base.username == current.username and base.password == current.password
            and base.path == current.path and base.query == current.query and base.fragment == current.fragment
            and base.port is not None and current.port == base.port + offset)


def assert_managed_root_offset(plan_or_receipt: dict, base_ports: dict[str, int],
                               base_transport: dict[str, str], offset: int, label: str) -> None:
    """Assert only the Gateway address moves; service graph metadata stays unchanged."""
    ports = service_ports(plan_or_receipt)
    if "gateway" not in ports or "gateway" not in base_ports:
        raise RuntimeError(f"{label} plan omitted Gateway port metadata")
    expected_ports = dict(base_ports)
    expected_ports["gateway"] += offset
    if ports != expected_ports:
        raise RuntimeError(f"{label} service graph metadata changed: expected={expected_ports}, actual={ports}")
    current_urls = service_transport_urls(plan_or_receipt)
    expected_urls = dict(base_transport)
    gateway_url = expected_urls.get("gateway")
    if not gateway_url or not _same_endpoint_with_port_offset(
            gateway_url, current_urls.get("gateway", ""), offset):
        raise RuntimeError(f"{label} Gateway transport URL does not match its allocated address")
    expected_urls["gateway"] = current_urls["gateway"]
    if current_urls != expected_urls:
        raise RuntimeError(f"{label} service transport URLs changed: expected={expected_urls}, actual={current_urls}")


def assert_root_offset(plan_or_receipt: dict, base_ports: dict[str, int],
                       base_transport: dict[str, str], offset: int, label: str) -> None:
    """Assert the Gateway origin moves and declared service addresses remain stable."""
    assert_managed_root_offset(plan_or_receipt, base_ports, base_transport, offset, label)


def assert_service_ports_preserved(before_plan: dict, after_plan: dict, label: str) -> None:
    """Assert lifecycle operations preserve a root's service and transport ports."""
    before_services, after_services = service_ports(before_plan), service_ports(after_plan)
    if before_services != after_services:
        raise RuntimeError(f"{label} changed service graph ports: before={before_services}, after={after_services}")
    before_transport = service_transport_ports(before_plan)
    after_transport = service_transport_ports(after_plan)
    if before_transport != after_transport:
        raise RuntimeError(f"{label} changed service transport ports: before={before_transport}, after={after_transport}")
