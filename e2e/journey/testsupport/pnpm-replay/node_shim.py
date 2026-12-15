#!/usr/bin/python3
"""Forward Node unchanged, observing only the pnpm add child in test containers."""
import json
import os
import selectors
import signal
import subprocess
import sys

sys.path.insert(0, "/probe")
from observer import Lines, exit_category

NODE = "/tmp/kb-probe-bin/real-node"
OUTPUT = "/probe-output/observations.jsonl"
STAGES = "/probe-output/stages"


def is_add(args):
    return len(args) >= 2 and os.path.basename(args[0]) == "pnpm.cjs" and args[1] == "add" and "--reporter=ndjson" in args[2:]


def stage(name):
    fd = os.open(STAGES, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, (name + "\n").encode())
    finally:
        os.close(fd)


def main(args):
    if len(args) >= 2 and args[1] == "bootstrap-adapters":
        stage("bootstrap_seen")
    if not is_add(args):
        os.execv(NODE, [NODE, *args])
    stage("pnpm_add_started")
    try:
        child = subprocess.Popen([NODE, *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError:
        stage("pnpm_spawn_failed")
        raise
    previous = {}
    def forward(signum, _frame):
        if child.poll() is None:
            child.send_signal(signum)
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        previous[sig] = signal.signal(sig, forward)
    observers = [Lines(os.getcwd(), os.environ), Lines(os.getcwd(), os.environ)]
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ, (1, observers[0]))
            selector.register(child.stderr, selectors.EVENT_READ, (2, observers[1]))
            while selector.get_map():
                for key, _ in selector.select():
                    data = os.read(key.fileobj.fileno(), 8192)
                    if not data:
                        selector.unregister(key.fileobj)
                        key.fileobj.close()
                        continue
                    fd, observer = key.data
                    observer.feed(data)
                    view = memoryview(data)
                    while view:
                        view = view[os.write(fd, view):]
        status = child.wait()
        stage("pnpm_add_success" if status == 0 else "pnpm_add_failure")
        events = [event for observer in observers for event in observer.finish()]
        # No raw streams, paths, command arguments, or arbitrary values are written.
        signals = []
        for stream, observer in zip(("stdout", "stderr"), observers):
            signals.extend({**signal, "stream": stream} for signal in observer.signals)
        record = {"exit": "success" if status == 0 else "failure", "events": events,
                  "textSignals": signals, "exitCategory": exit_category(status)}
        fd = os.open(OUTPUT, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.write(fd, (json.dumps(record, separators=(",", ":")) + "\n").encode())
        finally:
            os.close(fd)
        return status if status >= 0 else 128 - status
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        if child.poll() is None:
            child.terminate()
            child.wait()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
