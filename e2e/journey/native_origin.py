#!/usr/bin/env python3
"""Serve a Journey candidate over a loopback-only, OS-assigned HTTP port."""
from __future__ import annotations

import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class CandidateHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, directory: str, **kwargs):
        self.root = Path(directory).resolve()
        super().__init__(*args, directory=str(self.root), **kwargs)

    def translate_path(self, path: str) -> str:
        target = Path(super().translate_path(path)).resolve()
        try:
            target.relative_to(self.root)
        except ValueError:
            return str(self.root / ".journey-origin-path-outside-root")
        return str(target)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--port-file", type=Path, required=True)
    args = parser.parse_args()
    root = args.root.resolve()
    if not root.is_dir():
        parser.error(f"candidate origin root is not a directory: {root}")
    args.port_file.parent.mkdir(parents=True, exist_ok=True)
    handler = partial(CandidateHandler, directory=str(root))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        server.daemon_threads = True
        args.port_file.write_text(f"{server.server_address[1]}\n", encoding="ascii")
        server.serve_forever(poll_interval=0.25)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
