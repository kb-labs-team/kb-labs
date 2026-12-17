#!/usr/bin/env python3
"""Read-only safety preflight for native Journey's fixed Gateway port."""
from __future__ import annotations

import argparse
import socket
import sys


def ensure_gateway_port_available(port: int) -> None:
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind(("127.0.0.1", port))
    except OSError as error:
        raise ValueError(
            f"native Journey requires Gateway port {port} to be unused; "
            "a local service already owns it, so no install or HTTP request was started"
        ) from error
    finally:
        probe.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gateway-port", type=int, default=4000)
    args = parser.parse_args(argv)
    if not 1 <= args.gateway_port <= 65535:
        raise ValueError("Gateway port must be between 1 and 65535")
    ensure_gateway_port_available(args.gateway_port)
    print(f"Native Journey preflight: Gateway port {args.gateway_port} is available.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ValueError as error:
        print(f"Native Journey refused to start: {error}", file=sys.stderr)
        raise SystemExit(2)
