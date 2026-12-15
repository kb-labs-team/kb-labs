"""Reserve the shifted service ports used by an isolated worktree installation."""
from __future__ import annotations

import json
import random
import socket
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import Iterator


def service_port_offsets(platform: Path) -> tuple[int, ...]:
    receipt = json.loads((platform / ".kb/v2/receipt.json").read_text(encoding="utf-8"))
    services = receipt["plan"]["serviceGraph"]["services"]
    gateways = [service["port"] for service in services if service["id"] == "gateway"]
    if len(gateways) != 1 or type(gateways[0]) is not int or not 1 <= gateways[0] <= 65535:
        raise ValueError("worktree fixture service graph needs one valid Gateway port")
    ports = [service.get("port", 0) for service in services]
    if any(type(port) is not int or not 0 <= port <= 65535 for port in ports):
        raise ValueError("worktree fixture service graph has an invalid port")
    declared = [port for port in ports if port]
    if len(set(declared)) != len(declared):
        raise ValueError("worktree fixture service graph has duplicate ports")
    return tuple(port - gateways[0] for port in declared)


@contextmanager
def reserve_gateway_ports(platform: Path) -> Iterator[str]:
    offsets = service_port_offsets(platform)
    # Keep every shifted port unprivileged and within the TCP port range.
    lower = max(1024, 1024 - min(offsets))
    upper = min(65535, 65535 - max(offsets))
    if lower > upper:
        raise ValueError("worktree fixture service graph has no valid port range")
    random_source = random.SystemRandom()
    for _ in range(128):
        gateway_port = random_source.randint(lower, upper)
        with ExitStack() as sockets:
            try:
                for offset in offsets:
                    probe = sockets.enter_context(socket.socket(socket.AF_INET, socket.SOCK_STREAM))
                    probe.bind(("127.0.0.1", gateway_port + offset))
            except OSError:
                continue
            yield f"http://127.0.0.1:{gateway_port}"
            return
    raise RuntimeError("could not reserve a free worktree fixture service port range")
