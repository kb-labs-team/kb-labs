#!/usr/bin/env python3
"""Hold a loopback TCP port without serving HTTP or accepting connections."""
from __future__ import annotations

import argparse
import socket
import time


def open_loopback_listener(port: int) -> socket.socket:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        listener.bind(("127.0.0.1", port))
        listener.listen(1)
    except BaseException:
        listener.close()
        raise
    return listener


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()
    if not 0 <= args.port <= 65535:
        parser.error("port must be between 0 and 65535")
    with open_loopback_listener(args.port) as listener:
        print(f"ready {listener.getsockname()[1]}", flush=True)
        while True:
            time.sleep(3600)


if __name__ == "__main__":
    raise SystemExit(main())
